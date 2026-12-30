import type {
  ImplementationPlan,
  OpenCodeHandoffRecord,
  OpenCodeHealthStatus,
  OpenCodeProposal,
  PlanValidationResult,
} from '../../shared/types.js';
import type { TerminalAuthContext } from '../security/terminalAccessControl.js';
import { OpenCodeRuntimeManager } from './OpenCodeRuntimeManager.js';
import type { OpenCodeService } from './OpenCodeService.js';

export interface OpenCodeExecutionResult {
  used: boolean;
  health: OpenCodeHealthStatus | null;
  handoff: OpenCodeHandoffRecord;
  sessionId?: string;
  remoteSessionId?: string;
  responseText: string;
  proposals: OpenCodeProposal[];
  proposedFilesCount: number;
  appliedFiles: string[];
  error?: string;
  warnings: string[];
}

export interface OpenCodeExecutionServiceDeps {
  openCodeService: OpenCodeService;
}

/**
 * Formats the complete validated ImplementationPlan into OpenCode CLI's initial
 * execution message so OpenCode owns inspection, coding, testing, and fixes.
 */
export function formatInitialPlanMessage(
  plan: ImplementationPlan,
  validation: PlanValidationResult
): string {
  const modeHeader =
    plan.workspaceType === 'ctf'
      ? 'CTF CHALLENGE LAB — AUTHORIZED EDUCATIONAL INVESTIGATION HANDOFF'
      : 'BUILDER PROJECT — AUTONOMOUS IMPLEMENTATION HANDOFF';

  const instructions =
    plan.workspaceType === 'ctf'
      ? [
          '1. Read the complete investigation plan JSON below.',
          '2. Inspect the existing isolated challenge workspace and attached resources.',
          '3. Verify every assumption against actual workspace artifacts.',
          '4. Identify missing files or incorrect assumptions honestly.',
          '5. Follow the investigation sequence carefully.',
          '6. Do not fabricate flags; propose analysis notes only when grounded in evidence.',
          '7. Keep all changes confined to this challenge workspace (human approval required).',
          '8. Report verified observations, rejected leads, and open uncertainties accurately.',
        ]
      : [
          '1. Read the complete implementation plan JSON below.',
          '2. Inspect the existing workspace files before creating or editing code.',
          '3. Verify the plan against actual files and runtime constraints.',
          '4. Identify missing or incorrect assumptions and adapt cleanly.',
          '5. Follow the implementation sequence step by step.',
          '6. Perform actual file operations using your native read, write, edit, patch, glob, grep, and list tools inside the active isolated workspace.',
          '7. Include automated unit tests (prefer built-in node:test or python3 -m unittest; avoid unpermitted installs).',
          '8. Resolve implementation errors and keep code secure (no hardcoded secrets, no unsafe innerHTML/eval).',
          '9. Report completion accurately — state exactly which files were created or modified.',
        ];

  return [
    modeHeader,
    `Task ID: ${plan.taskId}`,
    `Workspace ID: ${plan.workspaceId} (${plan.workspaceType})`,
    `Plan Hash: ${validation.planHash}`,
    '',
    'EXECUTION INSTRUCTIONS:',
    ...instructions,
    '',
    'VALIDATED STRUCTURED IMPLEMENTATION PLAN (JSON):',
    '```json',
    JSON.stringify(plan, null, 2),
    '```',
  ].join('\n');
}

/**
 * Formats an OpenRouter independent reviewer's findings into a follow-up
 * correction message sent to the existing OpenCode CLI session.
 */
export function formatCorrectionMessage(params: {
  round: number;
  planHash: string;
  diagnosis: string;
  findings: string[];
  commandFailures: string[];
  instructions: string;
  workspaceFiles: string[];
}): string {
  return [
    `REVIEW & CORRECTION ROUND ${params.round} (Plan Hash: ${params.planHash})`,
    `Current Workspace Files: ${params.workspaceFiles.join(', ') || 'none'}`,
    '',
    'INDEPENDENT REVIEWER DIAGNOSIS:',
    params.diagnosis.slice(0, 1000),
    ...(params.findings.length > 0
      ? ['', 'FINDINGS TO RESOLVE:', ...params.findings.map((f, i) => `${i + 1}. ${f}`)]
      : []),
    ...(params.commandFailures.length > 0
      ? ['', 'VERIFICATION COMMAND FAILURES:', ...params.commandFailures.map((f) => `- ${f}`)]
      : []),
    '',
    'CORRECTION INSTRUCTIONS:',
    params.instructions.slice(0, 1800),
    'Apply minimal, targeted fixes directly using your native file editing tools. Preserve working features and tests.',
  ].join('\n');
}

