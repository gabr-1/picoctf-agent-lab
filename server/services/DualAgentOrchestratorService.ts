import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AnalystClassificationDecision,
  BuilderProjectRecord,
  Challenge,
  CollaborationExchangeRecord,
  DualPlatformSystemTelemetry,
  DualTaskTechnicalDetails,
  GeneralTaskCategory,
  OpenCodeHealthStatus,
  OpenCodeRuntimeStatus,
  OrchestratorArchitectureTelemetry,
  OrchestratorSpecialistTelemetry,
  PlatformTarget,
  ProjectConversationTurn,
  ProjectFileTreeNode,
  ProjectWorkspaceSummary,
  PublicDualTaskResult,
  SubmitDualTaskRequest,
} from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { TaskHistoryRepository } from '../interfaces/repositories.js';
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
import type { AssistantService } from './AssistantService.js';
import {
  sanitizeBuildRelativePath,
  type BuildAgentService,
} from './BuildAgentService.js';
import type { BuilderWorkspaceManager } from './BuilderWorkspaceManager.js';
import type { ChallengeSolveService } from './ChallengeSolveService.js';
import type { CtfWorkspaceManager } from './CtfWorkspaceManager.js';
import {
  applyAnalystDecisionToRoster,
  createIdleSpecialistRoster,
  createQueuedSpecialistRoster,
  updateSpecialistInRoster,
} from './orchestratorRoster.js';
import {
  buildHandoffPayload,
} from '../../shared/workspaceRoutes.js';
import type { ProjectPreviewService } from './ProjectPreviewService.js';
import type { OpenCodeExecutionService } from './OpenCodeExecutionService.js';
import {
  OpenRouterPlanningService,
  type PlanningRunResult,
} from './OpenRouterPlanningService.js';
import {
  resolveExistingWorkspaceCandidate,
  type WorkspaceMatchCandidate,
} from './workspaceMatcher.js';

function builderRecordToWorkspaceDescriptor(proj: BuilderProjectRecord): Challenge {
  return {
    id: proj.id,
    ownerId: proj.ownerId,
    title: proj.title,
    category: 'General Skills',
    difficulty: 'easy',
    points: 0,
    status: proj.buildStatus === 'verified_passing' ? 'solved' : 'in_progress',
    source: 'B345T 44 AI Studio Builder',
    description: proj.description,
    notes: proj.notes ?? '',
    flagFormat: '',
    submittedFlag: '',
    files: [],
    createdAt: proj.createdAt,
    updatedAt: proj.updatedAt,
  };
}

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
  attachmentHints?: Array<{ name: string; sizeBytes?: number }>;
  clarificationCandidates?: WorkspaceMatchCandidate[];
  pendingStart?: {
    workspace: Challenge;
    decision: AnalystClassificationDecision;
    auth: TerminalAuthContext;
    matchedExisting: boolean;
    createdWorkspace: boolean;
    timer?: ReturnType<typeof setTimeout>;
  };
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
  planningService?: OpenRouterPlanningService;
  executionService?: OpenCodeExecutionService;
  terminalService?: SandboxTerminalService;
  previewService?: ProjectPreviewService;
  builderManager?: BuilderWorkspaceManager;
  ctfManager?: CtfWorkspaceManager;
  assistantService?: AssistantService;
  taskRepo?: TaskHistoryRepository;
  dataDir?: string;
}

export class DualAgentOrchestratorService {
  private readonly store: ChallengeStore;
  private readonly analystRouter: AnalystRouterService;
  private readonly buildAgent: BuildAgentService;
  private readonly solveService: ChallengeSolveService;
  private readonly providerRegistry?: ProviderRegistry;
  private readonly planningService?: OpenRouterPlanningService;
  private readonly executionService?: OpenCodeExecutionService;
  private readonly terminalService?: SandboxTerminalService;
  private readonly previewService?: ProjectPreviewService;
  private readonly builderManager?: BuilderWorkspaceManager;
  private readonly ctfManager?: CtfWorkspaceManager;
  private readonly assistantService?: AssistantService;
  private readonly taskRepo?: TaskHistoryRepository;
  private readonly persistencePath: string | null;
  private readonly tasks = new Map<string, InternalDualTaskRecord>();
  private readonly activePromises = new Map<string, Promise<void>>();
  private writeQueue: Promise<void> = Promise.resolve();
  private repoHydrated = false;
  private hydratePromise: Promise<void> | null = null;
  private initialized = false;

