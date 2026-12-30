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
  ImplementationPlan,
  OpenCodeHandoffRecord,
  OpenCodeHealthStatus,
  OrchestratorLogicalRoleId,
  OrchestratorSpecialistTelemetry,
  PlanValidationResult,
} from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import type { TerminalAuthContext } from '../security/terminalAccessControl.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { IntelligentModelRouter, RoutingError } from './IntelligentModelRouter.js';
import { calculateUsageCosts, type ModelUsageLedger } from './ModelUsageLedger.js';
import {
  formatCorrectionMessage,
  OpenCodeExecutionService,
} from './OpenCodeExecutionService.js';
import type { OpenCodeService } from './OpenCodeService.js';
import {
  OpenRouterPlanningService,
  type PlanningRunResult,
} from './OpenRouterPlanningService.js';
import type { BuilderWorkspaceManager } from './BuilderWorkspaceManager.js';
import {
  applyAnalystDecisionToRoster,
  auditWorkspaceSecurityAndCode,
  createQueuedSpecialistRoster,
  updateSpecialistInRoster,
} from './orchestratorRoster.js';
import { getTaskCategoryLabel } from './specialists/GeneralSpecialists.js';

const MAX_BUILD_ROUNDS = 3;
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
  implementationPlan?: ImplementationPlan;
  planValidation?: PlanValidationResult;
  openCodeHandoff?: OpenCodeHandoffRecord;
  planningRun?: PlanningRunResult;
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
  planningService?: OpenRouterPlanningService;
  executionService?: OpenCodeExecutionService;
  terminalService?: SandboxTerminalService;
  usageLedger?: ModelUsageLedger;
  builderManager?: BuilderWorkspaceManager;
}

export class BuildAgentService {
  private readonly store: ChallengeStore;
  private readonly stage5Store: Stage5WorkspaceStore;
  private readonly registry: ProviderRegistry;
  private readonly planningService: OpenRouterPlanningService;
  private readonly executionService?: OpenCodeExecutionService;
  private readonly terminalService?: SandboxTerminalService;
  private readonly usageLedger?: ModelUsageLedger;
  private readonly builderManager?: BuilderWorkspaceManager;

