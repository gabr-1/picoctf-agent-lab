import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import type {
  Challenge,
  ChallengeInstanceConfig,
  ChallengeInstanceDetection,
  EvidenceNotebookEntry,
} from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import {
  resolveAndValidateCompetitionTarget,
  type DnsLookupFn,
} from '../terminal/networkPolicy.js';
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';

const MAX_REDIRECT_HOPS = 5;
const MAX_DOWNLOAD_BYTES = 15 * 1024 * 1024; // 15 MB per remote artifact
const MAX_DOWNLOADS_PER_RUN = 6;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 8_000;
const MAX_PROBE_BODY_BYTES = 256 * 1024; // 256 KB HTTP response inspection cap
const MAX_TCP_BANNER_BYTES = 8 * 1024;

export type RemoteFetchFn = typeof fetch;

export type TcpBannerProbeFn = (params: {
  host: string;
  port: number;
  connectAddress: string;
  timeoutMs: number;
}) => Promise<{ reachable: boolean; banner: string; latencyMs: number; error?: string }>;

export interface SafeHttpResponse {
  finalUrl: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: Buffer;
  contentType: string;
  suggestedFileName: string | null;
}

export interface DownloadedArtifactSummary {
  url: string;
  fileId: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
}

export interface RemoteDownloadBatchResult {
  downloaded: DownloadedArtifactSummary[];
  skipped: string[];
  warnings: string[];
}

export interface AutoAuthorizeAndProbeResult {
  authorized: boolean;
  reachable: boolean;
  targetLabel?: string;
  probeSummary: string;
  snapshotFileName?: string;
  snapshotText?: string;
  warnings: string[];
}

function sanitizeDownloadedFileName(rawName: string, fallback = 'challenge_artifact.bin'): string {
  const base = path.posix.basename(rawName.replace(/\\/g, '/').split('?')[0].split('#')[0]).trim();
  const stripped = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!stripped || stripped === '.' || stripped === '..') {
    return fallback;
  }
  if (/^\.?env/i.test(stripped)) {
    return `artifact_${stripped.replace(/^\.+/, '')}`.slice(0, 120);
  }
  return stripped.slice(0, 120);
}

function parseContentDispositionFilename(headerVal: string | null): string | null {
  if (!headerVal) return null;
  const utfMatch = headerVal.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;\s"']+)/i);
  if (utfMatch?.[1]) {
    try {
      return decodeURIComponent(utfMatch[1]);
    } catch {
      return utfMatch[1];
    }
  }
  const plainMatch = headerVal.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i);
  return plainMatch?.[1] ?? plainMatch?.[2] ?? null;
}

