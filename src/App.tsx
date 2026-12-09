import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FileText,
  FolderKanban,
  Layers,
  Menu,
  Moon,
  Plus,
  Search,
  ShieldCheck,
  Sun,
  X,
} from 'lucide-react';
import {
  CHALLENGE_CATEGORIES,
  type ArchitectureOverviewResponse,
  type Challenge,
  type ChallengeCategory,
  type ChallengeCreateInput,
  type ChallengeStatus,
  type ChallengeUpdateInput,
} from '@shared/types';
import {
  createChallenge,
  deleteChallenge,
  deleteChallengeFile,
  fetchArchitectureOverview,
  fetchChallenges,
  updateChallenge,
  uploadChallengeFile,
} from './api/client';
import { ArchitectureView } from './components/ArchitectureView';
import { ChallengeDetailPanel } from './components/ChallengeDetailPanel';
import { ChallengeFormModal } from './components/ChallengeFormModal';

type NavSection = 'challenges' | 'architecture';

const STATUS_LABEL: Record<ChallengeStatus, string> = {
  unsolved: 'Unsolved',
  in_progress: 'In Progress',
  solved: 'Solved',
};

const STATUS_TEXT_CLASS: Record<ChallengeStatus, string> = {
  unsolved: 'text-slate-600 dark:text-slate-400',
  in_progress: 'text-amber-700 dark:text-amber-400',
  solved: 'text-emerald-700 dark:text-emerald-400',
};

