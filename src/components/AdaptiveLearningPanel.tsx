import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  GraduationCap,
  HelpCircle,
  Lightbulb,
  Loader2,
  Send,
  ShieldAlert,
} from 'lucide-react';
import type {
  AdaptiveLearningStateResponse,
  Challenge,
  ProgressiveHintLevel,
} from '@shared/types';
import {
  askLearningAssistant,
  fetchLearningState,
  revealProgressiveHint,
  updateLearningConcept,
} from '@/api/client';

interface AdaptiveLearningPanelProps {
  challenge: Challenge;
  selectedModelId?: string;
  initialState?: AdaptiveLearningStateResponse | null;
  initialLoading?: boolean;
  initialError?: string | null;
}

const HINT_LEVELS: Array<{ level: ProgressiveHintLevel; label: string; subtitle: string }> = [
  { level: 1, label: 'Level 1 · Conceptual Direction', subtitle: 'Concept orientation' },
  { level: 2, label: 'Level 2 · Focus Area', subtitle: 'Where to inspect' },
  { level: 3, label: 'Level 3 · Technical Strategy', subtitle: 'Verification strategy' },
  { level: 4, label: 'Level 4 · Detailed Walkthrough', subtitle: 'Methodology outline' },
];

export function AdaptiveLearningPanel({
  challenge,
  selectedModelId = 'auto',
  initialState = null,
  initialLoading,
  initialError = null,
}: AdaptiveLearningPanelProps) {
  const [state, setState] = useState<AdaptiveLearningStateResponse | null>(initialState);
  const [loading, setLoading] = useState<boolean>(
    initialLoading !== undefined ? initialLoading : initialState === null
  );
  const [error, setError] = useState<string | null>(initialError);
  const [question, setQuestion] = useState<string>('');
  const [asking, setAsking] = useState<boolean>(false);
  const [revealingLevel, setRevealingLevel] = useState<ProgressiveHintLevel | null>(null);
  const [updatingConcept, setUpdatingConcept] = useState<string | null>(null);

  const loadState = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchLearningState(challenge.id);
      setState(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load learning workspace.');
    } finally {
      setLoading(false);
    }
  }, [challenge.id]);

  useEffect(() => {
    if (initialState !== null || initialLoading !== undefined) {
      return;
    }
    let active = true;
    fetchLearningState(challenge.id)
      .then((res) => {
        if (!active) return;
        setState(res);
        setError(null);
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to load learning workspace.');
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
  }, [challenge.id, initialState, initialLoading]);

  const handleRevealHint = async (level: ProgressiveHintLevel) => {
    setRevealingLevel(level);
    setError(null);
    try {
      const res = await revealProgressiveHint(
        challenge.id,
        level,
        selectedModelId !== 'auto' ? selectedModelId : undefined
      );
      setState((prev) => {
        if (!prev) return prev;
        const exists = prev.revealedHints.some((h) => h.level === res.hint.level);
        const revealedHints = exists
          ? prev.revealedHints
          : [...prev.revealedHints, res.hint].sort((a, b) => a.level - b.level);
        return {
          ...prev,
          revealedHints,
          learningProgress: res.learningProgress,
        };
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reveal progressive hint.');
    } finally {
      setRevealingLevel(null);
    }
  };

  const handleAsk = async (e?: React.FormEvent, overrideQuestion?: string) => {
    if (e) e.preventDefault();
    const promptText = (overrideQuestion ?? question).trim();
    if (!promptText) return;
    setAsking(true);
    setError(null);
    try {
      const res = await askLearningAssistant(challenge.id, {
        question: promptText,
        modelChoice: selectedModelId !== 'auto' ? selectedModelId : undefined,
      });
      setState((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          messages: [...prev.messages, res.userMessage, res.assistantMessage],
          learningProgress: res.learningProgress,
        };
      });
      if (!overrideQuestion) {
        setQuestion('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to get assistant explanation.');
    } finally {
      setAsking(false);
    }
  };

  const handleToggleReview = async (concept: string, currentlyNeedsReview: boolean) => {
    setUpdatingConcept(concept);
    setError(null);
    try {
      const learningProgress = await updateLearningConcept(
        challenge.id,
        concept,
        !currentlyNeedsReview
      );
      setState((prev) => (prev ? { ...prev, learningProgress } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update concept status.');
    } finally {
      setUpdatingConcept(null);
    }
  };

  const revealedHints = state?.revealedHints ?? [];
  const messages = state?.messages ?? [];
  const progress = state?.learningProgress;

  return (
    <section className="space-y-6 rounded-2xl border border-white/10 bg-[#0b1120]/85 p-5 backdrop-blur-md sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-white/10 pb-4">
        <div>
          <div className="flex items-center gap-2">
            <GraduationCap className="h-4 w-4 text-cyan-300" />
            <h2 className="font-display text-base font-semibold text-white">
              Adaptive Learning Assistant & Progressive Hints
            </h2>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            {state?.aiStatusMessage ??
              'Per-challenge educational guidance grounded in workspace facts. Auto-execution disabled.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span className="font-mono tabular-nums">
            {state ? `${state.stepsCompletedCount}/${state.totalStepsCount} steps done` : '0 steps'}
          </span>
          <span aria-hidden="true">·</span>
          <span className="font-mono tabular-nums">
            {progress ? `${progress.questionsAnswered} Q&A` : '0 Q&A'}
          </span>
          <span aria-hidden="true">·</span>
          <span className="font-mono tabular-nums">
            {revealedHints.length}/4 hints opened
          </span>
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
            onClick={() => void loadState()}
            className="rounded-md border border-red-400/30 px-2.5 py-1 text-xs font-medium text-red-100 hover:bg-red-500/20 whitespace-nowrap shrink-0"
          >
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="space-y-3">
          <div className="h-24 animate-pulse rounded-xl bg-white/[0.04]" />
          <div className="h-32 animate-pulse rounded-xl bg-white/[0.04]" />
        </div>
      ) : (
        <div className="space-y-6">
          {/* Descriptive Learning Progress Summary (No invented numeric mastery scores) */}
          <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <BookOpen className="h-4 w-4 text-teal-300" />
                <h3 className="text-xs font-semibold text-white">
                  Challenge Concept Progress (Descriptive Only)
                </h3>
              </div>
              <span className="font-mono text-[11px] tabular-nums text-slate-400">
                Explanations viewed: {progress?.explanationsViewed ?? 0} · Hints requested:{' '}
                {progress?.hintsRequestedLevels.length
                  ? progress.hintsRequestedLevels.map((l) => `L${l}`).join(', ')
                  : 'None'}
              </span>
            </div>

            {progress && progress.conceptsExplored.length > 0 ? (
              <div className="mt-3 space-y-2">
                <p className="text-[11px] text-slate-400">
                  Toggle concepts below if you want to mark them for later review:
                </p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {progress.conceptsExplored.map((concept) => {
                    const needsReview = progress.conceptsNeedingReview.includes(concept);
                    return (
                      <button
                        key={concept}
                        type="button"
                        disabled={updatingConcept === concept}
                        onClick={() => void handleToggleReview(concept, needsReview)}
                        className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                          needsReview
                            ? 'border-amber-400/35 bg-amber-950/20 text-amber-200'
                            : 'border-white/10 bg-slate-900/70 text-slate-200 hover:bg-white/5'
                        }`}
                      >
                        <span className="truncate">{concept}</span>
                        <span className="text-[11px] text-slate-400 shrink-0">
                          {needsReview ? 'Review flagged' : 'Explored'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <p className="mt-2 text-xs text-slate-400">
                Ask a question or reveal a progressive hint to record concepts explored for{' '}
                {challenge.title}.
              </p>
            )}
          </div>

          {/* 4-Level Progressive Hint Controls */}
          <div className="space-y-3 rounded-xl border border-white/10 bg-slate-950/60 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Lightbulb className="h-4 w-4 text-amber-300" />
                <h3 className="text-xs font-semibold text-white">
                  Progressive Hint Ladder (Individual Reveal)
                </h3>
              </div>
              <span className="text-[11px] text-slate-400">
                Only the exact level you request is revealed.
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {HINT_LEVELS.map(({ level, label, subtitle }) => {
                const already = revealedHints.some((h) => h.level === level);
                const busy = revealingLevel === level;
                return (
                  <button
                    key={level}
                    type="button"
                    disabled={revealingLevel !== null}
                    onClick={() => void handleRevealHint(level)}
                    className={`rounded-lg border px-3 py-2.5 text-left transition-colors disabled:opacity-60 ${
                      already
                        ? 'border-cyan-400/35 bg-cyan-950/25 text-cyan-100'
                        : 'border-white/10 bg-slate-900/70 text-slate-200 hover:border-white/25 hover:bg-white/5'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1 text-xs font-semibold">
                      <span>{label}</span>
                      {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-300" /> : null}
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-400">
                      {already ? 'Revealed below' : subtitle}
                    </div>
                  </button>
                );
              })}
            </div>

            {revealedHints.length > 0 ? (
              <div className="divide-y divide-white/10 rounded-lg border border-white/10 bg-slate-900/70">
                {revealedHints.map((hint) => (
                  <div key={hint.id} className="space-y-1.5 p-3.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-cyan-300">{hint.levelTitle}</span>
                      <span className="font-mono text-[11px] text-slate-500">
                        {hint.generationMode === 'ai_assisted' && hint.modelUsed
                          ? hint.modelUsed
                          : 'Deterministic educational guidance'}
                      </span>
                    </div>
                    <p className="leading-relaxed text-slate-200">{hint.content}</p>
                    {hint.evidenceReferences.length > 0 ? (
                      <p className="text-[11px] text-slate-400">
                        Evidence refs: {hint.evidenceReferences.join(' · ')}
                      </p>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          {/* Isolated Per-Challenge Learning Assistant Chat */}
          <div className="space-y-4 rounded-xl border border-white/10 bg-slate-950/60 p-4">
            <div className="flex items-center gap-2">
              <HelpCircle className="h-4 w-4 text-cyan-300" />
              <h3 className="text-xs font-semibold text-white">
                Educational Question & Reasoning Tutor ({challenge.title})
              </h3>
            </div>

            <form onSubmit={(e) => void handleAsk(e)} className="flex flex-col gap-2 sm:flex-row">
              <input
                type="text"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                disabled={asking}
                maxLength={2000}
                placeholder={`Ask why a technique fits ${challenge.title}, what concept applies, or how to verify safely...`}
                aria-label="Ask learning assistant"
                className="flex-1 rounded-lg border border-white/10 bg-slate-900/80 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={asking || !question.trim()}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-all hover:brightness-110 disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                {asking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                {asking ? 'Thinking...' : 'Ask Tutor'}
              </button>
            </form>

            {messages.length === 0 ? (
              <div className="rounded-lg border border-dashed border-white/10 px-4 py-6 text-center text-xs text-slate-400">
                No tutor messages yet for this challenge. Questions asked here stay isolated to{' '}
                <span className="font-mono text-slate-300">{challenge.id}</span>.
              </div>
            ) : (
              <div className="space-y-3">
                {messages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`rounded-xl border p-3.5 text-xs ${
                      msg.role === 'user'
                        ? 'border-cyan-400/20 bg-cyan-950/15 text-slate-100'
                        : 'border-white/10 bg-slate-900/75 text-slate-200'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                      <span className="font-semibold text-cyan-300">
                        {msg.role === 'user' ? 'You' : 'Learning Assistant'}
                      </span>
                      <span className="font-mono tabular-nums">
                        {new Date(msg.createdAt).toLocaleTimeString()}
                        {msg.modelUsed ? ` · ${msg.modelUsed}` : ''}
                      </span>
                    </div>

                    <p className="mt-1.5 whitespace-pre-wrap leading-relaxed">{msg.content}</p>

                    {msg.role === 'assistant' && msg.commonMistakes.length > 0 ? (
                      <div className="mt-2.5 border-t border-white/5 pt-2 text-[11px] text-amber-200/90">
                        <span className="font-semibold">Common pitfalls to watch: </span>
                        {msg.commonMistakes.join(' · ')}
                      </div>
                    ) : null}

                    {msg.role === 'assistant' && msg.evidenceReferences.length > 0 ? (
                      <div className="mt-1.5 text-[11px] text-slate-400">
                        <span className="font-medium text-slate-300">Grounded references: </span>
                        {msg.evidenceReferences.join(' · ')}
                      </div>
                    ) : null}

                    {msg.role === 'assistant' && msg.followUpQuestions.length > 0 ? (
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {msg.followUpQuestions.map((fq, idx) => (
                          <button
                            key={idx}
                            type="button"
                            disabled={asking}
                            onClick={() => void handleAsk(undefined, fq)}
                            className="rounded-md border border-white/10 bg-white/5 px-2.5 py-1 text-left text-[11px] text-cyan-200 transition-colors hover:bg-white/10 disabled:opacity-60"
                          >
                            Ask: {fq}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