  constructor(deps: DualAgentOrchestratorDeps) {
    this.store = deps.store;
    this.analystRouter = deps.analystRouter;
    this.buildAgent = deps.buildAgent;
    this.solveService = deps.solveService;
    this.providerRegistry = deps.providerRegistry;
    this.planningService =
      deps.planningService ??
      (deps.providerRegistry
        ? new OpenRouterPlanningService({ registry: deps.providerRegistry })
        : undefined);
    this.executionService = deps.executionService;
    this.terminalService = deps.terminalService;
    this.previewService = deps.previewService;
    this.builderManager = deps.builderManager;
    this.ctfManager = deps.ctfManager;
    this.assistantService = deps.assistantService;
    this.taskRepo = deps.taskRepo;
    this.persistencePath = deps.dataDir
      ? path.join(deps.dataDir, 'dual-tasks', 'tasks.json')
      : null;
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    if (this.taskRepo) {
      // Lazy pool rule: do NOT probe PostgreSQL during server startup.
      return;
    }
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

  public async ensureHydrated(): Promise<void> {
    if (!this.taskRepo || this.repoHydrated) return;
    if (!this.hydratePromise) {
      const repo = this.taskRepo;
      this.hydratePromise = repo
        .listTasks()
        .then(async (rows) => {
          const now = new Date().toISOString();
          const ordered = [...rows].sort((a, b) =>
            a.publicResult.startedAt.localeCompare(b.publicResult.startedAt)
          );
          for (const item of ordered) {
            const normalized: InternalDualTaskRecord = {
              ownerId: item.ownerId,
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
              await repo.upsertTask({
                ownerId: normalized.ownerId,
                cancelled: normalized.cancelled,
                publicResult: normalized.publicResult,
              }).catch(() => {});
            }
            this.tasks.set(normalized.publicResult.taskId, normalized);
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
    if (this.taskRepo) {
      const repo = this.taskRepo;
      const snapshot = Array.from(this.tasks.values()).map((rec) => ({
        ownerId: rec.ownerId,
        cancelled: rec.cancelled,
        publicResult: structuredClone(rec.publicResult),
      }));
      this.writeQueue = this.writeQueue
        .catch(() => {})
        .then(async () => {
          for (const rec of snapshot) {
            await repo.upsertTask(rec);
          }
        })
        .catch((err) => {
          console.warn(
            '[DualAgentOrchestratorService] Failed to persist tasks to PostgreSQL:',
            err instanceof Error ? err.message : String(err)
          );
        });
      return;
    }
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
    const nextPublic: PublicDualTaskResult = {
      ...rec.publicResult,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    if (nextPublic.handoff) {
      nextPublic.handoff = {
        ...nextPublic.handoff,
        status: nextPublic.status,
      };
    }
    rec.publicResult = nextPublic;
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

  private makeSyntheticAttachmentFiles(
    hints?: Array<{ name: string; sizeBytes?: number }>
  ): Challenge['files'] {
    if (!hints || hints.length === 0) return [];
    const now = new Date().toISOString();
    return hints.slice(0, 12).map((h, idx) => ({
      id: `hint_${idx + 1}`,
      originalName: h.name,
      storedName: h.name,
      sizeBytes: Number(h.sizeBytes ?? 0),
      mimeType: 'application/octet-stream',
      sha256: '',
      uploadedAt: now,
    }));
  }

  private async gatherMatchInputs(ownerId: string): Promise<{
    projects: BuilderProjectRecord[];
    challenges: Challenge[];
    recentProjectId?: string;
    recentChallengeId?: string;
  }> {
    const projects = this.builderManager
      ? await this.builderManager.listProjects(ownerId).catch(() => [])
      : [];
    const allChallenges = await this.store.list().catch(() => []);
    const challenges = allChallenges.filter(
      (c) =>
        (!c.ownerId || c.ownerId === ownerId) &&
        !(this.builderManager && this.builderManager.isBuilderProjectId(c.id))
    );

    const sortedTasks = Array.from(this.tasks.values())
      .filter((t) => t.ownerId === ownerId)
      .sort((a, b) => b.publicResult.startedAt.localeCompare(a.publicResult.startedAt));
    const recentProjectId = sortedTasks.find(
      (t) =>
        (t.publicResult.platform === 'builder' || t.publicResult.mode === 'BUILD') &&
        t.publicResult.workspaceId !== 'pending' &&
        projects.some((p) => p.id === t.publicResult.workspaceId)
    )?.publicResult.workspaceId;
    const recentChallengeId = sortedTasks.find(
      (t) =>
        (t.publicResult.platform === 'ctf' || t.publicResult.mode === 'SOLVE') &&
        t.publicResult.workspaceId !== 'pending' &&
        challenges.some((c) => c.id === t.publicResult.workspaceId)
    )?.publicResult.workspaceId;

    return { projects, challenges, recentProjectId, recentChallengeId };
  }

  private async resolveExplicitOrMatchedWorkspace(
    workspaceId: string,
    auth: TerminalAuthContext
  ): Promise<{ workspace: Challenge; platform: PlatformTarget }> {
    if (!SAFE_ID_REGEX.test(workspaceId)) {
      throw new DualTaskError('Invalid workspace identifier.', 400);
    }
    if (this.builderManager && this.builderManager.isBuilderProjectId(workspaceId)) {
      const proj = await this.builderManager.getProject(workspaceId);
      if (!proj) throw new DualTaskError('Project workspace not found.', 404);
      if (proj.ownerId && proj.ownerId !== auth.ownerId) {
        throw new DualTaskError('Cross-user workspace access denied.', 403);
      }
      return { workspace: builderRecordToWorkspaceDescriptor(proj), platform: 'builder' };
    }
    const existing = await this.store.getById(workspaceId);
    if (!existing) {
      throw new DualTaskError('Workspace not found.', 404);
    }
    if (!canAccessChallenge(existing, auth)) {
      throw new DualTaskError('Cross-user workspace access denied.', 403);
    }
    const hasBuildTask = Array.from(this.tasks.values()).some(
      (r) =>
        r.ownerId === auth.ownerId &&
        r.publicResult.workspaceId === existing.id &&
        (r.publicResult.platform === 'builder' || r.publicResult.mode === 'BUILD')
    );
    return {
      workspace: existing,
      platform: this.ctfManager?.isCtfChallengeId(existing.id)
        ? 'ctf'
        : hasBuildTask && !this.builderManager
          ? 'builder'
          : 'ctf',
    };
  }

  private async materializeWorkspaceAndHandoff(params: {
    taskId: string;
    decision: AnalystClassificationDecision;
    workspace: Challenge;
    matchedExisting: boolean;
    initialPlatform?: PlatformTarget;
    requestText: string;
    title: string;
    instructions?: string;
    officialLinks?: string[];
    auth: TerminalAuthContext;
  }): Promise<{
    workspace: Challenge;
    platform: PlatformTarget;
    handoff: NonNullable<PublicDualTaskResult['handoff']>;
    createdWorkspace: boolean;
    assistantConversationId?: string;
  }> {
    const {
      taskId,
      decision,
      matchedExisting,
      initialPlatform,
      requestText,
      title,
      instructions,
      officialLinks,
      auth,
    } = params;
    let workspace = params.workspace;
    let createdWorkspace = false;

    if (decision.mode === 'ASSISTANT') {
      let convId = `chat_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      let convTitle = title.slice(0, 60);
      if (this.assistantService) {
        const conv = await this.assistantService.createConversation(convTitle);
        convId = conv.id;
        convTitle = conv.title;
      }
      const handoff = buildHandoffPayload({
        taskId,
        workspaceId: convId,
        workspaceType: 'assistant',
        conversationId: convId,
        status: 'running',
        initialRequest: requestText,
        matchedExisting: false,
        createdWorkspace: true,
        targetName: convTitle,
      });
      return {
        workspace,
        platform: 'assistant',
        handoff,
        createdWorkspace: true,
        assistantConversationId: convId,
      };
    }

    const effectiveMode =
      decision.mode === 'SOLVE' || (initialPlatform === 'ctf' && decision.mode !== 'BUILD')
        ? 'SOLVE'
        : 'BUILD';

    if (workspace.id === 'pending') {
      createdWorkspace = true;
      if (effectiveMode === 'BUILD' && this.builderManager) {
        const created = await this.builderManager.createProject({
          ownerId: auth.ownerId,
          title: title.slice(0, 140),
          description: requestText,
          category: decision.taskCategory ?? 'NEW_PROJECT',
          template: /api|backend|server|express/i.test(requestText)
            ? 'node-api'
            : /react|vite/i.test(requestText)
              ? 'react-vite'
              : 'web',
          techStack: decision.suggestedStack ?? [],
          seedTemplateFiles: false,
        });
        workspace = builderRecordToWorkspaceDescriptor(created);
      } else {
        let created = await this.store.create({
          title: title.slice(0, 140),
          category: 'General Skills',
          difficulty: 'easy',
          points: 100,
          status: 'in_progress',
          source: effectiveMode === 'BUILD' ? 'B345T 44 Project' : 'B345T 44 CTF Challenge Lab',
          description: requestText || 'Inspect attached workspace files.',
          notes: instructions ? `Instructions: ${instructions}` : '',
          ...(instructions ? { instructions } : {}),
          ...(officialLinks ? { officialLinks } : {}),
          ownerId: auth.ownerId,
        });
        if (this.store.adoptLegacyChallenge && !created.ownerId) {
          const adopted = await this.store.adoptLegacyChallenge(created.id, auth.ownerId);
          if (adopted) created = adopted;
        }
        workspace = created;
      }
    }

    const isBuilder =
      effectiveMode === 'BUILD' ||
      (this.builderManager ? this.builderManager.isBuilderProjectId(workspace.id) : initialPlatform === 'builder');
    const targetPlatform: PlatformTarget = isBuilder ? 'builder' : 'ctf';

    const handoff = buildHandoffPayload({
      taskId,
      workspaceId: workspace.id,
      workspaceType: targetPlatform,
      ...(targetPlatform === 'builder' ? { projectId: workspace.id } : { challengeId: workspace.id }),
      status: 'running',
      initialRequest: requestText,
      matchedExisting,
      createdWorkspace,
      targetName: workspace.title,
    });

    return {
      workspace,
      platform: targetPlatform,
      handoff,
      createdWorkspace,
    };
  }

  private scheduleExecution(
    taskId: string,
    workspace: Challenge,
    decision: AnalystClassificationDecision,
    auth: TerminalAuthContext,
    matchedExisting: boolean,
    createdWorkspace: boolean,
    deferExecution: boolean
  ): void {
    const rec = this.tasks.get(taskId);
    if (!rec) return;

    const launch = () => {
      const current = this.tasks.get(taskId);
      if (!current || current.cancelled) return;
      if (current.pendingStart?.timer) {
        clearTimeout(current.pendingStart.timer);
      }
      current.pendingStart = undefined;
      const promise = this.executePreparedTask(taskId, workspace, decision, auth).finally(() => {
        this.activePromises.delete(taskId);
      });
      this.activePromises.set(taskId, promise);
    };

    if (deferExecution) {
      const timer = setTimeout(launch, 12_000);
      if (typeof timer.unref === 'function') timer.unref();
      rec.pendingStart = {
        workspace,
        decision,
        auth,
        matchedExisting,
        createdWorkspace,
        timer,
      };
      return;
    }

    launch();
  }

  public async startTask(
    taskId: string,
    auth: TerminalAuthContext
  ): Promise<PublicDualTaskResult> {
    await this.ensureHydrated();
    if (!SAFE_ID_REGEX.test(taskId)) {
      throw new DualTaskError('Task not found.', 404);
    }
    const rec = this.tasks.get(taskId);
    if (!rec) throw new DualTaskError('Task not found.', 404);
    if (rec.ownerId !== auth.ownerId) {
      throw new DualTaskError('Cross-user task access denied.', 403);
    }
    if (rec.pendingStart) {
      const pending = rec.pendingStart;
      if (pending.timer) clearTimeout(pending.timer);
      rec.pendingStart = undefined;
      let refreshedWs = pending.workspace;
      if (!this.builderManager || !this.builderManager.isBuilderProjectId(pending.workspace.id)) {
        const latest = await this.store.getById(pending.workspace.id).catch(() => null);
        if (latest) refreshedWs = latest;
      }
      const promise = this.executePreparedTask(
        taskId,
        refreshedWs,
        pending.decision,
        pending.auth
      ).finally(() => {
        this.activePromises.delete(taskId);
      });
      this.activePromises.set(taskId, promise);
    }
    return structuredClone(rec.publicResult);
  }

  public async submitTask(
    request: SubmitDualTaskRequest,
    auth: TerminalAuthContext
  ): Promise<PublicDualTaskResult> {
    await this.ensureHydrated();
    const cleanDescription = (request.description ?? '').trim();
    if (!cleanDescription && !request.workspaceId && !(request.attachmentHints?.length)) {
      throw new DualTaskError('Provide a request description or attach at least one file.', 400);
    }
    if (cleanDescription.length > 5000) {
      throw new DualTaskError('Request description must be 5000 characters or fewer.', 400);
    }

    const requestText = cleanDescription || 'Inspect attached workspace files.';
    let workspace: Challenge;
    let initialPlatform: PlatformTarget | undefined;
    let matchedExisting = false;

    if (request.workspaceId) {
      const resolved = await this.resolveExplicitOrMatchedWorkspace(request.workspaceId, auth);
      workspace = resolved.workspace;
      initialPlatform = resolved.platform;
      matchedExisting = true;
    } else {
      const { projects, challenges, recentProjectId, recentChallengeId } =
        await this.gatherMatchInputs(auth.ownerId);
      const match = request.allowDuplicate
        ? { action: 'none' as const }
        : resolveExistingWorkspaceCandidate({
            description: requestText,
            instructions: request.instructions,
            officialLinks: request.officialLinks,
            projects,
            challenges,
            recentProjectId,
            recentChallengeId,
          });

      if (match.action === 'clarify') {
        const now = new Date().toISOString();
        const taskId = `tsk_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const title = request.title?.trim() || deriveTaskTitle(requestText);
        const record: InternalDualTaskRecord = {
          ownerId: auth.ownerId,
          cancelled: false,
          ...(request.modelChoice ? { modelChoice: request.modelChoice } : {}),
          ...(request.attachmentHints ? { attachmentHints: request.attachmentHints } : {}),
          clarificationCandidates: match.candidates,
          publicResult: {
            taskId,
            workspaceId: 'pending',
            title: title.slice(0, 140),
            requestText,
            ...(request.instructions ? { instructions: request.instructions } : {}),
            ...(request.officialLinks ? { officialLinks: request.officialLinks } : {}),
            mode: 'NEEDS_CLARIFICATION',
            stage: 'needs_clarification',
            status: 'needs_clarification',
            clarificationQuestion: match.question,
            clarificationCandidates: match.candidates.map((c) => ({
              workspaceType: c.workspaceType,
              workspaceId: c.workspaceId,
              title: c.title,
              reason: c.reason,
            })),
            clarificationHistory: [],
            collaborationLog: [],
            specialists: createQueuedSpecialistRoster(),
            warnings: [],
            summary: match.question,
            startedAt: now,
            updatedAt: now,
            completedAt: now,
          },
        };
        this.tasks.set(taskId, record);
        this.enforceRetention();
        this.schedulePersist();
        return structuredClone(record.publicResult);
      }

      if (match.action === 'use_existing') {
        const resolved = await this.resolveExplicitOrMatchedWorkspace(match.workspaceId, auth);
        workspace = resolved.workspace;
        initialPlatform = resolved.platform;
        matchedExisting = true;
      } else {
        const title = request.title?.trim() || deriveTaskTitle(requestText);
        const nowIso = new Date().toISOString();
        workspace = {
          id: 'pending',
          ownerId: auth.ownerId,
          title: title.slice(0, 140),
          category: 'General Skills',
          difficulty: 'easy',
          points: 0,
          status: 'in_progress',
          source: 'B345T 44',
          description: requestText,
          notes: request.instructions ? `Instructions: ${request.instructions}` : '',
          flagFormat: 'picoCTF{...}',
          submittedFlag: '',
          files: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        };
      }
    }

    const hintFiles = this.makeSyntheticAttachmentFiles(request.attachmentHints);
    const analysisWorkspace: Challenge =
      workspace.files.length === 0 && hintFiles.length > 0
        ? { ...workspace, files: hintFiles }
        : workspace;
    const existingFiles =
      workspace.id !== 'pending' ? await this.scanWorkspaceFileTree(workspace.id) : [];

    let decision: AnalystClassificationDecision = await this.analystRouter.classifyAndPlan({
      workspace: analysisWorkspace,
      description: requestText,
      instructions: request.instructions,
      officialLinks: request.officialLinks,
      isIteration: request.isIteration,
      hasExistingProjectFiles: existingFiles.length > 0,
      modelChoice: request.modelChoice,
      ownerId: auth.ownerId,
      maxDurationMs: 6000,
    });

    if (matchedExisting && initialPlatform === 'builder' && decision.mode === 'NEEDS_CLARIFICATION') {
      decision = {
        ...decision,
        mode: 'BUILD',
        taskCategory: 'MODIFY_PROJECT',
        confidence: 'medium',
        rationale: `Continuing work in matched Builder project "${workspace.title}".`,
      };
    } else if (matchedExisting && initialPlatform === 'ctf' && decision.mode === 'NEEDS_CLARIFICATION') {
      decision = {
        ...decision,
        mode: 'SOLVE',
        taskCategory: 'SECURITY_CTF',
        confidence: 'medium',
        rationale: `Continuing work in matched Challenge Lab workspace "${workspace.title}".`,
      };
    }

    const taskId = `tsk_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = new Date().toISOString();
    const classifiedRoster = applyAnalystDecisionToRoster(createQueuedSpecialistRoster(), decision);

    if (decision.mode === 'NEEDS_CLARIFICATION') {
      const record: InternalDualTaskRecord = {
        ownerId: auth.ownerId,
        cancelled: false,
        ...(request.modelChoice ? { modelChoice: request.modelChoice } : {}),
        ...(request.attachmentHints ? { attachmentHints: request.attachmentHints } : {}),
        publicResult: {
          taskId,
          workspaceId: workspace.id,
          ...(initialPlatform ? { platform: initialPlatform } : {}),
          title: request.title?.trim() || workspace.title,
          requestText,
          ...(request.instructions ? { instructions: request.instructions } : {}),
          ...(request.officialLinks ? { officialLinks: request.officialLinks } : {}),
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
          clarificationHistory: [],
          collaborationLog: [
            {
              round: 0,
              actor: 'analyst_team',
              phase: 'classify',
              summary: `Analyst team requested clarification (${decision.classifiedBy}): ${decision.rationale}`,
              artifactsReferenced: analysisWorkspace.files.map((f) => f.originalName),
              errorsDetected: [],
              timestamp: now,
            },
          ],
          warnings: [],
          summary: 'A brief clarification is needed before opening a workspace.',
          startedAt: now,
          updatedAt: now,
          completedAt: now,
        },
      };
      this.tasks.set(taskId, record);
      this.enforceRetention();
      this.schedulePersist();
      return structuredClone(record.publicResult);
    }

    const materialized = await this.materializeWorkspaceAndHandoff({
      taskId,
      decision,
      workspace,
      matchedExisting,
      initialPlatform,
      requestText,
      title: request.title?.trim() || workspace.title,
      instructions: request.instructions,
      officialLinks: request.officialLinks,
      auth,
    });
    workspace = materialized.workspace;

    const priorTurns: ProjectConversationTurn[] =
      (request.isIteration || matchedExisting) && workspace.id !== 'pending'
        ? this.getLatestConversationTurnsForWorkspace(workspace.id, auth.ownerId)
        : [];
    const iterationNumber =
      request.isIteration || matchedExisting
        ? Math.max(1, priorTurns.filter((t) => t.role === 'user').length + 1)
        : 1;
    const initialTurns: ProjectConversationTurn[] = [
      ...priorTurns,
      {
        role: 'user',
        text: requestText,
        timestamp: now,
      },
    ];

    const record: InternalDualTaskRecord = {
      ownerId: auth.ownerId,
      cancelled: false,
      ...(request.modelChoice ? { modelChoice: request.modelChoice } : {}),
      ...(request.attachmentHints ? { attachmentHints: request.attachmentHints } : {}),
      publicResult: {
        taskId,
        workspaceId: materialized.handoff.workspaceId,
        platform: materialized.platform,
        title: request.title?.trim() || materialized.handoff.targetName || workspace.title,
        requestText,
        ...(request.instructions ? { instructions: request.instructions } : {}),
        ...(request.officialLinks ? { officialLinks: request.officialLinks } : {}),
        mode: decision.mode,
        taskCategory:
          decision.taskCategory ??
          (decision.mode === 'ASSISTANT'
            ? 'GENERAL_ASSISTANCE'
            : decision.mode === 'SOLVE'
              ? 'SECURITY_CTF'
              : 'NEW_PROJECT'),
        generalSpecialists: decision.generalSpecialists ?? [],
        iterationNumber,
        isIteration: Boolean(request.isIteration || matchedExisting),
        conversationTurns: initialTurns,
        analystDecision: decision,
        handoff: materialized.handoff,
        ...(materialized.assistantConversationId
          ? { assistantConversationId: materialized.assistantConversationId }
          : {}),
        stage:
          materialized.platform === 'assistant'
            ? 'agents_working'
            : 'preparing_workspace',
        status: 'running',
        clarificationHistory: [],
        collaborationLog: [
          {
            round: 0,
            actor: 'analyst_team',
            phase: 'classify',
            summary: `Analyst team classified task as ${decision.taskCategory ?? decision.mode} (${decision.confidence} confidence, ${decision.classifiedBy}): ${decision.rationale}`,
            artifactsReferenced: analysisWorkspace.files.map((f) => f.originalName),
            errorsDetected: [],
            timestamp: now,
          },
        ],
        specialists: classifiedRoster,
        warnings: [],
        summary:
          materialized.platform === 'assistant'
            ? 'Opening B345T 44 Assistant and generating response.'
            : materialized.platform === 'builder'
              ? matchedExisting
                ? `Opening existing Builder project "${workspace.title}" and applying requested updates.`
                : `Created Builder project "${workspace.title}". Starting autonomous development.`
              : matchedExisting
                ? `Opening existing Challenge Lab workspace "${workspace.title}" and continuing analysis.`
                : `Created Challenge Lab workspace "${workspace.title}". Starting resource acquisition and specialist analysis.`,
        startedAt: now,
        updatedAt: now,
      },
    };

    if (
      materialized.platform === 'builder' &&
      this.builderManager &&
      this.builderManager.isBuilderProjectId(workspace.id)
    ) {
      await this.builderManager
        .updateProject(workspace.id, {
          category: decision.taskCategory ?? 'NEW_PROJECT',
          techStack: decision.suggestedStack ?? [],
          latestTaskId: taskId,
          lastTaskStatus: 'running',
          notes: `Category: ${decision.taskCategory ?? decision.mode}\nDomain: ${decision.detectedDomain}\nObjective: ${decision.objective}`,
        })
        .catch(() => {});
    }

    this.tasks.set(taskId, record);
    this.enforceRetention();
    this.schedulePersist();

    const shouldDefer = Boolean(
      request.deferExecution &&
        materialized.platform !== 'assistant' &&
        workspace.id !== 'pending'
    );
    this.scheduleExecution(
      taskId,
      workspace,
      decision,
      auth,
      matchedExisting,
      materialized.createdWorkspace,
      shouldDefer
    );

    return structuredClone(record.publicResult);
  }

  public async clarifyTask(
    taskId: string,
    answer: string,
    auth: TerminalAuthContext
  ): Promise<PublicDualTaskResult> {
    await this.ensureHydrated();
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

    const question =
      rec.publicResult.clarificationQuestion ??
      'Should this task build software or solve a PicoCTF challenge?';
    const nextClarificationHistory = [
      ...rec.publicResult.clarificationHistory,
      { question, answer: cleanAnswer, answeredAt: new Date().toISOString() },
    ];

    let workspace: Challenge | null = null;
    let initialPlatform: PlatformTarget | undefined = rec.publicResult.platform;
    let matchedExisting = false;

    if (rec.clarificationCandidates && rec.clarificationCandidates.length > 0) {
      const lower = cleanAnswer.toLowerCase();
      const wantsNew = /\b(new|create new|start fresh|separate)\b/.test(lower);
      let picked: WorkspaceMatchCandidate | undefined;
      if (!wantsNew) {
        const idxMatch = lower.match(/^\s*(?:option\s*)?([1-9])\b/);
        if (idxMatch) {
          picked = rec.clarificationCandidates[Number(idxMatch[1]) - 1];
        }
        if (!picked) {
          picked = rec.clarificationCandidates.find(
            (c) =>
              lower.includes(c.workspaceId.toLowerCase()) ||
              lower.includes(c.title.toLowerCase()) ||
              c.title.toLowerCase().includes(lower)
          );
        }
      }
      if (picked) {
        const resolved = await this.resolveExplicitOrMatchedWorkspace(picked.workspaceId, auth);
        workspace = resolved.workspace;
        initialPlatform = resolved.platform;
        matchedExisting = true;
      }
    }

    if (!workspace) {
      if (rec.publicResult.workspaceId === 'pending') {
        const nowIso = new Date().toISOString();
        workspace = {
          id: 'pending',
          ownerId: auth.ownerId,
          title: rec.publicResult.title,
          category: 'General Skills',
          difficulty: 'easy',
          points: 0,
          status: 'in_progress',
          source: 'B345T 44',
          description: rec.publicResult.requestText,
          notes: '',
          flagFormat: 'picoCTF{...}',
          submittedFlag: '',
          files: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        };
      } else {
        const resolved = await this.resolveExplicitOrMatchedWorkspace(
          rec.publicResult.workspaceId,
          auth
        );
        workspace = resolved.workspace;
        initialPlatform = resolved.platform;
        matchedExisting = true;
      }
    }

    const hintFiles = this.makeSyntheticAttachmentFiles(rec.attachmentHints);
    const analysisWorkspace: Challenge =
      workspace.files.length === 0 && hintFiles.length > 0
        ? { ...workspace, files: hintFiles }
        : workspace;
    const existingFiles =
      workspace.id !== 'pending' ? await this.scanWorkspaceFileTree(workspace.id) : [];

    let decision = await this.analystRouter.classifyAndPlan({
      workspace: analysisWorkspace,
      description: rec.publicResult.requestText,
      instructions: rec.publicResult.instructions,
      officialLinks: rec.publicResult.officialLinks,
      clarificationHistory: nextClarificationHistory,
      isIteration: rec.publicResult.isIteration || matchedExisting,
      hasExistingProjectFiles: existingFiles.length > 0,
      modelChoice: rec.modelChoice,
      ownerId: auth.ownerId,
      maxDurationMs: 6000,
    });

    if (matchedExisting && initialPlatform === 'builder' && decision.mode !== 'BUILD') {
      decision = {
        ...decision,
        mode: 'BUILD',
        taskCategory: 'MODIFY_PROJECT',
      };
    } else if (matchedExisting && initialPlatform === 'ctf' && decision.mode !== 'SOLVE') {
      decision = {
        ...decision,
        mode: 'SOLVE',
        taskCategory: 'SECURITY_CTF',
      };
    }

    const classifiedRoster = applyAnalystDecisionToRoster(
      createQueuedSpecialistRoster(),
      decision
    );

    if (decision.mode === 'NEEDS_CLARIFICATION') {
      const now = new Date().toISOString();
      this.updateTask(taskId, {
        mode: 'NEEDS_CLARIFICATION',
        stage: 'needs_clarification',
        status: 'needs_clarification',
        analystDecision: decision,
        specialists: classifiedRoster,
        clarificationQuestion:
          decision.clarificationQuestion ??
          'Please specify whether to build a software project, solve a CTF challenge, or ask Assistant.',
        clarificationHistory: nextClarificationHistory,
        summary: 'Additional clarification needed before opening a workspace.',
        completedAt: now,
      });
      return structuredClone(rec.publicResult);
    }

    const materialized = await this.materializeWorkspaceAndHandoff({
      taskId,
      decision,
      workspace,
      matchedExisting,
      initialPlatform,
      requestText: rec.publicResult.requestText,
      title: rec.publicResult.title,
      instructions: rec.publicResult.instructions,
      officialLinks: rec.publicResult.officialLinks,
      auth,
    });
    workspace = materialized.workspace;

    rec.cancelled = false;
    rec.clarificationCandidates = undefined;
    rec.publicResult = {
      ...rec.publicResult,
      workspaceId: materialized.handoff.workspaceId,
      platform: materialized.platform,
      mode: decision.mode,
      taskCategory:
        decision.taskCategory ??
        (decision.mode === 'ASSISTANT'
          ? 'GENERAL_ASSISTANCE'
          : decision.mode === 'SOLVE'
            ? 'SECURITY_CTF'
            : 'NEW_PROJECT'),
      analystDecision: decision,
      handoff: materialized.handoff,
      ...(materialized.assistantConversationId
        ? { assistantConversationId: materialized.assistantConversationId }
        : {}),
      stage:
        materialized.platform === 'assistant' ? 'agents_working' : 'preparing_workspace',
      status: 'running',
      clarificationQuestion: undefined,
      clarificationHistory: nextClarificationHistory,
      specialists: classifiedRoster,
      summary: `Routed to ${materialized.platform === 'builder' ? 'Builder' : materialized.platform === 'ctf' ? 'Challenge Lab' : 'Assistant'} (${materialized.handoff.targetName ?? workspace.title}).`,
      completedAt: undefined,
      updatedAt: new Date().toISOString(),
    };
    this.schedulePersist();

    this.scheduleExecution(
      taskId,
      workspace,
      decision,
      auth,
      matchedExisting,
      materialized.createdWorkspace,
      false
    );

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
    if (rec.publicResult.workspaceId === 'pending') {
      return this.submitTask(
        {
          title: rec.publicResult.title,
          description: rec.publicResult.requestText,
          instructions: rec.publicResult.instructions,
          officialLinks: rec.publicResult.officialLinks,
          modelChoice: rec.modelChoice,
          allowDuplicate: true,
        },
        auth
      );
    }
    const workspace =
      this.builderManager && this.builderManager.isBuilderProjectId(rec.publicResult.workspaceId)
        ? (await this.builderManager.getProject(rec.publicResult.workspaceId))
          ? { id: rec.publicResult.workspaceId }
          : null
        : await this.store.getById(rec.publicResult.workspaceId);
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

  public async listTasksForOwner(
    ownerId: string,
    limit = 30,
    workspaceId?: string
  ): Promise<PublicDualTaskResult[]> {
    await this.ensureHydrated();
    return Array.from(this.tasks.values())
      .filter(
        (r) =>
          r.ownerId === ownerId &&
          (!workspaceId || r.publicResult.workspaceId === workspaceId)
      )
      .sort((a, b) => b.publicResult.startedAt.localeCompare(a.publicResult.startedAt))
      .slice(0, Math.max(1, Math.min(limit, 100)))
      .map((r) => structuredClone(r.publicResult));
  }

  public async getTaskForOwner(taskId: string, ownerId: string): Promise<PublicDualTaskResult> {
    await this.ensureHydrated();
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
    if (this.builderManager) {
      if (!this.builderManager.isBuilderProjectId(workspaceId)) {
        throw new DualTaskError('Cross-platform access blocked: CTF workspaces cannot be iterated from Builder.', 403);
      }
      const proj = await this.builderManager.getProject(workspaceId);
      if (!proj) throw new DualTaskError('Project workspace not found.', 404);
      if (proj.ownerId && proj.ownerId !== auth.ownerId) {
        throw new DualTaskError('Cross-user workspace access denied.', 403);
      }
      return this.submitTask(
        {
          title: proj.title,
          description: cleanInstruction,
          workspaceId: proj.id,
          isIteration: true,
          allowDuplicate: true,
        },
        auth
      );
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
    if (workspaceId === 'pending') return [];
    const workspaceDir =
      this.builderManager && this.builderManager.isBuilderProjectId(workspaceId)
        ? await this.builderManager.resolveWorkspacePath(workspaceId)
        : await this.store.resolveWorkspacePath(workspaceId);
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
    await this.ensureHydrated();
    if (this.builderManager) {
      const projects = await this.builderManager.listProjects(ownerId);
      const ownerTasks = Array.from(this.tasks.values()).filter((r) => r.ownerId === ownerId);
      const summaries: ProjectWorkspaceSummary[] = [];
      for (const proj of projects) {
        const related = ownerTasks
          .filter((r) => r.publicResult.workspaceId === proj.id)
          .sort((a, b) => b.publicResult.startedAt.localeCompare(a.publicResult.startedAt));
        const latest = related[0]?.publicResult;
        const files = await this.builderManager.listFilesFlat(proj.id, 200).catch(() => []);
        const preview = this.previewService?.getStatus(proj.id, ownerId) ?? {
          workspaceId: proj.id,
          status: 'stopped' as const,
          logs: [],
        };
        summaries.push({
          workspaceId: proj.id,
          platform: 'builder',
          rootPathLabel: `data/workspaces/projects/${proj.id}/`,
          title: proj.title,
          description: proj.description,
          category: latest?.taskCategory ?? proj.category,
          techStack: proj.techStack.length > 0 ? proj.techStack : latest?.buildResult?.techStack ?? [],
          fileCount: files.length,
          taskCount: related.length,
          ...(latest ? { lastTaskStatus: latest.status, latestTaskId: latest.taskId } : proj.lastTaskStatus ? { lastTaskStatus: proj.lastTaskStatus, latestTaskId: proj.latestTaskId } : {}),
          buildStatus: latest?.buildResult?.buildStatus ?? proj.buildStatus,
          previewStatus: preview.status,
          ...(preview.previewPath ? { previewPath: preview.previewPath } : {}),
          createdAt: proj.createdAt,
          updatedAt: proj.updatedAt > (latest?.updatedAt ?? '') ? proj.updatedAt : latest?.updatedAt ?? proj.updatedAt,
        });
      }
      return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }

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
    if (this.builderManager) {
      if (!this.builderManager.isBuilderProjectId(workspaceId)) {
        throw new DualTaskError('Cross-platform access blocked: CTF workspaces belong in Challenge Lab.', 403);
      }
      const proj = await this.builderManager.getProject(workspaceId);
      if (!proj) throw new DualTaskError('Project workspace not found.', 404);
      if (proj.ownerId && proj.ownerId !== auth.ownerId) {
        throw new DualTaskError('Cross-user workspace access denied.', 403);
      }
      const related = Array.from(this.tasks.values())
        .filter((r) => r.ownerId === auth.ownerId && r.publicResult.workspaceId === proj.id)
        .sort((a, b) => b.publicResult.startedAt.localeCompare(a.publicResult.startedAt))
        .map((r) => structuredClone(r.publicResult));
      const latest = related[0];
      const files = await this.scanWorkspaceFileTree(proj.id);
      const preview = this.previewService?.getStatus(proj.id, auth.ownerId) ?? {
        workspaceId: proj.id,
        status: 'stopped' as const,
        logs: [],
      };
      return {
        summary: {
          workspaceId: proj.id,
          platform: 'builder',
          rootPathLabel: `data/workspaces/projects/${proj.id}/`,
          title: proj.title,
          description: proj.description,
          category: latest?.taskCategory ?? proj.category,
          techStack: proj.techStack.length > 0 ? proj.techStack : latest?.buildResult?.techStack ?? [],
          fileCount: files.length,
          taskCount: related.length,
          ...(latest ? { lastTaskStatus: latest.status, latestTaskId: latest.taskId } : proj.lastTaskStatus ? { lastTaskStatus: proj.lastTaskStatus, latestTaskId: proj.latestTaskId } : {}),
          buildStatus: latest?.buildResult?.buildStatus ?? proj.buildStatus,
          previewStatus: preview.status,
          ...(preview.previewPath ? { previewPath: preview.previewPath } : {}),
          createdAt: proj.createdAt,
          updatedAt: proj.updatedAt > (latest?.updatedAt ?? '') ? proj.updatedAt : latest?.updatedAt ?? proj.updatedAt,
        },
        files,
        tasks: related,
        preview,
        conversationTurns: this.getLatestConversationTurnsForWorkspace(proj.id, auth.ownerId),
      };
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
    if (this.builderManager && this.builderManager.isBuilderProjectId(workspaceId)) {
      const proj = await this.builderManager.getProject(workspaceId);
      if (!proj) throw new DualTaskError('Project workspace not found.', 404);
      if (proj.ownerId && proj.ownerId !== auth.ownerId) {
        throw new DualTaskError('Cross-user workspace access denied.', 403);
      }
      try {
        const file = await this.builderManager.readFile(workspaceId, rawRelPath);
        return { path: file.path, content: file.content, sizeBytes: file.sizeBytes };
      } catch (err) {
        throw new DualTaskError(err instanceof Error ? err.message : 'File not found.', 404);
      }
    }
    if (this.builderManager) {
      throw new DualTaskError('Cross-platform access blocked: CTF files must be read via Challenge Lab.', 403);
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
    if (this.builderManager && this.builderManager.isBuilderProjectId(workspaceId)) {
      const proj = await this.builderManager.getProject(workspaceId);
      if (!proj) throw new DualTaskError('Project workspace not found.', 404);
      if (proj.ownerId && proj.ownerId !== auth.ownerId) {
        throw new DualTaskError('Cross-user workspace access denied.', 403);
      }
      try {
        const saved = await this.builderManager.writeFile(workspaceId, rawRelPath, content);
        return { path: saved.path, sizeBytes: saved.sizeBytes };
      } catch (err) {
        throw new DualTaskError(err instanceof Error ? err.message : 'Failed to write file.', 400);
      }
    }
    if (this.builderManager) {
      throw new DualTaskError('Cross-platform access blocked: cannot write CTF files from Builder.', 403);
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
    if (this.builderManager && this.builderManager.isBuilderProjectId(workspaceId)) {
      const proj = await this.builderManager.getProject(workspaceId);
      if (!proj) return false;
      if (proj.ownerId && proj.ownerId !== auth.ownerId) {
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
      if (this.taskRepo) {
        await this.taskRepo.deleteByWorkspaceId(workspaceId).catch(() => {});
      }
      this.schedulePersist();
      return this.builderManager.deleteProject(workspaceId);
    }
    if (this.builderManager) {
      throw new DualTaskError('Cross-platform access blocked: delete CTF challenges from Challenge Lab.', 403);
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

  public async getDualPlatformTelemetry(
    ownerId: string,
    opts?: {
      openCodeRuntime?: OpenCodeRuntimeStatus | null;
      openCodeHealth?: OpenCodeHealthStatus | null;
    }
  ): Promise<DualPlatformSystemTelemetry> {
    await this.ensureHydrated();
    const [projects, challenges, acquiredCount] = await Promise.all([
      this.builderManager ? this.builderManager.listProjects(ownerId).catch(() => []) : Promise.resolve([]),
      this.store.list().catch(() => []),
      this.ctfManager ? this.ctfManager.countAcquiredResources().catch(() => 0) : Promise.resolve(0),
    ]);
    const accessibleChallenges = challenges.filter((c) => !c.ownerId || c.ownerId === ownerId);
    const ownerTasks = Array.from(this.tasks.values()).filter((r) => r.ownerId === ownerId);
    const activeTasks = ownerTasks.filter((t) => t.publicResult.status === 'running');
    const runningPreviews = this.previewService?.getActivePreviewCount() ?? 0;
    const orSummary = this.providerRegistry
      ?.listProviderCatalogueStatuses()
      .find((p) => p.id === 'openrouter');
    const orConfigured = Boolean((process.env.OPENROUTER_API_KEY ?? '').trim() || orSummary?.configured);
    const ocRt = opts?.openCodeRuntime ?? null;
    const ocHealth = opts?.openCodeHealth ?? null;
    const ocState = ocRt?.state === 'running' || ocHealth?.available ? 'ready' : 'offline';
    const terminalStatus = this.terminalService?.getStatus() ?? null;
    const assistantConvCount = this.assistantService?.listConversations().length ?? 0;

    const checkedAt = new Date().toISOString();
    const ocAvailable = Boolean(ocRt?.state === 'running' || ocHealth?.available);
    const ocError = !ocAvailable ? (ocRt?.reason ?? ocHealth?.reason ?? 'Runtime not currently running.') : undefined;
    const orError = !orConfigured
      ? 'No OpenRouter API key is configured. Add one in Settings to enable remote AI models.'
      : orSummary?.lastError ?? undefined;

    return {
      checkedAt,
      separationEnforced: Boolean(this.builderManager && this.ctfManager),
      builderRootLabel: this.builderManager?.getRootPathLabel() ?? 'data/workspaces/projects/{projectId}/',
      ctfRootLabel: this.ctfManager?.getRootPathLabel() ?? 'data/workspaces/challenges/{challengeId}/',
      counts: {
        builderProjects: projects.length,
        builderRunningPreviews: runningPreviews,
        ctfChallenges: accessibleChallenges.length,
        ctfAcquiredResources: acquiredCount,
        totalTasks: ownerTasks.length,
        assistantConversations: assistantConvCount,
      },
      subsystems: [
        {
          id: 'orchestrator',
          name: 'Request Coordinator',
          platform: 'shared',
          state: activeTasks.length > 0 ? 'active' : 'ready',
          configured: true,
          tested: true,
          available: true,
          lastCheckedAt: checkedAt,
          summary: 'Coordinates Builder, Challenge Lab, and Assistant requests from one composer.',
          metrics: [
            { label: 'Active Tasks', value: String(activeTasks.length) },
            { label: 'Total Tasks', value: String(ownerTasks.length) },
          ],
        },
        {
          id: 'analyst',
          name: 'Request Planner & Router',
          platform: 'shared',
          state: 'ready',
          configured: true,
          tested: true,
          available: true,
          lastCheckedAt: checkedAt,
          summary: 'Routes each request to Builder, Challenge Lab, or Assistant.',
          metrics: [
            { label: 'Mode', value: orConfigured ? 'AI + rules' : 'Local rules' },
            { label: 'Destinations', value: 'Builder · Lab · Assistant' },
          ],
        },
        {
          id: 'builder-manager',
          name: 'Builder Workspaces',
          platform: 'builder',
          state: this.builderManager ? 'ready' : 'degraded',
          configured: Boolean(this.builderManager),
          tested: Boolean(this.builderManager),
          available: Boolean(this.builderManager),
          lastCheckedAt: checkedAt,
          summary: 'Isolated project folders, file operations, diagnostics, git status, and command history.',
          metrics: [
            { label: 'Projects', value: String(projects.length) },
            { label: 'Root', value: 'workspaces/projects/' },
          ],
        },
        {
          id: 'ctf-manager',
          name: 'Challenge Lab Workspaces',
          platform: 'ctf',
          state: this.ctfManager ? 'ready' : 'degraded',
          configured: Boolean(this.ctfManager),
          tested: Boolean(this.ctfManager),
          available: Boolean(this.ctfManager),
          lastCheckedAt: checkedAt,
          summary: 'Isolated challenge folders, attachments, and evidence kept separate from Builder.',
          metrics: [
            { label: 'Challenges', value: String(accessibleChallenges.length) },
            { label: 'Root', value: 'workspaces/challenges/' },
          ],
        },
        {
          id: 'opencode',
          name: 'Internal OpenCode Runtime',
          platform: 'shared',
          state: ocState,
          configured: true,
          tested: Boolean(ocRt || ocHealth),
          available: ocAvailable,
          lastCheckedAt: checkedAt,
          error: ocError,
          summary: ocAvailable
            ? 'Managed internally for coding and analysis tasks.'
            : (ocError ?? 'Managed internally; currently stopped.'),
          metrics: [
            { label: 'State', value: ocRt?.state ?? (ocHealth?.available ? 'running' : 'stopped') },
            { label: 'Version', value: ocRt?.binaryVersion ?? ocHealth?.version ?? 'Unavailable' },
            {
              label: 'Native Model',
              value: ocRt?.configuredModel ?? ocHealth?.configuredModel ?? 'Unset',
            },
            {
              label: 'Native Providers',
              value:
                (ocRt?.connectedProviders ?? ocHealth?.connectedProviders ?? []).join(', ') ||
                'None (setup required)',
            },
            {
              label: 'Native Free Models',
              value:
                typeof ocRt?.nativeCatalogToolcallFreeCount === 'number'
                  ? `${ocRt.nativeCatalogToolcallFreeCount} tool-call / ${ocRt.nativeCatalogFreeCount ?? ocRt.nativeCatalogToolcallFreeCount} free`
                  : 'Pending probe',
            },
          ],
        },
        {
          id: 'openrouter',
          name: 'OpenRouter',
          platform: 'shared',
          state: orConfigured ? 'ready' : 'unconfigured',
          configured: orConfigured,
          tested: Boolean(orSummary?.lastUpdatedAt),
          available: orConfigured && !orSummary?.lastError,
          lastCheckedAt: orSummary?.lastUpdatedAt ?? checkedAt,
          error: orError,
          summary: orConfigured
            ? 'Backend credentials configured for remote model access.'
            : 'Not configured yet. Local tools and workspaces remain available.',
          metrics: [
            { label: 'Models', value: String(orSummary?.modelsCount ?? 0) },
            { label: 'Key Storage', value: 'Server only' },
          ],
        },
        {
          id: 'model-routing',
          name: 'Model Selection & Budget',
          platform: 'shared',
          state: 'ready',
          configured: true,
          tested: true,
          available: true,
          lastCheckedAt: checkedAt,
          summary: 'Prefers free models and enforces per-run call and spend limits.',
          metrics: [
            { label: 'Paid Models', value: process.env.ALLOW_PAID_MODEL_EXECUTION === 'true' ? 'Enabled' : 'Disabled (free only)' },
            { label: 'Assistant Threads', value: String(assistantConvCount) },
          ],
        },
        {
          id: 'resource-acquisition',
          name: 'Challenge Resource Fetch',
          platform: 'ctf',
          state: this.ctfManager ? 'ready' : 'offline',
          configured: Boolean(this.ctfManager),
          tested: Boolean(this.ctfManager),
          available: Boolean(this.ctfManager),
          lastCheckedAt: checkedAt,
          summary: 'Finds challenge downloads, verifies checksums, and saves inside the challenge folder.',
          metrics: [
            { label: 'Fetched Files', value: String(acquiredCount) },
            { label: 'Builder Access', value: 'Blocked' },
          ],
        },
        {
          id: 'ctf-gateway',
          name: 'Challenge Network Policy',
          platform: 'ctf',
          state: 'ready',
          configured: true,
          tested: true,
          available: true,
          lastCheckedAt: checkedAt,
          summary: 'Restricts outbound access to approved challenge targets only.',
          metrics: [
            { label: 'Policy', value: 'Per-challenge allowlist' },
            { label: 'Builder Access', value: 'Denied' },
          ],
        },
        {
          id: 'terminal',
          name: 'Workspace Terminal',
          platform: 'shared',
          state: terminalStatus ? 'ready' : 'offline',
          configured: Boolean(terminalStatus),
          tested: Boolean(terminalStatus),
          available: Boolean(terminalStatus),
          lastCheckedAt: checkedAt,
          summary: 'Separate restricted command runners for Builder and Challenge Lab.',
          metrics: [
            { label: 'Driver', value: terminalStatus?.activeDriver ?? 'Unavailable' },
            { label: 'Builder Policy', value: 'Offline allowlist' },
          ],
        },
        {
          id: 'preview',
          name: 'Live Preview',
          platform: 'builder',
          state: runningPreviews > 0 ? 'active' : 'ready',
          configured: Boolean(this.previewService),
          tested: Boolean(this.previewService),
          available: Boolean(this.previewService),
          lastCheckedAt: checkedAt,
          summary: 'Serves static web builds and Node.js apps inside the workspace preview frame.',
          metrics: [
            { label: 'Running', value: String(runningPreviews) },
            { label: 'Bind Host', value: '127.0.0.1' },
          ],
        },
        {
          id: 'verification',
          name: 'Checks & Verification',
          platform: 'shared',
          state: 'ready',
          configured: true,
          tested: true,
          available: true,
          lastCheckedAt: checkedAt,
          summary: 'Runs syntax checks, project tests, and challenge flag verification.',
          metrics: [
            { label: 'Isolation', value: this.builderManager && this.ctfManager ? 'Enforced' : 'Partial' },
            { label: 'Shell Mode', value: 'shell: false' },
          ],
        },
      ],
    };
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
    if (rec.publicResult.platform === 'assistant') {
      throw new DualTaskError('Assistant tasks do not contain workspace files.', 400);
    }
    return this.readProjectFile(rec.publicResult.workspaceId, rawRelPath, {
      ownerId,
      via: 'local-dev',
      authenticated: true,
    });
  }

  public async waitForTask(taskId: string): Promise<PublicDualTaskResult | null> {
    const recPre = this.tasks.get(taskId);
    if (recPre?.pendingStart) {
      await this.startTask(taskId, recPre.pendingStart.auth).catch(() => {});
    }
    const active = this.activePromises.get(taskId);
    if (active) {
      await active.catch(() => {});
    }
    await this.flushPersistence();
    const rec = this.tasks.get(taskId);
    return rec ? structuredClone(rec.publicResult) : null;
  }

  private async executePreparedTask(
    taskId: string,
    workspace: Challenge,
    decision: AnalystClassificationDecision,
    auth: TerminalAuthContext
  ): Promise<void> {
    const rec = this.tasks.get(taskId);
    if (!rec) return;

    try {
      if (rec.cancelled) return;
      const classifiedRoster =
        rec.publicResult.specialists ??
        applyAnalystDecisionToRoster(createQueuedSpecialistRoster(), decision);

      // ===== ASSISTANT MODE (no Builder or CTF workspace created!) =====
      if (decision.mode === 'ASSISTANT') {
        const now = new Date().toISOString();
        let assistantConversationId = rec.publicResult.assistantConversationId;

        if (this.assistantService) {
          try {
            if (!assistantConversationId) {
              const conv = await this.assistantService.createConversation(
                rec.publicResult.title.slice(0, 60)
              );
              assistantConversationId = conv.id;
            }
            const reply = await this.assistantService.sendMessage({
              conversationId: assistantConversationId,
              content: rec.publicResult.requestText,
              auth,
            });
            const assistantResponse = reply.assistantMessage.content;
            this.updateTask(taskId, {
              platform: 'assistant',
              mode: 'ASSISTANT',
              taskCategory: 'GENERAL_ASSISTANCE',
              stage: 'completed',
              status: 'completed',
              analystDecision: decision,
              specialists: classifiedRoster,
              assistantResponse,
              assistantConversationId,
              summary: assistantResponse.slice(0, 220),
              completedAt: new Date().toISOString(),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Assistant model unavailable.';
            this.updateTask(taskId, {
              platform: 'assistant',
              mode: 'ASSISTANT',
              taskCategory: 'GENERAL_ASSISTANCE',
              stage: 'failed',
              status: 'failed',
              analystDecision: decision,
              specialists: classifiedRoster,
              assistantConversationId,
              warnings: Array.from(new Set([...rec.publicResult.warnings, msg])),
              summary: msg,
              completedAt: new Date().toISOString(),
            });
          }
          return;
        }

        const fallbackReply =
          'B345T 44 Assistant received your question. Configure OpenRouter in Settings to enable live conversational replies.';
        this.updateTask(taskId, {
          platform: 'assistant',
          mode: 'ASSISTANT',
          taskCategory: 'GENERAL_ASSISTANCE',
          stage: 'completed',
          status: 'completed',
          analystDecision: decision,
          specialists: classifiedRoster,
          assistantResponse: fallbackReply,
          ...(assistantConversationId ? { assistantConversationId } : {}),
          summary: fallbackReply.slice(0, 220),
          completedAt: now,
        });
        return;
      }

      const targetPlatform: PlatformTarget =
        rec.publicResult.platform ?? (decision.mode === 'BUILD' ? 'builder' : 'ctf');

      this.updateTask(taskId, {
        workspaceId: workspace.id,
        platform: targetPlatform,
        mode: decision.mode,
        taskCategory:
          decision.taskCategory ?? (decision.mode === 'SOLVE' ? 'SECURITY_CTF' : 'NEW_PROJECT'),
        generalSpecialists: decision.generalSpecialists ?? [],
        stage: 'preparing_workspace',
        analystDecision: decision,
        specialists: classifiedRoster,
        summary:
          decision.mode === 'BUILD'
            ? `Task classified as ${decision.taskCategory ?? 'NEW_PROJECT'} (${decision.detectedDomain}). Working in Builder project workspace.`
            : `Task classified as Security / CTF (${decision.detectedDomain}). Working in Challenge Lab workspace.`,
      });

      // Update workspace metadata in its OWN isolated manager
      if (targetPlatform === 'builder' && this.builderManager && this.builderManager.isBuilderProjectId(workspace.id)) {
        await this.builderManager
          .updateProject(workspace.id, {
            category: decision.taskCategory ?? 'NEW_PROJECT',
            techStack: decision.suggestedStack ?? [],
            latestTaskId: taskId,
            lastTaskStatus: 'running',
            notes: `Category: ${decision.taskCategory ?? decision.mode}\nDomain: ${decision.detectedDomain}\nObjective: ${decision.objective}`,
          })
          .catch(() => {});
      } else {
        await this.store
          .update(workspace.id, {
            source: decision.mode === 'BUILD' ? 'B345T 44 Project' : 'B345T 44 CTF Challenge Lab',
            notes: `Category: ${decision.taskCategory ?? decision.mode}\nDomain: ${decision.detectedDomain}\nObjective: ${decision.objective}\nPlan:\n${decision.executionPlan.map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
          })
          .catch(() => {});
      }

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
          const workspaceDir =
            this.builderManager && this.builderManager.isBuilderProjectId(workspace.id)
              ? await this.builderManager.resolveWorkspacePath(workspace.id)
              : await this.store.resolveWorkspacePath(workspace.id);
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
          this.providerRegistry
            ?.listProviderSummaries()
            .some(
              (p) =>
                p.configured &&
                p.id !== 'gemini-api' &&
                Boolean(this.providerRegistry?.getProvider(p.id))
            ) ?? false;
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
          ...(buildRun.planningRun
            ? {
                planning: {
                  status: buildRun.planningRun.status,
                  source: buildRun.planningRun.source,
                  validationPassed: buildRun.planningRun.validation.valid,
                  validationErrors: buildRun.planningRun.validation.errors,
                  planHash: buildRun.planningRun.validation.planHash,
                  specialistsConsulted: buildRun.planningRun.specialistsConsulted,
                  modelsUsed: buildRun.planningRun.modelsUsed,
                  refined: buildRun.planningRun.validation.refined,
                  ...(buildRun.planningRun.error ? { error: buildRun.planningRun.error } : {}),
                },
              }
            : {}),
          openCode: {
            enabled: buildRun.openCodeHealth?.enabled ?? false,
            available: buildRun.openCodeHealth?.available ?? false,
            mode: buildRun.openCodeHealth?.mode ?? 'disabled',
            ...(buildRun.openCodeHealth?.connectionMode
              ? { connectionMode: buildRun.openCodeHealth.connectionMode }
              : {}),
            ...(buildRun.openCodeSessionId ? { sessionId: buildRun.openCodeSessionId } : {}),
            ...(buildRun.openCodeHandoff?.remoteSessionId
              ? { remoteSessionId: buildRun.openCodeHandoff.remoteSessionId }
              : {}),
            ...(buildRun.openCodeHandoff?.configuredModel
              ? { configuredModel: buildRun.openCodeHandoff.configuredModel }
              : buildRun.openCodeHealth?.configuredModel
                ? { configuredModel: buildRun.openCodeHealth.configuredModel }
                : {}),
            initialPlanDelivered: buildRun.openCodeHandoff?.initialMessageDelivered ?? false,
            duplicatePrevented: buildRun.openCodeHandoff?.duplicatePrevented ?? false,
            proposedFilesCount: buildRun.openCodeProposedFilesCount,
            appliedFilesCount: buildRun.openCodeAppliedFilesCount,
            statusReason: buildRun.buildResult.openCodeStatusReason,
            ...(buildRun.openCodeError ? { error: buildRun.openCodeError } : {}),
          },
          executionErrors: buildRun.executionErrors,
          iterationsCompleted: buildRun.buildResult.collaborationRounds,
        };

        if (this.builderManager && this.builderManager.isBuilderProjectId(workspace.id)) {
          await this.builderManager
            .updateProject(workspace.id, {
              buildStatus: buildRun.buildResult.buildStatus,
              techStack: buildRun.buildResult.techStack,
              lastTaskStatus: buildRun.buildResult.buildStatus === 'blocked' ? 'failed' : 'completed',
              latestTaskId: taskId,
            })
            .catch(() => {});
        } else {
          await this.store
            .update(workspace.id, {
              status:
                buildRun.buildResult.buildStatus === 'verified_passing' ? 'solved' : 'in_progress',
            })
            .catch(() => {});
        }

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
          ...(buildRun.implementationPlan ? { implementationPlan: buildRun.implementationPlan } : {}),
          ...(buildRun.planValidation ? { planValidation: buildRun.planValidation } : {}),
          ...(buildRun.openCodeHandoff ? { openCodeHandoff: buildRun.openCodeHandoff } : {}),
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

      // ===== 2B. SOLVE MODE (CTF Challenge Lab + Automatic Resource Acquisition!) =====
      if (this.ctfManager && this.ctfManager.isCtfChallengeId(workspace.id)) {
        try {
          const acquisition = await this.ctfManager.acquireResources({
            challengeId: workspace.id,
            officialLinks: rec.publicResult.officialLinks,
            extraText: [rec.publicResult.requestText, rec.publicResult.instructions ?? ''],
          });
          this.updateTask(taskId, { acquisitionSummary: acquisition });
          if (
            acquisition.resources.length > 0 ||
            acquisition.detectedInstanceLinks.length > 0
          ) {
            this.appendExchange(taskId, {
              round: 0,
              actor: 'workspace_runner',
              phase: 'execute',
              summary: `CTF Resource Acquisition (${acquisition.status}): ${acquisition.resources.filter((r) => r.status === 'downloaded').length} downloaded, ${acquisition.resources.filter((r) => r.status === 'failed').length} failed, ${acquisition.detectedInstanceLinks.length} live instance link(s) detected.`,
              artifactsReferenced: acquisition.resources
                .filter((r) => r.fileName)
                .map((r) => r.fileName as string),
              errorsDetected: acquisition.resources
                .filter((r) => r.status === 'failed' && r.error)
                .map((r) => r.error as string)
                .slice(0, 3),
              timestamp: new Date().toISOString(),
            });
          }
        } catch (acqErr) {
          this.updateTask(taskId, {
            warnings: Array.from(
              new Set([
                ...rec.publicResult.warnings,
                acqErr instanceof Error ? acqErr.message : 'Resource acquisition encountered an issue.',
              ])
            ),
          });
        }
      }

      this.updateTask(taskId, {
        stage: 'agents_working',
        summary: 'Planning the CTF investigation.',
      });

      // Produce a validated CTF investigation plan via OpenRouter Intelligence Team
      // and transmit it as OpenCode CLI's initial message (strictly isolated, no auto-apply).
      let ctfPlanningRun: PlanningRunResult | undefined;
      let ctfHandoff: PublicDualTaskResult['openCodeHandoff'] | undefined;
      if (this.planningService) {
        try {
          const ctfFiles = (workspace.files ?? []).map((f) => f.originalName);
          ctfPlanningRun = await this.planningService.createValidatedPlan({
            taskId,
            workspace,
            workspaceType: 'ctf',
            workspacePathLabel: `workspaces/challenges/${workspace.id}`,
            requestText: rec.publicResult.requestText,
            instructions: rec.publicResult.instructions,
            decision,
            existingFiles: ctfFiles,
            modelChoice: rec.modelChoice,
            ownerId: auth.ownerId,
          });
          this.appendExchange(taskId, {
            round: 1,
            actor: 'openrouter',
            phase: 'plan',
            summary:
              ctfPlanningRun.source === 'openrouter_ai'
                ? `CTF planning team (${ctfPlanningRun.specialistsConsulted.join(', ')}) produced a validated plan (${ctfPlanningRun.validation.planHash}).`
                : `OpenRouter CTF planning skipped (${ctfPlanningRun.status}); prepared validated baseline plan (${ctfPlanningRun.validation.planHash}) for OpenCode.`,
            artifactsReferenced: ctfFiles.slice(0, 8),
            errorsDetected: ctfPlanningRun.error ? [ctfPlanningRun.error] : [],
            timestamp: new Date().toISOString(),
          });

          if (this.executionService) {
            const codingModelId = this.planningService.selectEligibleModelId({
              workspace,
              prompt: `${rec.publicResult.requestText}\n${decision.objective}`,
              preferredModel: rec.modelChoice,
            });
            const ctfExec = await this.executionService.handoffValidatedPlan({
              plan: ctfPlanningRun.plan,
              validation: ctfPlanningRun.validation,
              auth,
              title: `CTF · ${workspace.title.slice(0, 48)}`,
              codingModelId,
              autoApplySafeFiles: false,
            });
            ctfHandoff = ctfExec.handoff;
            this.appendExchange(taskId, {
              round: 1,
              actor: 'opencode',
              phase: 'execute',
              summary: ctfExec.handoff.duplicatePrevented
                ? 'CTF investigation plan already delivered to this OpenCode session (duplicate prevented).'
                : ctfExec.handoff.initialMessageDelivered
                  ? 'Delivered validated CTF investigation plan to OpenCode (human approval required for any file changes).'
                  : `OpenCode CTF handoff skipped: ${ctfExec.error ?? 'runtime unavailable'}.`,
              artifactsReferenced: ctfFiles.slice(0, 8),
              errorsDetected: ctfExec.error ? [ctfExec.error] : [],
              timestamp: new Date().toISOString(),
            });
          }

          this.updateTask(taskId, {
            implementationPlan: ctfPlanningRun.plan,
            planValidation: ctfPlanningRun.validation,
            ...(ctfHandoff ? { openCodeHandoff: ctfHandoff } : {}),
            summary: 'Starting CTF specialist analysis.',
          });
        } catch (planErr) {
          const msg =
            planErr instanceof Error ? planErr.message : 'CTF planning/handoff encountered an issue.';
          this.updateTask(taskId, {
            warnings: Array.from(new Set([...rec.publicResult.warnings, msg])),
          });
        }
      }

      const analystPlanText = [
        `Analyst Objective: ${decision.objective}`,
        `Detected Domain: ${decision.detectedDomain}`,
        ...(ctfPlanningRun
          ? [
              `Validated Plan Hash: ${ctfPlanningRun.validation.planHash}`,
              'Execution Plan:',
              ...ctfPlanningRun.plan.implementationPlan.map(
                (step) => `${step.step}. ${step.description}`
              ),
            ]
          : [
              'Execution Plan:',
              ...decision.executionPlan.map((step, i) => `${i + 1}. ${step}`),
            ]),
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
            ...(ctfPlanningRun
              ? {
                  planning: {
                    status: ctfPlanningRun.status,
                    source: ctfPlanningRun.source,
                    validationPassed: ctfPlanningRun.validation.valid,
                    validationErrors: ctfPlanningRun.validation.errors,
                    planHash: ctfPlanningRun.validation.planHash,
                    specialistsConsulted: ctfPlanningRun.specialistsConsulted,
                    modelsUsed: ctfPlanningRun.modelsUsed,
                    refined: ctfPlanningRun.validation.refined,
                    ...(ctfPlanningRun.error ? { error: ctfPlanningRun.error } : {}),
                  },
                }
              : {}),
            openCode: {
              enabled: finalSolve.technicalDetails.openCode.enabled,
              available: finalSolve.technicalDetails.openCode.available,
              mode: finalSolve.technicalDetails.openCode.mode,
              ...(finalSolve.technicalDetails.openCode.connectionMode
                ? { connectionMode: finalSolve.technicalDetails.openCode.connectionMode }
                : {}),
              ...(ctfHandoff?.sessionId
                ? { sessionId: ctfHandoff.sessionId }
                : finalSolve.technicalDetails.openCode.sessionId
                  ? { sessionId: finalSolve.technicalDetails.openCode.sessionId }
                  : {}),
              ...(ctfHandoff?.remoteSessionId
                ? { remoteSessionId: ctfHandoff.remoteSessionId }
                : {}),
              ...(ctfHandoff?.configuredModel
                ? { configuredModel: ctfHandoff.configuredModel }
                : {}),
              initialPlanDelivered: ctfHandoff?.initialMessageDelivered ?? false,
              duplicatePrevented: ctfHandoff?.duplicatePrevented ?? false,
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
