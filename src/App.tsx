import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  FileText,
  FolderCode,
  Menu,
  MessageSquare,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  TerminalSquare,
  X,
} from 'lucide-react';
import {
  CHALLENGE_CATEGORIES,
  type AgentAnalyzeResponse,
  type ArchitectureOverviewResponse,
  type Challenge,
  type ChallengeCategory,
  type ChallengeFile,
  type ChallengeStatus,
  type ChallengeUpdateInput,
  type GeneralTaskCategory,
  type ModelCapability,
  type ModelsCatalogueResponse,
  type ProjectWorkspaceSummary,
  type PublicDualTaskResult,
  type PublicModelDescriptor,
  type PublicSolveResult,
  type SystemConfigurationReport,
} from '@shared/types';
import {
  analyzeChallenge,
  cancelDualTask,
  cancelSolve,
  clarifyDualTask,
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
  fetchProjectDetail,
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
  submitDualTask,
  subscribeAuthState,
  updateChallenge,
  uploadChallengeFile,
} from './api/client';
import { ArchitectureView } from './components/ArchitectureView';
import { AssistantView } from './components/AssistantView';
import {
  ChallengeDetailPanel,
  type WorkspaceTabId,
} from './components/ChallengeDetailPanel';
import {
  ChallengeFormModal,
  type ChallengeModalSubmitPayload,
} from './components/ChallengeFormModal';
import {
  HeroComposer,
  type ComposerSubmitPayload,
  type ExecutionMode,
} from './components/HeroComposer';
import { OrchestrationDashboard } from './components/OrchestrationDashboard';
import { ProjectsView } from './components/ProjectsView';
import { SettingsView } from './components/SettingsView';
import { SolveResultPanel } from './components/SolveResultPanel';
import { TaskResultPanel } from './components/TaskResultPanel';
import { WorkspaceTerminalPanel } from './components/WorkspaceTerminalPanel';
import {
  loadUiPreferences,
  saveUiPreferences,
  type UiPreferences,
} from './preferences';

type PrimaryNav = 'solve' | 'projects' | 'assistant' | 'history' | 'settings' | 'details';
type DetailsTab = 'workspaces' | 'orchestration' | 'terminal' | 'architecture';

const LAST_SOLVE_STORAGE_KEY = 'picoctf_last_solve_id';
const LAST_TASK_STORAGE_KEY = 'picoctf_last_task_id';

const TASK_CATEGORY_LABEL: Record<GeneralTaskCategory, string> = {
  NEW_PROJECT: 'New Project',
  MODIFY_PROJECT: 'Modify Project',
  DEBUG_PROJECT: 'Debug Project',
  EXPLAIN_CODE: 'Explain Code',
  AUTOMATE_TASK: 'Automation',
  DATA_ANALYSIS: 'Data Analysis',
  SECURITY_CTF: 'Security / CTF',
  OTHER: 'General Task',
};

const STATUS_LABEL: Record<ChallengeStatus, string> = {
  unsolved: 'Unsolved',
  in_progress: 'In Progress',
  solved: 'Solved',
};

