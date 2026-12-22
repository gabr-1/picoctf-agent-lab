import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type {
  AgentCommandRecommendation,
  AnalyzedChallengeFileSummary,
  Challenge,
  ConsolidatedInvestigationReport,
  InvestigationEvent,
  ModelCapability,
  PublicAgentRun,
  SpecialistRoleId,
} from '../../shared/types.js';
import type { ModelCompletionMessage } from '../interfaces/models.js';
import type {
  AgentRun,
  AgentTask,
  SpecialistExecutionContext,
  SpecialistModelExecutionResult,
  WorkspaceEvidencePacket,
} from '../interfaces/orchestration.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import {
  MAX_COMPLETION_INPUT_CHARS,
  ProviderExecutionError,
  redactProviderSecrets,
} from '../providers/OpenRouterProvider.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import {
  canAccessChallenge,
  type TerminalAuthContext,
} from '../security/terminalAccessControl.js';
import { SharedEvidenceStore } from '../storage/SharedEvidenceStore.js';
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import {
  escapeUntrustedTag,
  formatBinaryHeaderPreview,
  isLikelyTextBuffer,
} from './AgentAnalysisService.js';
import {
  AgentRunManager,
  isTerminalRunStatus,
  toPublicAgentRun,
} from './AgentRunManager.js';
import {
  IntelligentModelRouter,
  RoutingError,
  classifyCtfTaskCategory,
  estimateContextRequirement,
  type IntelligentRouterOptions,
} from './IntelligentModelRouter.js';
import {
  ModelUsageLedger,
  calculateUsageCosts,
} from './ModelUsageLedger.js';
import { SpecialistParseError } from './specialists/BaseSpecialistAgent.js';
import {
  SPECIALIST_REGISTRY,
  getSpecialistAgent,
  selectRelevantSpecialists,
} from './specialists/SpecialistAgents.js';

const MAX_ANALYZED_FILES = 5;
const MAX_FILE_READ_BYTES = 64 * 1024;
const MAX_FILE_TEXT_CHARS = 8_000;
const MAX_TOTAL_EVIDENCE_CHARS = 24_000;

export class AgentOrchestrationError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'AgentOrchestrationError';
    this.statusCode = statusCode;
  }
}

export interface StartRunInput {
  challengeId: string;
  auth: TerminalAuthContext;
  modelChoice?: string;
  userPrompt?: string;
  includeFiles?: boolean;
  maxOutputTokens?: number;
  allowDuplicate?: boolean;
  allowPaidTiers?: boolean;
  maxModelCallsPerRun?: number;
  maxConcurrentModelCallsPerRun?: number;
  maxUsdBudgetPerRun?: number | null;
  maxSpecialistDurationMs?: number;
  maxRunDurationMs?: number;
}

export interface AgentOrchestratorOptions {
  routerOptions?: IntelligentRouterOptions;
  allowPaidTiers?: boolean;
}

