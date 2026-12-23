import { useCallback, useEffect, useState } from 'react';
import {
  ArrowRight,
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
  resolveTaskHandoff,
  type AppDetailsTab,
  type AppPrimaryNav,
} from '@shared/workspaceRoutes';
import {
  type ArchitectureOverviewResponse,
  type BuilderProjectTemplate,
  type Challenge,
  type ChallengeCategory,
  type ChallengeFile,
  type GeneralTaskCategory,
  type ModelCapability,
  type ModelsCatalogueResponse,
  type ProjectWorkspaceSummary,
  type PublicDualTaskResult,
  type PublicSolveResult,
  type SystemConfigurationReport,
} from '@shared/types';
import {
  cancelDualTask,
  cancelSolve,
  clarifyDualTask,
  createBuilderProject,
  createChallenge,
  deleteChallenge,
  deleteChallengeFile,
  deleteProjectWorkspace,
  detectStoredChallengeInstance,
  fetchArchitectureOverview,
  fetchChallenges,
  fetchDualTask,
  fetchDualTasks,
  fetchModelsCatalogue,
  fetchProjects,
  fetchSolveHistory,
  fetchSolveStatus,
  fetchSystemConfig,
  iterateDualTask,
  refreshModelsCatalogue,
  retryDualTask,
  retrySolve,
  revalidateSystemConfig,
  setApiAuthToken,
  startDualTask,
  submitDualTask,
  subscribeAuthState,
  updateBuilderProject,
  updateChallenge,
  uploadBuilderFile,
  uploadChallengeFile,
} from './api/client';
import { ArchitectureView } from './components/ArchitectureView';
import { AssistantView } from './components/AssistantView';
import { BuilderWorkspaceView } from './components/BuilderWorkspaceView';
import {
  ChallengeFormModal,
  type ChallengeModalSubmitPayload,
} from './components/ChallengeFormModal';
import { ChallengeLabView } from './components/ChallengeLabView';
import { ChallengesView } from './components/ChallengesView';
import {
  HeroComposer,
  type ComposerSubmitPayload,
} from './components/HeroComposer';
import { OrchestrationDashboard } from './components/OrchestrationDashboard';
import { ProjectsView } from './components/ProjectsView';
import { SettingsView } from './components/SettingsView';
import { SolveResultPanel } from './components/SolveResultPanel';
import { TaskResultPanel } from './components/TaskResultPanel';
import { TechnicalDetailsView } from './components/TechnicalDetailsView';
import {
  loadUiPreferences,
  saveUiPreferences,
  type UiPreferences,
} from './preferences';

type PrimaryNav = AppPrimaryNav;
type DetailsTab = AppDetailsTab;

const LAST_SOLVE_STORAGE_KEY = 'picoctf_last_solve_id';
const LAST_TASK_STORAGE_KEY = 'picoctf_last_task_id';
const LAST_PROJECT_STORAGE_KEY = 'b345t_last_project_id';
const LAST_CHALLENGE_STORAGE_KEY = 'b345t_last_challenge_id';
const LAST_CONVERSATION_STORAGE_KEY = 'b345t_last_conversation_id';

const TASK_CATEGORY_LABEL: Record<GeneralTaskCategory, string> = {
  NEW_PROJECT: 'New Project',
  MODIFY_PROJECT: 'Modify Project',
  DEBUG_PROJECT: 'Debug Project',
  EXPLAIN_CODE: 'Explain Code',
  AUTOMATE_TASK: 'Automation',
  DATA_ANALYSIS: 'Data Analysis',
  SECURITY_CTF: 'Security / CTF',
  CHALLENGE_ANALYSIS: 'Challenge Analysis',
  GENERAL_ASSISTANCE: 'General Assistance',
  NEEDS_CLARIFICATION: 'Needs Clarification',
  OTHER: 'General Task',
};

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

function deriveChallengeTitle(description: string, category: ChallengeCategory): string {
  const firstLine = description.split(/\r?\n/)[0]?.trim() ?? '';
  if (!firstLine) {
    return `${category} Challenge`;
  }
  return firstLine.length > 54 ? `${firstLine.slice(0, 51)}...` : firstLine;
}

