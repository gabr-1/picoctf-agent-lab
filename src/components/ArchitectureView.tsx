import type { ArchitectureOverviewResponse } from '@shared/types';

interface ArchitectureViewProps {
  overview: ArchitectureOverviewResponse | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}

export function ArchitectureView({
  overview,
  loading,
  error,
  onRetry,
}: ArchitectureViewProps) {
  if (loading) {
    return (
      <div className="space-y-4">
        <div className="h-24 animate-pulse rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900" />
        <div className="h-48 animate-pulse rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900" />
      </div>
    );
  }

  if (error || !overview) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-6 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
        <p>{error || 'Unable to load architecture configuration.'}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <section className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
          Platform Architecture & Provider Registry
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          {overview.stage}
        </p>

        <div className="mt-5 grid grid-cols-1 gap-4 border-t border-slate-200 pt-5 sm:grid-cols-3 dark:border-slate-800">
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">Storage Driver</div>
            <div className="mt-1 font-mono text-sm font-medium text-slate-900 dark:text-slate-100">
              {overview.persistence.driver}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">Terminal Sandbox</div>
            <div className="mt-1 text-sm font-medium text-slate-900 dark:text-slate-100">
              {overview.sandboxPolicy.manualTerminalEnabled
                ? `Manual Active (${overview.sandboxPolicy.activeDriver}) · AI Disabled`
                : 'Interface Ready'}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">AI Approval Policy</div>
            <div className="mt-1 text-sm font-medium text-slate-900 dark:text-slate-100">
              {overview.sandboxPolicy.requireUserApprovalForAI
                ? 'Explicit User Approval Required'
                : 'Unrestricted'}
            </div>
          </div>
        </div>
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Dynamic Model Provider Registry
          </h2>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Free-first routing interface. API keys remain exclusively on the backend.
          </p>

          <div className="mt-4 divide-y divide-slate-200 dark:divide-slate-800">
            {overview.providers.map((provider) => (
              <div key={provider.id} className="flex items-center justify-between gap-4 py-3">
                <div>
                  <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                    {provider.name}
                  </p>
                  <p className="font-mono text-xs text-slate-500 dark:text-slate-400">
                    {provider.id} · default {provider.tierDefault} · {provider.modelsCount} models
                  </p>
                </div>
                <span
                  className={`text-xs font-medium ${
                    provider.configured
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {provider.configured ? 'Key Configured' : 'Key Not Set'}
                </span>
              </div>
            ))}
          </div>

          {overview.models.length === 0 ? (
            <div className="mt-4 rounded-md border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
              No models are statically hardcoded. Configure verified models dynamically via{' '}
              <code>MODEL_PROVIDER_CONFIG</code> when enabling Stage 3 execution.
            </div>
          ) : (
            <div className="mt-4 divide-y divide-slate-200 border-t border-slate-200 dark:divide-slate-800 dark:border-slate-800">
              {overview.models.map((model) => (
                <div key={model.id} className="py-2.5">
                  <div className="flex items-center justify-between text-sm">
                    <span className="font-mono font-medium text-slate-900 dark:text-slate-100">
                      {model.displayName}
                    </span>
                    <span className="text-xs capitalize text-slate-500 dark:text-slate-400">
                      {model.tier}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    {model.capabilities.join(' · ')}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Planned Multi-Agent Roles & Sandbox Policy
          </h2>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Interfaces defined in Stage 1 for authorized CTF workflows in Stages 2–5.
          </p>

          <div className="mt-4 divide-y divide-slate-200 dark:divide-slate-800">
            {overview.agentRoles.map((agent) => (
              <div key={agent.role} className="py-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-slate-900 dark:text-slate-100">
                    {agent.role}
                  </span>
                  <span className="text-xs capitalize text-slate-500 dark:text-slate-400">
                    {agent.status}
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                  {agent.purpose}
                </p>
              </div>
            ))}
          </div>

          <div className="mt-4 border-t border-slate-200 pt-4 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-400">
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