async function readResponseWithCap(res: Response, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`Remote file (${declared} bytes) exceeds ${maxBytes} byte limit.`);
    }
  }

  if (!res.body) {
    const arr = await res.arrayBuffer();
    if (arr.byteLength > maxBytes) {
      throw new Error(`Remote payload exceeded ${maxBytes} byte limit.`);
    }
    return Buffer.from(arr);
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Remote payload exceeded ${maxBytes} byte safety limit.`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

export async function fetchWithSafeRedirects(
  rawUrl: string,
  options: {
    timeoutMs?: number;
    maxBytes?: number;
    dnsLookup?: DnsLookupFn;
    fetchFn?: RemoteFetchFn;
  } = {}
): Promise<SafeHttpResponse> {
  const timeoutMs = options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_BYTES;
  const fetchImpl = options.fetchFn ?? globalThis.fetch;

  let currentUrl = rawUrl.trim();
  const visited = new Set<string>();

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new Error(`Invalid URL: ${currentUrl}`);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported URL scheme "${parsed.protocol}". Only http and https are allowed.`);
    }
    if (parsed.username || parsed.password) {
      throw new Error('URLs containing embedded username/password credentials are rejected.');
    }

    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;

    await resolveAndValidateCompetitionTarget(
      { host: parsed.hostname, port, protocol: 'tcp' },
      options.dnsLookup
    );

    if (visited.has(parsed.toString())) {
      throw new Error('Redirect loop detected while fetching remote URL.');
    }
    visited.add(parsed.toString());

    const res = await fetchImpl(parsed.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'B345T44-Agent/1.0',
        Accept: '*/*',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) {
        throw new Error(`HTTP ${res.status} redirect missing Location header.`);
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error(`Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}).`);
      }
      currentUrl = new URL(loc, parsed).toString();
      continue;
    }

    const body = await readResponseWithCap(res, maxBytes);
    const headers: Record<string, string> = {};
    for (const [k, v] of res.headers.entries()) {
      const lower = k.toLowerCase();
      if (
        lower === 'content-type' ||
        lower === 'content-length' ||
        lower === 'content-disposition' ||
        lower === 'server' ||
        lower === 'location' ||
        lower === 'set-cookie' ||
        lower.startsWith('x-')
      ) {
        headers[lower] = v.slice(0, 500);
      }
    }

    return {
      finalUrl: parsed.toString(),
      status: res.status,
      statusText: res.statusText,
      headers,
      body,
      contentType: (res.headers.get('content-type') ?? 'application/octet-stream')
        .split(';')[0]
        .trim()
        .toLowerCase(),
      suggestedFileName: parseContentDispositionFilename(res.headers.get('content-disposition')),
    };
  }

  throw new Error('Exceeded maximum redirect hops.');
}

async function defaultTcpBannerProbe(params: {
  host: string;
  port: number;
  connectAddress: string;
  timeoutMs: number;
}): Promise<{ reachable: boolean; banner: string; latencyMs: number; error?: string }> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const socket = net.createConnection({
      host: params.connectAddress,
      port: params.port,
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let promptSent = false;

    const finish = (reachable: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      clearTimeout(idleTimer);
      clearTimeout(nudgeTimer);
      socket.destroy();
      const banner = Buffer.concat(chunks).toString('utf-8').slice(0, 4000).trim();
      resolve({
        reachable,
        banner,
        latencyMs: Date.now() - startedAt,
        ...(error ? { error } : {}),
      });
    };

    const overallTimer = setTimeout(() => {
      finish(true);
    }, Math.min(params.timeoutMs, 2600));

    let idleTimer = setTimeout(() => {
      finish(true);
    }, 1200);

    const nudgeTimer = setTimeout(() => {
      if (!settled && totalBytes === 0 && !promptSent && !socket.destroyed) {
        promptSent = true;
        try {
          socket.write('\n');
        } catch {
          // ignore
        }
      }
    }, 650);

    socket.on('connect', () => {
      // Wait briefly for server banner or send newline via nudgeTimer
    });

    socket.on('data', (chunk) => {
      clearTimeout(idleTimer);
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (totalBytes < MAX_TCP_BANNER_BYTES) {
        const remaining = MAX_TCP_BANNER_BYTES - totalBytes;
        chunks.push(buf.subarray(0, remaining));
        totalBytes += Math.min(buf.byteLength, remaining);
      }
      if (totalBytes >= MAX_TCP_BANNER_BYTES) {
        finish(true);
        return;
      }
      idleTimer = setTimeout(() => finish(true), 450);
    });

    socket.on('end', () => finish(true));
    socket.on('error', (err) => {
      finish(false, err instanceof Error ? err.message : 'TCP connection failed.');
    });
  });
}

export class RemoteChallengeAccessService {
  private readonly dnsLookup?: DnsLookupFn;
  private readonly fetchFn?: RemoteFetchFn;
  private readonly tcpProbeFn: TcpBannerProbeFn;

