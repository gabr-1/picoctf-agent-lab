import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AnalystClassificationDecision,
  BuildCommandRecord,
  BuildProjectFileSummary,
  BuildProjectResult,
  BuildVerificationStatus,
  Challenge,
  CollaborationExchangeRecord,
  EvidenceNotebookEntry,
  OpenCodeHealthStatus,
  OrchestratorLogicalRoleId,
  OrchestratorSpecialistTelemetry,
} from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import type { TerminalAuthContext } from '../security/terminalAccessControl.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { IntelligentModelRouter, RoutingError } from './IntelligentModelRouter.js';
import { calculateUsageCosts, type ModelUsageLedger } from './ModelUsageLedger.js';
import type { OpenCodeService } from './OpenCodeService.js';
import type { BuilderWorkspaceManager } from './BuilderWorkspaceManager.js';
import {
  applyAnalystDecisionToRoster,
  auditWorkspaceSecurityAndCode,
  createQueuedSpecialistRoster,
  updateSpecialistInRoster,
} from './orchestratorRoster.js';
import {
  formatGeneralSpecialistDirective,
  getTaskCategoryLabel,
} from './specialists/GeneralSpecialists.js';

const MAX_BUILD_ROUNDS = 3;
const MAX_FILES_PER_PLAN = 16;
const MAX_SINGLE_FILE_BYTES = 128 * 1024;
const MAX_WORKSPACE_WRITE_BYTES = 1024 * 1024;
const MAX_COMMANDS_PER_ROUND = 4;

const ALLOWED_FILE_EXT = new Set([
  '.html',
  '.css',
  '.scss',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.json',
  '.py',
  '.md',
  '.txt',
  '.svg',
  '.yaml',
  '.yml',
  '.toml',
  '.sh',
  '.sql',
  '.go',
  '.rs',
]);

const FORBIDDEN_BASENAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  '.gitignore',
  'id_rsa',
  'id_ed25519',
]);

export function sanitizeBuildRelativePath(rawPath: string): string | null {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim().replace(/^\/workspace\/?/, '').replace(/^\.\//, '');
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return null;
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) return null;
  const normalized = path.posix.normalize(trimmed);
  if (
    !normalized ||
    normalized === '.' ||
    normalized.startsWith('..') ||
    normalized.includes('/../') ||
    normalized.startsWith('/')
  ) {
    return null;
  }
  const segments = normalized.split('/');
  if (
    segments.some(
      (s) =>
        !s ||
        s === '..' ||
        s === '.' ||
        s === '.git' ||
        s === 'node_modules' ||
        s.startsWith('.env') ||
        FORBIDDEN_BASENAMES.has(s.toLowerCase())
    )
  ) {
    return null;
  }
  const ext = path.posix.extname(normalized).toLowerCase();
  const base = path.posix.basename(normalized).toLowerCase();
  if (!ALLOWED_FILE_EXT.has(ext) && base !== 'makefile' && base !== 'dockerfile') {
    return null;
  }
  if (normalized.length > 160) return null;
  return normalized;
}