/**
 * Dedicated execution & handoff service connecting validated plans from
 * OpenRouterPlanningService directly to OpenCode CLI sessions.
 * Prevents duplicate initial plan messages on retry and never fakes execution.
 */
export class OpenCodeExecutionService {
  private readonly openCodeService: OpenCodeService;

  constructor(deps: OpenCodeExecutionServiceDeps) {
    this.openCodeService = deps.openCodeService;
  }

  public async syncCodingModel(
    rawModelId: string | null | undefined,
    options?: { restartIfRunning?: boolean }
  ): Promise<string | undefined> {
    const rt = this.openCodeService.getRuntimeManager();
    if (!rt) {
      return OpenCodeRuntimeManager.formatOpenCodeModelId(rawModelId ?? undefined);
    }
    if (rawModelId) {
      await rt.configureOpenRouterModel(rawModelId, {
        restartIfRunning: options?.restartIfRunning ?? false,
      });
    }
    return rt.getConfiguredOpenRouterModel();
  }

  public async checkReadyHealth(): Promise<OpenCodeHealthStatus> {
    const cachedAvailable = this.openCodeService.getCachedHealthStatus().available;
    let health = await this.openCodeService.getHealthStatus(!cachedAvailable);
    if (!health.available && health.enabled && /starting|bootstrapping/i.test(health.reason)) {
      await new Promise((r) => setTimeout(r, 1500));
      health = await this.openCodeService.getHealthStatus(true);
    }
    return health;
  }