  constructor(deps: BuildAgentServiceDeps) {
    this.store = deps.store;
    this.stage5Store = deps.stage5Store;
    this.registry = deps.registry;
    this.terminalService = deps.terminalService;
    this.usageLedger = deps.usageLedger;
    this.builderManager = deps.builderManager;
    this.planningService =
      deps.planningService ??
      new OpenRouterPlanningService({
        registry: deps.registry,
        usageLedger: deps.usageLedger,
      });
    this.executionService =
      deps.executionService ??
      (deps.openCodeService
        ? new OpenCodeExecutionService({ openCodeService: deps.openCodeService })
        : undefined);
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
    const techStack = decision.suggestedStack?.length ? [...decision.suggestedStack] : ['Node.js', 'JavaScript (ESM)'];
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

    const executableProviders = this.registry
      .listProviderSummaries()
      .filter((p) => p.id !== 'gemini-api' && Boolean(this.registry.getProvider(p.id)));
    const hasConfiguredProvider = executableProviders.some((p) => p.configured);
    if (!hasConfiguredProvider) {
      openRouterStatusReason =
        'OpenRouter API key is missing. Add OPENROUTER_API_KEY in Settings → A. OpenRouter (or backend environment) to enable AI planning and review.';
    }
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
        openRouterStatusReason =
          'OpenRouter API key is missing. Add OPENROUTER_API_KEY in Settings → A. OpenRouter (or backend environment) to enable AI planning and review.';
        warnings.push(`OpenRouter ${roleLabel} step skipped: ${openRouterStatusReason}`);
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

    // ===== COLLABORATION ROUND 1: OpenRouter Intelligence Team Plans -> Validated Plan -> OpenCode CLI Initial Message =====
    const taskCategoryLabel = getTaskCategoryLabel(decision.taskCategory);
    const isExplainOnly = decision.taskCategory === 'EXPLAIN_CODE' && !params.isIteration;
    const workspacePathLabel = isBuilderWorkspace
      ? `workspaces/projects/${workspace.id}`
      : `workspaces/challenges/${workspace.id}`;
    const workspaceSnapshot =
      existingWorkspaceFiles.length > 0
        ? await this.readWorkspaceSnapshot(workspaceDir, existingWorkspaceFiles)
        : '';

    const selectedEngineeringRoles = (decision.generalSpecialists ?? []).filter(
      (role): role is 'frontend_developer' | 'backend_developer' | 'database_engineer' | 'ui_ux_specialist' | 'documentation_specialist' =>
        role === 'frontend_developer' ||
        role === 'backend_developer' ||
        role === 'database_engineer' ||
        role === 'ui_ux_specialist' ||
        role === 'documentation_specialist'
    );

    callbacks?.onStage?.(
      'agents_working',
      isExplainOnly ? 'Understanding your request.' : 'Planning the implementation.'
    );
    collaborationRounds = 1;

    let planningRun: PlanningRunResult | undefined;
    let implementationPlan: ImplementationPlan | undefined;
    let planValidation: PlanValidationResult | undefined;
    let openCodeHandoff: OpenCodeHandoffRecord | undefined;
    let lastRoundCommands: BuildCommandRecord[] = [];

    if (isExplainOnly) {
      setSpecialist('software_architect', {
        status: 'running',
        outputSummary: 'Analyzing workspace files to explain the codebase.',
      });
      const explainJson = await callOpenRouterJson(
        'explain',
        [
          'You are B345T 44 — Code Explanation & Review Analyst.',
          'Read the user request and workspace files, then return ONLY a valid JSON object:',
          '{ "projectSummary": "clear, structured explanation referencing actual files", "techStack": ["detected stack"] }',
        ].join('\n'),
        [
          `User Request:\n${requestText.slice(0, 4000)}`,
          existingWorkspaceFiles.length > 0
            ? `Existing Workspace Files:\n${existingWorkspaceFiles.join(', ')}\n\n${workspaceSnapshot}`
            : 'Existing Workspace Files: none.',
        ].join('\n\n'),
        2200
      );
      if (explainJson && typeof explainJson.projectSummary === 'string' && explainJson.projectSummary.trim()) {
        projectSummary = explainJson.projectSummary.trim().slice(0, 600);
        setSpecialist('software_architect', {
          status: 'completed',
          modelUsed: Array.from(modelsUsed)[0],
          outputSummary: 'Completed code explanation from workspace files.',
        });
      } else {
        setSpecialist('software_architect', {
          status: 'skipped',
          outputSummary: openRouterStatusReason,
        });
      }
      setSpecialist('opencode_executor', {
        status: 'skipped',
        outputSummary: 'Read-only code explanation request.',
      });
      setSpecialist('testing_qa', {
        status: 'skipped',
        outputSummary: 'Read-only code explanation request.',
      });
    } else {
      // Step 1: OpenRouter Intelligence Team produces a strictly validated ImplementationPlan (never writes files!)
      setSpecialist('software_architect', {
        status: 'running',
        outputSummary: 'OpenRouter planning specialists are designing a validated implementation plan.',
      });
      for (const engRole of selectedEngineeringRoles) {
        setSpecialist(engRole, {
          status: 'running',
          outputSummary: 'Contributing domain specifications to implementation plan.',
        });
      }

      planningRun = await this.planningService.createValidatedPlan({
        taskId: params.taskId,
        workspace,
        workspaceType: 'builder',
        workspacePathLabel,
        requestText,
        instructions,
        decision,
        existingFiles: existingWorkspaceFiles,
        workspaceSnapshot,
        conversationHistory: params.conversationHistory,
        modelChoice: params.modelChoice,
        ownerId: auth.ownerId,
      });

      implementationPlan = planningRun.plan;
      planValidation = planningRun.validation;
      totalModelCalls += planningRun.totalModelCalls;
      actualTotalTokens += planningRun.actualTotalTokens;
      planningRun.modelsUsed.forEach((m) => modelsUsed.add(m));
      if (planningRun.providerReportedCostUsd !== null) {
        providerReportedCostUsd = (providerReportedCostUsd ?? 0) + planningRun.providerReportedCostUsd;
      }
      if (planningRun.estimatedCostUsd !== null) {
        estimatedCostUsd = (estimatedCostUsd ?? 0) + planningRun.estimatedCostUsd;
      }
      warnings.push(...planningRun.warnings);

      if (planningRun.source === 'openrouter_ai') {
        openRouterUsed = true;
        const planModel = planningRun.modelsUsed[0];
        openRouterStatusReason = `Planned via ${planModel ?? 'OpenRouter'} (${planningRun.specialistsConsulted.length} specialists).`;
        openRouterNotes.push(
          `Round 1 validated plan (${planningRun.validation.planHash}): ${planningRun.plan.implementationPlan.length} step(s), ${planningRun.plan.acceptanceCriteria.length} acceptance criteria.`
        );
        emitExchange({
          round: 1,
          actor: 'openrouter',
          phase: 'plan',
          summary: `OpenRouter planning team (${planningRun.specialistsConsulted.join(', ')}) produced a validated ${planningRun.plan.implementationPlan.length}-step plan (hash ${planningRun.validation.planHash}).`,
          artifactsReferenced: [],
          errorsDetected: [],
        });
        setSpecialist('software_architect', {
          status: 'completed',
          ...(planModel ? { modelUsed: planModel } : {}),
          outputSummary: `Validated ${planningRun.plan.implementationPlan.length}-step plan (${planningRun.validation.planHash}).`,
        });
        for (const engRole of selectedEngineeringRoles) {
          setSpecialist(engRole, {
            status: 'completed',
            ...(planModel ? { modelUsed: planModel } : {}),
            outputSummary: 'Contributed to validated implementation plan.',
          });
        }
      } else {
        openRouterError = planningRun.error;
        openRouterStatusReason = planningRun.error ?? openRouterStatusReason;
        if (planningRun.error) {
          executionErrors.push(`OpenRouter (plan): ${planningRun.error}`);
        }
        emitExchange({
          round: 1,
          actor: 'openrouter',
          phase: 'plan',
          summary: `OpenRouter planning skipped (${planningRun.status}); prepared validated baseline plan (${planningRun.validation.planHash}) for OpenCode.`,
          artifactsReferenced: [],
          errorsDetected: planningRun.error ? [planningRun.error] : [],
        });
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

      // Step 2: Transmit the COMPLETE validated plan as OpenCode CLI's initial message
      callbacks?.onStage?.('agents_working', 'Starting development.');
      setSpecialist('opencode_executor', {
        status: 'running',
        outputSummary: 'Delivering validated implementation plan as initial message to OpenCode CLI.',
      });

      const codingModelId = this.planningService.selectEligibleModelId({
        workspace,
        prompt: `${requestText}\n${decision.objective}`,
        preferredModel: params.modelChoice,
      });

      if (this.executionService) {
        const execResult = await this.executionService.handoffValidatedPlan({
          plan: planningRun.plan,
          validation: planningRun.validation,
          auth,
          title: `Build · ${workspace.title.slice(0, 48)}`,
          codingModelId,
          autoApplySafeFiles: true,
          sanitizeFilePath: sanitizeBuildRelativePath,
        });

        openCodeHealth = execResult.health;
        openCodeSessionId = execResult.sessionId;
        openCodeHandoff = execResult.handoff;
        openCodeProposedFilesCount += execResult.proposedFilesCount;
        openCodeAppliedFilesCount += execResult.appliedFiles.length;
        warnings.push(...execResult.warnings);

        if (execResult.used) {
          openCodeUsed = true;
          openCodeStatusReason =
            execResult.health?.reason ??
            `Delivered validated plan to OpenCode session ${execResult.sessionId ?? ''}.`;
          if (execResult.responseText) {
            openCodeNotes.push(`Round 1: ${execResult.responseText.slice(0, 320)}`);
          }
          for (const rel of execResult.appliedFiles) {
            const full = path.resolve(workspaceDir, rel);
            const stat = await fs.stat(full).catch(() => null);
            artifactMap.set(rel, {
              path: rel,
              sizeBytes: stat?.size ?? 0,
              action: 'modified',
              appliedBy: 'opencode',
            });
          }
          if (execResult.appliedFiles.length > 0) {
            callbacks?.onStage?.('agents_working', 'Updating project files.');
          }
          emitExchange({
            round: 1,
            actor: 'opencode',
            phase: 'execute',
            summary: execResult.handoff.duplicatePrevented
              ? 'Initial plan already delivered to this OpenCode session (duplicate prevented).'
              : `OpenCode received initial plan and applied ${execResult.appliedFiles.length} workspace file(s).`,
            artifactsReferenced: execResult.appliedFiles,
            errorsDetected: [],
          });
        } else {
          openCodeError = execResult.error;
          openCodeStatusReason = execResult.error ?? openCodeHealth?.reason ?? openCodeStatusReason;
          if (execResult.error) {
            executionErrors.push(`OpenCode: ${execResult.error}`);
          }
        }
      } else {
        openCodeStatusReason = 'OpenCode execution service is not attached.';
      }

      setSpecialist('opencode_executor', {
        status: openCodeUsed ? 'completed' : openCodeError ? 'failed' : 'skipped',
        artifacts: Array.from(artifactMap.keys()),
        ...(openCodeError ? { error: openCodeError } : {}),
        outputSummary: openCodeUsed
          ? `Executed initial plan and applied ${openCodeAppliedFilesCount} file update(s) via OpenCode.`
          : openCodeStatusReason,
      });

      if (callbacks?.isCancelled?.()) {
        throw new Error('Build task cancelled.');
      }

      // Step 3: Run real verification commands inside the isolated workspace
      callbacks?.onStage?.('testing_verification', 'Running tests.');
      setSpecialist('testing_qa', {
        status: 'running',
        outputSummary: 'Executing workspace syntax, build, and automated test commands.',
      });
      const allCurrentFiles = await this.listWorkspaceFiles(workspaceDir);
      latestCommands = inferDefaultCommands(allCurrentFiles);
      if (planningRun.plan.testingPlan.length > 0 && latestCommands.length === 0) {
        latestCommands = parseProposedCommands(
          planningRun.plan.testingPlan.map((cmd) => ({ command: cmd, purpose: 'Planned test check' }))
        );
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
    }

    // ===== COLLABORATION ROUNDS 2..3: OpenRouter Independent Review -> OpenCode Applies Corrections -> Re-Verify =====
    let debugInvoked = false;
    for (let round = 2; round <= MAX_BUILD_ROUNDS; round += 1) {
      if (callbacks?.isCancelled?.()) break;
      if (isExplainOnly) break;
      const failedCmds = lastRoundCommands.filter((c) => c.status === 'failed');
      const noCommandsYet = lastRoundCommands.length === 0 && artifactMap.size > 0;
      const shouldImprove = failedCmds.length > 0 || noCommandsYet;
      if (!shouldImprove) break;
      if (!openCodeSessionId || !this.executionService) break;

      debugInvoked = true;
      collaborationRounds = round;
      setSpecialist('debugging_specialist', {
        status: 'running',
        outputSummary: `Round ${round}: Reviewing ${failedCmds.length || 'untested'} issue(s) and sending corrections to OpenCode.`,
      });
      callbacks?.onStage?.('agents_working', 'Reviewing the changes.');

      const currentFiles = await this.listWorkspaceFiles(workspaceDir);
      const snapshot = await this.readWorkspaceSnapshot(workspaceDir, currentFiles);
      const errorDigest =
        failedCmds.length > 0
          ? failedCmds
              .map((c) => `Command: ${c.command}\nExit: ${c.exitCode}\nOutput:\n${c.outputPreview}`)
              .join('\n\n')
          : 'No verification commands executed yet. Add runnable tests (node --test or python3 -m unittest).';

      // OpenRouter Reviewer NEVER writes files directly — returns findings for OpenCode!
      const reviewJson = await callOpenRouterJson(
        `review_r${round}`,
        [
          'You are the OpenRouter Independent Reviewer inside B345T 44.',
          'Review real workspace files and test output. NEVER rewrite or apply files directly.',
          'Return ONLY a valid JSON object containing findings and correction instructions for OpenCode CLI:',
          '{',
          '  "diagnosis": "root cause summary",',
          '  "findings": ["specific defect to fix"],',
          '  "verificationCommands": [{ "command": "node --test ...", "purpose": "Verify fix" }],',
          '  "openCodeInstructions": "targeted fix instructions for OpenCode"',
          '}',
        ].join('\n'),
        [
          `Original Request: ${requestText.slice(0, 1500)}`,
          `Task Category: ${taskCategoryLabel}`,
          `Round ${round - 1} Test/Build Results:\n${errorDigest}`,
          `Current Workspace Files:\n${snapshot}`,
        ].join('\n\n'),
        2200
      );

      const diagnosis =
        reviewJson && typeof reviewJson.diagnosis === 'string' && reviewJson.diagnosis.trim()
          ? reviewJson.diagnosis.trim().slice(0, 600)
          : failedCmds.length > 0
            ? `Verification failed on: ${failedCmds.map((f) => `${f.command} (exit ${f.exitCode})`).join(', ')}.`
            : 'Workspace files exist without passing automated verification commands.';
      const findings =
        reviewJson && Array.isArray(reviewJson.findings)
          ? reviewJson.findings
              .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
              .map((f) => f.trim().slice(0, 300))
              .slice(0, 8)
          : [];
      const correctionInstructions =
        reviewJson && typeof reviewJson.openCodeInstructions === 'string' && reviewJson.openCodeInstructions.trim()
          ? reviewJson.openCodeInstructions.trim()
          : 'Inspect the failing output and apply minimal fixes preserving existing working features.';

      if (reviewJson) {
        openRouterNotes.push(`Round ${round} review: ${diagnosis}`);
        const nextCmds = parseProposedCommands(
          reviewJson.verificationCommands ?? reviewJson.commands
        );
        if (nextCmds.length > 0) latestCommands = nextCmds;
        emitExchange({
          round,
          actor: 'openrouter',
          phase: 'review',
          summary: `OpenRouter reviewer sent ${findings.length || 1} finding(s) to OpenCode for correction (${diagnosis.slice(0, 120)}).`,
          artifactsReferenced: currentFiles.slice(0, 8),
          errorsDetected: failedCmds.map((f) => `${f.command} (exit ${f.exitCode})`),
        });
      }

      callbacks?.onStage?.('agents_working', 'Applying corrections.');
      const correctionPrompt = formatCorrectionMessage({
        round,
        planHash: planValidation?.planHash ?? 'baseline',
        diagnosis,
        findings,
        commandFailures: failedCmds.map((f) => `${f.command} (exit ${f.exitCode})`),
        instructions: correctionInstructions,
        workspaceFiles: currentFiles,
      });

      const corrResult = await this.executionService.sendCorrectionMessage({
        workspaceId: workspace.id,
        sessionId: openCodeSessionId,
        auth,
        prompt: correctionPrompt,
        autoApplySafeFiles: true,
        sanitizeFilePath: sanitizeBuildRelativePath,
      });
      openCodeProposedFilesCount += corrResult.proposedFilesCount;
      openCodeAppliedFilesCount += corrResult.appliedFiles.length;
      warnings.push(...corrResult.warnings);
      for (const rel of corrResult.appliedFiles) {
        const full = path.resolve(workspaceDir, rel);
        const stat = await fs.stat(full).catch(() => null);
        artifactMap.set(rel, {
          path: rel,
          sizeBytes: stat?.size ?? 0,
          action: 'modified',
          appliedBy: 'opencode',
        });
      }
      if (corrResult.error) {
        openCodeError = corrResult.error;
        executionErrors.push(`OpenCode (round ${round}): ${corrResult.error}`);
      } else {
        openCodeUsed = true;
        emitExchange({
          round,
          actor: 'opencode',
          phase: 'improve',
          summary: `OpenCode applied ${corrResult.appliedFiles.length} correction file(s) in Round ${round}.`,
          artifactsReferenced: corrResult.appliedFiles,
          errorsDetected: [],
        });
      }

      callbacks?.onStage?.('testing_verification', 'Running tests.');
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

    callbacks?.onStage?.('testing_verification', 'Completing final checks.');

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

    const isOpenRouterAuthFailure = Boolean(
      openRouterError && /\b(401|403|user not found|unauthorized|invalid.*key)\b/i.test(openRouterError)
    );
    const isNoFreeModel = Boolean(
      hasConfiguredProvider &&
        openRouterError &&
        /no configured free model|no eligible.*model|spending ceiling/i.test(openRouterError)
    );
    const openRouterDiagnosis = !hasConfiguredProvider
      ? 'OpenRouter API key is missing (set OPENROUTER_API_KEY in Settings → A. OpenRouter).'
      : isOpenRouterAuthFailure
        ? 'OpenRouter authentication failed (HTTP 401/403). Update OPENROUTER_API_KEY in Settings → A. OpenRouter.'
        : isNoFreeModel
          ? 'No eligible free OpenRouter model is currently available under the free-only policy.'
          : openRouterError
            ? `OpenRouter failed: ${openRouterError}`
            : openRouterStatusReason;
    const ocHealth = openCodeHealth as OpenCodeHealthStatus | null;
    const openCodeDiagnosis = openCodeError
      ? `OpenCode failed: ${openCodeError}`
      : ocHealth && !ocHealth.enabled
        ? 'OpenCode is disabled in runtime configuration.'
        : ocHealth && !ocHealth.available
          ? ocHealth.reason
          : openCodeStatusReason;

    let buildStatus: BuildVerificationStatus;
    if (isExplainOnly && openRouterUsed) {
      buildStatus = 'verified_passing';
    } else if (finalArtifacts.length === 0 && !openRouterUsed && !openCodeUsed) {
      buildStatus = 'blocked';
      unresolvedIssues.push(
        `OpenRouter: ${openRouterDiagnosis}`,
        `OpenCode: ${openCodeDiagnosis}`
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
          ? openRouterUsed
            ? `Built and verified ${finalArtifacts.length} project file(s) in an isolated workspace.`
            : `Built and verified ${finalArtifacts.length} project file(s) using the internal OpenCode runtime (OpenRouter skipped: ${openRouterDiagnosis}).`
          : buildStatus === 'build_failed'
            ? `Generated ${finalArtifacts.length} project file(s), but verification reported failures requiring review.`
            : buildStatus === 'files_generated_untested'
              ? `Generated ${finalArtifacts.length} project file(s), but automated verification did not complete.`
              : `Build blocked — ${openRouterDiagnosis} ${openCodeDiagnosis}`;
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
      ...(implementationPlan ? { implementationPlan } : {}),
      ...(planValidation ? { planValidation } : {}),
      ...(openCodeHandoff ? { openCodeHandoff } : {}),
      ...(planningRun ? { planningRun } : {}),
      ...(openRouterError ? { openRouterError } : {}),
      ...(openCodeError ? { openCodeError } : {}),
      warnings: Array.from(new Set(warnings)),
      executionErrors: Array.from(new Set(executionErrors)),
      maxCallsBudget: budget.maxModelCalls,
    };
  }
}
