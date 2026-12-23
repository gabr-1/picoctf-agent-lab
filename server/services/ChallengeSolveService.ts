import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  Challenge,
  ChallengeCategory,
  ChallengeFile,
  ChallengeInstanceDetection,
  EvidenceNotebookEntry,
  EvidenceSourceRef,
  OpenCodeHealthStatus,
  PublicAgentRun,
  PublicSolveResult,
  RejectedFlagCandidate,
  SolveTechnicalDetails,
  SpecialistRoleId,
  StartSolveRequest,
  TerminalHistoryEntry,
} from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { SolveRunRepository } from '../interfaces/repositories.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import {
  canAccessChallenge,
  type TerminalAuthContext,
} from '../security/terminalAccessControl.js';
import {
  cleanupOrphanedTempFiles,
  readJsonArraySafe,
  writeJsonFileSafe,
} from '../storage/jsonFilePersistence.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { isLikelyTextBuffer } from './AgentAnalysisService.js';
import {
  AgentOrchestrationError,
  type AgentOrchestratorService,
} from './AgentOrchestratorService.js';
import type { ChallengeInstanceDetectionService } from './ChallengeInstanceDetectionService.js';
import type { EvidenceWorkspaceService } from './EvidenceWorkspaceService.js';
import { classifyCtfTaskCategory } from './IntelligentModelRouter.js';
import type { OpenCodeService } from './OpenCodeService.js';
import { RemoteChallengeAccessService } from './RemoteChallengeAccessService.js';
import { selectRelevantSpecialists } from './specialists/SpecialistAgents.js';
import type { VerificationEngineService } from './VerificationEngineService.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_SOLVE_RECORDS = 100;
const MAX_ANALYZED_FILES = 10;
const MAX_ANALYZED_FILE_BYTES = 256 * 1024;

export class ChallengeSolveError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'ChallengeSolveError';
    this.statusCode = statusCode;
  }
}

interface InternalSolveRecord {
  ownerId: string;
  cancelled: boolean;
  requestMeta?: {
    objective?: string;
    instructions?: string;
    officialLinks?: string[];
    modelChoice?: string;
  };
  publicResult: PublicSolveResult;
}

function isPersistedSolveRecord(value: unknown): value is InternalSolveRecord {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Partial<InternalSolveRecord>;
  return (
    typeof rec.ownerId === 'string' &&
    Boolean(rec.publicResult) &&
    typeof rec.publicResult?.solveId === 'string' &&
    typeof rec.publicResult?.challengeId === 'string'
  );
}

function buildOpenRouterTriageSummary(
  challenge: Challenge,
  inspectedArtifacts: string[],
  agentRun: PublicAgentRun | null,
  deterministicCount: number
): string {
  const parts: string[] = [
    `Challenge: "${challenge.title}" (category: ${challenge.category}).`,
    `Description: ${challenge.description.slice(0, 600)}`,
    inspectedArtifacts.length > 0
      ? `Attached workspace artifacts inspected: ${inspectedArtifacts.join(', ')}.`
      : 'Attached workspace artifacts: none.',
    deterministicCount > 0
      ? `Deterministic workspace scan found ${deterministicCount} candidate flag match(es).`
      : 'Deterministic workspace scan has not yet verified a candidate flag.',
  ];

  if (agentRun) {
    const taskSummaries = agentRun.tasks
      .filter((t) => t.status === 'completed' && t.summary)
      .slice(0, 3)
      .map((t) => `- ${t.displayName}: ${(t.summary ?? '').slice(0, 260)}`);
    if (taskSummaries.length > 0) {
      parts.push(`Specialist findings from pass 1:\n${taskSummaries.join('\n')}`);
    }
    const questions = agentRun.report?.unresolvedQuestions?.slice(0, 3) ?? [];
    if (questions.length > 0) {
      parts.push(`Open questions:\n${questions.map((q) => `- ${q.slice(0, 200)}`).join('\n')}`);
    }
  } else {
    parts.push('Specialist orchestration pass 1 did not produce findings.');
  }

  return parts.join('\n\n').slice(0, 3200);
}

function isFollowUpWorthy(
  openCodeText: string,
  proposedFilesCount: number,
  pass1Run: PublicAgentRun | null,
  hasUniqueProvenantCandidate: boolean
): boolean {
  if (hasUniqueProvenantCandidate) return false;
  if (!pass1Run || pass1Run.status !== 'completed') {
    return false;
  }
  const trimmed = openCodeText.trim();
  if (proposedFilesCount > 0) return true;
  if (trimmed.length < 40) return false;
  const leadSignal = /\b(base64|base32|rot13|caesar|xor|hex|cipher|offset|header|magic|cookie|jwt|sqli|xss|ssti|buffer|overflow|gadget|endian|decode|decrypt|endpoint|route|script|payload|flag|picoctf\{)\b/i;
  return leadSignal.test(trimmed);
}

function isFatalOpenRouterError(message: string | undefined): boolean {
  if (!message) return false;
  return /no .*api key|not configured|spending ceiling|no eligible .*model|401|403/i.test(message);
}

interface ProvenantFlagCandidate {
  flag: string;
  provenanceType:
    | 'workspace_file_match'
    | 'workspace_file_decoded'
    | 'terminal_output_match'
    | 'deterministic_cipher_decode';
  sourceRef: EvidenceSourceRef;
  explanation: string;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractFlagPrefix(flagFormat: string): string {
  const match = flagFormat.trim().match(/^([A-Za-z0-9_-]{2,24})\{/);
  return match?.[1] ?? 'picoCTF';
}

function buildFlagRegex(flagFormat: string): RegExp {
  const prefix = extractFlagPrefix(flagFormat);
  const prefixes = Array.from(new Set([prefix, 'picoCTF', 'CTF', 'flag']));
  const alternation = prefixes.map(escapeRegex).join('|');
  return new RegExp(`\\b(?:${alternation})\\{[^}\\s\\r\\n]{2,160}\\}`, 'gi');
}

function isPlaceholderFlag(candidate: string): boolean {
  const braceStart = candidate.indexOf('{');
  const braceEnd = candidate.lastIndexOf('}');
  if (braceStart < 0 || braceEnd <= braceStart + 1) {
    return true;
  }
  const inner = candidate.slice(braceStart + 1, braceEnd).trim().toLowerCase();
  if (!inner || inner.length < 2) return true;
  if (/^\.+$/.test(inner)) return true;
  if (/^x+$/.test(inner)) return true;
  if (
    [
      'example',
      'example_flag',
      'your_flag_here',
      'flag_here',
      'insert_flag_here',
      'placeholder',
      'test_flag',
      'redacted',
      'fake_flag',
      'dummy',
      'todo',
    ].includes(inner)
  ) {
    return true;
  }
  return false;
}

function extractCandidateFlags(text: string, flagFormat: string): string[] {
  if (!text) return [];
  const regex = buildFlagRegex(flagFormat);
  const matches = text.match(regex) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of matches) {
    if (isPlaceholderFlag(m)) continue;
    if (!seen.has(m)) {
      seen.add(m);
      out.push(m);
    }
  }
  return out;
}

function extractPrintableAscii(buf: Buffer): string {
  let out = '';
  let run = '';
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if ((b >= 0x20 && b <= 0x7e) || b === 0x0a || b === 0x0d || b === 0x09) {
      run += String.fromCharCode(b);
    } else {
      if (run.length >= 6) {
        out += `${run}\n`;
      }
      run = '';
    }
  }
  if (run.length >= 6) {
    out += run;
  }
  return out;
}

function applyCaesarShift(text: string, shift: number): string {
  let result = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      result += String.fromCharCode(((code - 65 - shift + 26) % 26) + 65);
    } else if (code >= 97 && code <= 122) {
      result += String.fromCharCode(((code - 97 - shift + 26) % 26) + 97);
    } else {
      result += text[i];
    }
  }
  return result;
}

function decodeBase32(input: string): string | null {
  const clean = input.toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  if (clean.length < 16 || !/^[A-Z2-7]+$/.test(clean)) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const buf = Buffer.from(bytes);
  return isLikelyTextBuffer(buf) ? buf.toString('utf-8') : null;
}

