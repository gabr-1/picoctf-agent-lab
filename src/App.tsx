import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  FileText,
  Menu,
  Search,
  Settings,
  ShieldCheck,
  TerminalSquare,
  X,
} from 'lucide-react';
import {
  CHALLENGE_CATEGORIES,
  type ArchitectureOverviewResponse,
  type Challenge,
  type ChallengeCategory,
  type ChallengeFile,
  type ChallengeStatus,
  type ChallengeUpdateInput,
} from '@shared/types';
import {
  analyzeChallenge,
  createChallenge,
  deleteChallenge,
  deleteChallengeFile,
  detectStoredChallengeInstance,
  fetchArchitectureOverview,
  fetchChallenges,
  fetchModelsCatalogue,
  fetchSystemConfig,
  generateChallengeProfile,
  generateInvestigationPlan,
  refreshModelsCatalogue,
  revalidateSystemConfig,
  setApiAuthToken,
  startAgentRun,
  subscribeAuthState,
  updateChallenge,
  uploadChallengeFile,
} from './api/client';
import { ArchitectureView } from './components/ArchitectureView';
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
import { SettingsView } from './components/SettingsView';
import { WorkspaceTerminalPanel } from './components/WorkspaceTerminalPanel';
import type {
  AgentAnalyzeResponse,
  ModelCapability,
  ModelsCatalogueResponse,
  PublicModelDescriptor,
  SystemConfigurationReport,
} from '@shared/types';

type NavSection =
  | 'composer'
  | 'workspaces'
  | 'orchestration'
  | 'architecture'
  | 'terminal'
  | 'settings';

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

function deriveChallengeTitle(description: string, category: ChallengeCategory): string {
  const firstLine = description.split(/\r?\n/)[0]?.trim() ?? '';
  if (!firstLine) {
    return `${category} Investigation`;
  }
  return firstLine.length > 54 ? `${firstLine.slice(0, 51)}...` : firstLine;
}