function makeEvent(
  phase: string,
  type: InvestigationEvent['type'],
  message: string,
  specialistRole?: SpecialistRoleId
): InvestigationEvent {
  return {
    id: `evt_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
    timestamp: new Date().toISOString(),
    phase,
    type,
    ...(specialistRole ? { specialistRole } : {}),
    message: redactProviderSecrets(message),
  };
}

export class AgentOrchestratorService {
  private readonly store: ChallengeStore;
  private readonly registry: ProviderRegistry;
  private readonly router: IntelligentModelRouter;
  private readonly runManager: AgentRunManager;
  private readonly usageLedger: ModelUsageLedger;
  private readonly terminalService: SandboxTerminalService;
  private readonly defaultAllowPaidTiers: boolean;
  private readonly activeRunPromises = new Map<string, Promise<void>>();

  constructor(params: {
    store: ChallengeStore;
    registry: ProviderRegistry;
    runManager: AgentRunManager;
    usageLedger: ModelUsageLedger;
    terminalService: SandboxTerminalService;
    options?: AgentOrchestratorOptions;
  }) {
    this.store = params.store;
    this.registry = params.registry;
    this.runManager = params.runManager;
    this.usageLedger = params.usageLedger;
    this.terminalService = params.terminalService;
    this.defaultAllowPaidTiers = params.options?.allowPaidTiers === true;
    this.router = new IntelligentModelRouter(this.registry, params.options?.routerOptions);
  }

  public async waitForRun(runId: string): Promise<PublicAgentRun | null> {
    const active = this.activeRunPromises.get(runId);
    if (active) {
      await active.catch(() => {});
    }
    const latest = await this.runManager.getRun(runId);
    return latest ? toPublicAgentRun(latest) : null;
  }

  public async listRuns(params: {
    ownerId: string;
    challengeId?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ runs: PublicAgentRun[]; totalCount: number; filteredCount: number; limit: number; offset: number }> {
    const limit = Math.max(1, Math.min(100, params.limit ?? 20));
    const offset = Math.max(0, params.offset ?? 0);
    const result = await this.runManager.listRuns({
      ownerId: params.ownerId,
      challengeId: params.challengeId,
      limit,
      offset,
    });
    return {
      runs: result.runs.map(toPublicAgentRun),
      totalCount: result.totalCount,
      filteredCount: result.filteredCount,
      limit,
      offset,
    };
  }

  public async getRunForOwner(runId: string, ownerId: string): Promise<PublicAgentRun> {
    const run = await this.runManager.getRun(runId);
    if (!run) {
      throw new AgentOrchestrationError('Agent run not found.', 404);
    }
    if (run.ownerId !== ownerId) {
      throw new AgentOrchestrationError('Cross-user agent run access denied.', 403);
    }
    return toPublicAgentRun(run);
  }

  public async cancelRunForOwner(runId: string, ownerId: string): Promise<PublicAgentRun> {
    const result = await this.runManager.cancelRun(runId, ownerId);
    if (!result.ok) {
      throw new AgentOrchestrationError(result.error, result.statusCode);
    }
    return toPublicAgentRun(result.run);
  }

  public async startInvestigationRun(input: StartRunInput): Promise<PublicAgentRun> {
    let challenge = await this.store.getById(input.challengeId);
    if (!challenge) {
      throw new AgentOrchestrationError('Challenge not found.', 404);
    }
    if (!canAccessChallenge(challenge, input.auth)) {
      throw new AgentOrchestrationError('Cross-user challenge access denied.', 403);
    }

    if (
      !challenge.ownerId &&
      (input.auth.via === 'local-dev' || input.auth.via === 'bearer-token') &&
      this.store.adoptLegacyChallenge
    ) {
      const adopted = await this.store.adoptLegacyChallenge(challenge.id, input.auth.ownerId);
      if (adopted) {
        challenge = adopted;
      }
    }

    const includeFiles = input.includeFiles !== false;
    const warnings: string[] = [];
    const evidencePacket = await this.buildWorkspaceEvidencePacket(
      challenge,
      input.auth.ownerId,
      includeFiles,
      warnings
    );

    const terminalStatus = this.terminalService.getStatus();
    if (terminalStatus.aiCommandExecutionEnabled) {
      throw new AgentOrchestrationError(
        'Security policy violation: autonomous AI terminal command execution must remain disabled.',
        500
      );
    }

    const requestedModel = input.modelChoice?.trim() || 'auto';
    const maxOutputTokens = input.maxOutputTokens ?? 1_000;
    const taskCategory = classifyCtfTaskCategory(challenge, input.userPrompt);
    const selection = selectRelevantSpecialists(challenge, taskCategory, input.userPrompt);

    const allowPaidTiers =
      input.allowPaidTiers !== undefined
        ? this.registry.isPaidExecutionAllowed(input.allowPaidTiers)
        : this.registry.isPaidExecutionAllowed(this.defaultAllowPaidTiers ? true : undefined);

    const limits = this.runManager.getDefaultRunLimits({
      allowPaidTiers,
      ...(input.maxModelCallsPerRun !== undefined
        ? { maxModelCallsPerRun: input.maxModelCallsPerRun }
        : {}),
      ...(input.maxConcurrentModelCallsPerRun !== undefined
        ? { maxConcurrentModelCallsPerRun: input.maxConcurrentModelCallsPerRun }
        : {}),
      ...(input.maxUsdBudgetPerRun !== undefined
        ? { maxUsdBudgetPerRun: input.maxUsdBudgetPerRun }
        : {}),
      ...(input.maxSpecialistDurationMs !== undefined
        ? { maxSpecialistDurationMs: input.maxSpecialistDurationMs }
        : {}),
      ...(input.maxRunDurationMs !== undefined
        ? { maxRunDurationMs: input.maxRunDurationMs }
        : {}),
    });

    const runId = `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const now = new Date().toISOString();

    const tasks: AgentTask[] = selection.selected.map((entry) => {
      const agent = getSpecialistAgent(entry.role);
      return {
        taskId: `task_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
        runId,
        ownerId: input.auth.ownerId,
        role: entry.role,
        displayName: agent.displayName,
        status: 'queued',
        selectionReason: entry.reason,
        requestedModel,
        fallbackUsed: false,
        attempts: [],
        findingsCount: 0,
      };
    });

    const initialEvents: InvestigationEvent[] = [
      makeEvent(
        'queued',
        'run_queued',
        `Queued multi-agent investigation (${tasks.length} specialists selected for "${taskCategory}").`
      ),
      ...selection.skipped.map((sk) =>
        makeEvent('planning', 'specialist_skipped', sk.reason, sk.role)
      ),
    ];

    const run: AgentRun = {
      runId,
      ownerId: input.auth.ownerId,
      challengeId: challenge.id,
      challengeTitle: challenge.title,
      taskCategory,
      status: 'queued',
      phase: 'queued',
      requestedModel,
      ...(input.userPrompt?.trim() ? { userPrompt: input.userPrompt.trim() } : {}),
      includeFiles,
      maxOutputTokens,
      selectedSpecialists: selection.selected.map((s) => s.role),
      skippedSpecialists: selection.skipped,
      tasks,
      evidence: [],
      contradictions: [],
      events: initialEvents,
      limits,
      usageSummary: {
        runId,
        totalCalls: 0,
        maxCallsBudget: limits.maxModelCallsPerRun,
        actualPromptTokens: 0,
        actualCompletionTokens: 0,
        actualTotalTokens: 0,
        estimatedPromptTokensTotal: 0,
        hasProviderReportedCost: false,
        providerReportedCostUsd: null,
        estimatedCostUsd: null,
        undocumentedPricingCalls: 0,
        usdCeiling: limits.maxUsdBudgetPerRun,
        freeOnlyDefault: !limits.allowPaidTiers,
        modelsUsed: [],
      },
      sandboxInventory: {
        activeDriver: terminalStatus.activeDriver,
        networkMode: terminalStatus.networkMode,
        aiCommandExecutionEnabled: false,
        workspaceFileCount: challenge.files.length,
        analyzedFiles: evidencePacket.summaries,
        terminalHistoryCount: evidencePacket.terminalHistory.length,
      },
      report: null,
      warnings,
      createdAt: now,
      updatedAt: now,
    };

    const reserved = await this.runManager.reserveRun({
      run,
      allowDuplicate: input.allowDuplicate,
    });
    if (!reserved.ok) {
      throw new AgentOrchestrationError(reserved.error, reserved.statusCode);
    }

    const controller = new AbortController();
    this.runManager.registerAbortController(runId, controller);

    const execPromise = this.executeRunAsync(run, challenge, evidencePacket, controller)
      .catch(() => {})
      .finally(() => {
        this.runManager.unregisterAbortController(runId);
        this.activeRunPromises.delete(runId);
      });
    this.activeRunPromises.set(runId, execPromise);

    return toPublicAgentRun(reserved.run);
  }

  private async executeRunAsync(
    initialRun: AgentRun,
    challenge: Challenge,
    evidencePacket: WorkspaceEvidencePacket,
    runController: AbortController
  ): Promise<void> {
    const runId = initialRun.runId;
    const runTimer = setTimeout(() => {
      runController.abort(new Error(`Run exceeded ${initialRun.limits.maxRunDurationMs} ms timeout.`));
    }, initialRun.limits.maxRunDurationMs);
    runTimer.unref();

    const evidenceStore = new SharedEvidenceStore(runId, challenge, evidencePacket);
    const unresolvedQuestions = new Set<string>();
    const commandRecommendations: AgentCommandRecommendation[] = [];

    try {
      await this.registry.ensureCataloguePopulated();
      if (runController.signal.aborted) {
        return;
      }

      const startIso = new Date().toISOString();
      await this.runManager.updateRun(runId, (curr) => {
        if (isTerminalRunStatus(curr.status)) return curr;
        return {
          ...curr,
          status: 'running',
          phase: 'triage',
          startedAt: startIso,
          events: [
            ...curr.events,
            makeEvent(
              'triage',
              'run_started',
              `Coordinator initialized investigation with ${curr.selectedSpecialists.length} specialist(s) (max ${curr.limits.maxModelCallsPerRun} model calls, max ${curr.limits.maxConcurrentModelCallsPerRun} concurrent).`
            ),
          ],
        };
      });

      // Partition tasks into 3 controlled phases:
      // 1) challenge_analyst (triage)
      // 2) domain specialists (bounded concurrency <= maxConcurrentModelCallsPerRun)
      // 3) verification_analyst (audits collected evidence & contradictions)
      const triageTask = initialRun.tasks.find((t) => t.role === 'challenge_analyst');
      const domainTasks = initialRun.tasks.filter(
        (t) => t.role !== 'challenge_analyst' && t.role !== 'verification_analyst'
      );
      const verificationTask = initialRun.tasks.find((t) => t.role === 'verification_analyst');

      const executeSingleTask = async (task: AgentTask): Promise<boolean> => {
        if (runController.signal.aborted) {
          return false;
        }
        const currentRunState = await this.runManager.getRun(runId);
        if (!currentRunState || isTerminalRunStatus(currentRunState.status)) {
          return false;
        }

        const budgetCheck = await this.usageLedger.checkBudgetBeforeCall({
          runId,
          maxModelCallsPerRun: initialRun.limits.maxModelCallsPerRun,
          maxUsdBudgetPerRun: initialRun.limits.maxUsdBudgetPerRun,
          allowPaidTiers: initialRun.limits.allowPaidTiers,
        });
        if (!budgetCheck.ok) {
          const now = new Date().toISOString();
          await this.runManager.updateRun(runId, (curr) => {
            if (isTerminalRunStatus(curr.status)) return curr;
            return {
              ...curr,
              warnings: [...curr.warnings, budgetCheck.reason],
              tasks: curr.tasks.map((t) =>
                t.taskId === task.taskId
                  ? { ...t, status: 'failed', error: budgetCheck.reason, completedAt: now }
                  : t
              ),
              events: [
                ...curr.events,
                makeEvent(curr.phase, 'budget_warning', budgetCheck.reason, task.role),
              ],
            };
          });
          return false;
        }

        const specialist = SPECIALIST_REGISTRY[task.role];
        const taskStartMs = Date.now();
        const taskStartedAt = new Date().toISOString();

        await this.runManager.updateRun(runId, (curr) => {
          if (isTerminalRunStatus(curr.status)) return curr;
          return {
            ...curr,
            tasks: curr.tasks.map((t) =>
              t.taskId === task.taskId
                ? { ...t, status: 'running', startedAt: taskStartedAt }
                : t
            ),
            events: [
              ...curr.events,
              makeEvent(
                curr.phase,
                task.role === 'verification_analyst' ? 'verification_started' : 'specialist_started',
                `${specialist.displayName} started (${task.selectionReason}).`,
                task.role
              ),
            ],
          };
        });

        const specialistTimeoutCtrl = new AbortController();
        const onRunAbort = () => specialistTimeoutCtrl.abort();
        runController.signal.addEventListener('abort', onRunAbort, { once: true });
        let specialistTimedOut = false;
        const specialistTimer = setTimeout(() => {
          specialistTimedOut = true;
          specialistTimeoutCtrl.abort();
        }, initialRun.limits.maxSpecialistDurationMs);
        specialistTimer.unref();

        let lastModelResult: SpecialistModelExecutionResult | null = null;

        try {
          const ctx: SpecialistExecutionContext = {
            runId,
            taskId: task.taskId,
            ownerId: initialRun.ownerId,
            challenge,
            taskCategory: initialRun.taskCategory,
            userPrompt: initialRun.userPrompt,
            includeFiles: initialRun.includeFiles,
            maxOutputTokens: initialRun.maxOutputTokens,
            requestedModel: initialRun.requestedModel,
            allowPaidTiers: initialRun.limits.allowPaidTiers,
            evidencePacket,
            priorFindings: evidenceStore.getItems(),
            contradictions: evidenceStore.getContradictions(),
            signal: specialistTimeoutCtrl.signal,
          };

          const { modelResult, output } = await specialist.run(
            ctx,
            async ({ ctx: execCtx, messages, requiredCapabilities }) => {
              const plan = this.router.planRoute({
                challenge: execCtx.challenge,
                userPrompt: execCtx.userPrompt,
                includeFiles: execCtx.includeFiles,
                modelChoice: execCtx.requestedModel,
                messages,
                maxOutputTokens: execCtx.maxOutputTokens,
                requiredCapabilities,
                allowPaidTiers: execCtx.allowPaidTiers,
                requireVerifiedZeroPricing: initialRun.limits.maxUsdBudgetPerRun === 0,
              });

              const execution = await this.router.executeWithFallback(
                plan,
                () => ({
                  messages,
                  temperature: 0.2,
                  maxOutputTokens: execCtx.maxOutputTokens,
                }),
                execCtx.signal
              );

              const resultPayload: SpecialistModelExecutionResult = {
                text: execution.completion.text,
                selectedModel: execution.selectedCandidate.model,
                providerId: execution.selectedCandidate.provider.id,
                pricingClass: execution.selectedCandidate.pricingClass,
                routingReason: execution.routingReason,
                fallbackUsed: execution.fallbackUsed,
                attempts: execution.attempts,
                estimatedPromptTokens: plan.contextEstimate.estimatedInputTokens,
                promptTokens: execution.completion.usage?.promptTokens,
                completionTokens: execution.completion.usage?.completionTokens,
                totalTokens: execution.completion.usage?.totalTokens,
                providerReportedCostUsd: execution.completion.usage?.costUsd ?? null,
                finishReason: execution.completion.finishReason,
                durationMs: Date.now() - taskStartMs,
              };
              lastModelResult = resultPayload;

              const costMetrics = calculateUsageCosts({
                model: resultPayload.selectedModel,
                pricingClass: resultPayload.pricingClass,
                promptTokens: resultPayload.promptTokens,
                completionTokens: resultPayload.completionTokens,
                estimatedPromptTokens: resultPayload.estimatedPromptTokens,
                providerReportedCostUsd: resultPayload.providerReportedCostUsd,
              });

              await this.usageLedger.recordUsage({
                eventId: `${runId}:${task.taskId}:completion`,
                runId,
                taskId: task.taskId,
                ownerId: initialRun.ownerId,
                challengeId: challenge.id,
                providerId: resultPayload.providerId,
                modelId: resultPayload.selectedModel.id,
                pricingClass: resultPayload.pricingClass,
                promptTokens: resultPayload.promptTokens ?? null,
                completionTokens: resultPayload.completionTokens ?? null,
                totalTokens: resultPayload.totalTokens ?? null,
                estimatedPromptTokens: resultPayload.estimatedPromptTokens,
                providerReportedCostUsd: costMetrics.providerReportedCostUsd,
                estimatedCostUsd: costMetrics.estimatedCostUsd,
                pricingDocumented: costMetrics.pricingDocumented,
                recordedAt: new Date().toISOString(),
              });

              return resultPayload;
            }
          );

          const taskEvents: InvestigationEvent[] = [];
          let recordedFindings = 0;

          for (const draft of output.findings) {
            const ingested = evidenceStore.ingestFinding({
              specialistRole: task.role,
              taskId: task.taskId,
              draft,
            });
            recordedFindings += 1;
            taskEvents.push(
              makeEvent(
                task.role === 'verification_analyst' ? 'verification' : 'analysis',
                'evidence_recorded',
                `${specialist.displayName} recorded ${ingested.item.kind}${
                  ingested.isDuplicate ? ' (duplicate of earlier observation)' : ''
                }: "${ingested.item.claim.slice(0, 120)}"`,
                task.role
              )
            );
            for (const ctr of ingested.newContradictions) {
              taskEvents.push(
                makeEvent(
                  'verification',
                  'contradiction_detected',
                  `Contradiction flagged: ${ctr.summary}`,
                  task.role
                )
              );
            }
          }

          for (const q of output.unresolvedQuestions) {
            unresolvedQuestions.add(q);
          }

          for (const rec of output.commandRecommendations) {
            const exists = commandRecommendations.some(
              (c) => c.command.toLowerCase() === rec.command.toLowerCase()
            );
            if (!exists) {
              const recItem: AgentCommandRecommendation = {
                id: `cmdrec_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
                specialistRole: task.role,
                command: rec.command,
                rationale: rec.rationale,
                requiresApproval: true,
                autoExecutionDisabled: true,
              };
              commandRecommendations.push(recItem);
              taskEvents.push(
                makeEvent(
                  'recommendation',
                  'command_recommended',
                  `${specialist.displayName} proposed manual workspace command: "${rec.command}" (auto-execution disabled).`,
                  task.role
                )
              );
            }
          }

          const costSummary = calculateUsageCosts({
            model: modelResult.selectedModel,
            pricingClass: modelResult.pricingClass,
            promptTokens: modelResult.promptTokens,
            completionTokens: modelResult.completionTokens,
            estimatedPromptTokens: modelResult.estimatedPromptTokens,
            providerReportedCostUsd: modelResult.providerReportedCostUsd,
          });

          const usageSummary = await this.usageLedger.getRunUsageSummary(
            runId,
            initialRun.limits.maxModelCallsPerRun,
            initialRun.limits.maxUsdBudgetPerRun,
            !initialRun.limits.allowPaidTiers
          );

          const taskCompletedAt = new Date().toISOString();
          await this.runManager.updateRun(runId, (curr) => {
            if (isTerminalRunStatus(curr.status)) return curr;
            return {
              ...curr,
              usageSummary,
              evidence: evidenceStore.getItems(),
              contradictions: evidenceStore.getContradictions(),
              warnings: Array.from(new Set([...curr.warnings, ...evidenceStore.getWarnings()])),
              tasks: curr.tasks.map((t) =>
                t.taskId === task.taskId
                  ? {
                      ...t,
                      status: 'completed',
                      selectedModel: modelResult.selectedModel.id,
                      providerId: modelResult.providerId,
                      modelPricingClass: modelResult.pricingClass,
                      routingReason: modelResult.routingReason,
                      fallbackUsed: modelResult.fallbackUsed,
                      attempts: modelResult.attempts,
                      promptTokens: modelResult.promptTokens,
                      completionTokens: modelResult.completionTokens,
                      totalTokens: modelResult.totalTokens,
                      estimatedPromptTokens: modelResult.estimatedPromptTokens,
                      providerReportedCostUsd: costSummary.providerReportedCostUsd,
                      estimatedCostUsd: costSummary.estimatedCostUsd,
                      durationMs: modelResult.durationMs,
                      summary: output.summary,
                      findingsCount: recordedFindings,
                      completedAt: taskCompletedAt,
                    }
                  : t
              ),
              events: [
                ...curr.events,
                ...taskEvents,
                makeEvent(
                  curr.phase,
                  task.role === 'verification_analyst'
                    ? 'verification_completed'
                    : 'specialist_completed',
                  `${specialist.displayName} completed via ${modelResult.selectedModel.id} (${recordedFindings} finding(s), ${modelResult.durationMs} ms).`,
                  task.role
                ),
              ],
            };
          });

          return true;
        } catch (err) {
          const abortReasonMsg =
            runController.signal.reason instanceof Error
              ? runController.signal.reason.message
              : '';
          const runTimedOut =
            runController.signal.aborted && /timeout|exceeded/i.test(abortReasonMsg);
          const cancelled = runController.signal.aborted && !specialistTimedOut && !runTimedOut;
          const nowIso = new Date().toISOString();
          const durationMs = Date.now() - taskStartMs;
          const errMessage = redactProviderSecrets(
            err instanceof Error ? err.message : 'Specialist execution failed.'
          );

          const usageSummary = await this.usageLedger.getRunUsageSummary(
            runId,
            initialRun.limits.maxModelCallsPerRun,
            initialRun.limits.maxUsdBudgetPerRun,
            !initialRun.limits.allowPaidTiers
          );

          const capturedResult = lastModelResult as SpecialistModelExecutionResult | null;
          const parsedAttempts = err instanceof RoutingError ? err.attempts : capturedResult?.attempts ?? [];
          const nextStatus = cancelled
            ? ('cancelled' as const)
            : specialistTimedOut || runTimedOut
              ? ('timed_out' as const)
              : ('failed' as const);

          await this.runManager.updateRun(runId, (curr) => {
            if (isTerminalRunStatus(curr.status)) return curr;
            return {
              ...curr,
              usageSummary,
              tasks: curr.tasks.map((t) =>
                t.taskId === task.taskId
                  ? {
                      ...t,
                      status: nextStatus,
                      attempts: parsedAttempts.length > 0 ? parsedAttempts : t.attempts,
                      durationMs,
                      error: errMessage,
                      completedAt: nowIso,
                    }
                  : t
              ),
              events: [
                ...curr.events,
                makeEvent(
                  curr.phase,
                  'specialist_failed',
                  `${specialist.displayName} ${nextStatus}: ${errMessage}`,
                  task.role
                ),
              ],
            };
          });

          return false;
        } finally {
          clearTimeout(specialistTimer);
          runController.signal.removeEventListener('abort', onRunAbort);
        }
      };

      // Phase 1: Initial triage specialist
      let succeededCount = 0;
      if (triageTask && !runController.signal.aborted) {
        const ok = await executeSingleTask(triageTask);
        if (ok) succeededCount += 1;
      }

      // Phase 2: Bounded concurrent domain specialists (max 2 concurrent calls)
      if (domainTasks.length > 0 && !runController.signal.aborted) {
        await this.runManager.updateRun(runId, (curr) => {
          if (isTerminalRunStatus(curr.status)) return curr;
          return {
            ...curr,
            phase: 'specialist_analysis',
            events: [
              ...curr.events,
              makeEvent(
                'specialist_analysis',
                'coordinator_plan',
                `Dispatching ${domainTasks.length} domain specialist(s) with max ${initialRun.limits.maxConcurrentModelCallsPerRun} concurrent model call(s).`
              ),
            ],
          };
        });

        const concurrency = Math.max(1, initialRun.limits.maxConcurrentModelCallsPerRun);
        let cursor = 0;
        const workers = Array.from({ length: Math.min(concurrency, domainTasks.length) }, async () => {
          while (cursor < domainTasks.length && !runController.signal.aborted) {
            const idx = cursor;
            cursor += 1;
            const ok = await executeSingleTask(domainTasks[idx]);
            if (ok) succeededCount += 1;
          }
        });
        await Promise.all(workers);
      }

      // Phase 3: Independent Verification Analyst (if not cancelled and at least one finding exists)
      if (verificationTask && !runController.signal.aborted) {
        if (succeededCount > 0) {
          await this.runManager.updateRun(runId, (curr) => {
            if (isTerminalRunStatus(curr.status)) return curr;
            return { ...curr, phase: 'verification' };
          });
          const ok = await executeSingleTask(verificationTask);
          if (ok) succeededCount += 1;
        } else {
          const nowIso = new Date().toISOString();
          await this.runManager.updateRun(runId, (curr) => {
            if (isTerminalRunStatus(curr.status)) return curr;
            return {
              ...curr,
              tasks: curr.tasks.map((t) =>
                t.taskId === verificationTask.taskId
                  ? {
                      ...t,
                      status: 'failed',
                      error: 'Skipped verification because prior specialist tasks produced no findings.',
                      completedAt: nowIso,
                    }
                  : t
              ),
              events: [
                ...curr.events,
                makeEvent(
                  'verification',
                  'specialist_skipped',
                  'Verification Analyst skipped because prior specialist tasks did not succeed.',
                  'verification_analyst'
                ),
              ],
            };
          });
        }
      }

      // If cancelled or timed out at run level while executing, ensure terminal state and tasks are settled
      if (runController.signal.aborted) {
        const latest = await this.runManager.getRun(runId);
        if (latest && !isTerminalRunStatus(latest.status)) {
          const reasonMsg =
            runController.signal.reason instanceof Error
              ? runController.signal.reason.message
              : 'Investigation stopped.';
          const isTimeout = /timeout|exceeded/i.test(reasonMsg);
          const nowIso = new Date().toISOString();
          const taskTerminalStatus = isTimeout ? ('timed_out' as const) : ('cancelled' as const);
          await this.runManager.updateRun(runId, (curr) => ({
            ...curr,
            status: isTimeout ? 'failed' : 'cancelled',
            phase: isTimeout ? 'timed_out' : 'cancelled',
            error: reasonMsg,
            completedAt: nowIso,
            tasks: curr.tasks.map((t) =>
              t.status === 'queued' || t.status === 'pending' || t.status === 'running'
                ? {
                    ...t,
                    status: taskTerminalStatus,
                    error: t.error ?? reasonMsg,
                    completedAt: t.completedAt ?? nowIso,
                  }
                : t
            ),
            events: [
              ...curr.events,
              makeEvent(
                isTimeout ? 'timed_out' : 'cancelled',
                isTimeout ? 'run_failed' : 'run_cancelled',
                reasonMsg
              ),
            ],
          }));
        }
        return;
      }

      // If zero specialists succeeded, mark run failed with first concrete task error and settle unstarted tasks
      if (succeededCount === 0) {
        const latest = await this.runManager.getRun(runId);
        const firstErr =
          latest?.tasks.find((t) => t.error)?.error ||
          'All specialist analysis tasks failed before producing evidence.';
        const nowIso = new Date().toISOString();
        await this.runManager.updateRun(runId, (curr) => {
          if (isTerminalRunStatus(curr.status)) return curr;
          return {
            ...curr,
            status: 'failed',
            phase: 'failed',
            error: firstErr,
            completedAt: nowIso,
            tasks: curr.tasks.map((t) =>
              t.status === 'queued' || t.status === 'pending' || t.status === 'running'
                ? {
                    ...t,
                    status: 'failed',
                    error: t.error ?? 'Stopped after earlier specialist failures.',
                    completedAt: t.completedAt ?? nowIso,
                  }
                : t
            ),
            events: [
              ...curr.events,
              makeEvent('failed', 'run_failed', `Investigation failed: ${firstErr}`),
            ],
          };
        });
        return;
      }

      // Phase 4: Consolidate evidence into transparent non-manufactured report
      const allItems = evidenceStore.getItems();
      const contradictions = evidenceStore.getContradictions();
      const primaryItems = allItems.filter((item) => !item.duplicateOfId);

      const verifiedFindings = primaryItems.filter(
        (item) =>
          (item.kind === 'verification' || item.verifiedByTaskIds.length > 0) &&
          item.contradictsIds.length === 0 &&
          item.sources.length > 0
      );
      const supportedHypotheses = primaryItems.filter(
        (item) =>
          !verifiedFindings.includes(item) &&
          item.kind !== 'unresolved_question' &&
          item.sources.length > 0 &&
          item.contradictsIds.length === 0
      );
      const unverifiedHypotheses = primaryItems.filter(
        (item) =>
          !verifiedFindings.includes(item) &&
          !supportedHypotheses.includes(item) &&
          item.kind !== 'unresolved_question'
      );

      for (const item of primaryItems) {
        if (item.kind === 'unresolved_question') {
          unresolvedQuestions.add(item.claim);
        }
      }

      const unresolvedList = Array.from(unresolvedQuestions);
      const confidenceAssessment = evidenceStore.computeConfidenceAssessment(unresolvedList.length);
      const latestBeforeReport = await this.runManager.getRun(runId);
      const executedRoles = (latestBeforeReport?.tasks ?? initialRun.tasks)
        .filter((t) => t.status === 'completed')
        .map((t) => t.role);

      const execSummaryParts = [
        `Completed multi-agent triage for "${challenge.title}" (${initialRun.taskCategory}) across ${executedRoles.length} specialist(s).`,
        `${verifiedFindings.length} verified finding(s), ${supportedHypotheses.length} supported hypothesis/observation(s), ${unverifiedHypotheses.length} unverified hypothesis/observation(s).`,
      ];
      if (contradictions.length > 0) {
        execSummaryParts.push(
          `${contradictions.length} unresolved contradiction(s) preserved explicitly for operator review.`
        );
      }

      const report: ConsolidatedInvestigationReport = {
        executiveSummary: execSummaryParts.join(' '),
        taskCategory: initialRun.taskCategory,
        specialistsExecuted: executedRoles,
        specialistsSkipped: initialRun.skippedSpecialists,
        verifiedFindings,
        supportedHypotheses,
        unverifiedHypotheses,
        contradictoryEvidence: contradictions,
        unresolvedQuestions: unresolvedList,
        commandRecommendations,
        confidenceAssessment,
        generatedAt: new Date().toISOString(),
      };

      const usageSummary = await this.usageLedger.getRunUsageSummary(
        runId,
        initialRun.limits.maxModelCallsPerRun,
        initialRun.limits.maxUsdBudgetPerRun,
        !initialRun.limits.allowPaidTiers
      );

      const completedAt = new Date().toISOString();
      await this.runManager.updateRun(runId, (curr) => {
        if (isTerminalRunStatus(curr.status)) return curr;
        return {
          ...curr,
          status: 'completed',
          phase: 'completed',
          evidence: allItems,
          contradictions,
          usageSummary,
          report,
          warnings: Array.from(new Set([...curr.warnings, ...evidenceStore.getWarnings()])),
          completedAt,
          events: [
            ...curr.events,
            makeEvent(
              'completed',
              'run_completed',
              `Investigation completed (${verifiedFindings.length} verified, ${contradictions.length} contradiction(s), overall confidence: ${confidenceAssessment.overallLevel}).`
            ),
          ],
        };
      });
    } catch (err) {
      const safeErr = redactProviderSecrets(
        err instanceof Error ? err.message : 'Unexpected orchestration failure.'
      );
      const nowIso = new Date().toISOString();
      await this.runManager.updateRun(runId, (curr) => {
        if (isTerminalRunStatus(curr.status)) return curr;
        return {
          ...curr,
          status: 'failed',
          phase: 'failed',
          error: safeErr,
          completedAt: nowIso,
          events: [...curr.events, makeEvent('failed', 'run_failed', safeErr)],
        };
      });
    } finally {
      clearTimeout(runTimer);
    }
  }

  private async buildWorkspaceEvidencePacket(
    challenge: Challenge,
    ownerId: string,
    includeFiles: boolean,
    warnings: string[]
  ): Promise<WorkspaceEvidencePacket> {
    const fileSections: string[] = [];
    const summaries: AnalyzedChallengeFileSummary[] = [];
    const verifiedFileNames = new Map<string, { id: string; sha256Prefix: string }>();
    const terminalHistory = await this.terminalService.getHistory(challenge.id, ownerId);

    for (const file of challenge.files) {
      verifiedFileNames.set(file.originalName, {
        id: file.id,
        sha256Prefix: file.sha256.slice(0, 16),
      });
      verifiedFileNames.set(file.id, {
        id: file.id,
        sha256Prefix: file.sha256.slice(0, 16),
      });
    }

    if (!includeFiles) {
      for (const f of challenge.files) {
        summaries.push({
          id: f.id,
          name: f.originalName,
          included: false,
          note: 'Skipped by user request (includeFiles=false).',
        });
      }
      return { fileSections, summaries, verifiedFileNames, terminalHistory };
    }

    if (challenge.files.length > MAX_ANALYZED_FILES) {
      throw new AgentOrchestrationError(
        `Workspace contains ${challenge.files.length} files, exceeding the ${MAX_ANALYZED_FILES}-file analysis limit. Remove extra files or uncheck "Include files".`,
        400
      );
    }

    let totalChars = 0;

    for (const file of challenge.files) {
      const resolved = await this.store.resolveFileDownload(challenge.id, file.id);
      if (!resolved) {
        summaries.push({
          id: file.id,
          name: file.originalName,
          included: false,
          note: 'File missing in isolated workspace.',
        });
        continue;
      }

      try {
        const stat = await fs.lstat(resolved.absolutePath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new AgentOrchestrationError(
            `Blocked unsafe file type or symbolic link "${file.originalName}" in workspace.`,
            400
          );
        }

        const handle = await fs.open(resolved.absolutePath, 'r');
        try {
          const readLen = Math.min(stat.size, MAX_FILE_READ_BYTES);
          const buffer = Buffer.alloc(readLen);
          const { bytesRead } = await handle.read(buffer, 0, readLen, 0);
          const slice = buffer.subarray(0, bytesRead);

          let bodyPreview: string;
          let note: string;
          if (isLikelyTextBuffer(slice)) {
            if (stat.size > MAX_FILE_READ_BYTES) {
              throw new AgentOrchestrationError(
                `Uploaded text file "${file.originalName}" (${stat.size} bytes) exceeds the ${MAX_FILE_TEXT_CHARS}-character safe analysis limit. Reduce uploaded material or uncheck "Include files".`,
                400
              );
            }
            const rawText = slice.toString('utf-8');
            if (rawText.length > MAX_FILE_TEXT_CHARS) {
              throw new AgentOrchestrationError(
                `Uploaded text file "${file.originalName}" (${rawText.length} chars) exceeds the ${MAX_FILE_TEXT_CHARS}-character safe limit. Reduce uploaded material or uncheck "Include files".`,
                400
              );
            }
            if (totalChars + rawText.length > MAX_TOTAL_EVIDENCE_CHARS) {
              throw new AgentOrchestrationError(
                `Combined uploaded file material exceeds the ${MAX_TOTAL_EVIDENCE_CHARS}-character safe evidence budget. Reduce uploaded material or uncheck "Include files".`,
                400
              );
            }
            bodyPreview = escapeUntrustedTag(rawText);
            note = `Included full text (${stat.size} bytes).`;
          } else {
            bodyPreview = formatBinaryHeaderPreview(slice, stat.size);
            if (totalChars + bodyPreview.length > MAX_TOTAL_EVIDENCE_CHARS) {
              throw new AgentOrchestrationError(
                `Combined workspace evidence exceeds the ${MAX_TOTAL_EVIDENCE_CHARS}-character safe budget.`,
                400
              );
            }
            note = `Binary artifact (${stat.size} bytes); included metadata and 128-byte header preview.`;
          }

          totalChars += bodyPreview.length;
          fileSections.push(
            [
              `--- File: ${escapeUntrustedTag(file.originalName)} (id=${file.id}, ${file.sizeBytes} bytes, sha256:${file.sha256.slice(0, 16)}) ---`,
              bodyPreview,
            ].join('\n')
          );
          summaries.push({
            id: file.id,
            name: file.originalName,
            included: true,
            note,
          });
        } finally {
          await handle.close();
        }
      } catch (err) {
        if (err instanceof AgentOrchestrationError) {
          throw err;
        }
        warnings.push(`Unable to read workspace file "${file.originalName}".`);
        summaries.push({
          id: file.id,
          name: file.originalName,
          included: false,
          note: 'Read error.',
        });
      }
    }

    return { fileSections, summaries, verifiedFileNames, terminalHistory };
  }
}

export function validateRunContextInputs(params: {
  challenge: Challenge;
  messages: ModelCompletionMessage[];
  maxOutputTokens: number;
  requiredCapabilities: ModelCapability[];
  router: IntelligentModelRouter;
}): void {
  const est = estimateContextRequirement(params.messages, params.maxOutputTokens);
  if (est.estimatedInputTokens * 3 > MAX_COMPLETION_INPUT_CHARS) {
    throw new ProviderExecutionError(
      'Prompt exceeds safe character budget.',
      400,
      'validation',
      false
    );
  }
  void SpecialistParseError;
  void params.router;
}