function trySafeDeterministicDecodes(
  rawText: string,
  flagFormat: string,
  sourceLabel: string
): Array<{ flag: string; method: string }> {
  const found: Array<{ flag: string; method: string }> = [];
  const seen = new Set<string>();

  const recordMatches = (decoded: string, method: string) => {
    for (const flag of extractCandidateFlags(decoded, flagFormat)) {
      if (!seen.has(flag)) {
        seen.add(flag);
        found.push({ flag, method });
      }
    }
  };

  const clipped = rawText.slice(0, 64 * 1024);

  // 1. URL percent-decode
  if (/%[0-9A-Fa-f]{2}/.test(clipped)) {
    try {
      recordMatches(decodeURIComponent(clipped), `URL percent-decoding on ${sourceLabel}`);
    } catch {
      // Ignore malformed escapes
    }
  }

  // 2. Reversed string
  const reversed = clipped.split('').reverse().join('');
  recordMatches(reversed, `reverse-string transform on ${sourceLabel}`);

  // 3. Caesar / ROT1..ROT25
  for (let shift = 1; shift < 26; shift += 1) {
    const shifted = applyCaesarShift(clipped, shift);
    recordMatches(
      shifted,
      shift === 13
        ? `ROT13 substitution decoding on ${sourceLabel}`
        : `Caesar shift (-${shift}) decoding on ${sourceLabel}`
    );
  }

  // 4. Base64 & Base64URL tokens
  const b64Tokens = clipped.match(/[A-Za-z0-9+/_-]{12,}={0,2}/g) ?? [];
  for (const tok of b64Tokens.slice(0, 40)) {
    try {
      const normalized = tok.replace(/-/g, '+').replace(/_/g, '/');
      const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
      const buf = Buffer.from(padded, 'base64');
      if (buf.length >= 6 && isLikelyTextBuffer(buf)) {
        const decoded = buf.toString('utf-8');
        recordMatches(decoded, `Base64 decoding on ${sourceLabel}`);
        // Check one nested Caesar/reverse step inside decoded base64
        recordMatches(
          applyCaesarShift(decoded, 13),
          `Base64 + ROT13 decoding on ${sourceLabel}`
        );
      }
    } catch {
      // Ignore invalid base64 token
    }
  }

  // 5. Base32 tokens
  const b32Tokens = clipped.match(/\b[A-Z2-7]{16,}={0,6}\b/g) ?? [];
  for (const tok of b32Tokens.slice(0, 20)) {
    const decoded = decodeBase32(tok);
    if (decoded) {
      recordMatches(decoded, `Base32 decoding on ${sourceLabel}`);
    }
  }

  // 6. Hexadecimal tokens (with optional spaces / 0x prefix)
  const compactHexTokens =
    clipped.replace(/\b0x/gi, '').match(/(?:[0-9a-fA-F]{2}[\s:]?){8,256}/g) ?? [];
  for (const rawHex of compactHexTokens.slice(0, 30)) {
    const cleanHex = rawHex.replace(/[\s:]/g, '');
    if (cleanHex.length < 16 || cleanHex.length % 2 !== 0) continue;
    try {
      const buf = Buffer.from(cleanHex, 'hex');
      if (isLikelyTextBuffer(buf)) {
        recordMatches(buf.toString('utf-8'), `hexadecimal decoding on ${sourceLabel}`);
      }
      // Single-byte XOR over hex buffer (for small hex-encoded ciphertexts)
      if (buf.length >= 8 && buf.length <= 256) {
        for (let key = 1; key <= 255; key += 1) {
          const xored = Buffer.alloc(buf.length);
          for (let i = 0; i < buf.length; i += 1) {
            xored[i] = buf[i] ^ key;
          }
          if (isLikelyTextBuffer(xored)) {
            recordMatches(
              xored.toString('utf-8'),
              `single-byte XOR (key=0x${key.toString(16).padStart(2, '0')}) on hex from ${sourceLabel}`
            );
          }
        }
      }
    } catch {
      // Ignore
    }
  }

  // 7. Binary 8-bit sequences
  const binaryRuns = clipped.match(/(?:[01]{8}[\s,]*){8,256}/g) ?? [];
  for (const rawBin of binaryRuns.slice(0, 10)) {
    const groups = rawBin.match(/[01]{8}/g) ?? [];
    if (groups.length < 8) continue;
    const buf = Buffer.from(groups.map((b) => Number.parseInt(b, 2)));
    if (isLikelyTextBuffer(buf)) {
      recordMatches(buf.toString('utf-8'), `8-bit binary ASCII decoding on ${sourceLabel}`);
    }
  }

  // 8. Decimal ASCII byte sequences
  const decRuns = clipped.match(/(?:\b(?:3[2-9]|[4-9]\d|1[01]\d|12[0-6])\b[\s,]+){8,256}/g) ?? [];
  for (const rawDec of decRuns.slice(0, 10)) {
    const nums = rawDec
      .trim()
      .split(/[\s,]+/)
      .map((n) => Number.parseInt(n, 10))
      .filter((n) => Number.isInteger(n) && n >= 9 && n <= 126);
    if (nums.length < 8) continue;
    const buf = Buffer.from(nums);
    if (isLikelyTextBuffer(buf)) {
      recordMatches(buf.toString('utf-8'), `decimal ASCII decoding on ${sourceLabel}`);
    }
  }

  return found;
}

export interface ChallengeSolveServiceDeps {
  store: ChallengeStore;
  stage5Store: Stage5WorkspaceStore;
  orchestratorService: AgentOrchestratorService;
  verificationService: VerificationEngineService;
  detectionService: ChallengeInstanceDetectionService;
  evidenceWorkspaceService?: EvidenceWorkspaceService;
  openCodeService?: OpenCodeService;
  terminalService?: SandboxTerminalService;
  providerRegistry?: ProviderRegistry;
  remoteAccessService?: RemoteChallengeAccessService;
  dataDir?: string;
}

export class ChallengeSolveService {
  private readonly store: ChallengeStore;
  private readonly stage5Store: Stage5WorkspaceStore;
  private readonly orchestratorService: AgentOrchestratorService;
  private readonly verificationService: VerificationEngineService;
  private readonly detectionService: ChallengeInstanceDetectionService;
  private readonly evidenceWorkspaceService?: EvidenceWorkspaceService;
  private readonly openCodeService?: OpenCodeService;
  private readonly terminalService?: SandboxTerminalService;
  private readonly providerRegistry?: ProviderRegistry;
  private readonly remoteAccessService: RemoteChallengeAccessService;
  private readonly solveRepo?: SolveRunRepository;
  private readonly persistencePath: string | null;
  private readonly solves = new Map<string, InternalSolveRecord>();
  private readonly latestSolveByChallenge = new Map<string, string>();
  private readonly activePromises = new Map<string, Promise<void>>();
  private writeQueue: Promise<void> = Promise.resolve();
  private repoHydrated = false;
  private hydratePromise: Promise<void> | null = null;
  private initialized = false;