export function App() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [activeNav, setActiveNav] = useState<NavSection>('composer');

  const [challenges, setChallenges] = useState<Challenge[]>([]);
  const [loadingChallenges, setLoadingChallenges] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedChallengeId, setSelectedChallengeId] = useState<string | null>(null);
  const [terminalChallengeId, setTerminalChallengeId] = useState<string | null>(null);
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('guided');
  const [selectedModelId, setSelectedModelId] = useState<string>('auto');
  const [selectedModelDescriptor, setSelectedModelDescriptor] =
    useState<PublicModelDescriptor | null>(null);

  const [composerSubmitting, setComposerSubmitting] = useState(false);
  const [composerProgress, setComposerProgress] = useState<string | null>(null);
  const [composerError, setComposerError] = useState<string | null>(null);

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
  const [modelCapabilityFilter, setModelCapabilityFilter] = useState<ModelCapability | ''>('');

  const [analysisByChallengeId, setAnalysisByChallengeId] = useState<
    Record<string, AgentAnalyzeResponse>
  >({});
  const [analyzingChallengeId, setAnalyzingChallengeId] = useState<string | null>(null);
  const [analysisErrorByChallengeId, setAnalysisErrorByChallengeId] = useState<
    Record<string, string | null>
  >({});

  const [detailInitialTab, setDetailInitialTab] = useState<WorkspaceTabId>('intelligence');
  const [detailInitialAiView, setDetailInitialAiView] = useState<'orchestration' | 'single'>(
    'orchestration'
  );
  const [detailInitialRunId, setDetailInitialRunId] = useState<string | null>(null);
  const [detailLaunchNonce, setDetailLaunchNonce] = useState<number>(0);
  const [intelligenceRefreshNonce, setIntelligenceRefreshNonce] = useState<number>(0);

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
        capability: modelCapabilityFilter,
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
  }, [modelSearch, freeOnlyModels, modelCapabilityFilter]);

  useEffect(() => {
    return subscribeAuthState((next) => {
      setAuthRequired(next.authRequired);
      setHasAuthToken(next.hasToken);
    });
  }, []);

  const handleUnlockWithToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = authTokenDraft.trim();
    if (!clean) return;
    setApiAuthToken(clean);
    setAuthTokenDraft('');
    await Promise.all([loadChallenges(), loadArchitecture(), handleRefreshModels()]);
  };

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
      if (active) {
        setLoadingModels(true);
      }
      fetchModelsCatalogue({
        search: modelSearch,
        freeOnly: freeOnlyModels,
        capability: modelCapabilityFilter,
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
          if (active) {
            setLoadingModels(false);
          }
        });
    }, 150);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [modelSearch, freeOnlyModels, modelCapabilityFilter]);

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
      if (!query) {
        return true;
      }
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

  const openEditModal = (challenge: Challenge) => {
    setEditingChallenge(challenge);
    setModalError(null);
    setModalOpen(true);
  };

  const handleComposerSubmit = async (payload: ComposerSubmitPayload) => {
    setComposerSubmitting(true);
    setComposerError(null);
    setComposerProgress(
      payload.targetChallengeId === 'new'
        ? 'Creating isolated challenge workspace...'
        : 'Updating challenge workspace...'
    );

    try {
      setExecutionMode(payload.executionMode);
      setSelectedModelId(payload.modelChoice);
      setSelectedModelDescriptor(payload.selectedModel ?? null);

      const cleanObjective = payload.objective.trim();
      const cleanRawDesc = payload.description.trim();
      const combinedPrompt = [
        cleanObjective ? `Objective: ${cleanObjective}` : '',
        cleanRawDesc,
      ]
        .filter(Boolean)
        .join('\n\n');

      let targetId: string;
      let targetChallenge: Challenge;

      if (payload.targetChallengeId === 'new') {
        const cleanDesc =
          cleanRawDesc ||
          cleanObjective ||
          `Workspace created for ${payload.category} file inspection.`;
        const cleanTitle =
          payload.title.trim() || deriveChallengeTitle(cleanDesc, payload.category);

        setComposerProgress('Creating isolated workspace & analyzing competition instance cues...');
        targetChallenge = await createChallenge({
          title: cleanTitle,
          category: payload.category,
          difficulty: 'easy',
          points: 100,
          status: 'in_progress',
          source: 'Authorized Workspace',
          description: cleanDesc,
          notes: [
            cleanObjective ? `Objective: ${cleanObjective}` : '',
            payload.instructions ? `Instructions: ${payload.instructions}` : '',
          ]
            .filter(Boolean)
            .join('\n\n'),
          autoDetectInstance: true,
          autoDetectCategory: payload.autoDetectCategory,
          ...(payload.instructions ? { instructions: payload.instructions } : {}),
          ...(payload.officialLinks ? { officialLinks: payload.officialLinks } : {}),
        });
        targetId = targetChallenge.id;
        setChallenges((prev) => [targetChallenge, ...prev]);
        setTerminalChallengeId(targetId);
      } else {
        const existing = challenges.find((c) => c.id === payload.targetChallengeId);
        if (!existing) {
          throw new Error('Selected challenge workspace was not found.');
        }
        targetId = existing.id;
        targetChallenge = existing;
        setTerminalChallengeId(targetId);

        if (combinedPrompt) {
          const appendedNotes = existing.notes
            ? `${existing.notes}\n\n${combinedPrompt}`
            : combinedPrompt;
          targetChallenge = await updateChallenge(existing.id, {
            notes: appendedNotes,
            status: existing.status === 'unsolved' ? 'in_progress' : existing.status,
          });
          setChallenges((prev) =>
            prev.map((c) => (c.id === targetChallenge.id ? targetChallenge : c))
          );
        }
      }

      if (payload.files.length > 0) {
        const uploadedFiles: ChallengeFile[] = [];
        for (let i = 0; i < payload.files.length; i += 1) {
          const file = payload.files[i];
          setComposerProgress(
            `Staging artifact ${i + 1} of ${payload.files.length} (${file.name})...`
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
      }

      // Inspect uploaded workspace files & updated instructions/links for remote instance cues
      if (
        payload.files.length > 0 ||
        payload.targetChallengeId !== 'new'
      ) {
        setComposerProgress('Checking workspace files & instructions for remote instances...');
        try {
          const detectedRes = await detectStoredChallengeInstance(targetId, {
            ...(payload.instructions ? { instructions: payload.instructions } : {}),
            ...(payload.officialLinks ? { officialLinks: payload.officialLinks } : {}),
            modelChoice: payload.modelChoice || 'auto',
          });
          setChallenges((prev) =>
            prev.map((c) => (c.id === detectedRes.challenge.id ? detectedRes.challenge : c))
          );
        } catch {
          // Non-fatal if detection refresh fails; workspace remains ready for local analysis
        }
      }

      if (payload.executionMode === 'agent') {
        setComposerProgress('Launching multi-agent specialist orchestration...');
        const startedRun = await startAgentRun({
          challengeId: targetId,
          modelChoice: payload.modelChoice || 'auto',
          userPrompt: combinedPrompt || undefined,
          includeFiles: true,
        });
        setDetailInitialTab('specialists');
        setDetailInitialAiView('orchestration');
        setDetailInitialRunId(startedRun.runId);
        setDetailLaunchNonce((n) => n + 1);
        setSelectedChallengeId(targetId);
        setActiveNav('workspaces');
      } else {
        setComposerProgress('Generating Challenge Intelligence profile & investigation plan...');
        try {
          await generateChallengeProfile(targetId, {
            modelChoice: payload.modelChoice || 'auto',
          });
          await generateInvestigationPlan(targetId, false);
          setIntelligenceRefreshNonce((n) => n + 1);
        } catch {
          // ChallengeIntelligencePanel displays retry/manual controls if auto-generation fails
        }
        setDetailInitialTab('intelligence');
        setDetailInitialAiView('orchestration');
        setDetailInitialRunId(null);
        setDetailLaunchNonce((n) => n + 1);
        setSelectedChallengeId(targetId);
        setActiveNav('workspaces');
      }
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : 'Unable to start investigation.');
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
        modelChoice: modelChoice || selectedModelId || 'auto',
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
        setSelectedChallengeId(created.id);
        setActiveNav('workspaces');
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

  const renderChallengeTable = (secondary = false) => (
    <section
      className={`overflow-hidden rounded-2xl border backdrop-blur-md transition-colors duration-150 ${
        secondary
          ? 'border-white/[0.06] bg-[#080e1c]/50'
          : 'border-white/10 bg-[#0b1120]/85'
      }`}
    >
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
              ? 'No challenge workspaces created yet'
              : 'No challenges match your active filters'}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            {challenges.length === 0
              ? 'Use the composer above or create a challenge to stage artifacts and open the terminal.'
              : 'Adjust your search query, category, or status filter.'}
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-white/10 text-xs font-medium text-slate-400">
                <th className="px-6 py-3">Challenge Workspace</th>
                <th className="px-4 py-3">Category</th>
                <th className="px-4 py-3">Difficulty</th>
                <th className="px-4 py-3 text-right">Points</th>
                <th className="px-4 py-3 text-right">Files</th>
                <th className="px-6 py-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {filteredChallenges.map((challenge) => (
                <tr
                  key={challenge.id}
                  onClick={() => {
                    setDetailInitialTab('intelligence');
                    setDetailInitialAiView('orchestration');
                    setDetailInitialRunId(null);
                    setSelectedChallengeId(challenge.id);
                    setActiveNav('workspaces');
                  }}
                  className="cursor-pointer transition-colors duration-150 hover:bg-white/[0.035]"
                >
                  <td className="px-6 py-3.5">
                    <div className="flex items-center gap-2 font-medium text-slate-200">
                      <span>{challenge.title}</span>
                      <ArrowUpRight className="h-3.5 w-3.5 text-slate-500" />
                    </div>
                    <div className="mt-0.5 text-xs text-slate-500">{challenge.source}</div>
                  </td>
                  <td className="px-4 py-3.5 text-cyan-300/90 whitespace-nowrap">
                    {challenge.category}
                  </td>
                  <td className="px-4 py-3.5 capitalize text-slate-400 whitespace-nowrap">
                    {challenge.difficulty}
                  </td>
                  <td className="px-4 py-3.5 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                    {challenge.points}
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

  return (
    <div className="lab-ambient-backdrop flex min-h-screen flex-col text-slate-100">
      <div aria-hidden="true" className="lab-grid-overlay pointer-events-none fixed inset-0 z-0" />

      {/* Top Navigation Bar (Compact, Transparent, Visually Secondary 3-Zone Contract) */}
      <header className="sticky top-0 z-30 border-b border-white/[0.05] bg-gradient-to-b from-[#050811]/85 via-[#050811]/55 to-transparent backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-8 px-4 sm:px-8">
          <button
            type="button"
            onClick={() => {
              setSelectedChallengeId(null);
              setActiveNav('composer');
            }}
            className="inline-flex items-center gap-2 rounded-md font-display text-sm font-semibold tracking-tight text-slate-200 transition-colors duration-150 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0"
          >
            <ShieldCheck className="h-4 w-4 text-cyan-400/85" />
            <span>PicoCTF Agent Lab</span>
          </button>

          <nav
            className="hidden items-center gap-6 text-[13px] font-medium md:flex"
            aria-label="Main navigation"
          >
            <button
              type="button"
              onClick={() => {
                setSelectedChallengeId(null);
                setActiveNav('composer');
              }}
              className={`rounded-md px-1 py-1 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0 ${
                activeNav === 'composer' && !selectedChallenge
                  ? 'text-cyan-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Solve
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedChallengeId(null);
                setActiveNav('workspaces');
              }}
              className={`rounded-md px-1 py-1 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0 ${
                activeNav === 'workspaces' || Boolean(selectedChallenge)
                  ? 'text-cyan-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Workspaces ({challenges.length})
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedChallengeId(null);
                setActiveNav('orchestration');
              }}
              className={`rounded-md px-1 py-1 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0 ${
                activeNav === 'orchestration' && !selectedChallenge
                  ? 'text-cyan-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Orchestration
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedChallengeId(null);
                setActiveNav('architecture');
              }}
              className={`rounded-md px-1 py-1 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0 ${
                activeNav === 'architecture'
                  ? 'text-cyan-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Architecture
            </button>
            <button
              type="button"
              onClick={() => {
                setTerminalChallengeId((prev) => selectedChallengeId ?? prev ?? challenges[0]?.id ?? null);
                setSelectedChallengeId(null);
                setActiveNav('terminal');
              }}
              className={`inline-flex items-center gap-1.5 rounded-md px-1 py-1 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0 ${
                activeNav === 'terminal' && !selectedChallenge
                  ? 'text-cyan-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <TerminalSquare className="h-3.5 w-3.5" />
              <span>Terminal</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedChallengeId(null);
                setActiveNav('settings');
                void loadSystemConfig();
              }}
              className={`inline-flex items-center gap-1.5 rounded-md px-1 py-1 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0 ${
                activeNav === 'settings' && !selectedChallenge
                  ? 'text-cyan-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Settings className="h-3.5 w-3.5" />
              <span>Settings</span>
            </button>
          </nav>

          <div className="flex items-center gap-3 shrink-0 md:hidden">
            <button
              type="button"
              onClick={() => setMobileMenuOpen((prev) => !prev)}
              className="rounded-lg border border-white/10 bg-white/5 p-2 text-slate-300 transition-colors duration-150 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
              aria-label="Toggle navigation menu"
            >
              {mobileMenuOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {/* Mobile Nav Menu */}
        {mobileMenuOpen ? (
          <div className="border-t border-white/10 bg-[#080d17] px-4 py-3 md:hidden">
            <div className="flex flex-col gap-1">
              <button
                type="button"
                onClick={() => {
                  setSelectedChallengeId(null);
                  setActiveNav('composer');
                  setMobileMenuOpen(false);
                }}
                className="rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                Solve
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedChallengeId(null);
                  setActiveNav('workspaces');
                  setMobileMenuOpen(false);
                }}
                className="rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                Workspaces ({challenges.length})
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedChallengeId(null);
                  setActiveNav('orchestration');
                  setMobileMenuOpen(false);
                }}
                className="rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                Orchestration
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedChallengeId(null);
                  setActiveNav('architecture');
                  setMobileMenuOpen(false);
                }}
                className="rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                Architecture
              </button>
              <button
                type="button"
                onClick={() => {
                  setTerminalChallengeId((prev) => selectedChallengeId ?? prev ?? challenges[0]?.id ?? null);
                  setSelectedChallengeId(null);
                  setActiveNav('terminal');
                  setMobileMenuOpen(false);
                }}
                className="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                <TerminalSquare className="h-4 w-4 text-cyan-300" />
                <span>Terminal</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedChallengeId(null);
                  setActiveNav('settings');
                  setMobileMenuOpen(false);
                  void loadSystemConfig();
                }}
                className="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                <Settings className="h-4 w-4 text-cyan-300" />
                <span>Settings</span>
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
                Server bearer authentication is enabled. Enter your operator token (held in memory only, never saved to browser storage).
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
                className="rounded-lg bg-cyan-400 px-3 py-1.5 font-semibold text-slate-950 hover:brightness-110 whitespace-nowrap"
              >
                Unlock Workspace
              </button>
            </div>
          </form>
        ) : hasAuthToken ? (
          <div className="mb-4 flex items-center justify-end gap-2 text-[11px] text-slate-400">
            <span>Operator session unlocked (in-memory only)</span>
            <button
              type="button"
              onClick={() => setApiAuthToken('')}
              className="rounded border border-white/10 px-2 py-0.5 text-slate-300 hover:bg-white/5"
            >
              Lock
            </button>
          </div>
        ) : null}

        {activeNav === 'architecture' ? (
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
        ) : activeNav === 'settings' && !selectedChallenge ? (
          <SettingsView
            config={systemConfig}
            loading={loadingConfig}
            validating={validatingConfig}
            error={configError}
            onRetry={() => void loadSystemConfig()}
            onRevalidate={handleRevalidateConfig}
            onConfigUpdated={setSystemConfig}
            onKeyConfigured={() => void handleRefreshModels()}
          />
        ) : activeNav === 'terminal' && !selectedChallenge ? (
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
                      aria-label="Select terminal challenge workspace"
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
                  onClick={() => {
                    setDetailInitialTab('intelligence');
                    setSelectedChallengeId(activeTerminalChallenge.id);
                    setActiveNav('workspaces');
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-cyan-200 transition-colors hover:border-cyan-400/40 hover:bg-white/10"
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
                  No challenge workspace selected yet
                </p>
                <p className="mt-1 text-xs text-slate-400">
                  Describe or paste a CTF challenge in the Solve composer first to launch an isolated `/workspace` terminal.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveNav('composer')}
                  className="mt-4 inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-cyan-400 via-teal-400 to-sky-400 px-4 py-2 text-xs font-semibold text-slate-950 hover:brightness-110"
                >
                  Open Solve Composer
                </button>
              </section>
            )}
          </div>
        ) : activeNav === 'orchestration' && !selectedChallenge ? (
          <OrchestrationDashboard
            challenges={challenges}
            modelsCatalogue={modelsCatalogue}
            architecture={architecture}
            defaultModelChoice={selectedModelId}
            onSelectChallenge={(challengeId) => {
              setSelectedChallengeId(challengeId);
              setActiveNav('workspaces');
            }}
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
            initialAiViewMode={detailInitialAiView}
            initialSelectedRunId={detailInitialRunId}
            intelligenceRefreshTrigger={intelligenceRefreshNonce}
            onAnalyze={handleAnalyzeChallenge}
            onBack={() => {
              setSelectedChallengeId(null);
              setActiveNav('composer');
            }}
            onEdit={openEditModal}
            onUpdate={handleChallengeUpdate}
            onChallengeUpdated={(updated) =>
              setChallenges((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
            }
            onDelete={handleChallengeDelete}
            onUploadFile={handleFileUpload}
            onDeleteFile={handleFileDelete}
          />
        ) : activeNav === 'workspaces' ? (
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

            {/* Filter Controls */}
            <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-4">
              <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-slate-500" />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search challenge workspaces..."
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

            {renderChallengeTable(false)}
          </div>
        ) : (
          <div className="space-y-16 pb-6 sm:space-y-20">
            <HeroComposer
              challenges={challenges}
              modelsCatalogue={modelsCatalogue}
              loadingModels={loadingModels}
              refreshingModels={refreshingModels}
              modelsError={modelsError}
              modelSearch={modelSearch}
              freeOnlyModels={freeOnlyModels}
              modelCapabilityFilter={modelCapabilityFilter}
              onModelSearchChange={setModelSearch}
              onFreeOnlyChange={setFreeOnlyModels}
              onCapabilityFilterChange={setModelCapabilityFilter}
              onRefreshModels={() => void handleRefreshModels()}
              submitting={composerSubmitting}
              progressMessage={composerProgress}
              error={composerError}
              onSubmit={handleComposerSubmit}
            />

            {/* Visually Secondary Existing Workspaces Section Below Hero */}
            <section className="mx-auto w-full max-w-4xl space-y-4 border-t border-white/[0.06] pt-8">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-sm font-semibold tracking-tight text-slate-200">
                    Recent Challenge Workspaces
                  </h2>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Resume an isolated challenge workspace or inspect staged files and terminal history.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => setActiveNav('workspaces')}
                  className="rounded-md px-1 py-0.5 text-xs font-medium text-cyan-300/85 transition-colors duration-150 hover:text-cyan-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0"
                >
                  View all workspaces ({challenges.length})
                </button>
              </div>

              {renderChallengeTable(true)}
            </section>
          </div>
        )}
      </main>

      <footer className="relative z-10 border-t border-white/[0.05] py-5 text-center text-xs text-slate-500">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 sm:px-8">
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-teal-400/75" />
            <span>Authorized educational CTF challenges and isolated workspaces only.</span>
          </span>
          <span className="font-mono text-slate-600">PicoCTF Agent Lab</span>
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
    </div>
  );
}

export default App;
