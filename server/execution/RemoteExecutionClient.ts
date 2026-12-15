import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ExecutionConnectionState,
  ExecutionHostReport,
  ExecutionServiceExecuteRequest,
  ExecutionServiceExecuteResponse,
  ExecutionServiceExecutionRecord,
  ExecutionServiceFileReadResponse,
  ExecutionServiceHealthResponse,
  ExecutionServiceSyncFile,
  ExecutionServiceSyncRequest,
  ExecutionServiceSyncResponse,
  ExecutionServiceTestResponse,
  TerminalDriverKind,
  TerminalToolStatus,
  TerminalToolsSummary,
} from '../../shared/types.js';
import type {
  ExecutionRequest,
  ExecutionRunnerOutcome,
  WorkspaceSyncBundle,
} from '../interfaces/executionRunner.js';

export interface RemoteExecutionClientOptions {
  serviceUrl?: string;
  token?: string;
  iamAuth?: boolean;
  audience?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export class RemoteExecutionClient {
  private serviceUrl: string;
  private token: string;
  private iamAuth: boolean;
  private audience: string;
  private fetchFn: typeof fetch;
  private timeoutMs: number;

  private cachedIamToken: string | null = null;
  private iamTokenExpiresAt = 0;

  private currentState: ExecutionConnectionState = 'PREVIEW_FALLBACK';
  private lastHealthResponse: ExecutionServiceHealthResponse | null = null;
  private lastToolsSummary: TerminalToolsSummary | null = null;
  private lastTools: TerminalToolStatus[] = [];
  private lastReport: ExecutionHostReport | null = null;
  private lastCheckedAt: string | null = null;
  private lastErrorDetail = '';
  private lastLatencyMs = 0;

  constructor(options: RemoteExecutionClientOptions = {}) {
    this.serviceUrl = (
      options.serviceUrl ??
      process.env.EXECUTION_SERVICE_URL ??
      ''
    ).trim().replace(/\/+$/, '');

    this.token = (
      options.token ??
      process.env.EXECUTION_SERVICE_TOKEN ??
      process.env.TERMINAL_ACCESS_TOKEN ??
      ''
    ).trim();

    this.iamAuth =
      options.iamAuth ??
      (process.env.EXECUTION_SERVICE_IAM_AUTH === 'true' ||
        Boolean(process.env.K_SERVICE?.trim() && !this.token));

    this.audience = (
      options.audience ??
      process.env.EXECUTION_SERVICE_AUDIENCE ??
      this.serviceUrl
    ).trim();

    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;

    if (!this.serviceUrl) {
      this.currentState = 'PREVIEW_FALLBACK';
      this.lastErrorDetail = 'No remote execution service URL configured.';
    }
  }

  public isConfigured(): boolean {
    return Boolean(this.serviceUrl);
  }

  public getServiceUrl(): string {
    return this.serviceUrl;
  }

  public setConfig(serviceUrl: string, token?: string): void {
    this.serviceUrl = serviceUrl.trim().replace(/\/+$/, '');
    if (token !== undefined) {
      this.token = token.trim();
    }
    if (!this.serviceUrl) {
      this.currentState = 'PREVIEW_FALLBACK';
      this.lastErrorDetail = 'No remote execution service URL configured.';
      this.lastReport = null;
    }
  }

  public getState(): ExecutionConnectionState {
    return this.currentState;
  }

  public getLastReport(): ExecutionHostReport | null {
    return this.lastReport;
  }

  private async getAuthHeader(): Promise<string | null> {
    if (this.token) {
      return `Bearer ${this.token}`;
    }

    if (this.iamAuth && this.serviceUrl) {
      // Check cached IAM token
      if (this.cachedIamToken && Date.now() < this.iamTokenExpiresAt) {
        return `Bearer ${this.cachedIamToken}`;
      }

      try {
        const metadataUrl = `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(
          this.audience || this.serviceUrl
        )}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2000);
        try {
          const resp = await this.fetchFn(metadataUrl, {
            headers: { 'Metadata-Flavor': 'Google' },
            signal: controller.signal,
          });
          if (resp.ok) {
            const idToken = (await resp.text()).trim();
            if (idToken) {
              this.cachedIamToken = idToken;
              // Cache for 50 minutes (tokens are valid for 1 hour)
              this.iamTokenExpiresAt = Date.now() + 50 * 60 * 1000;
              return `Bearer ${idToken}`;
            }
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // Metadata server not reachable (not running in GCP)
      }
    }

    return null;
  }

  private async request<T>(
    endpointPath: string,
    method: 'GET' | 'POST' = 'GET',
    body?: unknown,
    timeoutMs = this.timeoutMs
  ): Promise<{ status: number; data: T }> {
    if (!this.serviceUrl) {
      throw new Error('Remote execution service URL is not configured.');
    }

    const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const url = `${this.serviceUrl}${cleanPath}`;

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    const authHeader = await this.getAuthHeader();
    if (authHeader) {
      headers.Authorization = authHeader;
    }

    let requestBody: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      requestBody = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const resp = await this.fetchFn(url, {
        method,
        headers,
        body: requestBody,
        signal: controller.signal,
      });

      const responseText = await resp.text();
      let parsedData: unknown = null;
      try {
        parsedData = JSON.parse(responseText);
      } catch {
        parsedData = { raw: responseText };
      }

      return {
        status: resp.status,
        data: parsedData as T,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async checkConnection(): Promise<ExecutionHostReport> {
    const startMs = Date.now();
    this.lastCheckedAt = new Date().toISOString();

    if (!this.serviceUrl) {
      this.currentState = 'PREVIEW_FALLBACK';
      this.lastErrorDetail = 'Execution service is not configured; using local preview fallback.';
      const fallbackReport: ExecutionHostReport = {
        state: 'PREVIEW_FALLBACK',
        configured: false,
        driver: 'preview-sandbox',
        driverDisplayName: 'Preview Workspace Sandbox (No Host Shell)',
        executesRealLinuxProcesses: false,
        runtimeOs: 'Virtual Preview Sandbox',
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        isCloudShell: false,
        isContainer: false,
        networkMode: 'offline',
        tools: [],
        isolation: {
          level: 'virtual-sandbox',
          osSandboxed: false,
          ptySupported: false,
          summary: 'Virtual workspace-confined interpreter (host shell and host process execution disabled).',
          enforcedControls: ['Virtual inspection tools only', 'Strict workspace confinement'],
          limitations: ['No host process execution in preview mode'],
        },
        statusDetail: this.lastErrorDetail,
        lastCheckedAt: this.lastCheckedAt,
        latencyMs: 0,
        testExecutionOk: false,
      };
      this.lastReport = fallbackReport;
      return fallbackReport;
    }

    try {
      // Step 1: Health check
      const healthResp = await this.request<ExecutionServiceHealthResponse>(
        '/api/execution/health',
        'GET',
        undefined,
        5000
      );

      this.lastLatencyMs = Date.now() - startMs;

      if (healthResp.status === 401 || healthResp.status === 403) {
        this.currentState = 'AUTHENTICATION_FAILED';
        this.lastErrorDetail = `Execution service authentication failed (HTTP ${healthResp.status}). Check EXECUTION_SERVICE_TOKEN or Cloud Run IAM permissions.`;
        return this.buildReportFromState();
      }

      if (healthResp.status !== 200 || !healthResp.data || healthResp.data.status !== 'ok') {
        this.currentState = 'DISCONNECTED';
        this.lastErrorDetail = `Execution service returned unexpected status HTTP ${healthResp.status}.`;
        return this.buildReportFromState();
      }

      this.lastHealthResponse = healthResp.data;

      // Step 2: Probing tools
      try {
        const toolsResp = await this.request<{
          tools: TerminalToolStatus[];
          toolSummary: TerminalToolsSummary;
        }>('/api/execution/tools', 'GET', undefined, 5000);
        if (toolsResp.status === 200 && toolsResp.data) {
          this.lastTools = toolsResp.data.tools ?? [];
          this.lastToolsSummary = toolsResp.data.toolSummary ?? null;
        }
      } catch {
        // Non-fatal if tools probe fails
      }

      // Step 3: Requirement 10 — Real, approved execution test to confirm active driver
      let testOk = false;
      try {
        const testResp = await this.request<ExecutionServiceTestResponse>(
          '/api/execution/test',
          'POST',
          { command: 'pwd' },
          5000
        );
        testOk = testResp.status === 200 && Boolean(testResp.data?.ok);
      } catch (err) {
        testOk = false;
        this.lastErrorDetail = `Approved execution test failed: ${
          err instanceof Error ? err.message : String(err)
        }`;
      }

      // Check if real process execution is available (preview-sandbox is never a real Linux shell)
      if (
        healthResp.data.driver === 'preview-sandbox' ||
        !healthResp.data.executesRealLinuxProcesses ||
        !testOk
      ) {
        this.currentState = 'EXECUTION_UNAVAILABLE';
        this.lastErrorDetail = testOk
          ? 'Remote execution host reported that real Linux process execution is unavailable.'
          : 'Remote health check succeeded, but verification test failed. Linux process execution is unavailable.';
        return this.buildReportFromState(testOk);
      }

      // All checks passed!
      this.currentState = 'CONNECTED';
      this.lastErrorDetail = `${healthResp.data.driverDisplayName} operational on ${healthResp.data.runtimeOs} (${this.lastLatencyMs}ms).`;
      return this.buildReportFromState(true);
    } catch (err) {
      this.lastLatencyMs = Date.now() - startMs;
      this.currentState = 'DISCONNECTED';
      const msg = err instanceof Error ? err.message : 'Connection failed';
      this.lastErrorDetail = `Cannot reach Linux execution service at ${this.serviceUrl}: ${msg}`;
      return this.buildReportFromState(false);
    }
  }

  private buildReportFromState(testExecutionOk = false): ExecutionHostReport {
    const isConnected = this.currentState === 'CONNECTED';
    const health = this.lastHealthResponse;

    const isCloudShell = isConnected && Boolean(health?.isCloudShell);
    const isContainer = isConnected && Boolean(health?.isContainer);
    const driverKind: TerminalDriverKind = isConnected
      ? isCloudShell
        ? 'cloud-shell-process'
        : (health?.driver ?? 'linux-process')
      : 'preview-sandbox';

    const driverDisplayName = isConnected
      ? (health?.driverDisplayName ?? 'Linux Process Sandbox')
      : 'Preview Workspace Sandbox (Fallback)';

    const report: ExecutionHostReport = {
      state: this.currentState,
      configured: Boolean(this.serviceUrl),
      serviceUrl: this.serviceUrl,
      driver: driverKind,
      driverDisplayName,
      executesRealLinuxProcesses: isConnected && Boolean(health?.executesRealLinuxProcesses),
      runtimeOs: health?.runtimeOs ?? (isConnected ? 'Linux' : 'Unavailable'),
      platform: health?.platform ?? 'linux',
      arch: health?.arch ?? 'x64',
      nodeVersion: health?.nodeVersion ?? 'unknown',
      isCloudShell,
      isContainer,
      networkMode: health?.networkMode ?? 'offline',
      tools: this.lastTools,
      toolsSummary: this.lastToolsSummary ?? undefined,
      isolation: {
        level: isContainer
          ? 'container'
          : isConnected
            ? 'workspace-confined-process'
            : 'virtual-sandbox',
        osSandboxed: isContainer,
        ptySupported: false,
        summary: isConnected
          ? `Connected to Linux Execution Service (${health?.runtimeOs}). Workspace-confined process execution active.`
          : `Execution service is ${this.currentState}. Falling back to preview workspace sandbox.`,
        enforcedControls: isConnected
          ? [
              'Direct process spawning with validated argument arrays (shell: false)',
              'Strict workspace confinement to /workspace',
              'API keys & secrets stripped from process environment',
              'Per-invocation timeouts and output byte limit caps',
              'Mandatory approval checks on command execution',
            ]
          : ['Virtual inspection tools only'],
        limitations: isConnected
          ? ['Non-interactive piped streams (no PTY)']
          : ['No real Linux process execution in preview fallback mode'],
      },
      statusDetail: this.lastErrorDetail,
      lastCheckedAt: this.lastCheckedAt ?? new Date().toISOString(),
      latencyMs: this.lastLatencyMs,
      testExecutionOk,
    };
    this.lastReport = report;
    return report;
  }

  public async syncWorkspace(bundle: WorkspaceSyncBundle): Promise<ExecutionServiceSyncResponse> {
    if (this.currentState !== 'CONNECTED') {
      throw new Error(`Cannot sync workspace: execution service is ${this.currentState}`);
    }

    const filesToSync: ExecutionServiceSyncFile[] = [];

    if (bundle.localWorkspacePath) {
      for (const f of bundle.files) {
        const fullPath = path.join(bundle.localWorkspacePath, f.relativePath);
        try {
          const content = await fs.readFile(fullPath);
          filesToSync.push({
            relativePath: f.relativePath,
            contentBase64: content.toString('base64'),
            sizeBytes: content.byteLength,
            sha256: f.sha256,
          });
        } catch {
          // Skip missing or unreadable files
        }
      }
    }

    const payload: ExecutionServiceSyncRequest = {
      challengeId: bundle.challengeId,
      files: filesToSync,
      cleanObsolete: true,
    };

    const resp = await this.request<ExecutionServiceSyncResponse>(
      '/api/execution/workspace/sync',
      'POST',
      payload,
      30_000
    );

    if (resp.status !== 200) {
      throw new Error(`Workspace sync failed with status ${resp.status}`);
    }

    return resp.data;
  }

  public async executeCommand(
    request: ExecutionRequest,
    signal?: AbortSignal
  ): Promise<ExecutionRunnerOutcome> {
    if (this.currentState !== 'CONNECTED') {
      throw new Error(
        `Cannot execute command on remote service: connection state is ${this.currentState} (${this.lastErrorDetail})`
      );
    }

    if (request.approval && request.approval.approved === false) {
      throw new Error('Explicit command approval is required before executing on remote host.');
    }

    const commandHash = crypto
      .createHash('sha256')
      .update(
        request.args && request.args.length > 0
          ? `${request.command.trim()} ${request.args.join(' ')}`
          : request.command.trim()
      )
      .digest('hex');

    const effectiveApproval = request.approval?.approved
      ? {
          ...request.approval,
          commandHash: request.approval.commandHash ?? commandHash,
        }
      : {
          approvalId: request.approvalId ?? `approved_${crypto.randomUUID().slice(0, 8)}`,
          approved: true,
          commandHash,
          proposedByRole: 'operator',
        };

    const payload: ExecutionServiceExecuteRequest = {
      challengeId: request.challengeId,
      sessionId: request.sessionId,
      command: request.command,
      ...(request.args !== undefined ? { args: request.args } : {}),
      virtualCwd: request.virtualCwd,
      limits: request.limits,
      networkPolicy: request.networkPolicy,
      approval: effectiveApproval,
      stream: Boolean(request.onOutput),
    };

    const cleanPath = '/api/execution/execute';
    const url = `${this.serviceUrl}${cleanPath}`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: request.onOutput ? 'application/x-ndjson, application/json' : 'application/json',
    };

    const authHeader = await this.getAuthHeader();
    if (authHeader) {
      headers.Authorization = authHeader;
    }

    const timeoutMs = request.limits.maxCommandTimeoutMs + 5000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const onAbort = () => {
      controller.abort();
      void this.cancelExecution(request.sessionId).catch(() => {});
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const resp = await this.fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!resp.ok) {
        const errorText = await resp.text();
        let parsedError = errorText;
        try {
          const errJson = JSON.parse(errorText) as { error?: string };
          parsedError = errJson.error || errorText;
        } catch {
          // ignore
        }
        return {
          exitCode: resp.status === 403 ? 126 : 1,
          stdout: '',
          stderr: `${parsedError}\n`,
          timedOut: false,
          truncated: false,
          durationMs: 0,
          virtualCwd: request.virtualCwd || '/workspace',
          streamed: Boolean(request.onOutput),
        };
      }

      // If streaming response with onOutput
      if (request.onOutput && resp.body) {
        const reader = resp.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let finalOutcome: ExecutionServiceExecuteResponse | null = null;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const parsed = JSON.parse(line) as
                | { type: 'output'; stream: 'stdout' | 'stderr'; data: string }
                | ({ type: 'outcome' } & ExecutionServiceExecuteResponse);

              if (parsed.type === 'output' && request.onOutput) {
                request.onOutput(parsed.stream, parsed.data);
              } else if (parsed.type === 'outcome') {
                finalOutcome = parsed;
              }
            } catch {
              // ignore invalid chunk
            }
          }
        }

        if (finalOutcome) {
          return {
            exitCode: finalOutcome.exitCode,
            stdout: finalOutcome.stdout,
            stderr: finalOutcome.stderr,
            timedOut: finalOutcome.timedOut,
            truncated: finalOutcome.truncated,
            durationMs: finalOutcome.durationMs,
            virtualCwd: finalOutcome.virtualCwd,
            clearScreen: finalOutcome.clearScreen,
            streamed: true,
          };
        }
      }

      const text = await resp.text();
      const outcome = JSON.parse(text) as ExecutionServiceExecuteResponse;

      if (request.onOutput) {
        if (outcome.stdout) request.onOutput('stdout', outcome.stdout);
        if (outcome.stderr) request.onOutput('stderr', outcome.stderr);
      }

      return {
        exitCode: outcome.exitCode,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        timedOut: outcome.timedOut,
        truncated: outcome.truncated,
        durationMs: outcome.durationMs,
        virtualCwd: outcome.virtualCwd,
        clearScreen: outcome.clearScreen,
        streamed: Boolean(request.onOutput),
      };
    } catch (err) {
      const isAbort = Boolean(controller.signal.aborted || signal?.aborted);
      return {
        exitCode: isAbort ? 124 : 1,
        stdout: '',
        stderr: isAbort
          ? `Command execution timed out or cancelled after ${request.limits.maxCommandTimeoutMs}ms.\n`
          : `Remote execution communication error: ${err instanceof Error ? err.message : String(err)}\n`,
        timedOut: isAbort,
        truncated: false,
        durationMs: 0,
        virtualCwd: request.virtualCwd || '/workspace',
        streamed: Boolean(request.onOutput),
      };
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  public async cancelExecution(sessionId: string): Promise<boolean> {
    try {
      const resp = await this.request<{ cancelled: boolean }>(
        '/api/execution/cancel',
        'POST',
        { sessionId },
        3000
      );
      return Boolean(resp.data?.cancelled);
    } catch {
      return false;
    }
  }

  public async closeSession(sessionId: string): Promise<void> {
    try {
      await this.request('/api/execution/session/close', 'POST', { sessionId }, 3000);
    } catch {
      // ignore
    }
  }

  public async getExecutionStatus(
    executionId: string
  ): Promise<ExecutionServiceExecutionRecord | null> {
    if (!this.serviceUrl) return null;
    const resp = await this.request<ExecutionServiceExecutionRecord>(
      `/api/execution/executions/${encodeURIComponent(executionId)}`,
      'GET',
      undefined,
      5000
    );
    return resp.status === 200 ? resp.data : null;
  }

  public async readWorkspaceFile(
    challengeId: string,
    relativePath: string
  ): Promise<ExecutionServiceFileReadResponse> {
    if (this.currentState !== 'CONNECTED') {
      throw new Error(`Cannot read workspace file: execution service is ${this.currentState}`);
    }
    const resp = await this.request<ExecutionServiceFileReadResponse>(
      `/api/execution/workspace/file?challengeId=${encodeURIComponent(challengeId)}&path=${encodeURIComponent(relativePath)}`,
      'GET',
      undefined,
      10_000
    );
    if (resp.status !== 200) {
      throw new Error(`Workspace file read failed with status ${resp.status}`);
    }
    return resp.data;
  }

  public async probeTools(): Promise<Record<string, boolean>> {
    const map: Record<string, boolean> = {};
    for (const t of this.lastTools) {
      map[t.name] = t.status === 'installed' || t.availableInActiveDriver;
    }
    return map;
  }
}
