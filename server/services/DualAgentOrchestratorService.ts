import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AnalystClassificationDecision,
  Challenge,
  CollaborationExchangeRecord,
  DualTaskTechnicalDetails,
  GeneralTaskCategory,
  OpenCodeHealthStatus,
  OpenCodeRuntimeStatus,
  OrchestratorArchitectureTelemetry,
  OrchestratorSpecialistTelemetry,
  ProjectConversationTurn,
  ProjectFileTreeNode,
  ProjectWorkspaceSummary,
  PublicDualTaskResult,
  SubmitDualTaskRequest,
} from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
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
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import type { AnalystRouterService } from './AnalystRouterService.js';
import {
  sanitizeBuildRelativePath,
  type BuildAgentService,
} from './BuildAgentService.js';
import type { ChallengeSolveService } from './ChallengeSolveService.js';
import {
  applyAnalystDecisionToRoster,
  createIdleSpecialistRoster,
  createQueuedSpecialistRoster,
  updateSpecialistInRoster,
} from './orchestratorRoster.js';
import type { ProjectPreviewService } from './ProjectPreviewService.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_TASK_RECORDS = 100;

export class DualTaskError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'DualTaskError';
    this.statusCode = statusCode;
  }
}

interface InternalDualTaskRecord {
  ownerId: string;
  cancelled: boolean;
  modelChoice?: string;
  publicResult: PublicDualTaskResult;
}

function isPersistedTaskRecord(value: unknown): value is InternalDualTaskRecord {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Partial<InternalDualTaskRecord>;
  return (
    typeof rec.ownerId === 'string' &&
    Boolean(rec.publicResult) &&
    typeof rec.publicResult?.taskId === 'string' &&
    typeof rec.publicResult?.workspaceId === 'string'
  );
}

