import { useState } from 'react';
import { KeyRound, RefreshCw, Search } from 'lucide-react';
import type { ArchitectureOverviewResponse, ModelsCatalogueResponse } from '@shared/types';
import { configureOpenRouterApiKey } from '@/api/client';

interface ArchitectureViewProps {
  overview: ArchitectureOverviewResponse | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  modelsCatalogue: ModelsCatalogueResponse | null;
  loadingModels: boolean;
  refreshingModels: boolean;
  modelsError: string | null;
  freeOnlyModels: boolean;
  modelSearch: string;
  onFreeOnlyChange: (value: boolean) => void;
  onModelSearchChange: (value: string) => void;
  onRefreshModels: () => void;
}

function formatContextLength(tokens?: number): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return 'Unknown ctx';
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M ctx`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K ctx`;
  }
  return `${tokens} ctx`;
}

function formatSyncTime(iso: string | null): string {
  if (!iso) return 'Not yet fetched';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function ArchitectureView({
  overview,
  loading,
  error,
  onRetry,
  modelsCatalogue,
  loadingModels,
  refreshingModels,
  modelsError,
  freeOnlyModels,
  modelSearch,
  onFreeOnlyChange,
  onModelSearchChange,
  onRefreshModels,
}: ArchitectureViewProps) {
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [configuringKey, setConfiguringKey] = useState(false);
  const [keyConfigSuccess, setKeyConfigSuccess] = useState<string | null>(null);
  const [keyConfigError, setKeyConfigError] = useState<string | null>(null);

  const handleSaveKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKeyInput.trim()) return;
    setConfiguringKey(true);
    setKeyConfigSuccess(null);
    setKeyConfigError(null);
    try {
      const res = await configureOpenRouterApiKey(apiKeyInput.trim());
      setKeyConfigSuccess(res.message || 'API key configured successfully.');
      setApiKeyInput('');
      onRefreshModels();
    } catch (err) {
      setKeyConfigError(err instanceof Error ? err.message : 'Failed to configure API key.');
    } finally {
      setConfiguringKey(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="h-24 animate-pulse rounded-xl border border-white/10 bg-[#0b1120]" />
        <div className="h-48 animate-pulse rounded-xl border border-white/10 bg-[#0b1120]" />
      </div>
    );
  }

  if (error || !overview) {
    return (
      <div className="rounded-xl border border-red-500/30 bg-red-950/40 p-6 text-sm text-red-200">
        <p>{error || 'Unable to load architecture configuration.'}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700"
        >
          Retry
        </button>
      </div>
    );
  }

  const providerRows = modelsCatalogue?.providers ?? [];
  const catalogueModels = modelsCatalogue?.models ?? overview.models;

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
        <h1 className="font-display text-xl font-semibold text-white">
          Platform Architecture & Provider Registry
        </h1>
        <p className="mt-1 text-sm text-slate-400">{overview.stage}</p>

        <div className="mt-5 grid grid-cols-1 gap-4 border-t border-white/10 pt-5 sm:grid-cols-4">
          <div>
            <div className="text-xs text-slate-400">Storage Driver</div>
            <div className="mt-1 font-mono text-sm font-medium text-slate-100">
              {overview.persistence.driver}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-400">Application Host Terminal</div>
            <div className="mt-1 text-sm font-medium text-slate-100">
              {overview.sandboxPolicy.manualTerminalEnabled
                ? `Manual Active (${overview.sandboxPolicy.activeDriver}) · AI Disabled`
                : 'Interface Ready'}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-400">Linux Execution Host</div>
            <div className="mt-1 font-mono text-sm font-medium text-cyan-300">
              {overview.executionHost
                ? `${overview.executionHost.state} (${overview.executionHost.driver})`
                : 'PREVIEW_FALLBACK (Unconfigured)'}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-400">AI Approval Policy</div>
            <div className="mt-1 text-sm font-medium text-slate-100">
              {overview.sandboxPolicy.requireUserApprovalForAI
                ? 'Explicit User Approval Required'
                : 'Unrestricted'}
            </div>
          </div>
        </div>
      </section>

      {/* API Key Configuration Menu */}
      <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
        <div className="flex items-center gap-2 border-b border-white/10 pb-4">
          <KeyRound className="h-4 w-4 text-cyan-300" />
          <h2 className="font-display text-base font-semibold text-white">
            API Key Configuration Menu
          </h2>
        </div>
        <p className="mt-2 text-xs text-slate-400">
          Configure or update your <span className="font-mono text-cyan-300">OPENROUTER_API_KEY</span> securely on the backend without exposing secrets to client bundles or localStorage.
        </p>

        <form onSubmit={handleSaveKey} className="mt-4 space-y-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-300">
              OpenRouter API Key
            </label>
            <input
              type="password"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder="sk-or-v1-..."
              maxLength={300}
              aria-label="OpenRouter API Key input"
              className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/60 focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <span className="text-[11px] text-slate-500">
              Keys are stored securely in backend server memory/env and never logged.
            </span>
            <button
              type="submit"
              disabled={configuringKey || !apiKeyInput.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-all hover:brightness-110 disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              {configuringKey ? 'Configuring...' : 'Save & Configure Key'}
            </button>
          </div>
        </form>

        {keyConfigSuccess ? (
          <div className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-950/35 px-3 py-2.5 text-xs text-emerald-200">
            {keyConfigSuccess}
          </div>
        ) : null}

        {keyConfigError ? (
          <div className="mt-3 rounded-lg border border-red-500/30 bg-red-950/35 px-3 py-2.5 text-xs text-red-200">
            {keyConfigError}
          </div>
        ) : null}
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Dynamic Model Provider Registry
              </h2>
              <p className="mt-1 text-xs text-slate-400">
                Free-first discovery catalogue. API keys remain exclusively on the backend.
              </p>
            </div>

            <button
              type="button"
              onClick={onRefreshModels}
              disabled={refreshingModels}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-cyan-400/40 hover:bg-white/10 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 text-cyan-300 ${refreshingModels ? 'animate-spin' : ''}`}
              />
              {refreshingModels ? 'Refreshing...' : 'Refresh Catalogue'}
            </button>
          </div>

          <div className="mt-4 divide-y divide-white/5">
            {providerRows.length > 0
              ? providerRows.map((provider) => (
                  <div key={provider.id} className="py-3">
                    <div className="flex items-center justify-between gap-4">
                      <div>
                        <p className="text-sm font-medium text-slate-100">{provider.name}</p>
                        <p className="font-mono text-xs tabular-nums text-slate-400">
                          {provider.id} · default {provider.tierDefault} · {provider.modelsCount}{' '}
                          models · synced {formatSyncTime(provider.lastUpdatedAt)}
                          {provider.stale ? ' (stale)' : ''}
                        </p>
                      </div>
                      <span
                        className={`text-xs font-medium whitespace-nowrap ${
                          provider.configured ? 'text-emerald-400' : 'text-amber-300'
                        }`}
                      >
                        {provider.configured ? 'Key Configured' : 'Key Not Set'}
                      </span>
                    </div>
                    {provider.lastError ? (
                      <p className="mt-1 text-xs text-amber-300">{provider.lastError}</p>
                    ) : null}
                  </div>
                ))
              : overview.providers.map((provider) => (
                  <div key={provider.id} className="flex items-center justify-between gap-4 py-3">
                    <div>
                      <p className="text-sm font-medium text-slate-100">{provider.name}</p>
                      <p className="font-mono text-xs text-slate-400">
                        {provider.id} · default {provider.tierDefault} · {provider.modelsCount}{' '}
                        models
                      </p>
                    </div>
                    <span
                      className={`text-xs font-medium ${
                        provider.configured ? 'text-emerald-400' : 'text-slate-400'
                      }`}
                    >
                      {provider.configured ? 'Key Configured' : 'Key Not Set'}
                    </span>
                  </div>
                ))}
          </div>

          <div className="mt-4 flex flex-col gap-2 border-t border-white/10 pt-4 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-slate-500" />
              <input
                type="search"
                value={modelSearch}
                onChange={(e) => onModelSearchChange(e.target.value)}
                placeholder="Search discovered models..."
                aria-label="Search discovered models"
                className="h-8 w-full rounded-lg border border-white/10 bg-slate-950/70 py-1 pr-3 pl-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
              />
            </div>

            <button
              type="button"
              aria-pressed={freeOnlyModels}
              onClick={() => onFreeOnlyChange(!freeOnlyModels)}
              className={`h-8 rounded-lg border px-3 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                freeOnlyModels
                  ? 'border-cyan-400/45 bg-cyan-500/15 text-cyan-200'
                  : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
              }`}
            >
              Free only
            </button>
          </div>

          {modelsError ? (
            <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-950/35 px-3 py-2 text-xs text-amber-200">
              {modelsError}
            </div>
          ) : null}

          {loadingModels && catalogueModels.length === 0 ? (
            <div className="mt-4 space-y-2">
              <div className="h-12 animate-pulse rounded-lg bg-slate-900/70" />
              <div className="h-12 animate-pulse rounded-lg bg-slate-900/70" />
            </div>
          ) : catalogueModels.length === 0 ? (
            <div className="mt-4 rounded-lg border border-white/10 bg-slate-950/70 p-3 text-xs text-slate-400">
              No matching models loaded. Set <code className="text-cyan-300">OPENROUTER_API_KEY</code>{' '}
              or use the API key configuration menu above to configure your key.
            </div>
          ) : (
            <div className="mt-4 max-h-80 divide-y divide-white/5 overflow-y-auto border-t border-white/10">
              {catalogueModels.map((model) => (
                <div key={`${model.providerId}::${model.id}`} className="py-2.5 pr-1">
                  <div className="flex items-center justify-between gap-2 text-sm">
                    <span className="truncate font-medium text-slate-100">
                      {model.displayName}
                    </span>
                    <span
                      className={`text-xs font-medium whitespace-nowrap ${
                        model.isFree || model.tier === 'free'
                          ? 'text-emerald-400'
                          : 'text-amber-300'
                      }`}
                    >
                      {model.isFree || model.tier === 'free' ? 'Free' : 'Paid'}
                    </span>
                  </div>
                  <p className="mt-0.5 truncate font-mono text-[11px] tabular-nums text-slate-400">
                    {model.id} · {model.providerId} · {formatContextLength(model.contextLength)} ·{' '}
                    {model.capabilities.length > 0
                      ? model.capabilities.join(', ')
                      : 'metadata-only'}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
          <h2 className="font-display text-base font-semibold text-white">
            Multi-Agent Roles, Sandbox Policy &amp; OpenCode Integration
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Interfaces defined for authorized CTF workflows across Stages 2–6.
          </p>

          {overview.openCode ? (
            <div className="mt-4 rounded-lg border border-white/10 bg-slate-950/70 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-white">Stage 6 · OpenCode Local Assistant</span>
                <span
                  className={`font-mono font-medium ${
                    overview.openCode.available ? 'text-emerald-400' : 'text-amber-300'
                  }`}
                >
                  {overview.openCode.available
                    ? `Active (${overview.openCode.mode})`
                    : overview.openCode.mode}
                </span>
              </div>
              <p className="mt-1 text-slate-400">{overview.openCode.reason}</p>
            </div>
          ) : null}

          <div className="mt-4 divide-y divide-white/5">
            {overview.agentRoles.map((agent) => (
              <div key={agent.role} className="py-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-slate-100">{agent.role}</span>
                  <span className="text-xs capitalize text-cyan-300/80">{agent.status}</span>
                </div>
                <p className="mt-1 text-xs text-slate-400">{agent.purpose}</p>
              </div>
            ))}
          </div>

          <div className="mt-4 border-t border-white/10 pt-4 text-xs text-slate-400">
            <span className="font-mono tabular-nums">
              Timeout cap: {overview.sandboxPolicy.maxCommandTimeoutMs} ms · Output cap:{' '}
              {Math.round(overview.sandboxPolicy.maxOutputBytes / 1024)} KB · Network restricted:{' '}
              {overview.sandboxPolicy.networkRestricted ? 'Yes' : 'No'}
            </span>
          </div>
        </section>
      </div>
    </div>
  );
}
