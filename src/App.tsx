import { useCallback, useEffect, useState } from 'react';
import {
  Menu,
  MessageSquare,
  Plus,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  buildNavRoute,
  parseAppRoute,
  type AppPrimaryNav,
} from '@shared/workspaceRoutes';
import {
  type Challenge,
  type ModelCapability,
  type ModelsCatalogueResponse,
  type PublicDualTaskResult,
  type PublicSolveResult,
  type SystemConfigurationReport,
} from '@shared/types';
import {
  cancelSolve,
  createChallenge,
  deleteChallenge,
  detectStoredChallengeInstance,
  fetchChallenges,
  fetchDualTasks,
  fetchModelsCatalogue,
  fetchSolveHistory,
  fetchSolveStatus,
  fetchSystemConfig,
  refreshModelsCatalogue,
  retrySolve,
  revalidateSystemConfig,
  setApiAuthToken,
  subscribeAuthState,
  updateChallenge,
  uploadChallengeFile,
} from './api/client';
import { AssistantView } from './components/AssistantView';
import {
  ChallengeFormModal,
  type ChallengeModalSubmitPayload,
} from './components/ChallengeFormModal';
import { ChallengesView } from './components/ChallengesView';
import { OpenCodeCliWorkspace } from './components/OpenCodeCliWorkspace';
import { SettingsView } from './components/SettingsView';
import { SolveResultPanel } from './components/SolveResultPanel';
import {
  loadUiPreferences,
  saveUiPreferences,
  type UiPreferences,
} from './preferences';

type PrimaryNav = AppPrimaryNav;

const LAST_SOLVE_STORAGE_KEY = 'picoctf_last_solve_id';
const LAST_CHALLENGE_STORAGE_KEY = 'b345t_last_challenge_id';
const LAST_CONVERSATION_STORAGE_KEY = 'b345t_last_conversation_id';

const NAV_ITEMS: Array<{ id: PrimaryNav; label: string }> = [
  { id: 'cli', label: 'CTF Agent' },
  { id: 'challenges', label: 'Challenges' },
  { id: 'assistant', label: 'Assistant' },
  { id: 'history', label: 'History' },
  { id: 'settings', label: 'Settings' },
];

const SOLVE_OUTCOME_LABEL: Record<PublicSolveResult['outcome'], string> = {
  pending: 'Running',
  flag_found: 'Verified Flag',
  not_verified: 'Not Verified',
  failed: 'Stopped',
};

const SOLVE_OUTCOME_CLASS: Record<PublicSolveResult['outcome'], string> = {
  pending: 'text-cyan-300',
  flag_found: 'text-emerald-400',
  not_verified: 'text-amber-300',
  failed: 'text-amber-300',
};

