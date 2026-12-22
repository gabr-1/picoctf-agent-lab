import { useEffect, useState } from 'react';
import { Loader2, RefreshCw, Save } from 'lucide-react';
import type { AssistantModelCandidate, AssistantStatusSummary } from '@shared/types';
import {
  fetchAssistantModels,
  fetchAssistantStatus,
  saveAssistantConfig,
} from '@/api/client';

export function AssistantSettingsCard() {
  const [status, setStatus] = useState<AssistantStatusSummary | null>(null);
  const [models, setModels] = useState<AssistantModelCandidate[]>([]);
  const [selectedId, setSelectedId] = useState<string>('auto');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([fetchAssistantStatus(false), fetchAssistantModels(false)])
      .then(([st, list]) => {
        if (cancelled) return;
        setStatus(st);
        setModels(list.models);
        setSelectedId(st.config.mode === 'manual' ? st.config.selectedModelId : 'auto');
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleRefresh = async () => {
    setRefreshing(true);
    setFeedback(null);
    try {
      const [st, list] = await Promise.all([fetchAssistantStatus(true), fetchAssistantModels(true)]);
      setStatus(st);
      setModels(list.models);
      setFeedback({ kind: 'ok', text: `Loaded ${list.models.length} eligible conversational models from OpenRouter.` });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Unable to refresh conversational models.',
      });
    } finally {
      setRefreshing(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      const res = await saveAssistantConfig(selectedId);
      setStatus(res.status);
      setFeedback({
        kind: 'ok',
        text:
          selectedId === 'auto'
            ? 'Assistant set to automatic verified-free conversational routing.'
            : `Assistant model preference saved (${res.status.activeModel?.friendlyLabel ?? selectedId}).`,
      });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Unable to save assistant configuration.',
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      id="settings-assistant"
      className="rounded-2xl border border-white/10 bg-[#0b1120]/85 p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/[0.08] pb-4">
        <div>
          <h2 className="font-display text-base font-semibold text-white">
            B345T 44 Assistant
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-slate-400">
            Separate conversational model selection for the built-in chatbot. Pulls live metadata
            from OpenRouter and prioritizes verified free ($0.00) conversational models.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleRefresh()}
          disabled={refreshing}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-3 text-xs font-medium text-slate-200 hover:bg-white/[0.08] disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>Refresh Models</span>
        </button>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-6 text-xs text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin text-cyan-300" />
          <span>Loading conversational model policy...</span>
        </div>
      ) : (
        <form onSubmit={(e) => void handleSave(e)} className="mt-4 space-y-4">
          <div className="grid grid-cols-1 gap-4 text-xs sm:grid-cols-3">
            <div>
              <span className="text-slate-400">Status</span>
              <p className={`mt-1 font-medium ${status?.available ? 'text-emerald-300' : 'text-amber-300'}`}>
                {status?.available ? 'Ready' : status?.openRouterConfigured ? 'No eligible model' : 'Needs OpenRouter key'}
              </p>
            </div>
            <div>
              <span className="text-slate-400">Active Model</span>
              <p className="mt-1 font-medium text-slate-100">
                {status?.activeModel?.friendlyLabel ?? 'None selected'}
              </p>
            </div>
            <div>
              <span className="text-slate-400">Policy</span>
              <p className="mt-1 text-slate-200">
                {status?.pricingPolicyLabel ?? 'Free-Only ($0.00 spend limit)'}
              </p>
            </div>
          </div>

          <div className="border-t border-white/[0.06] pt-4">
            <label htmlFor="assistant-model-select" className="block text-xs font-medium text-slate-200">
              Conversational Model Preference
            </label>
            <div className="mt-1.5 flex flex-wrap gap-2">
              <select
                id="assistant-model-select"
                value={selectedId}
                onChange={(e) => setSelectedId(e.target.value)}
                className="min-w-[240px] flex-1 rounded-lg border border-white/12 bg-slate-950/90 px-3 py-2 text-xs text-slate-100 focus:border-cyan-400/50 focus:outline-none"
              >
                <option value="auto" className="bg-slate-900">
                  Automatic (Best verified free conversational model)
                </option>
                {models.map((m) => (
                  <option key={m.id} value={m.id} className="bg-slate-900">
                    {m.friendlyLabel} — {m.pricingLabel}
                  </option>
                ))}
              </select>

              <button
                type="submit"
                disabled={saving}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-cyan-400 px-4 text-xs font-semibold text-slate-950 hover:bg-cyan-300 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{saving ? 'Saving...' : 'Save'}</span>
              </button>
            </div>
            <p className="mt-1.5 text-[11px] text-slate-500">
              {status?.reason ?? 'Models are discovered live from OpenRouter and never silently incur charges.'}
            </p>
          </div>

          {feedback ? (
            <p className={`text-xs ${feedback.kind === 'ok' ? 'text-emerald-300' : 'text-red-300'}`}>
              {feedback.text}
            </p>
          ) : null}
        </form>
      )}
    </section>
  );
}
