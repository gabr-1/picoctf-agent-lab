import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCopy,
  Code2,
  Cpu,
  Edit3,
  KeyRound,
  Lock,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  TerminalSquare,
  Trash2,
  Wifi,
  XCircle,
} from 'lucide-react';
import type {
  EnvVarConfigStatus,
  ManagedModelConfig,
  ManagedProviderSummary,
  ModelCapability,
  ModelProvidersSettingsResponse,
  ModelTier,
  ProviderConnectionStatus,
  ProviderKind,
  ProviderTestResult,
  SystemConfigurationReport,
  TerminalAllowedTargetEntry,
  WslEnvironmentReport,
} from '@shared/types';
import {
  configureOpenRouterApiKey,
  copyTerminalToken,
  createManagedProvider,
  deleteManagedProvider,
  detectWslSettings,
  fetchManagedProviders,
  regenerateTerminalToken,
  saveOpenCodeSettings,
  saveTerminalAllowedTargets,
  saveWslSettings,
  testManagedProvider,
  updateManagedProvider,
} from '@/api/client';

interface SettingsViewProps {
  config: SystemConfigurationReport | null;
  loading: boolean;
  validating: boolean;
  error: string | null;
  onRetry: () => void;
  onRevalidate: () => Promise<void> | void;
  onConfigUpdated?: (report: SystemConfigurationReport) => void;
  onKeyConfigured?: () => void;
  initialProvidersState?: ModelProvidersSettingsResponse;
}

const STATUS_BADGE: Record<
  EnvVarConfigStatus,
  { label: string; badgeClass: string }
> = {
  automatically_configured: {
    label: 'Automatically configured',
    badgeClass: 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300',
  },
  detected: {
    label: 'Detected',
    badgeClass: 'border-cyan-400/35 bg-cyan-500/15 text-cyan-200',
  },
  requires_user_input: {
    label: 'Requires user input',
    badgeClass: 'border-amber-400/35 bg-amber-500/15 text-amber-200',
  },
  optional_disabled: {
    label: 'Optional and disabled',
    badgeClass: 'border-slate-500/35 bg-slate-500/15 text-slate-300',
  },
  missing_dependency: {
    label: 'Missing dependency',
    badgeClass: 'border-amber-400/35 bg-amber-500/10 text-amber-300',
  },
  invalid_configuration: {
    label: 'Invalid configuration',
    badgeClass: 'border-red-400/40 bg-red-500/15 text-red-300',
  },
};

function isLocalUrl(urlStr: string): boolean {
  if (!urlStr || !urlStr.trim()) return false;
  try {
    const parsed = new URL(urlStr.trim());
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.localhost')
    );
  } catch {
    return false;
  }
}

const PROVIDER_STATUS_STYLE: Record<
  ProviderConnectionStatus,
  { label: string; badgeClass: string }
> = {
  connected: {
    label: 'Connected',
    badgeClass: 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300',
  },
  configured: {
    label: 'Configured',
    badgeClass: 'border-sky-400/35 bg-sky-500/15 text-sky-200',
  },
  detected: {
    label: 'Detected',
    badgeClass: 'border-cyan-400/35 bg-cyan-500/15 text-cyan-200',
  },
  unavailable: {
    label: 'Unavailable',
    badgeClass: 'border-amber-400/35 bg-amber-500/15 text-amber-200',
  },
  invalid: {
    label: 'Invalid',
    badgeClass: 'border-red-400/40 bg-red-500/15 text-red-300',
  },
  disabled: {
    label: 'Disabled',
    badgeClass: 'border-slate-500/35 bg-slate-500/15 text-slate-300',
  },
};

const PROVIDER_KIND_LABEL: Record<ProviderKind, string> = {
  openrouter: 'OpenRouter Cloud',
  'openai-compatible': 'OpenAI-Compatible API',
  'ollama-local': 'Ollama Local Runtime',
  'custom-catalog': 'Custom Model Catalog',
};

const ALL_CAPABILITIES: ModelCapability[] = [
  'triage',
  'coding',
  'reasoning',
  'verification',
  'vision',
];

const CATEGORY_LABEL: Record<string, string> = {
  core: 'Core Storage',
  ai_models: 'AI Models & Budget',
  terminal_wsl2: 'Terminal & WSL2 Ubuntu',
  security: 'Access & Network Security',
  opencode: 'Optional OpenCode Integration',
  legacy: 'Legacy Compatibility (Inactive)',
};

interface ProviderFormState {
  mode: 'create' | 'edit';
  originalId?: string;
  builtIn: boolean;
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  enabled: boolean;
  tierDefault: ModelTier;
  apiKeyInput: string;
  clearApiKey: boolean;
  hasExistingCredential: boolean;
  models: ManagedModelConfig[];
  confirmOverwrite: boolean;
}

function createEmptyProviderForm(): ProviderFormState {
  return {
    mode: 'create',
    builtIn: false,
    id: '',
    name: '',
    kind: 'openai-compatible',
    baseUrl: '',
    enabled: true,
    tierDefault: 'free',
    apiKeyInput: '',
    clearApiKey: false,
    hasExistingCredential: false,
    models: [
      {
        id: '',
        providerId: '',
        displayName: '',
        tier: 'free',
        capabilities: ['triage', 'reasoning'],
        enabled: true,
        notes: '',
      },
    ],
    confirmOverwrite: false,
  };
}

function createFormFromProvider(p: ManagedProviderSummary): ProviderFormState {
  return {
    mode: 'edit',
    originalId: p.id,
    builtIn: p.builtIn,
    id: p.id,
    name: p.name,
    kind: p.kind,
    baseUrl: p.baseUrl ?? '',
    enabled: p.enabled,
    tierDefault: p.tierDefault,
    apiKeyInput: '',
    clearApiKey: false,
    hasExistingCredential: p.hasCredential,
    models: p.models.map((m) => ({ ...m, capabilities: [...m.capabilities] })),
    confirmOverwrite: false,
  };
}

