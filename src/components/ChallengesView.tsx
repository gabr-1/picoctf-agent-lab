import { useEffect, useState } from 'react';
import {
  ArrowRight,
  Clock,
  Loader2,
  Plus,
  Search,
  Shield,
  Trash2,
} from 'lucide-react';
import {
  CHALLENGE_CATEGORIES,
  type Challenge,
  type ChallengeCategory,
  type ChallengeStatus,
  type CtfAcquisitionSummary,
} from '@shared/types';
import { fetchCtfAcquisition } from '@/api/client';

export interface ChallengesViewProps {
  challenges: Challenge[];
  loading: boolean;
  error: string | null;
  lastOpenedChallengeId?: string | null;
  onRefresh: () => void;
  onOpenChallenge: (challengeId: string) => void;
  onNewChallenge: () => void;
  onDeleteChallenge: (challengeId: string) => void;
}

const STATUS_LABEL: Record<ChallengeStatus, string> = {
  unsolved: 'Unsolved',
  in_progress: 'In Progress',
  solved: 'Solved',
};

const STATUS_CLS: Record<ChallengeStatus, string> = {
  unsolved: 'text-slate-400',
  in_progress: 'text-amber-300',
  solved: 'text-emerald-400',
};

const ACQ_LABEL: Record<CtfAcquisitionSummary['status'], string> = {
  idle: 'Ready',
  acquiring: 'Acquiring',
  completed: 'Acquired',
  partial: 'Partial',
  failed: 'Failed',
  no_resources: 'Local only',
};