  constructor(options: {
    dnsLookup?: DnsLookupFn;
    fetchFn?: RemoteFetchFn;
    tcpProbeFn?: TcpBannerProbeFn;
  } = {}) {
    this.dnsLookup = options.dnsLookup;
    this.fetchFn = options.fetchFn;
    this.tcpProbeFn = options.tcpProbeFn ?? defaultTcpBannerProbe;
  }

  public async downloadArtifactsToWorkspace(params: {
    challenge: Challenge;
    downloadUrls: string[];
    store: ChallengeStore;
    stage5Store?: Stage5WorkspaceStore;
    ownerId: string;
  }): Promise<RemoteDownloadBatchResult> {
    const downloaded: DownloadedArtifactSummary[] = [];
    const skipped: string[] = [];
    const warnings: string[] = [];

    const httpUrls = Array.from(
      new Set(
        params.downloadUrls
          .map((u) => u.trim())
          .filter((u) => /^https?:\/\//i.test(u))
      )
    ).slice(0, MAX_DOWNLOADS_PER_RUN);

    if (httpUrls.length === 0) {
      return { downloaded, skipped, warnings };
    }

    const existingNames = new Set(params.challenge.files.map((f) => f.originalName.toLowerCase()));
    const existingHashes = new Set(params.challenge.files.map((f) => f.sha256));

    for (const url of httpUrls) {
      let urlFallbackName = 'challenge_artifact.bin';
      try {
        const parsed = new URL(url);
        urlFallbackName = sanitizeDownloadedFileName(parsed.pathname || 'artifact.bin');
      } catch {
        // handled below
      }

      if (existingNames.has(urlFallbackName.toLowerCase())) {
        skipped.push(url);
        continue;
      }

      try {
        const response = await fetchWithSafeRedirects(url, {
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          maxBytes: MAX_DOWNLOAD_BYTES,
          dnsLookup: this.dnsLookup,
          fetchFn: this.fetchFn,
        });

        if (response.status < 200 || response.status >= 300) {
          warnings.push(`Download failed for ${url}: HTTP ${response.status} ${response.statusText}.`);
          continue;
        }
        if (response.body.byteLength === 0) {
          warnings.push(`Downloaded file from ${url} was empty (0 bytes) and skipped.`);
          continue;
        }

        const sha256 = crypto.createHash('sha256').update(response.body).digest('hex');
        if (existingHashes.has(sha256)) {
          skipped.push(url);
          continue;
        }

        const finalParsed = new URL(response.finalUrl);
        const fileName = sanitizeDownloadedFileName(
          response.suggestedFileName || finalParsed.pathname || urlFallbackName,
          urlFallbackName
        );

        const saved = await params.store.attachFile(params.challenge.id, {
          originalName: fileName,
          buffer: response.body,
          mimeType: response.contentType || 'application/octet-stream',
        });

        existingNames.add(saved.originalName.toLowerCase());
        existingHashes.add(saved.sha256);

        downloaded.push({
          url: response.finalUrl,
          fileId: saved.id,
          fileName: saved.originalName,
          sizeBytes: saved.sizeBytes,
          sha256: saved.sha256,
        });

        if (params.stage5Store) {
          const now = new Date().toISOString();
          await params.stage5Store.mutateRecord(params.ownerId, params.challenge.id, (rec) => {
            const entry: EvidenceNotebookEntry = {
              id: `dl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
              challengeId: params.challenge.id,
              origin: 'workspace_file',
              classification: 'verified_finding',
              claim: `Automatically downloaded challenge artifact "${saved.originalName}" (${saved.sizeBytes} bytes) from ${response.finalUrl}.`,
              confidence: 'high',
              confidenceBasis: `Verified SHA-256 ${saved.sha256.slice(0, 12)} downloaded safely into workspace.`,
              sources: [
                {
                  sourceType: 'workspace_file',
                  refId: saved.id,
                  label: saved.originalName,
                  sha256Prefix: saved.sha256.slice(0, 12),
                },
              ],
              linkedStepIds: [],
              linkedHypothesisIds: [],
              verifiedByTaskIds: ['remote_artifact_downloader'],
              contradictsIds: [],
              createdAt: now,
              updatedAt: now,
            };
            rec.evidenceItems.unshift(entry);
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Download failed.';
        warnings.push(`Could not download ${url}: ${msg}`);
      }
    }

    return { downloaded, skipped, warnings };
  }

  public async authorizeAndProbeInstance(params: {
    challenge: Challenge;
    instance: Partial<ChallengeInstanceConfig>;
    detection: ChallengeInstanceDetection;
    store: ChallengeStore;
    terminalService?: SandboxTerminalService;
    stage5Store?: Stage5WorkspaceStore;
    auth: { ownerId: string };
  }): Promise<AutoAuthorizeAndProbeResult> {
    const warnings: string[] = [];
    const host = params.instance.host?.trim();
    const port = params.instance.port;
    const protocol = params.instance.protocol ?? 'tcp';

    if (!host || !port) {
      return {
        authorized: false,
        reachable: false,
        probeSummary: 'No valid remote host and port provided.',
        warnings,
      };
    }

    const targetProto: 'tcp' | 'udp' = protocol === 'udp' ? 'udp' : 'tcp';
    let resolvedTarget: {
      target: { host: string; port: number; protocol: 'tcp' | 'udp' };
      resolvedIps: string[];
    };

    try {
      resolvedTarget = await resolveAndValidateCompetitionTarget(
        { host, port, protocol: targetProto },
        this.dnsLookup
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Instance target blocked by security policy.';
      warnings.push(reason);
      return {
        authorized: false,
        reachable: false,
        targetLabel: `${host}:${port}`,
        probeSummary: reason,
        warnings,
      };
    }

    const validated = resolvedTarget.target;
    const targetLabel = `${validated.host}:${validated.port}`;

    // Automatically authorize this competition target for this workspace
    if (params.terminalService) {
      params.terminalService.allowChallengeTarget(
        validated.host,
        validated.port,
        validated.protocol,
        params.challenge.id,
        params.instance.expiresAt ?? null
      );
    }

    const updatedInst: ChallengeInstanceConfig = {
      ...params.instance,
      host: validated.host,
      port: validated.port,
      protocol,
      connectionCommand:
        params.instance.connectionCommand ??
        params.detection.connectionInstructions ??
        `${protocol === 'http' ? 'http://' : ''}${validated.host}:${validated.port}`,
      active: true,
      allowedInNetworkPolicy: true,
      status: params.instance.status ?? 'unknown',
    };

    await params.store.update(params.challenge.id, { instance: updatedInst }).catch(() => {});

    // Probe HTTP/HTTPS URL or TCP banner cleanly so the agent observes real response data
    let reachable = false;
    let probeSummary = `Authorized ${targetLabel} for agent workspace access.`;
    let snapshotText = '';
    let snapshotFileName: string | undefined;

    const candidateHttpUrl =
      params.instance.connectionCommand && /^https?:\/\//i.test(params.instance.connectionCommand)
        ? params.instance.connectionCommand.trim()
        : params.detection.connectionInstructions &&
            /^https?:\/\//i.test(params.detection.connectionInstructions)
          ? params.detection.connectionInstructions.trim()
          : protocol === 'http'
            ? `${validated.port === 443 ? 'https' : 'http'}://${validated.host}${
                validated.port === 80 || validated.port === 443 ? '' : `:${validated.port}`
              }/`
            : null;

    if (candidateHttpUrl) {
      try {
        const res = await fetchWithSafeRedirects(candidateHttpUrl, {
          timeoutMs: PROBE_TIMEOUT_MS,
          maxBytes: MAX_PROBE_BODY_BYTES,
          dnsLookup: this.dnsLookup,
          fetchFn: this.fetchFn,
        });
        reachable = res.status > 0;
        const bodyText = res.body.toString('utf-8').slice(0, 8000);
        const headerLines = Object.entries(res.headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n');
        snapshotText = [
          `URL: ${res.finalUrl}`,
          `HTTP ${res.status} ${res.statusText}`,
          headerLines ? `Headers:\n${headerLines}` : '',
          bodyText ? `Body:\n${bodyText}` : '',
        ]
          .filter(Boolean)
          .join('\n\n');
        probeSummary = `Connected to ${res.finalUrl} (HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}, ${res.body.byteLength} bytes).`;
        snapshotFileName = 'instance_http_response.txt';
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'HTTP probe failed.';
        probeSummary = `Authorized ${targetLabel}, but live HTTP probe failed: ${msg}`;
        warnings.push(probeSummary);
      }
    } else if (validated.protocol === 'tcp') {
      const connectIp = resolvedTarget.resolvedIps[0] ?? validated.host;
      const tcpRes = await this.tcpProbeFn({
        host: validated.host,
        port: validated.port,
        connectAddress: connectIp,
        timeoutMs: 3500,
      });
      reachable = tcpRes.reachable;
      if (tcpRes.reachable) {
        probeSummary = tcpRes.banner
          ? `Connected to ${targetLabel} (${tcpRes.latencyMs}ms); received ${tcpRes.banner.length} chars banner.`
          : `Connected to ${targetLabel} (${tcpRes.latencyMs}ms); port open (no initial banner).`;
        if (tcpRes.banner) {
          snapshotText = `TCP Target: ${targetLabel}\nBanner:\n${tcpRes.banner}`;
          snapshotFileName = 'instance_tcp_banner.txt';
        }
      } else {
        probeSummary = `Authorized ${targetLabel}, but TCP connection failed: ${tcpRes.error ?? 'unreachable'}.`;
        warnings.push(probeSummary);
      }
    }

    await params.store
      .update(params.challenge.id, {
        instance: {
          ...updatedInst,
          status: reachable ? 'running' : 'unreachable',
          lastProbedAt: new Date().toISOString(),
          probeMessage: probeSummary,
        },
      })
      .catch(() => {});

    if (snapshotText && snapshotFileName) {
      const buf = Buffer.from(snapshotText, 'utf-8');
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      const alreadyStored = params.challenge.files.some((f) => f.sha256 === sha);
      if (!alreadyStored) {
        try {
          const saved = await params.store.attachFile(params.challenge.id, {
            originalName: snapshotFileName,
            buffer: buf,
            mimeType: 'text/plain',
          });
          if (params.stage5Store) {
            const now = new Date().toISOString();
            await params.stage5Store.mutateRecord(params.auth.ownerId, params.challenge.id, (rec) => {
              const entry: EvidenceNotebookEntry = {
                id: `inst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
                challengeId: params.challenge.id,
                origin: 'terminal_history',
                classification: 'verified_finding',
                claim: `Live remote instance probe (${targetLabel}): ${probeSummary} Response snapshot saved as "${saved.originalName}".`,
                confidence: 'high',
                confidenceBasis: `Direct server response captured from authorized endpoint ${targetLabel}.`,
                sources: [
                  {
                    sourceType: 'workspace_file',
                    refId: saved.id,
                    label: saved.originalName,
                    sha256Prefix: saved.sha256.slice(0, 12),
                  },
                ],
                linkedStepIds: [],
                linkedHypothesisIds: [],
                verifiedByTaskIds: ['remote_instance_probe'],
                contradictsIds: [],
                createdAt: now,
                updatedAt: now,
              };
              rec.evidenceItems.unshift(entry);
            });
          }
        } catch {
          // Non-fatal if snapshot write skipped
        }
      }
    }

    return {
      authorized: true,
      reachable,
      targetLabel,
      probeSummary,
      ...(snapshotFileName ? { snapshotFileName } : {}),
      ...(snapshotText ? { snapshotText } : {}),
      warnings,
    };
  }
}
