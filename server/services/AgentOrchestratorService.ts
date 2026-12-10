import crypto from 'node:crypto';
import type { AgentRunRecord, CreateAgentRunInput } from '../interfaces/orchestration.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { AgentAnalysisService } from './AgentAnalysisService.js';
import { AgentAnalysisError } from './AgentAnalysisService.js';
import { AgentRunManager } from './AgentRunManager.js';
import { ModelUsageLedger } from './ModelUsageLedger.js';
import { redactProviderSecrets } from '../providers/OpenRouterProvider.js';

export class AgentOrchestratorService {
  private readonly manager: AgentRunManager;
  private readonly ledger: ModelUsageLedger;
  private readonly analysis: AgentAnalysisService;
  private readonly challenges: ChallengeStore;
  private readonly ownerId: string;
  private pumping = false;

  constructor(manager: AgentRunManager, ledger: ModelUsageLedger, analysis: AgentAnalysisService, challenges: ChallengeStore, ownerId: string) {
    this.manager = manager; this.ledger = ledger; this.analysis = analysis; this.challenges = challenges; this.ownerId = ownerId;
  }

  public async init(): Promise<void> { await this.manager.init(); await this.ledger.init(); this.pump(); }

  public async createRun(input: Omit<CreateAgentRunInput, 'ownerId'>): Promise<{ run: AgentRunRecord; duplicate: boolean }> {
    const challenge = await this.challenges.getById(input.challengeId);
    if (!challenge) throw new AgentAnalysisError('Challenge not found.', 404);
    if (challenge.ownerId !== this.ownerId) throw new AgentAnalysisError('Challenge is not owned by this local installation.', 403);
    const saved = await this.manager.create({ ...input, ownerId: this.ownerId });
    this.pump();
    return saved;
  }

  public getRun(runId: string): AgentRunRecord | null { return this.manager.get(runId); }
  public listRuns(limit?: number, offset?: number) { return this.manager.list(limit, offset); }
  public getUsage(runId: string) { return this.ledger.listForRun(runId); }

  public async cancelRun(runId: string): Promise<AgentRunRecord | null> {
    const cancelled = await this.manager.cancel(runId);
    this.pump();
    return cancelled;
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    void (async () => {
      try {
        const page = this.manager.list(500, 0);
        for (const run of page.runs) {
          if (run.state !== 'queued') continue;
          if (!(await this.manager.claimRun(run.id))) break;
          void this.execute(run);
        }
      } finally {
        this.pumping = false;
      }
    })();
  }

  private async execute(run: AgentRunRecord): Promise<void> {
    const signal = this.manager.getSignal(run.id);
    try {
      if (signal?.aborted) throw new Error('Run cancelled.');
      await this.manager.update(run.id, { task: { stage: 'calling_model', message: 'Preparing model selection and analysis.', progress: 25, updatedAt: new Date().toISOString() } });
      const result = await this.analysis.analyzeChallenge({
        challengeId: run.challengeId,
        ownerId: this.ownerId,
        modelChoice: run.request.modelChoice,
        userPrompt: run.request.userPrompt,
        includeFiles: run.request.includeFiles,
        maxOutputTokens: run.request.maxOutputTokens,
        allowPaidTiers: false,
        signal,
        attemptHooks: {
          onAttemptStart: async (_attemptNo, candidate) => {
            if (this.manager.getModelCallCount(run.id) >= 8) throw new Error('Run model-call limit reached.');
            this.ledger.assertCallWithinBudget(run.id, candidate.model.providerId, candidate.model.id, 16_000, run.request.maxOutputTokens ?? 1200);
            this.manager.beginModelCall(run.id);
          },
          onAttemptFinish: async (attempt, usage) => {
            await this.ledger.recordAttempt({
              runId: run.id,
              attemptNumber: attempt.attemptNumber,
              providerId: attempt.providerId,
              modelId: attempt.modelId,
              inputTokens: usage?.promptTokens,
              outputTokens: usage?.completionTokens,
            });
            await this.manager.update(run.id, { attempts: [...(this.manager.get(run.id)?.attempts ?? []), attempt] });
            this.manager.endModelCall(run.id);
          },
        },
      });
      const usage = result.usage;
      if (usage && result.attempts.length > 0) {
        const last = result.attempts[result.attempts.length - 1];
        // Update the successful attempt event with token usage. Event IDs make retries safe.
        await this.ledger.recordAttempt({ runId: run.id, attemptNumber: last.attemptNumber, providerId: last.providerId, modelId: last.modelId, inputTokens: usage.promptTokens, outputTokens: usage.completionTokens });
      }
      if (this.ledger.isOverBudget(run.id)) throw new Error('Recorded estimated usage exceeded the configured run budget.');
      await this.manager.update(run.id, { state: 'completed', task: { stage: 'complete', message: 'Analysis completed.', progress: 100, updatedAt: new Date().toISOString() }, result, attempts: result.attempts });
    } catch (err) {
      const cancelled = signal?.aborted || (err instanceof Error && /cancelled/i.test(err.message));
      const message = redactProviderSecrets(err instanceof Error ? err.message : 'Analysis run failed.').slice(0, 500);
      const attempts = err instanceof AgentAnalysisError ? err.attempts ?? [] : this.manager.get(run.id)?.attempts ?? [];
      if (err instanceof AgentAnalysisError) {
        for (const attempt of attempts) {
          await this.ledger.recordAttempt({ runId: run.id, attemptNumber: attempt.attemptNumber, providerId: attempt.providerId, modelId: attempt.modelId });
        }
      }
      await this.manager.update(run.id, {
        state: cancelled ? 'cancelled' : 'failed', error: message, attempts,
        task: { stage: cancelled ? 'cancelled' : 'error', message, progress: 100, updatedAt: new Date().toISOString() },
      });
    } finally {
      this.manager.releaseRun(run.id);
      this.manager.destroyController(run.id);
      this.pump();
    }
  }
}

export function makeIdempotencyKey(raw?: string): string | undefined {
  if (!raw) return undefined;
  return crypto.createHash('sha256').update(raw).digest('hex');
}