export function ChallengesView({
  challenges,
  loading,
  error,
  lastOpenedChallengeId = null,
  onRefresh,
  onOpenChallenge,
  onNewChallenge,
  onDeleteChallenge,
}: ChallengesViewProps) {
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'ALL' | ChallengeCategory>('ALL');
  const [statusFilter, setStatusFilter] = useState<'all' | ChallengeStatus>('all');
  const [acqMap, setAcqMap] = useState<Record<string, CtfAcquisitionSummary | null>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    if (challenges.length === 0) return;
    void Promise.all(
      challenges.slice(0, 30).map(async (c) => {
        try {
          const acq = await fetchCtfAcquisition(c.id);
          return [c.id, acq] as const;
        } catch {
          return [c.id, null] as const;
        }
      })
    ).then((pairs) => {
      if (!active) return;
      const next: Record<string, CtfAcquisitionSummary | null> = {};
      for (const [id, acq] of pairs) next[id] = acq;
      setAcqMap(next);
    });
    return () => {
      active = false;
    };
  }, [challenges]);

  const filtered = challenges.filter((c) => {
    if (categoryFilter !== 'ALL' && c.category !== categoryFilter) return false;
    if (statusFilter !== 'all' && c.status !== statusFilter) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      c.title.toLowerCase().includes(q) ||
      c.description.toLowerCase().includes(q) ||
      c.category.toLowerCase().includes(q) ||
      c.id.toLowerCase().includes(q)
    );
  });

  const lastChallenge = lastOpenedChallengeId
    ? challenges.find((c) => c.id === lastOpenedChallengeId) ?? null
    : null;

  return (
    <section className="mx-auto w-full max-w-6xl py-4">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-amber-500/20 pb-5">
        <div>
          <div className="font-mono text-[11px] font-semibold tracking-wider text-amber-400 uppercase">
            Platform B · CTF Challenge Lab
          </div>
          <h1 className="mt-1 font-display text-2xl font-semibold tracking-tight text-slate-50">
            Challenges
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Isolated educational cybersecurity workspaces stored separately under workspaces/challenges/.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {lastChallenge ? (
            <button
              type="button"
              onClick={() => onOpenChallenge(lastChallenge.id)}
              className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-500/20 whitespace-nowrap"
            >
              <Clock className="h-3.5 w-3.5" />
              <span>Reopen Last Lab</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={onNewChallenge}
            className="inline-flex h-10 items-center gap-2 rounded-lg bg-amber-400 px-4 text-sm font-semibold text-slate-950 transition-colors hover:bg-amber-300 whitespace-nowrap"
          >
            <Plus className="h-4 w-4" />
            <span>New Challenge</span>
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
        <div className="relative w-full max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search challenges..."
            aria-label="Search challenges"
            className="h-9 w-full rounded-lg border border-white/10 bg-[#080e1c] pl-9 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-400/50 focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as 'ALL' | ChallengeCategory)}
            aria-label="Filter by CTF category"
            className="h-9 rounded-lg border border-white/10 bg-[#080e1c] px-3 text-xs text-slate-200 focus:border-amber-400/50 focus:outline-none"
          >
            <option value="ALL" className="bg-slate-950">All Categories</option>
            {CHALLENGE_CATEGORIES.map((cat) => (
              <option key={cat} value={cat} className="bg-slate-950">
                {cat}
              </option>
            ))}
          </select>

          <div className="flex items-center gap-1 rounded-lg bg-white/[0.04] p-1">
            {(['all', 'unsolved', 'in_progress', 'solved'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                  statusFilter === st ? 'bg-amber-500/20 text-amber-200' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {st === 'all' ? 'All' : STATUS_LABEL[st]}
              </button>
            ))}
          </div>
        </div>
      </div>

      {error ? (
        <div className="mt-5 rounded-lg border border-red-500/30 bg-red-950/35 px-4 py-3 text-xs text-red-200">
          {error}{' '}
          <button type="button" onClick={onRefresh} className="ml-2 underline hover:text-white">
            Retry
          </button>
        </div>
      ) : null}

      {loading && challenges.length === 0 ? (
        <div className="mt-10 flex items-center justify-center gap-2 py-12 text-sm text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
          <span>Loading CTF challenge workspaces...</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="mt-8 rounded-xl border border-white/[0.08] bg-[#080e1c]/80 px-6 py-12 text-center">
          <Shield className="mx-auto h-7 w-7 text-amber-400/70" />
          <p className="mt-3 text-sm font-medium text-slate-200">
            {challenges.length === 0 ? 'No challenges yet' : 'No matching challenges'}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            {challenges.length === 0
              ? 'Submit a CTF challenge on Home or click New Challenge to spin up an isolated Lab workspace.'
              : 'Try clearing your search or changing filters.'}
          </p>
        </div>
      ) : (
        <div className="mt-5 overflow-x-auto rounded-xl border border-white/[0.08] bg-[#080e1c]/90">
          <table className="w-full min-w-[760px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.07] text-slate-400">
                <th className="px-4 py-3 font-medium">Challenge</th>
                <th className="px-4 py-3 font-medium">Category</th>
                <th className="px-4 py-3 font-medium">Resources</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium text-right">Files</th>
                <th className="px-4 py-3 font-medium">Updated</th>
                <th className="px-4 py-3 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {filtered.map((chal) => {
                const acq = acqMap[chal.id];
                return (
                  <tr key={chal.id} className="transition-colors hover:bg-white/[0.025]">
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        onClick={() => onOpenChallenge(chal.id)}
                        className="text-left font-medium text-slate-100 hover:text-amber-300"
                      >
                        {chal.title}
                      </button>
                      <p className="mt-0.5 font-mono text-[11px] text-slate-500">
                        challenges/{chal.id}/ · {chal.difficulty} · {chal.points} pts
                      </p>
                    </td>
                    <td className="px-4 py-3 text-slate-300 whitespace-nowrap">{chal.category}</td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <span
                        className={
                          acq?.status === 'completed'
                            ? 'text-emerald-400'
                            : acq?.status === 'failed'
                              ? 'text-red-300'
                              : acq?.status === 'partial'
                                ? 'text-amber-300'
                                : 'text-slate-500'
                        }
                      >
                        {acq ? ACQ_LABEL[acq.status] : 'Ready'}
                      </span>
                    </td>
                    <td className={`px-4 py-3 font-medium whitespace-nowrap ${STATUS_CLS[chal.status]}`}>
                      {STATUS_LABEL[chal.status]}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-300">
                      {chal.files.length}
                    </td>
                    <td className="px-4 py-3 font-mono tabular-nums text-slate-400 whitespace-nowrap">
                      {new Date(chal.updatedAt).toLocaleDateString()}
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-2">
                        {confirmDeleteId === chal.id ? (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmDeleteId(null);
                                onDeleteChallenge(chal.id);
                              }}
                              className="rounded-md bg-red-600/85 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-500"
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="rounded-md border border-white/15 px-2 py-1 text-xs text-slate-300 hover:bg-white/5"
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => onOpenChallenge(chal.id)}
                              className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-200 hover:bg-amber-500/20"
                            >
                              <span>Open in Lab</span>
                              <ArrowRight className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(chal.id)}
                              aria-label={`Delete ${chal.title}`}
                              className="rounded-md p-1.5 text-slate-500 transition-colors hover:bg-red-950/50 hover:text-red-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