  constructor(deps: ChallengeSolveServiceDeps & { solveRepo?: SolveRunRepository }) {
    this.store = deps.store;
    this.stage5Store = deps.stage5Store;
    this.orchestratorService = deps.orchestratorService;
    this.verificationService = deps.verificationService;
    this.detectionService = deps.detectionService;
    this.evidenceWorkspaceService = deps.evidenceWorkspaceService;
    this.openCodeService = deps.openCodeService;
    this.terminalService = deps.terminalService;
    this.providerRegistry = deps.providerRegistry;
    this.remoteAccessService = deps.remoteAccessService ?? new RemoteChallengeAccessService();
    this.solveRepo = deps.solveRepo;
    this.persistencePath = deps.dataDir
      ? path.join(deps.dataDir, 'solve-runs', 'solves.json')
      : null;
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    if (this.solveRepo) {
      // Lazy pool rule: do NOT probe PostgreSQL during server startup.
      return;
    }
    if (!this.persistencePath) return;

    await cleanupOrphanedTempFiles(path.dirname(this.persistencePath), 'solves.json');
    const loaded = await readJsonArraySafe<InternalSolveRecord>(
      this.persistencePath,
      isPersistedSolveRecord
    );

    const now = new Date().toISOString();
    let recoveredRunning = false;
    const ordered = loaded.items.sort((a, b) =>
      a.publicResult.startedAt.localeCompare(b.publicResult.startedAt)
    );

    for (const item of ordered) {
      const normalized: InternalSolveRecord = {
        ...item,
        cancelled: Boolean(item.cancelled),
        publicResult: { ...item.publicResult },
      };

      if (normalized.publicResult.status === 'running') {
        recoveredRunning = true;
        normalized.publicResult = {
          ...normalized.publicResult,
          status: 'failed',
          outcome: 'failed',
          stage: 'failed',
          verified: false,
          verifiedFlag: null,
          shortExplanation:
            'The server restarted before this solve run finished. Retry to continue using preserved workspace evidence.',
          verificationSummary: 'Run interrupted by server restart.',
          unresolvedReasons: [
            'Previous solve run was interrupted by a server restart before verification completed.',
          ],
          warnings: Array.from(
            new Set([
              ...(normalized.publicResult.warnings ?? []),
              'Interrupted by server restart; workspace files and prior evidence were preserved.',
            ])
          ),
          completedAt: now,
          updatedAt: now,
        };
      }

      this.solves.set(normalized.publicResult.solveId, normalized);
      this.latestSolveByChallenge.set(
        `${normalized.ownerId}:${normalized.publicResult.challengeId}`,
        normalized.publicResult.solveId
      );
    }

    this.enforceRetention();
    if (recoveredRunning) {
      await this.persistNow();
    }
  }

  public async ensureHydrated(): Promise<void> {
    if (!this.solveRepo || this.repoHydrated) return;
    if (!this.hydratePromise) {
      const repo = this.solveRepo;
      this.hydratePromise = repo
        .listSolveRuns()
        .then(async (rows) => {
          const now = new Date().toISOString();
          const ordered = [...rows].sort((a, b) =>
            a.publicResult.startedAt.localeCompare(b.publicResult.startedAt)
          );
          for (const item of ordered) {
            const normalized: InternalSolveRecord = {
              ownerId: item.ownerId,
              cancelled: Boolean(item.cancelled),
              publicResult: { ...item.publicResult },
            };
            if (normalized.publicResult.status === 'running') {
              normalized.publicResult = {
                ...normalized.publicResult,
                status: 'failed',
                outcome: 'failed',
                stage: 'failed',
                verified: false,
                verifiedFlag: null,
                shortExplanation:
                  'The server restarted before this solve run finished. Retry to continue using preserved workspace evidence.',
                verificationSummary: 'Run interrupted by server restart.',
                unresolvedReasons: [
                  'Previous solve run was interrupted by a server restart before verification completed.',
                ],
                warnings: Array.from(
                  new Set([
                    ...(normalized.publicResult.warnings ?? []),
                    'Interrupted by server restart; workspace files and prior evidence were preserved.',
                  ])
                ),
                completedAt: now,
                updatedAt: now,
              };
              await repo.upsertSolveRun({
                ownerId: normalized.ownerId,
                cancelled: normalized.cancelled,
                publicResult: normalized.publicResult,
              }).catch(() => {});
            }
            this.solves.set(normalized.publicResult.solveId, normalized);
            this.latestSolveByChallenge.set(
              `${normalized.ownerId}:${normalized.publicResult.challengeId}`,
              normalized.publicResult.solveId
            );
          }
          this.enforceRetention();
          this.repoHydrated = true;
        })
        .catch((err) => {
          this.hydratePromise = null;
          throw err;
        });
    }
    await this.hydratePromise;
  }

  public async flushPersistence(): Promise<void> {
    await this.writeQueue.catch(() => {});
  }

  private schedulePersist(): void {
    if (this.solveRepo) {
      const repo = this.solveRepo;
      const snapshot = Array.from(this.solves.values()).map((rec) => ({
        ownerId: rec.ownerId,
        cancelled: rec.cancelled,
        publicResult: structuredClone(rec.publicResult),
      }));
      this.writeQueue = this.writeQueue
        .catch(() => {})
        .then(async () => {
          for (const rec of snapshot) {
            await repo.upsertSolveRun(rec);
          }
        })
        .catch((err) => {
          console.warn(
            '[ChallengeSolveService] Failed to persist solve runs to PostgreSQL:',
            err instanceof Error ? err.message : String(err)
          );
        });
      return;
    }
    if (!this.persistencePath) return;
    const filePath = this.persistencePath;
    const snapshot = Array.from(this.solves.values()).map((rec) => structuredClone(rec));
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(() => writeJsonFileSafe(filePath, snapshot))
      .catch((err) => {
        console.warn(
          '[ChallengeSolveService] Failed to persist solve runs:',
          err instanceof Error ? err.message : String(err)
        );
      });
  }

  private async persistNow(): Promise<void> {
    this.schedulePersist();
    await this.flushPersistence();
  }