  public async handoffValidatedPlan(params: {
    plan: ImplementationPlan;
    validation: PlanValidationResult;
    auth: TerminalAuthContext;
    title: string;
    codingModelId?: string | null;
    autoApplySafeFiles: boolean;
    sanitizeFilePath?: (raw: string) => string | null;
  }): Promise<OpenCodeExecutionResult> {
    const { plan, validation, auth, autoApplySafeFiles, sanitizeFilePath } = params;
    const warnings: string[] = [];

    if (!validation.valid) {
      const error = `Plan validation failed; refusing to hand off incomplete plan to OpenCode (${validation.errors.join('; ')}).`;
      return {
        used: false,
        health: null,
        handoff: {
          taskId: plan.taskId,
          workspaceId: plan.workspaceId,
          planHash: validation.planHash,
          initialMessageDelivered: false,
          duplicatePrevented: false,
          error,
        },
        responseText: '',
        proposals: [],
        proposedFilesCount: 0,
        appliedFiles: [],
        error,
        warnings: [error],
      };
    }

    const configuredModel = await this.syncCodingModel(params.codingModelId, {
      restartIfRunning: false,
    });
    const health = await this.checkReadyHealth();

    if (!health.enabled || !health.available) {
      const error = health.reason || 'OpenCode runtime is unavailable.';
      return {
        used: false,
        health,
        handoff: {
          taskId: plan.taskId,
          workspaceId: plan.workspaceId,
          planHash: validation.planHash,
          initialMessageDelivered: false,
          duplicatePrevented: false,
          ...(configuredModel ? { configuredModel } : {}),
          error,
        },
        responseText: '',
        proposals: [],
        proposedFilesCount: 0,
        appliedFiles: [],
        error,
        warnings: [error],
      };
    }

    try {
      const ws = await this.openCodeService.getWorkspace(plan.workspaceId, auth, false);
      const existingForTask = ws.sessions.find(
        (s) => s.taskId === plan.taskId || (s.initialPlanSent && s.initialPlanHash === validation.planHash)
      );
      const session =
        existingForTask ??
        (await this.openCodeService.createSession({
          challengeId: plan.workspaceId,
          auth,
          taskId: plan.taskId,
          title: params.title.slice(0, 80),
          ...(configuredModel ? { model: configuredModel } : {}),
        }));

      // Duplicate initial-message protection on retry
      if (session.initialPlanSent && session.initialPlanHash === validation.planHash) {
        return {
          used: true,
          health,
          sessionId: session.sessionId,
          ...(session.remoteSessionId ? { remoteSessionId: session.remoteSessionId } : {}),
          handoff: {
            taskId: plan.taskId,
            workspaceId: plan.workspaceId,
            sessionId: session.sessionId,
            ...(session.remoteSessionId ? { remoteSessionId: session.remoteSessionId } : {}),
            planHash: validation.planHash,
            initialMessageDelivered: true,
            duplicatePrevented: true,
            ...(configuredModel || session.model ? { configuredModel: configuredModel || session.model } : {}),
            ...(session.initialPlanSentAt ? { deliveredAt: session.initialPlanSentAt } : {}),
          },
          responseText: 'Initial implementation plan was already delivered to this OpenCode session; skipped duplicate send.',
          proposals: [],
          proposedFilesCount: 0,
          appliedFiles: [],
          warnings,
        };
      }

      const initialMessage = formatInitialPlanMessage(plan, validation);
      const msgResult = await this.openCodeService.sendMessage({
        challengeId: plan.workspaceId,
        sessionId: session.sessionId,
        auth,
        prompt: initialMessage,
        ...(configuredModel ? { model: configuredModel } : {}),
      });

      const degradedWarning = msgResult.assistantMessage.warnings.find((w) =>
        /fell back gracefully|exited with code|returned an empty response|authentication failed|session creation failed|provider\/agent error/i.test(w)
      );
      if (msgResult.session.status === 'fallback' || degradedWarning) {
        const error = degradedWarning ?? 'OpenCode failed to acknowledge the initial implementation plan.';
        return {
          used: false,
          health,
          sessionId: msgResult.session.sessionId,
          ...(msgResult.session.remoteSessionId
            ? { remoteSessionId: msgResult.session.remoteSessionId }
            : {}),
          handoff: {
            taskId: plan.taskId,
            workspaceId: plan.workspaceId,
            sessionId: msgResult.session.sessionId,
            ...(msgResult.session.remoteSessionId
              ? { remoteSessionId: msgResult.session.remoteSessionId }
              : {}),
            planHash: validation.planHash,
            initialMessageDelivered: false,
            duplicatePrevented: false,
            ...(configuredModel ? { configuredModel } : {}),
            error,
          },
          responseText: '',
          proposals: [],
          proposedFilesCount: 0,
          appliedFiles: [],
          error,
          warnings: [error],
        };
      }

      const deliveredAt = new Date().toISOString();
      await this.openCodeService.markSessionInitialPlanSent({
        challengeId: plan.workspaceId,
        sessionId: msgResult.session.sessionId,
        auth,
        taskId: plan.taskId,
        planHash: validation.planHash,
      });

      const { appliedFiles: proposalAppliedFiles, proposedFilesCount, applyWarnings } =
        await this.applySafeProposals({
          workspaceId: plan.workspaceId,
          auth,
          proposals: msgResult.createdProposals,
          autoApplySafeFiles,
          sanitizeFilePath,
        });
      warnings.push(...applyWarnings);

      const nativeFiles = (msgResult.assistantMessage.modifiedFiles ?? []).filter((f) =>
        sanitizeFilePath ? sanitizeFilePath(f) !== null : true
      );
      const mergedApplied = Array.from(new Set([...nativeFiles, ...proposalAppliedFiles]));
      const toolCalls = msgResult.assistantMessage.toolCalls;

      return {
        used: true,
        health,
        sessionId: msgResult.session.sessionId,
        ...(msgResult.session.remoteSessionId
          ? { remoteSessionId: msgResult.session.remoteSessionId }
          : {}),
        handoff: {
          taskId: plan.taskId,
          workspaceId: plan.workspaceId,
          sessionId: msgResult.session.sessionId,
          ...(msgResult.session.remoteSessionId
            ? { remoteSessionId: msgResult.session.remoteSessionId }
            : {}),
          planHash: validation.planHash,
          initialMessageDelivered: true,
          duplicatePrevented: false,
          ...(configuredModel || msgResult.session.model
            ? { configuredModel: configuredModel || msgResult.session.model }
            : {}),
          ...(nativeFiles.length > 0 ? { nativeFilesModified: nativeFiles } : {}),
          ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
          deliveredAt,
        },
        responseText: msgResult.assistantMessage.content.trim(),
        proposals: msgResult.createdProposals,
        proposedFilesCount: Math.max(proposedFilesCount, nativeFiles.length),
        appliedFiles: mergedApplied,
        warnings,
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'OpenCode handoff failed.';
      return {
        used: false,
        health,
        handoff: {
          taskId: plan.taskId,
          workspaceId: plan.workspaceId,
          planHash: validation.planHash,
          initialMessageDelivered: false,
          duplicatePrevented: false,
          ...(configuredModel ? { configuredModel } : {}),
          error,
        },
        responseText: '',
        proposals: [],
        proposedFilesCount: 0,
        appliedFiles: [],
        error,
        warnings: [error],
      };
    }
  }

  public async sendCorrectionMessage(params: {
    workspaceId: string;
    sessionId: string;
    auth: TerminalAuthContext;
    prompt: string;
    autoApplySafeFiles: boolean;
    sanitizeFilePath?: (raw: string) => string | null;
  }): Promise<{
    used: boolean;
    responseText: string;
    proposedFilesCount: number;
    appliedFiles: string[];
    error?: string;
    warnings: string[];
  }> {
    const warnings: string[] = [];
    try {
      const msgResult = await this.openCodeService.sendMessage({
        challengeId: params.workspaceId,
        sessionId: params.sessionId,
        auth: params.auth,
        prompt: params.prompt,
      });
      const degradedWarning = msgResult.assistantMessage.warnings.find((w) =>
        /fell back gracefully|exited with code|returned an empty response|authentication failed|session creation failed|provider\/agent error/i.test(w)
      );
      if (msgResult.session.status === 'fallback' || degradedWarning) {
        const error = degradedWarning ?? 'OpenCode correction round fell back without a live response.';
        return {
          used: false,
          responseText: '',
          proposedFilesCount: 0,
          appliedFiles: [],
          error,
          warnings: [error],
        };
      }

      const { appliedFiles: proposalAppliedFiles, proposedFilesCount, applyWarnings } =
        await this.applySafeProposals({
          workspaceId: params.workspaceId,
          auth: params.auth,
          proposals: msgResult.createdProposals,
          autoApplySafeFiles: params.autoApplySafeFiles,
          sanitizeFilePath: params.sanitizeFilePath,
        });
      warnings.push(...applyWarnings);

      const nativeFiles = (msgResult.assistantMessage.modifiedFiles ?? []).filter((f) =>
        params.sanitizeFilePath ? params.sanitizeFilePath(f) !== null : true
      );
      const mergedApplied = Array.from(new Set([...nativeFiles, ...proposalAppliedFiles]));

      return {
        used: true,
        responseText: msgResult.assistantMessage.content.trim(),
        proposedFilesCount: Math.max(proposedFilesCount, nativeFiles.length),
        appliedFiles: mergedApplied,
        warnings,
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'OpenCode correction request failed.';
      return {
        used: false,
        responseText: '',
        proposedFilesCount: 0,
        appliedFiles: [],
        error,
        warnings: [error],
      };
    }
  }

  private async applySafeProposals(params: {
    workspaceId: string;
    auth: TerminalAuthContext;
    proposals: OpenCodeProposal[];
    autoApplySafeFiles: boolean;
    sanitizeFilePath?: (raw: string) => string | null;
  }): Promise<{ appliedFiles: string[]; proposedFilesCount: number; applyWarnings: string[] }> {
    const appliedFiles: string[] = [];
    const applyWarnings: string[] = [];
    let proposedFilesCount = 0;

    for (const proposal of params.proposals) {
      proposedFilesCount += proposal.changes.length;
      if (!params.autoApplySafeFiles || proposal.changes.length === 0) continue;

      const allSafe = params.sanitizeFilePath
        ? proposal.changes.every((c) => params.sanitizeFilePath!(c.filePath) !== null)
        : true;
      if (!allSafe) {
        applyWarnings.push(
          `Skipped OpenCode proposal "${proposal.title}" because one or more paths are outside the allowed build policy.`
        );
        continue;
      }

      try {
        const res = await this.openCodeService.approveProposal({
          challengeId: params.workspaceId,
          proposalId: proposal.proposalId,
          auth: params.auth,
          decisionNote: 'Routine workspace-confined BUILD mode operation approved by policy.',
        });
        for (const rel of res.appliedFiles) {
          appliedFiles.push(params.sanitizeFilePath?.(rel) ?? rel);
        }
      } catch (err) {
        applyWarnings.push(
          err instanceof Error ? err.message : 'Failed to apply OpenCode file change.'
        );
      }
    }

    return { appliedFiles, proposedFilesCount, applyWarnings };
  }
}