export function App() {
  const [darkMode, setDarkMode] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [activeNav, setActiveNav] = useState<NavSection>('challenges');

  const [challenges, setChallenges] = useState<Challenge[]>([]);
  const [loadingChallenges, setLoadingChallenges] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedChallengeId, setSelectedChallengeId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'All' | ChallengeCategory>('All');
  const [statusFilter, setStatusFilter] = useState<'all' | ChallengeStatus>('all');

  const [modalOpen, setModalOpen] = useState(false);
  const [editingChallenge, setEditingChallenge] = useState<Challenge | null>(null);
  const [submittingModal, setSubmittingModal] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const [architecture, setArchitecture] = useState<ArchitectureOverviewResponse | null>(null);
  const [loadingArch, setLoadingArch] = useState(false);
  const [archError, setArchError] = useState<string | null>(null);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);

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

    return () => {
      active = false;
    };
  }, []);

  const selectedChallenge = useMemo(
    () => challenges.find((c) => c.id === selectedChallengeId) ?? null,
    [challenges, selectedChallengeId]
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

  const openCreateModal = () => {
    setEditingChallenge(null);
    setModalError(null);
    setModalOpen(true);
  };

  const openEditModal = (challenge: Challenge) => {
    setEditingChallenge(challenge);
    setModalError(null);
    setModalOpen(true);
  };

  const handleModalSubmit = async (payload: ChallengeCreateInput) => {
    setSubmittingModal(true);
    setModalError(null);
    try {
      if (editingChallenge) {
        const updated = await updateChallenge(editingChallenge.id, payload);
        setChallenges((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      } else {
        const created = await createChallenge(payload);
        setChallenges((prev) => [created, ...prev]);
        setSelectedChallengeId(created.id);
        setActiveNav('challenges');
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

  const breadcrumb =
    activeNav === 'architecture'
      ? 'Workspace / Platform Architecture'
      : selectedChallenge
        ? `Workspace / Challenges / ${selectedChallenge.title}`
        : 'Workspace / Challenges';

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <div className="flex min-h-screen">
        {/* Desktop Sidebar */}
        <aside className="hidden w-64 shrink-0 flex-col border-r border-slate-200 bg-white lg:flex dark:border-slate-800 dark:bg-slate-900">
          <div className="flex h-16 items-center border-b border-slate-200 px-6 dark:border-slate-800">
            <span className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap dark:text-slate-100">
              PicoCTF Agent Lab
            </span>
          </div>

          <nav className="flex-1 space-y-1 p-4" aria-label="Primary navigation">
            <button
              type="button"
              onClick={() => {
                setActiveNav('challenges');
                setSelectedChallengeId(null);
              }}
              className={`flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap ${
                activeNav === 'challenges'
                  ? 'bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100'
                  : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/60 dark:hover:text-slate-100'
              }`}
            >
              <FolderKanban className="h-4 w-4 shrink-0" />
              Challenges
            </button>

            <button
              type="button"
              onClick={() => setActiveNav('architecture')}
              className={`flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap ${
                activeNav === 'architecture'
                  ? 'bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100'
                  : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/60 dark:hover:text-slate-100'
              }`}
            >
              <Layers className="h-4 w-4 shrink-0" />
              Architecture
            </button>
          </nav>

          <div className="border-t border-slate-200 p-4 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
            <div className="flex items-start gap-2">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
              <span>Authorized educational CTF workspaces only.</span>
            </div>
          </div>
        </aside>

        {/* Mobile Drawer */}
        {mobileMenuOpen ? (
          <div className="fixed inset-0 z-40 flex lg:hidden">
            <div
              className="fixed inset-0 bg-slate-950/40"
              onClick={() => setMobileMenuOpen(false)}
            />
            <aside className="relative z-50 flex w-64 flex-col border-r border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
              <div className="flex h-16 items-center justify-between border-b border-slate-200 px-5 dark:border-slate-800">
                <span className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                  PicoCTF Agent Lab
                </span>
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
                  aria-label="Close navigation menu"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <nav className="space-y-1 p-4">
                <button
                  type="button"
                  onClick={() => {
                    setActiveNav('challenges');
                    setSelectedChallengeId(null);
                    setMobileMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <FolderKanban className="h-4 w-4" />
                  Challenges
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveNav('architecture');
                    setMobileMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Layers className="h-4 w-4" />
                  Architecture
                </button>
              </nav>
            </aside>
          </div>
        ) : null}

        {/* Main Workspace */}
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-16 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 sm:px-8 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex min-w-0 items-center gap-3">
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                className="rounded-md p-2 text-slate-600 hover:bg-slate-100 lg:hidden dark:text-slate-300 dark:hover:bg-slate-800"
                aria-label="Open navigation menu"
              >
                <Menu className="h-4 w-4" />
              </button>
              <span className="truncate text-sm font-medium text-slate-600 dark:text-slate-300">
                {breadcrumb}
              </span>
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => setDarkMode((prev) => !prev)}
                className="rounded-md border border-slate-300 bg-white p-2 text-slate-600 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300 dark:hover:bg-slate-800"
                aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              >
                {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </button>

              <button
                type="button"
                onClick={openCreateModal}
                className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 whitespace-nowrap shrink-0"
              >
                <Plus className="h-4 w-4" />
                New Challenge
              </button>
            </div>
          </header>

          <main className="mx-auto w-full max-w-[1200px] flex-1 p-4 sm:p-8">
            {activeNav === 'architecture' ? (
              <ArchitectureView
                overview={architecture}
                loading={loadingArch}
                error={archError}
                onRetry={() => void loadArchitecture()}
              />
            ) : selectedChallenge ? (
              <ChallengeDetailPanel
                key={selectedChallenge.id}
                challenge={selectedChallenge}
                onBack={() => setSelectedChallengeId(null)}
                onEdit={openEditModal}
                onUpdate={handleChallengeUpdate}
                onDelete={handleChallengeDelete}
                onUploadFile={handleFileUpload}
                onDeleteFile={handleFileDelete}
              />
            ) : (
              <div className="space-y-6">
                {/* Summary Strip */}
                <section className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                  <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      Total Challenges
                    </div>
                    <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                      {stats.total}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      In Progress
                    </div>
                    <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-amber-700 dark:text-amber-400">
                      {stats.inProgress}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                    <div className="text-xs text-slate-500 dark:text-slate-400">Solved</div>
                    <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
                      {stats.solved}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      Workspace Files
                    </div>
                    <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                      {stats.files}
                    </div>
                  </div>
                </section>

                {/* Filter Controls */}
                <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                  <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                    <div className="relative flex-1">
                      <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-slate-400" />
                      <input
                        type="search"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Search challenges by title, category, or description..."
                        className="w-full rounded-md border border-slate-300 bg-white py-2 pr-3 pl-9 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={categoryFilter}
                        onChange={(e) =>
                          setCategoryFilter(e.target.value as 'All' | ChallengeCategory)
                        }
                        aria-label="Filter by category"
                        className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
                      >
                        <option value="All">All Categories</option>
                        {CHALLENGE_CATEGORIES.map((cat) => (
                          <option key={cat} value={cat}>
                            {cat}
                          </option>
                        ))}
                      </select>

                      <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
                        {(['all', 'unsolved', 'in_progress', 'solved'] as const).map((st) => (
                          <button
                            key={st}
                            type="button"
                            onClick={() => setStatusFilter(st)}
                            className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                              statusFilter === st
                                ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-950 dark:text-slate-100'
                                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                            }`}
                          >
                            {st === 'all' ? 'All' : STATUS_LABEL[st]}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </section>

                {/* Challenge Table */}
                <section className="overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
                  {loadError ? (
                    <div className="p-6 text-sm text-red-700 dark:text-red-300">
                      <p>{loadError}</p>
                      <button
                        type="button"
                        onClick={() => void loadChallenges()}
                        className="mt-3 rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700"
                      >
                        Retry
                      </button>
                    </div>
                  ) : loadingChallenges ? (
                    <div className="divide-y divide-slate-200 dark:divide-slate-800">
                      {[0, 1, 2].map((row) => (
                        <div key={row} className="h-14 animate-pulse px-6 py-4" />
                      ))}
                    </div>
                  ) : filteredChallenges.length === 0 ? (
                    <div className="px-6 py-14 text-center">
                      <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                        {challenges.length === 0
                          ? 'No challenges created yet'
                          : 'No challenges match the active filters'}
                      </p>
                      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        {challenges.length === 0
                          ? 'Create an authorized educational CTF challenge to organize notes and workspace artifacts.'
                          : 'Adjust your search query, category, or status filter.'}
                      </p>
                      {challenges.length === 0 ? (
                        <button
                          type="button"
                          onClick={openCreateModal}
                          className="mt-4 inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
                        >
                          <Plus className="h-4 w-4" />
                          Create First Challenge
                        </button>
                      ) : null}
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full border-collapse text-left text-sm">
                        <thead>
                          <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
                            <th className="px-6 py-3">Challenge</th>
                            <th className="px-4 py-3">Category</th>
                            <th className="px-4 py-3">Difficulty</th>
                            <th className="px-4 py-3 text-right">Points</th>
                            <th className="px-4 py-3 text-right">Files</th>
                            <th className="px-6 py-3">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                          {filteredChallenges.map((challenge) => (
                            <tr
                              key={challenge.id}
                              onClick={() => setSelectedChallengeId(challenge.id)}
                              className="cursor-pointer transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/50"
                            >
                              <td className="px-6 py-3.5">
                                <div className="font-medium text-slate-900 dark:text-slate-100">
                                  {challenge.title}
                                </div>
                                <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                                  {challenge.source}
                                </div>
                              </td>
                              <td className="px-4 py-3.5 text-slate-700 whitespace-nowrap dark:text-slate-300">
                                {challenge.category}
                              </td>
                              <td className="px-4 py-3.5 capitalize text-slate-600 whitespace-nowrap dark:text-slate-400">
                                {challenge.difficulty}
                              </td>
                              <td className="px-4 py-3.5 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap dark:text-slate-300">
                                {challenge.points}
                              </td>
                              <td className="px-4 py-3.5 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap dark:text-slate-400">
                                <span className="inline-flex items-center gap-1">
                                  <FileText className="h-3.5 w-3.5 text-slate-400" />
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
              </div>
            )}
          </main>
        </div>
      </div>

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