export function isAllowedBuildCommand(rawCommand: string): { ok: boolean; reason?: string } {
  const cmd = rawCommand.trim();
  if (!cmd || cmd.length > 240) {
    return { ok: false, reason: 'Command is empty or exceeds maximum length.' };
  }
  // Reject shell chaining, redirection, command substitution, and line breaks
  if (/[;&|`$<>()\n\r]/.test(cmd)) {
    return { ok: false, reason: 'Shell chaining, redirection, and substitution are disallowed.' };
  }
  const tokens = cmd.split(/\s+/);
  const bin = tokens[0];

  if (bin === 'node') {
    if (tokens.length === 2 && (tokens[1] === '--version' || tokens[1] === '-v')) {
      return { ok: true };
    }
    if (tokens[1] === '--test') {
      if (tokens.length === 2) return { ok: true };
      const allSafe = tokens.slice(2).every((t) => sanitizeBuildRelativePath(t) !== null);
      return allSafe
        ? { ok: true }
        : { ok: false, reason: 'node --test targets must be safe workspace-relative paths.' };
    }
    if (tokens[1] === '--check' && tokens.length === 3) {
      return sanitizeBuildRelativePath(tokens[2]) !== null
        ? { ok: true }
        : { ok: false, reason: 'node --check target must be a safe workspace-relative path.' };
    }
    if (tokens.length === 2 && sanitizeBuildRelativePath(tokens[1]) !== null) {
      return { ok: true };
    }
    return { ok: false, reason: 'Only safe node --check, --test, or single script runs are allowed.' };
  }

  if (bin === 'python3') {
    if (tokens.length === 2 && tokens[1] === '--version') return { ok: true };
    if (tokens[1] === '-m' && tokens[2] === 'py_compile' && tokens.length >= 4) {
      const allSafe = tokens.slice(3).every((t) => sanitizeBuildRelativePath(t) !== null);
      return allSafe
        ? { ok: true }
        : { ok: false, reason: 'py_compile targets must be safe workspace-relative paths.' };
    }
    if (tokens[1] === '-m' && tokens[2] === 'unittest') {
      return { ok: true };
    }
    if (tokens.length === 2 && sanitizeBuildRelativePath(tokens[1]) !== null) {
      return { ok: true };
    }
    return { ok: false, reason: 'Only safe python3 py_compile, unittest, or script checks are allowed.' };
  }

  if (bin === 'npm') {
    if (tokens.length === 2 && tokens[1] === 'test') return { ok: true };
    if (
      tokens.length === 3 &&
      tokens[1] === 'run' &&
      (tokens[2] === 'build' ||
        tokens[2] === 'test' ||
        tokens[2] === 'check' ||
        tokens[2] === 'lint' ||
        tokens[2] === 'typecheck')
    ) {
      return { ok: true };
    }
    if (
      (tokens[1] === 'install' || tokens[1] === 'ci') &&
      process.env.ALLOW_WORKSPACE_NPM_INSTALL?.toLowerCase() === 'true'
    ) {
      return { ok: true };
    }
    if (tokens[1] === 'install' || tokens[1] === 'ci') {
      return {
        ok: false,
        reason:
          'Dependency installation (npm install) requires ALLOW_WORKSPACE_NPM_INSTALL=true in execution policy.',
      };
    }
    return { ok: false, reason: 'Only npm test and npm run build/test/check/lint/typecheck are allowed.' };
  }

  if (bin === 'npx') {
    if (tokens.length === 3 && tokens[1] === 'tsc' && tokens[2] === '--noEmit') {
      return { ok: true };
    }
    return { ok: false, reason: 'Only npx tsc --noEmit is permitted automatically.' };
  }

  if (bin === 'ls') {
    return { ok: true };
  }

  return { ok: false, reason: `Command "${bin}" is outside the approved workspace build policy.` };
}

function getBuildBudgetConfig(): {
  allowPaidTiers: boolean;
  maxBudgetUsd: number;
  maxModelCalls: number;
  requireVerifiedZeroPricing: boolean;
} {
  const allowPaidTiers = process.env.ALLOW_PAID_MODEL_EXECUTION?.toLowerCase() === 'true';
  const rawMax = process.env.MAX_USD_BUDGET_PER_RUN?.trim();
  const parsedMax = rawMax !== undefined && rawMax !== '' ? Number(rawMax) : 0;
  const maxBudgetUsd = Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : 0;
  const rawCalls = process.env.MAX_MODEL_CALLS_PER_RUN?.trim();
  const parsedCalls = rawCalls ? Number.parseInt(rawCalls, 10) : 8;
  const maxModelCalls =
    Number.isInteger(parsedCalls) && parsedCalls >= 1 && parsedCalls <= 50 ? parsedCalls : 8;
  return {
    allowPaidTiers,
    maxBudgetUsd,
    maxModelCalls,
    requireVerifiedZeroPricing: !allowPaidTiers || maxBudgetUsd <= 0,
  };
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

interface ProposedBuildFile {
  path: string;
  content: string;
}

function parseProposedFiles(raw: unknown): ProposedBuildFile[] {
  if (!Array.isArray(raw)) return [];
  const out: ProposedBuildFile[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_FILES_PER_PLAN) break;
    if (!item || typeof item !== 'object') continue;
    const obj = item as { path?: unknown; content?: unknown };
    if (typeof obj.path !== 'string' || typeof obj.content !== 'string') continue;
    const safePath = sanitizeBuildRelativePath(obj.path);
    if (!safePath || seen.has(safePath)) continue;
    if (Buffer.byteLength(obj.content, 'utf-8') > MAX_SINGLE_FILE_BYTES) continue;
    seen.add(safePath);
    out.push({ path: safePath, content: obj.content });
  }
  return out;
}

function parseProposedCommands(raw: unknown): Array<{ command: string; purpose: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ command: string; purpose: string }> = [];
  for (const item of raw) {
    if (out.length >= MAX_COMMANDS_PER_ROUND) break;
    if (typeof item === 'string' && item.trim()) {
      out.push({ command: item.trim(), purpose: 'Verify workspace build or tests' });
    } else if (item && typeof item === 'object') {
      const obj = item as { command?: unknown; purpose?: unknown };
      if (typeof obj.command === 'string' && obj.command.trim()) {
        out.push({
          command: obj.command.trim(),
          purpose:
            typeof obj.purpose === 'string' && obj.purpose.trim()
              ? obj.purpose.trim().slice(0, 140)
              : 'Verify workspace build or tests',
        });
      }
    }
  }
  return out;
}

function inferDefaultCommands(writtenPaths: string[]): Array<{ command: string; purpose: string }> {
  const cmds: Array<{ command: string; purpose: string }> = [];
  const jsFiles = writtenPaths.filter((p) => /\.(?:m?js|cjs)$/.test(p) && !/test/i.test(p));
  const jsTests = writtenPaths.filter((p) =>
    /(?:\.(?:test|spec)\.(?:m?js|cjs)|__tests__\/.*\.(?:m?js|cjs))$/i.test(p)
  );
  const pyFiles = writtenPaths.filter((p) => p.endsWith('.py'));
  const pyTests = writtenPaths.filter((p) => /^test.*\.py$|.*_test\.py$/i.test(path.posix.basename(p)));
  const hasPkgJson = writtenPaths.includes('package.json');

  for (const f of jsFiles.slice(0, 2)) {
    cmds.push({ command: `node --check ${f}`, purpose: `Syntax check ${f}` });
  }
  if (jsTests.length > 0) {
    cmds.push({ command: `node --test ${jsTests.slice(0, 3).join(' ')}`, purpose: 'Run Node unit tests' });
  } else if (hasPkgJson) {
    cmds.push({ command: 'npm test', purpose: 'Run package test script' });
  }
  if (pyFiles.length > 0) {
    cmds.push({ command: `python3 -m py_compile ${pyFiles.slice(0, 3).join(' ')}`, purpose: 'Syntax check Python files' });
  }
  if (pyTests.length > 0) {
    cmds.push({ command: 'python3 -m unittest', purpose: 'Run Python unit tests' });
  }
  return cmds.slice(0, MAX_COMMANDS_PER_ROUND);
}

export interface BuildAgentCallbacks {
  onStage?: (stage: 'preparing_workspace' | 'agents_working' | 'testing_verification', summary: string) => void;
  onExchange?: (exchange: CollaborationExchangeRecord) => void;
  onSpecialists?: (specialists: OrchestratorSpecialistTelemetry[]) => void;
  isCancelled?: () => boolean;
}

export interface BuildAgentRunResult {
  buildResult: BuildProjectResult;
  specialists: OrchestratorSpecialistTelemetry[];
  openCodeHealth: OpenCodeHealthStatus | null;
  openCodeSessionId?: string;
  openCodeProposedFilesCount: number;
  openCodeAppliedFilesCount: number;
  openRouterError?: string;
  openCodeError?: string;
  warnings: string[];
  executionErrors: string[];
  maxCallsBudget: number;
}

export interface BuildAgentServiceDeps {
  store: ChallengeStore;
  stage5Store: Stage5WorkspaceStore;
  registry: ProviderRegistry;
  openCodeService?: OpenCodeService;
  terminalService?: SandboxTerminalService;
  usageLedger?: ModelUsageLedger;
  builderManager?: BuilderWorkspaceManager;
}

export class BuildAgentService {
  private readonly store: ChallengeStore;
  private readonly stage5Store: Stage5WorkspaceStore;
  private readonly registry: ProviderRegistry;
  private readonly openCodeService?: OpenCodeService;
  private readonly terminalService?: SandboxTerminalService;
  private readonly usageLedger?: ModelUsageLedger;
  private readonly builderManager?: BuilderWorkspaceManager;

  constructor(deps: BuildAgentServiceDeps) {
    this.store = deps.store;
    this.stage5Store = deps.stage5Store;
    this.registry = deps.registry;
    this.openCodeService = deps.openCodeService;
    this.terminalService = deps.terminalService;
    this.usageLedger = deps.usageLedger;
    this.builderManager = deps.builderManager;
  }

  private async writeWorkspaceFiles(
    workspaceDir: string,
    files: ProposedBuildFile[],
    appliedBy: 'openrouter' | 'opencode',
    artifactMap: Map<string, BuildProjectFileSummary>
  ): Promise<{ applied: string[]; rejected: string[] }> {
    const resolvedBase = path.resolve(workspaceDir);
    const applied: string[] = [];
    const rejected: string[] = [];
    let totalBytes = Array.from(artifactMap.values()).reduce((sum, f) => sum + f.sizeBytes, 0);

    for (const file of files) {
      const safeRel = sanitizeBuildRelativePath(file.path);
      if (!safeRel) {
        rejected.push(file.path);
        continue;
      }
      const byteSize = Buffer.byteLength(file.content, 'utf-8');
      if (byteSize > MAX_SINGLE_FILE_BYTES || totalBytes + byteSize > MAX_WORKSPACE_WRITE_BYTES) {
        rejected.push(`${safeRel} (exceeds size limit)`);
        continue;
      }
      const targetPath = path.resolve(resolvedBase, safeRel);
      if (!targetPath.startsWith(resolvedBase + path.sep)) {
        rejected.push(`${safeRel} (outside workspace)`);
        continue;
      }

      // Check existing target is not a symlink
      let existed: boolean;
      try {
        const stat = await fs.lstat(targetPath);
        if (stat.isSymbolicLink()) {
          rejected.push(`${safeRel} (symlink blocked)`);
          continue;
        }
        existed = stat.isFile();
      } catch {
        existed = false;
      }

      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(targetPath, file.content, 'utf-8');
      const prevSize = artifactMap.get(safeRel)?.sizeBytes ?? 0;
      totalBytes = totalBytes - prevSize + byteSize;
      artifactMap.set(safeRel, {
        path: safeRel,
        sizeBytes: byteSize,
        action: existed ? 'modified' : 'created',
        appliedBy,
      });
      applied.push(safeRel);
    }
    return { applied, rejected };
  }

  private async listWorkspaceFiles(workspaceDir: string, maxFiles = 24): Promise<string[]> {
    const resolvedBase = path.resolve(workspaceDir);
    const found: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      if (found.length >= maxFiles) return;
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (found.length >= maxFiles) break;
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.env')) {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const rel = path.relative(resolvedBase, full).split(path.sep).join('/');
          found.push(rel);
        }
      }
    };
    await walk(resolvedBase);
    return found;
  }

  private async readWorkspaceSnapshot(workspaceDir: string, relPaths: string[]): Promise<string> {
    const resolvedBase = path.resolve(workspaceDir);
    const parts: string[] = [];
    for (const rel of relPaths.slice(0, 8)) {
      const safe = sanitizeBuildRelativePath(rel);
      if (!safe) continue;
      const full = path.resolve(resolvedBase, safe);
      if (!full.startsWith(resolvedBase + path.sep)) continue;
      try {
        const content = await fs.readFile(full, 'utf-8');
        parts.push(`--- ${safe} ---\n${content.slice(0, 3500)}`);
      } catch {
        // Skip unreadable
      }
    }
    return parts.join('\n\n').slice(0, 14_000);
  }

  private async recordSharedEvidence(
    ownerId: string,
    workspaceId: string,
    actor: 'specialist_agent' | 'terminal_history',
    claim: string,
    notes: string,
    classification: EvidenceNotebookEntry['classification']
  ): Promise<void> {
    await this.stage5Store
      .mutateRecord(ownerId, workspaceId, (s5) => {
        const now = new Date().toISOString();
        s5.evidenceItems.unshift({
          id: `bld_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
          challengeId: workspaceId,
          origin: actor,
          classification,
          claim: claim.slice(0, 900),
          notes: notes.slice(0, 400),
          confidence: classification === 'verified_finding' ? 'high' : 'medium',
          confidenceBasis:
            classification === 'verified_finding'
              ? 'Verified via bounded workspace terminal command execution.'
              : 'Collaborative OpenRouter / OpenCode build exchange.',
          sources: [],
          linkedStepIds: [],
          linkedHypothesisIds: [],
          verifiedByTaskIds: [],
          contradictsIds: [],
          createdAt: now,
          updatedAt: now,
        });
      })
      .catch(() => {});
  }

  public async runBuild(params: {
    taskId: string;
    workspace: Challenge;
    requestText: string;
    instructions?: string;
    decision: AnalystClassificationDecision;
    isIteration?: boolean;
    conversationHistory?: Array<{ role: 'user' | 'assistant'; text: string }>;
    modelChoice?: string;
    auth: TerminalAuthContext;
    callbacks?: BuildAgentCallbacks;
  }): Promise<BuildAgentRunResult> {
    const { workspace, requestText, instructions, decision, auth, callbacks } = params;
    const budget = getBuildBudgetConfig();
    const warnings: string[] = [];
    const executionErrors: string[] = [];
    const openRouterNotes: string[] = [];
    const openCodeNotes: string[] = [];
    const unresolvedIssues: string[] = [];
    const commandsExecuted: BuildCommandRecord[] = [];
    const artifactMap = new Map<string, BuildProjectFileSummary>();
    const modelsUsed = new Set<string>();
    let totalModelCalls = 0;
    let actualTotalTokens = 0;
    let providerReportedCostUsd: number | null = null;
    let estimatedCostUsd: number | null = null;

    let openRouterUsed = false;
    let openRouterError: string | undefined;
    let openRouterStatusReason = 'OpenRouter is not configured.';
    let openCodeUsed = false;
    let openCodeError: string | undefined;
    let openCodeStatusReason = 'OpenCode integration is not configured.';
    let openCodeHealth: OpenCodeHealthStatus | null = null;
    let openCodeSessionId: string | undefined;
    let openCodeProposedFilesCount = 0;
    let openCodeAppliedFilesCount = 0;

    let projectSummary = '';
    let techStack = decision.suggestedStack?.length ? [...decision.suggestedStack] : ['Node.js', 'JavaScript (ESM)'];
    let collaborationRounds: number;
    let latestCommands: Array<{ command: string; purpose: string }> = [];

    let roster: OrchestratorSpecialistTelemetry[] = applyAnalystDecisionToRoster(
      createQueuedSpecialistRoster(),
      decision
    );
    const setSpecialist = (
      role: OrchestratorLogicalRoleId,
      patch: Parameters<typeof updateSpecialistInRoster>[2]
    ) => {
      roster = updateSpecialistInRoster(roster, role, patch);
      callbacks?.onSpecialists?.(roster.map((item) => ({ ...item })));
    };
    callbacks?.onSpecialists?.(roster.map((item) => ({ ...item })));

    callbacks?.onStage?.('preparing_workspace', 'Initializing isolated project workspace.');

    const isBuilderWorkspace = Boolean(
      this.builderManager && this.builderManager.isBuilderProjectId(workspace.id)
    );
    const workspaceDir = isBuilderWorkspace && this.builderManager
      ? await this.builderManager.resolveWorkspacePath(workspace.id)
      : await this.store.resolveWorkspacePath(workspace.id);
    if (!workspaceDir) {
      throw new Error('Failed to initialize isolated project workspace directory.');
    }
    await fs.mkdir(workspaceDir, { recursive: true });

    const emitExchange = (exchange: Omit<CollaborationExchangeRecord, 'timestamp'>) => {
      callbacks?.onExchange?.({ ...exchange, timestamp: new Date().toISOString() });
    };

    const existingWorkspaceFiles = await this.listWorkspaceFiles(workspaceDir);

    const hasConfiguredProvider = this.registry.listProviderSummaries().some((p) => p.configured);
    const router = new IntelligentModelRouter(this.registry, {
      maxAttempts: 2,
      maxTotalDurationMs: 45_000,
    });

    const callOpenRouterJson = async (
      roleLabel: string,
      systemPrompt: string,
      userPrompt: string,
      maxOutputTokens = 2800
    ): Promise<Record<string, unknown> | null> => {
      if (!hasConfiguredProvider) {
        openRouterStatusReason = 'No OpenRouter API key is configured. Add one in Settings → A. OpenRouter.';
        return null;
      }
      if (totalModelCalls >= budget.maxModelCalls) {
        warnings.push(`Reached MAX_MODEL_CALLS_PER_RUN (${budget.maxModelCalls}); stopping additional OpenRouter calls.`);
        return null;
      }

      const requestedModel =
        params.modelChoice || process.env.OPENROUTER_DEFAULT_MODEL?.trim() || 'auto';

      try {
        const plan = router.planRoute({
          challenge: workspace,
          userPrompt,
          includeFiles: false,
          modelChoice: requestedModel,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          maxOutputTokens,
          allowPaidTiers: budget.allowPaidTiers,
          requireVerifiedZeroPricing: budget.requireVerifiedZeroPricing,
        });

        const result = await router.executeWithFallback(plan, () => ({
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.2,
          maxOutputTokens,
        }));

        totalModelCalls += 1;
        openRouterUsed = true;
        modelsUsed.add(result.selectedCandidate.model.id);
        openRouterStatusReason = `Connected via ${result.selectedCandidate.model.id}.`;

        const usage = result.completion.usage;
        const costs = calculateUsageCosts({
          model: result.selectedCandidate.model,
          pricingClass: result.selectedCandidate.pricingClass,
          promptTokens: usage?.promptTokens,
          completionTokens: usage?.completionTokens,
          estimatedPromptTokens: plan.contextEstimate.totalRequiredTokens,
          providerReportedCostUsd: usage?.costUsd ?? null,
        });
        if (usage?.totalTokens) actualTotalTokens += usage.totalTokens;
        if (costs.providerReportedCostUsd !== null) {
          providerReportedCostUsd = (providerReportedCostUsd ?? 0) + costs.providerReportedCostUsd;
        } else if (costs.estimatedCostUsd !== null) {
          estimatedCostUsd = (estimatedCostUsd ?? 0) + costs.estimatedCostUsd;
        }

        if (this.usageLedger) {
          await this.usageLedger
            .recordUsage({
              eventId: `${params.taskId}_${roleLabel}_${totalModelCalls}`,
              runId: params.taskId,
              taskId: `${params.taskId}_${roleLabel}_${totalModelCalls}`,
              ownerId: auth.ownerId,
              challengeId: workspace.id,
              providerId: result.completion.providerId,
              modelId: result.selectedCandidate.model.id,
              pricingClass: result.selectedCandidate.pricingClass,
              promptTokens: usage?.promptTokens ?? null,
              completionTokens: usage?.completionTokens ?? null,
              totalTokens: usage?.totalTokens ?? null,
              estimatedPromptTokens: plan.contextEstimate.totalRequiredTokens,
              providerReportedCostUsd: costs.providerReportedCostUsd,
              estimatedCostUsd: costs.estimatedCostUsd,
              pricingDocumented: costs.pricingDocumented,
              recordedAt: new Date().toISOString(),
            })
            .catch(() => {});
        }

        return extractJsonObject(result.completion.text);
      } catch (err) {
        const msg =
          err instanceof RoutingError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'OpenRouter request failed.';
        openRouterError = msg;
        openRouterStatusReason = msg;
        executionErrors.push(`OpenRouter (${roleLabel}): ${msg}`);
        warnings.push(`OpenRouter ${roleLabel} step skipped: ${msg}`);
        return null;
      }
    };

    // Prepare OpenCode session once if available (mutual fault isolation!)
    const ensureOpenCodeSession = async (): Promise<string | null> => {
      if (!this.openCodeService) {
        openCodeStatusReason = 'OpenCode service is not attached.';
        return null;
      }
      try {
        const cachedAvailable = this.openCodeService.getCachedHealthStatus().available;
        const health = await this.openCodeService.getHealthStatus(!cachedAvailable);
        openCodeHealth = health;
        openCodeStatusReason = health.reason;
        if (!health.enabled || !health.available) {
          return null;
        }
        const ws = await this.openCodeService.getWorkspace(workspace.id, auth, false);
        const session =
          ws.sessions[ws.sessions.length - 1] ??
          (await this.openCodeService.createSession({
            challengeId: workspace.id,
            auth,
            title: `Build · ${workspace.title.slice(0, 48)}`,
          }));
        openCodeSessionId = session.sessionId;
        return session.sessionId;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to reach OpenCode service.';
        openCodeError = msg;
        openCodeStatusReason = msg;
        executionErrors.push(`OpenCode: ${msg}`);
        return null;
      }
    };

    const runOpenCodeRound = async (
      round: number,
      phase: 'execute' | 'improve',
      prompt: string
    ): Promise<{ applied: string[]; text: string }> => {
      const sessionId = openCodeSessionId ?? (await ensureOpenCodeSession());
      if (!sessionId || !this.openCodeService) {
        return { applied: [], text: '' };
      }
      try {
        const msgResult = await this.openCodeService.sendMessage({
          challengeId: workspace.id,
          sessionId,
          auth,
          prompt,
        });
        const degradedWarning = msgResult.assistantMessage.warnings.find((w) =>
          /fell back gracefully|exited with code|returned an empty response/i.test(w)
        );
        if (msgResult.session.status === 'fallback' || degradedWarning) {
          const msg = degradedWarning ?? 'OpenCode server fell back without a live response.';
          openCodeError = msg;
          openCodeStatusReason = msg;
          executionErrors.push(`OpenCode: ${msg}`);
          warnings.push(msg);
          return { applied: [], text: '' };
        }

        openCodeUsed = true;
        const text = msgResult.assistantMessage.content.trim();
        if (text) {
          openCodeNotes.push(`Round ${round}: ${text.slice(0, 320)}`);
        }

        const applied: string[] = [];
        for (const proposal of msgResult.createdProposals) {
          openCodeProposedFilesCount += proposal.changes.length;
          // Auto-apply ONLY strictly workspace-confined, allowlisted project files for BUILD mode
          const allSafe = proposal.changes.every((c) => sanitizeBuildRelativePath(c.filePath) !== null);
          if (allSafe && proposal.changes.length > 0) {
            try {
              const approvalRes = await this.openCodeService.approveProposal({
                challengeId: workspace.id,
                proposalId: proposal.proposalId,
                auth,
                decisionNote: 'Routine workspace-confined BUILD mode operation approved by policy.',
              });
              openCodeAppliedFilesCount += approvalRes.appliedFiles.length;
              for (const rel of approvalRes.appliedFiles) {
                const safeRel = sanitizeBuildRelativePath(rel) ?? rel;
                const full = path.resolve(workspaceDir, safeRel);
                const stat = await fs.stat(full).catch(() => null);
                artifactMap.set(safeRel, {
                  path: safeRel,
                  sizeBytes: stat?.size ?? 0,
                  action: 'modified',
                  appliedBy: 'opencode',
                });
                applied.push(safeRel);
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'Failed to apply OpenCode file change.';
              warnings.push(msg);
            }
          } else if (proposal.changes.length > 0) {
            warnings.push(
              `Skipped OpenCode proposal "${proposal.title}" because one or more paths are outside the allowed build policy.`
            );
          }
        }

        emitExchange({
          round,
          actor: 'opencode',
          phase,
          summary:
            applied.length > 0
              ? `OpenCode executed and applied ${applied.length} workspace file(s).`
              : text
                ? `OpenCode responded with workspace analysis (${text.slice(0, 140)}).`
                : 'OpenCode completed round with no file changes.',
          artifactsReferenced: applied,
          errorsDetected: [],
        });

        await this.recordSharedEvidence(
          auth.ownerId,
          workspace.id,
          'specialist_agent',
          `OpenCode BUILD round ${round} (${phase}): ${text.slice(0, 500) || 'Applied workspace changes.'}`,
          applied.length > 0 ? `Applied: ${applied.join(', ')}` : 'No direct file writes.',
          'unverified_hypothesis'
        );

        return { applied, text };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'OpenCode execution failed.';
        openCodeError = msg;
        openCodeStatusReason = msg;
        executionErrors.push(`OpenCode: ${msg}`);
        warnings.push(`OpenCode round ${round} skipped: ${msg}`);
        return { applied: [], text: '' };
      }
    };

    const runWorkspaceCommands = async (
      round: number,
      commands: Array<{ command: string; purpose: string }>
    ): Promise<BuildCommandRecord[]> => {
      const roundRecords: BuildCommandRecord[] = [];
      if (commands.length === 0) return roundRecords;

      if (isBuilderWorkspace && this.builderManager) {
        for (const item of commands.slice(0, MAX_COMMANDS_PER_ROUND)) {
          const outcome = await this.builderManager.executeCommand(workspace.id, item.command);
          const combined = [outcome.stdout, outcome.stderr].filter(Boolean).join('\n').trim();
          const rec: BuildCommandRecord = {
            command: item.command,
            purpose: item.purpose,
            exitCode: outcome.exitCode,
            durationMs: outcome.durationMs,
            outputPreview: combined.slice(0, 1200) || '(no output)',
            status: outcome.status,
            round,
            executedAt: outcome.executedAt,
          };
          roundRecords.push(rec);
          commandsExecuted.push(rec);
          if (outcome.status === 'blocked' && outcome.blockedReason) {
            warnings.push(`Blocked disallowed command "${item.command}": ${outcome.blockedReason}`);
          }
        }
        const failed = roundRecords.filter((r) => r.status === 'failed');
        const passed = roundRecords.filter((r) => r.status === 'passed');
        emitExchange({
          round,
          actor: 'workspace_runner',
          phase: 'verify',
          summary: `Executed ${roundRecords.length} command(s): ${passed.length} passed, ${failed.length} failed.`,
          artifactsReferenced: Array.from(artifactMap.keys()).slice(0, 8),
          errorsDetected: failed.map((f) => `${f.command} (exit ${f.exitCode}): ${f.outputPreview.slice(0, 160)}`),
        });
        return roundRecords;
      }

      if (!this.terminalService) {
        warnings.push('Workspace terminal service is unavailable; commands could not be executed.');
        return roundRecords;
      }

      let sessionId: string | null = null;
      try {
        const session = await this.terminalService.createSession(workspace.id, auth.ownerId);
        sessionId = session.sessionId;
        for (const item of commands.slice(0, MAX_COMMANDS_PER_ROUND)) {
          const check = isAllowedBuildCommand(item.command);
          const now = new Date().toISOString();
          if (!check.ok) {
            const blockedRec: BuildCommandRecord = {
              command: item.command,
              purpose: item.purpose,
              exitCode: -1,
              durationMs: 0,
              outputPreview: check.reason ?? 'Command blocked by workspace policy.',
              status: 'blocked',
              round,
              executedAt: now,
            };
            roundRecords.push(blockedRec);
            commandsExecuted.push(blockedRec);
            warnings.push(`Blocked disallowed command "${item.command}": ${check.reason}`);
            continue;
          }

          const outcome = await this.terminalService.executeManualCommand(
            sessionId,
            item.command,
            auth.ownerId,
            workspace.id
          );
          const combined = [outcome.stdout, outcome.stderr].filter(Boolean).join('\n').trim();
          const rec: BuildCommandRecord = {
            command: item.command,
            purpose: item.purpose,
            exitCode: outcome.exitCode,
            durationMs: outcome.durationMs,
            outputPreview: combined.slice(0, 1200) || '(no output)',
            status: outcome.exitCode === 0 ? 'passed' : 'failed',
            round,
            executedAt: now,
          };
          roundRecords.push(rec);
          commandsExecuted.push(rec);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Workspace command execution error.';
        executionErrors.push(`Terminal: ${msg}`);
        warnings.push(msg);
      } finally {
        if (sessionId) {
          await this.terminalService.closeSession(sessionId, auth.ownerId).catch(() => {});
        }
      }

      const failed = roundRecords.filter((r) => r.status === 'failed');
      const passed = roundRecords.filter((r) => r.status === 'passed');
      emitExchange({
        round,
        actor: 'workspace_runner',
        phase: 'verify',
        summary: `Executed ${roundRecords.length} command(s): ${passed.length} passed, ${failed.length} failed.`,
        artifactsReferenced: Array.from(artifactMap.keys()).slice(0, 8),
        errorsDetected: failed.map((f) => `${f.command} (exit ${f.exitCode}): ${f.outputPreview.slice(0, 160)}`),
      });

      await this.recordSharedEvidence(
        auth.ownerId,
        workspace.id,
        'terminal_history',
        `Workspace build verification round ${round}: ${passed.length} passed, ${failed.length} failed.`,
        roundRecords.map((r) => `${r.command} -> exit ${r.exitCode}`).join('; '),
        failed.length === 0 && passed.length > 0 ? 'verified_finding' : 'unverified_hypothesis'
      );

      return roundRecords;
    };

    // ===== COLLABORATION ROUND 1: OpenRouter Plans -> OpenCode Executes -> Workspace Verifies =====
    const taskCategoryLabel = getTaskCategoryLabel(decision.taskCategory);
    const specialistDirectives = formatGeneralSpecialistDirective(
      decision.generalSpecialists ?? []
    );
    const isExplainOnly = decision.taskCategory === 'EXPLAIN_CODE' && !params.isIteration;
    const conversationDigest =
      params.conversationHistory && params.conversationHistory.length > 0
        ? params.conversationHistory
            .slice(-6)
            .map((turn) => `${turn.role === 'user' ? 'User' : 'B345T 44'}: ${turn.text.slice(0, 400)}`)
            .join('\n')
        : '';

    callbacks?.onStage?.(
      'agents_working',
      isExplainOnly
        ? 'Analyzing workspace files to explain the codebase.'
        : params.isIteration
          ? 'OpenRouter is planning targeted edits to the existing project.'
          : 'OpenRouter is planning project architecture and generating code.'
    );
    collaborationRounds = 1;

    const planSystemPrompt = isExplainOnly
      ? [
          'You are B345T 44 — Code Explanation & Review Analyst.',
          'Read the user request and workspace files, then return ONLY a valid JSON object:',
          '{ "projectSummary": "clear, structured explanation referencing actual files", "techStack": ["detected stack"], "files": [], "verificationCommands": [], "openCodeInstructions": "" }',
        ].join('\n')
      : [
          'You are the Lead Software Architect (OpenRouter) inside B345T 44 collaborating with OpenCode in an isolated project workspace.',
          `Task Category: ${taskCategoryLabel} (${decision.taskCategory ?? 'NEW_PROJECT'}).`,
          `Active Specialists:\n${specialistDirectives}`,
          params.isIteration
            ? 'This is a follow-up modification on an EXISTING project. Preserve all working features and modify ONLY what the user requested.'
            : 'Design complete, modular, runnable project files with clean UI/UX and automated tests.',
          'No external network installs are guaranteed; prefer clean, zero-dependency, production-grade code (e.g., HTML5/CSS3/ESM JS with index.html for web apps so the live preview works immediately, Node.js ESM + node:test, or Python 3 + unittest).',
          'Return ONLY a single valid JSON object with this schema:',
          '{',
          '  "projectSummary": "concise summary of what was built or updated",',
          '  "techStack": ["array of technologies"],',
          '  "files": [{ "path": "relative/file.ext", "content": "complete file contents" }],',
          '  "verificationCommands": [{ "command": "node --test tests/app.test.mjs", "purpose": "Run automated tests" }],',
          '  "openCodeInstructions": "specific implementation or review instructions for OpenCode"',
          '}',
          'Allowed commands ONLY: node --check <file>, node --test <files>, python3 -m py_compile <files>, python3 -m unittest, npm test, npm run build, npx tsc --noEmit.',
          'Never include .env files, secrets, or shell chaining (&&, |, ;).',
        ].join('\n');

    const planUserPrompt = [
      `User Request:\n${requestText.slice(0, 4000)}`,
      conversationDigest ? `Conversation History:\n${conversationDigest}` : '',
      instructions ? `Instructions:\n${instructions.slice(0, 1500)}` : '',
      `Analyst Team Decision:\n- Category: ${taskCategoryLabel}\n- Domain: ${decision.detectedDomain}\n- Objective: ${decision.objective}\n- Suggested Stack: ${(decision.suggestedStack ?? []).join(', ')}\n- Execution Plan:\n${decision.executionPlan.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}`,
      existingWorkspaceFiles.length > 0
        ? `Existing Workspace Files:\n${existingWorkspaceFiles.join(', ')}\n\n${await this.readWorkspaceSnapshot(workspaceDir, existingWorkspaceFiles)}`
        : 'Existing Workspace Files: none (fresh project workspace).',
    ]
      .filter(Boolean)
      .join('\n\n');

    const selectedEngineeringRoles = (decision.generalSpecialists ?? []).filter(
      (role): role is 'frontend_developer' | 'backend_developer' | 'database_engineer' | 'ui_ux_specialist' | 'documentation_specialist' =>
        role === 'frontend_developer' ||
        role === 'backend_developer' ||
        role === 'database_engineer' ||
        role === 'ui_ux_specialist' ||
        role === 'documentation_specialist'
    );
    setSpecialist('software_architect', {
      status: 'running',
      outputSummary: 'Designing project architecture and file structure.',
    });
    for (const engRole of selectedEngineeringRoles) {
      setSpecialist(engRole, {
        status: 'running',
        outputSummary: 'Co-authoring solution specification.',
      });
    }

    const planJson = await callOpenRouterJson('plan', planSystemPrompt, planUserPrompt, 3500);
    let openCodeBrief = `Implement the following software project inside the workspace and propose complete, tested files:\n${requestText}\n\nAnalyst plan:\n${decision.executionPlan.join('\n')}`;
    const latestPlanModel = Array.from(modelsUsed)[0];

    if (planJson) {
      if (typeof planJson.projectSummary === 'string' && planJson.projectSummary.trim()) {
        projectSummary = planJson.projectSummary.trim().slice(0, 600);
      }
      if (Array.isArray(planJson.techStack)) {
        const parsedStack = planJson.techStack
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s) => s.trim().slice(0, 40))
          .slice(0, 8);
        if (parsedStack.length > 0) techStack = parsedStack;
      }

      const proposedFiles = parseProposedFiles(planJson.files);
      const { applied, rejected } = await this.writeWorkspaceFiles(
        workspaceDir,
        proposedFiles,
        'openrouter',
        artifactMap
      );
      if (rejected.length > 0) {
        warnings.push(`Rejected unsafe/oversized build file paths: ${rejected.join(', ')}`);
      }
      latestCommands = parseProposedCommands(planJson.verificationCommands ?? planJson.commands);

      if (typeof planJson.openCodeInstructions === 'string' && planJson.openCodeInstructions.trim()) {
        openCodeBrief = planJson.openCodeInstructions.trim().slice(0, 1800);
      }

      openRouterNotes.push(
        `Round 1 plan generated ${applied.length} file(s): ${projectSummary || 'Project scaffolded.'}`
      );
      emitExchange({
        round: 1,
        actor: 'openrouter',
        phase: 'plan',
        summary: `OpenRouter planned architecture (${techStack.join(', ')}) and wrote ${applied.length} workspace file(s).`,
        artifactsReferenced: applied,
        errorsDetected: [],
      });

      setSpecialist('software_architect', {
        status: 'completed',
        ...(latestPlanModel ? { modelUsed: latestPlanModel } : {}),
        artifacts: applied,
        outputSummary: `Planned ${techStack.join(', ')} (${applied.length} initial file(s)).`,
      });
      for (const engRole of selectedEngineeringRoles) {
        setSpecialist(engRole, {
          status: 'completed',
          ...(latestPlanModel ? { modelUsed: latestPlanModel } : {}),
          artifacts: applied,
          outputSummary: `Contributed implementation structure (${applied.length} file(s)).`,
        });
      }

      await this.recordSharedEvidence(
        auth.ownerId,
        workspace.id,
        'specialist_agent',
        `OpenRouter BUILD round 1 plan: ${projectSummary || 'Generated initial project files.'}`,
        `Files: ${applied.join(', ') || 'none'}`,
        'unverified_hypothesis'
      );
    } else {
      setSpecialist('software_architect', {
        status: 'skipped',
        outputSummary: openRouterStatusReason,
      });
      for (const engRole of selectedEngineeringRoles) {
        setSpecialist(engRole, {
          status: 'skipped',
          outputSummary: openRouterStatusReason,
        });
      }
    }

    if (callbacks?.isCancelled?.()) {
      throw new Error('Build task cancelled.');
    }

    let lastRoundCommands: BuildCommandRecord[] = [];
    if (!isExplainOnly) {
      // OpenCode executes / reviews / refines in Round 1
      setSpecialist('opencode_executor', {
        status: 'running',
        outputSummary: 'Executing workspace code generation and inspection via internal OpenCode runtime.',
      });
      const ocRound1Prompt = [
        'BUILD MODE — Collaborative Round 1 (Execute & Inspect).',
        `User Request: ${requestText.slice(0, 2000)}`,
        `Analyst Classification: BUILD (${decision.detectedDomain})`,
        `Execution Plan:\n${decision.executionPlan.map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
        `OpenRouter Handoff:\n${openCodeBrief}`,
        artifactMap.size > 0
          ? `Files currently in workspace: ${Array.from(artifactMap.keys()).join(', ')}. Inspect them for bugs, missing features, or missing tests, and propose concrete file updates using fenced file blocks.`
          : 'OpenRouter did not write files yet. Generate the complete modular project files and tests directly inside the workspace using fenced file blocks.',
      ].join('\n\n');

      const ocRound1Res = await runOpenCodeRound(1, 'execute', ocRound1Prompt);
      setSpecialist('opencode_executor', {
        status: openCodeUsed ? 'completed' : openCodeError ? 'failed' : 'skipped',
        artifacts: ocRound1Res.applied,
        ...(openCodeError ? { error: openCodeError } : {}),
        outputSummary: openCodeUsed
          ? `Applied ${ocRound1Res.applied.length} file update(s) via internal OpenCode runtime.`
          : openCodeStatusReason,
      });

      if (callbacks?.isCancelled?.()) {
        throw new Error('Build task cancelled.');
      }

      // Run real verification commands inside workspace
      callbacks?.onStage?.('testing_verification', 'Running workspace tests and build verification.');
      setSpecialist('testing_qa', {
        status: 'running',
        outputSummary: 'Executing workspace syntax, build, and automated test commands.',
      });
      const allCurrentFiles = await this.listWorkspaceFiles(workspaceDir);
      if (latestCommands.length === 0) {
        latestCommands = inferDefaultCommands(allCurrentFiles);
      }
      lastRoundCommands = await runWorkspaceCommands(1, latestCommands);
      const r1Failed = lastRoundCommands.filter((c) => c.status === 'failed');
      setSpecialist('testing_qa', {
        status:
          r1Failed.length > 0
            ? 'failed'
            : lastRoundCommands.some((c) => c.status === 'passed')
              ? 'completed'
              : 'skipped',
        outputSummary:
          lastRoundCommands.length > 0
            ? `Round 1: ${lastRoundCommands.filter((c) => c.status === 'passed').length} passed, ${r1Failed.length} failed.`
            : 'No runnable test/check commands detected yet.',
        ...(r1Failed.length > 0 ? { error: r1Failed.map((f) => f.command).join(', ') } : {}),
      });
    } else {
      setSpecialist('opencode_executor', {
        status: 'skipped',
        outputSummary: 'Read-only code explanation request.',
      });
      setSpecialist('testing_qa', {
        status: 'skipped',
        outputSummary: 'Read-only code explanation request.',
      });
    }

    // ===== COLLABORATION ROUNDS 2..3: OpenRouter Reviews -> OpenCode Improves -> Re-Verify =====
    let debugInvoked = false;
    for (let round = 2; round <= MAX_BUILD_ROUNDS; round += 1) {
      if (callbacks?.isCancelled?.()) break;
      const failedCmds = lastRoundCommands.filter((c) => c.status === 'failed');
      const noCommandsYet = lastRoundCommands.length === 0 && artifactMap.size > 0;
      const shouldImprove = failedCmds.length > 0 || noCommandsYet;
      if (!shouldImprove) break;
      if (!hasConfiguredProvider && !openCodeUsed) break;
      if (totalModelCalls >= budget.maxModelCalls && !openCodeUsed) break;

      debugInvoked = true;
      collaborationRounds = round;
      setSpecialist('debugging_specialist', {
        status: 'running',
        outputSummary: `Round ${round}: Diagnosing ${failedCmds.length || 'untested'} issue(s) from workspace verification output.`,
      });
      callbacks?.onStage?.(
        'agents_working',
        `Round ${round}: OpenRouter reviewing errors and OpenCode applying targeted fixes.`
      );

      const snapshot = await this.readWorkspaceSnapshot(workspaceDir, Array.from(artifactMap.keys()));
      const errorDigest =
        failedCmds.length > 0
          ? failedCmds
              .map((c) => `Command: ${c.command}\nExit: ${c.exitCode}\nOutput:\n${c.outputPreview}`)
              .join('\n\n')
          : 'No verification commands executed yet. Add runnable tests and verification commands.';

      const reviewJson = await callOpenRouterJson(
        `review_r${round}`,
        [
          'You are reviewing real workspace test/build results for a software project.',
          'Diagnose concrete defects strictly from the terminal output and source files below.',
          'Return ONLY a valid JSON object:',
          '{',
          '  "diagnosis": "root cause summary",',
          '  "files": [{ "path": "relative/file.ext", "content": "complete corrected file" }],',
          '  "verificationCommands": [{ "command": "node --test ...", "purpose": "Verify fix" }],',
          '  "openCodeInstructions": "targeted fix instructions for OpenCode"',
          '}',
        ].join('\n'),
        [
          `Original Request: ${requestText.slice(0, 1500)}`,
          `Round ${round - 1} Test/Build Results:\n${errorDigest}`,
          `Current Workspace Files:\n${snapshot}`,
        ].join('\n\n'),
        3000
      );

      let improvementNotes = errorDigest;
      if (reviewJson) {
        const diagnosis =
          typeof reviewJson.diagnosis === 'string' && reviewJson.diagnosis.trim()
            ? reviewJson.diagnosis.trim().slice(0, 500)
            : 'Proposed corrective updates based on command output.';
        openRouterNotes.push(`Round ${round} review: ${diagnosis}`);
        const fixedFiles = parseProposedFiles(reviewJson.files);
        const { applied } = await this.writeWorkspaceFiles(
          workspaceDir,
          fixedFiles,
          'openrouter',
          artifactMap
        );
        const nextCmds = parseProposedCommands(
          reviewJson.verificationCommands ?? reviewJson.commands
        );
        if (nextCmds.length > 0) latestCommands = nextCmds;
        if (typeof reviewJson.openCodeInstructions === 'string' && reviewJson.openCodeInstructions.trim()) {
          improvementNotes = `${diagnosis}\n\n${reviewJson.openCodeInstructions.trim()}`;
        } else {
          improvementNotes = diagnosis;
        }
        emitExchange({
          round,
          actor: 'openrouter',
          phase: 'review',
          summary: `OpenRouter diagnosed issues (${diagnosis.slice(0, 140)}) and updated ${applied.length} file(s).`,
          artifactsReferenced: applied,
          errorsDetected: failedCmds.map((f) => `${f.command} (exit ${f.exitCode})`),
        });
      }

      if (openCodeSessionId || openCodeUsed) {
        await runOpenCodeRound(
          round,
          'improve',
          [
            `BUILD MODE — Collaborative Round ${round} (Improve & Fix).`,
            `Review / Errors:\n${improvementNotes.slice(0, 1800)}`,
            `Current workspace files: ${Array.from(artifactMap.keys()).join(', ')}.`,
            'Apply minimal, targeted fixes to resolve the reported failures and preserve working tests.',
          ].join('\n\n')
        );
      }

      callbacks?.onStage?.('testing_verification', `Round ${round}: Re-running tests and build verification.`);
      setSpecialist('testing_qa', {
        status: 'running',
        outputSummary: `Re-running workspace verification commands (Round ${round}).`,
      });
      const updatedFileList = await this.listWorkspaceFiles(workspaceDir);
      if (latestCommands.length === 0) {
        latestCommands = inferDefaultCommands(updatedFileList);
      }
      lastRoundCommands = await runWorkspaceCommands(round, latestCommands);
      const roundFailed = lastRoundCommands.filter((c) => c.status === 'failed');
      setSpecialist('testing_qa', {
        status:
          roundFailed.length > 0
            ? 'failed'
            : lastRoundCommands.some((c) => c.status === 'passed')
              ? 'completed'
              : 'skipped',
        outputSummary: `Round ${round}: ${lastRoundCommands.filter((c) => c.status === 'passed').length} passed, ${roundFailed.length} failed.`,
      });
      setSpecialist('debugging_specialist', {
        status: roundFailed.length === 0 ? 'completed' : 'failed',
        outputSummary:
          roundFailed.length === 0
            ? `Resolved errors in Round ${round}.`
            : `Remaining failure after Round ${round}: ${roundFailed.map((f) => f.command).join(', ')}`,
      });
    }

    if (!debugInvoked) {
      setSpecialist('debugging_specialist', {
        status: 'skipped',
        outputSummary: 'No failed build or test commands required debugging.',
      });
    }

    // ===== Automated Security & Code Review Pass =====
    const workspaceFileList = await this.listWorkspaceFiles(workspaceDir);
    const securityAudit = await auditWorkspaceSecurityAndCode(workspaceDir, workspaceFileList);
    if (securityAudit.criticalIssues.length > 0) {
      unresolvedIssues.push(...securityAudit.criticalIssues);
      setSpecialist('security_reviewer', {
        status: 'failed',
        artifacts: workspaceFileList,
        error: securityAudit.criticalIssues.join('; '),
        outputSummary: `Security audit flagged ${securityAudit.criticalIssues.length} critical issue(s) across ${securityAudit.filesAudited} file(s).`,
      });
    } else {
      setSpecialist('security_reviewer', {
        status: workspaceFileList.length > 0 ? 'completed' : 'skipped',
        artifacts: workspaceFileList,
        outputSummary:
          workspaceFileList.length > 0
            ? `Audited ${securityAudit.filesAudited} workspace file(s): zero leaked secrets or symlink escapes${securityAudit.findings.length > 0 ? ` (${securityAudit.findings.length} advisory note(s))` : ''}.`
            : 'No workspace files to audit.',
      });
    }
    if (securityAudit.findings.length > 0) {
      warnings.push(...securityAudit.findings.map((f) => `Code/Security advisory: ${f}`));
    }

    setSpecialist('code_reviewer', {
      status:
        workspaceFileList.length === 0
          ? 'skipped'
          : lastRoundCommands.some((c) => c.status === 'failed')
            ? 'failed'
            : 'completed',
      artifacts: workspaceFileList,
      outputSummary:
        workspaceFileList.length > 0
          ? `Reviewed ${workspaceFileList.length} workspace file(s) across ${collaborationRounds} collaboration round(s).`
          : 'No generated files available for code review.',
    });

    if (selectedEngineeringRoles.includes('documentation_specialist')) {
      setSpecialist('documentation_specialist', {
        status: securityAudit.hasDocs || openRouterUsed ? 'completed' : 'skipped',
        outputSummary: securityAudit.hasDocs
          ? 'Verified Markdown documentation inside workspace.'
          : 'Summarized setup and usage inside build report.',
      });
    }

    // ===== Honest Final Independent Verification Gate =====
    const finalArtifacts = Array.from(artifactMap.values());
    const verifiedOnDisk = workspaceFileList.length > 0;
    const ranAnyReal = commandsExecuted.some((c) => c.status === 'passed' || c.status === 'failed');
    const testsCmds = lastRoundCommands.filter((c) => /test|unittest/i.test(c.command));
    const buildCmds = lastRoundCommands.filter((c) => /build|tsc|py_compile|--check/i.test(c.command));
    const testsRun = testsCmds.some((c) => c.status === 'passed' || c.status === 'failed');
    const testsPassed = testsRun && testsCmds.every((c) => c.status === 'passed');
    const buildRun = buildCmds.some((c) => c.status === 'passed' || c.status === 'failed');
    const buildPassed = buildRun && buildCmds.every((c) => c.status === 'passed');
    const finalFailures = lastRoundCommands.filter((c) => c.status === 'failed');

    const isOpenRouterAuthFailure = Boolean(openRouterError && /\b(401|403|user not found|unauthorized|invalid.*key)\b/i.test(openRouterError));
    let buildStatus: BuildVerificationStatus;
    if (isExplainOnly && openRouterUsed) {
      buildStatus = 'verified_passing';
    } else if (finalArtifacts.length === 0 && !openRouterUsed && !openCodeUsed) {
      buildStatus = 'blocked';
      unresolvedIssues.push(
        isOpenRouterAuthFailure
          ? 'OpenRouter rejected the configured OPENROUTER_API_KEY (HTTP 401/403). Save a valid OpenRouter API key in Settings → A. OpenRouter and retry.'
          : 'Neither OpenRouter nor OpenCode is currently available to generate project files. Configure OPENROUTER_API_KEY in Settings → A. OpenRouter and check Settings → B. Internal Runtime.'
      );
    } else if (finalFailures.length > 0 || !securityAudit.passed) {
      buildStatus = 'build_failed';
      for (const f of finalFailures) {
        unresolvedIssues.push(`Command failed: ${f.command} (exit ${f.exitCode})`);
      }
    } else if (verifiedOnDisk && ranAnyReal && lastRoundCommands.some((c) => c.status === 'passed')) {
      buildStatus = 'verified_passing';
    } else if (finalArtifacts.length > 0) {
      buildStatus = 'files_generated_untested';
      unresolvedIssues.push('Project files were generated, but no runnable build/test command succeeded to verify them.');
    } else {
      buildStatus = 'blocked';
      unresolvedIssues.push('No project files were produced during the build run.');
    }

    setSpecialist('verification_analyst', {
      status: buildStatus === 'verified_passing' ? 'completed' : 'failed',
      artifacts: workspaceFileList,
      outputSummary:
        buildStatus === 'verified_passing'
          ? `Independently verified ${workspaceFileList.length} disk artifact(s), passing workspace checks, and clean security audit.`
          : unresolvedIssues[0] ?? 'Independent verification did not pass.',
      ...(buildStatus !== 'verified_passing'
        ? { error: unresolvedIssues[0] ?? `Status: ${buildStatus}` }
        : {}),
    });

    if (!projectSummary) {
      projectSummary =
        buildStatus === 'verified_passing'
          ? `Built and verified ${finalArtifacts.length} project file(s) in an isolated workspace.`
          : buildStatus === 'build_failed'
            ? `Generated ${finalArtifacts.length} project file(s), but verification reported failures requiring review.`
            : buildStatus === 'files_generated_untested'
              ? `Generated ${finalArtifacts.length} project file(s), but automated verification did not complete.`
              : isOpenRouterAuthFailure
                ? 'Build failed because OpenRouter rejected OPENROUTER_API_KEY (HTTP 401/403). Update your key in Settings and retry.'
                : 'Build could not execute because no AI provider or internal OpenCode runtime was available.';
    }

    return {
      buildResult: {
        projectSummary,
        techStack,
        workspaceId: workspace.id,
        buildStatus,
        testsRun,
        testsPassed,
        buildRun,
        buildPassed,
        artifacts: finalArtifacts,
        commandsExecuted,
        collaborationRounds,
        openRouterUsed,
        openRouterStatusReason,
        openCodeUsed,
        openCodeStatusReason,
        openRouterNotes,
        openCodeNotes,
        unresolvedIssues,
        modelsUsed: Array.from(modelsUsed),
        totalModelCalls,
        actualTotalTokens,
        providerReportedCostUsd,
        estimatedCostUsd,
        freeOnlyMode: !budget.allowPaidTiers || budget.maxBudgetUsd <= 0,
        usdCeiling: budget.maxBudgetUsd,
      },
      specialists: roster,
      openCodeHealth,
      ...(openCodeSessionId ? { openCodeSessionId } : {}),
      openCodeProposedFilesCount,
      openCodeAppliedFilesCount,
      ...(openRouterError ? { openRouterError } : {}),
      ...(openCodeError ? { openCodeError } : {}),
      warnings: Array.from(new Set(warnings)),
      executionErrors: Array.from(new Set(executionErrors)),
      maxCallsBudget: budget.maxModelCalls,
    };
  }
}
