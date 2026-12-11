import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ChallengeLearningState,
  ChallengeProfile,
  EvidenceNotebookEntry,
  EvidenceRelationship,
  HypothesisRecord,
  InvestigationPlan,
  InvestigationTimelineEntry,
  LearningConversationMessage,
  PlanAdaptationEvent,
  RevealedHintRecord,
  SolutionExplanationReport,
  VerificationAssessment,
} from '../../shared/types.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

export interface Stage5WorkspaceRecord {
  ownerId: string;
  challengeId: string;
  profile: ChallengeProfile | null;
  plan: InvestigationPlan | null;
  planAdaptations: PlanAdaptationEvent[];
  evidenceItems: EvidenceNotebookEntry[];
  evidenceRelationships: EvidenceRelationship[];
  hypotheses: HypothesisRecord[];
  timelineEvents: InvestigationTimelineEntry[];
  conversations: LearningConversationMessage[];
  revealedHints: RevealedHintRecord[];
  learningProgress: ChallengeLearningState;
  verificationAssessments: VerificationAssessment[];
  reports: SolutionExplanationReport[];
  createdAt: string;
  updatedAt: string;
}

function createEmptyLearningProgress(): ChallengeLearningState {
  return {
    conceptsExplored: [],
    hintsRequestedLevels: [],
    explanationsViewed: 0,
    questionsAnswered: 0,
    conceptsNeedingReview: [],
    lastActivityAt: null,
  };
}

function createEmptyRecord(ownerId: string, challengeId: string): Stage5WorkspaceRecord {
  const now = new Date().toISOString();
  return {
    ownerId,
    challengeId,
    profile: null,
    plan: null,
    planAdaptations: [],
    evidenceItems: [],
    evidenceRelationships: [],
    hypotheses: [],
    timelineEvents: [],
    conversations: [],
    revealedHints: [],
    learningProgress: createEmptyLearningProgress(),
    verificationAssessments: [],
    reports: [],
    createdAt: now,
    updatedAt: now,
  };
}

function isValidRecord(value: unknown): value is Stage5WorkspaceRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Partial<Stage5WorkspaceRecord>;
  return (
    typeof obj.ownerId === 'string' &&
    obj.ownerId.trim().length > 0 &&
    typeof obj.challengeId === 'string' &&
    SAFE_ID_REGEX.test(obj.challengeId) &&
    Array.isArray(obj.evidenceItems) &&
    Array.isArray(obj.hypotheses)
  );
}

/**
 * Single-process persistent JSON store for Stage 5 per-(owner, challenge) workspace state.
 * Uses serialized atomic writes and isolates records strictly by ownerId and challengeId.
 */
export class Stage5WorkspaceStore {
  private readonly dirPath: string;
  private readonly filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private startupWarnings: string[] = [];

  constructor(dataDir: string) {
    this.dirPath = path.resolve(dataDir, 'stage5');
    this.filePath = path.join(this.dirPath, 'workspaces.json');
  }

  public async init(): Promise<void> {
    await fs.mkdir(this.dirPath, { recursive: true });
    this.startupWarnings = [];
    await this.enqueueWrite(async () => {
      const { records, corrupted } = await this.readAllSafe();
      if (corrupted) {
        this.startupWarnings.push(
          'Recovered Stage 5 workspace store from corrupted JSON; unreadable entries were discarded.'
        );
        await this.writeAll(records);
        return;
      }
      try {
        await fs.access(this.filePath);
      } catch {
        await this.writeAll([]);
      }
    });
  }

  public getStartupWarnings(): string[] {
    return [...this.startupWarnings];
  }

  public async getRecord(
    ownerId: string,
    challengeId: string
  ): Promise<Stage5WorkspaceRecord> {
    if (!SAFE_ID_REGEX.test(challengeId)) {
      throw new Error('Invalid challenge identifier.');
    }
    const { records } = await this.readAllSafe();
    const match = records.find(
      (r) => r.ownerId === ownerId && r.challengeId === challengeId
    );
    return match ? structuredClone(match) : createEmptyRecord(ownerId, challengeId);
  }

  public async mutateRecord(
    ownerId: string,
    challengeId: string,
    mutator: (record: Stage5WorkspaceRecord) => Stage5WorkspaceRecord | void
  ): Promise<Stage5WorkspaceRecord> {
    if (!SAFE_ID_REGEX.test(challengeId)) {
      throw new Error('Invalid challenge identifier.');
    }

    let saved: Stage5WorkspaceRecord = createEmptyRecord(ownerId, challengeId);

    await this.enqueueWrite(async () => {
      const { records } = await this.readAllSafe();
      const idx = records.findIndex(
        (r) => r.ownerId === ownerId && r.challengeId === challengeId
      );
      const existing =
        idx >= 0 ? structuredClone(records[idx]) : createEmptyRecord(ownerId, challengeId);

      const maybeNext = mutator(existing);
      const next = maybeNext ?? existing;
      next.ownerId = ownerId;
      next.challengeId = challengeId;
      next.updatedAt = new Date().toISOString();

      if (idx >= 0) {
        records[idx] = next;
      } else {
        records.push(next);
      }
      await this.writeAll(records);
      saved = structuredClone(next);
    });

    return saved;
  }

  public async deleteRecord(ownerId: string, challengeId: string): Promise<void> {
    if (!SAFE_ID_REGEX.test(challengeId)) {
      return;
    }
    await this.enqueueWrite(async () => {
      const { records } = await this.readAllSafe();
      const next = records.filter(
        (r) => !(r.ownerId === ownerId && r.challengeId === challengeId)
      );
      if (next.length !== records.length) {
        await this.writeAll(next);
      }
    });
  }

  private async enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async readAllSafe(): Promise<{
    records: Stage5WorkspaceRecord[];
    corrupted: boolean;
  }> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return { records: [], corrupted: true };
      }
      const valid = parsed.filter(isValidRecord);
      return {
        records: valid,
        corrupted: valid.length !== parsed.length,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { records: [], corrupted: false };
      }
      return { records: [], corrupted: true };
    }
  }

  private async writeAll(records: Stage5WorkspaceRecord[]): Promise<void> {
    await fs.mkdir(this.dirPath, { recursive: true });
    const tmpFile = path.join(
      this.dirPath,
      `workspaces.${crypto.randomUUID()}.tmp`
    );
    await fs.writeFile(tmpFile, JSON.stringify(records, null, 2), 'utf-8');
    await fs.rename(tmpFile, this.filePath);
  }
}