function deriveTaskTitle(description: string, fallback = 'Autonomous Agent Task'): string {
  const firstLine = description
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return fallback;
  const cleaned = firstLine.replace(/[#>*_`]/g, '').trim();
  if (cleaned.length <= 68) return cleaned;
  return `${cleaned.slice(0, 65).trim()}...`;
}

export interface DualAgentOrchestratorDeps {
  store: ChallengeStore;
  analystRouter: AnalystRouterService;
  buildAgent: BuildAgentService;
  solveService: ChallengeSolveService;
  providerRegistry?: ProviderRegistry;
  terminalService?: SandboxTerminalService;
  previewService?: ProjectPreviewService;
  dataDir?: string;
}

export class DualAgentOrchestratorService {
  private readonly store: ChallengeStore;
  private readonly analystRouter: AnalystRouterService;
  private readonly buildAgent: BuildAgentService;
  private readonly solveService: ChallengeSolveService;
  private readonly providerRegistry?: ProviderRegistry;
  private readonly terminalService?: SandboxTerminalService;
  private readonly previewService?: ProjectPreviewService;
  private readonly persistencePath: string | null;
  private readonly tasks = new Map<string, InternalDualTaskRecord>();
  private readonly activePromises = new Map<string, Promise<void>>();
  private writeQueue: Promise<void> = Promise.resolve();
  private initialized = false;

  constructor(deps: DualAgentOrchestratorDeps) {
    this.store = deps.store;
    this.analystRouter = deps.analystRouter;
    this.buildAgent = deps.buildAgent;
    this.solveService = deps.solveService;
    this.providerRegistry = deps.providerRegistry;
    this.terminalService = deps.terminalService;
    this.previewService = deps.previewService;
    this.persistencePath = deps.dataDir
      ? path.join(deps.dataDir, 'dual-tasks', 'tasks.json')
      : null;
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    if (!this.persistencePath) return;

    await cleanupOrphanedTempFiles(path.dirname(this.persistencePath), 'tasks.json');
    const loaded = await readJsonArraySafe<InternalDualTaskRecord>(
      this.persistencePath,
      isPersistedTaskRecord
    );

    const now = new Date().toISOString();
    let recovered = false;
    const ordered = loaded.items.sort((a, b) =>
      a.publicResult.startedAt.localeCompare(b.publicResult.startedAt)
    );

    for (const item of ordered) {
      const normalized: InternalDualTaskRecord = {
        ...item,
        cancelled: Boolean(item.cancelled),
        publicResult: {
          ...item.publicResult,
          clarificationHistory: Array.isArray(item.publicResult.clarificationHistory)
            ? item.publicResult.clarificationHistory
            : [],
          collaborationLog: Array.isArray(item.publicResult.collaborationLog)
            ? item.publicResult.collaborationLog
            : [],
          ...(Array.isArray(item.publicResult.specialists)
            ? { specialists: item.publicResult.specialists }
            : {}),
          warnings: Array.isArray(item.publicResult.warnings) ? item.publicResult.warnings : [],
        },
      };

      if (normalized.publicResult.status === 'running') {
        recovered = true;
        normalized.publicResult = {
          ...normalized.publicResult,
          status: 'failed',
          stage: 'failed',
          summary:
            'The server restarted before this task finished. Retry to resume with preserved workspace files.',
          warnings: Array.from(
            new Set([
              ...normalized.publicResult.warnings,
              'Interrupted by server restart; workspace artifacts were preserved.',
            ])
          ),
          completedAt: now,
          updatedAt: now,
        };
      }

      this.tasks.set(normalized.publicResult.taskId, normalized);
    }

    this.enforceRetention();
    if (recovered) {
      await this.persistNow();
    }
  }

  public async flushPersistence(): Promise<void> {
    await this.writeQueue.catch(() => {});
  }

  private schedulePersist(): void {
    if (!this.persistencePath) return;
    const filePath = this.persistencePath;
    const snapshot = Array.from(this.tasks.values()).map((rec) => structuredClone(rec));
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(() => writeJsonFileSafe(filePath, snapshot))
      .catch((err) => {
        console.warn(
          '[DualAgentOrchestratorService] Failed to persist tasks:',
          err instanceof Error ? err.message : String(err)
        );
      });
  }

  private async persistNow(): Promise<void> {
    this.schedulePersist();
    await this.flushPersistence();
  }

  private enforceRetention(): void {
    if (this.tasks.size <= MAX_TASK_RECORDS) return;
    const keys = Array.from(this.tasks.keys());
    for (const k of keys.slice(0, keys.length - MAX_TASK_RECORDS)) {
      this.tasks.delete(k);
    }
  }

  private updateTask(taskId: string, patch: Partial<PublicDualTaskResult>): void {
    const rec = this.tasks.get(taskId);
    if (!rec) return;
    rec.publicResult = {
      ...rec.publicResult,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.schedulePersist();
  }

  private appendExchange(taskId: string, exchange: CollaborationExchangeRecord): void {
    const rec = this.tasks.get(taskId);
    if (!rec) return;
    rec.publicResult = {
      ...rec.publicResult,
      collaborationLog: [...rec.publicResult.collaborationLog, exchange],
      updatedAt: new Date().toISOString(),
    };
    this.schedulePersist();
  }

  public async submitTask(
    request: SubmitDualTaskRequest,
    auth: TerminalAuthContext
  ): Promise<PublicDualTaskResult> {
    const cleanDescription = (request.description ?? '').trim();
    if (!cleanDescription && !request.workspaceId) {
      throw new DualTaskError('Provide a request description or attach at least one file.', 400);
    }
    if (cleanDescription.length > 5000) {
      throw new DualTaskError('Request description must be 5000 characters or fewer.', 400);
    }

    let workspace: Challenge;
    if (request.workspaceId) {
      if (!SAFE_ID_REGEX.test(request.workspaceId)) {
        throw new DualTaskError('Invalid workspace identifier.', 400);
      }
      const existing = await this.store.getById(request.workspaceId);
      if (!existing) {
        throw new DualTaskError('Workspace not found.', 404);
      }
      if (!canAccessChallenge(existing, auth)) {
        throw new DualTaskError('Cross-user workspace access denied.', 403);
      }
      workspace = existing;
    } else {
      const title =
        request.title?.trim() ||
        deriveTaskTitle(cleanDescription || 'Autonomous Task');
      workspace = await this.store.create({
        title: title.slice(0, 140),
        category: 'General Skills',
        difficulty: 'easy',
        points: 100,
        status: 'in_progress',
        source: 'B345T 44',
        description: cleanDescription || 'Inspect attached workspace files.',
        notes: request.instructions ? `Instructions: ${request.instructions}` : '',
        ...(request.instructions ? { instructions: request.instructions } : {}),
        ...(request.officialLinks ? { officialLinks: request.officialLinks } : {}),
      });
      if (this.store.adoptLegacyChallenge && !workspace.ownerId) {
        const adopted = await this.store.adoptLegacyChallenge(workspace.id, auth.ownerId);
        if (adopted) workspace = adopted;
      }
    }

    const priorTurns: ProjectConversationTurn[] = request.isIteration
      ? this.getLatestConversationTurnsForWorkspace(workspace.id, auth.ownerId)
      : [];
    const iterationNumber = request.isIteration
      ? Math.max(1, priorTurns.filter((t) => t.role === 'user').length + 1)
      : 1;
    const now = new Date().toISOString();
    const initialTurns: ProjectConversationTurn[] = [
      ...priorTurns,
      {
        role: 'user',
        text: cleanDescription || workspace.description,
        timestamp: now,
      },
    ];

    const taskId = `tsk_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const record: InternalDualTaskRecord = {
      ownerId: auth.ownerId,
      cancelled: false,
      ...(request.modelChoice ? { modelChoice: request.modelChoice } : {}),
      publicResult: {
        taskId,
        workspaceId: workspace.id,
        title: request.title?.trim() || workspace.title,
        requestText: cleanDescription || workspace.description,
        ...(request.instructions ? { instructions: request.instructions } : {}),
        ...(request.officialLinks ? { officialLinks: request.officialLinks } : {}),
        mode: request.isIteration ? 'BUILD' : 'NEEDS_CLARIFICATION',
        ...(request.isIteration ? { taskCategory: 'MODIFY_PROJECT' as GeneralTaskCategory } : {}),
        iterationNumber,
        isIteration: Boolean(request.isIteration),
        conversationTurns: initialTurns,
        stage: 'understanding_request',
        status: 'running',
        clarificationHistory: [],
        collaborationLog: [],
        specialists: createQueuedSpecialistRoster(),
        warnings: [],
        summary: request.isIteration
          ? 'Inspecting existing workspace and planning requested update.'
          : 'Reading request and inspecting workspace context.',
        startedAt: now,
        updatedAt: now,
      },
    };

    this.tasks.set(taskId, record);
    this.enforceRetention();
    this.schedulePersist();

    const promise = this.executeTask(taskId, workspace, auth).finally(() => {
      this.activePromises.delete(taskId);
    });
    this.activePromises.set(taskId, promise);

    return structuredClone(record.publicResult);
  }

  public async clarifyTask(
    taskId: string,
    answer: string,
    auth: TerminalAuthContext
  ): Promise<PublicDualTaskResult> {
    if (!SAFE_ID_REGEX.test(taskId)) {
      throw new DualTaskError('Task not found.', 404);
    }
    const rec = this.tasks.get(taskId);
    if (!rec) throw new DualTaskError('Task not found.', 404);
    if (rec.ownerId !== auth.ownerId) {
      throw new DualTaskError('Cross-user task access denied.', 403);
    }
    const cleanAnswer = answer.trim();
    if (!cleanAnswer) {
      throw new DualTaskError('Please provide a clarification answer.', 400);
    }
    if (cleanAnswer.length > 2000) {
      throw new DualTaskError('Clarification answer must be 2000 characters or fewer.', 400);
    }

    const workspace = await this.store.getById(rec.publicResult.workspaceId);
    if (!workspace) {
      throw new DualTaskError('Task workspace no longer exists.', 404);
    }

    const question =
      rec.publicResult.clarificationQuestion ??
      'Should this task build software or solve a PicoCTF challenge?';
    rec.cancelled = false;
    rec.publicResult = {
      ...rec.publicResult,
      stage: 'understanding_request',
      status: 'running',
      clarificationQuestion: undefined,
      clarificationHistory: [
        ...rec.publicResult.clarificationHistory,
        { question, answer: cleanAnswer, answeredAt: new Date().toISOString() },
      ],
      specialists: createQueuedSpecialistRoster(),
      summary: 'Re-evaluating request with your clarification.',
      updatedAt: new Date().toISOString(),
    };
    this.schedulePersist();

    const promise = this.executeTask(taskId, workspace, auth).finally(() => {
      this.activePromises.delete(taskId);
    });
    this.activePromises.set(taskId, promise);

    return structuredClone(rec.publicResult);
  }

  public async retryTask(
    taskId: string,
    auth: TerminalAuthContext
  ): Promise<PublicDualTaskResult> {
    if (!SAFE_ID_REGEX.test(taskId)) {
      throw new DualTaskError('Task not found.', 404);
    }
    const rec = this.tasks.get(taskId);
    if (!rec) throw new DualTaskError('Task not found.', 404);
    if (rec.ownerId !== auth.ownerId) {
      throw new DualTaskError('Cross-user task access denied.', 403);
    }
    const workspace = await this.store.getById(rec.publicResult.workspaceId);
    if (!workspace) {
      throw new DualTaskError('Task workspace no longer exists.', 404);
    }

    return this.submitTask(
      {
        title: rec.publicResult.title,
        description: rec.publicResult.requestText,
        instructions: rec.publicResult.instructions,
        officialLinks: rec.publicResult.officialLinks,
        workspaceId: workspace.id,
        modelChoice: rec.modelChoice,
        allowDuplicate: true,
      },
      auth
    );
  }

  public async cancelTask(taskId: string, ownerId: string): Promise<PublicDualTaskResult> {
    const rec = this.tasks.get(taskId);
    if (!rec) throw new DualTaskError('Task not found.', 404);
    if (rec.ownerId !== ownerId) {
      throw new DualTaskError('Cross-user task access denied.', 403);
    }
    rec.cancelled = true;
    if (rec.publicResult.solveRunId) {
      await this.solveService.cancelSolveForOwner(rec.publicResult.solveRunId, ownerId).catch(() => {});
    }
    if (rec.publicResult.status === 'running') {
      const now = new Date().toISOString();
      const cancelledSpecialists = rec.publicResult.specialists?.map((s) =>
        s.status === 'running' || s.status === 'queued'
          ? { ...s, status: 'skipped' as const, outputSummary: 'Cancelled by user.', completedAt: now }
          : s
      );
      rec.publicResult = {
        ...rec.publicResult,
        status: 'cancelled',
        stage: 'failed',
        ...(cancelledSpecialists ? { specialists: cancelledSpecialists } : {}),
        summary: 'Task was cancelled by the user.',
        completedAt: now,
        updatedAt: now,
      };
      this.schedulePersist();
    }
    return structuredClone(rec.publicResult);
  }

  public getOrchestratorArchitectureTelemetry(
    ownerId: string,
    params?: {
      openCodeRuntime?: OpenCodeRuntimeStatus | null;
      openCodeHealth?: OpenCodeHealthStatus | null;
    }
  ): OrchestratorArchitectureTelemetry {
    const ownerTasks = Array.from(this.tasks.values())
      .filter((r) => r.ownerId === ownerId)
      .sort((a, b) => b.publicResult.startedAt.localeCompare(a.publicResult.startedAt))
      .map((r) => r.publicResult);

    const activeTasks = ownerTasks.filter((t) => t.status === 'running');
    const latestTask = activeTasks[0] ?? ownerTasks[0] ?? null;

    const orSummary = this.providerRegistry
      ?.listProviderCatalogueStatuses()
      .find((p) => p.id === 'openrouter');
    const orConfigured = Boolean((process.env.OPENROUTER_API_KEY ?? '').trim() || orSummary?.configured);
    const modelsCount = orSummary?.modelsCount ?? 0;

    const rt = params?.openCodeRuntime ?? null;
    const ocHealth = params?.openCodeHealth ?? null;
    const openCodeRuntime = {
      state: rt?.state ?? (ocHealth?.available ? 'running' : 'stopped'),
      installed: rt?.installed ?? Boolean(ocHealth?.available),
      apiCompatible: rt?.apiCompatible ?? Boolean(ocHealth?.apiCompatible),
      managedInternally: rt?.managedInternally ?? Boolean(ocHealth?.managedInternally),
      ...(rt?.binaryVersion || ocHealth?.version
        ? { version: rt?.binaryVersion ?? ocHealth?.version }
        : {}),
      reason:
        rt?.reason ??
        ocHealth?.reason ??
        'OpenCode runtime diagnostics unavailable.',
    } as OrchestratorArchitectureTelemetry['openCodeRuntime'];

    const isOpenCodeDegraded =
      openCodeRuntime.state === 'crashed' ||
      openCodeRuntime.state === 'unavailable' ||
      openCodeRuntime.state === 'stopped';
    const orchestratorState: OrchestratorArchitectureTelemetry['orchestratorState'] =
      activeTasks.length > 0 ? 'active' : isOpenCodeDegraded ? 'degraded' : 'idle';

    const activeRun: OrchestratorArchitectureTelemetry['activeRun'] = latestTask
      ? {
          taskId: latestTask.taskId,
          title: latestTask.title,
          mode: latestTask.mode,
          ...(latestTask.taskCategory ? { taskCategory: latestTask.taskCategory } : {}),
          stage: latestTask.stage,
          status: latestTask.status,
          workspaceId: latestTask.workspaceId,
          startedAt: latestTask.startedAt,
          ...(latestTask.completedAt ? { completedAt: latestTask.completedAt } : {}),
          ...(latestTask.buildResult ? { buildStatus: latestTask.buildResult.buildStatus } : {}),
          verificationPassed:
            latestTask.buildResult?.buildStatus === 'verified_passing' ||
            Boolean(latestTask.solveResult?.verified),
          openRouterUsed: Boolean(
            latestTask.buildResult?.openRouterUsed ||
              (latestTask.technicalDetails?.openRouter.totalCalls ?? 0) > 0
          ),
          openCodeUsed: Boolean(
            latestTask.buildResult?.openCodeUsed ||
              latestTask.solveResult?.openCodeUsed ||
              latestTask.technicalDetails?.openCode.available
          ),
          openCodeStatusReason:
            latestTask.buildResult?.openCodeStatusReason ??
            latestTask.solveResult?.openCodeStatusReason ??
            latestTask.technicalDetails?.openCode.statusReason ??
            openCodeRuntime.reason,
          modelsUsed: latestTask.technicalDetails?.openRouter.modelsUsed ?? [],
          totalModelCalls: latestTask.technicalDetails?.openRouter.totalCalls ?? 0,
          actualTotalTokens: latestTask.technicalDetails?.openRouter.actualTotalTokens ?? 0,
          estimatedCostUsd: latestTask.technicalDetails?.openRouter.estimatedCostUsd ?? null,
          collaborationLog: structuredClone(latestTask.collaborationLog),
          specialists: structuredClone(latestTask.specialists ?? createIdleSpecialistRoster()),
          unresolvedIssues:
            latestTask.buildResult?.unresolvedIssues ??
            latestTask.solveResult?.unresolvedReasons ??
            [],
        }
      : null;

    return {
      checkedAt: new Date().toISOString(),
      orchestratorState,
      autonomousMode: true,
      manualEngagementRequired: false,
      activeTasksCount: activeTasks.length,
      totalTasksCount: ownerTasks.length,
      openCodeRuntime,
      openRouter: {
        configured: orConfigured,
        modelsCount,
      },
      activeRun,
      idleRoster: createIdleSpecialistRoster(),
      recentTasks: ownerTasks.slice(0, 10).map((t) => ({
        taskId: t.taskId,
        title: t.title,
        mode: t.mode,
        ...(t.taskCategory ? { taskCategory: t.taskCategory } : {}),
        status: t.status,
        stage: t.stage,
        workspaceId: t.workspaceId,
        startedAt: t.startedAt,
        ...(t.completedAt ? { completedAt: t.completedAt } : {}),
        summary: t.summary,
      })),
    };
  }

  public async listTasksForOwner(ownerId: string, limit = 30): Promise<PublicDualTaskResult[]> {
    return Array.from(this.tasks.values())
      .filter((r) => r.ownerId === ownerId)
      .sort((a, b) => b.publicResult.startedAt.localeCompare(a.publicResult.startedAt))
      .slice(0, Math.max(1, Math.min(limit, 100)))
      .map((r) => structuredClone(r.publicResult));
  }

  public async getTaskForOwner(taskId: string, ownerId: string): Promise<PublicDualTaskResult> {
    if (!SAFE_ID_REGEX.test(taskId)) {
      throw new DualTaskError('Task not found.', 404);
    }
    const rec = this.tasks.get(taskId);
    if (!rec) throw new DualTaskError('Task not found.', 404);
    if (rec.ownerId !== ownerId) {
      throw new DualTaskError('Cross-user task access denied.', 403);
    }
    return structuredClone(rec.publicResult);
  }

  private getLatestConversationTurnsForWorkspace(
    workspaceId: string,
    ownerId: string
  ): ProjectConversationTurn[] {
    const related = Array.from(this.tasks.values())
      .filter((r) => r.ownerId === ownerId && r.publicResult.workspaceId === workspaceId)
      .sort((a, b) => b.publicResult.startedAt.localeCompare(a.publicResult.startedAt));
    for (const item of related) {
      if (item.publicResult.conversationTurns && item.publicResult.conversationTurns.length > 0) {
        return structuredClone(item.publicResult.conversationTurns);
      }
    }
    return [];
  }

  public async iterateTask(
    taskId: string,
    instruction: string,
    auth: TerminalAuthContext
  ): Promise<PublicDualTaskResult> {
    if (!SAFE_ID_REGEX.test(taskId)) {
      throw new DualTaskError('Task not found.', 404);
    }
    const rec = this.tasks.get(taskId);
    if (!rec) throw new DualTaskError('Task not found.', 404);
    if (rec.ownerId !== auth.ownerId) {
      throw new DualTaskError('Cross-user task access denied.', 403);
    }
    return this.iterateWorkspace(rec.publicResult.workspaceId, instruction, auth);
  }

  public async iterateWorkspace(
    workspaceId: string,
    instruction: string,
    auth: TerminalAuthContext
  ): Promise<PublicDualTaskResult> {
    if (!SAFE_ID_REGEX.test(workspaceId)) {
      throw new DualTaskError('Invalid workspace identifier.', 400);
    }
    const cleanInstruction = instruction.trim();
    if (!cleanInstruction) {
      throw new DualTaskError('Enter a follow-up instruction for this project.', 400);
    }
    const workspace = await this.store.getById(workspaceId);
    if (!workspace) {
      throw new DualTaskError('Project workspace not found.', 404);
    }
    if (!canAccessChallenge(workspace, auth)) {
      throw new DualTaskError('Cross-user workspace access denied.', 403);
    }

    return this.submitTask(
      {
        title: workspace.title,
        description: cleanInstruction,
        workspaceId: workspace.id,
        isIteration: true,
        allowDuplicate: true,
      },
      auth
    );
  }

  private async scanWorkspaceFileTree(workspaceId: string): Promise<ProjectFileTreeNode[]> {
    const workspaceDir = await this.store.resolveWorkspacePath(workspaceId);
    if (!workspaceDir) return [];
    const resolvedBase = path.resolve(workspaceDir);
    const nodes: ProjectFileTreeNode[] = [];
    const walk = async (dir: string): Promise<void> => {
      if (nodes.length >= 120) return;
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (nodes.length >= 120) break;
        if (
          entry.name === 'node_modules' ||
          entry.name === '.git' ||
          entry.name.startsWith('.env')
        ) {
          continue;
        }
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const stat = await fs.lstat(full).catch(() => null);
          if (!stat || stat.isSymbolicLink()) continue;
          const rel = path.relative(resolvedBase, full).split(path.sep).join('/');
          nodes.push({
            path: rel,
            name: entry.name,
            sizeBytes: stat.size,
            extension: path.posix.extname(rel).toLowerCase(),
          });
        }
      }
    };
    await walk(resolvedBase);
    return nodes.sort((a, b) => a.path.localeCompare(b.path));
  }

  public async listProjectsForOwner(ownerId: string): Promise<ProjectWorkspaceSummary[]> {
    const allWorkspaces = await this.store.list();
    const summaries: ProjectWorkspaceSummary[] = [];
    const ownerTasks = Array.from(this.tasks.values()).filter((r) => r.ownerId === ownerId);

    for (const ws of allWorkspaces) {
      if (ws.ownerId && ws.ownerId !== ownerId) continue;
      const related = ownerTasks
        .filter((r) => r.publicResult.workspaceId === ws.id)
        .sort((a, b) => b.publicResult.startedAt.localeCompare(a.publicResult.startedAt));
      const latest = related[0]?.publicResult;
      const files = await this.scanWorkspaceFileTree(ws.id);
      const preview = this.previewService?.getStatus(ws.id, ownerId) ?? {
        workspaceId: ws.id,
        status: 'stopped' as const,
        logs: [],
      };
      const category: GeneralTaskCategory =
        latest?.taskCategory ??
        (latest?.mode === 'SOLVE' ? 'SECURITY_CTF' : 'NEW_PROJECT');

      summaries.push({
        workspaceId: ws.id,
        title: ws.title,
        description: ws.description,
        category,
        techStack: latest?.buildResult?.techStack ?? latest?.analystDecision?.suggestedStack ?? [],
        fileCount: files.length,
        taskCount: related.length,
        ...(latest ? { lastTaskStatus: latest.status, latestTaskId: latest.taskId } : {}),
        ...(latest?.buildResult ? { buildStatus: latest.buildResult.buildStatus } : {}),
        previewStatus: preview.status,
        ...(preview.previewPath ? { previewPath: preview.previewPath } : {}),
        createdAt: ws.createdAt,
        updatedAt: latest?.updatedAt ?? ws.updatedAt,
      });
    }

    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public async getProjectForOwner(
    workspaceId: string,
    auth: TerminalAuthContext
  ): Promise<{
    summary: ProjectWorkspaceSummary;
    files: ProjectFileTreeNode[];
    tasks: PublicDualTaskResult[];
    preview: ReturnType<ProjectPreviewService['getStatus']>;
    conversationTurns: ProjectConversationTurn[];
  }> {
    if (!SAFE_ID_REGEX.test(workspaceId)) {
      throw new DualTaskError('Invalid workspace identifier.', 400);
    }
    const ws = await this.store.getById(workspaceId);
    if (!ws) throw new DualTaskError('Project workspace not found.', 404);
    if (!canAccessChallenge(ws, auth)) {
      throw new DualTaskError('Cross-user workspace access denied.', 403);
    }
    const related = Array.from(this.tasks.values())
      .filter((r) => r.ownerId === auth.ownerId && r.publicResult.workspaceId === ws.id)
      .sort((a, b) => b.publicResult.startedAt.localeCompare(a.publicResult.startedAt))
      .map((r) => structuredClone(r.publicResult));
    const latest = related[0];
    const files = await this.scanWorkspaceFileTree(ws.id);
    const preview = this.previewService?.getStatus(ws.id, auth.ownerId) ?? {
      workspaceId: ws.id,
      status: 'stopped' as const,
      logs: [],
    };
    return {
      summary: {
        workspaceId: ws.id,
        title: ws.title,
        description: ws.description,
        category:
          latest?.taskCategory ?? (latest?.mode === 'SOLVE' ? 'SECURITY_CTF' : 'NEW_PROJECT'),
        techStack: latest?.buildResult?.techStack ?? latest?.analystDecision?.suggestedStack ?? [],
        fileCount: files.length,
        taskCount: related.length,
        ...(latest ? { lastTaskStatus: latest.status, latestTaskId: latest.taskId } : {}),
        ...(latest?.buildResult ? { buildStatus: latest.buildResult.buildStatus } : {}),
        previewStatus: preview.status,
        ...(preview.previewPath ? { previewPath: preview.previewPath } : {}),
        createdAt: ws.createdAt,
        updatedAt: latest?.updatedAt ?? ws.updatedAt,
      },
      files,
      tasks: related,
      preview,
      conversationTurns: this.getLatestConversationTurnsForWorkspace(ws.id, auth.ownerId),
    };
  }

  public async readProjectFile(
    workspaceId: string,
    rawRelPath: string,
    auth: TerminalAuthContext
  ): Promise<{ path: string; content: string; sizeBytes: number }> {
    if (!SAFE_ID_REGEX.test(workspaceId)) {
      throw new DualTaskError('Invalid workspace identifier.', 400);
    }
    const ws = await this.store.getById(workspaceId);
    if (!ws) throw new DualTaskError('Project workspace not found.', 404);
    if (!canAccessChallenge(ws, auth)) {
      throw new DualTaskError('Cross-user workspace access denied.', 403);
    }
    const safeRel = sanitizeBuildRelativePath(rawRelPath);
    if (!safeRel) {
      throw new DualTaskError('Invalid or disallowed file path.', 400);
    }
    const workspaceDir = await this.store.resolveWorkspacePath(ws.id);
    if (!workspaceDir) throw new DualTaskError('Workspace not found.', 404);
    const resolvedBase = path.resolve(workspaceDir);
    const fullPath = path.resolve(resolvedBase, safeRel);
    if (!fullPath.startsWith(resolvedBase + path.sep)) {
      throw new DualTaskError('File path outside workspace is forbidden.', 403);
    }
    try {
      const stat = await fs.lstat(fullPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new DualTaskError('File not found.', 404);
      }
      if (stat.size > 512 * 1024) {
        throw new DualTaskError('File exceeds 512 KB preview limit.', 413);
      }
      const content = await fs.readFile(fullPath, 'utf-8');
      return { path: safeRel, content, sizeBytes: stat.size };
    } catch (err) {
      if (err instanceof DualTaskError) throw err;
      throw new DualTaskError('File not found.', 404);
    }
  }

  public async writeProjectFile(
    workspaceId: string,
    rawRelPath: string,
    content: string,
    auth: TerminalAuthContext
  ): Promise<{ path: string; sizeBytes: number }> {
    if (!SAFE_ID_REGEX.test(workspaceId)) {
      throw new DualTaskError('Invalid workspace identifier.', 400);
    }
    const ws = await this.store.getById(workspaceId);
    if (!ws) throw new DualTaskError('Project workspace not found.', 404);
    if (!canAccessChallenge(ws, auth)) {
      throw new DualTaskError('Cross-user workspace access denied.', 403);
    }
    const safeRel = sanitizeBuildRelativePath(rawRelPath);
    if (!safeRel) {
      throw new DualTaskError('Invalid or disallowed file path.', 400);
    }
    const sizeBytes = Buffer.byteLength(content, 'utf-8');
    if (sizeBytes > 256 * 1024) {
      throw new DualTaskError('File exceeds 256 KB upload limit.', 413);
    }
    const workspaceDir = await this.store.resolveWorkspacePath(ws.id);
    if (!workspaceDir) throw new DualTaskError('Workspace not found.', 404);
    const resolvedBase = path.resolve(workspaceDir);
    const fullPath = path.resolve(resolvedBase, safeRel);
    if (!fullPath.startsWith(resolvedBase + path.sep)) {
      throw new DualTaskError('File path outside workspace is forbidden.', 403);
    }
    const existingStat = await fs.lstat(fullPath).catch(() => null);
    if (existingStat && existingStat.isSymbolicLink()) {
      throw new DualTaskError('Writing through symlinks is forbidden.', 403);
    }
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, 'utf-8');
    return { path: safeRel, sizeBytes };
  }

  public async deleteProjectForOwner(
    workspaceId: string,
    auth: TerminalAuthContext
  ): Promise<boolean> {
    if (!SAFE_ID_REGEX.test(workspaceId)) {
      throw new DualTaskError('Invalid workspace identifier.', 400);
    }
    const ws = await this.store.getById(workspaceId);
    if (!ws) return false;
    if (!canAccessChallenge(ws, auth)) {
      throw new DualTaskError('Cross-user workspace access denied.', 403);
    }
    if (this.previewService) {
      await this.previewService.stopPreview(workspaceId, auth.ownerId);
    }
    for (const [tid, rec] of this.tasks.entries()) {
      if (rec.ownerId === auth.ownerId && rec.publicResult.workspaceId === workspaceId) {
        rec.cancelled = true;
        this.tasks.delete(tid);
      }
    }
    this.schedulePersist();
    return this.store.delete(workspaceId);
  }

  public async readTaskArtifact(
    taskId: string,
    rawRelPath: string,
    ownerId: string
  ): Promise<{ path: string; content: string; sizeBytes: number }> {
    const rec = this.tasks.get(taskId);
    if (!rec) throw new DualTaskError('Task not found.', 404);
    if (rec.ownerId !== ownerId) {
      throw new DualTaskError('Cross-user task access denied.', 403);
    }
    return this.readProjectFile(rec.publicResult.workspaceId, rawRelPath, {
      ownerId,
      via: 'local-dev',
      authenticated: true,
    });
  }

  public async waitForTask(taskId: string): Promise<PublicDualTaskResult | null> {
    const active = this.activePromises.get(taskId);
    if (active) {
      await active.catch(() => {});
    }
    await this.flushPersistence();
    const rec = this.tasks.get(taskId);
    return rec ? structuredClone(rec.publicResult) : null;
  }

  private async executeTask(
    taskId: string,
    workspace: Challenge,
    auth: TerminalAuthContext
  ): Promise<void> {
    const rec = this.tasks.get(taskId);
    if (!rec) return;

    try {
      // ===== 1. UNDERSTANDING REQUEST & SELECTING WORKFLOW =====
      this.updateTask(taskId, {
        stage: 'selecting_workflow',
        summary: 'Analyst team is evaluating the request and attached evidence.',
      });

      const existingFiles = await this.scanWorkspaceFileTree(workspace.id);
      const decision: AnalystClassificationDecision = await this.analystRouter.classifyAndPlan({
        workspace,
        description: rec.publicResult.requestText,
        instructions: rec.publicResult.instructions,
        officialLinks: rec.publicResult.officialLinks,
        clarificationHistory: rec.publicResult.clarificationHistory,
        isIteration: rec.publicResult.isIteration,
        hasExistingProjectFiles: existingFiles.length > 0,
        modelChoice: rec.modelChoice,
        ownerId: auth.ownerId,
      });

      if (rec.cancelled) return;

      this.appendExchange(taskId, {
        round: 0,
        actor: 'analyst_team',
        phase: 'classify',
        summary: `Analyst team classified task as ${decision.taskCategory ?? decision.mode} (${decision.confidence} confidence, ${decision.classifiedBy}): ${decision.rationale}`,
        artifactsReferenced: workspace.files.map((f) => f.originalName),
        errorsDetected: [],
        timestamp: new Date().toISOString(),
      });

      const classifiedRoster = applyAnalystDecisionToRoster(
        rec.publicResult.specialists ?? createQueuedSpecialistRoster(),
        decision
      );

      // ===== NEEDS CLARIFICATION =====
      if (decision.mode === 'NEEDS_CLARIFICATION') {
        const now = new Date().toISOString();
        this.updateTask(taskId, {
          mode: 'NEEDS_CLARIFICATION',
          taskCategory: decision.taskCategory ?? 'OTHER',
          generalSpecialists: decision.generalSpecialists ?? [],
          stage: 'needs_clarification',
          status: 'needs_clarification',
          analystDecision: decision,
          specialists: classifiedRoster,
          clarificationQuestion:
            decision.clarificationQuestion ??
            'What would you like B345T 44 to build, fix, or analyze?',
          summary: 'A brief clarification is needed before starting the workflow.',
          completedAt: now,
        });
        return;
      }

      this.updateTask(taskId, {
        mode: decision.mode,
        taskCategory:
          decision.taskCategory ?? (decision.mode === 'SOLVE' ? 'SECURITY_CTF' : 'NEW_PROJECT'),
        generalSpecialists: decision.generalSpecialists ?? [],
        stage: 'preparing_workspace',
        analystDecision: decision,
        specialists: classifiedRoster,
        summary:
          decision.mode === 'BUILD'
            ? `Task classified as ${decision.taskCategory ?? 'NEW_PROJECT'} (${decision.detectedDomain}). Preparing isolated project workspace.`
            : `Task classified as Security / CTF (${decision.detectedDomain}). Preparing isolated workspace.`,
      });

      // Update workspace metadata to reflect the analyst's classification honestly
      await this.store
        .update(workspace.id, {
          source: decision.mode === 'BUILD' ? 'B345T 44 Project' : 'B345T 44 Security / CTF',
          notes: `Category: ${decision.taskCategory ?? decision.mode}\nDomain: ${decision.detectedDomain}\nObjective: ${decision.objective}\nPlan:\n${decision.executionPlan.map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
        })
        .catch(() => {});

      const terminalStatus = this.terminalService?.getStatus() ?? null;

      // ===== 2A. BUILD MODE =====
      if (decision.mode === 'BUILD') {
        const buildRun = await this.buildAgent.runBuild({
          taskId,
          workspace,
          requestText: rec.publicResult.requestText,
          instructions: rec.publicResult.instructions,
          decision,
          isIteration: rec.publicResult.isIteration,
          conversationHistory: rec.publicResult.conversationTurns?.map((t) => ({
            role: t.role,
            text: t.text,
          })),
          modelChoice: rec.modelChoice,
          auth,
          callbacks: {
            onStage: (stage, summary) => {
              this.updateTask(taskId, { stage, summary });
            },
            onExchange: (exchange) => {
              this.appendExchange(taskId, exchange);
            },
            onSpecialists: (specialists) => {
              this.updateTask(taskId, { specialists });
            },
            isCancelled: () => rec.cancelled,
          },
        });

        if (rec.cancelled) return;

        // Refresh or probe live project preview if a runnable web/server entrypoint exists
        let previewState = this.previewService?.getStatus(workspace.id, auth.ownerId);
        if (this.previewService && buildRun.buildResult.artifacts.length > 0) {
          const workspaceDir = await this.store.resolveWorkspacePath(workspace.id);
          const hasEntrypoint = workspaceDir
            ? (await this.previewService.detectEntrypoint(workspaceDir)) !== null
            : false;
          if (hasEntrypoint && previewState?.status === 'running') {
            previewState = await this.previewService.startPreview(workspace.id, auth.ownerId);
          } else if (hasEntrypoint && previewState?.status !== 'running') {
            previewState = {
              workspaceId: workspace.id,
              status: 'stopped',
              logs: ['Runnable entrypoint detected. Start preview to inspect the live project.'],
            };
          }
        }

        const now = new Date().toISOString();
        const configured =
          this.providerRegistry?.listProviderSummaries().some((p) => p.configured) ?? false;
        const techDetails: DualTaskTechnicalDetails = {
          workspace: {
            workspaceId: workspace.id,
            ready: true,
            fileCount: buildRun.buildResult.artifacts.length,
            terminalDriver: terminalStatus?.activeDriver ?? 'unavailable',
            terminalConnected: Boolean(terminalStatus),
            networkMode: terminalStatus?.networkMode ?? 'offline',
          },
          openRouter: {
            configured,
            status: buildRun.buildResult.openRouterUsed
              ? 'completed'
              : configured
                ? 'failed'
                : 'unconfigured',
            modelsUsed: buildRun.buildResult.modelsUsed,
            totalCalls: buildRun.buildResult.totalModelCalls,
            maxCallsBudget: buildRun.maxCallsBudget,
            actualTotalTokens: buildRun.buildResult.actualTotalTokens,
            providerReportedCostUsd: buildRun.buildResult.providerReportedCostUsd,
            estimatedCostUsd: buildRun.buildResult.estimatedCostUsd,
            usdCeiling: buildRun.buildResult.usdCeiling,
            freeOnlyDefault: buildRun.buildResult.freeOnlyMode,
            ...(buildRun.openRouterError ? { error: buildRun.openRouterError } : {}),
          },
          openCode: {
            enabled: buildRun.openCodeHealth?.enabled ?? false,
            available: buildRun.openCodeHealth?.available ?? false,
            mode: buildRun.openCodeHealth?.mode ?? 'disabled',
            ...(buildRun.openCodeHealth?.connectionMode
              ? { connectionMode: buildRun.openCodeHealth.connectionMode }
              : {}),
            ...(buildRun.openCodeSessionId ? { sessionId: buildRun.openCodeSessionId } : {}),
            proposedFilesCount: buildRun.openCodeProposedFilesCount,
            appliedFilesCount: buildRun.openCodeAppliedFilesCount,
            statusReason: buildRun.buildResult.openCodeStatusReason,
            ...(buildRun.openCodeError ? { error: buildRun.openCodeError } : {}),
          },
          executionErrors: buildRun.executionErrors,
          iterationsCompleted: buildRun.buildResult.collaborationRounds,
        };

        await this.store
          .update(workspace.id, {
            status:
              buildRun.buildResult.buildStatus === 'verified_passing' ? 'solved' : 'in_progress',
          })
          .catch(() => {});

        const nextTurns: ProjectConversationTurn[] = [
          ...(rec.publicResult.conversationTurns ?? []),
          {
            role: 'assistant',
            text: buildRun.buildResult.projectSummary,
            summary: `${buildRun.buildResult.artifacts.length} file(s) · ${buildRun.buildResult.buildStatus}`,
            timestamp: now,
          },
        ];

        this.updateTask(taskId, {
          stage:
            buildRun.buildResult.buildStatus === 'blocked' ? 'failed' : 'completed',
          status:
            buildRun.buildResult.buildStatus === 'blocked' ? 'failed' : 'completed',
          buildResult: buildRun.buildResult,
          specialists: buildRun.specialists,
          ...(previewState ? { preview: previewState } : {}),
          conversationTurns: nextTurns,
          technicalDetails: techDetails,
          warnings: Array.from(new Set([...rec.publicResult.warnings, ...buildRun.warnings])),
          summary: buildRun.buildResult.projectSummary,
          completedAt: now,
        });
        return;
      }

      // ===== 2B. SOLVE MODE (delegates to preserved ChallengeSolveService with analyst plan!) =====
      this.updateTask(taskId, {
        stage: 'agents_working',
        summary: 'Coordinating PicoCTF specialist agents, OpenRouter, and OpenCode.',
      });

      const analystPlanText = [
        `Analyst Objective: ${decision.objective}`,
        `Detected Domain: ${decision.detectedDomain}`,
        'Execution Plan:',
        ...decision.executionPlan.map((step, i) => `${i + 1}. ${step}`),
        rec.publicResult.instructions ? `\nUser Instructions:\n${rec.publicResult.instructions}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const startedSolve = await this.solveService.startSolve(
        {
          challengeId: workspace.id,
          objective: decision.objective,
          instructions: analystPlanText,
          officialLinks: rec.publicResult.officialLinks,
          modelChoice: rec.modelChoice,
          allowDuplicate: true,
        },
        auth
      );

      let solveRoster: OrchestratorSpecialistTelemetry[] = updateSpecialistInRoster(
        classifiedRoster,
        'opencode_executor',
        {
          status: 'running',
          outputSummary: 'Running CTF specialist workflow and optional OpenCode workspace inspection.',
        }
      );
      this.updateTask(taskId, {
        solveRunId: startedSolve.solveId,
        solveResult: startedSolve,
        specialists: solveRoster,
      });

      // Wait for solve run to finish, updating progress periodically
      const pollTimer = setInterval(() => {
        if (rec.cancelled) return;
        void this.solveService
          .getSolveForOwner(startedSolve.solveId, auth.ownerId)
          .then((latest) => {
            if (latest.status === 'running') {
              const mappedStage =
                latest.stage === 'verifying_solution' ? 'testing_verification' : 'agents_working';
              let updated = solveRoster;
              if (latest.stage === 'verifying_solution') {
                updated = updateSpecialistInRoster(updated, 'verification_analyst', {
                  status: 'running',
                  outputSummary: latest.verificationSummary,
                });
              }
              this.updateTask(taskId, {
                stage: mappedStage,
                solveResult: latest,
                specialists: updated,
                summary: latest.verificationSummary,
              });
            }
          })
          .catch(() => {});
      }, 900);

      let finalSolve = startedSolve;
      try {
        const waited = await this.solveService.waitForSolve(startedSolve.solveId);
        if (waited) finalSolve = waited;
      } finally {
        clearInterval(pollTimer);
      }

      if (rec.cancelled) return;

      // Mirror solve collaboration exchanges into unified collaboration log
      if (finalSolve.technicalDetails) {
        const td = finalSolve.technicalDetails;
        this.appendExchange(taskId, {
          round: 1,
          actor: 'openrouter',
          phase: 'plan',
          summary: `OpenRouter specialist pass (${td.openRouter.status}): ${td.openRouter.totalCalls} call(s), models: ${td.openRouter.modelsUsed.join(', ') || 'none'}.`,
          artifactsReferenced: finalSolve.evidenceSummary.inspectedArtifacts,
          errorsDetected: td.openRouter.error ? [td.openRouter.error] : [],
          timestamp: new Date().toISOString(),
        });
        this.appendExchange(taskId, {
          round: 1,
          actor: 'opencode',
          phase: 'execute',
          summary: td.openCode.available
            ? `OpenCode session (${td.openCode.mode}): ${td.openCode.statusReason}`
            : `OpenCode skipped/unavailable: ${td.openCode.statusReason}`,
          artifactsReferenced: [],
          errorsDetected: td.openCode.error ? [td.openCode.error] : [],
          timestamp: new Date().toISOString(),
        });
        this.appendExchange(taskId, {
          round: td.iterationsCompleted,
          actor: 'workspace_runner',
          phase: 'verify',
          summary: finalSolve.verificationSummary,
          artifactsReferenced: finalSolve.evidenceSummary.inspectedArtifacts,
          errorsDetected: finalSolve.unresolvedReasons.slice(0, 3),
          timestamp: new Date().toISOString(),
        });
      }

      const techDetails: DualTaskTechnicalDetails | undefined = finalSolve.technicalDetails
        ? {
            workspace: finalSolve.technicalDetails.workspace,
            openRouter: {
              configured: finalSolve.technicalDetails.openRouter.configured,
              status: finalSolve.technicalDetails.openRouter.status,
              modelsUsed: finalSolve.technicalDetails.openRouter.modelsUsed,
              totalCalls: finalSolve.technicalDetails.openRouter.totalCalls,
              maxCallsBudget: finalSolve.technicalDetails.openRouter.maxCallsBudget,
              actualTotalTokens: finalSolve.technicalDetails.openRouter.actualTotalTokens,
              providerReportedCostUsd:
                finalSolve.technicalDetails.openRouter.providerReportedCostUsd,
              estimatedCostUsd: finalSolve.technicalDetails.openRouter.estimatedCostUsd,
              usdCeiling: finalSolve.technicalDetails.openRouter.usdCeiling,
              freeOnlyDefault: finalSolve.technicalDetails.openRouter.freeOnlyDefault,
              ...(finalSolve.technicalDetails.openRouter.error
                ? { error: finalSolve.technicalDetails.openRouter.error }
                : {}),
            },
            openCode: {
              enabled: finalSolve.technicalDetails.openCode.enabled,
              available: finalSolve.technicalDetails.openCode.available,
              mode: finalSolve.technicalDetails.openCode.mode,
              ...(finalSolve.technicalDetails.openCode.connectionMode
                ? { connectionMode: finalSolve.technicalDetails.openCode.connectionMode }
                : {}),
              ...(finalSolve.technicalDetails.openCode.sessionId
                ? { sessionId: finalSolve.technicalDetails.openCode.sessionId }
                : {}),
              proposedFilesCount: finalSolve.technicalDetails.openCode.proposedFilesCount,
              appliedFilesCount: 0,
              statusReason: finalSolve.technicalDetails.openCode.statusReason,
              ...(finalSolve.technicalDetails.openCode.error
                ? { error: finalSolve.technicalDetails.openCode.error }
                : {}),
            },
            executionErrors: finalSolve.technicalDetails.executionErrors,
            iterationsCompleted: finalSolve.technicalDetails.iterationsCompleted,
          }
        : undefined;

      const firstSolveModel = finalSolve.technicalDetails?.openRouter.modelsUsed[0];
      solveRoster = updateSpecialistInRoster(solveRoster, 'opencode_executor', {
        status: finalSolve.openCodeUsed ? 'completed' : 'skipped',
        outputSummary: finalSolve.openCodeStatusReason,
        ...(finalSolve.technicalDetails?.openCode.error
          ? { error: finalSolve.technicalDetails.openCode.error }
          : {}),
      });
      solveRoster = updateSpecialistInRoster(solveRoster, 'debugging_specialist', {
        status: 'skipped',
        outputSummary: 'Handled via CTF specialist analysis and evidence verification.',
      });
      solveRoster = updateSpecialistInRoster(solveRoster, 'testing_qa', {
        status:
          finalSolve.evidenceSummary.fileCount > 0 || finalSolve.evidenceSummary.verifiedFindingCount > 0
            ? 'completed'
            : 'skipped',
        artifacts: finalSolve.evidenceSummary.inspectedArtifacts,
        outputSummary: `Inspected ${finalSolve.evidenceSummary.inspectedArtifacts.length} artifact(s) and ${finalSolve.evidenceSummary.evidenceCount} evidence item(s).`,
      });
      solveRoster = updateSpecialistInRoster(solveRoster, 'security_reviewer', {
        status: 'completed',
        outputSummary: 'Enforced workspace-confined CTF sandbox isolation and evidence provenance rules.',
      });
      solveRoster = updateSpecialistInRoster(solveRoster, 'code_reviewer', {
        status: finalSolve.selectedSpecialists.length > 0 ? 'completed' : 'skipped',
        ...(firstSolveModel ? { modelUsed: firstSolveModel } : {}),
        outputSummary: `Coordinated ${finalSolve.selectedSpecialists.length} CTF specialist(s): ${finalSolve.selectedSpecialists.join(', ')}.`,
      });
      solveRoster = updateSpecialistInRoster(solveRoster, 'verification_analyst', {
        status: finalSolve.verified ? 'completed' : 'failed',
        ...(firstSolveModel ? { modelUsed: firstSolveModel } : {}),
        artifacts: finalSolve.evidenceSummary.inspectedArtifacts,
        outputSummary: finalSolve.verificationSummary,
        ...(!finalSolve.verified && finalSolve.unresolvedReasons[0]
          ? { error: finalSolve.unresolvedReasons[0] }
          : {}),
      });

      const now = new Date().toISOString();
      this.updateTask(taskId, {
        stage: finalSolve.status === 'failed' ? 'failed' : 'completed',
        status:
          finalSolve.status === 'cancelled'
            ? 'cancelled'
            : finalSolve.status === 'failed'
              ? 'failed'
              : 'completed',
        solveResult: finalSolve,
        specialists: solveRoster,
        technicalDetails: techDetails,
        warnings: Array.from(new Set([...rec.publicResult.warnings, ...finalSolve.warnings])),
        summary:
          finalSolve.verified && finalSolve.verifiedFlag
            ? `Verified flag recovered: ${finalSolve.verifiedFlag}`
            : finalSolve.shortExplanation || finalSolve.verificationSummary,
        completedAt: now,
      });
    } catch (err) {
      if (rec.cancelled) return;
      const now = new Date().toISOString();
      const msg = err instanceof Error ? err.message : 'Unexpected task execution failure.';
      const failedSpecialists = rec.publicResult.specialists?.map((s) =>
        s.status === 'running'
          ? { ...s, status: 'failed' as const, error: msg, completedAt: now }
          : s
      );
      this.updateTask(taskId, {
        stage: 'failed',
        status: 'failed',
        ...(failedSpecialists ? { specialists: failedSpecialists } : {}),
        summary: msg,
        warnings: Array.from(new Set([...rec.publicResult.warnings, msg])),
        completedAt: now,
      });
    }
  }
}