const STATUS_TEXT_CLASS: Record<ChallengeStatus, string> = {
  unsolved: 'text-slate-400',
  in_progress: 'text-amber-300',
  solved: 'text-emerald-400',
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

export function App() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [primaryNav, setPrimaryNav] = useState<PrimaryNav>('solve');
  const [detailsTab, setDetailsTab] = useState<DetailsTab>('workspaces');
  const [uiPreferences, setUiPreferences] = useState<UiPreferences>(() => loadUiPreferences());
  const [completionNotice, setCompletionNotice] = useState<string | null>(null);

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

  const [selectedChallengeId, setSelectedChallengeId] = useState<string | null>(null);
  const [terminalChallengeId, setTerminalChallengeId] = useState<string | null>(null);
  const [executionMode] = useState<ExecutionMode>('solve');
  const [selectedModelId] = useState<string>('auto');
  const [selectedModelDescriptor] = useState<PublicModelDescriptor | null>(null);

  const [composerSubmitting, setComposerSubmitting] = useState(false);
  const [composerProgress, setComposerProgress] = useState<string | null>(null);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [composerKey, setComposerKey] = useState(0);

  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'All' | ChallengeCategory>('All');
  const [statusFilter, setStatusFilter] = useState<'all' | ChallengeStatus>('all');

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

  const [analysisByChallengeId, setAnalysisByChallengeId] = useState<
    Record<string, AgentAnalyzeResponse>
  >({});
  const [analyzingChallengeId, setAnalyzingChallengeId] = useState<string | null>(null);
  const [analysisErrorByChallengeId, setAnalysisErrorByChallengeId] = useState<
    Record<string, string | null>
  >({});

  const [detailInitialTab, setDetailInitialTab] = useState<WorkspaceTabId>('intelligence');
  const [detailLaunchNonce, setDetailLaunchNonce] = useState<number>(0);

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
          if (updated.status !== 'running') {
            if (uiPreferences.notifyOnComplete && updated.status !== 'needs_clarification') {
              const modeLabel = updated.mode === 'BUILD' ? 'Project task' : 'Analysis';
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

  const selectedChallenge = useMemo(
    () => challenges.find((c) => c.id === selectedChallengeId) ?? null,
    [challenges, selectedChallengeId]
  );

  const activeTerminalChallenge = useMemo(
    () =>
      challenges.find((c) => c.id === (terminalChallengeId ?? selectedChallengeId)) ??
      challenges[0] ??
      null,
    [challenges, terminalChallengeId, selectedChallengeId]
  );

  const filteredChallenges = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return challenges.filter((challenge) => {
      if (categoryFilter !== 'All' && challenge.category !== categoryFilter) {
        return false;
      }
      if (statusFilter !== 'all' && challenge.status !== statusFilter) {
        return false;
      }
      if (!query) return true;
      return (
        challenge.title.toLowerCase().includes(query) ||
        challenge.description.toLowerCase().includes(query) ||
        challenge.category.toLowerCase().includes(query) ||
        challenge.source.toLowerCase().includes(query)
      );
    });
  }, [challenges, categoryFilter, statusFilter, searchQuery]);

  const stats = useMemo(() => {
    const solvedCount = challenges.filter((c) => c.status === 'solved').length;
    const activeCount = challenges.filter((c) => c.status === 'in_progress').length;
    const fileCount = challenges.reduce((acc, c) => acc + c.files.length, 0);
    return {
      total: challenges.length,
      solved: solvedCount,
      inProgress: activeCount,
      files: fileCount,
    };
  }, [challenges]);

  const handleNewSolve = () => {
    setActiveTask(null);
    writeLastTaskId(null);
    setActiveSolveRun(null);
    writeLastSolveId(null);
    setComposerError(null);
    setComposerKey((k) => k + 1);
    setSelectedChallengeId(null);
    setPrimaryNav('solve');
    setMobileMenuOpen(false);
  };

  const handleClarifyTask = async (taskId: string, answer: string) => {
    setClarifyingTaskId(taskId);
    setComposerError(null);
    try {
      const updated = await clarifyDualTask(taskId, answer);
      setActiveTask(updated);
      setTaskHistory((prev) => [updated, ...prev.filter((t) => t.taskId !== updated.taskId)]);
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
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : 'Unable to apply project update.');
    } finally {
      setIteratingTaskId(null);
    }
  };

  const handleOpenProject = async (project: ProjectWorkspaceSummary) => {
    setComposerError(null);
    try {
      const detail = await fetchProjectDetail(project.workspaceId);
      if (detail.tasks.length > 0) {
        setActiveTask(detail.tasks[0]);
        setActiveSolveRun(null);
        setPrimaryNav('solve');
      } else {
        openWorkspaceDiagnostics(project.workspaceId);
      }
    } catch (err) {
      setProjectsError(err instanceof Error ? err.message : 'Unable to open project.');
    }
  };

  const handleDeleteProject = async (workspaceId: string) => {
    try {
      await deleteProjectWorkspace(workspaceId);
      setProjects((prev) => prev.filter((p) => p.workspaceId !== workspaceId));
      setChallenges((prev) => prev.filter((c) => c.id !== workspaceId));
      setTaskHistory((prev) => prev.filter((t) => t.workspaceId !== workspaceId));
      if (activeTask?.workspaceId === workspaceId) {
        setActiveTask(null);
        writeLastTaskId(null);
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
      setActiveSolveRun(null);
      setPrimaryNav('solve');
      void loadSolveHistory();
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
      setPrimaryNav('solve');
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
    setComposerProgress('Creating project workspace...');

    try {
      const cleanRawDesc = payload.description.trim();
      const cleanDesc =
        cleanRawDesc || `Workspace created for ${payload.category} file inspection.`;
      const cleanTitle =
        payload.title.trim() || deriveChallengeTitle(cleanDesc, payload.category);

      const targetChallenge = await createChallenge({
        title: cleanTitle,
        category: payload.category,
        difficulty: 'easy',
        points: 100,
        status: 'in_progress',
        source: 'B345T 44',
        description: cleanDesc,
        notes: payload.instructions ? `Instructions: ${payload.instructions}` : '',
        autoDetectInstance: true,
        autoDetectCategory: true,
        ...(payload.instructions ? { instructions: payload.instructions } : {}),
        ...(payload.officialLinks ? { officialLinks: payload.officialLinks } : {}),
      });

      const targetId = targetChallenge.id;
      setChallenges((prev) => [targetChallenge, ...prev]);
      setTerminalChallengeId(targetId);

      if (payload.files.length > 0) {
        const uploadedFiles: ChallengeFile[] = [];
        for (let i = 0; i < payload.files.length; i += 1) {
          const file = payload.files[i];
          setComposerProgress(
            `Staging file ${i + 1} of ${payload.files.length} (${file.name})...`
          );
          const uploaded = await uploadChallengeFile(targetId, file);
          uploadedFiles.push(uploaded);
        }
        setChallenges((prev) =>
          prev.map((c) =>
            c.id === targetId
              ? {
                  ...c,
                  files: [...c.files, ...uploadedFiles],
                  updatedAt: new Date().toISOString(),
                }
              : c
          )
        );
        try {
          const detectedRes = await detectStoredChallengeInstance(targetId, {
            ...(payload.instructions ? { instructions: payload.instructions } : {}),
            ...(payload.officialLinks ? { officialLinks: payload.officialLinks } : {}),
            modelChoice: 'auto',
          });
          setChallenges((prev) =>
            prev.map((c) => (c.id === detectedRes.challenge.id ? detectedRes.challenge : c))
          );
        } catch {
          // Non-fatal
        }
      }

      setComposerProgress('Planning project & selecting specialists...');
      const task = await submitDualTask({
        title: cleanTitle,
        description: cleanDesc,
        workspaceId: targetId,
        modelChoice: 'auto',
        instructions: payload.instructions || undefined,
        officialLinks: payload.officialLinks,
        ...(payload.preferredStack ? { preferredStack: payload.preferredStack } : {}),
      });
      setActiveTask(task);
      setActiveSolveRun(null);
      writeLastSolveId(null);
      setTaskHistory((prev) => [task, ...prev.filter((t) => t.taskId !== task.taskId)]);
      void loadProjects();
      setSelectedChallengeId(null);
      setPrimaryNav('solve');
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : 'Unable to start autonomous task.');
    } finally {
      setComposerSubmitting(false);
      setComposerProgress(null);
    }
  };

  const handleAnalyzeChallenge = async (
    challengeId: string,
    modelChoice?: string,
    userPrompt?: string,
    includeFiles = true
  ) => {
    setAnalyzingChallengeId(challengeId);
    setAnalysisErrorByChallengeId((prev) => ({ ...prev, [challengeId]: null }));
    try {
      const result = await analyzeChallenge({
        challengeId,
        modelChoice: modelChoice || 'auto',
        userPrompt,
        includeFiles,
      });
      setAnalysisByChallengeId((prev) => ({ ...prev, [challengeId]: result }));
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unable to complete server-side challenge analysis.';
      setAnalysisErrorByChallengeId((prev) => ({ ...prev, [challengeId]: msg }));
    } finally {
      setAnalyzingChallengeId((current) => (current === challengeId ? null : current));
    }
  };

  const openEditModal = (challenge: Challenge) => {
    setEditingChallenge(challenge);
    setModalError(null);
    setModalOpen(true);
  };

  const openWorkspaceDiagnostics = (challengeId: string) => {
    setDetailInitialTab('intelligence');
    setDetailLaunchNonce((n) => n + 1);
    setSelectedChallengeId(challengeId);
    setDetailsTab('workspaces');
    setPrimaryNav('details');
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
        openWorkspaceDiagnostics(created.id);
      }
      setModalOpen(false);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Unable to save challenge.');
    } finally {
      setSubmittingModal(false);
    }
  };

  const handleChallengeUpdate = async (id: string, patch: ChallengeUpdateInput) => {
    const updated = await updateChallenge(id, patch);
    setChallenges((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
  };

  const handleChallengeDelete = async (id: string) => {
    await deleteChallenge(id);
    setChallenges((prev) => prev.filter((c) => c.id !== id));
    setSolveHistory((prev) => prev.filter((r) => r.challengeId !== id));
    if (activeSolveRun?.challengeId === id) {
      setActiveSolveRun(null);
      writeLastSolveId(null);
    }
    if (selectedChallengeId === id) {
      setSelectedChallengeId(null);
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

  const renderChallengeTable = () => (
    <section className="overflow-hidden rounded-2xl border border-white/10 bg-[#0b1120]/85">
      {loadError ? (
        <div className="p-6 text-sm text-red-300">
          <p>{loadError}</p>
          <button
            type="button"
            onClick={() => void loadChallenges()}
            className="mt-3 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700"
          >
            Retry
          </button>
        </div>
      ) : loadingChallenges ? (
        <div className="divide-y divide-white/5">
          {[0, 1, 2].map((row) => (
            <div key={row} className="h-14 animate-pulse px-6 py-4" />
          ))}
        </div>
      ) : filteredChallenges.length === 0 ? (
        <div className="px-6 py-12 text-center">
          <p className="text-sm font-medium text-slate-200">
            {challenges.length === 0
              ? 'No workspaces created yet'
              : 'No workspaces match your active filters'}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            {challenges.length === 0
              ? 'Describe a project, edit, script, or analysis on Home to create an isolated workspace.'
              : 'Adjust your search query, category, or status filter.'}
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-white/10 text-xs font-medium text-slate-400">
                <th className="px-6 py-3">Workspace</th>
                <th className="px-4 py-3">Category</th>
                <th className="px-4 py-3 text-right">Files</th>
                <th className="px-6 py-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {filteredChallenges.map((challenge) => (
                <tr
                  key={challenge.id}
                  onClick={() => openWorkspaceDiagnostics(challenge.id)}
                  className="cursor-pointer transition-colors duration-150 hover:bg-white/[0.035]"
                >
                  <td className="px-6 py-3.5">
                    <div className="flex items-center gap-2 font-medium text-slate-200">
                      <span>{challenge.title}</span>
                      <ArrowUpRight className="h-3.5 w-3.5 text-slate-500" />
                    </div>
                  </td>
                  <td className="px-4 py-3.5 text-cyan-300/90 whitespace-nowrap">
                    {challenge.category}
                  </td>
                  <td className="px-4 py-3.5 text-right font-mono tabular-nums text-slate-400 whitespace-nowrap">
                    <span className="inline-flex items-center gap-1">
                      <FileText className="h-3.5 w-3.5 text-slate-500" />
                      {challenge.files.length}
                    </span>
                  </td>
                  <td
                    className={`px-6 py-3.5 text-xs font-medium whitespace-nowrap ${
                      STATUS_TEXT_CLASS[challenge.status]
                    }`}
                  >
                    {STATUS_LABEL[challenge.status]}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );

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
                              setPrimaryNav('solve');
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
                            setPrimaryNav('solve');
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
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-200">
              Saved Workspaces ({challenges.length})
            </h2>
            <button
              type="button"
              onClick={() => {
                setDetailsTab('workspaces');
                setSelectedChallengeId(null);
                setPrimaryNav('details');
              }}
              className="text-xs font-medium text-cyan-300 hover:text-cyan-200"
            >
              Inspect in Technical Details
            </button>
          </div>
          {renderChallengeTable()}
        </div>
      ) : null}
    </div>
  );

  const handleUiPreferencesChange = useCallback((next: UiPreferences) => {
    setUiPreferences(next);
    saveUiPreferences(next);
  }, []);

  const renderDetailsNav = () => {
    const tabs: Array<{ id: DetailsTab; label: string }> = [
      { id: 'workspaces', label: `Workspaces (${challenges.length})` },
      { id: 'orchestration', label: 'Orchestration' },
      { id: 'terminal', label: 'Terminal' },
      { id: 'architecture', label: 'Architecture' },
    ];

    return (
      <div className="mb-6 flex items-center gap-6 overflow-x-auto border-b border-white/[0.08]">
        {tabs.map((tab) => {
          const isActive = detailsTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setSelectedChallengeId(null);
                setDetailsTab(tab.id);
                if (tab.id === 'terminal') {
                  setTerminalChallengeId((prev) => prev ?? challenges[0]?.id ?? null);
                }
              }}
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

      {/* Clean 3-Zone Top Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-white/[0.06] bg-[#050811]/90 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-6 px-4 sm:px-8">
          {/* Left: Wordmark */}
          <button
            type="button"
            onClick={() => {
              setSelectedChallengeId(null);
              setPrimaryNav('solve');
            }}
            className="inline-flex items-center gap-2 rounded-md font-display text-sm font-semibold tracking-tight text-slate-100 transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0"
          >
            <ShieldCheck className="h-4 w-4 text-cyan-400" />
            <span>B345T 44</span>
          </button>

          {/* Center: 3 primary items */}
          <nav
            className="hidden items-center gap-7 text-sm font-medium md:flex"
            aria-label="Main navigation"
          >
            <button
              type="button"
              onClick={() => {
                setSelectedChallengeId(null);
                setPrimaryNav('solve');
              }}
              className={`rounded-md py-1 transition-colors whitespace-nowrap shrink-0 ${
                primaryNav === 'solve' ? 'text-cyan-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Home
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedChallengeId(null);
                setPrimaryNav('projects');
                void loadProjects();
              }}
              className={`rounded-md py-1 transition-colors whitespace-nowrap shrink-0 ${
                primaryNav === 'projects' ? 'text-cyan-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Projects
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedChallengeId(null);
                setPrimaryNav('assistant');
              }}
              className={`rounded-md py-1 transition-colors whitespace-nowrap shrink-0 ${
                primaryNav === 'assistant' ? 'text-cyan-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Assistant
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedChallengeId(null);
                setPrimaryNav('history');
                void loadSolveHistory();
              }}
              className={`rounded-md py-1 transition-colors whitespace-nowrap shrink-0 ${
                primaryNav === 'history' ? 'text-cyan-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              History
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedChallengeId(null);
                setPrimaryNav('settings');
                void loadSystemConfig();
              }}
              className={`rounded-md py-1 transition-colors whitespace-nowrap shrink-0 ${
                primaryNav === 'settings' ? 'text-cyan-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Settings
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedChallengeId(null);
                setPrimaryNav('details');
              }}
              className={`rounded-md py-1 transition-colors whitespace-nowrap shrink-0 ${
                primaryNav === 'details' ? 'text-cyan-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Technical Details
            </button>
          </nav>

          {/* Right: Primary action */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleNewSolve}
              className="hidden h-8 items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.08] whitespace-nowrap shrink-0 md:inline-flex"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Task</span>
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
            <div className="flex flex-col gap-1">
              <button
                type="button"
                onClick={() => {
                  setSelectedChallengeId(null);
                  setPrimaryNav('solve');
                  setMobileMenuOpen(false);
                }}
                className="rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                Home
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedChallengeId(null);
                  setPrimaryNav('projects');
                  void loadProjects();
                  setMobileMenuOpen(false);
                }}
                className="rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                Projects
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedChallengeId(null);
                  setPrimaryNav('assistant');
                  setMobileMenuOpen(false);
                }}
                className="rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                Assistant
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedChallengeId(null);
                  setPrimaryNav('history');
                  void loadSolveHistory();
                  setMobileMenuOpen(false);
                }}
                className="rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                History
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedChallengeId(null);
                  setPrimaryNav('settings');
                  void loadSystemConfig();
                  setMobileMenuOpen(false);
                }}
                className="rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                Settings
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedChallengeId(null);
                  setPrimaryNav('details');
                  setMobileMenuOpen(false);
                }}
                className="rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                Technical Details
              </button>
              <button
                type="button"
                onClick={handleNewSolve}
                className="mt-1 inline-flex items-center gap-2 rounded-lg border border-white/15 px-3 py-2 text-left text-sm font-medium text-cyan-200 hover:bg-white/5"
              >
                <Plus className="h-4 w-4" />
                <span>New Task</span>
              </button>
            </div>
          </div>
        ) : null}
      </header>

      {/* Main Content */}
      <main className="relative z-10 mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-8 sm:py-8">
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

        {primaryNav === 'solve' ? (
          <div className="pb-8">
            <HeroComposer
              key={composerKey}
              submitting={composerSubmitting}
              progressMessage={composerProgress}
              error={composerError}
              onSubmit={handleComposerSubmit}
            />

            {activeTask ? (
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
            ) : projects.length > 0 ? (
              <section className="mx-auto mt-10 max-w-3xl">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-2 text-xs font-medium text-slate-400">
                    <FolderCode className="h-3.5 w-3.5 text-cyan-300/80" />
                    <span>Recent Projects</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedChallengeId(null);
                      setPrimaryNav('projects');
                      void loadProjects();
                    }}
                    className="inline-flex items-center gap-1 text-xs font-medium text-cyan-300 hover:text-cyan-200"
                  >
                    <span>View all</span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                </div>
                <div className="divide-y divide-white/[0.06] overflow-hidden rounded-xl border border-white/10 bg-[#0b1120]/70">
                  {projects.slice(0, 4).map((project) => (
                    <button
                      key={project.workspaceId}
                      type="button"
                      onClick={() => void handleOpenProject(project)}
                      className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors hover:bg-white/[0.03]"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-slate-100">
                          {project.title}
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500">
                          {TASK_CATEGORY_LABEL[project.category] ?? 'Project'} ·{' '}
                          <span className="tabular-nums">{project.fileCount}</span> file(s)
                        </div>
                      </div>
                      <span className="text-xs font-medium text-cyan-300 whitespace-nowrap shrink-0">
                        Open
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        ) : primaryNav === 'projects' ? (
          <ProjectsView
            projects={projects}
            loading={loadingProjects}
            error={projectsError}
            onRefresh={() => void loadProjects()}
            onOpenProject={(project) => void handleOpenProject(project)}
            onNewProject={handleNewSolve}
            onDeleteProject={(workspaceId) => void handleDeleteProject(workspaceId)}
          />
        ) : primaryNav === 'assistant' ? (
          <AssistantView
            onOpenSettings={() => {
              setSelectedChallengeId(null);
              setPrimaryNav('settings');
              void loadSystemConfig();
            }}
            onOpenBuilder={() => {
              setSelectedChallengeId(null);
              setPrimaryNav('solve');
            }}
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

            {detailsTab === 'architecture' ? (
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
            ) : detailsTab === 'terminal' && !selectedChallenge ? (
              <div className="space-y-4">
                <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0b1120]/85 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="inline-flex items-center gap-2 text-sm font-semibold text-white">
                      <TerminalSquare className="h-4 w-4 text-cyan-300" />
                      <span>Workspace Terminal</span>
                    </div>
                    {challenges.length > 0 ? (
                      <label className="inline-flex items-center gap-2 text-xs text-slate-400">
                        <span>Workspace:</span>
                        <select
                          value={activeTerminalChallenge?.id ?? ''}
                          onChange={(e) => setTerminalChallengeId(e.target.value)}
                          aria-label="Select terminal workspace"
                          className="rounded-lg border border-white/10 bg-slate-950/80 px-2.5 py-1.5 text-xs font-medium text-slate-200 focus:border-cyan-400/50 focus:outline-none"
                        >
                          {challenges.map((chal) => (
                            <option key={chal.id} value={chal.id} className="bg-slate-900">
                              {chal.title} ({chal.category})
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                  </div>

                  {activeTerminalChallenge ? (
                    <button
                      type="button"
                      onClick={() => openWorkspaceDiagnostics(activeTerminalChallenge.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-cyan-200 hover:bg-white/10"
                    >
                      <span>Open Full Workspace</span>
                      <ArrowUpRight className="h-3.5 w-3.5" />
                    </button>
                  ) : null}
                </section>

                {activeTerminalChallenge ? (
                  <WorkspaceTerminalPanel
                    key={activeTerminalChallenge.id}
                    challengeId={activeTerminalChallenge.id}
                  />
                ) : (
                  <section className="rounded-2xl border border-white/10 bg-[#0b1120]/85 px-6 py-12 text-center">
                    <p className="text-sm font-medium text-slate-200">
                      No workspace available yet
                    </p>
                    <p className="mt-1 text-xs text-slate-400">
                      Start a project or analysis from Home to create an isolated workspace terminal.
                    </p>
                  </section>
                )}
              </div>
            ) : detailsTab === 'orchestration' && !selectedChallenge ? (
              <OrchestrationDashboard
                challenges={challenges}
                modelsCatalogue={modelsCatalogue}
                architecture={architecture}
                defaultModelChoice={selectedModelId}
                onSelectChallenge={openWorkspaceDiagnostics}
              />
            ) : selectedChallenge ? (
              <ChallengeDetailPanel
                key={`${selectedChallenge.id}:${detailLaunchNonce}`}
                challenge={selectedChallenge}
                architecture={architecture}
                modelsCatalogue={modelsCatalogue}
                availableModels={modelsCatalogue?.models}
                selectedModelDescriptor={selectedModelDescriptor}
                executionMode={executionMode}
                selectedModelId={selectedModelId}
                analysisResult={analysisByChallengeId[selectedChallenge.id] ?? null}
                analyzing={analyzingChallengeId === selectedChallenge.id}
                analysisError={analysisErrorByChallengeId[selectedChallenge.id] ?? null}
                initialWorkspaceTab={detailInitialTab}
                initialAiViewMode="orchestration"
                initialSelectedRunId={null}
                intelligenceRefreshTrigger={0}
                onAnalyze={handleAnalyzeChallenge}
                onBack={() => setSelectedChallengeId(null)}
                onEdit={openEditModal}
                onUpdate={handleChallengeUpdate}
                onChallengeUpdated={(updated) =>
                  setChallenges((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
                }
                onDelete={handleChallengeDelete}
                onUploadFile={handleFileUpload}
                onDeleteFile={handleFileDelete}
              />
            ) : (
              <div className="space-y-6">
                <section className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                  <div className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-4">
                    <div className="text-xs text-slate-400">Total Workspaces</div>
                    <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-white">
                      {stats.total}
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-4">
                    <div className="text-xs text-slate-400">In Progress</div>
                    <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-amber-300">
                      {stats.inProgress}
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-4">
                    <div className="text-xs text-slate-400">Solved</div>
                    <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-emerald-400">
                      {stats.solved}
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-4">
                    <div className="text-xs text-slate-400">Workspace Files</div>
                    <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-cyan-300">
                      {stats.files}
                    </div>
                  </div>
                </section>

                <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-4">
                  <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                    <div className="relative flex-1">
                      <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-slate-500" />
                      <input
                        type="search"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Search workspaces..."
                        className="w-full rounded-lg border border-white/10 bg-slate-950/70 py-2 pr-3 pl-9 text-sm text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={categoryFilter}
                        onChange={(e) =>
                          setCategoryFilter(e.target.value as 'All' | ChallengeCategory)
                        }
                        aria-label="Filter by category"
                        className="rounded-lg border border-white/10 bg-slate-950/70 px-3 py-2 text-sm text-slate-200 focus:border-cyan-400/50 focus:outline-none"
                      >
                        <option value="All" className="bg-slate-900">
                          All Categories
                        </option>
                        {CHALLENGE_CATEGORIES.map((cat) => (
                          <option key={cat} value={cat} className="bg-slate-900">
                            {cat}
                          </option>
                        ))}
                      </select>

                      <div className="flex items-center gap-1 rounded-lg border border-white/10 bg-slate-950/70 p-1">
                        {(['all', 'unsolved', 'in_progress', 'solved'] as const).map((st) => (
                          <button
                            key={st}
                            type="button"
                            onClick={() => setStatusFilter(st)}
                            className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                              statusFilter === st
                                ? 'bg-cyan-500/20 text-cyan-200'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            {st === 'all' ? 'All' : STATUS_LABEL[st]}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </section>

                {renderChallengeTable()}
              </div>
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

      {primaryNav !== 'assistant' && !modalOpen ? (
        <button
          type="button"
          onClick={() => {
            setMobileMenuOpen(false);
            setPrimaryNav('assistant');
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