  public async startSolve(
    request: StartSolveRequest,
    auth: TerminalAuthContext
  ): Promise<PublicSolveResult> {
    await this.ensureHydrated();
    if (!SAFE_ID_REGEX.test(request.challengeId)) {
      throw new ChallengeSolveError('Invalid challenge identifier.', 400);
    }

    let challenge = await this.store.getById(request.challengeId);
    if (!challenge) {
      throw new ChallengeSolveError('Challenge not found.', 404);
    }
    if (!canAccessChallenge(challenge, auth)) {
      throw new ChallengeSolveError('Cross-user challenge access denied.', 403);
    }

    if (
      !challenge.ownerId &&
      (auth.via === 'local-dev' || auth.via === 'bearer-token') &&
      this.store.adoptLegacyChallenge
    ) {
      const adopted = await this.store.adoptLegacyChallenge(challenge.id, auth.ownerId);
      if (adopted) {
        challenge = adopted;
      }
    }

    // Duplicate-submission protection: reuse active running solve for same owner + challenge unless explicitly allowed
    const latestId = this.latestSolveByChallenge.get(`${auth.ownerId}:${challenge.id}`);
    if (request.allowDuplicate !== true && latestId) {
      const existing = this.solves.get(latestId);
      if (existing && existing.publicResult.status === 'running' && !existing.cancelled) {
        return structuredClone(existing.publicResult);
      }
    }

    const solveId = `slv_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = new Date().toISOString();

    const taskCategory = classifyCtfTaskCategory(challenge, request.objective);
    const selection = selectRelevantSpecialists(challenge, taskCategory, request.objective);
    const initialSpecialists = selection.selected.map((s) => s.role);

    const record: InternalSolveRecord = {
      ownerId: auth.ownerId,
      cancelled: false,
      requestMeta: {
        ...(request.objective ? { objective: request.objective } : {}),
        ...(request.instructions ? { instructions: request.instructions } : {}),
        ...(request.officialLinks ? { officialLinks: request.officialLinks } : {}),
        ...(request.modelChoice ? { modelChoice: request.modelChoice } : {}),
      },
      publicResult: {
        solveId,
        challengeId: challenge.id,
        challengeTitle: challenge.title,
        detectedCategory: challenge.category,
        stage: 'analyzing_challenge',
        status: 'running',
        outcome: 'pending',
        verified: false,
        verifiedFlag: null,
        shortExplanation: '',
        verificationSummary: 'Analyzing challenge details and workspace artifacts.',
        unresolvedReasons: [],
        rejectedCandidates: [],
        selectedSpecialists: initialSpecialists,
        openCodeUsed: false,
        openCodeStatusReason: 'Pending check.',
        ...(challenge.instanceDetection ? { instanceDetection: challenge.instanceDetection } : {}),
        evidenceSummary: {
          fileCount: challenge.files.length,
          inspectedArtifacts: [],
          evidenceCount: 0,
          contradictionCount: 0,
          verifiedFindingCount: 0,
        },
        warnings: [],
        startedAt: now,
        updatedAt: now,
      },
    };

    this.solves.set(solveId, record);
    this.latestSolveByChallenge.set(`${auth.ownerId}:${challenge.id}`, solveId);
    this.enforceRetention();
    this.schedulePersist();

    const promise = this.executeSolve(solveId, challenge, request, auth).finally(() => {
      this.activePromises.delete(solveId);
    });
    this.activePromises.set(solveId, promise);

    return structuredClone(record.publicResult);
  }

  public async retrySolveForOwner(
    solveId: string,
    auth: TerminalAuthContext
  ): Promise<PublicSolveResult> {
    if (!SAFE_ID_REGEX.test(solveId)) {
      throw new ChallengeSolveError('Solve run not found.', 404);
    }
    const existing = this.solves.get(solveId);
    if (!existing) {
      throw new ChallengeSolveError('Solve run not found.', 404);
    }
    if (existing.ownerId !== auth.ownerId) {
      throw new ChallengeSolveError('Cross-user solve access denied.', 403);
    }

    return this.startSolve(
      {
        challengeId: existing.publicResult.challengeId,
        ...(existing.requestMeta?.objective ? { objective: existing.requestMeta.objective } : {}),
        ...(existing.requestMeta?.instructions
          ? { instructions: existing.requestMeta.instructions }
          : {}),
        ...(existing.requestMeta?.officialLinks
          ? { officialLinks: existing.requestMeta.officialLinks }
          : {}),
        ...(existing.requestMeta?.modelChoice
          ? { modelChoice: existing.requestMeta.modelChoice }
          : {}),
        allowDuplicate: false,
      },
      auth
    );
  }

  public async listSolvesForOwner(ownerId: string, limit = 25): Promise<PublicSolveResult[]> {
    await this.ensureHydrated();
    return Array.from(this.solves.values())
      .filter((r) => r.ownerId === ownerId)
      .sort((a, b) => b.publicResult.startedAt.localeCompare(a.publicResult.startedAt))
      .slice(0, Math.max(1, Math.min(limit, 100)))
      .map((r) => structuredClone(r.publicResult));
  }

  public async getSolveForOwner(solveId: string, ownerId: string): Promise<PublicSolveResult> {
    await this.ensureHydrated();
    if (!SAFE_ID_REGEX.test(solveId)) {
      throw new ChallengeSolveError('Solve run not found.', 404);
    }
    const rec = this.solves.get(solveId);
    if (!rec) {
      throw new ChallengeSolveError('Solve run not found.', 404);
    }
    if (rec.ownerId !== ownerId) {
      throw new ChallengeSolveError('Cross-user solve access denied.', 403);
    }
    return structuredClone(rec.publicResult);
  }

  public async getLatestSolveForChallenge(
    challengeId: string,
    auth: TerminalAuthContext
  ): Promise<PublicSolveResult | null> {
    await this.ensureHydrated();
    if (!SAFE_ID_REGEX.test(challengeId)) {
      throw new ChallengeSolveError('Invalid challenge identifier.', 400);
    }
    const challenge = await this.store.getById(challengeId);
    if (!challenge) {
      throw new ChallengeSolveError('Challenge not found.', 404);
    }
    if (!canAccessChallenge(challenge, auth)) {
      throw new ChallengeSolveError('Cross-user challenge access denied.', 403);
    }
    const solveId = this.latestSolveByChallenge.get(`${auth.ownerId}:${challenge.id}`);
    if (!solveId) {
      return null;
    }
    const rec = this.solves.get(solveId);
    return rec ? structuredClone(rec.publicResult) : null;
  }

  public async waitForSolve(solveId: string): Promise<PublicSolveResult | null> {
    const active = this.activePromises.get(solveId);
    if (active) {
      await active.catch(() => {});
    }
    await this.flushPersistence();
    const rec = this.solves.get(solveId);
    return rec ? structuredClone(rec.publicResult) : null;
  }

  public async cancelSolveForOwner(
    solveId: string,
    ownerId: string
  ): Promise<PublicSolveResult> {
    const rec = this.solves.get(solveId);
    if (!rec) {
      throw new ChallengeSolveError('Solve run not found.', 404);
    }
    if (rec.ownerId !== ownerId) {
      throw new ChallengeSolveError('Cross-user solve access denied.', 403);
    }
    rec.cancelled = true;
    if (rec.publicResult.status === 'running') {
      if (rec.publicResult.agentRunId) {
        await this.orchestratorService
          .cancelRunForOwner(rec.publicResult.agentRunId, ownerId)
          .catch(() => {});
      }
      const now = new Date().toISOString();
      rec.publicResult = {
        ...rec.publicResult,
        status: 'cancelled',
        outcome: 'failed',
        stage: 'failed',
        verificationSummary: 'Challenge solve was cancelled before verification completed.',
        completedAt: now,
        updatedAt: now,
      };
      this.schedulePersist();
    }
    return structuredClone(rec.publicResult);
  }

  public deleteByChallenge(challengeId: string, ownerId?: string): void {
    let changed = false;
    for (const [solveId, rec] of this.solves.entries()) {
      if (rec.publicResult.challengeId === challengeId && (!ownerId || rec.ownerId === ownerId)) {
        rec.cancelled = true;
        this.solves.delete(solveId);
        changed = true;
      }
    }
    if (ownerId) {
      this.latestSolveByChallenge.delete(`${ownerId}:${challengeId}`);
    } else {
      for (const key of this.latestSolveByChallenge.keys()) {
        if (key.endsWith(`:${challengeId}`)) {
          this.latestSolveByChallenge.delete(key);
        }
      }
    }
    if (this.solveRepo) {
      void this.solveRepo.deleteByChallengeId(challengeId).catch(() => {});
    }
    if (changed) {
      this.schedulePersist();
    }
  }

  private updateRecord(solveId: string, patch: Partial<PublicSolveResult>): void {
    const rec = this.solves.get(solveId);
    if (!rec) return;
    rec.publicResult = {
      ...rec.publicResult,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.schedulePersist();
  }

  private enforceRetention(): void {
    if (this.solves.size <= MAX_SOLVE_RECORDS) return;
    const keys = Array.from(this.solves.keys());
    const toRemove = keys.slice(0, keys.length - MAX_SOLVE_RECORDS);
    for (const k of toRemove) {
      this.solves.delete(k);
    }
  }

  private isOpenRouterConfigured(completedAgentRun: PublicAgentRun | null): boolean {
    if (this.providerRegistry) {
      const summaries = this.providerRegistry.listProviderSummaries();
      return summaries.some((p) => p.configured);
    }
    if (!completedAgentRun) return false;
    if (completedAgentRun.usageSummary.totalCalls > 0) return true;
    return !/api key|not configured/i.test(completedAgentRun.error ?? '');
  }

  private async executeSolve(
    solveId: string,
    initialChallenge: Challenge,
    request: StartSolveRequest,
    auth: TerminalAuthContext
  ): Promise<void> {
    const rec = this.solves.get(solveId);
    if (!rec) return;

    const warnings: string[] = [];
    const executionErrors: string[] = [];
    let challenge = initialChallenge;
    let iterationsCompleted = 1;

    let openRouterError: string | undefined;
    let openCodeError: string | undefined;
    let openCodeHealth: OpenCodeHealthStatus | null = null;
    let openCodeSessionId: string | undefined;
    let openCodeProposedFilesCount = 0;
    let openCodeFindingsRecordedCount = 0;

    const workspacePath = await this.store.resolveWorkspacePath(challenge.id).catch(() => null);
    const terminalStatus = this.terminalService?.getStatus() ?? null;
    const workspaceReady = Boolean(workspacePath);
    const terminalConnected = Boolean(
      terminalStatus &&
        (terminalStatus.activeDriver === 'remote-sandbox'
          ? terminalStatus.executionConnectionState === 'CONNECTED'
          : workspaceReady)
    );

    const buildTechnicalDetails = (
      agentRun: PublicAgentRun | null,
      openCodeStatusReason: string
    ): SolveTechnicalDetails => {
      const configured = this.isOpenRouterConfigured(agentRun);
      let openRouterStatus: SolveTechnicalDetails['openRouter']['status'] = 'unconfigured';
      if (agentRun) {
        if (agentRun.status === 'completed') openRouterStatus = 'completed';
        else if (agentRun.status === 'failed') openRouterStatus = configured ? 'failed' : 'unconfigured';
        else openRouterStatus = 'skipped';
      } else if (configured) {
        openRouterStatus = openRouterError ? 'failed' : 'skipped';
      }

      const effectiveChallengeNetworkMode = this.terminalService
        ? this.terminalService.getChallengeNetworkPolicySummary(challenge.id).networkMode
        : terminalStatus?.networkMode ?? 'offline';

      return {
        workspace: {
          workspaceId: challenge.id,
          ready: workspaceReady,
          fileCount: challenge.files.length,
          terminalDriver: terminalStatus?.activeDriver ?? 'unavailable',
          terminalConnected,
          networkMode: effectiveChallengeNetworkMode,
        },
        openRouter: {
          configured,
          status: openRouterStatus,
          modelsUsed: agentRun?.usageSummary.modelsUsed ?? [],
          totalCalls: agentRun?.usageSummary.totalCalls ?? 0,
          maxCallsBudget: agentRun?.usageSummary.maxCallsBudget ?? 0,
          actualTotalTokens: agentRun?.usageSummary.actualTotalTokens ?? 0,
          estimatedPromptTokensTotal: agentRun?.usageSummary.estimatedPromptTokensTotal ?? 0,
          providerReportedCostUsd: agentRun?.usageSummary.providerReportedCostUsd ?? null,
          estimatedCostUsd: agentRun?.usageSummary.estimatedCostUsd ?? null,
          usdCeiling: agentRun?.usageSummary.usdCeiling ?? null,
          freeOnlyDefault: agentRun?.usageSummary.freeOnlyDefault ?? true,
          ...(openRouterError ? { error: openRouterError } : {}),
        },
        openCode: {
          enabled: openCodeHealth?.enabled ?? false,
          available: openCodeHealth?.available ?? false,
          mode: openCodeHealth?.mode ?? 'disabled',
          ...(openCodeHealth?.connectionMode
            ? { connectionMode: openCodeHealth.connectionMode }
            : {}),
          ...(openCodeSessionId ? { sessionId: openCodeSessionId } : {}),
          proposedFilesCount: openCodeProposedFilesCount,
          findingsRecordedCount: openCodeFindingsRecordedCount,
          statusReason: openCodeStatusReason,
          ...(openCodeError ? { error: openCodeError } : {}),
        },
        specialists: (agentRun?.tasks ?? []).map((t) => ({
          role: t.role,
          displayName: t.displayName,
          status: t.status,
          ...(t.selectedModel ? { selectedModel: t.selectedModel } : {}),
          findingsCount: t.findingsCount,
          ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
          ...(t.error ? { error: t.error } : {}),
        })),
        executionErrors: Array.from(new Set(executionErrors)).slice(0, 12),
        iterationsCompleted,
      };
    };

    try {
      // ===== STAGE 1: ANALYZE CHALLENGE, INSTANCE DETECTION & BOUNDED WORKSPACE INSPECTION =====
      const detectionResult = await this.detectionService.detectForStoredChallenge(challenge, {
        instructions: request.instructions,
        officialLinks: request.officialLinks,
        useAi: false,
        modelChoice: request.modelChoice,
      });

      const detectedCategory: ChallengeCategory =
        detectionResult.detection.categoryConfidence !== 'low'
          ? detectionResult.detection.detectedCategory
          : challenge.category;

      const updatedChallenge = await this.store.update(challenge.id, {
        ...(detectedCategory !== challenge.category ? { category: detectedCategory } : {}),
        instanceDetection: detectionResult.detection,
        ...(!challenge.instance && detectionResult.proposedInstance
          ? {
              instance: {
                host: detectionResult.proposedInstance.host,
                port: detectionResult.proposedInstance.port,
                protocol: detectionResult.proposedInstance.protocol,
                connectionCommand: detectionResult.proposedInstance.connectionCommand,
                active: true,
                status: 'unknown',
                allowedInNetworkPolicy: false,
              },
            }
          : {}),
      });
      if (updatedChallenge) {
        challenge = updatedChallenge;
      }

      // Automatically fetch any submitted remote downloadable challenge files safely into workspace
      const remoteDownloadUrls = detectionResult.detection.downloadableFiles.filter((item) =>
        /^https?:\/\//i.test(item)
      );
      if (remoteDownloadUrls.length > 0) {
        this.updateRecord(solveId, {
          verificationSummary: `Downloading ${remoteDownloadUrls.length} submitted challenge artifact link(s) safely into workspace.`,
        });
        const dlBatch = await this.remoteAccessService.downloadArtifactsToWorkspace({
          challenge,
          downloadUrls: remoteDownloadUrls,
          store: this.store,
          stage5Store: this.stage5Store,
          ownerId: auth.ownerId,
        });
        if (dlBatch.warnings.length > 0) {
          warnings.push(...dlBatch.warnings);
        }
        if (dlBatch.downloaded.length > 0) {
          const refreshedAfterDl = await this.store.getById(challenge.id);
          if (refreshedAfterDl) challenge = refreshedAfterDl;
        }
      }

      // Automatically authorize and probe any detected public competition instance for agent access
      const targetInstance = challenge.instance ?? detectionResult.proposedInstance;
      if (targetInstance?.host && targetInstance?.port) {
        this.updateRecord(solveId, {
          verificationSummary: `Authorizing and probing remote challenge target ${targetInstance.host}:${targetInstance.port}.`,
        });
        const probeRes = await this.remoteAccessService.authorizeAndProbeInstance({
          challenge,
          instance: targetInstance,
          detection: detectionResult.detection,
          store: this.store,
          terminalService: this.terminalService,
          stage5Store: this.stage5Store,
          auth,
        });
        if (probeRes.warnings.length > 0) {
          warnings.push(...probeRes.warnings);
        }
        const refreshedAfterProbe = await this.store.getById(challenge.id);
        if (refreshedAfterProbe) challenge = refreshedAfterProbe;
      }

      const terminalHistory = this.terminalService
        ? await this.terminalService.getHistory(challenge.id, auth.ownerId)
        : [];

      const inspection = await this.inspectChallengeArtifacts(challenge, terminalHistory);

      this.updateRecord(solveId, {
        detectedCategory: challenge.category,
        instanceDetection: detectionResult.detection,
        evidenceSummary: {
          ...rec.publicResult.evidenceSummary,
          fileCount: challenge.files.length,
          inspectedArtifacts: inspection.inspectedArtifacts,
        },
        technicalDetails: buildTechnicalDetails(null, 'Pending check.'),
      });

      if (rec.cancelled) return;

      // ===== STAGE 2: SPECIALISTS WORKING + SHARED EVIDENCE + COORDINATED OPENCODE =====
      this.updateRecord(solveId, {
        stage: 'specialists_working',
        verificationSummary: 'Coordinating specialist agents and reviewing challenge evidence.',
      });

      const taskCategory = classifyCtfTaskCategory(challenge, request.objective);
      const selection = selectRelevantSpecialists(challenge, taskCategory, request.objective);
      const selectedSpecialists: SpecialistRoleId[] = selection.selected.map((s) => s.role);

      const configuredDefaultModel =
        request.modelChoice || process.env.OPENROUTER_DEFAULT_MODEL?.trim() || 'auto';
      const runOrchestratorPass = async (userPrompt: string): Promise<PublicAgentRun> => {
        try {
          return await this.orchestratorService.startInvestigationRun({
            challengeId: challenge.id,
            auth,
            modelChoice: configuredDefaultModel,
            userPrompt,
            includeFiles: true,
            allowDuplicate: true,
          });
        } catch (err) {
          if (err instanceof AgentOrchestrationError && err.statusCode === 400) {
            warnings.push(
              `Specialist packet capped workspace file payload (${err.message}); using bounded analyzer + metadata.`
            );
            return this.orchestratorService.startInvestigationRun({
              challengeId: challenge.id,
              auth,
              modelChoice: configuredDefaultModel,
              userPrompt,
              includeFiles: false,
              allowDuplicate: true,
            });
          }
          throw err;
        }
      };

      let completedAgentRun: PublicAgentRun | null = null;
      try {
        const initialRun = await runOrchestratorPass(
          request.objective?.trim() ||
            request.instructions?.trim() ||
            'Analyze the challenge, collaborate via SharedEvidenceStore, and verify any candidate flag strictly against workspace proof.'
        );

        this.updateRecord(solveId, {
          agentRunId: initialRun.runId,
          selectedSpecialists: initialRun.selectedSpecialists,
        });

        completedAgentRun = await this.orchestratorService.waitForRun(initialRun.runId);
        if (completedAgentRun?.warnings.length) {
          warnings.push(...completedAgentRun.warnings);
        }
        if (completedAgentRun?.status === 'failed' && completedAgentRun.error) {
          openRouterError = completedAgentRun.error;
          executionErrors.push(`OpenRouter: ${completedAgentRun.error}`);
          warnings.push(completedAgentRun.error);
        }
      } catch (err) {
        const msg =
          err instanceof Error
            ? `Specialist orchestration skipped: ${err.message}`
            : 'Specialist orchestration unavailable for this run.';
        openRouterError = err instanceof Error ? err.message : msg;
        executionErrors.push(msg);
        warnings.push(msg);
      }

      if (rec.cancelled) return;

      // Sync pass-1 orchestration findings into Stage 5 Evidence Notebook
      if (this.evidenceWorkspaceService) {
        await this.evidenceWorkspaceService
          .syncFromAgentRuns(challenge.id, auth)
          .catch(() => {});
      }

      // Record deterministic concrete artifact proofs into Stage 5 workspace
      if (inspection.provenantCandidates.length > 0) {
        await this.recordDeterministicEvidenceEntries(
          challenge,
          auth.ownerId,
          inspection.provenantCandidates
        );
      }

      // Coordinated OpenCode consultation with OpenRouter triage context (mutual fault isolation)
      let openCodeUsed = false;
      let openCodeStatusReason = 'OpenCode integration not configured.';
      const openCodeTexts: string[] = [];

      if (this.openCodeService) {
        try {
          const ocHealth = await this.openCodeService.getHealthStatus(false);
          openCodeHealth = ocHealth;
          openCodeStatusReason = ocHealth.reason;
          if (ocHealth.enabled && ocHealth.available) {
            const existingWorkspace = await this.openCodeService.getWorkspace(
              challenge.id,
              auth,
              false
            );
            const session =
              existingWorkspace.sessions[existingWorkspace.sessions.length - 1] ??
              (await this.openCodeService.createSession({
                challengeId: challenge.id,
                auth,
                title: `Solve · ${challenge.title.slice(0, 48)}`,
              }));
            openCodeSessionId = session.sessionId;

            const triageContext = buildOpenRouterTriageSummary(
              challenge,
              inspection.inspectedArtifacts,
              completedAgentRun,
              inspection.provenantCandidates.length
            );
            const openCodePrompt = [
              'Collaborate with the specialist investigation team on this PicoCTF workspace (read-only analysis + patch proposals only, never auto-execute commands).',
              triageContext,
              'Task: Inspect workspace files directly, propose safe decoding/analysis scripts if helpful, report concrete observations and remaining uncertainties, and never claim an unverified flag.',
            ].join('\n\n');

            const msgResult = await this.openCodeService.sendMessage({
              challengeId: challenge.id,
              sessionId: session.sessionId,
              auth,
              prompt: openCodePrompt,
            });
            const ocFallbackWarning = msgResult.assistantMessage.warnings.find((w) =>
              /fell back gracefully|exited with code|returned an empty response/i.test(w)
            );
            const ocDegraded =
              msgResult.session.status === 'fallback' || Boolean(ocFallbackWarning);

            if (msgResult.assistantMessage.warnings.length > 0) {
              warnings.push(...msgResult.assistantMessage.warnings);
            }

            if (ocDegraded) {
              openCodeUsed = false;
              openCodeError =
                ocFallbackWarning ?? 'OpenCode server fell back without returning a live response.';
              openCodeStatusReason = openCodeError;
              executionErrors.push(`OpenCode: ${openCodeError}`);
            } else {
              openCodeUsed = true;
              const ocContent = msgResult.assistantMessage.content.trim();
              openCodeTexts.push(ocContent);
              openCodeProposedFilesCount = msgResult.createdProposals.reduce(
                (sum, p) => sum + p.changes.length,
                0
              );

              // Record OpenCode contribution in shared Stage 5 Evidence Notebook as unverified specialist lead
              if (ocContent.length > 0) {
                const ocRef: EvidenceSourceRef = {
                  sourceType: 'specialist_finding',
                  refId: msgResult.assistantMessage.id,
                  label: `OpenCode session ${session.sessionId}`,
                };
                await this.stage5Store.mutateRecord(auth.ownerId, challenge.id, (s5) => {
                  const now = new Date().toISOString();
                  const entry: EvidenceNotebookEntry = {
                    id: `oc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
                    challengeId: challenge.id,
                    origin: 'specialist_agent',
                    classification: 'unverified_hypothesis',
                    claim: `OpenCode lead (requires independent verification): ${ocContent.slice(0, 800)}`,
                    notes:
                      openCodeProposedFilesCount > 0
                        ? `Proposed ${openCodeProposedFilesCount} workspace file change(s) pending review.`
                        : 'Read-only OpenCode consultation.',
                    confidence: 'low',
                    confidenceBasis: 'OpenCode assistant observation; not yet corroborated by workspace or terminal proof.',
                    sources: [ocRef],
                    linkedStepIds: [],
                    linkedHypothesisIds: [],
                    verifiedByTaskIds: [],
                    contradictsIds: [],
                    createdAt: now,
                    updatedAt: now,
                  };
                  s5.evidenceItems.unshift(entry);
                });
                openCodeFindingsRecordedCount = 1;
              }
            }
          }
        } catch (err) {
          openCodeUsed = false;
          openCodeError = err instanceof Error ? err.message : 'OpenCode consultation failed.';
          openCodeStatusReason = `OpenCode fallback: ${openCodeError}`;
          executionErrors.push(`OpenCode: ${openCodeError}`);
          warnings.push(openCodeStatusReason);
        }
      }

      if (rec.cancelled) return;

      // Bounded iterative handoff (max 1 follow-up OpenRouter pass when OpenCode surfaces new leads)
      if (
        openCodeUsed &&
        openCodeTexts.length > 0 &&
        !isFatalOpenRouterError(openRouterError) &&
        isFollowUpWorthy(
          openCodeTexts[0],
          openCodeProposedFilesCount,
          completedAgentRun,
          inspection.provenantCandidates.length === 1
        )
      ) {
        try {
          iterationsCompleted = 2;
          const followUpPrompt = [
            'Follow-up verification pass (iteration 2 of 2).',
            `OpenCode reported the following unverified workspace observations (${openCodeProposedFilesCount} proposed file change(s)):`,
            openCodeTexts[0].slice(0, 1600),
            'Challenge and cross-check these leads strictly against attached workspace evidence. Report any contradictions or missing proof. Never accept an unverified flag.',
          ].join('\n\n');

          const followUpRun = await runOrchestratorPass(followUpPrompt);
          const completedFollowUp = await this.orchestratorService.waitForRun(followUpRun.runId);
          if (completedFollowUp && completedFollowUp.status !== 'failed') {
            completedAgentRun = completedFollowUp;
            this.updateRecord(solveId, {
              agentRunId: completedFollowUp.runId,
              selectedSpecialists: completedFollowUp.selectedSpecialists,
            });
            if (completedFollowUp.warnings.length) {
              warnings.push(...completedFollowUp.warnings);
            }
            if (this.evidenceWorkspaceService) {
              await this.evidenceWorkspaceService
                .syncFromAgentRuns(challenge.id, auth)
                .catch(() => {});
            }
          } else if (completedFollowUp?.error) {
            executionErrors.push(`OpenRouter follow-up: ${completedFollowUp.error}`);
            warnings.push(`Follow-up pass skipped: ${completedFollowUp.error}`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Follow-up orchestration failed.';
          executionErrors.push(`OpenRouter follow-up: ${msg}`);
          warnings.push(`Follow-up pass skipped: ${msg}`);
        }
      }

      if (rec.cancelled) return;

      // ===== STAGE 3: VERIFYING SOLUTION =====
      this.updateRecord(solveId, {
        stage: 'verifying_solution',
        openCodeUsed,
        openCodeStatusReason,
        selectedSpecialists: completedAgentRun?.selectedSpecialists ?? selectedSpecialists,
        verificationSummary: 'Independently verifying candidate findings against workspace evidence.',
        technicalDetails: buildTechnicalDetails(completedAgentRun, openCodeStatusReason),
      });

      const verificationAssessment = await this.verificationService.runIndependentVerification({
        challengeId: challenge.id,
        auth,
        modelChoice: request.modelChoice || 'auto',
        useAi: false,
      });

      const stage5Record = await this.stage5Store.getRecord(auth.ownerId, challenge.id);

      // Gather AI / specialist / OpenCode candidate flags for strict anti-hallucination audit
      const aiTextCorpus: string[] = [
        ...openCodeTexts,
        ...(completedAgentRun
          ? [
              ...completedAgentRun.evidence.map((e) => e.claim),
              ...completedAgentRun.tasks.map((t) => t.summary ?? ''),
              completedAgentRun.report?.executiveSummary ?? '',
              ...completedAgentRun.report?.verifiedFindings.map((e) => e.claim) ?? [],
              ...completedAgentRun.report?.unverifiedHypotheses.map((e) => e.claim) ?? [],
            ]
          : []),
        ...stage5Record.evidenceItems
          .filter((e) => e.origin === 'specialist_agent')
          .map((e) => e.claim),
      ];

      const aiMentionedFlags = extractCandidateFlags(
        aiTextCorpus.join('\n'),
        challenge.flagFormat
      );

      const provenantMap = new Map<string, ProvenantFlagCandidate>();
      for (const cand of inspection.provenantCandidates) {
        if (!provenantMap.has(cand.flag)) {
          provenantMap.set(cand.flag, cand);
        }
      }

      const rejectedCandidates: RejectedFlagCandidate[] = [];
      for (const aiFlag of aiMentionedFlags) {
        if (!provenantMap.has(aiFlag)) {
          rejectedCandidates.push({
            flag: aiFlag,
            reason:
              'Mentioned in AI/assistant output without matching workspace file contents, terminal output, or reproducible decoding proof.',
          });
        }
      }

      const totalContradictions = Math.max(
        verificationAssessment.contradictionsDetected.length,
        completedAgentRun?.contradictions.length ?? 0
      );

      const verifiedEvalCount = verificationAssessment.evaluations.filter(
        (e) => e.verdict === 'verified'
      ).length;

      const uniqueProvenant = Array.from(provenantMap.values());
      const unresolvedReasons: string[] = [];

      if (totalContradictions > 0) {
        unresolvedReasons.push(
          `${totalContradictions} unresolved contradiction(s) detected across findings prevent verifying a final flag.`
        );
        for (const cand of uniqueProvenant) {
          rejectedCandidates.push({
            flag: cand.flag,
            reason: 'Held as unverified while specialist evidence contains unresolved contradictions.',
          });
        }
      } else if (uniqueProvenant.length > 1) {
        unresolvedReasons.push(
          `Multiple conflicting candidate flags were found (${uniqueProvenant.length} distinct matches); manual disambiguation is required.`
        );
        for (const cand of uniqueProvenant) {
          rejectedCandidates.push({
            flag: cand.flag,
            reason: 'Multiple conflicting candidate flags present in workspace.',
          });
        }
      }

      const canVerifyFlag =
        totalContradictions === 0 && uniqueProvenant.length === 1;

      const completedAt = new Date().toISOString();
      const technicalDetails = buildTechnicalDetails(completedAgentRun, openCodeStatusReason);

      if (canVerifyFlag) {
        const winner = uniqueProvenant[0];
        await this.store.update(challenge.id, {
          status: 'solved',
          submittedFlag: winner.flag,
        });

        this.updateRecord(solveId, {
          stage: 'flag_found',
          status: 'completed',
          outcome: 'flag_found',
          verified: true,
          verifiedFlag: winner.flag,
          shortExplanation: winner.explanation,
          verificationSummary: `Verified against concrete workspace evidence (${winner.sourceRef.label}).`,
          unresolvedReasons: [],
          rejectedCandidates,
          selectedSpecialists: completedAgentRun?.selectedSpecialists ?? selectedSpecialists,
          openCodeUsed,
          openCodeStatusReason,
          instanceDetection: detectionResult.detection,
          ...(completedAgentRun ? { agentRunId: completedAgentRun.runId } : {}),
          evidenceSummary: {
            fileCount: challenge.files.length,
            inspectedArtifacts: inspection.inspectedArtifacts,
            evidenceCount: stage5Record.evidenceItems.length,
            contradictionCount: totalContradictions,
            verifiedFindingCount: Math.max(1, verifiedEvalCount),
          },
          technicalDetails,
          warnings: Array.from(new Set([...warnings, ...verificationAssessment.warnings])).slice(0, 12),
          completedAt,
        });
        return;
      }

      // Honest Not-Verified Final State
      this.appendUnverifiedReasons({
        unresolvedReasons,
        detection: detectionResult.detection,
        challenge,
        completedAgentRun,
        rejectedCandidates,
        verificationRemaining: verificationAssessment.remainingUncertainties,
      });

      this.updateRecord(solveId, {
        stage: 'not_verified',
        status: 'completed',
        outcome: 'not_verified',
        verified: false,
        verifiedFlag: null,
        shortExplanation:
          unresolvedReasons[0] ??
          'No independently verified flag could be confirmed from the available challenge material.',
        verificationSummary: verificationAssessment.overallSummary,
        unresolvedReasons: Array.from(new Set(unresolvedReasons)).slice(0, 8),
        rejectedCandidates,
        selectedSpecialists: completedAgentRun?.selectedSpecialists ?? selectedSpecialists,
        openCodeUsed,
        openCodeStatusReason,
        instanceDetection: detectionResult.detection,
        ...(completedAgentRun ? { agentRunId: completedAgentRun.runId } : {}),
        evidenceSummary: {
          fileCount: challenge.files.length,
          inspectedArtifacts: inspection.inspectedArtifacts,
          evidenceCount: stage5Record.evidenceItems.length,
          contradictionCount: totalContradictions,
          verifiedFindingCount: verifiedEvalCount,
        },
        technicalDetails,
        warnings: Array.from(new Set([...warnings, ...verificationAssessment.warnings])).slice(0, 12),
        completedAt,
      });
    } catch (err) {
      if (rec.cancelled) return;
      const now = new Date().toISOString();
      const message = err instanceof Error ? err.message : 'Automated solve pipeline failed.';
      executionErrors.push(message);
      this.updateRecord(solveId, {
        stage: 'failed',
        status: 'failed',
        outcome: 'failed',
        verified: false,
        verifiedFlag: null,
        shortExplanation: message,
        verificationSummary: 'Solve workflow failed before verification completed.',
        unresolvedReasons: [message],
        technicalDetails: buildTechnicalDetails(null, openCodeHealth?.reason ?? 'Unavailable'),
        warnings: Array.from(new Set([...warnings, message])),
        completedAt: now,
      });
    }
  }

  private appendUnverifiedReasons(params: {
    unresolvedReasons: string[];
    detection: ChallengeInstanceDetection;
    challenge: Challenge;
    completedAgentRun: PublicAgentRun | null;
    rejectedCandidates: RejectedFlagCandidate[];
    verificationRemaining: string[];
  }): void {
    const {
      unresolvedReasons,
      detection,
      challenge,
      completedAgentRun,
      rejectedCandidates,
      verificationRemaining,
    } = params;

    if (rejectedCandidates.length > 0 && unresolvedReasons.length === 0) {
      unresolvedReasons.push(
        `Rejected ${rejectedCandidates.length} candidate flag(s) that lacked reproducible workspace or terminal proof.`
      );
    }

    if (detection.status === 'INSTANCE_AVAILABLE') {
      const target =
        detection.hostname && detection.port
          ? `${detection.hostname}:${detection.port}`
          : 'the remote challenge server';
      unresolvedReasons.push(
        challenge.instance?.allowedInNetworkPolicy
          ? `Challenge endpoint (${target}) was automatically authorized and probed, but solving still requires interactive or multi-step exploitation beyond the initial response.`
          : `Challenge uses a live competition instance (${target}) which requires interactive or approved network interaction beyond static file analysis.`
      );
    } else if (detection.status === 'INSTANCE_UNCONFIRMED') {
      unresolvedReasons.push(
        'Challenge appears to depend on an active competition instance whose hostname/port details were not supplied.'
      );
    }

    if (challenge.files.length === 0) {
      unresolvedReasons.push(
        'No challenge files were attached; static analysis was limited to the challenge description.'
      );
    }

    if (completedAgentRun?.status === 'failed' && completedAgentRun.error) {
      unresolvedReasons.push(completedAgentRun.error);
    }

    for (const item of verificationRemaining) {
      if (unresolvedReasons.length >= 6) break;
      unresolvedReasons.push(item);
    }
  }

  private async inspectChallengeArtifacts(
    challenge: Challenge,
    terminalHistory: TerminalHistoryEntry[]
  ): Promise<{
    inspectedArtifacts: string[];
    provenantCandidates: ProvenantFlagCandidate[];
  }> {
    const inspectedArtifacts: string[] = [];
    const provenantCandidates: ProvenantFlagCandidate[] = [];
    const seenFlags = new Set<string>();

    const pushCandidate = (cand: ProvenantFlagCandidate) => {
      if (seenFlags.has(cand.flag)) return;
      seenFlags.add(cand.flag);
      provenantCandidates.push(cand);
    };

    // 1. Inspect uploaded workspace files directly (read-only bounded inspection)
    const filesToInspect: ChallengeFile[] = challenge.files.slice(0, MAX_ANALYZED_FILES);
    for (const file of filesToInspect) {
      try {
        const resolved = await this.store.resolveFileDownload(challenge.id, file.id);
        if (!resolved) continue;
        const st = await fs.lstat(resolved.absolutePath);
        if (st.isSymbolicLink() || !st.isFile() || st.size === 0) continue;

        const readLen = Math.min(st.size, MAX_ANALYZED_FILE_BYTES);
        const handle = await fs.open(resolved.absolutePath, 'r');
        let slice: Buffer;
        try {
          const buf = Buffer.alloc(readLen);
          const { bytesRead } = await handle.read(buf, 0, readLen, 0);
          slice = buf.subarray(0, bytesRead);
        } finally {
          await handle.close();
        }

        inspectedArtifacts.push(file.originalName);
        const textContent = isLikelyTextBuffer(slice)
          ? slice.toString('utf-8')
          : extractPrintableAscii(slice);

        const sourceRef: EvidenceSourceRef = {
          sourceType: 'workspace_file',
          refId: file.id,
          label: file.originalName,
          sha256Prefix: file.sha256.slice(0, 12),
        };

        // Direct match in uploaded file
        const directFlags = extractCandidateFlags(textContent, challenge.flagFormat);
        for (const flag of directFlags) {
          pushCandidate({
            flag,
            provenanceType: 'workspace_file_match',
            sourceRef,
            explanation: `Verified directly inside workspace artifact "${file.originalName}" (sha256:${file.sha256.slice(0, 12)}).`,
          });
        }

        // Safe deterministic decodings on uploaded text
        if (directFlags.length === 0 && textContent.trim().length > 0) {
          const decodedMatches = trySafeDeterministicDecodes(
            textContent,
            challenge.flagFormat,
            `file "${file.originalName}"`
          );
          for (const decoded of decodedMatches) {
            pushCandidate({
              flag: decoded.flag,
              provenanceType: 'workspace_file_decoded',
              sourceRef,
              explanation: `Reproducibly recovered via ${decoded.method} (sha256:${file.sha256.slice(0, 12)}).`,
            });
          }
        }
      } catch {
        // Skip unreadable workspace file safely
      }
    }

    // 2. Inspect existing sandbox terminal history outputs (real executed tool output)
    for (const entry of terminalHistory.slice(-20)) {
      if (entry.exitCode !== 0 && !entry.outputPreview) continue;
      const sourceRef: EvidenceSourceRef = {
        sourceType: 'terminal_history',
        refId: entry.id,
        label: `${entry.command} (exit=${entry.exitCode})`,
      };
      const directFlags = extractCandidateFlags(entry.outputPreview, challenge.flagFormat);
      for (const flag of directFlags) {
        pushCandidate({
          flag,
          provenanceType: 'terminal_output_match',
          sourceRef,
          explanation: `Observed directly in sandbox terminal output for "${entry.command}".`,
        });
      }
    }

    // 3. Deterministic cipher decoding on challenge description/notes (only reversible transforms, never verbatim prompt text)
    const promptCorpus = [challenge.description, challenge.notes].filter(Boolean).join('\n');
    if (promptCorpus.trim()) {
      const promptLiteralFlags = new Set(extractCandidateFlags(promptCorpus, challenge.flagFormat));
      const decodedFromPrompt = trySafeDeterministicDecodes(
        promptCorpus,
        challenge.flagFormat,
        'challenge ciphertext'
      );
      for (const decoded of decodedFromPrompt) {
        // Never treat a literal flag pasted inside description as a solved decode unless transformed
        if (promptLiteralFlags.has(decoded.flag)) continue;
        pushCandidate({
          flag: decoded.flag,
          provenanceType: 'deterministic_cipher_decode',
          sourceRef: {
            sourceType: 'challenge_field',
            refId: 'description',
            label: 'Challenge description ciphertext',
          },
          explanation: `Reproducibly recovered via ${decoded.method}.`,
        });
      }
    }

    return {
      inspectedArtifacts: Array.from(new Set(inspectedArtifacts)),
      provenantCandidates,
    };
  }

  private async recordDeterministicEvidenceEntries(
    challenge: Challenge,
    ownerId: string,
    candidates: ProvenantFlagCandidate[]
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.stage5Store.mutateRecord(ownerId, challenge.id, (rec) => {
      for (const cand of candidates) {
        const alreadyPresent = rec.evidenceItems.some((e) =>
          e.claim.includes(cand.flag) &&
          (e.origin === 'workspace_file' || e.origin === 'terminal_history')
        );
        if (alreadyPresent) continue;

        const origin: EvidenceNotebookEntry['origin'] =
          cand.sourceRef.sourceType === 'terminal_history'
            ? 'terminal_history'
            : 'workspace_file';

        const entry: EvidenceNotebookEntry = {
          id: `det_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
          challengeId: challenge.id,
          origin,
          classification:
            cand.sourceRef.sourceType === 'workspace_file' ||
            cand.sourceRef.sourceType === 'terminal_history'
              ? 'verified_finding'
              : 'supported_hypothesis',
          claim: `${cand.explanation} Recovered candidate: ${cand.flag}`,
          confidence:
            cand.sourceRef.sourceType === 'workspace_file' ||
            cand.sourceRef.sourceType === 'terminal_history'
              ? 'high'
              : 'medium',
          confidenceBasis: cand.explanation,
          sources: [cand.sourceRef],
          linkedStepIds: [],
          linkedHypothesisIds: [],
          verifiedByTaskIds: ['deterministic_workspace_verifier'],
          contradictsIds: [],
          createdAt: now,
          updatedAt: now,
        };
        rec.evidenceItems.unshift(entry);
      }
    });
  }
}

export function buildSafeArtifactPreviewPath(workspaceDir: string, storedName: string): string {
  return path.resolve(workspaceDir, path.basename(storedName));
}
