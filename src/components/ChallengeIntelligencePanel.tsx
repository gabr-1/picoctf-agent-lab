import { useCallback, useEffect, useState } from 'react';
import {
  Compass,
  GitBranch,
  ListChecks,
  Loader2,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import {
  INVESTIGATION_STEP_STATUSES,
  type Challenge,
  type ChallengeIntelligenceResponse,
  type InvestigationStepStatus,
} from '@shared/types';
import {
  adaptInvestigationPlan,
  fetchChallengeIntelligence,
  generateChallengeProfile,
  generateInvestigationPlan,
  updateInvestigationStep,
} from '@/api/client';

interface ChallengeIntelligencePanelProps {
  challenge: Challenge;
  selectedModelId?: string;
  refreshTrigger?: number;
  onPlanUpdated?: (completedCount: number, totalCount: number) => void;
  initialData?: ChallengeIntelligenceResponse | null;
  initialLoading?: boolean;
  initialError?: string | null;
}

const STEP_STATUS_LABELS: Record<InvestigationStepStatus, string> = {
  pending: 'Pending',
  in_progress: 'In Progress',
  completed: 'Completed',
  skipped: 'Skipped',
  blocked: 'Blocked',
};

const STEP_STATUS_COLOR: Record<InvestigationStepStatus, string> = {
  pending: 'text-slate-400',
  in_progress: 'text-cyan-300',
  completed: 'text-emerald-400',
  skipped: 'text-slate-500',
  blocked: 'text-amber-300',
};

export function ChallengeIntelligencePanel({
  challenge,
  selectedModelId = 'auto',
  refreshTrigger = 0,
  onPlanUpdated,
  initialData = null,
  initialLoading,
  initialError = null,
}: ChallengeIntelligencePanelProps) {
  const [data, setData] = useState<ChallengeIntelligenceResponse | null>(initialData);
  const [loading, setLoading] = useState<boolean>(
    initialLoading !== undefined ? initialLoading : initialData === null
  );
  const [working, setWorking] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(initialError);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [savingStepId, setSavingStepId] = useState<string | null>(null);

  const syncProgressCallback = useCallback(
    (intel: ChallengeIntelligenceResponse | null) => {
      if (!onPlanUpdated) return;
      const steps = intel?.plan?.steps ?? [];
      onPlanUpdated(
        steps.filter((s) => s.status === 'completed').length,
        steps.length
      );
    },
    [onPlanUpdated]
  );

  const loadIntelligence = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchChallengeIntelligence(challenge.id);
      setData(res);
      syncProgressCallback(res);
      if (res.plan) {
        const drafts: Record<string, string> = {};
        for (const s of res.plan.steps) {
          drafts[s.stepId] = s.userObservations;
        }
        setNoteDrafts(drafts);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load challenge intelligence.');
    } finally {
      setLoading(false);
    }
  }, [challenge.id, syncProgressCallback]);

  useEffect(() => {
    if (initialData !== null || initialLoading !== undefined) {
      return;
    }
    let active = true;
    fetchChallengeIntelligence(challenge.id)
      .then((res) => {
        if (!active) return;
        setData(res);
        setError(null);
        syncProgressCallback(res);
        if (res.plan) {
          const drafts: Record<string, string> = {};
          for (const s of res.plan.steps) {
            drafts[s.stepId] = s.userObservations;
          }
          setNoteDrafts(drafts);
        }
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to load challenge intelligence.');
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [challenge.id, refreshTrigger, syncProgressCallback, initialData, initialLoading]);

  const handleGenerateProfileAndPlan = async () => {
    setWorking(true);
    setError(null);
    try {
      const profile = await generateChallengeProfile(challenge.id, {
        modelChoice: selectedModelId,
      });
      const plan = await generateInvestigationPlan(challenge.id, false);
      const next: ChallengeIntelligenceResponse = {
        profile,
        plan,
        adaptations: data?.adaptations ?? [],
        aiAvailable: data?.aiAvailable ?? profile.generationMode === 'ai_assisted',
      };
      setData(next);
      syncProgressCallback(next);
      const drafts: Record<string, string> = {};
      for (const s of plan.steps) {
        drafts[s.stepId] = s.userObservations;
      }
      setNoteDrafts(drafts);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate intelligence profile.');
    } finally {
      setWorking(false);
    }
  };

  const handleStepUpdate = async (
    stepId: string,
    patch: { status?: InvestigationStepStatus; userObservations?: string }
  ) => {
    setSavingStepId(stepId);
    setError(null);
    try {
      const updatedPlan = await updateInvestigationStep(challenge.id, stepId, patch);
      setData((prev) => {
        const next = prev
          ? { ...prev, plan: updatedPlan }
          : { profile: null, plan: updatedPlan, adaptations: [], aiAvailable: false };
        syncProgressCallback(next);
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save step update.');
    } finally {
      setSavingStepId(null);
    }
  };

  const handleAdaptPlan = async () => {
    setWorking(true);
    setError(null);
    try {
      const { plan, adaptation } = await adaptInvestigationPlan(challenge.id);
      setData((prev) => {
        const next: ChallengeIntelligenceResponse = {
          profile: prev?.profile ?? null,
          plan,
          adaptations: [adaptation, ...(prev?.adaptations ?? [])],
          aiAvailable: prev?.aiAvailable ?? false,
        };
        syncProgressCallback(next);
        return next;
      });
      const drafts: Record<string, string> = { ...noteDrafts };
      for (const s of plan.steps) {
        if (drafts[s.stepId] === undefined) {
          drafts[s.stepId] = s.userObservations;
        }
      }
      setNoteDrafts(drafts);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to adapt investigation plan.');
    } finally {
      setWorking(false);
    }
  };

  const profile = data?.profile ?? null;
  const plan = data?.plan ?? null;
  const completedCount = plan?.steps.filter((s) => s.status === 'completed').length ?? 0;
  const totalCount = plan?.steps.length ?? 0;

  return (
    <section className="space-y-6 rounded-2xl border border-white/10 bg-[#0b1120]/85 p-5 backdrop-blur-md sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-white/10 pb-4">
        <div>
          <div className="flex items-center gap-2">
            <Compass className="h-4 w-4 text-cyan-300" />
            <h2 className="font-display text-base font-semibold text-white">
              Guided Challenge Intelligence & Investigation Plan
            </h2>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span>
              {data?.aiAvailable
                ? 'AI enhancement available (free-first)'
                : 'Deterministic offline analyzer active'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {totalCount > 0 ? `${completedCount}/${totalCount} steps complete` : 'Plan not created'}
            </span>
            <span aria-hidden="true">·</span>
            <span>Auto-execution disabled</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={working || loading}
            onClick={() => void handleGenerateProfileAndPlan()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-3.5 py-2 text-xs font-semibold text-slate-950 transition-all hover:brightness-110 disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            {working ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            {profile ? 'Refresh Intelligence & Plan' : 'Generate Profile & Plan'}
          </button>

          {plan ? (
            <button
              type="button"
              disabled={working || loading}
              onClick={() => void handleAdaptPlan()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-white/10 disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              <GitBranch className="h-3.5 w-3.5 text-teal-300" />
              Adapt Plan from Evidence
            </button>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="flex items-start justify-between gap-3 rounded-xl border border-red-500/30 bg-red-950/35 px-4 py-3 text-xs text-red-200">
          <div className="flex items-start gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 text-red-300 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadIntelligence()}
            className="rounded-md border border-red-400/30 px-2.5 py-1 text-xs font-medium text-red-100 hover:bg-red-500/20 whitespace-nowrap shrink-0"
          >
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="space-y-3">
          <div className="h-20 animate-pulse rounded-xl bg-white/[0.04]" />
          <div className="h-32 animate-pulse rounded-xl bg-white/[0.04]" />
        </div>
      ) : !profile && !plan ? (
        <div className="rounded-xl border border-dashed border-white/10 bg-slate-950/40 px-5 py-8 text-center">
          <p className="text-sm font-medium text-slate-200">
            No Challenge Intelligence profile generated yet
          </p>
          <p className="mt-1 text-xs text-slate-400">
            Generate a structured profile to classify the challenge, separate known facts from hypotheses, estimate difficulty, and build an editable step-by-step investigation plan.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {profile ? (
            <div className="space-y-4">
              {profile.aiUnavailableReason ? (
                <div className="rounded-lg border border-amber-400/25 bg-amber-950/25 px-3.5 py-2.5 text-xs text-amber-200">
                  {profile.aiUnavailableReason}
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4 lg:col-span-2">
                  <h3 className="text-xs font-semibold text-cyan-300">Challenge Summary</h3>
                  <p className="mt-2 text-sm leading-relaxed text-slate-200">{profile.summary}</p>
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-400">
                    <span className="font-medium text-slate-200">
                      Classification: {profile.classification.primaryCategory}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>Confidence: {profile.classification.confidence.replace('_', ' ')}</span>
                    <span aria-hidden="true">·</span>
                    <span>Concepts: {profile.relevantConcepts.join(' / ')}</span>
                  </div>
                  <p className="mt-1.5 text-xs text-slate-400">{profile.classification.rationale}</p>
                </div>

                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
                  <h3 className="text-xs font-semibold text-teal-300">
                    Difficulty Estimate (Advisory Only)
                  </h3>
                  <p className="mt-2 font-display text-lg font-semibold capitalize text-white">
                    {profile.difficultyAssessment.estimatedDifficulty}
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-slate-400">
                    {profile.difficultyAssessment.rationale}
                  </p>
                  <div className="mt-3 border-t border-white/5 pt-2.5 text-xs text-slate-400">
                    <span className="font-medium text-slate-300">Prerequisites: </span>
                    {profile.learningPrerequisites.join(' · ')}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
                <div className="rounded-xl border border-emerald-400/20 bg-emerald-950/10 p-4">
                  <h3 className="text-xs font-semibold text-emerald-300">
                    Known Facts & Workspace Evidence
                  </h3>
                  <ul className="mt-2 space-y-1.5 text-xs text-slate-200">
                    {profile.knownInformation.map((fact) => (
                      <li key={fact.id}>
                        <span className="font-mono text-[11px] text-emerald-300/90">
                          [{fact.provenance === 'challenge_fact' ? 'Challenge Fact' : 'Workspace'}]
                        </span>{' '}
                        {fact.text}
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="rounded-xl border border-amber-400/20 bg-amber-950/10 p-4">
                  <h3 className="text-xs font-semibold text-amber-300">
                    Hypotheses & Directions (Unverified)
                  </h3>
                  <ul className="mt-2 list-disc space-y-1.5 pl-4 text-xs text-slate-200">
                    {profile.aiHypotheses.length > 0 ? (
                      profile.aiHypotheses.map((h, i) => <li key={i}>{h}</li>)
                    ) : (
                      profile.investigationDirections.map((d, i) => <li key={i}>{d}</li>)
                    )}
                  </ul>
                </div>

                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
                  <h3 className="text-xs font-semibold text-slate-200">
                    Unknown Information & Initial Questions
                  </h3>
                  <ul className="mt-2 list-disc space-y-1.5 pl-4 text-xs text-slate-300">
                    {profile.unknownInformation.map((u, i) => (
                      <li key={`u-${i}`}>{u}</li>
                    ))}
                    {profile.initialQuestions.map((q, i) => (
                      <li key={`q-${i}`} className="text-cyan-200/90">
                        {q}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          ) : null}

          {plan ? (
            <div className="space-y-4 border-t border-white/10 pt-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <ListChecks className="h-4 w-4 text-cyan-300" />
                  <h3 className="font-display text-sm font-semibold text-white">
                    Structured Investigation Plan
                  </h3>
                </div>
                <span className="font-mono text-xs tabular-nums text-slate-400">
                  {completedCount} of {totalCount} steps completed
                </span>
              </div>

              <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-900">
                <div
                  className="h-full bg-gradient-to-r from-cyan-400 to-teal-400 transition-all duration-200"
                  style={{
                    width: totalCount > 0 ? `${Math.round((completedCount / totalCount) * 100)}%` : '0%',
                  }}
                />
              </div>

              <div className="divide-y divide-white/10 rounded-xl border border-white/10 bg-slate-950/60">
                {plan.steps.map((step) => {
                  const isRecommended = plan.recommendedNextStepId === step.stepId;
                  const draft = noteDrafts[step.stepId] ?? step.userObservations;
                  return (
                    <div key={step.stepId} className="space-y-3 p-4">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-xs font-semibold tabular-nums text-cyan-300">
                              Step {step.stepNumber}
                            </span>
                            <h4 className="text-sm font-semibold text-white">{step.title}</h4>
                            {isRecommended ? (
                              <span className="text-xs font-medium text-teal-300">
                                · Recommended next
                              </span>
                            ) : null}
                            {step.adaptedFromEvidence ? (
                              <span className="text-xs text-amber-300">· Evidence-adapted</span>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                            <span className={STEP_STATUS_COLOR[step.status]}>
                              {STEP_STATUS_LABELS[step.status]}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span className="capitalize">Est. {step.estimatedDifficulty}</span>
                            <span aria-hidden="true">·</span>
                            <span>{step.relevantConcepts.join(' / ')}</span>
                          </div>
                        </div>

                        <select
                          aria-label={`Status for step ${step.stepNumber}`}
                          value={step.status}
                          disabled={savingStepId === step.stepId}
                          onChange={(e) =>
                            void handleStepUpdate(step.stepId, {
                              status: e.target.value as InvestigationStepStatus,
                            })
                          }
                          className="rounded-lg border border-white/10 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 focus:border-cyan-400/60 focus:outline-none"
                        >
                          {INVESTIGATION_STEP_STATUSES.map((st) => (
                            <option key={st} value={st} className="bg-slate-900">
                              {STEP_STATUS_LABELS[st]}
                            </option>
                          ))}
                        </select>
                      </div>

                      <p className="text-xs leading-relaxed text-slate-300">{step.objective}</p>
                      <div className="grid grid-cols-1 gap-3 text-xs text-slate-400 md:grid-cols-2">
                        <div>
                          <span className="font-medium text-slate-300">Why it matters: </span>
                          {step.whyItMatters}
                        </div>
                        <div>
                          <span className="font-medium text-slate-300">Completion criteria: </span>
                          {step.completionCriteria}
                        </div>
                      </div>

                      {step.suggestedManualChecks.length > 0 ? (
                        <div className="text-xs text-slate-400">
                          <span className="font-medium text-slate-300">
                            Manual sandbox checks (run manually if needed):{' '}
                          </span>
                          <span className="font-mono text-cyan-200/85">
                            {step.suggestedManualChecks.join(' | ')}
                          </span>
                        </div>
                      ) : null}

                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                        <input
                          type="text"
                          value={draft}
                          onChange={(e) =>
                            setNoteDrafts((prev) => ({
                              ...prev,
                              [step.stepId]: e.target.value,
                            }))
                          }
                          placeholder="Record observations for this step..."
                          aria-label={`Observations for step ${step.stepNumber}`}
                          className="flex-1 rounded-lg border border-white/10 bg-slate-900/80 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
                        />
                        <button
                          type="button"
                          disabled={savingStepId === step.stepId}
                          onClick={() =>
                            void handleStepUpdate(step.stepId, {
                              userObservations: draft,
                            })
                          }
                          className="rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/10 disabled:opacity-60 whitespace-nowrap shrink-0"
                        >
                          {savingStepId === step.stepId ? 'Saving...' : 'Save Note'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {data?.adaptations && data.adaptations.length > 0 ? (
                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
                  <h4 className="text-xs font-semibold text-slate-200">Plan Adaptation History</h4>
                  <ul className="mt-2 space-y-1.5 text-xs text-slate-400">
                    {data.adaptations.map((ad) => (
                      <li key={ad.id}>
                        <span className="font-mono text-slate-500">
                          {new Date(ad.adaptedAt).toLocaleTimeString()}
                        </span>{' '}
                        · {ad.summary}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
