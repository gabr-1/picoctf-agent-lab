import React, { useCallback, useEffect, useState } from 'react';
import {
  Clock,
  FileSearch,
  GitCompare,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
} from 'lucide-react';
import {
  EVIDENCE_RELATIONSHIP_TYPES,
  HYPOTHESIS_STATUSES,
  NOTEBOOK_EVIDENCE_CLASSIFICATIONS,
  type Challenge,
  type EvidenceConfidenceLevel,
  type EvidenceRelationshipType,
  type EvidenceSourceType,
  type EvidenceWorkspaceResponse,
  type HypothesisStatus,
  type NotebookEvidenceClassification,
} from '@shared/types';
import {
  addEvidenceNote,
  createEvidenceRelationship,
  createHypothesis,
  fetchEvidenceWorkspace,
  syncEvidenceFromRuns,
  updateHypothesis,
} from '@/api/client';

interface EvidenceWorkspacePanelProps {
  challenge: Challenge;
  initialWorkspace?: EvidenceWorkspaceResponse | null;
  initialLoading?: boolean;
  initialError?: string | null;
}

const CLASSIFICATION_LABELS: Record<NotebookEvidenceClassification, string> = {
  verified_finding: 'Verified Finding',
  supported_hypothesis: 'Supported Hypothesis',
  unverified_hypothesis: 'Unverified Hypothesis',
  contradictory_evidence: 'Contradictory Evidence',
  personal_observation: 'Personal Observation',
  unresolved_question: 'Unresolved Question',
};

const CLASSIFICATION_COLOR: Record<NotebookEvidenceClassification, string> = {
  verified_finding: 'text-emerald-400',
  supported_hypothesis: 'text-cyan-300',
  unverified_hypothesis: 'text-amber-300',
  contradictory_evidence: 'text-red-400',
  personal_observation: 'text-slate-300',
  unresolved_question: 'text-blue-300',
};