function readLastSolveId(): string | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(LAST_SOLVE_STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

function writeLastSolveId(solveId: string | null): void {
  try {
    if (typeof window === 'undefined') return;
    if (solveId) {
      window.localStorage.setItem(LAST_SOLVE_STORAGE_KEY, solveId);
    } else {
      window.localStorage.removeItem(LAST_SOLVE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

function readLastTaskId(): string | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(LAST_TASK_STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

function writeLastTaskId(taskId: string | null): void {
  try {
    if (typeof window === 'undefined') return;
    if (taskId) {
      window.localStorage.setItem(LAST_TASK_STORAGE_KEY, taskId);
    } else {
      window.localStorage.removeItem(LAST_TASK_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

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
  const [primaryNav, setPrimaryNav] = useState<PrimaryNav>(() => initialRoute?.nav ?? 'home');
  const [detailsTab, setDetailsTab] = useState<DetailsTab>(
    () => initialRoute?.detailsTab ?? 'platforms'
  );
  const [uiPreferences, setUiPreferences] = useState<UiPreferences>(() => loadUiPreferences());
  const [completionNotice, setCompletionNotice] = useState<string | null>(null);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [failedHandoffTask, setFailedHandoffTask] = useState<PublicDualTaskResult | null>(null);

  const [activeProjectId, setActiveProjectId] = useState<string | null>(
    () => initialRoute?.projectId ?? readStorageKey(LAST_PROJECT_STORAGE_KEY)
  );
  const [activeLabChallengeId, setActiveLabChallengeId] = useState<string | null>(
    () => initialRoute?.challengeId ?? readStorageKey(LAST_CHALLENGE_STORAGE_KEY)
  );
  const [activeAssistantConversationId, setActiveAssistantConversationId] = useState<string | null>(
    () => initialRoute?.conversationId ?? readStorageKey(LAST_CONVERSATION_STORAGE_KEY)
  );
  const [newProjectModalOpen, setNewProjectModalOpen] = useState(false);
  const [newProjectTitle, setNewProjectTitle] = useState('');
  const [newProjectDesc, setNewProjectDesc] = useState('');
  const [newProjectTemplate, setNewProjectTemplate] = useState<BuilderProjectTemplate>('web');
  const [creatingProject, setCreatingProject] = useState(false);
  const [newProjectError, setNewProjectError] = useState<string | null>(null);

  const [activeTask, setActiveTask] = useState<PublicDualTaskResult | null>(null);
  const [taskHistory, setTaskHistory] = useState<PublicDualTaskResult[]>([]);
  const [retryingTaskId, setRetryingTaskId] = useState<string | null>(null);
  const [clarifyingTaskId, setClarifyingTaskId] = useState<string | null>(null);
  const [iteratingTaskId, setIteratingTaskId] = useState<string | null>(null);

  const [projects, setProjects] = useState<ProjectWorkspaceSummary[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [projectsError, setProjectsError] = useState<string | null>(null);

  const [activeSolveRun, setActiveSolveRun] = useState<PublicSolveResult | null>(null);
  const [solveHistory, setSolveHistory] = useState<PublicSolveResult[]>([]);
  const [retryingSolveId, setRetryingSolveId] = useState<string | null>(null);

  const [challenges, setChallenges] = useState<Challenge[]>([]);
  const [loadingChallenges, setLoadingChallenges] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedModelId] = useState<string>('auto');

  const [composerSubmitting, setComposerSubmitting] = useState(false);
  const [composerProgress, setComposerProgress] = useState<string | null>(null);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [composerKey, setComposerKey] = useState(0);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingChallenge, setEditingChallenge] = useState<Challenge | null>(null);
  const [submittingModal, setSubmittingModal] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const [architecture, setArchitecture] = useState<ArchitectureOverviewResponse | null>(null);
  const [loadingArch, setLoadingArch] = useState(true);
  const [archError, setArchError] = useState<string | null>(null);

  const [systemConfig, setSystemConfig] = useState<SystemConfigurationReport | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [validatingConfig, setValidatingConfig] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);

  const [modelsCatalogue, setModelsCatalogue] = useState<ModelsCatalogueResponse | null>(null);
  const [loadingModels, setLoadingModels] = useState(true);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelSearch, setModelSearch] = useState('');
  const [freeOnlyModels, setFreeOnlyModels] = useState(true);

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

  const loadProjects = useCallback(async () => {
    setLoadingProjects(true);
    setProjectsError(null);
    try {
      const list = await fetchProjects();
      setProjects(list);
    } catch (err) {
      setProjectsError(err instanceof Error ? err.message : 'Failed to load projects.');
    } finally {
      setLoadingProjects(false);
    }
  }, []);

  const loadSolveHistory = useCallback(async () => {
    try {
      const [runs, tasks] = await Promise.all([
        fetchSolveHistory(30).catch(() => [] as PublicSolveResult[]),
        fetchDualTasks(30).catch(() => [] as PublicDualTaskResult[]),
      ]);
      setSolveHistory(runs);
      setTaskHistory(tasks);
    } catch {
      // Non-fatal
    }
  }, []);

  const loadArchitecture = useCallback(async () => {
    setLoadingArch(true);
    setArchError(null);
    try {
      const overview = await fetchArchitectureOverview();
      setArchitecture(overview);
    } catch (err) {
      setArchError(err instanceof Error ? err.message : 'Failed to load architecture overview.');
    } finally {
      setLoadingArch(false);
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
    setModelsError(null);
    try {
      const refreshed = await refreshModelsCatalogue({
        search: modelSearch,
        freeOnly: freeOnlyModels,
        capability: '' as ModelCapability | '',
        limit: 60,
      });
      setModelsCatalogue(refreshed);
      if (refreshed.warnings.length > 0) {
        setModelsError(refreshed.warnings[0]);
      }
      const overview = await fetchArchitectureOverview().catch(() => null);
      if (overview) {
        setArchitecture(overview);
      }
    } catch (err) {
      setModelsError(err instanceof Error ? err.message : 'Failed to refresh model catalogue.');
    } finally {
      setRefreshingModels(false);
    }
  }, [modelSearch, freeOnlyModels]);

  const navigateTo = useCallback(
    (
      nav: PrimaryNav,
      ids?: {
        projectId?: string | null;
        challengeId?: string | null;
        conversationId?: string | null;
        detailsTab?: DetailsTab;
      },
      opts?: { replace?: boolean }
    ) => {
      setPrimaryNav(nav);
      if (ids?.detailsTab) setDetailsTab(ids.detailsTab);
      if (typeof window !== 'undefined') {
        const nextUrl = buildNavRoute(nav, {
          projectId: ids?.projectId !== undefined ? ids.projectId : activeProjectId,
          challengeId: ids?.challengeId !== undefined ? ids.challengeId : activeLabChallengeId,
          conversationId:
            ids?.conversationId !== undefined ? ids.conversationId : activeConversationId,
          detailsTab: ids?.detailsTab ?? detailsTab,
        });
        if (window.location.pathname !== nextUrl) {
          if (opts?.replace) {
            window.history.replaceState(null, '', nextUrl);
          } else {
            window.history.pushState(null, '', nextUrl);
          }
        }
      }
    },
    [activeProjectId, activeLabChallengeId, activeConversationId, detailsTab]
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const parsed = parseAppRoute(window.location.pathname);
      setPrimaryNav(parsed.nav);
      if (parsed.detailsTab) setDetailsTab(parsed.detailsTab);
      if (parsed.projectId) {
        setActiveProjectId(parsed.projectId);
        writeStorageKey(LAST_PROJECT_STORAGE_KEY, parsed.projectId);
      }
      if (parsed.challengeId) {
        setActiveLabChallengeId(parsed.challengeId);
        writeStorageKey(LAST_CHALLENGE_STORAGE_KEY, parsed.challengeId);
      }
      if (parsed.conversationId) {
        setActiveConversationId(parsed.conversationId);
        writeStorageKey(LAST_CONVERSATION_STORAGE_KEY, parsed.conversationId);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const handleTaskUpdated = useCallback(
    (updated: PublicDualTaskResult) => {
      setActiveTask((cur) => (cur?.taskId === updated.taskId ? updated : cur));
      setBackgroundTask((cur) => (cur?.taskId === updated.taskId ? updated : cur));
      setTaskHistory((prev) => [updated, ...prev.filter((t) => t.taskId !== updated.taskId)]);
      if (updated.status !== 'running') {
        void loadProjects();
        void loadChallenges();
      }
    },
    [loadProjects, loadChallenges]
  );

  useEffect(() => {
    return subscribeAuthState((next) => {
      setAuthRequired(next.authRequired);
      setHasAuthToken(next.hasToken);
    });
  }, []);

  // Poll active running dual task until terminal or clarification state
  useEffect(() => {
    if (!activeTask || activeTask.status !== 'running') return;
    let active = true;
    const interval = setInterval(async () => {
      try {
        const updated = await fetchDualTask(activeTask.taskId);
        if (active && updated) {
          setActiveTask(updated);
          setTaskHistory((prev) => [updated, ...prev.filter((t) => t.taskId !== updated.taskId)]);
          if (updated.status !== 'running') {
            if (uiPreferences.notifyOnComplete && updated.status !== 'needs_clarification') {
              const modeLabel =
                updated.mode === 'BUILD'
                  ? 'Project task'
                  : updated.mode === 'ASSISTANT'
                    ? 'Assistant'
                    : 'Analysis';
              setCompletionNotice(`${modeLabel} finished for "${updated.title}".`);
            }
            void loadSolveHistory();
            void loadChallenges();
            void loadProjects();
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
  }, [activeTask, loadChallenges, loadProjects, loadSolveHistory, uiPreferences.notifyOnComplete]);

  // Also keep polling a detached background task when the user started a new task
  useEffect(() => {
    if (!backgroundTask || backgroundTask.status !== 'running') return;
    if (activeTask?.taskId === backgroundTask.taskId) return;
    let active = true;
    const interval = setInterval(async () => {
      try {
        const updated = await fetchDualTask(backgroundTask.taskId);
        if (active && updated) {
          setBackgroundTask(updated);
          setTaskHistory((prev) => [updated, ...prev.filter((t) => t.taskId !== updated.taskId)]);
          if (updated.status !== 'running') {
            void loadSolveHistory();
            void loadChallenges();
            void loadProjects();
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
  }, [backgroundTask, activeTask?.taskId, loadChallenges, loadProjects, loadSolveHistory]);

  // Persist last dual task id across page refreshes
  useEffect(() => {
    if (activeTask?.taskId) {
      writeLastTaskId(activeTask.taskId);
    }
  }, [activeTask?.taskId]);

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
            void loadSolveHistory();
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
  }, [activeSolveRun, loadChallenges, loadSolveHistory, uiPreferences.notifyOnComplete]);

  // Persist last solve run id across page refreshes
  useEffect(() => {
    if (activeSolveRun?.solveId) {
      writeLastSolveId(activeSolveRun.solveId);
    }
  }, [activeSolveRun?.solveId]);

  // Initial hydration (challenges, history, last solve run, diagnostics)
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

    fetchProjects()
      .then((list) => {
        if (active) {
          setProjects(list);
          setProjectsError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setProjectsError(err instanceof Error ? err.message : 'Failed to load projects.');
        }
      })
      .finally(() => {
        if (active) {
          setLoadingProjects(false);
        }
      });

    fetchDualTasks(30)
      .then((tasks) => {
        if (!active) return;
        setTaskHistory(tasks);
        const savedTaskId = readLastTaskId();
        if (savedTaskId) {
          fetchDualTask(savedTaskId)
            .then((found) => {
              if (active && found) setActiveTask(found);
            })
            .catch(() => {
              if (active && tasks.length > 0 && tasks[0].status === 'running') {
                setActiveTask(tasks[0]);
              }
            });
        } else if (tasks.length > 0 && tasks[0].status === 'running') {
          setActiveTask(tasks[0]);
        }
      })
      .catch(() => {
        // Non-fatal
      });

    fetchSolveHistory(30)
      .then((runs) => {
        if (!active) return;
        setSolveHistory(runs);
        const savedSolveId = readLastSolveId();
        if (savedSolveId && !readLastTaskId()) {
          fetchSolveStatus(savedSolveId)
            .then((found) => {
              if (active && found) {
                setActiveSolveRun(found);
              }
            })
            .catch(() => {
              if (active && runs.length > 0 && runs[0].status === 'running') {
                setActiveSolveRun(runs[0]);
              }
            });
        }
      })
      .catch(() => {
        // Non-fatal if solve history cannot be loaded initially
      });

    fetchArchitectureOverview()
      .then((overview) => {
        if (active) {
          setArchitecture(overview);
          setArchError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setArchError(
            err instanceof Error ? err.message : 'Failed to load architecture overview.'
          );
        }
      })
      .finally(() => {
        if (active) {
          setLoadingArch(false);
        }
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

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      if (active) setLoadingModels(true);
      fetchModelsCatalogue({
        search: modelSearch,
        freeOnly: freeOnlyModels,
        limit: 60,
      })
        .then((catalogue) => {
          if (!active) return;
          setModelsCatalogue(catalogue);
          const providerWarn = catalogue.providers.find((p) => p.lastError)?.lastError ?? null;
          setModelsError(providerWarn);
        })
        .catch((err) => {
          if (active) {
            setModelsError(
              err instanceof Error ? err.message : 'Failed to load model catalogue.'
            );
          }
        })
        .finally(() => {
          if (active) setLoadingModels(false);
        });
    }, 150);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [modelSearch, freeOnlyModels]);

  const syncRouteUrl = useCallback(
    (
      nav: PrimaryNav,
      ids?: {
        projectId?: string | null;
        challengeId?: string | null;
        conversationId?: string | null;
        detailsTab?: DetailsTab;
      },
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
      ids?: {
        projectId?: string | null;
        challengeId?: string | null;
        conversationId?: string | null;
        detailsTab?: DetailsTab;
      },
      replace = false
    ) => {
      const nextProjectId =
        ids && 'projectId' in ids ? (ids.projectId ?? null) : activeProjectId;
      const nextChallengeId =
        ids && 'challengeId' in ids ? (ids.challengeId ?? null) : activeLabChallengeId;
      const nextConvId =
        ids && 'conversationId' in ids
          ? (ids.conversationId ?? null)
          : activeAssistantConversationId;
      const nextDetailsTab = ids?.detailsTab ?? detailsTab;

      if (ids && 'projectId' in ids) {
        setActiveProjectId(nextProjectId);
        writeStorageKey(LAST_PROJECT_STORAGE_KEY, nextProjectId);
      }
      if (ids && 'challengeId' in ids) {
        setActiveLabChallengeId(nextChallengeId);
        writeStorageKey(LAST_CHALLENGE_STORAGE_KEY, nextChallengeId);
      }
      if (ids && 'conversationId' in ids) {
        setActiveAssistantConversationId(nextConvId);
        writeStorageKey(LAST_CONVERSATION_STORAGE_KEY, nextConvId);
      }
      if (ids?.detailsTab) {
        setDetailsTab(ids.detailsTab);
      }

      setPrimaryNav(nav);
      setMobileMenuOpen(false);
      setHandoffError(null);

      syncRouteUrl(
        nav,
        {
          projectId: nextProjectId,
          challengeId: nextChallengeId,
          conversationId: nextConvId,
          detailsTab: nextDetailsTab,
        },
        replace
      );

      if (nav === 'projects' || nav === 'builder') void loadProjects();
      if (nav === 'challenges' || nav === 'lab') void loadChallenges();
      if (nav === 'history') void loadSolveHistory();
      if (nav === 'settings') void loadSystemConfig();
    },
    [
      activeAssistantConversationId,
      activeLabChallengeId,
      activeProjectId,
      detailsTab,
      loadChallenges,
      loadProjects,
      loadSolveHistory,
      loadSystemConfig,
      syncRouteUrl,
    ]
  );

  // Browser back/forward popstate support + direct deep-link hydration
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const parsed = parseAppRoute(window.location.pathname);
      setPrimaryNav(parsed.nav);
      if (parsed.detailsTab) setDetailsTab(parsed.detailsTab);
      if (parsed.projectId) {
        setActiveProjectId(parsed.projectId);
        writeStorageKey(LAST_PROJECT_STORAGE_KEY, parsed.projectId);
      }
      if (parsed.challengeId) {
        setActiveLabChallengeId(parsed.challengeId);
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

  const openBuilderWorkspace = useCallback(
    (workspaceId: string | null) => {
      navigateTo('builder', workspaceId ? { projectId: workspaceId } : undefined);
    },
    [navigateTo]
  );

  const openChallengeLab = useCallback(
    (challengeId: string | null) => {
      navigateTo('lab', challengeId ? { challengeId } : undefined);
    },
    [navigateTo]
  );

  const openAssistantConversation = useCallback(
    (conversationId: string | null) => {
      navigateTo('assistant', conversationId ? { conversationId } : undefined);
    },
    [navigateTo]
  );

  const executeWorkspaceHandoff = useCallback(
    (task: PublicDualTaskResult): boolean => {
      if (task.status === 'needs_clarification' || task.mode === 'NEEDS_CLARIFICATION') {
        navigateTo('home');
        return false;
      }

      const handoff = resolveTaskHandoff(task);
      if (!handoff || !handoff.route) {
        setFailedHandoffTask(task);
        setHandoffError(
          'Task was created, but its destination workspace route could not be resolved.'
        );
        navigateTo('home');
        return false;
      }

      try {
        if (handoff.workspaceType === 'builder' && handoff.projectId) {
          setFailedHandoffTask(null);
          setHandoffError(null);
          openBuilderWorkspace(handoff.projectId);
          return true;
        }
        if (handoff.workspaceType === 'ctf' && handoff.challengeId) {
          setFailedHandoffTask(null);
          setHandoffError(null);
          openChallengeLab(handoff.challengeId);
          return true;
        }
        if (handoff.workspaceType === 'assistant') {
          setFailedHandoffTask(null);
          setHandoffError(null);
          openAssistantConversation(handoff.conversationId ?? null);
          return true;
        }
      } catch (err) {
        setFailedHandoffTask(task);
        setHandoffError(
          err instanceof Error ? err.message : 'Unable to open workspace automatically.'
        );
        return false;
      }

      setFailedHandoffTask(task);
      setHandoffError('Workspace target is unavailable right now.');
      return false;
    },
    [navigateTo, openAssistantConversation, openBuilderWorkspace, openChallengeLab]
  );

  const handleNewSolve = () => {
    setActiveTask(null);
    writeLastTaskId(null);
    setActiveSolveRun(null);
    writeLastSolveId(null);
    setComposerError(null);
    setHandoffError(null);
    setFailedHandoffTask(null);
    setComposerKey((k) => k + 1);
    navigateTo('home');
  };

  const handleCreateBuilderProjectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = newProjectTitle.trim();
    if (!cleanTitle) {
      setNewProjectError('Project title is required.');
      return;
    }
    setCreatingProject(true);
    setNewProjectError(null);
    try {
      const created = await createBuilderProject({
        title: cleanTitle,
        description: newProjectDesc.trim() || undefined,
        template: newProjectTemplate,
        seedTemplateFiles: true,
      });
      await loadProjects();
      setNewProjectModalOpen(false);
      setNewProjectTitle('');
      setNewProjectDesc('');
      openBuilderWorkspace(created.id);
    } catch (err) {
      setNewProjectError(err instanceof Error ? err.message : 'Unable to create Builder project.');
    } finally {
      setCreatingProject(false);
    }
  };

  const handleRenameProject = async (workspaceId: string, nextTitle: string) => {
    await updateBuilderProject(workspaceId, { title: nextTitle });
    setProjects((prev) =>
      prev.map((p) => (p.workspaceId === workspaceId ? { ...p, title: nextTitle } : p))
    );
  };

  const handleClarifyTask = async (taskId: string, answer: string) => {
    setClarifyingTaskId(taskId);
    setComposerError(null);
    try {
      const updated = await clarifyDualTask(taskId, answer);
      setActiveTask(updated);
      setTaskHistory((prev) => [updated, ...prev.filter((t) => t.taskId !== updated.taskId)]);
      if (updated.status !== 'needs_clarification') {
        await Promise.all([
          updated.platform === 'builder' ? loadProjects() : Promise.resolve(),
          updated.platform === 'ctf' ? loadChallenges() : Promise.resolve(),
        ]);
        executeWorkspaceHandoff(updated);
      }
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : 'Unable to send clarification.');
    } finally {
      setClarifyingTaskId(null);
    }
  };

  const handleCancelTask = async (taskId: string) => {
    try {
      const cancelled = await cancelDualTask(taskId);
      setActiveTask(cancelled);
      setTaskHistory((prev) => [cancelled, ...prev.filter((t) => t.taskId !== cancelled.taskId)]);
      void loadSolveHistory();
    } catch {
      // Ignore
    }
  };

  const handleIterateTask = async (taskId: string, instruction: string) => {
    setIteratingTaskId(taskId);
    setComposerError(null);
    try {
      const next = await iterateDualTask(taskId, instruction);
      setActiveTask(next);
      setTaskHistory((prev) => [next, ...prev.filter((t) => t.taskId !== next.taskId)]);
      void loadProjects();
      executeWorkspaceHandoff(next);
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : 'Unable to apply project update.');
    } finally {
      setIteratingTaskId(null);
    }
  };

  const handleOpenProject = async (project: ProjectWorkspaceSummary) => {
    setComposerError(null);
    openBuilderWorkspace(project.workspaceId);
  };

  const handleDeleteProject = async (workspaceId: string) => {
    try {
      await deleteProjectWorkspace(workspaceId);
      setProjects((prev) => prev.filter((p) => p.workspaceId !== workspaceId));
      setTaskHistory((prev) => prev.filter((t) => t.workspaceId !== workspaceId));
      if (activeTask?.workspaceId === workspaceId) {
        setActiveTask(null);
        writeLastTaskId(null);
      }
      if (activeProjectId === workspaceId) {
        setActiveProjectId(null);
        writeStorageKey(LAST_PROJECT_STORAGE_KEY, null);
      }
    } catch (err) {
      setProjectsError(err instanceof Error ? err.message : 'Unable to delete project.');
    }
  };

  const handleRetryTask = async (taskId: string) => {
    setRetryingTaskId(taskId);
    setComposerError(null);
    try {
      const next = await retryDualTask(taskId);
      setActiveTask(next);
      setTaskHistory((prev) => [next, ...prev.filter((t) => t.taskId !== next.taskId)]);
      setActiveSolveRun(null);
      void loadSolveHistory();
      executeWorkspaceHandoff(next);
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : 'Unable to retry task.');
    } finally {
      setRetryingTaskId(null);
    }
  };

  const handleCancelSolve = async (solveId: string) => {
    try {
      const cancelled = await cancelSolve(solveId);
      setActiveSolveRun(cancelled);
      void loadSolveHistory();
    } catch {
      // Ignore
    }
  };

  const handleRetrySolve = async (solveId: string) => {
    setRetryingSolveId(solveId);
    setComposerError(null);
    try {
      const nextRun = await retrySolve(solveId);
      setActiveSolveRun(nextRun);
      setPrimaryNav('home');
      void loadSolveHistory();
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : 'Unable to retry solve run.');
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
      loadSolveHistory(),
      loadArchitecture(),
      handleRefreshModels(),
    ]);
  };

  const handleComposerSubmit = async (payload: ComposerSubmitPayload) => {
    setComposerSubmitting(true);
    setComposerError(null);
    setHandoffError(null);
    setFailedHandoffTask(null);
    setComposerProgress('Classifying request and preparing isolated workspace...');

    try {
      const cleanRawDesc = payload.description.trim();
      const cleanDesc =
        cleanRawDesc || `Workspace created for ${payload.files.length} attached file(s).`;
      const cleanTitle =
        payload.title.trim() || deriveChallengeTitle(cleanDesc, payload.category);
      const attachmentHints =
        payload.files.length > 0
          ? payload.files.map((f) => ({ name: f.name, sizeBytes: f.size }))
          : undefined;

      let task = await submitDualTask({
        title: cleanTitle,
        description: cleanDesc,
        modelChoice: 'auto',
        instructions: payload.instructions || undefined,
        officialLinks: payload.officialLinks,
        ...(attachmentHints ? { attachmentHints, deferExecution: true } : {}),
        ...(payload.preferredStack ? { preferredStack: payload.preferredStack } : {}),
      });

      const resolvedWorkspaceId = task.workspaceId;
      if (
        payload.files.length > 0 &&
        task.status === 'running' &&
        resolvedWorkspaceId &&
        resolvedWorkspaceId !== 'pending' &&
        task.platform !== 'assistant'
      ) {
        const isBuilder = task.platform === 'builder' || resolvedWorkspaceId.startsWith('prj_');
        const uploadedFiles: ChallengeFile[] = [];
        for (let i = 0; i < payload.files.length; i += 1) {
          const file = payload.files[i];
          setComposerProgress(
            `Uploading ${file.name} (${i + 1}/${payload.files.length}) to ${isBuilder ? 'Builder' : 'Challenge Lab'}...`
          );
          if (isBuilder) {
            await uploadBuilderFile(resolvedWorkspaceId, file);
          } else {
            const uploaded = await uploadChallengeFile(resolvedWorkspaceId, file);
            uploadedFiles.push(uploaded);
          }
        }
        if (!isBuilder && uploadedFiles.length > 0) {
          try {
            await detectStoredChallengeInstance(resolvedWorkspaceId, {
              ...(payload.instructions ? { instructions: payload.instructions } : {}),
              ...(payload.officialLinks ? { officialLinks: payload.officialLinks } : {}),
              modelChoice: 'auto',
            });
          } catch {
            // Non-fatal
          }
        }
        task = await startDualTask(task.taskId);
      }

      setActiveTask(task);
      setActiveSolveRun(null);
      writeLastSolveId(null);
      setTaskHistory((prev) => [task, ...prev.filter((t) => t.taskId !== task.taskId)]);

      await Promise.all([
        task.platform === 'builder' ? loadProjects() : Promise.resolve(),
        task.platform === 'ctf' ? loadChallenges() : Promise.resolve(),
      ]);

      executeWorkspaceHandoff(task);
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : 'Unable to start autonomous task.');
    } finally {
      setComposerSubmitting(false);
      setComposerProgress(null);
    }
  };

  const openWorkspaceDiagnostics = (challengeId: string) => {
    if (challengeId.startsWith('prj_')) {
      openBuilderWorkspace(challengeId);
      return;
    }
    openChallengeLab(challengeId);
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
        openChallengeLab(created.id);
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
      writeLastSolveId(null);
    }
    if (activeLabChallengeId === id) {
      setActiveLabChallengeId(null);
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

  const handleFileDelete = async (challengeId: string, fileId: string) => {
    await deleteChallengeFile(challengeId, fileId);
    setChallenges((prev) =>
      prev.map((c) =>
        c.id === challengeId
          ? {
              ...c,
              files: c.files.filter((f) => f.id !== fileId),
              updatedAt: new Date().toISOString(),
            }
          : c
      )
    );
  };

  const renderHistoryView = () => (
    <div className="mx-auto max-w-5xl space-y-8">
      <div>
        <h1 className="font-display text-xl font-semibold tracking-tight text-slate-100">
          Task History
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Review previous projects, edits, debugging runs, explanations, automations, and security analyses.
        </p>
      </div>

      {taskHistory.length > 0 ? (
        <section className="overflow-hidden rounded-2xl border border-white/10 bg-[#0b1120]/85">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-white/10 text-xs font-medium text-slate-400">
                  <th className="px-6 py-3">Task &amp; Summary</th>
                  <th className="px-4 py-3">Category</th>
                  <th className="px-4 py-3">Workspace</th>
                  <th className="px-4 py-3">Status / Result</th>
                  <th className="px-6 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {taskHistory.map((task) => {
                  const categoryKey: GeneralTaskCategory =
                    task.taskCategory ??
                    task.analystDecision?.taskCategory ??
                    (task.mode === 'SOLVE' ? 'SECURITY_CTF' : 'NEW_PROJECT');
                  const categoryLabel = TASK_CATEGORY_LABEL[categoryKey];
                  const categoryTextClass =
                    categoryKey === 'SECURITY_CTF'
                      ? 'text-cyan-300'
                      : categoryKey === 'DEBUG_PROJECT'
                        ? 'text-amber-300'
                        : 'text-indigo-200';
                  const resultText =
                    task.mode === 'BUILD' && task.buildResult
                      ? task.buildResult.buildStatus === 'verified_passing'
                        ? 'Verified passing'
                        : task.buildResult.buildStatus === 'build_failed'
                          ? 'Build failed'
                          : task.buildResult.buildStatus === 'files_generated_untested'
                            ? 'Generated (untested)'
                            : 'Blocked'
                      : task.mode === 'SOLVE' && task.solveResult?.verified && task.solveResult.verifiedFlag
                        ? task.solveResult.verifiedFlag
                        : task.status === 'needs_clarification'
                          ? 'Awaiting clarification'
                          : task.status === 'running'
                            ? 'Running'
                            : task.status === 'failed'
                              ? 'Failed'
                              : task.mode === 'SOLVE'
                                ? 'Not verified'
                                : 'Completed';
                  const resultClass =
                    (task.mode === 'BUILD' && task.buildResult?.buildStatus === 'verified_passing') ||
                    (task.mode === 'SOLVE' && task.solveResult?.verified)
                      ? 'text-emerald-300'
                      : task.status === 'running'
                        ? 'text-cyan-300'
                        : task.status === 'failed' || task.buildResult?.buildStatus === 'build_failed'
                          ? 'text-red-300'
                          : 'text-amber-300';
                  const summary =
                    task.buildResult?.projectSummary ||
                    task.summary ||
                    task.analystDecision?.objective ||
                    task.requestText.slice(0, 96);
                  return (
                    <tr key={task.taskId} className="hover:bg-white/[0.025]">
                      <td className="px-6 py-3.5 max-w-xs">
                        <div className="font-medium text-slate-100 truncate">{task.title}</div>
                        <div className="mt-0.5 text-xs text-slate-400 truncate">{summary}</div>
                        <div className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                          {new Date(task.startedAt).toLocaleString()}
                        </div>
                      </td>
                      <td className={`px-4 py-3.5 text-xs font-medium whitespace-nowrap ${categoryTextClass}`}>
                        {categoryLabel}
                      </td>
                      <td className="px-4 py-3.5 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                        {task.workspaceId ? task.workspaceId.slice(0, 14) : '—'}
                      </td>
                      <td className={`px-4 py-3.5 text-xs font-medium whitespace-nowrap ${resultClass}`}>
                        <span className={task.mode === 'SOLVE' && task.solveResult?.verified ? 'font-mono select-all' : ''}>
                          {resultText}
                        </span>
                      </td>
                      <td className="px-6 py-3.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setActiveTask(task);
                              setActiveSolveRun(null);
                              if (!executeWorkspaceHandoff(task)) {
                                navigateTo('home');
                              }
                            }}
                            className="rounded-md px-2 py-1 text-xs font-medium text-cyan-300 hover:bg-white/5 hover:text-cyan-200"
                          >
                            Open
                          </button>
                          {task.status !== 'running' ? (
                            <button
                              type="button"
                              disabled={retryingTaskId === task.taskId}
                              onClick={() => void handleRetryTask(task.taskId)}
                              className="inline-flex items-center gap-1 rounded-md border border-white/15 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-white/5 disabled:opacity-50"
                            >
                              <RotateCcw className="h-3 w-3" />
                              <span>Retry</span>
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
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
                          onClick={() => {
                            setActiveTask(null);
                            setActiveSolveRun(run);
                            setPrimaryNav('home');
                          }}
                          className="rounded-md px-2 py-1 text-xs font-medium text-cyan-300 hover:bg-white/5 hover:text-cyan-200"
                        >
                          Open
                        </button>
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

      {taskHistory.length === 0 && solveHistory.length === 0 ? (
        <section className="rounded-2xl border border-white/10 bg-[#0b1120]/85 px-6 py-10 text-center">
          <p className="text-sm font-medium text-slate-200">No tasks yet</p>
          <p className="mt-1 text-xs text-slate-400">
            Describe a project, bug fix, script, or analysis task from Home to start your history.
          </p>
        </section>
      ) : null}

      {challenges.length > 0 ? (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-[#0b1120]/85 px-5 py-4">
          <p className="text-xs text-slate-300">
            {challenges.length} saved {challenges.length === 1 ? 'challenge' : 'challenges'} in Challenge Lab.
          </p>
          <button
            type="button"
            onClick={() => {
              setPrimaryNav('challenges');
              void loadChallenges();
            }}
            className="text-xs font-medium text-amber-300 hover:text-amber-200"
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

  const renderDetailsNav = () => {
    const tabs: Array<{ id: DetailsTab; label: string }> = [
      { id: 'platforms', label: 'System Status' },
      { id: 'orchestration', label: 'Activity' },
      { id: 'architecture', label: 'Diagnostics' },
    ];

    return (
      <div className="mb-6 flex items-center gap-6 overflow-x-auto border-b border-white/[0.08]">
        {tabs.map((tab) => {
          const isActive = detailsTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setDetailsTab(tab.id)}
              className={`border-b-2 pb-2.5 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                isActive
                  ? 'border-cyan-400 text-cyan-200'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>
    );
  };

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

      {/* Unified Dual-Platform Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-white/[0.06] bg-[#050811]/95 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-[1600px] items-center justify-between gap-4 px-4 sm:px-6">
          {/* Left: Wordmark */}
          <button
            type="button"
            onClick={() => navigateTo('home')}
            className="inline-flex items-center gap-2 rounded-md font-display text-sm font-semibold tracking-tight text-slate-100 transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0"
          >
            <ShieldCheck className="h-4 w-4 text-cyan-400" />
            <span>B345T 44</span>
          </button>

          {/* Center: 9 unified single-line items */}
          <nav
            className="hidden items-center gap-4 overflow-x-auto text-xs font-medium lg:flex xl:gap-5"
            aria-label="Main navigation"
          >
            {(
              [
                { id: 'home', label: 'Home', activeCls: 'text-slate-50 border-slate-300' },
                { id: 'builder', label: 'Builder', activeCls: 'text-cyan-300 border-cyan-400' },
                { id: 'lab', label: 'Challenge Lab', activeCls: 'text-amber-300 border-amber-400' },
                { id: 'assistant', label: 'Assistant', activeCls: 'text-cyan-300 border-cyan-400' },
                { id: 'projects', label: 'Projects', activeCls: 'text-cyan-300 border-cyan-400' },
                { id: 'challenges', label: 'Challenges', activeCls: 'text-amber-300 border-amber-400' },
                { id: 'history', label: 'History', activeCls: 'text-cyan-300 border-cyan-400' },
                { id: 'settings', label: 'Settings', activeCls: 'text-cyan-300 border-cyan-400' },
                { id: 'details', label: 'Technical Details', activeCls: 'text-cyan-300 border-cyan-400' },
              ] as Array<{ id: PrimaryNav; label: string; activeCls: string }>
            ).map((item) => {
              const isActive = primaryNav === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateTo(item.id)}
                  className={`border-b-2 py-1 transition-colors whitespace-nowrap shrink-0 ${
                    isActive
                      ? item.activeCls
                      : 'border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          {/* Right: Primary action */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleNewSolve}
              className="hidden h-8 items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.08] whitespace-nowrap shrink-0 sm:inline-flex"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Task</span>
            </button>

            <button
              type="button"
              onClick={() => setMobileMenuOpen((prev) => !prev)}
              className="rounded-lg border border-white/10 bg-white/5 p-2 text-slate-300 transition-colors hover:text-white lg:hidden"
              aria-label="Toggle navigation menu"
            >
              {mobileMenuOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {mobileMenuOpen ? (
          <div className="border-t border-white/10 bg-[#080d17] px-4 py-3 lg:hidden">
            <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
              {(
                [
                  { id: 'home', label: 'Home' },
                  { id: 'builder', label: 'Builder' },
                  { id: 'lab', label: 'Challenge Lab' },
                  { id: 'assistant', label: 'Assistant' },
                  { id: 'projects', label: 'Projects' },
                  { id: 'challenges', label: 'Challenges' },
                  { id: 'history', label: 'History' },
                  { id: 'settings', label: 'Settings' },
                  { id: 'details', label: 'Technical Details' },
                ] as Array<{ id: PrimaryNav; label: string }>
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateTo(item.id)}
                  className={`rounded-lg px-3 py-2 text-left text-sm font-medium ${
                    primaryNav === item.id
                      ? item.id === 'lab' || item.id === 'challenges'
                        ? 'bg-amber-500/15 text-amber-200'
                        : 'bg-cyan-500/15 text-cyan-200'
                      : 'text-slate-200 hover:bg-white/5'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </header>

      {/* Main Content */}
      <main
        className={`relative z-10 mx-auto w-full flex-1 px-4 py-5 sm:px-6 ${
          primaryNav === 'builder' ? 'max-w-[1600px]' : 'max-w-6xl sm:py-7'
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
                className="rounded-lg border border-white/15 bg-slate-950/80 px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/60 focus:outline-none"
              />
              <button
                type="submit"
                className="rounded-lg bg-cyan-400 px-3 py-1.5 font-semibold text-slate-950 hover:bg-cyan-300 whitespace-nowrap"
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

        {handoffError ? (
          <div
            role="alert"
            className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-950/35 px-4 py-3 text-xs text-amber-100"
          >
            <span>{handoffError}</span>
            <div className="flex items-center gap-2">
              {failedHandoffTask ? (
                <button
                  type="button"
                  onClick={() => void executeWorkspaceHandoff(failedHandoffTask)}
                  className="rounded-lg bg-amber-400 px-3 py-1 font-semibold text-slate-950 hover:bg-amber-300"
                >
                  Reopen Workspace
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setHandoffError(null)}
                className="rounded border border-white/15 px-2 py-1 text-[11px] text-slate-200 hover:bg-white/10"
              >
                Dismiss
              </button>
            </div>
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

        {primaryNav === 'home' ? (
          <div className="pb-8">
            <HeroComposer
              key={composerKey}
              submitting={composerSubmitting}
              progressMessage={composerProgress}
              error={composerError}
              onSubmit={handleComposerSubmit}
            />

            {!activeTask && taskHistory.some((t) => t.status === 'running') ? (
              <div className="mx-auto mt-4 flex max-w-4xl flex-wrap items-center justify-between gap-3 rounded-xl border border-cyan-500/25 bg-cyan-950/20 px-4 py-2.5 text-xs text-cyan-100">
                <span>
                  Background run in progress: &ldquo;
                  {taskHistory.find((t) => t.status === 'running')?.title}&rdquo;
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const running = taskHistory.find((t) => t.status === 'running');
                    if (running) {
                      setActiveTask(running);
                      executeWorkspaceHandoff(running);
                    }
                  }}
                  className="inline-flex items-center gap-1 font-semibold text-cyan-300 hover:text-cyan-200"
                >
                  <span>Return to Workspace</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : null}

            {activeTask ? (
              <div className="mx-auto mt-6 max-w-4xl space-y-4">
                {/* Routed Platform Action Banner */}
                <div
                  className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs ${
                    activeTask.mode === 'SOLVE'
                      ? 'border-amber-500/30 bg-amber-950/20 text-amber-100'
                      : activeTask.mode === 'ASSISTANT'
                        ? 'border-indigo-500/30 bg-indigo-950/20 text-indigo-100'
                        : 'border-cyan-500/30 bg-cyan-950/20 text-cyan-100'
                  }`}
                >
                  <div>
                    <span className="font-semibold">
                      Routed to{' '}
                      {activeTask.mode === 'SOLVE'
                        ? 'CTF Challenge Lab'
                        : activeTask.mode === 'ASSISTANT'
                          ? 'B345T 44 Assistant'
                          : activeTask.mode === 'NEEDS_CLARIFICATION'
                            ? 'Clarification'
                            : 'AI Studio Builder'}
                    </span>
                    {activeTask.workspaceId && activeTask.workspaceId !== 'pending' ? (
                      <span className="ml-2 font-mono text-[11px] opacity-75">
                        {activeTask.workspaceId}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    {activeTask.mode === 'BUILD' &&
                    activeTask.workspaceId &&
                    activeTask.workspaceId !== 'pending' ? (
                      <button
                        type="button"
                        onClick={() => openBuilderWorkspace(activeTask.workspaceId)}
                        className="inline-flex items-center gap-1 rounded-lg bg-cyan-400 px-3 py-1.5 font-semibold text-slate-950 hover:bg-cyan-300"
                      >
                        <span>Open in Builder</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    ) : activeTask.mode === 'SOLVE' &&
                      activeTask.workspaceId &&
                      activeTask.workspaceId !== 'pending' ? (
                      <button
                        type="button"
                        onClick={() => openChallengeLab(activeTask.workspaceId)}
                        className="inline-flex items-center gap-1 rounded-lg bg-amber-400 px-3 py-1.5 font-semibold text-slate-950 hover:bg-amber-300"
                      >
                        <span>Open in Challenge Lab</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    ) : activeTask.mode === 'ASSISTANT' ? (
                      <button
                        type="button"
                        onClick={() => setPrimaryNav('assistant')}
                        className="inline-flex items-center gap-1 rounded-lg bg-indigo-400 px-3 py-1.5 font-semibold text-slate-950 hover:bg-indigo-300"
                      >
                        <span>Open in Assistant</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    ) : null}
                  </div>
                </div>

                {activeTask.mode === 'ASSISTANT' && activeTask.assistantResponse ? (
                  <section className="rounded-2xl border border-white/10 bg-[#080e1c]/95 p-5">
                    <h2 className="text-sm font-semibold text-slate-100">{activeTask.title}</h2>
                    <div className="mt-3 whitespace-pre-wrap text-sm leading-relaxed text-slate-200">
                      {activeTask.assistantResponse}
                    </div>
                  </section>
                ) : (
                  <TaskResultPanel
                    key={`${activeTask.taskId}-${String(uiPreferences.autoExpandTechnicalDetails)}`}
                    task={activeTask}
                    retrying={retryingTaskId === activeTask.taskId}
                    clarifying={clarifyingTaskId === activeTask.taskId}
                    iterating={iteratingTaskId === activeTask.taskId}
                    defaultDetailsOpen={uiPreferences.autoExpandTechnicalDetails}
                    onClarify={(taskId, answer) => void handleClarifyTask(taskId, answer)}
                    onIterate={(taskId, instruction) => void handleIterateTask(taskId, instruction)}
                    onCancel={(taskId) => void handleCancelTask(taskId)}
                    onRetry={(taskId) => void handleRetryTask(taskId)}
                    onReset={handleNewSolve}
                    onInspectWorkspace={openWorkspaceDiagnostics}
                  />
                )}
              </div>
            ) : activeSolveRun ? (
              <SolveResultPanel
                key={`${activeSolveRun.solveId}-${String(uiPreferences.autoExpandTechnicalDetails)}`}
                solveRun={activeSolveRun}
                retrying={retryingSolveId === activeSolveRun.solveId}
                defaultDetailsOpen={uiPreferences.autoExpandTechnicalDetails}
                onCancel={(solveId) => void handleCancelSolve(solveId)}
                onRetry={(solveId) => void handleRetrySolve(solveId)}
                onReset={handleNewSolve}
                onInspectWorkspace={openWorkspaceDiagnostics}
              />
            ) : (
              <section className="mx-auto mt-10 grid max-w-4xl grid-cols-1 gap-4 md:grid-cols-2">
                {/* Platform A Quick Entry */}
                <div className="rounded-2xl border border-cyan-500/20 bg-[#080e1c]/80 p-5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] font-semibold tracking-wider text-cyan-400 uppercase">
                      AI Studio Builder
                    </span>
                    <button
                      type="button"
                      onClick={() => openBuilderWorkspace(activeProjectId ?? projects[0]?.workspaceId ?? null)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-cyan-300 hover:text-cyan-200"
                    >
                      <span>Open IDE</span>
                      <ArrowRight className="h-3 w-3" />
                    </button>
                  </div>
                  {projects.length > 0 ? (
                    <div className="mt-3 divide-y divide-white/[0.06]">
                      {projects.slice(0, 3).map((project) => (
                        <button
                          key={project.workspaceId}
                          type="button"
                          onClick={() => openBuilderWorkspace(project.workspaceId)}
                          className="flex w-full items-center justify-between gap-3 py-2 text-left text-xs hover:text-cyan-300"
                        >
                          <span className="truncate font-medium text-slate-200">{project.title}</span>
                          <span className="font-mono text-[11px] tabular-nums text-slate-500 whitespace-nowrap">
                            {project.fileCount} files
                          </span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="mt-3 text-xs text-slate-500">
                      Build apps with file explorer, code editor, live preview, and confined terminal.
                    </p>
                  )}
                </div>

                {/* Platform B Quick Entry */}
                <div className="rounded-2xl border border-amber-500/20 bg-[#090d16]/80 p-5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] font-semibold tracking-wider text-amber-400 uppercase">
                      CTF Challenge Lab
                    </span>
                    <button
                      type="button"
                      onClick={() => openChallengeLab(activeLabChallengeId ?? challenges[0]?.id ?? null)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-amber-300 hover:text-amber-200"
                    >
                      <span>Open Lab</span>
                      <ArrowRight className="h-3 w-3" />
                    </button>
                  </div>
                  {challenges.length > 0 ? (
                    <div className="mt-3 divide-y divide-white/[0.06]">
                      {challenges.slice(0, 3).map((chal) => (
                        <button
                          key={chal.id}
                          type="button"
                          onClick={() => openChallengeLab(chal.id)}
                          className="flex w-full items-center justify-between gap-3 py-2 text-left text-xs hover:text-amber-300"
                        >
                          <span className="truncate font-medium text-slate-200">{chal.title}</span>
                          <span className="font-mono text-[11px] text-slate-500 whitespace-nowrap">
                            {chal.category}
                          </span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="mt-3 text-xs text-slate-500">
                      Analyze isolated cybersecurity challenges with automatic resource acquisition and evidence tracking.
                    </p>
                  )}
                </div>
              </section>
            )}
          </div>
        ) : primaryNav === 'builder' ? (
          <BuilderWorkspaceView
            workspaceId={activeProjectId ?? projects[0]?.workspaceId ?? null}
            projects={projects}
            handedOffTask={
              activeTask &&
              activeTask.workspaceId === (activeProjectId ?? projects[0]?.workspaceId)
                ? activeTask
                : taskHistory.find(
                    (t) =>
                      t.workspaceId === (activeProjectId ?? projects[0]?.workspaceId) &&
                      t.status === 'running'
                  ) ?? null
            }
            onTaskUpdated={(updated) => {
              setActiveTask(updated);
              setTaskHistory((prev) => [
                updated,
                ...prev.filter((t) => t.taskId !== updated.taskId),
              ]);
            }}
            onCancelTask={(taskId) => void handleCancelTask(taskId)}
            onRetryTask={(taskId) => void handleRetryTask(taskId)}
            onSelectProject={(id) => openBuilderWorkspace(id)}
            onCreateNewProject={() => {
              setNewProjectError(null);
              setNewProjectModalOpen(true);
            }}
            onProjectsChanged={() => void loadProjects()}
          />
        ) : primaryNav === 'lab' ? (
          <ChallengeLabView
            challengeId={activeLabChallengeId ?? challenges[0]?.id ?? null}
            challenges={challenges}
            selectedModelId={selectedModelId}
            handedOffTask={
              activeTask &&
              activeTask.workspaceId === (activeLabChallengeId ?? challenges[0]?.id)
                ? activeTask
                : taskHistory.find(
                    (t) =>
                      t.workspaceId === (activeLabChallengeId ?? challenges[0]?.id) &&
                      t.status === 'running'
                  ) ?? null
            }
            onTaskUpdated={(updated) => {
              setActiveTask(updated);
              setTaskHistory((prev) => [
                updated,
                ...prev.filter((t) => t.taskId !== updated.taskId),
              ]);
              if (updated.status !== 'running') {
                void loadChallenges();
                void loadSolveHistory();
              }
            }}
            onCancelTask={(taskId) => void handleCancelTask(taskId)}
            onRetryTask={(taskId) => void handleRetryTask(taskId)}
            onSelectChallenge={(id) => openChallengeLab(id)}
            onCreateNewChallenge={() => {
              setEditingChallenge(null);
              setModalError(null);
              setModalOpen(true);
            }}
            onUploadFile={handleFileUpload}
            onDeleteFile={handleFileDelete}
            onChallengeUpdated={(updated) =>
              setChallenges((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
            }
            onBackToChallenges={() => navigateTo('challenges')}
          />
        ) : primaryNav === 'projects' ? (
          <ProjectsView
            projects={projects}
            loading={loadingProjects}
            error={projectsError}
            lastOpenedProjectId={activeProjectId}
            onRefresh={() => void loadProjects()}
            onOpenProject={(project) => void handleOpenProject(project)}
            onNewProject={() => {
              setNewProjectError(null);
              setNewProjectModalOpen(true);
            }}
            onRenameProject={handleRenameProject}
            onDeleteProject={(workspaceId) => void handleDeleteProject(workspaceId)}
          />
        ) : primaryNav === 'challenges' ? (
          <ChallengesView
            challenges={challenges}
            loading={loadingChallenges}
            error={loadError}
            lastOpenedChallengeId={activeLabChallengeId}
            onRefresh={() => void loadChallenges()}
            onOpenChallenge={(id) => openChallengeLab(id)}
            onNewChallenge={() => {
              setEditingChallenge(null);
              setModalError(null);
              setModalOpen(true);
            }}
            onDeleteChallenge={(id) => void handleChallengeDelete(id)}
          />
        ) : primaryNav === 'assistant' ? (
          <AssistantView
            conversationId={activeAssistantConversationId}
            handedOffTask={
              activeTask && activeTask.mode === 'ASSISTANT' ? activeTask : null
            }
            onSelectConversationId={(convId) =>
              openAssistantConversation(convId)
            }
            onOpenSettings={() => navigateTo('settings')}
            onOpenBuilder={() => navigateTo('builder')}
          />
        ) : primaryNav === 'history' ? (
          renderHistoryView()
        ) : primaryNav === 'settings' ? (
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
        ) : (
          <div>
            {renderDetailsNav()}

            {detailsTab === 'platforms' ? (
              <TechnicalDetailsView />
            ) : detailsTab === 'architecture' ? (
              <ArchitectureView
                overview={architecture}
                loading={loadingArch}
                error={archError}
                onRetry={() => void loadArchitecture()}
                modelsCatalogue={modelsCatalogue}
                loadingModels={loadingModels}
                refreshingModels={refreshingModels}
                modelsError={modelsError}
                freeOnlyModels={freeOnlyModels}
                modelSearch={modelSearch}
                onFreeOnlyChange={setFreeOnlyModels}
                onModelSearchChange={setModelSearch}
                onRefreshModels={() => void handleRefreshModels()}
              />
            ) : (
              <OrchestrationDashboard
                challenges={challenges}
                modelsCatalogue={modelsCatalogue}
                architecture={architecture}
                defaultModelChoice={selectedModelId}
                onSelectChallenge={openWorkspaceDiagnostics}
              />
            )}
          </div>
        )}
      </main>

      <footer className="relative z-10 border-t border-white/[0.05] py-5 text-center text-xs text-slate-500">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 sm:px-8">
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-teal-400/75" />
            <span>Authorized projects and isolated workspaces only.</span>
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

      {newProjectModalOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="Create Builder Project"
        >
          <form
            onSubmit={(e) => void handleCreateBuilderProjectSubmit(e)}
            className="w-full max-w-md space-y-4 rounded-2xl border border-cyan-500/25 bg-[#080e1c] p-6 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="font-mono text-[11px] font-semibold tracking-wider text-cyan-400 uppercase">
                  AI Studio Builder
                </div>
                <h2 className="mt-1 font-display text-lg font-semibold text-slate-50">
                  New Project Workspace
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setNewProjectModalOpen(false)}
                aria-label="Close modal"
                className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {newProjectError ? (
              <div className="rounded-lg border border-red-500/35 bg-red-950/40 px-3 py-2 text-xs text-red-200">
                {newProjectError}
              </div>
            ) : null}

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">
                Project Name
              </label>
              <input
                type="text"
                autoFocus
                required
                value={newProjectTitle}
                onChange={(e) => setNewProjectTitle(e.target.value)}
                placeholder="e.g. Budget Tracker App"
                className="w-full rounded-lg border border-white/15 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">
                Template
              </label>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { id: 'web', label: 'Web (HTML/CSS/JS)' },
                    { id: 'react-vite', label: 'React + Vite' },
                    { id: 'node-api', label: 'Node.js API' },
                    { id: 'blank', label: 'Blank Workspace' },
                  ] as Array<{ id: BuilderProjectTemplate; label: string }>
                ).map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => setNewProjectTemplate(tpl.id)}
                    className={`rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                      newProjectTemplate === tpl.id
                        ? 'border-cyan-400 bg-cyan-500/15 text-cyan-200'
                        : 'border-white/10 bg-slate-950/70 text-slate-300 hover:border-white/25'
                    }`}
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">
                Description (optional)
              </label>
              <textarea
                rows={2}
                value={newProjectDesc}
                onChange={(e) => setNewProjectDesc(e.target.value)}
                placeholder="What are you building?"
                className="w-full rounded-lg border border-white/15 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none"
              />
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setNewProjectModalOpen(false)}
                className="h-9 rounded-lg border border-white/15 px-4 text-xs font-medium text-slate-300 hover:bg-white/5"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creatingProject}
                className="h-9 rounded-lg bg-cyan-400 px-4 text-xs font-semibold text-slate-950 hover:bg-cyan-300 disabled:opacity-50"
              >
                {creatingProject ? 'Creating...' : 'Create Project'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {primaryNav !== 'assistant' && primaryNav !== 'builder' && !modalOpen && !newProjectModalOpen ? (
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
          className="group fixed right-4 bottom-5 z-50 flex h-14 w-14 items-center justify-center rounded-full bg-gradient-to-br from-cyan-400 to-blue-500 text-slate-950 shadow-[0_10px_32px_rgba(34,211,238,0.45)] ring-2 ring-cyan-200/40 transition-all duration-200 hover:scale-105 hover:brightness-110 hover:shadow-[0_12px_40px_rgba(34,211,238,0.65)] focus:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-[#060913] active:scale-95 sm:right-6 sm:bottom-6"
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
