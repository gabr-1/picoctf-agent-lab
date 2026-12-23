import type {
  AssistantConversation,
  BuilderProjectRecord,
  PublicDualTaskResult,
  PublicSolveResult,
} from '../../shared/types.js';

export interface UserRecord {
  id: number;
  uid: string;
  email: string;
  displayName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UserPreferencesRecord {
  theme: 'dark' | 'system' | 'high-contrast';
  compactMode: boolean;
  reduceMotion: boolean;
  notifyOnComplete: boolean;
  autoExpandTechnicalDetails: boolean;
  updatedAt: string;
}

export interface UserRepository {
  upsertUser(input: { uid: string; email: string; displayName?: string | null }): Promise<UserRecord>;
  getByUid(uid: string): Promise<UserRecord | null>;
  getPreferencesByUid(uid: string): Promise<UserPreferencesRecord | null>;
  savePreferencesByUid(
    uid: string,
    email: string,
    prefs: Omit<UserPreferencesRecord, 'updatedAt'>
  ): Promise<UserPreferencesRecord>;
}

export interface ProjectRepository {
  listProjects(ownerId?: string): Promise<BuilderProjectRecord[]>;
  getProjectById(projectId: string): Promise<BuilderProjectRecord | null>;
  upsertProject(project: BuilderProjectRecord): Promise<BuilderProjectRecord>;
  deleteProject(projectId: string): Promise<boolean>;
}

export interface PersistedTaskRecord {
  ownerId: string;
  cancelled: boolean;
  publicResult: PublicDualTaskResult;
}

export interface TaskHistoryRepository {
  listTasks(): Promise<PersistedTaskRecord[]>;
  getTaskById(taskId: string): Promise<PersistedTaskRecord | null>;
  upsertTask(record: PersistedTaskRecord): Promise<void>;
  deleteByWorkspaceId(workspaceId: string): Promise<number>;
}

export interface PersistedSolveRecord {
  ownerId: string;
  cancelled: boolean;
  publicResult: PublicSolveResult;
}

export interface SolveRunRepository {
  listSolveRuns(): Promise<PersistedSolveRecord[]>;
  getSolveRunById(solveId: string): Promise<PersistedSolveRecord | null>;
  upsertSolveRun(record: PersistedSolveRecord): Promise<void>;
  deleteByChallengeId(challengeId: string): Promise<number>;
}

export interface WorkspaceMetadataRecord<T = Record<string, unknown>> {
  platform: 'builder' | 'ctf' | 'opencode' | 'shared';
  metadataType: string;
  scopeKey: string;
  ownerId?: string | null;
  workspaceId: string;
  payload: T;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceMetadataRepository {
  get<T = Record<string, unknown>>(
    metadataType: string,
    scopeKey: string
  ): Promise<WorkspaceMetadataRecord<T> | null>;
  listByType<T = Record<string, unknown>>(metadataType: string): Promise<WorkspaceMetadataRecord<T>[]>;
  upsert<T = Record<string, unknown>>(input: {
    platform: 'builder' | 'ctf' | 'opencode' | 'shared';
    metadataType: string;
    scopeKey: string;
    ownerId?: string | null;
    workspaceId: string;
    payload: T;
  }): Promise<void>;
  delete(metadataType: string, scopeKey: string): Promise<boolean>;
  deleteByWorkspace(metadataType: string, workspaceId: string, ownerId?: string): Promise<number>;
}

export interface AssistantConversationRepository {
  listConversations(ownerId?: string): Promise<AssistantConversation[]>;
  getConversation(id: string): Promise<AssistantConversation | null>;
  upsertConversation(conv: AssistantConversation, ownerId?: string): Promise<void>;
  deleteConversation(id: string): Promise<boolean>;
}