export function SettingsView({
  config,
  loading,
  validating,
  error,
  onRetry,
  onRevalidate,
  onConfigUpdated,
  onKeyConfigured,
  initialProvidersState,
}: SettingsViewProps) {
  // OpenRouter quick-key form (write-only input; cleared immediately on save)
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [keySuccess, setKeySuccess] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);

  // A. Terminal Security Configuration state (NEVER holds raw TERMINAL_ACCESS_TOKEN)
  const [tokenBusy, setTokenBusy] = useState(false);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const [tokenFeedback, setTokenFeedback] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null);

  const [targetsDraft, setTargetsDraft] = useState<TerminalAllowedTargetEntry[]>(
    config?.terminalSecurity?.allowedTargets ?? []
  );
  const [targetsSyncedSignature, setTargetsSyncedSignature] = useState<string>(
    JSON.stringify(config?.terminalSecurity?.allowedTargets ?? [])
  );
  const [newTargetProtocol, setNewTargetProtocol] = useState<'tcp' | 'udp'>('tcp');
  const [newTargetHost, setNewTargetHost] = useState('');
  const [newTargetPort, setNewTargetPort] = useState('443');
  const [savingTargets, setSavingTargets] = useState(false);
  const [targetsMessage, setTargetsMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // B. WSL Environment Configuration state
  const [wslDetecting, setWslDetecting] = useState(false);
  const [wslLiveOverride, setWslLiveOverride] = useState<WslEnvironmentReport | null>(null);
  const [wslDistroInput, setWslDistroInput] = useState(
    config?.wsl.selectedDistro ?? ''
  );
  const [wslWorkspaceInput, setWslWorkspaceInput] = useState(
    config?.wsl.workspacePathWsl ?? ''
  );
  const [wslSyncedSignature, setWslSyncedSignature] = useState<string>(
    `${config?.wsl.selectedDistro ?? ''}||${config?.wsl.workspacePathWsl ?? ''}`
  );
  const [savingWsl, setSavingWsl] = useState(false);
  const [wslMessage, setWslMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // C. Visual Model Provider Manager state (NEVER holds raw API keys beyond transient form input)
  const [providersState, setProvidersState] = useState<ModelProvidersSettingsResponse | null>(
    initialProvidersState ?? null
  );
  const [loadingProviders, setLoadingProviders] = useState(!initialProvidersState);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [providerForm, setProviderForm] = useState<ProviderFormState | null>(null);
  const [savingProvider, setSavingProvider] = useState(false);
  const [testingProviderId, setTestingProviderId] = useState<string | null>(null);
  const [lastTestBanner, setLastTestBanner] = useState<ProviderTestResult | null>(null);
  const [pendingToggleProviderId, setPendingToggleProviderId] = useState<string | null>(null);
  const [pendingDeleteProviderId, setPendingDeleteProviderId] = useState<string | null>(null);

  // Synchronize drafts when server config updates
  const nextTargetsSig = JSON.stringify(config?.terminalSecurity?.allowedTargets ?? []);
  if (config && nextTargetsSig !== targetsSyncedSignature) {
    setTargetsSyncedSignature(nextTargetsSig);
    setTargetsDraft(config.terminalSecurity?.allowedTargets ?? []);
  }

  const nextWslSig = `${config?.wsl.selectedDistro ?? ''}||${config?.wsl.workspacePathWsl ?? ''}`;
  if (config && nextWslSig !== wslSyncedSignature) {
    setWslSyncedSignature(nextWslSig);
    setWslDistroInput(config.wsl.selectedDistro ?? '');
    setWslWorkspaceInput(config.wsl.workspacePathWsl ?? '');
    setWslLiveOverride(null);
  }

  const findVar = (k: string) => config?.variables.find((v) => v.key === k)?.displayValue ?? '';
  const [opencodeEnabled, setOpencodeEnabled] = useState(
    config?.variables.find((v) => v.key === 'OPENCODE_ENABLED')?.displayValue?.toLowerCase() === 'true'
  );
  const [opencodeServerUrl, setOpencodeServerUrl] = useState(findVar('OPENCODE_SERVER_URL'));
  const [opencodeCliPath, setOpencodeCliPath] = useState(findVar('OPENCODE_CLI_PATH'));
  const [opencodeModel, setOpencodeModel] = useState(findVar('OPENCODE_MODEL'));
  const [opencodePasswordInput, setOpencodePasswordInput] = useState('');
  const [opencodeClearPassword, setOpencodeClearPassword] = useState(false);
  const [savingOpenCode, setSavingOpenCode] = useState(false);
  const [opencodeMessage, setOpencodeMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [opencodeSyncedSig, setOpencodeSyncedSig] = useState(
    `${findVar('OPENCODE_ENABLED')}||${findVar('OPENCODE_SERVER_URL')}||${findVar('OPENCODE_CLI_PATH')}||${findVar('OPENCODE_MODEL')}`
  );
  const nextOpencodeSig = `${findVar('OPENCODE_ENABLED')}||${findVar('OPENCODE_SERVER_URL')}||${findVar('OPENCODE_CLI_PATH')}||${findVar('OPENCODE_MODEL')}`;
  if (config && nextOpencodeSig !== opencodeSyncedSig) {
    setOpencodeSyncedSig(nextOpencodeSig);
    setOpencodeEnabled(
      config.variables.find((v) => v.key === 'OPENCODE_ENABLED')?.displayValue?.toLowerCase() === 'true'
    );
    setOpencodeServerUrl(findVar('OPENCODE_SERVER_URL'));
    setOpencodeCliPath(findVar('OPENCODE_CLI_PATH'));
    setOpencodeModel(findVar('OPENCODE_MODEL'));
  }

  const handleSaveOpenCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingOpenCode(true);
    setOpencodeMessage(null);
    try {
      const res = await saveOpenCodeSettings({
        enabled: opencodeEnabled,
        serverUrl: opencodeServerUrl.trim(),
        cliPath: opencodeCliPath.trim(),
        model: opencodeModel.trim(),
        password: opencodePasswordInput.trim(),
        clearPassword: opencodeClearPassword,
      });
      setOpencodePasswordInput('');
      setOpencodeClearPassword(false);
      await applyConfigReport(res.report);
      setOpencodeMessage({
        kind: 'ok',
        text: 'OpenCode configuration saved successfully.',
      });
    } catch (err) {
      setOpencodeMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save OpenCode configuration.',
      });
    } finally {
      setSavingOpenCode(false);
    }
  };

  const loadProviders = useCallback(async () => {
    setLoadingProviders(true);
    setProvidersError(null);
    try {
      const res = await fetchManagedProviders();
      setProvidersState(res);
    } catch (err) {
      setProvidersError(
        err instanceof Error ? err.message : 'Failed to load model provider configuration.'
      );
    } finally {
      setLoadingProviders(false);
    }
  }, []);

  useEffect(() => {
    if (initialProvidersState) {
      return;
    }
    let active = true;
    fetchManagedProviders()
      .then((res) => {
        if (!active) return;
        setProvidersState(res);
        setProvidersError(null);
      })
      .catch((err) => {
        if (!active) return;
        setProvidersError(
          err instanceof Error ? err.message : 'Failed to load model provider configuration.'
        );
      })
      .finally(() => {
        if (active) {
          setLoadingProviders(false);
        }
      });
    return () => {
      active = false;
    };
  }, [initialProvidersState]);

  const applyConfigReport = async (report?: SystemConfigurationReport) => {
    if (report && onConfigUpdated) {
      onConfigUpdated(report);
    } else {
      await onRevalidate();
    }
  };

  const handleSaveOpenRouterKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKeyInput.trim()) return;
    setSavingKey(true);
    setKeySuccess(null);
    setKeyError(null);
    try {
      const res = await configureOpenRouterApiKey(apiKeyInput.trim());
      setKeySuccess(res.message || 'OpenRouter API key configured on backend.');
      setApiKeyInput('');
      await onRevalidate();
      await loadProviders();
      onKeyConfigured?.();
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : 'Failed to configure OpenRouter API key.');
    } finally {
      setSavingKey(false);
    }
  };

  // Copies token directly to OS clipboard inside click handler — never stored in React state or browser storage.
  const copyDirectlyToClipboard = async (tokenValue: string): Promise<boolean> => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(tokenValue);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  };

  const handleCopyToken = async () => {
    setTokenBusy(true);
    setTokenFeedback(null);
    try {
      const res = await copyTerminalToken();
      const copied = await copyDirectlyToClipboard(res.token);
      if (copied) {
        setTokenFeedback({
          kind: 'ok',
          text: 'Token copied directly to clipboard. It was not saved in browser state or storage.',
        });
      } else {
        setTokenFeedback({
          kind: 'warn',
          text: 'Clipboard permission was blocked in this browser view. Read TERMINAL_ACCESS_TOKEN directly from your local .env file.',
        });
      }
    } catch (err) {
      setTokenFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to copy terminal access token.',
      });
    } finally {
      setTokenBusy(false);
    }
  };

  const handleRegenerateToken = async () => {
    setTokenBusy(true);
    setTokenFeedback(null);
    try {
      const res = await regenerateTerminalToken();
      setConfirmRegenerate(false);
      await applyConfigReport(res.report);
      const copied = await copyDirectlyToClipboard(res.token);
      if (copied) {
        setTokenFeedback({
          kind: 'ok',
          text: 'New 64-char token generated on backend, saved to .env, and copied to clipboard (hidden from browser state).',
        });
      } else {
        setTokenFeedback({
          kind: 'warn',
          text: 'New token generated and saved to local .env, but clipboard access was blocked here. Read it from .env on disk.',
        });
      }
    } catch (err) {
      setTokenFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to regenerate terminal token.',
      });
    } finally {
      setTokenBusy(false);
    }
  };

  const handleAddTargetDraft = (e: React.FormEvent) => {
    e.preventDefault();
    setTargetsMessage(null);
    const cleanHost = newTargetHost.trim().toLowerCase();
    const portNum = Number.parseInt(newTargetPort.trim(), 10);
    if (!cleanHost || cleanHost.includes('/') || cleanHost.includes('\\')) {
      setTargetsMessage({
        kind: 'err',
        text: 'Enter a competition hostname or public IP without slashes (paths and CIDRs are disallowed).',
      });
      return;
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setTargetsMessage({
        kind: 'err',
        text: 'Port must be an integer between 1 and 65535.',
      });
      return;
    }
    const raw =
      newTargetProtocol === 'udp' ? `udp://${cleanHost}:${portNum}` : `${cleanHost}:${portNum}`;
    const alreadyExists = targetsDraft.some(
      (t) => t.protocol === newTargetProtocol && t.host === cleanHost && t.port === portNum
    );
    if (alreadyExists) {
      setTargetsMessage({ kind: 'err', text: `Target ${raw} is already in the draft allowlist.` });
      return;
    }
    setTargetsDraft((prev) => [
      ...prev,
      { protocol: newTargetProtocol, host: cleanHost, port: portNum, raw },
    ]);
    setNewTargetHost('');
    setNewTargetPort('443');
  };

  const handleSaveTargets = async (nextList: TerminalAllowedTargetEntry[] = targetsDraft) => {
    setSavingTargets(true);
    setTargetsMessage(null);
    try {
      const res = await saveTerminalAllowedTargets(
        nextList.map((t) => ({ protocol: t.protocol, host: t.host, port: t.port }))
      );
      setTargetsDraft(res.allowedTargets);
      await applyConfigReport(res.report);
      setTargetsMessage({
        kind: 'ok',
        text:
          res.allowedTargets.length === 0
            ? 'Cleared TERMINAL_ALLOWED_TARGETS. External terminal networking stays offline.'
            : `Saved ${res.allowedTargets.length} validated target(s) to TERMINAL_ALLOWED_TARGETS.`,
      });
    } catch (err) {
      setTargetsMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to validate or save targets.',
      });
    } finally {
      setSavingTargets(false);
    }
  };

  const handleDetectWsl = async () => {
    setWslDetecting(true);
    setWslMessage(null);
    try {
      const res = await detectWslSettings();
      setWslLiveOverride(res.wsl);
      if (res.wsl.selectedDistro) {
        setWslDistroInput(res.wsl.selectedDistro);
      }
      if (res.wsl.workspacePathWsl) {
        setWslWorkspaceInput(res.wsl.workspacePathWsl);
      }
      setWslMessage({
        kind: 'ok',
        text: res.wsl.backendValidated
          ? `Detected validated WSL2 distro "${res.wsl.selectedDistro}".`
          : res.wsl.validationReason,
      });
    } catch (err) {
      setWslMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to probe WSL environment.',
      });
    } finally {
      setWslDetecting(false);
    }
  };

  const handleSaveWsl = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingWsl(true);
    setWslMessage(null);
    try {
      const res = await saveWslSettings({
        distroName: wslDistroInput.trim(),
        workspaceRoot: wslWorkspaceInput.trim(),
      });
      setWslLiveOverride(null);
      await applyConfigReport(res.report);
      setWslMessage({
        kind: 'ok',
        text: 'WSL configuration validated and saved to backend .env.',
      });
    } catch (err) {
      setWslMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save WSL configuration.',
      });
    } finally {
      setSavingWsl(false);
    }
  };

  const handleResetWslAuto = async () => {
    setSavingWsl(true);
    setWslMessage(null);
    try {
      const res = await saveWslSettings({ clearManualOverrides: true });
      setWslLiveOverride(null);
      await applyConfigReport(res.report);
      setWslMessage({
        kind: 'ok',
        text: 'Reset WSL_DISTRO_NAME and WSL_WORKSPACE_ROOT to automatic host detection.',
      });
    } catch (err) {
      setWslMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to reset WSL configuration.',
      });
    } finally {
      setSavingWsl(false);
    }
  };

  const handleTestProvider = async (providerId: string) => {
    setTestingProviderId(providerId);
    setProvidersError(null);
    setLastTestBanner(null);
    try {
      const res = await testManagedProvider(providerId);
      setProvidersState(res.state);
      setLastTestBanner(res.result);
      onKeyConfigured?.();
    } catch (err) {
      setProvidersError(
        err instanceof Error ? err.message : 'Failed to run provider connection test.'
      );
    } finally {
      setTestingProviderId(null);
    }
  };

  const handleToggleProviderConfirmed = async (provider: ManagedProviderSummary) => {
    setSavingProvider(true);
    setProvidersError(null);
    try {
      const res = await updateManagedProvider(provider.id, {
        name: provider.name,
        kind: provider.kind,
        baseUrl: provider.baseUrl,
        enabled: !provider.enabled,
        tierDefault: provider.tierDefault,
        models: provider.models,
        confirmOverwrite: true,
      });
      setProvidersState(res.state);
      setPendingToggleProviderId(null);
      await onRevalidate();
      onKeyConfigured?.();
    } catch (err) {
      setProvidersError(err instanceof Error ? err.message : 'Failed to update provider status.');
    } finally {
      setSavingProvider(false);
    }
  };

  const handleDeleteProviderConfirmed = async (providerId: string) => {
    setSavingProvider(true);
    setProvidersError(null);
    try {
      const res = await deleteManagedProvider(providerId);
      setProvidersState(res.state);
      setPendingDeleteProviderId(null);
      await onRevalidate();
      onKeyConfigured?.();
    } catch (err) {
      setProvidersError(err instanceof Error ? err.message : 'Failed to delete provider.');
    } finally {
      setSavingProvider(false);
    }
  };

  const handleSaveProviderForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!providerForm) return;
    if (providerForm.mode === 'edit' && !providerForm.confirmOverwrite) {
      setProvidersError(
        'Please confirm overwriting the existing provider configuration before saving.'
      );
      return;
    }

    setSavingProvider(true);
    setProvidersError(null);
    try {
      const cleanModels = providerForm.models
        .filter((m) => m.id.trim() !== '')
        .map((m) => ({
          id: m.id.trim(),
          providerId: providerForm.id.trim() || 'custom',
          displayName: m.displayName.trim() || m.id.trim(),
          tier: m.tier,
          capabilities: m.capabilities,
          enabled: m.enabled,
          notes: m.notes.trim(),
          ...(m.contextLength ? { contextLength: m.contextLength } : {}),
        }));

      const payload = {
        id: providerForm.id.trim() || undefined,
        name: providerForm.name.trim(),
        kind: providerForm.kind,
        baseUrl: providerForm.baseUrl.trim() || undefined,
        enabled: providerForm.enabled,
        tierDefault: providerForm.tierDefault,
        ...(providerForm.apiKeyInput.trim() ? { apiKey: providerForm.apiKeyInput.trim() } : {}),
        ...(providerForm.clearApiKey ? { clearApiKey: true } : {}),
        models: cleanModels,
        confirmOverwrite: providerForm.confirmOverwrite,
      };

      const res =
        providerForm.mode === 'create'
          ? await createManagedProvider(payload)
          : await updateManagedProvider(providerForm.originalId ?? providerForm.id, payload);

      setProvidersState(res.state);
      setProviderForm(null);
      await onRevalidate();
      onKeyConfigured?.();
    } catch (err) {
      setProvidersError(err instanceof Error ? err.message : 'Failed to save provider settings.');
    } finally {
      setSavingProvider(false);
    }
  };

  if (loading && !config) {
    return (
      <div className="space-y-4">
        <div className="h-28 animate-pulse rounded-xl border border-white/10 bg-[#0b1120]" />
        <div className="h-56 animate-pulse rounded-xl border border-white/10 bg-[#0b1120]" />
      </div>
    );
  }

  if (error && !config) {
    return (
      <div className="rounded-xl border border-red-500/30 bg-red-950/40 p-6 text-sm text-red-200">
        <p>{error}</p>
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

  if (!config) {
    return null;
  }

  const wsl = wslLiveOverride ?? config.wsl;
  const utilityEntries = Object.entries(wsl.utilities);
  const wsl2Distros = wsl.distros.filter((d) => d.version === 2);
  const terminalSecurity = config.terminalSecurity;

  return (
    <div className="space-y-6">
      {/* Header & Summary */}
      <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <Settings2 className="h-5 w-5 text-cyan-300" />
              <h1 className="font-display text-xl font-semibold text-white">
                Environment &amp; Terminal Settings
              </h1>
            </div>
            <p className="mt-1 text-sm text-slate-400">
              Manage terminal access tokens, allowlisted competition targets, WSL2 workspace paths, and AI model providers. Credentials remain strictly server-side in local <code className="font-mono text-slate-300">.env</code>.
            </p>
          </div>

          <button
            type="button"
            onClick={() => void onRevalidate()}
            disabled={validating}
            className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-medium text-slate-100 transition-colors hover:border-cyan-400/50 hover:bg-white/10 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-cyan-300 ${validating ? 'animate-spin' : ''}`} />
            <span>{validating ? 'Validating...' : 'Re-validate Environment'}</span>
          </button>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-4 border-t border-white/10 pt-5 sm:grid-cols-4">
          <div>
            <div className="text-xs text-slate-400">Configuration Health</div>
            <div className="mt-1 flex items-center gap-1.5 text-sm font-medium">
              {config.valid ? (
                <>
                  <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  <span className="text-emerald-300">Validated</span>
                </>
              ) : (
                <>
                  <XCircle className="h-4 w-4 text-red-400" />
                  <span className="text-red-300">Action Required</span>
                </>
              )}
            </div>
          </div>

          <div>
            <div className="text-xs text-slate-400">Active Terminal Backend</div>
            <div className="mt-1 font-mono text-sm font-medium text-cyan-300">
              {config.activeTerminalBackend}
            </div>
          </div>

          <div>
            <div className="text-xs text-slate-400">Docker Sandboxing</div>
            <div className="mt-1 text-sm font-medium text-slate-200">
              {config.securityInvariants.dockerDisabled
                ? 'Disabled (WSL2 / Preview)'
                : 'Legacy Enabled'}
            </div>
          </div>

          <div>
            <div className="text-xs text-slate-400">Local .env Status</div>
            <div className="mt-1 text-sm font-medium text-slate-200">
              {config.envFilePresent ? 'Present' : 'In-Memory Defaults'} ·{' '}
              {config.securityInvariants.envGitIgnored ? 'Git-ignored' : 'Check .gitignore'}
            </div>
          </div>
        </div>
      </section>

      {/* Diagnostics Banner */}
      {config.diagnostics.length > 0 ? (
        <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-5 backdrop-blur-md">
          <h2 className="font-display text-sm font-semibold text-white">
            Configuration Diagnostics
          </h2>
          <div className="mt-3 space-y-2">
            {config.diagnostics.map((diag) => (
              <div
                key={`${diag.code}:${diag.keys.join(',')}`}
                className={`flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs ${
                  diag.severity === 'error'
                    ? 'border-red-500/35 bg-red-950/35 text-red-200'
                    : diag.severity === 'warning'
                      ? 'border-amber-500/35 bg-amber-950/35 text-amber-200'
                      : 'border-cyan-500/25 bg-cyan-950/25 text-slate-200'
                }`}
              >
                <AlertTriangle
                  className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                    diag.severity === 'error'
                      ? 'text-red-400'
                      : diag.severity === 'warning'
                        ? 'text-amber-300'
                        : 'text-cyan-300'
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <p>{diag.message}</p>
                  {diag.keys.length > 0 ? (
                    <p className="mt-1 font-mono text-[11px] text-slate-400">
                      Keys: {diag.keys.join(', ')}
                    </p>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* A. Terminal Security Configuration + B. WSL Environment Configuration */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* A. Terminal Security Configuration */}
        <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
            <div className="flex items-center gap-2">
              <Lock className="h-4 w-4 text-cyan-300" />
              <h2 className="font-display text-base font-semibold text-white">
                Terminal Security Configuration
              </h2>
            </div>
            <span className="rounded-md border border-emerald-400/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
              AI Execution Disabled
            </span>
          </div>

          {/* TERMINAL_ACCESS_TOKEN */}
          <div className="mt-4 rounded-lg border border-white/10 bg-slate-950/55 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-mono text-xs font-semibold text-slate-100">
                  TERMINAL_ACCESS_TOKEN
                </div>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Generated &amp; stored on backend only. Copied straight to clipboard without storing in browser state.
                </p>
              </div>
              <span
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                  terminalSecurity?.tokenConfigured
                    ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300'
                    : 'border-amber-400/35 bg-amber-500/15 text-amber-200'
                }`}
              >
                {terminalSecurity?.tokenConfigured ? 'Configured · Hidden' : 'Needs Setup'}
              </span>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyToken()}
                disabled={tokenBusy || !terminalSecurity?.tokenConfigured}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-100 transition-colors hover:border-cyan-400/50 hover:bg-white/10 disabled:opacity-50"
              >
                <ClipboardCopy className="h-3.5 w-3.5 text-cyan-300" />
                <span>Copy Token</span>
              </button>

              {confirmRegenerate ? (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleRegenerateToken()}
                    disabled={tokenBusy}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>{tokenBusy ? 'Rotating...' : 'Confirm Regenerate & Copy'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmRegenerate(false)}
                    className="rounded-lg border border-white/10 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-white/5"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setTokenFeedback(null);
                    setConfirmRegenerate(true);
                  }}
                  disabled={tokenBusy}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/35 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-500/20 disabled:opacity-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Regenerate Token</span>
                </button>
              )}
            </div>

            {tokenFeedback ? (
              <p
                className={`mt-2.5 text-xs ${
                  tokenFeedback.kind === 'ok'
                    ? 'text-emerald-300'
                    : tokenFeedback.kind === 'warn'
                      ? 'text-amber-300'
                      : 'text-red-300'
                }`}
              >
                {tokenFeedback.text}
              </p>
            ) : null}
          </div>

          {/* TERMINAL_ALLOWED_TARGETS */}
          <div className="mt-4 rounded-lg border border-white/10 bg-slate-950/55 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-mono text-xs font-semibold text-slate-100">
                TERMINAL_ALLOWED_TARGETS
              </div>
              <span className="rounded border border-white/10 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                Network: {terminalSecurity?.networkMode ?? 'offline'}
              </span>
            </div>
            <p className="mt-1 text-[11px] text-slate-400">
              Managed allowlist for explicit competition <code className="font-mono text-slate-300">[tcp://|udp://]host:port</code> endpoints only. Filesystem access remains strictly confined to{' '}
              <code className="font-mono text-slate-300">
                {terminalSecurity?.workspaceBoundaryRoot ?? 'DATA_DIR/workspaces'}
              </code>
              .
            </p>

            <form onSubmit={handleAddTargetDraft} className="mt-3 flex flex-wrap gap-2">
              <select
                value={newTargetProtocol}
                onChange={(e) => setNewTargetProtocol(e.target.value as 'tcp' | 'udp')}
                aria-label="Target protocol"
                className="rounded-lg border border-white/10 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/50 focus:outline-none"
              >
                <option value="tcp">tcp</option>
                <option value="udp">udp</option>
              </select>
              <input
                type="text"
                value={newTargetHost}
                onChange={(e) => setNewTargetHost(e.target.value)}
                placeholder="saturn.picoctf.net"
                aria-label="Target host"
                className="min-w-[140px] flex-1 rounded-lg border border-white/10 bg-slate-950 px-3 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/50 focus:outline-none"
              />
              <input
                type="number"
                min={1}
                max={65535}
                value={newTargetPort}
                onChange={(e) => setNewTargetPort(e.target.value)}
                placeholder="Port"
                aria-label="Target port"
                className="w-24 rounded-lg border border-white/10 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/50 focus:outline-none"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1 rounded-lg border border-cyan-400/35 bg-cyan-500/15 px-3 py-1.5 text-xs font-medium text-cyan-200 hover:bg-cyan-500/25"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add</span>
              </button>
            </form>

            {targetsDraft.length > 0 ? (
              <ul className="mt-3 space-y-1.5">
                {targetsDraft.map((target) => (
                  <li
                    key={target.raw}
                    className="flex items-center justify-between gap-2 rounded-md border border-white/10 bg-slate-900/70 px-3 py-1.5 font-mono text-xs text-slate-200"
                  >
                    <span>{target.raw}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setTargetsDraft((prev) => prev.filter((item) => item.raw !== target.raw))
                      }
                      aria-label={`Remove ${target.raw}`}
                      className="text-slate-400 hover:text-red-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2.5 text-[11px] text-slate-500">
                No endpoints allowlisted. All external terminal network access stays blocked.
              </p>
            )}

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/5 pt-3">
              <span className="text-[11px] text-slate-500">
                Private IPs, loopback, metadata hosts, wildcards, and filesystem paths are rejected.
              </span>
              <button
                type="button"
                onClick={() => void handleSaveTargets(targetsDraft)}
                disabled={savingTargets}
                className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{savingTargets ? 'Saving...' : 'Save Allowlist'}</span>
              </button>
            </div>

            {targetsMessage ? (
              <p
                className={`mt-2 text-xs ${
                  targetsMessage.kind === 'ok' ? 'text-emerald-300' : 'text-red-300'
                }`}
              >
                {targetsMessage.text}
              </p>
            ) : null}
          </div>
        </section>

        {/* B. WSL2 + Ubuntu Detection & Configuration */}
        <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
            <div className="flex items-center gap-2">
              <TerminalSquare className="h-4 w-4 text-cyan-300" />
              <h2 className="font-display text-base font-semibold text-white">
                WSL2 + Ubuntu Terminal Detection
              </h2>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleDetectWsl()}
                disabled={wslDetecting}
                className="inline-flex items-center gap-1 rounded-md border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:border-cyan-400/50 hover:bg-white/10 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 text-cyan-300 ${wslDetecting ? 'animate-spin' : ''}`} />
                <span>{wslDetecting ? 'Probing...' : 'Detect WSL'}</span>
              </button>
              <span
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                  wsl.backendValidated
                    ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300'
                    : 'border-amber-400/35 bg-amber-500/15 text-amber-200'
                }`}
              >
                {wsl.backendValidated ? 'WSL2 Available' : 'WSL Unavailable · Optional'}
              </span>
            </div>
          </div>

          <p className="mt-3 text-xs text-slate-300">{wsl.validationReason}</p>

          <dl className="mt-3 grid grid-cols-2 gap-2.5 text-xs">
            <div className="rounded-lg border border-white/5 bg-slate-950/60 p-2.5">
              <dt className="text-slate-400">Host Platform</dt>
              <dd className="mt-0.5 font-mono text-slate-100">{wsl.platform}</dd>
            </div>
            <div className="rounded-lg border border-white/5 bg-slate-950/60 p-2.5">
              <dt className="text-slate-400">Windows / WSL Host</dt>
              <dd className="mt-0.5 font-mono text-slate-100">
                {wsl.windowsDetected ? (wsl.runningInsideWsl ? 'Inside WSL' : 'Windows Host') : 'Not Detected'}
              </dd>
            </div>
            <div className="rounded-lg border border-white/5 bg-slate-950/60 p-2.5">
              <dt className="text-slate-400">WSL2 / Ubuntu</dt>
              <dd className="mt-0.5 font-mono text-slate-100">
                {wsl.wsl2Detected ? 'WSL2 Yes' : 'WSL2 No'} ·{' '}
                {wsl.ubuntuDetected ? 'Ubuntu Yes' : 'Ubuntu No'}
              </dd>
            </div>
            <div className="rounded-lg border border-white/5 bg-slate-950/60 p-2.5">
              <dt className="text-slate-400">Active Distro</dt>
              <dd className="mt-0.5 font-mono text-slate-100">
                {wsl.selectedDistro ?? 'None (Preview Sandbox)'}
              </dd>
            </div>
          </dl>

          {/* WSL Manual Override Form */}
          <form
            onSubmit={(e) => void handleSaveWsl(e)}
            className="mt-4 space-y-3 rounded-lg border border-white/10 bg-slate-950/55 p-4"
          >
            <div>
              <label className="block font-mono text-[11px] font-semibold text-slate-200">
                WSL_DISTRO_NAME
              </label>
              {wsl2Distros.length > 0 ? (
                <select
                  value={wslDistroInput}
                  onChange={(e) => setWslDistroInput(e.target.value)}
                  aria-label="WSL distribution selection"
                  className="mt-1 w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/50 focus:outline-none"
                >
                  <option value="">Auto-detect default Ubuntu</option>
                  {wsl2Distros.map((d) => (
                    <option key={d.name} value={d.name}>
                      {d.name} ({d.state} · WSL{d.version}
                      {d.isDefault ? ' · Default' : ''}
                      {d.isUbuntu ? ' · Ubuntu' : ''})
                    </option>
                  ))}
                </select>
              ) : (
                <p className="mt-1 rounded-md border border-white/5 bg-slate-900/60 px-2.5 py-2 text-[11px] text-slate-400">
                  No WSL2 distributions detected on this host. PicoCTF Agent Lab continues working with the confined preview sandbox.
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="wsl-workspace-root-input"
                className="block font-mono text-[11px] font-semibold text-slate-200"
              >
                WSL_WORKSPACE_ROOT
              </label>
              <input
                id="wsl-workspace-root-input"
                type="text"
                value={wslWorkspaceInput}
                onChange={(e) => setWslWorkspaceInput(e.target.value)}
                placeholder={wsl.workspacePathWsl ?? '/mnt/c/.../data/workspaces'}
                className="mt-1 w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/50 focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                Host workspaces root: <code className="font-mono text-slate-400">{wsl.workspacePathHost}</code>
              </p>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                onClick={() => void handleResetWslAuto()}
                disabled={savingWsl}
                className="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-slate-300 hover:bg-white/5 disabled:opacity-50"
              >
                Reset to Auto
              </button>
              <button
                type="submit"
                disabled={savingWsl}
                className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{savingWsl ? 'Saving...' : 'Save WSL Config'}</span>
              </button>
            </div>

            {wslMessage ? (
              <p
                className={`text-xs ${
                  wslMessage.kind === 'ok' ? 'text-emerald-300' : 'text-red-300'
                }`}
              >
                {wslMessage.text}
              </p>
            ) : null}
          </form>

          <div className="mt-4 border-t border-white/10 pt-3">
            <div className="mb-2 flex items-center justify-between text-xs text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5 text-cyan-300" />
                <span>Linux CTF Utilities</span>
              </span>
              <span className="font-mono tabular-nums">
                {utilityEntries.filter(([, ok]) => ok).length}/{utilityEntries.length} present
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {utilityEntries.map(([name, ok]) => (
                <span
                  key={name}
                  className={`rounded border px-2 py-0.5 font-mono text-[11px] ${
                    ok
                      ? 'border-emerald-400/25 bg-emerald-500/10 text-emerald-300'
                      : 'border-white/10 bg-slate-950/70 text-slate-500'
                  }`}
                >
                  {name}
                </span>
              ))}
            </div>
          </div>
        </section>
      </div>

      {/* C. Visual Model Provider Configuration (MODEL_PROVIDER_CONFIG) */}
      <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-white/10 pb-4">
          <div>
            <div className="flex items-center gap-2">
              <Server className="h-4 w-4 text-cyan-300" />
              <h2 className="font-display text-base font-semibold text-white">
                Model Provider Configuration
              </h2>
              <span className="rounded border border-white/10 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                MODEL_PROVIDER_CONFIG
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Visually configure OpenRouter and custom model providers without raw JSON editing. Intelligent free-first model routing stays active across enabled providers.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadProviders()}
              disabled={loadingProviders}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-cyan-400/40"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingProviders ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setProvidersError(null);
                setProviderForm(createEmptyProviderForm());
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:brightness-110"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add Provider</span>
            </button>
          </div>
        </div>

        {lastTestBanner ? (
          <div
            className={`mt-4 flex items-center justify-between gap-3 rounded-lg border px-4 py-2.5 text-xs ${
              lastTestBanner.ok
                ? 'border-emerald-500/35 bg-emerald-950/35 text-emerald-200'
                : 'border-amber-500/35 bg-amber-950/35 text-amber-200'
            }`}
          >
            <div className="flex items-center gap-2">
              <Wifi className="h-4 w-4 shrink-0" />
              <span>
                <strong className="font-mono">{lastTestBanner.providerId}</strong>:{' '}
                {lastTestBanner.message} ({lastTestBanner.latencyMs}ms)
              </span>
            </div>
            <span className="font-mono text-[11px] uppercase">{lastTestBanner.status}</span>
          </div>
        ) : null}

        {providersError ? (
          <div className="mt-4 rounded-lg border border-red-500/35 bg-red-950/35 px-4 py-2.5 text-xs text-red-200">
            {providersError}
          </div>
        ) : null}

        {/* Visual Add / Edit Provider Form */}
        {providerForm ? (
          <form
            onSubmit={(e) => void handleSaveProviderForm(e)}
            className="mt-5 space-y-4 rounded-xl border border-cyan-400/30 bg-slate-950/80 p-5"
          >
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <h3 className="font-display text-sm font-semibold text-white">
                {providerForm.mode === 'create'
                  ? 'Add Custom Model Provider'
                  : `Edit Provider: ${providerForm.name}`}
              </h3>
              <button
                type="button"
                onClick={() => setProviderForm(null)}
                className="text-xs text-slate-400 hover:text-white"
              >
                Close
              </button>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-slate-300">Provider Type</label>
                <select
                  value={providerForm.kind}
                  disabled={providerForm.builtIn}
                  onChange={(e) => {
                    const nextKind = e.target.value as ProviderKind;
                    setProviderForm((prev) =>
                      prev
                        ? {
                            ...prev,
                            kind: nextKind,
                            tierDefault: nextKind === 'ollama-local' ? 'local' : prev.tierDefault,
                          }
                        : null
                    );
                  }}
                  className="mt-1 w-full rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-xs text-slate-100 disabled:opacity-60"
                >
                  {providerForm.builtIn ? (
                    <option value="openrouter">OpenRouter Cloud (Built-in)</option>
                  ) : (
                    <>
                      <option value="openai-compatible">OpenAI-Compatible HTTP API</option>
                      <option value="ollama-local">Ollama Local Server</option>
                      <option value="custom-catalog">Custom Model Catalog</option>
                    </>
                  )}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300">Display Name</label>
                <input
                  type="text"
                  required
                  disabled={providerForm.builtIn}
                  value={providerForm.name}
                  onChange={(e) =>
                    setProviderForm((prev) => (prev ? { ...prev, name: e.target.value } : null))
                  }
                  placeholder="Local Ollama / Groq / Custom Endpoint"
                  className="mt-1 w-full rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-xs text-slate-100 disabled:opacity-60"
                />
              </div>

              {providerForm.mode === 'create' ? (
                <div>
                  <label className="block text-xs font-medium text-slate-300">
                    Provider ID (slug)
                  </label>
                  <input
                    type="text"
                    value={providerForm.id}
                    onChange={(e) =>
                      setProviderForm((prev) => (prev ? { ...prev, id: e.target.value } : null))
                    }
                    placeholder="auto-generated from name if blank"
                    className="mt-1 w-full rounded-lg border border-white/10 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100"
                  />
                </div>
              ) : null}

              {!providerForm.builtIn ? (
                <div>
                  <label className="block text-xs font-medium text-slate-300">
                    Base URL {providerForm.kind === 'custom-catalog' ? '(optional)' : '(required)'}
                  </label>
                  <input
                    type="url"
                    required={providerForm.kind !== 'custom-catalog'}
                    value={providerForm.baseUrl}
                    onChange={(e) =>
                      setProviderForm((prev) => (prev ? { ...prev, baseUrl: e.target.value } : null))
                    }
                    placeholder={
                      providerForm.kind === 'ollama-local'
                        ? 'http://127.0.0.1:11434'
                        : 'https://api.example.com/v1'
                    }
                    className="mt-1 w-full rounded-lg border border-white/10 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100"
                  />
                </div>
              ) : null}

              <div>
                <label className="block text-xs font-medium text-slate-300">
                  API Credential (stored server-side in .env only)
                </label>
                <input
                  type="password"
                  value={providerForm.apiKeyInput}
                  onChange={(e) =>
                    setProviderForm((prev) =>
                      prev ? { ...prev, apiKeyInput: e.target.value, clearApiKey: false } : null
                    )
                  }
                  placeholder={
                    providerForm.hasExistingCredential
                      ? 'Leave blank to keep stored credential'
                      : 'Enter API key if required by endpoint'
                  }
                  className="mt-1 w-full rounded-lg border border-white/10 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100"
                />
                {providerForm.hasExistingCredential ? (
                  <label className="mt-1.5 inline-flex items-center gap-1.5 text-[11px] text-slate-400">
                    <input
                      type="checkbox"
                      checked={providerForm.clearApiKey}
                      onChange={(e) =>
                        setProviderForm((prev) =>
                          prev ? { ...prev, clearApiKey: e.target.checked, apiKeyInput: '' } : null
                        )
                      }
                    />
                    <span>Clear existing backend credential</span>
                  </label>
                ) : null}
              </div>

              <div className="flex items-end gap-4">
                <div className="flex-1">
                  <label className="block text-xs font-medium text-slate-300">Default Tier</label>
                  <select
                    value={providerForm.tierDefault}
                    disabled={providerForm.builtIn}
                    onChange={(e) =>
                      setProviderForm((prev) =>
                        prev ? { ...prev, tierDefault: e.target.value as ModelTier } : null
                      )
                    }
                    className="mt-1 w-full rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-xs text-slate-100 disabled:opacity-60"
                  >
                    <option value="free">free</option>
                    <option value="local">local</option>
                    <option value="paid">paid</option>
                  </select>
                </div>

                <label className="inline-flex items-center gap-2 pb-2 text-xs text-slate-200">
                  <input
                    type="checkbox"
                    checked={providerForm.enabled}
                    onChange={(e) =>
                      setProviderForm((prev) =>
                        prev ? { ...prev, enabled: e.target.checked } : null
                      )
                    }
                  />
                  <span>Enabled</span>
                </label>
              </div>
            </div>

            {/* Visual Model Entries */}
            {!providerForm.builtIn ? (
              <div className="space-y-2 border-t border-white/10 pt-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-200">
                    Configured Models ({providerForm.models.length})
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setProviderForm((prev) =>
                        prev
                          ? {
                              ...prev,
                              models: [
                                ...prev.models,
                                {
                                  id: '',
                                  providerId: prev.id || 'custom',
                                  displayName: '',
                                  tier: prev.tierDefault,
                                  capabilities: ['triage', 'reasoning'],
                                  enabled: true,
                                  notes: '',
                                },
                              ],
                            }
                          : null
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-cyan-400/35 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-200 hover:bg-cyan-500/20"
                  >
                    <Plus className="h-3 w-3" />
                    <span>Add Model</span>
                  </button>
                </div>

                {providerForm.models.map((model, idx) => (
                  <div
                    key={`${idx}`}
                    className="space-y-2 rounded-lg border border-white/10 bg-slate-900/60 p-3"
                  >
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                      <input
                        type="text"
                        value={model.id}
                        onChange={(e) =>
                          setProviderForm((prev) => {
                            if (!prev) return null;
                            const next = [...prev.models];
                            next[idx] = { ...next[idx], id: e.target.value };
                            return { ...prev, models: next };
                          })
                        }
                        placeholder="model-id (e.g. llama3.2:latest)"
                        aria-label={`Model ${idx + 1} ID`}
                        className="rounded border border-white/10 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100"
                      />
                      <input
                        type="text"
                        value={model.displayName}
                        onChange={(e) =>
                          setProviderForm((prev) => {
                            if (!prev) return null;
                            const next = [...prev.models];
                            next[idx] = { ...next[idx], displayName: e.target.value };
                            return { ...prev, models: next };
                          })
                        }
                        placeholder="Display Name"
                        aria-label={`Model ${idx + 1} Display Name`}
                        className="rounded border border-white/10 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                      />
                      <select
                        value={model.tier}
                        onChange={(e) =>
                          setProviderForm((prev) => {
                            if (!prev) return null;
                            const next = [...prev.models];
                            next[idx] = { ...next[idx], tier: e.target.value as ModelTier };
                            return { ...prev, models: next };
                          })
                        }
                        aria-label={`Model ${idx + 1} Tier`}
                        className="rounded border border-white/10 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                      >
                        <option value="free">free</option>
                        <option value="local">local</option>
                        <option value="paid">paid</option>
                      </select>
                      <div className="flex items-center justify-between gap-2">
                        <label className="inline-flex items-center gap-1.5 text-xs text-slate-300">
                          <input
                            type="checkbox"
                            checked={model.enabled}
                            onChange={(e) =>
                              setProviderForm((prev) => {
                                if (!prev) return null;
                                const next = [...prev.models];
                                next[idx] = { ...next[idx], enabled: e.target.checked };
                                return { ...prev, models: next };
                              })
                            }
                          />
                          <span>Enabled</span>
                        </label>
                        <button
                          type="button"
                          onClick={() =>
                            setProviderForm((prev) =>
                              prev
                                ? { ...prev, models: prev.models.filter((_, i) => i !== idx) }
                                : null
                            )
                          }
                          aria-label={`Remove model ${idx + 1}`}
                          className="text-slate-400 hover:text-red-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-300">
                      <span className="text-slate-400">Capabilities:</span>
                      {ALL_CAPABILITIES.map((cap) => {
                        const checked = model.capabilities.includes(cap);
                        return (
                          <label key={cap} className="inline-flex items-center gap-1">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                setProviderForm((prev) => {
                                  if (!prev) return null;
                                  const next = [...prev.models];
                                  const currentCaps = next[idx].capabilities;
                                  next[idx] = {
                                    ...next[idx],
                                    capabilities: e.target.checked
                                      ? Array.from(new Set([...currentCaps, cap]))
                                      : currentCaps.filter((c) => c !== cap),
                                  };
                                  return { ...prev, models: next };
                                })
                              }
                            />
                            <span>{cap}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}

            {providerForm.mode === 'edit' ? (
              <label className="flex items-start gap-2 rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                <input
                  type="checkbox"
                  checked={providerForm.confirmOverwrite}
                  onChange={(e) =>
                    setProviderForm((prev) =>
                      prev ? { ...prev, confirmOverwrite: e.target.checked } : null
                    )
                  }
                  className="mt-0.5"
                />
                <span>
                  I confirm overwriting the existing configuration for{' '}
                  <strong className="font-mono">{providerForm.id}</strong>.
                </span>
              </label>
            ) : null}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setProviderForm(null)}
                className="rounded-lg border border-white/15 px-3.5 py-1.5 text-xs text-slate-300 hover:bg-white/5"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingProvider || (providerForm.mode === 'edit' && !providerForm.confirmOverwrite)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{savingProvider ? 'Saving...' : 'Save Provider'}</span>
              </button>
            </div>
          </form>
        ) : null}

        {/* Provider Cards List */}
        <div className="mt-4 space-y-3">
          {providersState?.providers.map((provider) => {
            const statusStyle = PROVIDER_STATUS_STYLE[provider.status];
            const isTesting = testingProviderId === provider.id;

            return (
              <div
                key={provider.id}
                className="rounded-xl border border-white/10 bg-slate-950/55 p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-display text-sm font-semibold text-white">
                        {provider.name}
                      </span>
                      <span className="rounded border border-white/10 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-400">
                        {provider.id}
                      </span>
                      <span className="rounded border border-white/10 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300">
                        {PROVIDER_KIND_LABEL[provider.kind]}
                      </span>
                      <span
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${statusStyle.badgeClass}`}
                      >
                        {statusStyle.label}
                      </span>
                    </div>

                    <p className="mt-1.5 text-xs text-slate-300">{provider.statusDetail}</p>

                    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400">
                      {provider.baseUrl ? (
                        <span className="font-mono">Endpoint: {provider.baseUrl}</span>
                      ) : null}
                      <span>
                        Credential:{' '}
                        <strong className="text-slate-200">
                          {provider.hasCredential
                            ? `Configured (${provider.credentialEnvKey})`
                            : 'Not set'}
                        </strong>
                      </span>
                      {provider.lastTestedAt ? (
                        <span>
                          Last test:{' '}
                          {provider.lastTestOk ? 'Passed' : 'Failed'}
                          {provider.lastTestLatencyMs !== undefined
                            ? ` (${provider.lastTestLatencyMs}ms)`
                            : ''}
                        </span>
                      ) : null}
                    </div>

                    {provider.models.length > 0 ? (
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {provider.models.map((m) => (
                          <span
                            key={m.id}
                            className={`rounded border px-2 py-0.5 font-mono text-[11px] ${
                              m.enabled
                                ? 'border-cyan-400/25 bg-cyan-500/10 text-cyan-200'
                                : 'border-white/10 bg-slate-900 text-slate-500'
                            }`}
                          >
                            {m.id} · {m.tier}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleTestProvider(provider.id)}
                      disabled={isTesting}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/35 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50"
                    >
                      <Wifi className={`h-3.5 w-3.5 ${isTesting ? 'animate-pulse' : ''}`} />
                      <span>{isTesting ? 'Testing...' : 'Test Connection'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setProvidersError(null);
                        setProviderForm(createFormFromProvider(provider));
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-white/30"
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                      <span>Edit</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setPendingToggleProviderId(provider.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-amber-400/40"
                    >
                      <Power className="h-3.5 w-3.5" />
                      <span>{provider.enabled ? 'Disable' : 'Enable'}</span>
                    </button>

                    {!provider.builtIn ? (
                      <button
                        type="button"
                        onClick={() => setPendingDeleteProviderId(provider.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-red-400/25 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-200 hover:bg-red-500/20"
                        aria-label={`Delete ${provider.name}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    ) : null}
                  </div>
                </div>

                {pendingToggleProviderId === provider.id ? (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-400/35 bg-amber-950/35 px-3 py-2 text-xs text-amber-200">
                    <span>
                      Confirm {provider.enabled ? 'disabling' : 'enabling'} provider{' '}
                      <strong className="font-mono">{provider.id}</strong>?
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleToggleProviderConfirmed(provider)}
                        disabled={savingProvider}
                        className="rounded bg-amber-400 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-300"
                      >
                        Confirm Overwrite
                      </button>
                      <button
                        type="button"
                        onClick={() => setPendingToggleProviderId(null)}
                        className="rounded border border-white/15 px-2.5 py-1 text-xs text-slate-300"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : null}

                {pendingDeleteProviderId === provider.id ? (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/35 bg-red-950/35 px-3 py-2 text-xs text-red-200">
                    <span>
                      Remove custom provider <strong className="font-mono">{provider.id}</strong> and clear its stored key?
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleDeleteProviderConfirmed(provider.id)}
                        disabled={savingProvider}
                        className="rounded bg-red-500 px-2.5 py-1 text-xs font-semibold text-white hover:bg-red-400"
                      >
                        Confirm Delete
                      </button>
                      <button
                        type="button"
                        onClick={() => setPendingDeleteProviderId(null)}
                        className="rounded border border-white/15 px-2.5 py-1 text-xs text-slate-300"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

        {/* OpenCode Assistant Configuration */}
        <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
            <div className="flex items-center gap-2">
              <Code2 className="h-4 w-4 text-cyan-300" />
              <h2 className="font-display text-base font-semibold text-white">
                OpenCode Local Assistant Integration
              </h2>
              <span className="rounded border border-white/10 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                Stage 6
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                  !opencodeServerUrl.trim()
                    ? 'border-slate-500/35 bg-slate-500/15 text-slate-300'
                    : isLocalUrl(opencodeServerUrl)
                      ? 'border-cyan-400/35 bg-cyan-500/15 text-cyan-200'
                      : 'border-purple-400/35 bg-purple-500/15 text-purple-200'
                }`}
              >
                {!opencodeServerUrl.trim()
                  ? 'Mode: Unconfigured'
                  : isLocalUrl(opencodeServerUrl)
                    ? 'Mode: Local / Sidecar'
                    : 'Mode: Remote Server'}
              </span>
              <span
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                  opencodeEnabled
                    ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300'
                    : 'border-slate-500/35 bg-slate-500/15 text-slate-300'
                }`}
              >
                {opencodeEnabled ? 'Enabled' : 'Disabled'}
              </span>
            </div>
          </div>

          <p className="mt-2 text-xs text-slate-400">
            Configure optional local OpenCode HTTP server or CLI assistant integration. Stored securely in backend <code className="font-mono text-slate-300">.env</code>.
          </p>

          {/* Environment Separation & Deployment Guidance */}
          <div className="mt-4 space-y-3">
            <div className="rounded-lg border border-cyan-400/25 bg-cyan-950/20 p-3.5 text-xs text-slate-300">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-cyan-400" />
                <div className="space-y-1">
                  <p className="font-semibold text-cyan-200">
                    Google AI Studio Preview &amp; Cloud Shell Separation Notice
                  </p>
                  <p className="text-[11px] leading-relaxed text-slate-300">
                    This preview runs in a sandboxed Google Cloud Run container. Google Cloud Shell runs in a completely separate VM.
                    Configuring <code className="font-mono text-cyan-300">http://localhost:4096</code> in this preview will <strong>not reach your Cloud Shell environment</strong>.
                    To connect in AI Studio preview, configure a reachable remote server URL with authentication, or run the application and OpenCode in the same runtime.
                  </p>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
              <div className="rounded-lg border border-white/10 bg-slate-950/40 p-3 space-y-1">
                <div className="flex items-center gap-1.5 font-semibold text-slate-200">
                  <Server className="h-3.5 w-3.5 text-cyan-400" />
                  <span>Mode 1: Local / Same-Runtime (Sidecar)</span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Supported when OpenCode and this backend share the same container/machine (e.g., local development or a Cloud Run multi-container sidecar communicating over <code className="font-mono text-slate-300">http://127.0.0.1:4096</code> on shared loopback).
                </p>
              </div>

              <div className="rounded-lg border border-white/10 bg-slate-950/40 p-3 space-y-1">
                <div className="flex items-center gap-1.5 font-semibold text-slate-200">
                  <Wifi className="h-3.5 w-3.5 text-purple-400" />
                  <span>Mode 2: Remote Authenticated Server</span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Requires an explicitly configured, reachable HTTPS/HTTP endpoint and HTTP Basic Authentication with <code className="font-mono text-slate-300">OPENCODE_PASSWORD</code> (username: <code className="font-mono text-slate-300">opencode</code>). Never expose unauthenticated instances.
                </p>
              </div>
            </div>
          </div>

          <form onSubmit={(e) => void handleSaveOpenCode(e)} className="mt-4 space-y-4">
            <div className="flex items-center justify-between rounded-lg border border-white/10 bg-slate-950/60 p-3.5">
              <div>
                <span className="font-mono text-xs font-semibold text-slate-100">OPENCODE_ENABLED</span>
                <p className="text-[11px] text-slate-400">Activate Stage 6 OpenCode local coding assistant features.</p>
              </div>
              <label className="relative inline-flex cursor-pointer items-center">
                <input
                  type="checkbox"
                  checked={opencodeEnabled}
                  onChange={(e) => setOpencodeEnabled(e.target.checked)}
                  className="peer sr-only"
                />
                <div className="peer h-5 w-9 rounded-full bg-slate-800 after:absolute after:top-[2px] after:left-[2px] after:h-4 after:w-4 after:rounded-full after:bg-white after:transition-all after:content-[''] peer-checked:bg-cyan-500 peer-checked:after:translate-x-full peer-focus:outline-none" />
              </label>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="block font-mono text-[11px] font-semibold text-slate-200">
                  OPENCODE_SERVER_URL
                </label>
                <input
                  type="url"
                  value={opencodeServerUrl}
                  onChange={(e) => setOpencodeServerUrl(e.target.value)}
                  placeholder="Enter OpenCode server URL"
                  className="mt-1 w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/50 focus:outline-none"
                />
                {opencodeServerUrl.trim() ? (
                  isLocalUrl(opencodeServerUrl) ? (
                    <p className="mt-1 text-[11px] text-amber-300/90">
                      Localhost mode: Works only when OpenCode and this backend share the same runtime/sidecar. Cloud Shell localhost is not accessible from AI Studio preview.
                    </p>
                  ) : (
                    <p className="mt-1 text-[11px] text-purple-300/90">
                      Remote server mode: Ensure OPENCODE_PASSWORD is provided for HTTP Basic Authentication.
                    </p>
                  )
                ) : null}
              </div>

              <div>
                <label className="block font-mono text-[11px] font-semibold text-slate-200">
                  OPENCODE_MODEL
                </label>
                <input
                  type="text"
                  value={opencodeModel}
                  onChange={(e) => setOpencodeModel(e.target.value)}
                  placeholder="Enter OpenCode model ID"
                  className="mt-1 w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/50 focus:outline-none"
                />
              </div>

              <div>
                <label className="block font-mono text-[11px] font-semibold text-slate-200">
                  OPENCODE_CLI_PATH
                </label>
                <input
                  type="text"
                  value={opencodeCliPath}
                  onChange={(e) => setOpencodeCliPath(e.target.value)}
                  placeholder="Enter OpenCode CLI path"
                  className="mt-1 w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/50 focus:outline-none"
                />
              </div>

              <div>
                <label className="block font-mono text-[11px] font-semibold text-slate-200">
                  OPENCODE_PASSWORD
                </label>
                <input
                  type="password"
                  value={opencodePasswordInput}
                  onChange={(e) => {
                    setOpencodePasswordInput(e.target.value);
                    setOpencodeClearPassword(false);
                  }}
                  placeholder="Enter OpenCode server password"
                  className="mt-1 w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/50 focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-slate-400">
                  HTTP Basic Auth password (username: <code className="text-slate-300">opencode</code>). Password is kept server-side and never leaked.
                </p>
                <label className="mt-1.5 inline-flex items-center gap-1.5 text-[11px] text-slate-400">
                  <input
                    type="checkbox"
                    checked={opencodeClearPassword}
                    onChange={(e) => {
                      setOpencodeClearPassword(e.target.checked);
                      if (e.target.checked) setOpencodePasswordInput('');
                    }}
                  />
                  <span>Clear stored OpenCode password</span>
                </label>
              </div>
            </div>

            <div className="flex items-center justify-between pt-2">
              <span className="text-[11px] text-slate-500">
                Automatic patch application and shell execution remain disabled.
              </span>
              <button
                type="submit"
                disabled={savingOpenCode}
                className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{savingOpenCode ? 'Saving...' : 'Save OpenCode Config'}</span>
              </button>
            </div>

            {opencodeMessage ? (
              <p
                className={`text-xs ${
                  opencodeMessage.kind === 'ok' ? 'text-emerald-300' : 'text-red-300'
                }`}
              >
                {opencodeMessage.text}
              </p>
            ) : null}
          </form>
        </section>

      {/* Security Invariants & Quick OpenRouter Key */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
          <div className="flex items-center gap-2 border-b border-white/10 pb-3">
            <ShieldCheck className="h-4 w-4 text-emerald-400" />
            <h2 className="font-display text-base font-semibold text-white">
              Security &amp; Educational Invariants
            </h2>
          </div>
          <ul className="mt-3 space-y-2 text-xs">
            {[
              {
                label: 'Secrets excluded from browser responses & frontend bundles',
                ok: !config.securityInvariants.secretsExposedToFrontend,
              },
              {
                label: '.env ignored by Git (.gitignore verified)',
                ok: config.securityInvariants.envGitIgnored,
              },
              {
                label: 'Legacy Docker sandboxing disabled',
                ok: config.securityInvariants.dockerDisabled,
              },
              {
                label: 'External terminal networking disabled by default (offline)',
                ok: config.securityInvariants.externalNetworkDisabledByDefault,
              },
              {
                label: 'Paid AI models disabled by default',
                ok: config.securityInvariants.paidModelsDisabledByDefault,
              },
              {
                label: 'Autonomous AI command execution disabled',
                ok: config.securityInvariants.aiCommandExecutionDisabled,
              },
              {
                label: 'Explicit user approval required for AI proposals',
                ok: config.securityInvariants.explicitUserApprovalRequired,
              },
            ].map((item) => (
              <li key={item.label} className="flex items-center justify-between gap-2 py-1">
                <span className="text-slate-300">{item.label}</span>
                <span
                  className={`font-mono text-[11px] font-medium whitespace-nowrap ${
                    item.ok ? 'text-emerald-400' : 'text-amber-300'
                  }`}
                >
                  {item.ok ? 'Enforced' : 'Warning'}
                </span>
              </li>
            ))}
          </ul>
        </section>

        <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
          <div className="flex items-center gap-2 border-b border-white/10 pb-3">
            <KeyRound className="h-4 w-4 text-cyan-300" />
            <h2 className="font-display text-base font-semibold text-white">
              Optional OpenRouter Provider Key
            </h2>
          </div>
          <p className="mt-2 text-xs text-slate-400">
            Quick shortcut to configure <code className="font-mono text-slate-300">OPENROUTER_API_KEY</code> on the backend. Stored server-side only and never returned to the browser.
          </p>
          <form onSubmit={(e) => void handleSaveOpenRouterKey(e)} className="mt-3 flex flex-col gap-2 sm:flex-row">
            <input
              type="password"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder="sk-or-v1-..."
              maxLength={300}
              aria-label="OpenRouter API Key"
              className="flex-1 rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/60 focus:outline-none"
            />
            <button
              type="submit"
              disabled={savingKey || !apiKeyInput.trim()}
              className="rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:brightness-110 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              {savingKey ? 'Saving...' : 'Configure Key'}
            </button>
          </form>
          {keySuccess ? (
            <p className="mt-2 text-xs text-emerald-300">{keySuccess}</p>
          ) : null}
          {keyError ? (
            <p className="mt-2 text-xs text-red-300">{keyError}</p>
          ) : null}

          <div className="mt-4 flex items-start gap-2 rounded-lg border border-white/10 bg-slate-950/50 p-3 text-[11px] text-slate-400">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan-300" />
            <span>
              Settings changes preserve all terminal execution safety controls (<code className="font-mono text-slate-300">aiCommandExecutionEnabled: false</code>, <code className="font-mono text-slate-300">commandExecutionEnabled: false</code>).
            </span>
          </div>
        </section>
      </div>

      {/* Environment Variables Table */}
      <section className="overflow-hidden rounded-xl border border-white/10 bg-[#0b1120]/85 backdrop-blur-md">
        <div className="border-b border-white/10 px-6 py-4">
          <h2 className="font-display text-base font-semibold text-white">
            Environment Configuration Matrix
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Secret keys display a safe mask only. Unconfigured optional keys stay disabled until supplied by you.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/10 text-slate-400">
                <th className="px-6 py-3 font-medium">Variable</th>
                <th className="px-4 py-3 font-medium">Category</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Value / Mask</th>
                <th className="px-6 py-3 font-medium">Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {config.variables.map((item) => {
                const badge = STATUS_BADGE[item.status];
                return (
                  <tr key={item.key} className="hover:bg-white/[0.02]">
                    <td className="px-6 py-3 align-top">
                      <div className="flex items-center gap-1.5 font-mono font-semibold text-slate-100 whitespace-nowrap">
                        {item.isSecret ? <Lock className="h-3 w-3 text-slate-400" /> : null}
                        <span>{item.key}</span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-500">
                        {item.required ? 'Required' : 'Optional'}
                      </div>
                    </td>
                    <td className="px-4 py-3 align-top text-slate-400 whitespace-nowrap">
                      {CATEGORY_LABEL[item.category] ?? item.category}
                    </td>
                    <td className="px-4 py-3 align-top whitespace-nowrap">
                      <span
                        className={`inline-flex rounded-md border px-2 py-0.5 text-[11px] font-medium ${badge.badgeClass}`}
                      >
                        {badge.label}
                      </span>
                    </td>
                    <td className="px-4 py-3 align-top font-mono text-[11px] text-slate-300">
                      {item.displayValue ? (
                        <span className="break-all">{item.displayValue}</span>
                      ) : (
                        <span className="text-slate-500">Unset</span>
                      )}
                    </td>
                    <td className="px-6 py-3 align-top text-slate-400">
                      <p>{item.description}</p>
                      {item.diagnostic ? (
                        <p className="mt-1 text-[11px] text-amber-300/90">{item.diagnostic}</p>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