export function EvidenceWorkspacePanel({
  challenge,
  initialWorkspace = null,
  initialLoading,
  initialError = null,
}: EvidenceWorkspacePanelProps) {
  const [workspace, setWorkspace] = useState<EvidenceWorkspaceResponse | null>(initialWorkspace);
  const [loading, setLoading] = useState<boolean>(
    initialLoading !== undefined ? initialLoading : initialWorkspace === null
  );
  const [error, setError] = useState<string | null>(initialError);
  const [syncing, setSyncing] = useState<boolean>(false);

  // Persisted backend filters
  const [searchText, setSearchText] = useState<string>('');
  const [classFilter, setClassFilter] = useState<NotebookEvidenceClassification | ''>('');
  const [sourceFilter, setSourceFilter] = useState<EvidenceSourceType | ''>('');
  const [confidenceFilter, setConfidenceFilter] = useState<EvidenceConfidenceLevel | ''>('');

  // Personal observation form
  const [newClaim, setNewClaim] = useState<string>('');
  const [newNoteDetails, setNewNoteDetails] = useState<string>('');
  const [newClassification, setNewClassification] =
    useState<NotebookEvidenceClassification>('personal_observation');
  const [savingNote, setSavingNote] = useState<boolean>(false);

  // Relationship form
  const [relFromId, setRelFromId] = useState<string>('');
  const [relToId, setRelToId] = useState<string>('');
  const [relType, setRelType] = useState<EvidenceRelationshipType>('supports');
  const [relRationale, setRelRationale] = useState<string>('');
  const [savingRel, setSavingRel] = useState<boolean>(false);

  // Hypothesis form
  const [newHypothesisDesc, setNewHypothesisDesc] = useState<string>('');
  const [savingHypothesis, setSavingHypothesis] = useState<boolean>(false);

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchEvidenceWorkspace(challenge.id, {
        q: searchText,
        classification: classFilter,
        sourceType: sourceFilter,
        confidence: confidenceFilter,
      });
      setWorkspace(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load evidence workspace.');
    } finally {
      setLoading(false);
    }
  }, [challenge.id, searchText, classFilter, sourceFilter, confidenceFilter]);

  useEffect(() => {
    if (initialWorkspace !== null || initialLoading !== undefined) {
      return;
    }
    const timer = setTimeout(() => {
      void loadWorkspace();
    }, 120);
    return () => clearTimeout(timer);
  }, [loadWorkspace, initialWorkspace, initialLoading]);

  const handleSyncRuns = async () => {
    setSyncing(true);
    setError(null);
    try {
      await syncEvidenceFromRuns(challenge.id);
      await loadWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to sync specialist evidence.');
    } finally {
      setSyncing(false);
    }
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newClaim.trim()) return;
    setSavingNote(true);
    setError(null);
    try {
      await addEvidenceNote(challenge.id, {
        claim: newClaim,
        notes: newNoteDetails || undefined,
        classification: newClassification,
      });
      setNewClaim('');
      setNewNoteDetails('');
      await loadWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add observation.');
    } finally {
      setSavingNote(false);
    }
  };

  const handleCreateRelationship = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!relFromId || !relToId || relFromId === relToId) return;
    setSavingRel(true);
    setError(null);
    try {
      await createEvidenceRelationship(challenge.id, {
        fromItemId: relFromId,
        toItemId: relToId,
        relationshipType: relType,
        rationale: relRationale || undefined,
      });
      setRelRationale('');
      await loadWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to link evidence items.');
    } finally {
      setSavingRel(false);
    }
  };

  const handleAddHypothesis = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newHypothesisDesc.trim()) return;
    setSavingHypothesis(true);
    setError(null);
    try {
      await createHypothesis(challenge.id, {
        description: newHypothesisDesc,
        confidence: 'low',
        status: 'proposed',
      });
      setNewHypothesisDesc('');
      await loadWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create hypothesis.');
    } finally {
      setSavingHypothesis(false);
    }
  };

  const handleHypothesisStatusChange = async (hypothesisId: string, status: HypothesisStatus) => {
    setError(null);
    try {
      await updateHypothesis(challenge.id, hypothesisId, { status });
      await loadWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update hypothesis status.');
    }
  };

  const items = workspace?.items ?? [];
  const hypotheses = workspace?.hypotheses ?? [];
  const relationships = workspace?.relationships ?? [];
  const timeline = workspace?.timeline ?? [];

  return (
    <section className="space-y-6 rounded-2xl border border-white/10 bg-[#0b1120]/85 p-5 backdrop-blur-md sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-white/10 pb-4">
        <div>
          <div className="flex items-center gap-2">
            <FileSearch className="h-4 w-4 text-cyan-300" />
            <h2 className="font-display text-base font-semibold text-white">
              Interactive Evidence Notebook, Hypotheses & Timeline
            </h2>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span className="font-mono tabular-nums">
              {workspace ? `${workspace.filteredCount} / ${workspace.totalCount} items` : '0 items'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">{hypotheses.length} hypotheses</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">{relationships.length} links</span>
            <span aria-hidden="true">·</span>
            <span>Agent findings remain unverified until checked</span>
          </div>
        </div>

        <button
          type="button"
          disabled={syncing || loading}
          onClick={() => void handleSyncRuns()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-white/10 disabled:opacity-60 whitespace-nowrap shrink-0"
        >
          {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 text-cyan-300" />}
          Sync Runs &amp; OpenCode Sessions
        </button>
      </div>

      {error ? (
        <div className="flex items-start justify-between gap-3 rounded-xl border border-red-500/30 bg-red-950/35 px-4 py-3 text-xs text-red-200">
          <div className="flex items-start gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 text-red-300 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadWorkspace()}
            className="rounded-md border border-red-400/30 px-2.5 py-1 text-xs font-medium text-red-100 hover:bg-red-500/20 whitespace-nowrap shrink-0"
          >
            Retry
          </button>
        </div>
      ) : null}

      {/* Persisted Backend Search & Filters */}
      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-4">
        <div className="relative md:col-span-2">
          <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-slate-500" />
          <input
            type="search"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Search persisted evidence claims, notes, sources..."
            aria-label="Search evidence notebook"
            className="w-full rounded-lg border border-white/10 bg-slate-950/70 py-2 pr-3 pl-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
          />
        </div>

        <select
          aria-label="Filter by evidence classification"
          value={classFilter}
          onChange={(e) =>
            setClassFilter(e.target.value as NotebookEvidenceClassification | '')
          }
          className="rounded-lg border border-white/10 bg-slate-950/70 px-3 py-2 text-xs text-slate-200 focus:border-cyan-400/50 focus:outline-none"
        >
          <option value="" className="bg-slate-900">
            All Classifications
          </option>
          {NOTEBOOK_EVIDENCE_CLASSIFICATIONS.map((c) => (
            <option key={c} value={c} className="bg-slate-900">
              {CLASSIFICATION_LABELS[c]}
            </option>
          ))}
        </select>

        <div className="flex gap-2">
          <select
            aria-label="Filter by source provenance"
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value as EvidenceSourceType | '')}
            className="w-1/2 rounded-lg border border-white/10 bg-slate-950/70 px-2.5 py-2 text-xs text-slate-200 focus:border-cyan-400/50 focus:outline-none"
          >
            <option value="" className="bg-slate-900">
              All Sources
            </option>
            <option value="workspace_file" className="bg-slate-900">
              Workspace Files
            </option>
            <option value="terminal_history" className="bg-slate-900">
              Terminal History
            </option>
            <option value="challenge_field" className="bg-slate-900">
              Challenge Fields
            </option>
            <option value="specialist_finding" className="bg-slate-900">
              Specialist Refs
            </option>
          </select>

          <select
            aria-label="Filter by confidence"
            value={confidenceFilter}
            onChange={(e) => setConfidenceFilter(e.target.value as EvidenceConfidenceLevel | '')}
            className="w-1/2 rounded-lg border border-white/10 bg-slate-950/70 px-2.5 py-2 text-xs text-slate-200 focus:border-cyan-400/50 focus:outline-none"
          >
            <option value="" className="bg-slate-900">
              All Confidence
            </option>
            <option value="high" className="bg-slate-900">
              High
            </option>
            <option value="medium" className="bg-slate-900">
              Medium
            </option>
            <option value="low" className="bg-slate-900">
              Low
            </option>
          </select>
        </div>
      </div>

      {/* Add Personal Observation Form */}
      <form
        onSubmit={(e) => void handleAddNote(e)}
        className="space-y-3 rounded-xl border border-white/10 bg-slate-950/60 p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-slate-200">
            Add Personal Observation or Open Question
          </h3>
          <span className="text-[11px] text-slate-400">
            Personal notes remain unverified until corroborated by independent verification.
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
          <input
            type="text"
            value={newClaim}
            onChange={(e) => setNewClaim(e.target.value)}
            placeholder="Describe observed byte sequence, header, or open question..."
            aria-label="Observation claim"
            className="rounded-lg border border-white/10 bg-slate-900/80 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none md:col-span-2"
          />

          <select
            aria-label="Note classification"
            value={newClassification}
            onChange={(e) =>
              setNewClassification(e.target.value as NotebookEvidenceClassification)
            }
            className="rounded-lg border border-white/10 bg-slate-900/80 px-3 py-2 text-xs text-slate-200 focus:border-cyan-400/50 focus:outline-none"
          >
            <option value="personal_observation" className="bg-slate-900">
              Personal Observation
            </option>
            <option value="unverified_hypothesis" className="bg-slate-900">
              Unverified Hypothesis
            </option>
            <option value="unresolved_question" className="bg-slate-900">
              Unresolved Question
            </option>
          </select>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            type="text"
            value={newNoteDetails}
            onChange={(e) => setNewNoteDetails(e.target.value)}
            placeholder="Optional context or provenance notes..."
            aria-label="Optional observation notes"
            className="flex-1 rounded-lg border border-white/10 bg-slate-900/80 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
          />
          <button
            type="submit"
            disabled={savingNote || !newClaim.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-3.5 py-2 text-xs font-semibold text-slate-950 transition-all hover:brightness-110 disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            <Plus className="h-3.5 w-3.5" />
            {savingNote ? 'Saving...' : 'Add Entry'}
          </button>
        </div>
      </form>

      {/* Evidence List */}
      {loading ? (
        <div className="space-y-2.5">
          <div className="h-16 animate-pulse rounded-xl bg-white/[0.04]" />
          <div className="h-16 animate-pulse rounded-xl bg-white/[0.04]" />
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-white/10 bg-slate-950/40 px-5 py-8 text-center">
          <p className="text-sm font-medium text-slate-200">
            No matching evidence entries yet
          </p>
          <p className="mt-1 text-xs text-slate-400">
            Add a personal observation above or sync findings from specialist orchestration runs.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-white/10 rounded-xl border border-white/10 bg-slate-950/60">
          {items.map((item) => (
            <div key={item.id} className="space-y-1.5 p-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-slate-400">
                  <span className={`font-semibold ${CLASSIFICATION_COLOR[item.classification]}`}>
                    {CLASSIFICATION_LABELS[item.classification]}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="capitalize">{item.confidence} confidence</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {item.specialistRole
                      ? item.specialistRole.replace(/_/g, ' ')
                      : item.origin.replace(/_/g, ' ')}
                  </span>
                  {item.duplicateOfId ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-slate-500">Duplicate of {item.duplicateOfId}</span>
                    </>
                  ) : null}
                  {item.contradictsIds.length > 0 ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-red-300">
                        Contradicts {item.contradictsIds.length} entry(s)
                      </span>
                    </>
                  ) : null}
                </div>
                <span className="font-mono tabular-nums text-slate-500">{item.id}</span>
              </div>

              <p className="text-sm text-slate-100">{item.claim}</p>
              {item.notes ? <p className="text-slate-400">{item.notes}</p> : null}
              <p className="text-[11px] text-slate-500">
                Basis: {item.confidenceBasis}
                {item.sources.length > 0
                  ? ` · Sources: ${item.sources.map((s) => `${s.sourceType}:${s.refId}`).join(', ')}`
                  : ' · No external sources linked'}
              </p>
            </div>
          ))}
        </div>
      )}

      {/* Hypotheses Tracker & Evidence Relationships */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-3 rounded-xl border border-white/10 bg-slate-950/60 p-4">
          <div className="flex items-center gap-2">
            <GitCompare className="h-4 w-4 text-teal-300" />
            <h3 className="text-xs font-semibold text-white">Hypothesis Tracker</h3>
          </div>

          <form onSubmit={(e) => void handleAddHypothesis(e)} className="flex gap-2">
            <input
              type="text"
              value={newHypothesisDesc}
              onChange={(e) => setNewHypothesisDesc(e.target.value)}
              placeholder="Propose a falsifiable hypothesis..."
              aria-label="New hypothesis description"
              className="flex-1 rounded-lg border border-white/10 bg-slate-900/80 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
            />
            <button
              type="submit"
              disabled={savingHypothesis || !newHypothesisDesc.trim()}
              className="rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/10 disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              Propose
            </button>
          </form>

          {hypotheses.length === 0 ? (
            <p className="text-xs text-slate-500">No hypotheses tracked for this challenge yet.</p>
          ) : (
            <ul className="divide-y divide-white/5">
              {hypotheses.map((hyp) => (
                <li key={hyp.hypothesisId} className="space-y-1.5 py-2.5 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-slate-200">{hyp.description}</p>
                    <select
                      aria-label={`Status for hypothesis ${hyp.hypothesisId}`}
                      value={hyp.status}
                      onChange={(e) =>
                        void handleHypothesisStatusChange(
                          hyp.hypothesisId,
                          e.target.value as HypothesisStatus
                        )
                      }
                      className="rounded border border-white/10 bg-slate-900 px-2 py-1 text-[11px] text-slate-200"
                    >
                      {HYPOTHESIS_STATUSES.map((st) => (
                        <option key={st} value={st} className="bg-slate-900">
                          {st.replace(/_/g, ' ')}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Supporting: {hyp.supportingEvidenceIds.length} · Contradicting:{' '}
                    {hyp.contradictingEvidenceIds.length} · Confidence: {hyp.confidence}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-3 rounded-xl border border-white/10 bg-slate-950/60 p-4">
          <div className="flex items-center gap-2">
            <Link2 className="h-4 w-4 text-cyan-300" />
            <h3 className="text-xs font-semibold text-white">Evidence Relationships</h3>
          </div>

          {items.length >= 2 ? (
            <form onSubmit={(e) => void handleCreateRelationship(e)} className="space-y-2 text-xs">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <select
                  aria-label="Source evidence item"
                  value={relFromId}
                  onChange={(e) => setRelFromId(e.target.value)}
                  className="rounded-lg border border-white/10 bg-slate-900 px-2.5 py-1.5 text-slate-200"
                >
                  <option value="">From item...</option>
                  {items.map((it) => (
                    <option key={it.id} value={it.id}>
                      {it.claim.slice(0, 38)}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Relationship type"
                  value={relType}
                  onChange={(e) => setRelType(e.target.value as EvidenceRelationshipType)}
                  className="rounded-lg border border-white/10 bg-slate-900 px-2.5 py-1.5 text-slate-200"
                >
                  {EVIDENCE_RELATIONSHIP_TYPES.map((rt) => (
                    <option key={rt} value={rt}>
                      {rt.replace(/_/g, ' ')}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Target evidence item"
                  value={relToId}
                  onChange={(e) => setRelToId(e.target.value)}
                  className="rounded-lg border border-white/10 bg-slate-900 px-2.5 py-1.5 text-slate-200"
                >
                  <option value="">To item...</option>
                  {items.map((it) => (
                    <option key={it.id} value={it.id}>
                      {it.claim.slice(0, 38)}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex gap-2">
                <input
                  type="text"
                  value={relRationale}
                  onChange={(e) => setRelRationale(e.target.value)}
                  placeholder="Rationale for relationship..."
                  className="flex-1 rounded-lg border border-white/10 bg-slate-900 px-2.5 py-1.5 text-slate-100 placeholder:text-slate-500"
                />
                <button
                  type="submit"
                  disabled={savingRel || !relFromId || !relToId || relFromId === relToId}
                  className="rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 font-medium text-slate-200 hover:bg-white/10 disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  Link
                </button>
              </div>
            </form>
          ) : (
            <p className="text-xs text-slate-500">
              Add at least two evidence items to create structured relationships.
            </p>
          )}

          {relationships.length > 0 ? (
            <ul className="divide-y divide-white/5 text-xs">
              {relationships.slice(0, 8).map((rel) => (
                <li key={rel.id} className="py-2 text-slate-300">
                  <span className="font-mono text-cyan-300">{rel.relationshipType}</span> ·{' '}
                  {rel.rationale}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>

      {/* Chronological Investigation Timeline */}
      <div className="space-y-3 rounded-xl border border-white/10 bg-slate-950/60 p-4">
        <div className="flex items-center gap-2">
          <Clock className="h-4 w-4 text-slate-400" />
          <h3 className="text-xs font-semibold text-white">
            Chronological Investigation Timeline (Verified Backend Events)
          </h3>
        </div>

        {timeline.length === 0 ? (
          <p className="text-xs text-slate-500">No historical events recorded yet.</p>
        ) : (
          <ul className="divide-y divide-white/5 text-xs">
            {timeline.map((ev) => (
              <li key={ev.id} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                <div>
                  <span className="font-medium text-slate-200">{ev.title}</span>
                  <span className="text-slate-400"> — {ev.detail}</span>
                </div>
                <span className="font-mono tabular-nums text-[11px] text-slate-500">
                  {new Date(ev.timestamp).toLocaleString()} · {ev.actor}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
