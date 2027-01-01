import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCopy,
  Cpu,
  DollarSign,
  Edit3,
  KeyRound,
  Lock,
  Plus,
  Power,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  TerminalSquare,
  Trash2,
  Wifi,
  XCircle,
} from 'lucide-react';
import type {
  EnvVarConfigStatus,
  ExecutionConnectionState,
  ExecutionHostReport,
  ManagedModelConfig,
  ManagedProviderSummary,
  ModelCapability,
  ModelProvidersSettingsResponse,
  ModelsCatalogueResponse,
  ModelTier,
  ProviderConnectionStatus,
  ProviderKind,
  ProviderTestResult,
  PublicModelDescriptor,
  SystemConfigurationReport,
  TerminalAllowedTargetEntry,
} from '@shared/types';
import {
  clearOpenRouterApiKey,
  configureOpenRouterApiKey,
  copyTerminalToken,
  createManagedProvider,
  deleteManagedProvider,
  fetchManagedProviders,
  regenerateTerminalToken,
  saveExecutionServiceConfig,
  saveModelsBudgetSettings,
  saveTerminalAllowedTargets,
  testExecutionService,
  testManagedProvider,
  testOpenRouterConnection,
  updateManagedProvider,
} from '@/api/client';
import { DEFAULT_UI_PREFERENCES, type UiPreferences, type UiThemePreference } from '@/preferences';
import { IntegrationStatusCard } from './IntegrationStatusCard';
import { OpenCodeNativeConfigCard } from './OpenCodeNativeConfigCard';
import { AssistantSettingsCard } from './AssistantSettingsCard';
import { AccountSyncCard } from './AccountSyncCard';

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
  modelsCatalogue?: ModelsCatalogueResponse | null;
  loadingModels?: boolean;
  refreshingModels?: boolean;
  onRefreshModels?: () => void;
  uiPreferences?: UiPreferences;
  onUiPreferencesChange?: (next: UiPreferences) => void;
}

const STATUS_BADGE: Record<EnvVarConfigStatus, { label: string; textClass: string }> = {
  automatically_configured: { label: 'Auto-configured', textClass: 'text-emerald-300' },
  detected: { label: 'Detected', textClass: 'text-cyan-200' },
  requires_user_input: { label: 'Needs input', textClass: 'text-amber-300' },
  optional_disabled: { label: 'Optional · Disabled', textClass: 'text-slate-400' },
  missing_dependency: { label: 'Missing dependency', textClass: 'text-amber-300' },
  invalid_configuration: { label: 'Invalid', textClass: 'text-red-300' },
};

/**
 * Strictly classifies model pricing from documented metadata only.
 * Undocumented or missing pricing is NEVER labeled as verified free.
 */
function classifyModelPricing(model: PublicModelDescriptor): {
  kind: 'verified_free' | 'paid' | 'unpriced';
  label: string;
  priceText: string;
  textClass: string;
} {
  const promptUsd = model.pricing?.promptPerMillionUsd;
  const completionUsd = model.pricing?.completionPerMillionUsd;
  const hasDocPricing =
    typeof promptUsd === 'number' &&
    Number.isFinite(promptUsd) &&
    promptUsd >= 0 &&
    typeof completionUsd === 'number' &&
    Number.isFinite(completionUsd) &&
    completionUsd >= 0;

  if (!hasDocPricing) {
    return {
      kind: 'unpriced',
      label: 'Unpriced (Undocumented)',
      priceText: 'Not documented',
      textClass: 'text-amber-300',
    };
  }
  if (promptUsd === 0 && completionUsd === 0) {
    return {
      kind: 'verified_free',
      label: 'Verified Free',
      priceText: '$0.00 / $0.00 per 1M',
      textClass: 'text-emerald-300',
    };
  }
  return {
    kind: 'paid',
    label: 'Paid',
    priceText: `$${promptUsd.toFixed(2)} / $${completionUsd.toFixed(2)} per 1M`,
    textClass: 'text-slate-300',
  };
}

const PROVIDER_STATUS_STYLE: Record<ProviderConnectionStatus, { label: string; textClass: string }> = {
  connected: { label: 'Connected', textClass: 'text-emerald-300' },
  configured: { label: 'Configured', textClass: 'text-sky-300' },
  detected: { label: 'Detected', textClass: 'text-cyan-200' },
  unavailable: { label: 'Unavailable', textClass: 'text-amber-300' },
  invalid: { label: 'Invalid', textClass: 'text-red-300' },
  disabled: { label: 'Disabled', textClass: 'text-slate-400' },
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
  terminal_env: 'Cloud Shell & Execution',
  security: 'Access & Network Security',
  opencode: 'OpenCode Integration',
  legacy: 'Legacy Compatibility',
};

const SECTION_LINKS = [
  { id: 'settings-openrouter', label: 'OpenRouter' },
  { id: 'settings-runtime', label: 'Internal Runtime' },
  { id: 'settings-models', label: 'Models & Budget' },
  { id: 'settings-execution', label: 'Execution & Security' },
  { id: 'settings-general', label: 'Preferences' },
] as const;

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

