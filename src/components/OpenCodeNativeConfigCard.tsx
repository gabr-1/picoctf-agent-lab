import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ClipboardCopy,
  KeyRound,
  RefreshCw,
  Save,
  ShieldCheck,
  TerminalSquare,
  Trash2,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  OpenCodeModelStatus,
  OpenCodeNativeConfigDiagnostics,
  OpenCodeNativeModelOption,
  OpenCodeNativeProviderOption,
} from '@shared/types';
import {
  applyOpenCodeNativeConfig,
  backupOpenCodeNativeConfig,
  fetchOpenCodeNativeConfig,
  removeOpenCodeProviderAuth,
  setOpenCodeProviderAuth,
  verifyOpenCodeNativeModel,
} from '@/api/client';

interface OpenCodeNativeConfigCardProps {
  initialDiagnostics?: OpenCodeNativeConfigDiagnostics | null;
}

function pickInitialSelection(diag: OpenCodeNativeConfigDiagnostics): {
  providerID: string;
  modelID: string;
} {
  // Prefer a connected provider with free models (especially native 'opencode').
  // Never auto-select paid models.
  const preferredProvider =
    diag.providers.find((p) => p.connected && p.id === 'opencode' && p.freeModelsCount > 0) ??
    diag.providers.find((p) => p.connected && p.freeModelsCount > 0) ??
    diag.providers.find((p) => p.connected) ??
    diag.providers[0];

  if (!preferredProvider) {
    return { providerID: '', modelID: '' };
  }
  const freeModel = preferredProvider.models.find(
    (m) => m.isFree && m.status !== 'deprecated'
  );
  return {
    providerID: preferredProvider.id,
    modelID: freeModel?.modelID ?? '',
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatCostLabel(model: OpenCodeNativeModelOption): string {
  if (model.isFree) return 'Free ($0.00)';
  if (typeof model.costInput === 'number' && typeof model.costOutput === 'number') {
    return `Paid ($${model.costInput}/$${model.costOutput})`;
  }
  return 'Unpriced / Unknown';
}

const COMMON_NATIVE_AUTH_PROVIDERS = [
  { id: 'openrouter', label: 'OpenRouter (openrouter)' },
  { id: 'anthropic', label: 'Anthropic (anthropic)' },
  { id: 'openai', label: 'OpenAI (openai)' },
  { id: 'google', label: 'Google Gemini (google)' },
  { id: 'groq', label: 'Groq (groq)' },
  { id: 'mistral', label: 'Mistral (mistral)' },
  { id: 'deepseek', label: 'DeepSeek (deepseek)' },
];

function getModelStatusMeta(
  status: OpenCodeModelStatus | undefined,
  modelAvailable: boolean
): { label: string; className: string; ok: boolean } {
  switch (status) {
    case 'verified':
      return { label: 'Verified response', className: 'text-emerald-300', ok: true };
    case 'catalog_only':
      return { label: 'In catalog (unverified)', className: 'text-cyan-300', ok: true };
    case 'rate_limited':
      return { label: 'Rate / usage limited', className: 'text-amber-300', ok: false };
    case 'unauthenticated':
      return { label: 'Unauthenticated', className: 'text-red-300', ok: false };
    case 'invalid':
      return { label: 'Invalid model ID', className: 'text-red-300', ok: false };
    case 'unconfigured':
      return { label: 'Not configured', className: 'text-amber-300', ok: false };
    case 'unavailable':
      return { label: 'Unavailable', className: 'text-red-300', ok: false };
    default:
      return modelAvailable
        ? { label: 'In catalog (unverified)', className: 'text-cyan-300', ok: true }
        : { label: 'Unavailable', className: 'text-red-300', ok: false };
  }
}

export function OpenCodeNativeConfigCard({
  initialDiagnostics = null,
}: OpenCodeNativeConfigCardProps) {
  const [diag, setDiag] = useState<OpenCodeNativeConfigDiagnostics | null>(initialDiagnostics);
  const [loading, setLoading] = useState(!initialDiagnostics);
  const [refreshing, setRefreshing] = useState(false);
  const [backingUp, setBackingUp] = useState(false);
  const [saving, setSaving] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'warn'; text: string } | null>(null);
  const [copiedAuthHint, setCopiedAuthHint] = useState(false);

  const [selectedProviderID, setSelectedProviderID] = useState<string>(() =>
    initialDiagnostics ? pickInitialSelection(initialDiagnostics).providerID : ''
  );
  const [selectedModelID, setSelectedModelID] = useState<string>(() =>
    initialDiagnostics ? pickInitialSelection(initialDiagnostics).modelID : ''
  );
  const [freeOnlyFilter, setFreeOnlyFilter] = useState(true);
  const [allowPaid, setAllowPaid] = useState(false);
  const [setSmallModel, setSetSmallModel] = useState(true);
  const [removeEmptyLegacy, setRemoveEmptyLegacy] = useState<boolean>(() =>
    Boolean(initialDiagnostics && initialDiagnostics.emptyLegacyProviderIDs.length > 0)
  );
  const [confirmReplace, setConfirmReplace] = useState(false);

  const [authProviderID, setAuthProviderID] = useState('openrouter');
  const [authApiKey, setAuthApiKey] = useState('');
  const [savingAuth, setSavingAuth] = useState(false);
  const [removingAuthID, setRemovingAuthID] = useState<string | null>(null);

  const syncSelectionFromDiagnostics = useCallback((next: OpenCodeNativeConfigDiagnostics) => {
    setRemoveEmptyLegacy(next.emptyLegacyProviderIDs.length > 0);
    setSelectedProviderID((currentProv) => {
      const stillValid = next.providers.some((p) => p.id === currentProv);
      if (stillValid) return currentProv;
      const picked = pickInitialSelection(next);
      setSelectedModelID(picked.modelID);
      return picked.providerID;
    });
  }, []);

  const loadDiagnostics = useCallback(
    async (isRefresh: boolean) => {
      if (isRefresh) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const next = await fetchOpenCodeNativeConfig();
        setDiag(next);
        syncSelectionFromDiagnostics(next);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to inspect OpenCode native provider configuration.'
        );
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [syncSelectionFromDiagnostics]
  );

  useEffect(() => {
    if (initialDiagnostics) return;
    let active = true;
    fetchOpenCodeNativeConfig()
      .then((next) => {
        if (!active) return;
        setDiag(next);
        const picked = pickInitialSelection(next);
        setSelectedProviderID(picked.providerID);
        setSelectedModelID(picked.modelID);
        setRemoveEmptyLegacy(next.emptyLegacyProviderIDs.length > 0);
        setError(null);
      })
      .catch((err) => {
        if (!active) return;
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to inspect OpenCode native provider configuration.'
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [initialDiagnostics]);

  const selectedProvider: OpenCodeNativeProviderOption | undefined = useMemo(
    () => diag?.providers.find((p) => p.id === selectedProviderID),
    [diag, selectedProviderID]
  );

  const availableModels: OpenCodeNativeModelOption[] = useMemo(() => {
    if (!selectedProvider) return [];
    const activeModels = selectedProvider.models.filter((m) => m.status !== 'deprecated');
    return freeOnlyFilter ? activeModels.filter((m) => m.isFree) : activeModels;
  }, [selectedProvider, freeOnlyFilter]);

  const selectedModel: OpenCodeNativeModelOption | undefined = useMemo(
    () => availableModels.find((m) => m.modelID === selectedModelID),
    [availableModels, selectedModelID]
  );

  const handleProviderChange = (providerID: string) => {
    setSelectedProviderID(providerID);
    setConfirmReplace(false);
    setAllowPaid(false);
    const nextProv = diag?.providers.find((p) => p.id === providerID);
    const firstFree = nextProv?.models.find((m) => m.isFree && m.status !== 'deprecated');
    setSelectedModelID(firstFree?.modelID ?? '');
  };

  const handleBackupOnly = async () => {
    setBackingUp(true);
    setError(null);
    setMessage(null);
    try {
      const res = await backupOpenCodeNativeConfig();
      setDiag(res.diagnostics);
      setMessage({
        kind: res.backupCreated ? 'ok' : 'warn',
        text: res.message,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup failed.');
    } finally {
      setBackingUp(false);
    }
  };

  const handleApplyConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProvider || !selectedModel) {
      setError('Select a valid provider and model from OpenCode’s live catalog.');
      return;
    }
    if (!confirmReplace) {
      setError('Confirm backing up and replacing opencode.jsonc before saving.');
      return;
    }
    if (!selectedModel.isFree && !allowPaid) {
      setError('This model is not verified free. Explicitly allow paid/unpriced models to save.');
      return;
    }

    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const res = await applyOpenCodeNativeConfig({
        providerID: selectedProvider.id,
        modelID: selectedModel.modelID,
        setSmallModel,
        removeEmptyLegacyProviders: removeEmptyLegacy,
        allowPaid: !selectedModel.isFree && allowPaid,
        confirmReplace: true,
      });
      setDiag(res.diagnostics);
      setConfirmReplace(false);
      setMessage({ kind: 'ok', text: res.message });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update opencode.jsonc.');
    } finally {
      setSaving(false);
    }
  };

  const handleVerifyModel = async () => {
    setVerifying(true);
    setError(null);
    setMessage(null);
    try {
      const res = await verifyOpenCodeNativeModel();
      if (res.diagnostics) {
        setDiag(res.diagnostics);
      }
      setMessage({
        kind: res.ok ? 'ok' : 'warn',
        text: res.ok
          ? `${res.message}${res.responsePreview ? ` Preview: "${res.responsePreview}"` : ''}`
          : `${res.message}${res.error ? ` ${res.error}` : ''}`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Model verification request failed.');
    } finally {
      setVerifying(false);
    }
  };

  const handleCopyAuthCommand = async () => {
    if (!diag) return;
    try {
      await navigator.clipboard.writeText(diag.authCommandHint);
      setCopiedAuthHint(true);
      setTimeout(() => setCopiedAuthHint(false), 2000);
    } catch {
      setCopiedAuthHint(false);
    }
  };

  const handleSaveProviderAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetId = authProviderID.trim();
    const keyToSend = authApiKey.trim();
    if (!targetId || !keyToSend) {
      setError('Select a provider ID and enter an API key.');
      return;
    }
    setSavingAuth(true);
    setError(null);
    setMessage(null);
    try {
      const res = await setOpenCodeProviderAuth(targetId, keyToSend);
      setDiag(res.diagnostics);
      syncSelectionFromDiagnostics(res.diagnostics);
      setMessage({ kind: 'ok', text: res.message });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save provider credentials.');
    } finally {
      // Never retain secret input in React state after submission
      setAuthApiKey('');
      setSavingAuth(false);
    }
  };

  const handleRemoveProviderAuth = async (providerID: string) => {
    setRemovingAuthID(providerID);
    setError(null);
    setMessage(null);
    try {
      const res = await removeOpenCodeProviderAuth(providerID);
      setDiag(res.diagnostics);
      syncSelectionFromDiagnostics(res.diagnostics);
      setMessage({ kind: 'ok', text: res.message });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove provider credentials.');
    } finally {
      setRemovingAuthID(null);
    }
  };

  const modelStatusMeta = getModelStatusMeta(diag?.modelStatus, Boolean(diag?.modelAvailable));

  const requiresAuthWarning =
    selectedProvider &&
    selectedProvider.id !== 'opencode' &&
    !selectedProvider.hasStoredCredential;

  return (
    <section
      id="settings-opencode-native"
      className="scroll-mt-20 rounded-xl border border-white/10 bg-[#0b1120]/90 p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3.5">
        <div className="flex items-center gap-2">
          <TerminalSquare className="h-4 w-4 text-cyan-300" />
          <h2 className="font-display text-base font-semibold text-white">
            B. CTF Agent — Native OpenCode Provider &amp; Recovery
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadDiagnostics(true)}
            disabled={refreshing || loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/[0.08] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Refresh Catalog</span>
          </button>
          <button
            type="button"
            onClick={() => void handleBackupOnly()}
            disabled={backingUp || !diag?.configExists}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/[0.08] disabled:opacity-50"
          >
            <Archive className="h-3.5 w-3.5 text-cyan-300" />
            <span>{backingUp ? 'Backing up...' : 'Back Up Config'}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleVerifyModel()}
            disabled={verifying || !diag?.modelAvailable}
            className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/40 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50"
          >
            <Zap className={`h-3.5 w-3.5 ${verifying ? 'animate-pulse' : ''}`} />
            <span>{verifying ? 'Verifying...' : 'Verify Model Response'}</span>
          </button>
        </div>
      </div>

      <p className="mt-2.5 text-xs leading-relaxed text-slate-400">
        Manages the official <strong className="text-slate-200">OpenCode CLI</strong> native provider and model configuration independently from the B345T 44 Assistant&apos;s OpenRouter key. Credentials and raw config contents are never exposed in the browser.
      </p>

      {error ? (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-red-500/35 bg-red-950/35 px-3.5 py-2.5 text-xs text-red-200"
        >
          {error}
        </div>
      ) : null}

      {message ? (
        <div
          role="status"
          className={`mt-4 rounded-lg border px-3.5 py-2.5 text-xs ${
            message.kind === 'ok'
              ? 'border-emerald-500/35 bg-emerald-950/30 text-emerald-100'
              : 'border-amber-500/35 bg-amber-950/30 text-amber-100'
          }`}
        >
          {message.text}
        </div>
      ) : null}

      {loading && !diag ? (
        <p className="mt-4 text-xs text-slate-400">
          Inspecting OpenCode native config and live provider catalog...
        </p>
      ) : diag ? (
        <div className="mt-4 space-y-5">
          {/* 4 Distinct Status Readouts */}
          <dl className="grid grid-cols-1 gap-4 rounded-lg border border-white/[0.08] bg-slate-950/60 p-4 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-[11px] text-slate-400">Connected Providers</dt>
              <dd className="mt-1 text-xs font-medium text-slate-100">
                {diag.runtimeReachable === false
                  ? 'Runtime offline'
                  : diag.connectedProviders.length > 0
                    ? diag.connectedProviders.join(', ')
                    : 'None connected'}
              </dd>
              <dd className="mt-0.5 text-[11px] text-slate-500">
                auth.json keys:{' '}
                {diag.credentialedProviderIDs.length > 0
                  ? diag.credentialedProviderIDs.join(', ')
                  : '0 stored'}
              </dd>
              {diag.authStorePath ? (
                <dd
                  className="mt-0.5 font-mono text-[10px] text-slate-600 truncate"
                  title={diag.authStorePath}
                >
                  {diag.authStorePath}
                </dd>
              ) : null}
            </div>

            <div>
              <dt className="text-[11px] text-slate-400">Configured Model</dt>
              <dd className="mt-1 font-mono text-xs font-medium text-slate-100 break-all">
                {diag.configuredModel ?? 'Not set'}
              </dd>
              <dd className="mt-0.5 flex items-center gap-1 text-[11px]">
                {modelStatusMeta.ok ? (
                  <CheckCircle2 className={`h-3 w-3 ${modelStatusMeta.className}`} />
                ) : (
                  <XCircle className={`h-3 w-3 ${modelStatusMeta.className}`} />
                )}
                <span className={modelStatusMeta.className}>{modelStatusMeta.label}</span>
              </dd>
            </div>

            <div>
              <dt className="text-[11px] text-slate-400">Configuration Health</dt>
              <dd className="mt-1 text-xs font-medium">
                {diag.runtimeReachable === false ? (
                  <span className="text-amber-300">Runtime unreachable</span>
                ) : diag.recoveryRecommended ? (
                  <span className="text-amber-300">Recovery recommended</span>
                ) : diag.modelStatus === 'verified' ? (
                  <span className="text-emerald-300">Verified &amp; ready</span>
                ) : diag.modelAvailable ? (
                  <span className="text-cyan-300">Valid catalog model</span>
                ) : (
                  <span className="text-amber-300">Setup required</span>
                )}
              </dd>
              <dd className="mt-0.5 font-mono text-[10px] text-slate-500 truncate" title={diag.configPath}>
                {diag.configPath}
              </dd>
            </div>

            <div>
              <dt className="text-[11px] text-slate-400">Verified Model Response</dt>
              <dd className="mt-1 text-xs font-medium">
                {diag.lastSuccessfulModelResponseAt ? (
                  <span className="text-emerald-300">Verified</span>
                ) : (
                  <span className="text-slate-300">Not verified yet</span>
                )}
              </dd>
              <dd className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                {diag.lastSuccessfulModelResponseAt
                  ? new Date(diag.lastSuccessfulModelResponseAt).toLocaleString()
                  : 'Run Verify Model Response'}
              </dd>
            </div>
          </dl>

          {/* Detected Issues Banner */}
          {diag.issues.length > 0 ? (
            <div className="space-y-2">
              {diag.issues.map((issue, idx) => (
                <div
                  key={`${issue.code}-${idx}`}
                  className={`flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs ${
                    issue.severity === 'error'
                      ? 'border-red-500/35 bg-red-950/35 text-red-200'
                      : issue.severity === 'warning'
                        ? 'border-amber-500/35 bg-amber-950/30 text-amber-200'
                        : 'border-cyan-500/25 bg-cyan-950/25 text-slate-200'
                  }`}
                >
                  <AlertTriangle
                    className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                      issue.severity === 'error'
                        ? 'text-red-400'
                        : issue.severity === 'warning'
                          ? 'text-amber-300'
                          : 'text-cyan-300'
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <span className="font-mono text-[11px] font-semibold">{issue.code}</span>
                    <span className="mx-1.5 text-slate-500">·</span>
                    <span>{issue.message}</span>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {/* Model Selection & Recovery Form */}
          <form
            onSubmit={(e) => void handleApplyConfig(e)}
            className="space-y-4 rounded-lg border border-white/[0.08] bg-slate-950/40 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                <ShieldCheck className="h-3.5 w-3.5 text-cyan-300" />
                <span>Select Live Native Provider &amp; Model</span>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] text-slate-300">
                <input
                  type="checkbox"
                  checked={freeOnlyFilter}
                  onChange={(e) => {
                    setFreeOnlyFilter(e.target.checked);
                    setAllowPaid(false);
                    setConfirmReplace(false);
                  }}
                  className="rounded border-white/20 bg-slate-900 accent-cyan-400"
                />
                <span>Show Free ($0.00) models only</span>
              </label>
            </div>

            {diag.providers.length === 0 ? (
              <p className="text-xs text-amber-200">
                No live provider catalog returned from OpenCode. Ensure the internal OpenCode runtime is running and click Refresh Catalog.
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div>
                  <label
                    htmlFor="opencode-native-provider"
                    className="mb-1 block text-[11px] font-medium text-slate-300"
                  >
                    Native Provider (from OpenCode /provider)
                  </label>
                  <select
                    id="opencode-native-provider"
                    value={selectedProviderID}
                    onChange={(e) => handleProviderChange(e.target.value)}
                    className="w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-cyan-400/60 focus:outline-none"
                  >
                    {diag.providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.id}) · {p.connected ? 'connected' : 'not connected'} ·{' '}
                        {p.freeModelsCount} free / {p.modelsCount} total
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="opencode-native-model"
                    className="mb-1 block text-[11px] font-medium text-slate-300"
                  >
                    Model ({availableModels.length} matching)
                  </label>
                  <select
                    id="opencode-native-model"
                    value={selectedModelID}
                    onChange={(e) => {
                      setSelectedModelID(e.target.value);
                      setAllowPaid(false);
                      setConfirmReplace(false);
                    }}
                    disabled={availableModels.length === 0}
                    className="w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-cyan-400/60 focus:outline-none disabled:opacity-50"
                  >
                    {availableModels.length === 0 ? (
                      <option value="">
                        {freeOnlyFilter
                          ? 'No verified free models for this provider'
                          : 'No active models available'}
                      </option>
                    ) : (
                      availableModels.map((m) => (
                        <option key={m.fullId} value={m.modelID}>
                          {m.fullId} — {formatCostLabel(m)}
                          {m.toolcall ? ' · tools' : ''}
                        </option>
                      ))
                    )}
                  </select>
                </div>
              </div>
            )}

            {requiresAuthWarning ? (
              <p className="text-[11px] text-amber-200">
                Provider <code className="font-mono">{selectedProvider.id}</code> has no credential stored in OpenCode&apos;s isolated <code className="font-mono">auth.json</code>. Authenticate it natively using the CLI command below if required.
              </p>
            ) : null}

            {selectedModel && !selectedModel.isFree ? (
              <label className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-100">
                <input
                  type="checkbox"
                  checked={allowPaid}
                  onChange={(e) => setAllowPaid(e.target.checked)}
                  className="mt-0.5 rounded border-amber-400/50 bg-slate-900 accent-amber-400"
                />
                <span>
                  I explicitly understand that <code className="font-mono">{selectedModel.fullId}</code> is marked <strong>{formatCostLabel(selectedModel)}</strong> and may incur provider charges.
                </span>
              </label>
            ) : null}

            <div className="space-y-2 border-t border-white/[0.06] pt-3 text-[11px] text-slate-300">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={setSmallModel}
                  onChange={(e) => setSetSmallModel(e.target.checked)}
                  className="rounded border-white/20 bg-slate-900 accent-cyan-400"
                />
                <span>
                  Also update <code className="font-mono">small_model</code> to match the selected model
                </span>
              </label>

              {diag.emptyLegacyProviderIDs.length > 0 ? (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={removeEmptyLegacy}
                    onChange={(e) => setRemoveEmptyLegacy(e.target.checked)}
                    className="rounded border-white/20 bg-slate-900 accent-cyan-400"
                  />
                  <span>
                    Remove empty legacy provider stub(s):{' '}
                    <code className="font-mono">{diag.emptyLegacyProviderIDs.join(', ')}</code> (non-empty provider configs are preserved)
                  </span>
                </label>
              ) : null}

              <label className="flex items-center gap-2 font-medium text-slate-100">
                <input
                  type="checkbox"
                  checked={confirmReplace}
                  onChange={(e) => setConfirmReplace(e.target.checked)}
                  className="rounded border-white/20 bg-slate-900 accent-cyan-400"
                />
                <span>
                  Back up current <code className="font-mono">opencode.jsonc</code> and apply this model selection (restarts OpenCode)
                </span>
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <span className="text-[11px] text-slate-500">
                Safety permissions preserved:{' '}
                <code className="font-mono text-slate-400">
                  {Object.keys(diag.permissionsSummary).length > 0
                    ? Object.entries(diag.permissionsSummary)
                        .map(([k, v]) => `${k}=${v}`)
                        .join(', ')
                    : 'edit=ask, bash=deny, webfetch=deny, external_directory=deny'}
                </code>
              </span>

              <button
                type="submit"
                disabled={
                  saving ||
                  !selectedProvider ||
                  !selectedModel ||
                  !confirmReplace ||
                  (!selectedModel.isFree && !allowPaid)
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-cyan-400 disabled:opacity-45 whitespace-nowrap shrink-0"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{saving ? 'Saving & Restarting...' : 'Back Up & Save Model'}</span>
              </button>
            </div>
          </form>

          {/* Last Verification Probe Output */}
          {diag.lastVerificationResult ? (
            <div className="rounded-lg border border-white/[0.08] bg-slate-950/60 px-3.5 py-2.5 text-xs text-slate-300">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-slate-100">Last Live Model Probe:</span>
                <span className={diag.lastVerificationResult.ok ? 'text-emerald-300' : 'text-amber-300'}>
                  {diag.lastVerificationResult.ok
                    ? 'Verified OK'
                    : diag.lastVerificationResult.errorCategory
                      ? `Failed (${diag.lastVerificationResult.errorCategory})`
                      : 'Failed'}
                </span>
                <span className="text-slate-400">— {diag.lastVerificationResult.message}</span>
              </div>
              {diag.lastVerificationResult.responsePreview ? (
                <p className="mt-1 font-mono text-[11px] text-emerald-200">
                  &ldquo;{diag.lastVerificationResult.responsePreview}&rdquo;
                </p>
              ) : null}
              {diag.lastVerificationResult.error ? (
                <p className="mt-1 font-mono text-[11px] text-amber-300">
                  {diag.lastVerificationResult.error}
                </p>
              ) : null}
              {diag.lastVerificationResult.recoveryAction ? (
                <p className="mt-1 text-[11px] text-slate-300">
                  Next step: {diag.lastVerificationResult.recoveryAction}
                </p>
              ) : null}
            </div>
          ) : null}

          {/* Official OpenCode Native Provider Authentication (writes directly to auth.json via PUT /auth/:providerID) */}
          <div className="rounded-lg border border-white/[0.08] bg-slate-950/60 p-4 text-xs">
            <div className="flex items-center gap-2 font-medium text-slate-100">
              <KeyRound className="h-3.5 w-3.5 text-cyan-300" />
              <span>Connect Provider via OpenCode Native Auth (auth.json)</span>
            </div>
            <p className="mt-1 text-[11px] text-slate-400">
              Sends credentials directly to OpenCode&apos;s official server API (<code className="font-mono">PUT /auth/:providerID</code>), stored exclusively in OpenCode&apos;s isolated <code className="font-mono">auth.json</code> (mode 0600). Completely separate from the B345T 44 Assistant&apos;s key and never stored in browser storage.
            </p>

            <form
              onSubmit={(e) => void handleSaveProviderAuth(e)}
              className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-[200px_1fr_auto]"
              autoComplete="off"
            >
              <select
                aria-label="OpenCode Auth Provider ID"
                value={authProviderID}
                onChange={(e) => setAuthProviderID(e.target.value)}
                className="rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-cyan-400/60 focus:outline-none"
              >
                {COMMON_NATIVE_AUTH_PROVIDERS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>

              <input
                type="password"
                aria-label="Provider API Key for OpenCode"
                placeholder={`Enter ${authProviderID} API key (never returned)`}
                value={authApiKey}
                onChange={(e) => setAuthApiKey(e.target.value)}
                autoComplete="new-password"
                spellCheck={false}
                className="rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/60 focus:outline-none"
              />

              <button
                type="submit"
                disabled={savingAuth || diag.runtimeReachable === false || !authApiKey.trim()}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-cyan-400/40 bg-cyan-500/15 px-3.5 py-2 text-xs font-medium text-cyan-100 hover:bg-cyan-500/25 disabled:opacity-45 whitespace-nowrap"
              >
                <KeyRound className="h-3.5 w-3.5" />
                <span>{savingAuth ? 'Saving...' : 'Save Credential'}</span>
              </button>
            </form>

            {diag.credentialedProviderIDs.length > 0 ? (
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-2.5">
                <span className="text-[11px] text-slate-400">Stored in auth.json:</span>
                {diag.credentialedProviderIDs.map((pid) => (
                  <span
                    key={pid}
                    className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/[0.04] px-2 py-1 font-mono text-[11px] text-slate-200"
                  >
                    <span>{pid}</span>
                    <button
                      type="button"
                      onClick={() => void handleRemoveProviderAuth(pid)}
                      disabled={removingAuthID === pid || diag.runtimeReachable === false}
                      title={`Remove ${pid} from OpenCode auth.json`}
                      className="text-slate-400 hover:text-red-300 disabled:opacity-40"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
          </div>

          {/* Interactive Native CLI Authentication Hint */}
          <div className="rounded-lg border border-white/[0.08] bg-slate-950/60 p-3.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-slate-200">
                Interactive Native CLI Authentication (Optional)
              </span>
              <button
                type="button"
                onClick={() => void handleCopyAuthCommand()}
                className="inline-flex items-center gap-1 rounded-md border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-white/10"
              >
                <ClipboardCopy className="h-3 w-3 text-cyan-300" />
                <span>{copiedAuthHint ? 'Copied' : 'Copy Command'}</span>
              </button>
            </div>
            <p className="mt-1 text-[11px] text-slate-400">
              To connect an external OpenCode provider (without exposing API keys to B345T 44 or reusing the Assistant&apos;s key), run OpenCode&apos;s official login flow against this isolated runtime directory:
            </p>
            <pre className="mt-2 overflow-x-auto rounded-md border border-white/[0.06] bg-black/40 p-2.5 font-mono text-[10px] text-cyan-200">
              {diag.authCommandHint}
            </pre>
          </div>

          {/* Existing Backups List */}
          <div className="rounded-lg border border-white/[0.08] bg-slate-950/40 p-3.5 text-xs">
            <div className="font-medium text-slate-200">
              Configuration Backups ({diag.backups.length})
            </div>
            {diag.backups.length === 0 ? (
              <p className="mt-1 text-[11px] text-slate-500">
                No backups created yet. Backups are saved inside the confined OpenCode config directory before any approved replacement.
              </p>
            ) : (
              <ul className="mt-2 space-y-1 font-mono text-[11px] text-slate-300">
                {diag.backups.slice(0, 6).map((b) => (
                  <li key={b.fileName} className="flex flex-wrap items-center justify-between gap-2">
                    <span className="truncate">{b.fileName}</span>
                    <span className="text-slate-500 tabular-nums">
                      {formatBytes(b.sizeBytes)} · {new Date(b.createdAt).toLocaleString()}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