function readStorageKey(key: string): string | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorageKey(key: string, value: string | null): void {
  try {
    if (typeof window === 'undefined') return;
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

export function App() {
  const initialRoute =
    typeof window !== 'undefined' ? parseAppRoute(window.location.pathname) : null;

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [primaryNav, setPrimaryNav] = useState<PrimaryNav>(() =>
    initialRoute && typeof window !== 'undefined' && window.location.pathname !== '/'
      ? initialRoute.nav
      : 'cli'
  );
  const [uiPreferences, setUiPreferences] = useState<UiPreferences>(() => loadUiPreferences());
  const [completionNotice, setCompletionNotice] = useState<string | null>(null);

  const [activeChallengeId, setActiveChallengeId] = useState<string | null>(
    () => initialRoute?.challengeId ?? readStorageKey(LAST_CHALLENGE_STORAGE_KEY)
  );
  const [activeAssistantConversationId, setActiveAssistantConversationId] = useState<string | null>(
    () => initialRoute?.conversationId ?? readStorageKey(LAST_CONVERSATION_STORAGE_KEY)
  );

  const [ctfTaskHistory, setCtfTaskHistory] = useState<PublicDualTaskResult[]>([]);
  const [activeSolveRun, setActiveSolveRun] = useState<PublicSolveResult | null>(null);
  const [solveHistory, setSolveHistory] = useState<PublicSolveResult[]>([]);
  const [retryingSolveId, setRetryingSolveId] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [challenges, setChallenges] = useState<Challenge[]>([]);
  const [loadingChallenges, setLoadingChallenges] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingChallenge, setEditingChallenge] = useState<Challenge | null>(null);
  const [submittingModal, setSubmittingModal] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const [systemConfig, setSystemConfig] = useState<SystemConfigurationReport | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [validatingConfig, setValidatingConfig] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);

  const [modelsCatalogue, setModelsCatalogue] = useState<ModelsCatalogueResponse | null>(null);
  const [loadingModels, setLoadingModels] = useState(true);
  const [refreshingModels, setRefreshingModels] = useState(false);

  const [authRequired, setAuthRequired] = useState<boolean>(false);
  const [hasAuthToken, setHasAuthToken] = useState<boolean>(false);
  const [authTokenDraft, setAuthTokenDraft] = useState<string>('');

  const loadChallenges = useCallback(async () => {
    setLoadingChallenges(true);
    setLoadError(null);
    try {
      const items = await fetchChallenges();
      setChallenges(items);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load challenges.');
    } finally {
      setLoadingChallenges(false);
    }
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      const [runs, tasks] = await Promise.all([
        fetchSolveHistory(30).catch(() => [] as PublicSolveResult[]),
        fetchDualTasks(30).catch(() => [] as PublicDualTaskResult[]),
      ]);
      setSolveHistory(runs);
      setCtfTaskHistory(tasks.filter((t) => t.mode === 'SOLVE' || t.platform === 'ctf'));
    } catch {
      // Non-fatal
    }
  }, []);

  const loadSystemConfig = useCallback(async () => {
    setLoadingConfig(true);
    setConfigError(null);
    try {
      const report = await fetchSystemConfig();
      setSystemConfig(report);
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : 'Failed to load configuration status.');
    } finally {
      setLoadingConfig(false);
    }
  }, []);

  const handleRevalidateConfig = useCallback(async () => {
    setValidatingConfig(true);
    setConfigError(null);
    try {
      const report = await revalidateSystemConfig();
      setSystemConfig(report);
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : 'Failed to validate environment configuration.');
    } finally {
      setValidatingConfig(false);
    }
  }, []);

  const handleRefreshModels = useCallback(async () => {
    setRefreshingModels(true);
    try {
      const refreshed = await refreshModelsCatalogue({
        search: '',
        freeOnly: true,
        capability: '' as ModelCapability | '',
        limit: 60,
      });
      setModelsCatalogue(refreshed);
    } catch {
      // Non-fatal; SettingsView shows current catalogue status
    } finally {
      setRefreshingModels(false);
    }
  }, []);

  useEffect(() => {
    return subscribeAuthState((next) => {
      setAuthRequired(next.authRequired);
      setHasAuthToken(next.hasToken);
    });
  }, []);

  // Poll active running solve run until terminal state
  useEffect(() => {
    if (!activeSolveRun || activeSolveRun.status !== 'running') return;
    let active = true;
    const interval = setInterval(async () => {
      try {
        const updated = await fetchSolveStatus(activeSolveRun.solveId);
        if (active && updated) {
          setActiveSolveRun(updated);
          if (updated.status !== 'running') {
            if (uiPreferences.notifyOnComplete) {
              setCompletionNotice(
                updated.verified && updated.verifiedFlag
                  ? `Verified flag found for "${updated.challengeTitle}".`
                  : `Solve finished for "${updated.challengeTitle}" (${SOLVE_OUTCOME_LABEL[updated.outcome]}).`
              );
            }
            void loadHistory();
            void loadChallenges();
          }
        }
      } catch {
        // Ignore transient polling errors
      }
    }, 1500);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [activeSolveRun, loadChallenges, loadHistory, uiPreferences.notifyOnComplete]);

  // Persist last solve run id across page refreshes
  useEffect(() => {
    if (activeSolveRun?.solveId) {
      writeStorageKey(LAST_SOLVE_STORAGE_KEY, activeSolveRun.solveId);
    }
  }, [activeSolveRun?.solveId]);

  // Initial hydration (challenges, CTF history, system configuration, models)
  useEffect(() => {
    let active = true;

    fetchChallenges()
      .then((items) => {
        if (active) {
          setChallenges(items);
          setLoadError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setLoadError(err instanceof Error ? err.message : 'Failed to load challenges.');
        }
      })
      .finally(() => {
        if (active) {
          setLoadingChallenges(false);
        }
      });

    fetchDualTasks(30)
      .then((tasks) => {
        if (active) {
          setCtfTaskHistory(tasks.filter((t) => t.mode === 'SOLVE' || t.platform === 'ctf'));
        }
      })
      .catch(() => {
        // Non-fatal
      });

    fetchSolveHistory(30)
      .then((runs) => {
        if (!active) return;
        setSolveHistory(runs);
        const savedSolveId = readStorageKey(LAST_SOLVE_STORAGE_KEY);
        if (savedSolveId) {
          fetchSolveStatus(savedSolveId)
            .then((found) => {
              if (active && found) setActiveSolveRun(found);
            })
            .catch(() => {
              if (active && runs.length > 0 && runs[0].status === 'running') {
                setActiveSolveRun(runs[0]);
              }
            });
        }
      })
      .catch(() => {
        // Non-fatal
      });

    fetchSystemConfig()
      .then((report) => {
        if (active) {
          setSystemConfig(report);
          setConfigError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setConfigError(
            err instanceof Error ? err.message : 'Failed to load configuration status.'
          );
        }
      })
      .finally(() => {
        if (active) {
          setLoadingConfig(false);
        }
      });

    fetchModelsCatalogue({
      search: '',
      freeOnly: true,
      limit: 60,
    })
      .then((catalogue) => {
        if (active) setModelsCatalogue(catalogue);
      })
      .catch(() => {
        // Non-fatal
      })
      .finally(() => {
        if (active) setLoadingModels(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const syncRouteUrl = useCallback(
    (
      nav: PrimaryNav,
      ids?: { challengeId?: string | null; conversationId?: string | null },
      replace = false
    ) => {
      if (typeof window === 'undefined') return;
      try {
        const nextPath = buildNavRoute(nav, ids);
        if (window.location.pathname !== nextPath) {
          if (replace) {
            window.history.replaceState({}, '', nextPath);
          } else {
            window.history.pushState({}, '', nextPath);
          }
        }
      } catch {
        // Ignore history restrictions in sandboxed environments
      }
    },
    []
  );

  const navigateTo = useCallback(
    (
      nav: PrimaryNav,
      ids?: { challengeId?: string | null; conversationId?: string | null },
      replace = false
    ) => {
      const nextChallengeId =
        ids && 'challengeId' in ids ? (ids.challengeId ?? null) : activeChallengeId;
      const nextConvId =
        ids && 'conversationId' in ids
          ? (ids.conversationId ?? null)
          : activeAssistantConversationId;

      if (ids && 'challengeId' in ids) {
        setActiveChallengeId(nextChallengeId);
        writeStorageKey(LAST_CHALLENGE_STORAGE_KEY, nextChallengeId);
      }
      if (ids && 'conversationId' in ids) {
        setActiveAssistantConversationId(nextConvId);
        writeStorageKey(LAST_CONVERSATION_STORAGE_KEY, nextConvId);
      }

      setPrimaryNav(nav);
      setMobileMenuOpen(false);
      setHistoryError(null);

      syncRouteUrl(
        nav,
        {
          challengeId: nextChallengeId,
          conversationId: nextConvId,
        },
        replace
      );

      if (nav === 'challenges' || nav === 'cli') void loadChallenges();
      if (nav === 'history') void loadHistory();
      if (nav === 'settings') void loadSystemConfig();
    },
    [
      activeAssistantConversationId,
      activeChallengeId,
      loadChallenges,
      loadHistory,
      loadSystemConfig,
      syncRouteUrl,
    ]
  );

  // Browser back/forward popstate support
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const parsed = parseAppRoute(window.location.pathname);
      setPrimaryNav(parsed.nav);
      if (parsed.challengeId) {
        setActiveChallengeId(parsed.challengeId);
        writeStorageKey(LAST_CHALLENGE_STORAGE_KEY, parsed.challengeId);
      }
      if (parsed.conversationId) {
        setActiveAssistantConversationId(parsed.conversationId);
        writeStorageKey(LAST_CONVERSATION_STORAGE_KEY, parsed.conversationId);
      }
      setMobileMenuOpen(false);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const openCliWorkspace = useCallback(
    (challengeId: string | null) => {
      navigateTo('cli', { challengeId });
    },
    [navigateTo]
  );

  const openAssistantConversation = useCallback(
    (conversationId: string | null) => {
      navigateTo('assistant', conversationId ? { conversationId } : undefined);
    },
    [navigateTo]
  );

  const handleOpenNewChallengeModal = () => {
    setEditingChallenge(null);
    setModalError(null);
    setModalOpen(true);
  };

  const handleCancelSolve = async (solveId: string) => {
    try {
      const cancelled = await cancelSolve(solveId);
      setActiveSolveRun(cancelled);
      void loadHistory();
    } catch {
      // Ignore
    }
  };

  const handleRetrySolve = async (solveId: string) => {
    setRetryingSolveId(solveId);
    setHistoryError(null);
    try {
      const nextRun = await retrySolve(solveId);
      setActiveSolveRun(nextRun);
      navigateTo('history');
      void loadHistory();
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'Unable to retry solve run.');
    } finally {
      setRetryingSolveId(null);
    }
  };

  const handleUnlockWithToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = authTokenDraft.trim();
    if (!clean) return;
    setApiAuthToken(clean);
    setAuthTokenDraft('');
    await Promise.all([
      loadChallenges(),
      loadHistory(),
      loadSystemConfig(),
      handleRefreshModels(),
    ]);
  };

  const handleModalSubmit = async (payload: ChallengeModalSubmitPayload) => {
    setSubmittingModal(true);
    setModalError(null);
    try {
      const { clearInstance, ...cleanPayload } = payload;
      if (editingChallenge) {
        const updated = await updateChallenge(editingChallenge.id, {
          ...cleanPayload,
          ...(clearInstance ? { instance: null } : {}),
        });
        setChallenges((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      } else {
        const created = await createChallenge(cleanPayload);
        setChallenges((prev) => [created, ...prev]);
        openCliWorkspace(created.id);
      }
      setModalOpen(false);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Unable to save challenge.');
    } finally {
      setSubmittingModal(false);
    }
  };

  const handleChallengeDelete = async (id: string) => {
    await deleteChallenge(id);
    setChallenges((prev) => prev.filter((c) => c.id !== id));
    setSolveHistory((prev) => prev.filter((r) => r.challengeId !== id));
    if (activeSolveRun?.challengeId === id) {
      setActiveSolveRun(null);
      writeStorageKey(LAST_SOLVE_STORAGE_KEY, null);
    }
    if (activeChallengeId === id) {
      setActiveChallengeId(null);
      writeStorageKey(LAST_CHALLENGE_STORAGE_KEY, null);
    }
  };

  const handleFileUpload = async (challengeId: string, file: File) => {
    const uploaded = await uploadChallengeFile(challengeId, file);
    setChallenges((prev) =>
      prev.map((c) =>
        c.id === challengeId
          ? { ...c, files: [...c.files, uploaded], updatedAt: new Date().toISOString() }
          : c
      )
    );
    try {
      const detectedRes = await detectStoredChallengeInstance(challengeId);
      setChallenges((prev) =>
        prev.map((c) => (c.id === detectedRes.challenge.id ? detectedRes.challenge : c))
      );
    } catch {
      // Non-fatal
    }
  };

  const renderHistoryView = () => (
    <div className="mx-auto max-w-5xl space-y-8">
      <div>
        <h1 className="font-display text-xl font-semibold tracking-tight text-slate-100">
          Session &amp; Solve History
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Review previous CTF analyses, verified flags, and open saved challenge sessions in CTF Agent.
        </p>
      </div>

      {historyError ? (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/35 bg-rose-950/35 px-4 py-3 text-xs text-rose-100"
        >
          {historyError}
        </div>
      ) : null}

      {activeSolveRun ? (
        <SolveResultPanel
          key={`${activeSolveRun.solveId}-${String(uiPreferences.autoExpandTechnicalDetails)}`}
          solveRun={activeSolveRun}
          retrying={retryingSolveId === activeSolveRun.solveId}
          defaultDetailsOpen={uiPreferences.autoExpandTechnicalDetails}
          onCancel={(solveId) => void handleCancelSolve(solveId)}
          onRetry={(solveId) => void handleRetrySolve(solveId)}
          onInspectWorkspace={(challengeId) => openCliWorkspace(challengeId)}
          onReset={() => {
            setActiveSolveRun(null);
            writeStorageKey(LAST_SOLVE_STORAGE_KEY, null);
          }}
        />
      ) : null}

      {solveHistory.length > 0 ? (
        <section className="overflow-hidden rounded-2xl border border-white/10 bg-[#0b1120]/85">
          <div className="border-b border-white/10 px-6 py-3 text-xs font-semibold text-slate-300">
            Previous CTF Analyses ({solveHistory.length})
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-white/10 text-xs font-medium text-slate-400">
                  <th className="px-6 py-3">Challenge</th>
                  <th className="px-4 py-3">Outcome</th>
                  <th className="px-4 py-3">Flag</th>
                  <th className="px-6 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {solveHistory.map((run) => (
                  <tr key={run.solveId} className="hover:bg-white/[0.025]">
                    <td className="px-6 py-3.5">
                      <div className="font-medium text-slate-100">{run.challengeTitle}</div>
                      <div className="mt-0.5 text-xs text-slate-500">
                        {run.detectedCategory} · {new Date(run.startedAt).toLocaleString()}
                      </div>
                    </td>
                    <td
                      className={`px-4 py-3.5 text-xs font-medium whitespace-nowrap ${
                        SOLVE_OUTCOME_CLASS[run.outcome]
                      }`}
                    >
                      {SOLVE_OUTCOME_LABEL[run.outcome]}
                    </td>
                    <td className="px-4 py-3.5 font-mono text-xs text-slate-300">
                      {run.verified && run.verifiedFlag ? (
                        <span className="select-all text-emerald-300">{run.verifiedFlag}</span>
                      ) : (
                        <span className="text-slate-500">—</span>
                      )}
                    </td>
                    <td className="px-6 py-3.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setActiveSolveRun(run)}
                          className="rounded-md px-2 py-1 text-xs font-medium text-cyan-300 hover:bg-white/5 hover:text-cyan-200"
                        >
                          Details
                        </button>
                        {run.challengeId ? (
                          <button
                            type="button"
                            onClick={() => openCliWorkspace(run.challengeId)}
                            className="rounded-md px-2 py-1 text-xs font-medium text-blue-300 hover:bg-white/5 hover:text-blue-200"
                          >
                            Open
                          </button>
                        ) : null}
                        {!run.verified && run.status !== 'running' ? (
                          <button
                            type="button"
                            disabled={retryingSolveId === run.solveId}
                            onClick={() => void handleRetrySolve(run.solveId)}
                            className="inline-flex items-center gap-1 rounded-md border border-white/15 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-white/5 disabled:opacity-50"
                          >
                            <RotateCcw className="h-3 w-3" />
                            <span>Retry</span>
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {ctfTaskHistory.length > 0 ? (
        <section className="overflow-hidden rounded-2xl border border-white/10 bg-[#0b1120]/85">
          <div className="border-b border-white/10 px-6 py-3 text-xs font-semibold text-slate-300">
            Challenge Runs ({ctfTaskHistory.length})
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-white/10 text-xs font-medium text-slate-400">
                  <th className="px-6 py-3">Challenge &amp; Summary</th>
                  <th className="px-4 py-3">Workspace</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-6 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {ctfTaskHistory.map((task) => {
                  const summary =
                    task.summary || task.analystDecision?.objective || task.requestText.slice(0, 96);
                  const resultText =
                    task.solveResult?.verified && task.solveResult.verifiedFlag
                      ? task.solveResult.verifiedFlag
                      : task.status === 'running'
                        ? 'Running'
                        : task.status === 'failed'
                          ? 'Failed'
                          : 'Completed';
                  const resultClass = task.solveResult?.verified
                    ? 'text-emerald-300'
                    : task.status === 'running'
                      ? 'text-cyan-300'
                      : task.status === 'failed'
                        ? 'text-red-300'
                        : 'text-slate-300';
                  return (
                    <tr key={task.taskId} className="hover:bg-white/[0.025]">
                      <td className="max-w-xs px-6 py-3.5">
                        <div className="truncate font-medium text-slate-100">{task.title}</div>
                        <div className="mt-0.5 truncate text-xs text-slate-400">{summary}</div>
                        <div className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                          {new Date(task.startedAt).toLocaleString()}
                        </div>
                      </td>
                      <td className="px-4 py-3.5 font-mono text-[11px] whitespace-nowrap text-slate-400">
                        {task.workspaceId ? task.workspaceId.slice(0, 14) : '—'}
                      </td>
                      <td className={`px-4 py-3.5 text-xs font-medium whitespace-nowrap ${resultClass}`}>
                        <span className={task.solveResult?.verified ? 'select-all font-mono' : ''}>
                          {resultText}
                        </span>
                      </td>
                      <td className="px-6 py-3.5 text-right whitespace-nowrap">
                        {task.workspaceId && task.workspaceId !== 'pending' ? (
                          <button
                            type="button"
                            onClick={() => openCliWorkspace(task.workspaceId)}
                            className="rounded-md px-2 py-1 text-xs font-medium text-blue-300 hover:bg-white/5 hover:text-blue-200"
                          >
                            Open
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {ctfTaskHistory.length === 0 && solveHistory.length === 0 ? (
        <section className="rounded-2xl border border-white/10 bg-[#0b1120]/85 px-6 py-10 text-center">
          <p className="text-sm font-medium text-slate-200">No challenge runs yet</p>
          <p className="mt-1 text-xs text-slate-400">
            Open CTF Agent or create a challenge to begin analyzing artifacts and recording verified flags.
          </p>
        </section>
      ) : null}

      {challenges.length > 0 ? (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-[#0b1120]/85 px-5 py-4">
          <p className="text-xs text-slate-300">
            {challenges.length} saved {challenges.length === 1 ? 'challenge' : 'challenges'} available in CTF Agent.
          </p>
          <button
            type="button"
            onClick={() => navigateTo('challenges')}
            className="text-xs font-medium text-blue-300 hover:text-blue-200"
          >
            View Challenges
          </button>
        </section>
      ) : null}
    </div>
  );

  const handleUiPreferencesChange = useCallback((next: UiPreferences) => {
    setUiPreferences(next);
    saveUiPreferences(next);
  }, []);

  const themeClass =
    uiPreferences.theme === 'high-contrast'
      ? 'lab-theme-high-contrast'
      : uiPreferences.theme === 'system'
        ? 'lab-theme-system-light'
        : '';

  return (
    <div
      className={`lab-ambient-backdrop flex min-h-screen flex-col text-slate-100 ${themeClass} ${
        uiPreferences.compactMode ? 'lab-ui-compact' : ''
      } ${uiPreferences.reduceMotion ? 'lab-ui-reduce-motion' : ''}`}
    >
      <div aria-hidden="true" className="lab-grid-overlay pointer-events-none fixed inset-0 z-0" />

      {/* CTF Agent Platform Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-white/[0.06] bg-[#050811]/95 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-[1600px] items-center justify-between gap-4 px-4 sm:px-6">
          {/* Left: Wordmark */}
          <button
            type="button"
            onClick={() => navigateTo('cli')}
            className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md font-display text-sm font-semibold tracking-tight text-slate-100 transition-colors hover:text-white focus-visible:ring-2 focus-visible:ring-blue-400/60 focus-visible:outline-none"
          >
            <ShieldCheck className="h-4 w-4 text-blue-400" />
            <span>B345T 44</span>
          </button>

          {/* Center: 5 CTF Agent destinations */}
          <nav
            className="hidden items-center gap-6 overflow-x-auto text-xs font-medium md:flex"
            aria-label="Main navigation"
          >
            {NAV_ITEMS.map((item) => {
              const isActive = primaryNav === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateTo(item.id)}
                  className={`shrink-0 whitespace-nowrap border-b-2 py-1 transition-colors ${
                    isActive
                      ? 'border-blue-400 text-slate-50'
                      : 'border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          {/* Right: Primary CTF action */}
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={handleOpenNewChallengeModal}
              className="hidden h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-blue-500/40 bg-blue-600/20 px-3 text-xs font-medium text-blue-100 transition-colors hover:bg-blue-600/35 sm:inline-flex"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Challenge</span>
            </button>

            <button
              type="button"
              onClick={() => setMobileMenuOpen((prev) => !prev)}
              className="rounded-lg border border-white/10 bg-white/5 p-2 text-slate-300 transition-colors hover:text-white md:hidden"
              aria-label="Toggle navigation menu"
            >
              {mobileMenuOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {mobileMenuOpen ? (
          <div className="border-t border-white/10 bg-[#080d17] px-4 py-3 md:hidden">
            <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
              {NAV_ITEMS.map((item) => {
                const isActive = primaryNav === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => navigateTo(item.id)}
                    className={`rounded-lg px-3 py-2 text-left text-sm font-medium ${
                      isActive ? 'bg-white/10 text-slate-50' : 'text-slate-300 hover:bg-white/5'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  handleOpenNewChallengeModal();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600/25 px-3 py-2 text-left text-sm font-medium text-blue-100 hover:bg-blue-600/40 sm:hidden"
              >
                <Plus className="h-4 w-4" />
                <span>New Challenge</span>
              </button>
            </div>
          </div>
        ) : null}
      </header>

      {/* Main Content */}
      <main
        className={`relative z-10 mx-auto w-full flex-1 px-4 py-4 sm:px-6 ${
          primaryNav === 'cli' ? 'max-w-[1680px]' : 'max-w-6xl sm:py-7'
        }`}
      >
        {authRequired ? (
          <form
            onSubmit={(e) => void handleUnlockWithToken(e)}
            className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/35 bg-amber-950/35 px-4 py-3 text-xs text-amber-100"
          >
            <div>
              <p className="font-semibold text-amber-200">Operator Access Token Required</p>
              <p className="text-amber-200/80">
                Server bearer authentication is enabled. Enter your operator token (held in memory only).
              </p>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="password"
                value={authTokenDraft}
                onChange={(e) => setAuthTokenDraft(e.target.value)}
                placeholder="Enter TERMINAL_ACCESS_TOKEN"
                aria-label="Operator access token"
                className="rounded-lg border border-white/15 bg-slate-950/80 px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-400/60 focus:outline-none"
              />
              <button
                type="submit"
                className="whitespace-nowrap rounded-lg bg-blue-500 px-3 py-1.5 font-semibold text-white hover:bg-blue-400"
              >
                Unlock
              </button>
            </div>
          </form>
        ) : hasAuthToken ? (
          <div className="mb-4 flex items-center justify-end gap-2 text-[11px] text-slate-400">
            <span>Operator session active (in-memory)</span>
            <button
              type="button"
              onClick={() => setApiAuthToken('')}
              className="rounded border border-white/10 px-2 py-0.5 text-slate-300 hover:bg-white/5"
            >
              Lock
            </button>
          </div>
        ) : null}

        {completionNotice ? (
          <div
            role="status"
            className="mb-5 flex items-center justify-between gap-3 rounded-xl border border-emerald-500/35 bg-emerald-950/30 px-4 py-2.5 text-xs text-emerald-100"
          >
            <span>{completionNotice}</span>
            <button
              type="button"
              onClick={() => setCompletionNotice(null)}
              className="rounded border border-white/15 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-white/10"
            >
              Dismiss
            </button>
          </div>
        ) : null}

        {primaryNav === 'cli' ? (
          <OpenCodeCliWorkspace
            challenges={challenges}
            selectedChallengeId={activeChallengeId ?? challenges[0]?.id ?? null}
            onSelectChallenge={(id) => openCliWorkspace(id)}
            onCreateNewChallenge={handleOpenNewChallengeModal}
            onUploadChallengeFile={handleFileUpload}
            onOpenSettings={() => navigateTo('settings')}
            onChallengesChanged={() => void loadChallenges()}
          />
        ) : primaryNav === 'challenges' ? (
          <ChallengesView
            challenges={challenges}
            loading={loadingChallenges}
            error={loadError}
            lastOpenedChallengeId={activeChallengeId}
            onRefresh={() => void loadChallenges()}
            onOpenChallenge={(id) => openCliWorkspace(id)}
            onNewChallenge={handleOpenNewChallengeModal}
            onDeleteChallenge={(id) => void handleChallengeDelete(id)}
          />
        ) : primaryNav === 'assistant' ? (
          <AssistantView
            conversationId={activeAssistantConversationId}
            onSelectConversationId={(convId) => openAssistantConversation(convId)}
            onOpenSettings={() => navigateTo('settings')}
          />
        ) : primaryNav === 'history' ? (
          renderHistoryView()
        ) : (
          <SettingsView
            key={systemConfig ? 'settings-ready' : 'settings-loading'}
            config={systemConfig}
            loading={loadingConfig}
            validating={validatingConfig}
            error={configError}
            onRetry={() => void loadSystemConfig()}
            onRevalidate={handleRevalidateConfig}
            onConfigUpdated={setSystemConfig}
            onKeyConfigured={() => void handleRefreshModels()}
            modelsCatalogue={modelsCatalogue}
            loadingModels={loadingModels}
            refreshingModels={refreshingModels}
            onRefreshModels={() => void handleRefreshModels()}
            uiPreferences={uiPreferences}
            onUiPreferencesChange={handleUiPreferencesChange}
          />
        )}
      </main>

      <footer className="relative z-10 border-t border-white/[0.05] py-5 text-center text-xs text-slate-500">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 sm:px-8">
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-blue-400/75" />
            <span>Authorized CTF challenges and isolated workspaces only.</span>
          </span>
          <span className="font-mono text-slate-600">B345T 44</span>
        </div>
      </footer>

      {modalOpen ? (
        <ChallengeFormModal
          key={editingChallenge ? editingChallenge.id : 'new'}
          editingChallenge={editingChallenge}
          submitting={submittingModal}
          error={modalError}
          onClose={() => setModalOpen(false)}
          onSubmit={handleModalSubmit}
        />
      ) : null}

      {primaryNav !== 'cli' && primaryNav !== 'assistant' && !modalOpen ? (
        <button
          type="button"
          onClick={() => {
            navigateTo('assistant');
            if (typeof window !== 'undefined') {
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }
          }}
          aria-label="Open B345T 44 Assistant"
          title="B345T 44 Assistant"
          className="group fixed right-4 bottom-5 z-50 flex h-14 w-14 items-center justify-center rounded-full bg-gradient-to-br from-blue-500 to-cyan-400 text-slate-950 shadow-[0_10px_32px_rgba(59,130,246,0.45)] ring-2 ring-blue-200/40 transition-all duration-200 hover:scale-105 hover:brightness-110 hover:shadow-[0_12px_40px_rgba(59,130,246,0.65)] focus:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-[#060913] active:scale-95 sm:right-6 sm:bottom-6"
        >
          <MessageSquare
            className="h-6 w-6 transition-transform duration-200 group-hover:scale-110"
            aria-hidden="true"
          />
          <span className="pointer-events-none absolute right-17 hidden whitespace-nowrap rounded-lg border border-white/10 bg-[#0b1120]/95 px-2.5 py-1.5 text-xs font-medium text-slate-100 opacity-0 shadow-xl backdrop-blur-md transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100 sm:block">
            B345T 44 Assistant
          </span>
        </button>
      ) : null}
    </div>
  );
}

export default App;