function readVar(config: SystemConfigurationReport | null, key: string): string {
  return config?.variables.find((v) => v.key === key)?.displayValue ?? '';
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
  modelsCatalogue,
  loadingModels = false,
  refreshingModels = false,
  onRefreshModels,
  uiPreferences = DEFAULT_UI_PREFERENCES,
  onUiPreferencesChange,
}: SettingsViewProps) {
  const [activeSectionId, setActiveSectionId] = useState<string>(SECTION_LINKS[0].id);

  // ===== A. OpenRouter state (write-only API key; cleared on save) =====
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [testingOpenRouter, setTestingOpenRouter] = useState(false);
  const [confirmClearOrKey, setConfirmClearOrKey] = useState(false);
  const [openRouterTestResult, setOpenRouterTestResult] = useState<ProviderTestResult | null>(null);
  const [keyMessage, setKeyMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // ===== C. Model & Spending state =====
  const [freeOnlyPref, setFreeOnlyPref] = useState(
    () => readVar(config, 'ALLOW_PAID_MODEL_EXECUTION').toLowerCase() !== 'true'
  );
  const [usdBudgetDraft, setUsdBudgetDraft] = useState(
    () => readVar(config, 'MAX_USD_BUDGET_PER_RUN') || '0'
  );
  const [maxCallsDraft, setMaxCallsDraft] = useState(
    () => readVar(config, 'MAX_MODEL_CALLS_PER_RUN') || '8'
  );
  const [defaultModelDraft, setDefaultModelDraft] = useState(
    () => readVar(config, 'OPENROUTER_DEFAULT_MODEL') || 'auto'
  );
  const [savingBudget, setSavingBudget] = useState(false);
  const [budgetMessage, setBudgetMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null
  );
  const [modelFilterFreeOnly, setModelFilterFreeOnly] = useState(false);

  // Visual Provider Manager state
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

  // ===== D. Execution & Terminal Security state =====
  const [tokenBusy, setTokenBusy] = useState(false);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const [tokenFeedback, setTokenFeedback] = useState<{
    kind: 'ok' | 'warn' | 'err';
    text: string;
  } | null>(null);

  const [targetsDraft, setTargetsDraft] = useState<TerminalAllowedTargetEntry[]>(
    () => config?.terminalSecurity?.allowedTargets ?? []
  );
  const [newTargetProtocol, setNewTargetProtocol] = useState<'tcp' | 'udp'>('tcp');
  const [newTargetHost, setNewTargetHost] = useState('');
  const [newTargetPort, setNewTargetPort] = useState('443');
  const [savingTargets, setSavingTargets] = useState(false);
  const [targetsMessage, setTargetsMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null
  );

  const [toolFilterTab, setToolFilterTab] = useState<'installed' | 'missing' | 'disabled'>(
    'installed'
  );
  const [execUrlDraft, setExecUrlDraft] = useState(
    () =>
      config?.variables.find((v) => v.key === 'EXECUTION_SERVICE_URL')?.displayValue ??
      config?.executionHost?.serviceUrl ??
      ''
  );
  const [execTokenDraft, setExecTokenDraft] = useState('');
  const [testingExecHost, setTestingExecHost] = useState(false);
  const [savingExecHost, setSavingExecHost] = useState(false);
  const [execHostMessage, setExecHostMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null
  );
  const [execToolFilterTab, setExecToolFilterTab] = useState<'installed' | 'missing' | 'disabled'>(
    'installed'
  );

  // ===== E. General Settings feedback =====
  const [generalFeedback, setGeneralFeedback] = useState<string | null>(null);

  const syncDraftsFromConfig = useCallback((next: SystemConfigurationReport) => {
    setTargetsDraft(next.terminalSecurity?.allowedTargets ?? []);
    setFreeOnlyPref(readVar(next, 'ALLOW_PAID_MODEL_EXECUTION').toLowerCase() !== 'true');
    setUsdBudgetDraft(readVar(next, 'MAX_USD_BUDGET_PER_RUN') || '0');
    setMaxCallsDraft(readVar(next, 'MAX_MODEL_CALLS_PER_RUN') || '8');
    setDefaultModelDraft(readVar(next, 'OPENROUTER_DEFAULT_MODEL') || 'auto');
    setExecUrlDraft(
      next.variables.find((v) => v.key === 'EXECUTION_SERVICE_URL')?.displayValue ??
        next.executionHost?.serviceUrl ??
        ''
    );
  }, []);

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
    if (initialProvidersState) return;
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
        if (active) setLoadingProviders(false);
      });
    return () => {
      active = false;
    };
  }, [initialProvidersState]);

  const applyConfigReport = async (report?: SystemConfigurationReport) => {
    if (report) {
      syncDraftsFromConfig(report);
      if (onConfigUpdated) {
        onConfigUpdated(report);
      }
    } else {
      await onRevalidate();
    }
  };

  // ===== Section A Handlers (OpenRouter) =====
  const handleSaveOpenRouterKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = apiKeyInput.trim();
    if (!clean) {
      setKeyMessage({
        kind: 'err',
        text: 'Enter an OpenRouter API key. An empty field will never overwrite your existing key.',
      });
      return;
    }
    setSavingKey(true);
    setKeyMessage(null);
    try {
      const res = await configureOpenRouterApiKey(clean);
      setApiKeyInput('');
      setConfirmClearOrKey(false);
      if (res.report) {
        await applyConfigReport(res.report);
      } else {
        await onRevalidate();
      }
      await loadProviders();
      onKeyConfigured?.();
      setKeyMessage({
        kind: 'ok',
        text: res.message || 'OpenRouter API key saved securely on backend.',
      });
    } catch (err) {
      setKeyMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save OpenRouter API key.',
      });
    } finally {
      setSavingKey(false);
    }
  };

  const handleClearOpenRouterKey = async () => {
    setSavingKey(true);
    setKeyMessage(null);
    try {
      const res = await clearOpenRouterApiKey();
      setApiKeyInput('');
      setConfirmClearOrKey(false);
      setOpenRouterTestResult(null);
      await applyConfigReport(res.report);
      await loadProviders();
      onKeyConfigured?.();
      setKeyMessage({ kind: 'ok', text: res.message });
    } catch (err) {
      setKeyMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to clear OpenRouter API key.',
      });
    } finally {
      setSavingKey(false);
    }
  };

  const handleTestOpenRouter = async () => {
    setTestingOpenRouter(true);
    setKeyMessage(null);
    try {
      const draft = apiKeyInput.trim() || undefined;
      const res = await testOpenRouterConnection(draft);
      setOpenRouterTestResult(res.result);
      if (res.state) setProvidersState(res.state);
      setKeyMessage({
        kind: res.ok ? 'ok' : 'err',
        text: `${res.result.message} (${res.result.latencyMs}ms)`,
      });
    } catch (err) {
      setKeyMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'OpenRouter connection test failed.',
      });
    } finally {
      setTestingOpenRouter(false);
    }
  };

  // ===== Section C Handlers (Models & Spending) =====
  const handleSaveModelsBudget = async (e: React.FormEvent) => {
    e.preventDefault();
    setBudgetMessage(null);
    const parsedUsd = Number(usdBudgetDraft.trim());
    const parsedCalls = Number(maxCallsDraft.trim());
    if (!Number.isFinite(parsedUsd) || parsedUsd < 0 || parsedUsd > 100) {
      setBudgetMessage({
        kind: 'err',
        text: 'Spending ceiling must be a number between $0.00 and $100.00.',
      });
      return;
    }
    if (!Number.isInteger(parsedCalls) || parsedCalls < 1 || parsedCalls > 50) {
      setBudgetMessage({
        kind: 'err',
        text: 'Model-call budget must be a whole number between 1 and 50.',
      });
      return;
    }

    setSavingBudget(true);
    try {
      const res = await saveModelsBudgetSettings({
        freeOnly: freeOnlyPref,
        maxUsdBudgetPerRun: parsedUsd,
        maxModelCallsPerRun: parsedCalls,
        defaultModel: defaultModelDraft.trim() || 'auto',
      });
      await applyConfigReport(res.report);
      setBudgetMessage({ kind: 'ok', text: res.message });
    } catch (err) {
      setBudgetMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save model and spending limits.',
      });
    } finally {
      setSavingBudget(false);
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

  // ===== Section D Handlers (Execution & Security) =====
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
      setTokenFeedback(
        copied
          ? {
              kind: 'ok',
              text: 'Token copied directly to clipboard. It was not stored in browser state.',
            }
          : {
              kind: 'warn',
              text: 'Clipboard blocked in this view. Read TERMINAL_ACCESS_TOKEN directly from your local .env file.',
            }
      );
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
      setTokenFeedback(
        copied
          ? {
              kind: 'ok',
              text: 'New 64-char token generated on backend, saved to .env, and copied to clipboard.',
            }
          : {
              kind: 'warn',
              text: 'New token saved to local .env, but clipboard access was blocked.',
            }
      );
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
        text: 'Enter a competition hostname or public IP without slashes.',
      });
      return;
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setTargetsMessage({ kind: 'err', text: 'Port must be an integer between 1 and 65535.' });
      return;
    }
    const raw =
      newTargetProtocol === 'udp' ? `udp://${cleanHost}:${portNum}` : `${cleanHost}:${portNum}`;
    if (
      targetsDraft.some(
        (t) => t.protocol === newTargetProtocol && t.host === cleanHost && t.port === portNum
      )
    ) {
      setTargetsMessage({ kind: 'err', text: `Target ${raw} is already in the allowlist.` });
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
            : `Saved ${res.allowedTargets.length} validated target(s).`,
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

  const handleTestExecutionHost = async () => {
    setTestingExecHost(true);
    setExecHostMessage(null);
    try {
      const res = await testExecutionService(execUrlDraft || undefined, execTokenDraft || undefined);
      if (res.report) {
        await applyConfigReport(res.report);
      } else {
        await onRevalidate();
      }
      setExecHostMessage({
        kind: res.ok ? 'ok' : 'err',
        text: res.ok
          ? `Verified connection to ${res.executionHost.driverDisplayName} on ${res.executionHost.runtimeOs} (${res.executionHost.latencyMs ?? 0}ms).`
          : `Connection test reported: ${res.executionHost.state} — ${res.executionHost.statusDetail}`,
      });
    } catch (err) {
      setExecHostMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Execution host connection test failed.',
      });
    } finally {
      setTestingExecHost(false);
    }
  };

  const handleSaveExecutionHost = async () => {
    setSavingExecHost(true);
    setExecHostMessage(null);
    try {
      const res = await saveExecutionServiceConfig(execUrlDraft, execTokenDraft || undefined);
      setExecTokenDraft('');
      await applyConfigReport(res.report);
      setExecHostMessage({
        kind: 'ok',
        text: execUrlDraft
          ? 'Saved execution service configuration. Running connection test...'
          : 'Cleared EXECUTION_SERVICE_URL. Falling back to local preview sandbox.',
      });
      if (execUrlDraft) {
        await handleTestExecutionHost();
      }
    } catch (err) {
      setExecHostMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save execution service configuration.',
      });
    } finally {
      setSavingExecHost(false);
    }
  };

  // ===== Section E Handlers (General Preferences) =====
  const updateUiPref = <K extends keyof UiPreferences>(key: K, value: UiPreferences[K]) => {
    const next = { ...uiPreferences, [key]: value };
    onUiPreferencesChange?.(next);
    setGeneralFeedback('Preference updated.');
  };

  const jumpToSection = (id: string) => {
    setActiveSectionId(id);
    if (typeof document !== 'undefined') {
      document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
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

  const openRouterKeyVar = config.variables.find((v) => v.key === 'OPENROUTER_API_KEY');
  const openRouterKeyConfigured = Boolean(openRouterKeyVar?.hasValue);
  const hostEnv = config.hostEnvironment;
  const isolation = config.isolation;
  const toolsSummary = config.toolsSummary;
  const terminalSecurity = config.terminalSecurity;
  const executionHost: ExecutionHostReport | undefined = config.executionHost;
  const execState: ExecutionConnectionState = executionHost?.state ?? 'PREVIEW_FALLBACK';
  const execStateTextClass: Record<ExecutionConnectionState, string> = {
    CONNECTED: 'text-emerald-300',
    DISCONNECTED: 'text-red-300',
    AUTHENTICATION_FAILED: 'text-red-300',
    EXECUTION_UNAVAILABLE: 'text-amber-300',
    PREVIEW_FALLBACK: 'text-slate-300',
  };

  const visibleTools =
    toolFilterTab === 'installed'
      ? (toolsSummary?.installed ?? [])
      : toolFilterTab === 'missing'
        ? (toolsSummary?.missing ?? [])
        : (toolsSummary?.disabled ?? []);
  const execToolsSummary = executionHost?.toolsSummary;
  const visibleExecTools =
    execToolFilterTab === 'installed'
      ? (execToolsSummary?.installed ?? [])
      : execToolFilterTab === 'missing'
        ? (execToolsSummary?.missing ?? [])
        : (execToolsSummary?.disabled ?? []);

  const allCatalogueModels = modelsCatalogue?.models ?? [];
  const displayedModels = modelFilterFreeOnly
    ? allCatalogueModels.filter((m) => classifyModelPricing(m).kind === 'verified_free')
    : allCatalogueModels;
  const verifiedFreeCount = allCatalogueModels.filter(
    (m) => classifyModelPricing(m).kind === 'verified_free'
  ).length;
  const unpricedCount = allCatalogueModels.filter(
    (m) => classifyModelPricing(m).kind === 'unpriced'
  ).length;

  return (
    <div className="space-y-6">
      {/* Header & Summary */}
      <section className="rounded-xl border border-white/10 bg-[#0b1120]/90 p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <Settings2 className="h-5 w-5 text-cyan-300" />
              <h1 className="font-display text-xl font-semibold text-white">
                Environment &amp; Terminal Settings
              </h1>
            </div>
            <p className="mt-1 max-w-3xl text-sm text-slate-400">
              Manage B345T 44 Assistant OpenRouter credentials separately from the CTF Agent&apos;s native OpenCode CLI provider configuration, set Assistant model limits, and review execution safety.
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

        <dl className="mt-5 grid grid-cols-2 gap-4 border-t border-white/10 pt-5 sm:grid-cols-4">
          <div>
            <dt className="text-xs text-slate-400">Configuration Health</dt>
            <dd className="mt-1 flex items-center gap-1.5 text-sm font-medium">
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
            </dd>
          </div>

          <div>
            <dt className="text-xs text-slate-400">Active Driver</dt>
            <dd className="mt-1 font-mono text-sm font-medium text-cyan-300">
              {config.activeTerminalBackend}
            </dd>
            <dd className="mt-0.5 font-mono text-[11px] text-slate-400">Exec: {execState}</dd>
          </div>

          <div>
            <dt className="text-xs text-slate-400">Spending Mode</dt>
            <dd className="mt-1 text-sm font-medium tabular-nums text-slate-100">
              {freeOnlyPref ? 'Free-Only' : 'Paid Enabled'} · ${Number(usdBudgetDraft || 0).toFixed(2)} cap
            </dd>
          </div>

          <div>
            <dt className="text-xs text-slate-400">Secret Storage</dt>
            <dd className="mt-1 text-sm font-medium text-slate-200">
              {config.envFilePresent ? 'Backend .env' : 'Memory / Env Vars'} ·{' '}
              {config.securityInvariants.envGitIgnored ? 'Git-ignored' : 'Check .gitignore'}
            </dd>
          </div>
        </dl>

        {/* Section jump navigation */}
        <nav
          aria-label="Settings sections"
          className="mt-5 flex items-center gap-6 overflow-x-auto border-t border-white/10 pt-3"
        >
          {SECTION_LINKS.map((link) => (
            <button
              key={link.id}
              type="button"
              onClick={() => jumpToSection(link.id)}
              className={`border-b-2 pb-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                activeSectionId === link.id
                  ? 'border-cyan-400 text-cyan-200'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {link.label}
            </button>
          ))}
        </nav>
      </section>

      {/* Diagnostics Banner */}
      {config.diagnostics.length > 0 ? (
        <section className="rounded-xl border border-white/10 bg-[#0b1120]/90 p-5">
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

      <AssistantSettingsCard />

      {/* ===== A. B345T 44 Assistant — OpenRouter Configuration ===== */}
      <section
        id="settings-openrouter"
        className="scroll-mt-20 rounded-xl border border-white/10 bg-[#0b1120]/90 p-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-cyan-300" />
            <h2 className="font-display text-base font-semibold text-white">
              A. B345T 44 Assistant — OpenRouter Configuration
            </h2>
          </div>
          <span
            className={`font-mono text-xs font-medium ${
              openRouterKeyConfigured ? 'text-emerald-300' : 'text-amber-300'
            }`}
          >
            {openRouterKeyConfigured
              ? 'OPENROUTER_API_KEY: Configured · Hidden'
              : 'OPENROUTER_API_KEY: Not configured'}
          </span>
        </div>

        <p className="mt-2.5 text-xs leading-relaxed text-slate-400">
          Configures <strong className="text-slate-200">only</strong> the B345T 44 Assistant (independent of the CTF Agent / OpenCode CLI). The CTF Agent uses OpenCode&apos;s own native provider configuration and never reads or falls back to this key. Saved keys are masked, never returned to the browser, never stored in{' '}
          <code className="font-mono text-slate-300">localStorage</code>, and never overwritten by an empty field.
        </p>

        <form onSubmit={(e) => void handleSaveOpenRouterKey(e)} className="mt-4 space-y-3">
          <div>
            <label
              htmlFor="openrouter-api-key-input"
              className="mb-1 block font-mono text-[11px] font-semibold text-slate-200"
            >
              OPENROUTER_API_KEY (Write-Only)
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="openrouter-api-key-input"
                type="password"
                autoComplete="off"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder={
                  openRouterKeyConfigured
                    ? 'Enter new key to replace existing saved key...'
                    : 'sk-or-v1-...'
                }
                maxLength={300}
                aria-label="OpenRouter API Key"
                className="flex-1 rounded-lg border border-white/10 bg-slate-950/90 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/60 focus:outline-none"
              />
              <button
                type="submit"
                disabled={savingKey || !apiKeyInput.trim()}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-cyan-400 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{savingKey ? 'Saving...' : openRouterKeyConfigured ? 'Replace Key' : 'Save Key'}</span>
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleTestOpenRouter()}
                disabled={testingOpenRouter || savingKey}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-100 transition-colors hover:border-cyan-400/50 hover:bg-white/10 disabled:opacity-50"
              >
                <Wifi className="h-3.5 w-3.5 text-cyan-300" />
                <span>{testingOpenRouter ? 'Testing...' : 'Test Connection'}</span>
              </button>

              {openRouterKeyConfigured ? (
                confirmClearOrKey ? (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleClearOpenRouterKey()}
                      disabled={savingKey}
                      className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50"
                    >
                      Confirm Clear Key
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClearOrKey(false)}
                      className="rounded-lg border border-white/15 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-white/5"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmClearOrKey(true)}
                    disabled={savingKey}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-red-400/30 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-200 hover:bg-red-500/20 disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Clear Saved Key</span>
                  </button>
                )
              ) : null}
            </div>

            <span className="text-[11px] text-slate-400">
              Routing:{' '}
              <strong className="text-slate-200">
                {freeOnlyPref ? 'Free-First (Free-Only Enforced)' : 'Free-First (Paid Permitted)'}
              </strong>{' '}
              · Default: <code className="font-mono text-slate-300">{defaultModelDraft}</code>
            </span>
          </div>
        </form>

        {openRouterTestResult ? (
          <div className="mt-3 rounded-lg border border-white/10 bg-slate-950/60 px-3.5 py-2.5 text-xs text-slate-300">
            <span className="font-medium text-slate-100">Last Connection Test:</span>{' '}
            <span className={openRouterTestResult.ok ? 'text-emerald-300' : 'text-amber-300'}>
              {openRouterTestResult.status}
            </span>{' '}
            — {openRouterTestResult.message} ({openRouterTestResult.latencyMs}ms)
            {openRouterTestResult.discoveredModelsCount !== undefined
              ? ` · ${openRouterTestResult.discoveredModelsCount} models discovered`
              : ''}
          </div>
        ) : null}

        {keyMessage ? (
          <p className={`mt-2.5 text-xs ${keyMessage.kind === 'ok' ? 'text-emerald-300' : 'text-red-300'}`}>
            {keyMessage.text}
          </p>
        ) : null}
      </section>

      {/* ===== B. CTF Agent Native OpenCode Config & Runtime Status ===== */}
      <div id="settings-runtime" className="scroll-mt-20 space-y-6">
        <OpenCodeNativeConfigCard />
        <IntegrationStatusCard />
      </div>

      {/* ===== C. Model & Spending Settings ===== */}
      <section
        id="settings-models"
        className="scroll-mt-20 space-y-6 rounded-xl border border-white/10 bg-[#0b1120]/90 p-6"
      >
        <div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
            <div className="flex items-center gap-2">
              <DollarSign className="h-4 w-4 text-cyan-300" />
              <h2 className="font-display text-base font-semibold text-white">
                C. Model &amp; Spending Settings
              </h2>
            </div>
            <span className="font-mono text-xs text-slate-400 tabular-nums">
              {verifiedFreeCount} verified free · {unpricedCount} unpriced
            </span>
          </div>

          <form onSubmit={(e) => void handleSaveModelsBudget(e)} className="mt-4 space-y-4">
            <div className="flex items-center justify-between rounded-lg border border-white/10 bg-slate-950/60 p-3.5">
              <div>
                <span className="text-xs font-semibold text-slate-100">
                  Free-Only Execution Mode
                </span>
                <p className="text-[11px] text-slate-400">
                  Restricts autonomous routing to verified zero-cost models (sets{' '}
                  <code className="font-mono text-slate-300">ALLOW_PAID_MODEL_EXECUTION=false</code>).
                </p>
              </div>
              <label className="relative inline-flex cursor-pointer items-center">
                <input
                  type="checkbox"
                  checked={freeOnlyPref}
                  onChange={(e) => setFreeOnlyPref(e.target.checked)}
                  aria-label="Enable Free-Only execution mode"
                  className="peer sr-only"
                />
                <div className="peer h-5 w-9 rounded-full bg-slate-800 after:absolute after:top-[2px] after:left-[2px] after:h-4 after:w-4 after:rounded-full after:bg-white after:transition-all after:content-[''] peer-checked:bg-emerald-500 peer-checked:after:translate-x-full peer-focus:outline-none" />
              </label>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div>
                <label
                  htmlFor="max-usd-budget"
                  className="block font-mono text-[11px] font-semibold text-slate-200"
                >
                  MAX_USD_BUDGET_PER_RUN (USD)
                </label>
                <input
                  id="max-usd-budget"
                  type="number"
                  min={0}
                  max={100}
                  step="0.01"
                  value={usdBudgetDraft}
                  onChange={(e) => setUsdBudgetDraft(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs tabular-nums text-slate-100 focus:border-cyan-400/50 focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  $0.00 enforces strict zero-spend execution. Range: $0–$100.
                </p>
              </div>

              <div>
                <label
                  htmlFor="max-model-calls"
                  className="block font-mono text-[11px] font-semibold text-slate-200"
                >
                  MAX_MODEL_CALLS_PER_RUN
                </label>
                <input
                  id="max-model-calls"
                  type="number"
                  min={1}
                  max={50}
                  step={1}
                  value={maxCallsDraft}
                  onChange={(e) => setMaxCallsDraft(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs tabular-nums text-slate-100 focus:border-cyan-400/50 focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Maximum AI requests per autonomous run (1–50).
                </p>
              </div>

              <div>
                <label
                  htmlFor="default-model-routing"
                  className="block font-mono text-[11px] font-semibold text-slate-200"
                >
                  OPENROUTER_DEFAULT_MODEL
                </label>
                <input
                  id="default-model-routing"
                  type="text"
                  value={defaultModelDraft}
                  onChange={(e) => setDefaultModelDraft(e.target.value)}
                  placeholder="auto"
                  className="mt-1 w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-cyan-400/50 focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Use <code className="font-mono text-slate-400">auto</code> for intelligent free-first routing.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-slate-500">
                Models with undocumented pricing are never classified as Verified Free.
              </span>
              <button
                type="submit"
                disabled={savingBudget}
                className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{savingBudget ? 'Saving...' : 'Save Model & Budget Limits'}</span>
              </button>
            </div>

            {budgetMessage ? (
              <p
                className={`text-xs ${
                  budgetMessage.kind === 'ok' ? 'text-emerald-300' : 'text-red-300'
                }`}
              >
                {budgetMessage.text}
              </p>
            ) : null}
          </form>
        </div>

        {/* Live Model Registry Display */}
        <div className="border-t border-white/10 pt-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-display text-sm font-semibold text-white">
                Available Model Registry ({displayedModels.length})
              </h3>
              <p className="mt-0.5 text-[11px] text-slate-400">
                Live pricing classification strictly separates documented zero-cost models from paid and unpriced entries.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-1.5 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={modelFilterFreeOnly}
                  onChange={(e) => setModelFilterFreeOnly(e.target.checked)}
                />
                <span>Verified free only</span>
              </label>
              {onRefreshModels ? (
                <button
                  type="button"
                  onClick={onRefreshModels}
                  disabled={refreshingModels || loadingModels}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-cyan-400/40 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${refreshingModels ? 'animate-spin' : ''}`} />
                  <span>{refreshingModels ? 'Refreshing...' : 'Refresh Registry'}</span>
                </button>
              ) : null}
            </div>
          </div>

          {loadingModels && allCatalogueModels.length === 0 ? (
            <div className="mt-3 h-24 animate-pulse rounded-lg border border-white/5 bg-slate-950/60" />
          ) : displayedModels.length === 0 ? (
            <p className="mt-3 rounded-lg border border-white/5 bg-slate-950/50 px-4 py-3 text-xs text-slate-400">
              No models match the active filter. Configure an OpenRouter key or custom provider and click Refresh Registry.
            </p>
          ) : (
            <div className="mt-3 max-h-72 overflow-auto rounded-lg border border-white/10">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="sticky top-0 bg-slate-950 text-slate-400">
                  <tr className="border-b border-white/10">
                    <th className="px-4 py-2.5 font-medium">Model</th>
                    <th className="px-3 py-2.5 font-medium">Provider</th>
                    <th className="px-3 py-2.5 font-medium">Pricing Status</th>
                    <th className="px-4 py-2.5 text-right font-medium">Input / Output</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5 bg-slate-950/40">
                  {displayedModels.slice(0, 40).map((model) => {
                    const pricing = classifyModelPricing(model);
                    return (
                      <tr key={`${model.providerId}:${model.id}`}>
                        <td className="px-4 py-2.5">
                          <div className="font-medium text-slate-100">{model.displayName}</div>
                          <div className="font-mono text-[11px] text-slate-500">{model.id}</div>
                        </td>
                        <td className="px-3 py-2.5 font-mono text-[11px] text-slate-400">
                          {model.providerId}
                        </td>
                        <td className={`px-3 py-2.5 font-medium ${pricing.textClass}`}>
                          {pricing.label}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-[11px] tabular-nums text-slate-400">
                          {pricing.priceText}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Visual Model Provider Configuration (preserved) */}
        <div className="border-t border-white/10 pt-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <Server className="h-4 w-4 text-cyan-300" />
                <h3 className="font-display text-sm font-semibold text-white">
                  Model Provider Configuration
                </h3>
                <span className="font-mono text-[11px] text-slate-500">MODEL_PROVIDER_CONFIG</span>
              </div>
              <p className="mt-1 text-xs text-slate-400">
                Visually manage OpenRouter and custom OpenAI-compatible or local Ollama providers without raw JSON editing.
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
                className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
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

          {providerForm ? (
            <form
              onSubmit={(e) => void handleSaveProviderForm(e)}
              className="mt-4 space-y-4 rounded-xl border border-cyan-400/30 bg-slate-950/80 p-5"
            >
              <div className="flex items-center justify-between border-b border-white/10 pb-3">
                <h4 className="font-display text-sm font-semibold text-white">
                  {providerForm.mode === 'create'
                    ? 'Add Custom Model Provider'
                    : `Edit Provider: ${providerForm.name}`}
                </h4>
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
                        setProviderForm((prev) =>
                          prev ? { ...prev, baseUrl: e.target.value } : null
                        )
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
                    API Credential (backend .env only)
                  </label>
                  <input
                    type="password"
                    autoComplete="off"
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
                            prev
                              ? { ...prev, clearApiKey: e.target.checked, apiKeyInput: '' }
                              : null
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
                          placeholder="model-id"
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
                    Confirm overwriting existing configuration for{' '}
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
                  disabled={
                    savingProvider || (providerForm.mode === 'edit' && !providerForm.confirmOverwrite)
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{savingProvider ? 'Saving...' : 'Save Provider'}</span>
                </button>
              </div>
            </form>
          ) : null}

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
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-display text-sm font-semibold text-white">
                          {provider.name}
                        </span>
                        <span className="font-mono text-slate-500">{provider.id}</span>
                        <span className="text-slate-400">· {PROVIDER_KIND_LABEL[provider.kind]}</span>
                        <span className={`font-medium ${statusStyle.textClass}`}>
                          · {statusStyle.label}
                        </span>
                      </div>

                      <p className="mt-1 text-xs text-slate-300">{provider.statusDetail}</p>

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
                            Last test: {provider.lastTestOk ? 'Passed' : 'Failed'}
                            {provider.lastTestLatencyMs !== undefined
                              ? ` (${provider.lastTestLatencyMs}ms)`
                              : ''}
                          </span>
                        ) : null}
                      </div>

                      {provider.models.length > 0 ? (
                        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-slate-400">
                          {provider.models.map((m) => (
                            <span
                              key={m.id}
                              className={m.enabled ? 'text-cyan-200/90' : 'text-slate-600'}
                            >
                              {m.id} ({m.tier})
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
                        <Wifi className="h-3.5 w-3.5" />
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
        </div>
      </section>

      {/* ===== D. Execution Settings & Security ===== */}
      <div id="settings-execution" className="scroll-mt-20 space-y-6">
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Terminal Security Configuration */}
          <section className="rounded-xl border border-white/10 bg-[#0b1120]/90 p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-cyan-300" />
                <h2 className="font-display text-base font-semibold text-white">
                  Terminal Security Configuration
                </h2>
              </div>
              <span className="font-mono text-[11px] text-emerald-300">AI Exec Disabled</span>
            </div>

            <div className="mt-4 rounded-lg border border-white/10 bg-slate-950/55 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-mono text-xs font-semibold text-slate-100">
                    TERMINAL_ACCESS_TOKEN
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-400">
                    Stored on backend only. Copy sends straight to clipboard without saving in browser state.
                  </p>
                </div>
                <span
                  className={`font-mono text-[11px] font-medium ${
                    terminalSecurity?.tokenConfigured ? 'text-emerald-300' : 'text-amber-300'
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
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-100 hover:border-cyan-400/50 hover:bg-white/10 disabled:opacity-50"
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
                    className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/35 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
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

            <div className="mt-4 rounded-lg border border-white/10 bg-slate-950/55 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-mono text-xs font-semibold text-slate-100">
                  TERMINAL_ALLOWED_TARGETS
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  Network: {terminalSecurity?.networkMode ?? 'offline'}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-400">
                Explicit competition allowlist (<code className="font-mono text-slate-300">[tcp://|udp://]host:port</code>). Filesystem stays confined to{' '}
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
                  className="rounded-lg border border-white/10 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100"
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
                  className="min-w-[140px] flex-1 rounded-lg border border-white/10 bg-slate-950 px-3 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-600"
                />
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={newTargetPort}
                  onChange={(e) => setNewTargetPort(e.target.value)}
                  placeholder="Port"
                  aria-label="Target port"
                  className="w-24 rounded-lg border border-white/10 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100"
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
                  No endpoints allowlisted. External terminal networking stays blocked.
                </p>
              )}

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/5 pt-3">
                <span className="text-[11px] text-slate-500">
                  Private IPs, loopback, metadata hosts, and wildcards are rejected.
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

          {/* Cloud Shell & Linux Execution Environment */}
          <section className="rounded-xl border border-white/10 bg-[#0b1120]/90 p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
              <div className="flex items-center gap-2">
                <TerminalSquare className="h-4 w-4 text-cyan-300" />
                <h2 className="font-display text-base font-semibold text-white">
                  Cloud Shell &amp; Linux Execution Environment
                </h2>
              </div>
              <button
                type="button"
                onClick={() => void onRevalidate()}
                disabled={validating}
                className="inline-flex items-center gap-1 rounded-md border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:border-cyan-400/50 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 text-cyan-300 ${validating ? 'animate-spin' : ''}`} />
                <span>{validating ? 'Probing...' : 'Probe Host'}</span>
              </button>
            </div>

            <p className="mt-3 text-xs text-slate-300">
              <span className="font-semibold text-cyan-200">Application Host:</span> {hostEnv.details}
            </p>

            <dl className="mt-3 grid grid-cols-2 gap-2.5 text-xs">
              <div className="rounded-lg border border-white/5 bg-slate-950/60 p-2.5">
                <dt className="text-slate-400">App Host Platform</dt>
                <dd className="mt-0.5 font-mono text-slate-100">
                  {hostEnv.platform} ({hostEnv.arch})
                </dd>
              </div>
              <div className="rounded-lg border border-white/5 bg-slate-950/60 p-2.5">
                <dt className="text-slate-400">App Host OS</dt>
                <dd className="mt-0.5 truncate font-mono text-slate-100" title={hostEnv.osRelease}>
                  {hostEnv.osRelease}
                </dd>
              </div>
              <div className="rounded-lg border border-white/5 bg-slate-950/60 p-2.5">
                <dt className="text-slate-400">Active Driver</dt>
                <dd className="mt-0.5 font-mono text-cyan-300">{config.activeTerminalBackend}</dd>
              </div>
              <div className="rounded-lg border border-white/5 bg-slate-950/60 p-2.5">
                <dt className="text-slate-400">Node.js</dt>
                <dd className="mt-0.5 font-mono text-slate-100">{config.nodeVersion}</dd>
              </div>
              <div className="col-span-2 rounded-lg border border-white/5 bg-slate-950/60 p-2.5">
                <dt className="text-slate-400">Workspace Root (DATA_DIR/workspaces)</dt>
                <dd className="mt-0.5 break-all font-mono text-[11px] text-slate-100">
                  {config.workspaceRoot}
                </dd>
              </div>
            </dl>

            <div className="mt-4 rounded-lg border border-white/10 bg-slate-950/60 p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-200">
                  Process Execution &amp; Isolation Status
                </span>
                <span
                  className={`font-mono text-[11px] ${
                    isolation.osSandboxed
                      ? 'text-emerald-300'
                      : isolation.level === 'workspace-confined-process'
                        ? 'text-amber-200'
                        : 'text-cyan-200'
                  }`}
                >
                  {isolation.osSandboxed
                    ? 'OS Container Sandbox'
                    : isolation.level === 'workspace-confined-process'
                      ? 'Workspace Confined'
                      : 'Virtual Sandbox'}
                </span>
              </div>
              <p className="mt-2 leading-relaxed text-slate-300">{isolation.summary}</p>
            </div>

            <div className="mt-4 border-t border-white/10 pt-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
                  <Cpu className="h-3.5 w-3.5 text-cyan-300" />
                  <span>Lightweight CTF Tools</span>
                </span>
                {toolsSummary ? (
                  <span className="font-mono text-[11px] tabular-nums">
                    {toolsSummary.installedCount} installed · {toolsSummary.missingCount} missing ·{' '}
                    {toolsSummary.disabledCount} disabled
                  </span>
                ) : null}
              </div>

              {toolsSummary ? (
                <>
                  <div className="mb-2 flex flex-wrap gap-1.5">
                    {(
                      [
                        { key: 'installed', label: `Installed (${toolsSummary.installedCount})` },
                        { key: 'missing', label: `Missing (${toolsSummary.missingCount})` },
                        { key: 'disabled', label: `Disabled (${toolsSummary.disabledCount})` },
                      ] as const
                    ).map((tab) => (
                      <button
                        key={tab.key}
                        type="button"
                        onClick={() => setToolFilterTab(tab.key)}
                        className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          toolFilterTab === tab.key
                            ? 'border-cyan-400/45 bg-cyan-500/15 text-cyan-200'
                            : 'border-white/10 bg-slate-950/60 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px]">
                    {visibleTools.map((tool) => (
                      <span
                        key={tool.name}
                        title={`${tool.category}: ${tool.availabilityNote}`}
                        className={
                          toolFilterTab === 'installed'
                            ? 'text-emerald-300'
                            : toolFilterTab === 'missing'
                              ? 'text-amber-300'
                              : 'text-slate-500'
                        }
                      >
                        {tool.name}
                      </span>
                    ))}
                  </div>
                </>
              ) : null}
            </div>
          </section>
        </div>

        {/* Linux Execution Service (Execution Host) */}
        <section className="rounded-xl border border-white/10 bg-[#0b1120]/90 p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
            <div className="flex items-center gap-2">
              <Server className="h-4 w-4 text-cyan-300" />
              <h2 className="font-display text-base font-semibold text-white">
                Linux Execution Service (Execution Host)
              </h2>
            </div>
            <span className={`inline-flex items-center gap-1.5 font-mono text-xs font-medium ${execStateTextClass[execState]}`}>
              <Radio className="h-3.5 w-3.5" />
              <span>{execState}</span>
            </span>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-3 rounded-lg border border-white/10 bg-slate-950/55 p-4 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-mono text-[11px] font-medium text-slate-300">
                EXECUTION_SERVICE_URL
              </label>
              <input
                type="url"
                value={execUrlDraft}
                onChange={(e) => setExecUrlDraft(e.target.value)}
                placeholder="https://picoctf-exec-service-xyz.a.run.app"
                aria-label="Execution Service URL"
                className="w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/50 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block font-mono text-[11px] font-medium text-slate-300">
                EXECUTION_SERVICE_TOKEN (Write-Only)
              </label>
              <input
                type="password"
                autoComplete="off"
                value={execTokenDraft}
                onChange={(e) => setExecTokenDraft(e.target.value)}
                placeholder="Leave blank to keep existing or use Cloud Run IAM"
                aria-label="Execution Service Token"
                className="w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/50 focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 sm:col-span-2">
              <span className="text-[11px] text-slate-400">
                {executionHost?.statusDetail || 'Requires authenticated health check and test execution.'}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleTestExecutionHost()}
                  disabled={testingExecHost || savingExecHost}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-100 hover:border-cyan-400/50 disabled:opacity-50"
                >
                  <Wifi className="h-3.5 w-3.5 text-cyan-300" />
                  <span>{testingExecHost ? 'Testing...' : 'Test Connection'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveExecutionHost()}
                  disabled={savingExecHost || testingExecHost}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{savingExecHost ? 'Saving...' : 'Save & Verify'}</span>
                </button>
              </div>
            </div>

            {execHostMessage ? (
              <p
                className={`text-xs sm:col-span-2 ${
                  execHostMessage.kind === 'ok' ? 'text-emerald-300' : 'text-red-300'
                }`}
              >
                {execHostMessage.text}
              </p>
            ) : null}
          </div>

          {execToolsSummary ? (
            <div className="mt-4 border-t border-white/10 pt-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                <span className="font-medium text-slate-200">
                  Execution Host Approved Tool Availability
                </span>
                <span className="font-mono text-[11px] tabular-nums">
                  {execToolsSummary.installedCount} installed · {execToolsSummary.missingCount} missing ·{' '}
                  {execToolsSummary.disabledCount} disabled
                </span>
              </div>
              <div className="mb-2 flex flex-wrap gap-1.5">
                {(
                  [
                    { key: 'installed', label: `Installed (${execToolsSummary.installedCount})` },
                    { key: 'missing', label: `Missing (${execToolsSummary.missingCount})` },
                    { key: 'disabled', label: `Disabled (${execToolsSummary.disabledCount})` },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    onClick={() => setExecToolFilterTab(tab.key)}
                    className={`rounded-md border px-2.5 py-1 text-[11px] font-medium ${
                      execToolFilterTab === tab.key
                        ? 'border-cyan-400/45 bg-cyan-500/15 text-cyan-200'
                        : 'border-white/10 bg-slate-950/60 text-slate-400'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px]">
                {visibleExecTools.map((tool) => (
                  <span
                    key={tool.name}
                    className={
                      execToolFilterTab === 'installed'
                        ? 'text-emerald-300'
                        : execToolFilterTab === 'missing'
                          ? 'text-amber-300'
                          : 'text-slate-500'
                    }
                  >
                    {tool.name}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </section>

        {/* Security & Educational Invariants + Environment Matrix */}
        <section className="rounded-xl border border-white/10 bg-[#0b1120]/90 p-6">
          <div className="flex items-center gap-2 border-b border-white/10 pb-3">
            <ShieldCheck className="h-4 w-4 text-emerald-400" />
            <h2 className="font-display text-base font-semibold text-white">
              Security Invariants &amp; Environment Matrix
            </h2>
          </div>

          <ul className="mt-3 grid grid-cols-1 gap-x-8 gap-y-1.5 text-xs md:grid-cols-2">
            {[
              {
                label: 'Secrets excluded from browser responses',
                ok: !config.securityInvariants.secretsExposedToFrontend,
              },
              {
                label: '.env excluded from Git (.gitignore verified)',
                ok: config.securityInvariants.envGitIgnored,
              },
              {
                label: 'External terminal networking offline by default',
                ok: config.securityInvariants.externalNetworkDisabledByDefault,
              },
              {
                label: 'Paid AI models disabled by default',
                ok: config.securityInvariants.paidModelsDisabledByDefault,
              },
              {
                label: 'Autonomous AI shell execution disabled',
                ok: config.securityInvariants.aiCommandExecutionDisabled,
              },
              {
                label: 'Explicit user approval required for file proposals',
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

          <div className="mt-5 overflow-x-auto rounded-lg border border-white/10">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-white/10 bg-slate-950 text-slate-400">
                  <th className="px-4 py-2.5 font-medium">Variable</th>
                  <th className="px-3 py-2.5 font-medium">Category</th>
                  <th className="px-3 py-2.5 font-medium">Status</th>
                  <th className="px-3 py-2.5 font-medium">Value / Mask</th>
                  <th className="px-4 py-2.5 font-medium">Notes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 bg-slate-950/35">
                {config.variables.map((item) => {
                  const statusInfo = STATUS_BADGE[item.status];
                  return (
                    <tr key={item.key}>
                      <td className="px-4 py-2.5 align-top">
                        <div className="flex items-center gap-1.5 font-mono font-semibold text-slate-100 whitespace-nowrap">
                          {item.isSecret ? <Lock className="h-3 w-3 text-slate-400" /> : null}
                          <span>{item.key}</span>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top text-slate-400 whitespace-nowrap">
                        {CATEGORY_LABEL[item.category] ?? item.category}
                      </td>
                      <td className={`px-3 py-2.5 align-top font-medium whitespace-nowrap ${statusInfo.textClass}`}>
                        {statusInfo.label}
                      </td>
                      <td className="px-3 py-2.5 align-top font-mono text-[11px] text-slate-300">
                        {item.displayValue ? (
                          <span className="break-all">{item.displayValue}</span>
                        ) : (
                          <span className="text-slate-500">Unset</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 align-top text-slate-400">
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

      {/* ===== E. General Settings ===== */}
      <section
        id="settings-general"
        className="scroll-mt-20 rounded-xl border border-white/10 bg-[#0b1120]/90 p-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-cyan-300" />
            <h2 className="font-display text-base font-semibold text-white">
              E. General Settings
            </h2>
          </div>
          {generalFeedback ? (
            <span className="text-xs text-emerald-300">{generalFeedback}</span>
          ) : null}
        </div>

        <div className="mt-4">
          <AccountSyncCard
            uiPreferences={uiPreferences}
            onUiPreferencesChange={onUiPreferencesChange}
          />
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="rounded-lg border border-white/10 bg-slate-950/60 p-4">
            <label htmlFor="pref-theme" className="block text-xs font-semibold text-slate-100">
              Theme Preference
            </label>
            <p className="mt-0.5 text-[11px] text-slate-400">
              Adjust visual contrast across the workspace.
            </p>
            <select
              id="pref-theme"
              value={uiPreferences.theme}
              onChange={(e) => updateUiPref('theme', e.target.value as UiThemePreference)}
              className="mt-2.5 w-full rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-xs text-slate-100 focus:border-cyan-400/50 focus:outline-none"
            >
              <option value="dark">Dark (Default)</option>
              <option value="high-contrast">High Contrast</option>
              <option value="system">System Preference</option>
            </select>
          </div>

          <div className="space-y-3 rounded-lg border border-white/10 bg-slate-950/60 p-4">
            <label className="flex cursor-pointer items-center justify-between gap-3">
              <div>
                <div className="text-xs font-semibold text-slate-100">Compact Interface</div>
                <div className="text-[11px] text-slate-400">Tighter padding across views.</div>
              </div>
              <input
                type="checkbox"
                checked={uiPreferences.compactMode}
                onChange={(e) => updateUiPref('compactMode', e.target.checked)}
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-white/5 pt-3">
              <div>
                <div className="text-xs font-semibold text-slate-100">Reduce Motion</div>
                <div className="text-[11px] text-slate-400">Disable ambient transitions.</div>
              </div>
              <input
                type="checkbox"
                checked={uiPreferences.reduceMotion}
                onChange={(e) => updateUiPref('reduceMotion', e.target.checked)}
              />
            </label>
          </div>

          <div className="space-y-3 rounded-lg border border-white/10 bg-slate-950/60 p-4 sm:col-span-2">
            <label className="flex cursor-pointer items-center justify-between gap-3">
              <div>
                <div className="text-xs font-semibold text-slate-100">
                  Solve Completion Notifications
                </div>
                <div className="text-[11px] text-slate-400">
                  Display an inline notice when an autonomous solve run finishes.
                </div>
              </div>
              <input
                type="checkbox"
                checked={uiPreferences.notifyOnComplete}
                onChange={(e) => updateUiPref('notifyOnComplete', e.target.checked)}
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-white/5 pt-3">
              <div>
                <div className="text-xs font-semibold text-slate-100">
                  Expand Technical Diagnostics by Default
                </div>
                <div className="text-[11px] text-slate-400">
                  Automatically open the Technical Details drawer on completed solve results.
                </div>
              </div>
              <input
                type="checkbox"
                checked={uiPreferences.autoExpandTechnicalDetails}
                onChange={(e) => updateUiPref('autoExpandTechnicalDetails', e.target.checked)}
              />
            </label>
          </div>
        </div>

        <div className="mt-4 flex items-start gap-2 rounded-lg border border-white/10 bg-slate-950/50 p-3 text-[11px] text-slate-400">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan-300" />
          <span>
            Only non-secret display preferences are saved in your browser. API keys, OpenCode passwords, and execution tokens remain strictly server-side.
          </span>
        </div>
      </section>
    </div>
  );
}
