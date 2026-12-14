import React, { useRef, useState } from 'react';
import {
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  Cpu,
  FolderGit2,
  Loader2,
  Paperclip,
  RefreshCw,
  Search,
  ShieldCheck,
  Target,
  X,
} from 'lucide-react';
import type {
  Challenge,
  ChallengeCategory,
  ModelCapability,
  ModelsCatalogueResponse,
  PublicModelDescriptor,
} from '@shared/types';

export type ExecutionMode = 'guided' | 'agent';

export interface ComposerSubmitPayload {
  targetChallengeId: string | 'new';
  title: string;
  objective: string;
  description: string;
  instructions?: string;
  officialLinks?: string[];
  category: ChallengeCategory;
  autoDetectCategory: boolean;
  modelChoice: string;
  selectedModel?: PublicModelDescriptor | null;
  executionMode: ExecutionMode;
  files: File[];
}

interface HeroComposerProps {
  challenges: Challenge[];
  modelsCatalogue: ModelsCatalogueResponse | null;
  loadingModels: boolean;
  refreshingModels: boolean;
  modelsError: string | null;
  modelSearch: string;
  freeOnlyModels: boolean;
  modelCapabilityFilter: ModelCapability | '';
  onModelSearchChange: (value: string) => void;
  onFreeOnlyChange: (value: boolean) => void;
  onCapabilityFilterChange: (value: ModelCapability | '') => void;
  onRefreshModels: () => void;
  submitting: boolean;
  progressMessage?: string | null;
  error: string | null;
  onSubmit: (payload: ComposerSubmitPayload) => Promise<void>;
}

const CATEGORY_CHIPS: Array<{ label: string; category: ChallengeCategory }> = [
  { label: 'Web Exploitation', category: 'Web Exploitation' },
  { label: 'Cryptography', category: 'Cryptography' },
  { label: 'Forensics', category: 'Forensics' },
  { label: 'Reverse Engineering', category: 'Reverse Engineering' },
  { label: 'General Challenge', category: 'General Skills' },
];

function formatCompactSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatContextWindow(tokens?: number): string | null {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M ctx`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K ctx`;
  }
  return `${tokens} ctx`;
}

function formatUpdatedTimestamp(iso: string | null): string {
  if (!iso) return 'Not yet synced';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function HeroComposer({
  challenges,
  modelsCatalogue,
  loadingModels,
  refreshingModels,
  modelsError,
  modelSearch,
  freeOnlyModels,
  modelCapabilityFilter,
  onModelSearchChange,
  onFreeOnlyChange,
  onCapabilityFilterChange,
  onRefreshModels,
  submitting,
  progressMessage = null,
  error,
  onSubmit,
}: HeroComposerProps) {
  const [title, setTitle] = useState('');
  const [objective, setObjective] = useState('');
  const [description, setDescription] = useState('');
  const [instructions, setInstructions] = useState('');
  const [officialLinksText, setOfficialLinksText] = useState('');
  const [contextFieldsOpen, setContextFieldsOpen] = useState(false);
  const [category, setCategory] = useState<ChallengeCategory>('Cryptography');
  const [categoryManuallySelected, setCategoryManuallySelected] = useState(false);
  const [targetChallengeId, setTargetChallengeId] = useState<string>('new');
  const [modelChoice, setModelChoice] = useState<string>('auto');
  const [selectedModelCache, setSelectedModelCache] = useState<PublicModelDescriptor | null>(null);
  const [catalogueOpen, setCatalogueOpen] = useState(false);
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('guided');
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [validationError, setValidationError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const availableModels = modelsCatalogue?.models ?? [];
  const openRouterProvider = modelsCatalogue?.providers.find((p) => p.id === 'openrouter') ?? null;

  const activeSelectedModel =
    modelChoice === 'auto'
      ? null
      : availableModels.find((m) => m.id === modelChoice) ?? selectedModelCache;

  const handleAttachFiles = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    if (picked.length > 0) {
      setPendingFiles((prev) => [...prev, ...picked]);
      setValidationError(null);
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const removePendingFile = (index: number) => {
    setPendingFiles((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleChipClick = (chipCategory: ChallengeCategory) => {
    setCategory(chipCategory);
    setCategoryManuallySelected(true);
    setValidationError(null);
    if (!description.trim()) {
      setDescription(
        `Analyze an authorized ${chipCategory} challenge and inspect uploaded workspace artifacts.`
      );
    }
  };

  const handleSelectModel = (model: PublicModelDescriptor | null) => {
    if (!model) {
      setModelChoice('auto');
      setSelectedModelCache(null);
      setCatalogueOpen(false);
      return;
    }
    if (!model.enabled || model.providerConfigured === false) {
      return;
    }
    setModelChoice(model.id);
    setSelectedModelCache(model);
    setCatalogueOpen(false);
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    if (
      targetChallengeId === 'new' &&
      description.trim().length === 0 &&
      objective.trim().length === 0 &&
      pendingFiles.length === 0
    ) {
      setValidationError(
        'Please describe your CTF challenge, enter an objective, or attach a challenge file to start.'
      );
      return;
    }

    if (title.trim().length > 140) {
      setValidationError('Challenge title must be 140 characters or fewer.');
      return;
    }

    if (objective.trim().length > 300) {
      setValidationError('Challenge objective must be 300 characters or fewer.');
      return;
    }

    if (description.trim().length > 5000) {
      setValidationError('Challenge description must be 5000 characters or fewer.');
      return;
    }

    const parsedLinks = officialLinksText
      .split(/[\s,\n]+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);

    for (const rawLink of parsedLinks) {
      try {
        const parsed = new URL(rawLink);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          setValidationError('Official competition links must start with http:// or https://.');
          return;
        }
      } catch {
        setValidationError(`Invalid official link URL: ${rawLink}`);
        return;
      }
    }

    await onSubmit({
      targetChallengeId,
      title,
      objective,
      description,
      ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
      ...(parsedLinks.length > 0 ? { officialLinks: parsedLinks } : {}),
      category,
      autoDetectCategory: !categoryManuallySelected,
      modelChoice,
      selectedModel: activeSelectedModel,
      executionMode,
      files: pendingFiles,
    });
  };

  const activeError = validationError ?? error;

  return (
    <section className="relative mx-auto flex w-full max-w-4xl flex-col items-center pt-8 pb-6 text-center sm:pt-16 sm:pb-10">
      {/* Subtle Ambient Halo Behind Hero */}
      <div
        aria-hidden="true"
        className="lab-hero-aura pointer-events-none absolute top-16 left-1/2 -z-10 h-64 w-[min(46rem,92vw)] -translate-x-1/2 rounded-full bg-gradient-to-r from-cyan-500/15 via-teal-400/12 to-sky-500/15 blur-3xl"
      />

      {/* Glowing Brand Badge */}
      <div className="inline-flex items-center gap-2 rounded-full border border-cyan-400/30 bg-gradient-to-b from-cyan-400/15 to-teal-500/5 px-3.5 py-1.5 text-[11px] font-semibold tracking-[0.18em] text-cyan-200 shadow-[0_0_28px_-4px_rgba(34,211,238,0.4),inset_0_1px_0_rgba(255,255,255,0.16)]">
        <ShieldCheck className="h-3.5 w-3.5 text-cyan-300" />
        <span>PICOCTF AGENT LAB</span>
      </div>

      {/* Hero Headline */}
      <h1 className="mt-6 max-w-3xl text-balance bg-gradient-to-b from-white via-slate-100 to-slate-300 bg-clip-text font-display text-3xl font-semibold tracking-[-0.025em] text-transparent sm:text-[3.25rem] sm:leading-[1.08]">
        What challenge are we solving today?
      </h1>

      {/* Subtitle */}
      <p className="mt-4 max-w-xl text-sm leading-relaxed text-slate-400 sm:text-base">
        Specialized AI workspace orchestration, isolated Linux analysis tools, and
        human-approved workflows for authorized CTF challenges.
      </p>

      {/* Main Centered Composer with Illuminated Border */}
      <div className="mt-9 w-full rounded-[22px] bg-gradient-to-b from-cyan-400/35 via-white/10 to-teal-400/15 p-px shadow-[0_24px_80px_-24px_rgba(34,211,238,0.24)] transition-all duration-200 focus-within:from-cyan-400/60 focus-within:via-teal-400/25 focus-within:to-blue-500/25">
        <form
          onSubmit={handleFormSubmit}
          noValidate
          className="w-full rounded-[21px] bg-[#080e1c]/95 p-3.5 text-left backdrop-blur-2xl sm:p-5"
        >
          {activeError ? (
            <div
              role="alert"
              className="mb-3.5 rounded-xl border border-red-500/35 bg-red-950/45 px-3.5 py-2.5 text-xs text-red-200"
            >
              {activeError}
            </div>
          ) : null}

          {submitting && progressMessage ? (
            <div
              role="status"
              aria-live="polite"
              className="mb-3.5 flex items-center gap-2 rounded-xl border border-cyan-400/30 bg-cyan-950/35 px-3.5 py-2.5 text-xs text-cyan-100"
            >
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-cyan-300" />
              <span>{progressMessage}</span>
            </div>
          ) : null}

          {targetChallengeId === 'new' ? (
            <div className="grid grid-cols-1 gap-2 border-b border-white/[0.06] px-1.5 pb-2.5 sm:grid-cols-2 sm:gap-3">
              <input
                type="text"
                maxLength={140}
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  setValidationError(null);
                }}
                placeholder="Challenge title (optional — auto-named if blank)"
                aria-label="Challenge title"
                className="w-full bg-transparent text-sm font-medium text-slate-100 placeholder:text-slate-500 focus:outline-none"
              />
              <label className="flex items-center gap-1.5 border-t border-white/[0.05] pt-2 sm:border-t-0 sm:border-l sm:pt-0 sm:pl-3">
                <Target className="h-3.5 w-3.5 shrink-0 text-teal-300/80" />
                <input
                  type="text"
                  maxLength={300}
                  value={objective}
                  onChange={(e) => {
                    setObjective(e.target.value);
                    setValidationError(null);
                  }}
                  placeholder="Investigation objective (optional)"
                  aria-label="Challenge objective"
                  className="w-full bg-transparent text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
                />
              </label>
            </div>
          ) : (
            <div className="border-b border-white/[0.06] px-1.5 pb-2.5">
              <label className="flex items-center gap-1.5">
                <Target className="h-3.5 w-3.5 shrink-0 text-teal-300/80" />
                <input
                  type="text"
                  maxLength={300}
                  value={objective}
                  onChange={(e) => {
                    setObjective(e.target.value);
                    setValidationError(null);
                  }}
                  placeholder="Investigation objective for this workspace run (optional)"
                  aria-label="Challenge objective"
                  className="w-full bg-transparent text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
                />
              </label>
            </div>
          )}

          <div className="px-1.5 pt-3 pb-2">
            <textarea
              rows={4}
              maxLength={5000}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                setValidationError(null);
              }}
              aria-label="Challenge description"
              placeholder={
                targetChallengeId === 'new'
                  ? 'Describe your CTF challenge or paste its challenge description...'
                  : 'Add investigation notes, paste clues, or attach new files for this workspace...'
              }
              className="min-h-[104px] w-full resize-y bg-transparent text-sm leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none sm:text-[15px]"
            />

            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
              <button
                type="button"
                onClick={() => setContextFieldsOpen((prev) => !prev)}
                aria-expanded={contextFieldsOpen}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-cyan-300/85 transition-colors hover:bg-white/5 hover:text-cyan-200"
              >
                <ChevronDown
                  className={`h-3 w-3 transition-transform duration-150 ${
                    contextFieldsOpen ? 'rotate-180' : ''
                  }`}
                />
                <span>Competition instructions &amp; official links (optional)</span>
              </button>
              <span className="text-slate-500">
                Auto-detects category &amp; remote instance (confirmation required before network access)
              </span>
            </div>

            {contextFieldsOpen ? (
              <div className="mt-2.5 grid grid-cols-1 gap-2.5 rounded-xl border border-white/[0.07] bg-slate-950/60 p-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-300">
                    Competition Instructions
                  </label>
                  <textarea
                    rows={2}
                    maxLength={5000}
                    value={instructions}
                    onChange={(e) => {
                      setInstructions(e.target.value);
                      setValidationError(null);
                    }}
                    placeholder="Paste nc/ssh/HTTP instructions or portal launch guidance..."
                    aria-label="Competition instructions"
                    className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-300">
                    Official Competition Links
                  </label>
                  <textarea
                    rows={2}
                    maxLength={2000}
                    value={officialLinksText}
                    onChange={(e) => {
                      setOfficialLinksText(e.target.value);
                      setValidationError(null);
                    }}
                    placeholder="Optional http(s) links (instance URLs, artifact downloads, or docs)..."
                    aria-label="Official competition links"
                    className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
                  />
                </div>
              </div>
            ) : null}
          </div>

          {/* Queued Attachments Preview */}
          {pendingFiles.length > 0 ? (
            <div className="mx-1 mb-3.5 flex flex-wrap gap-2 rounded-xl border border-white/[0.08] bg-slate-950/60 p-2.5">
              {pendingFiles.map((file, idx) => (
                <div
                  key={`${file.name}-${idx}`}
                  className="inline-flex items-center gap-2 rounded-lg border border-cyan-400/25 bg-cyan-500/10 px-2.5 py-1 text-xs text-cyan-100"
                >
                  <span className="max-w-[170px] truncate font-mono">{file.name}</span>
                  <span className="font-mono text-[11px] tabular-nums text-cyan-300/75">
                    {formatCompactSize(file.size)}
                  </span>
                  <button
                    type="button"
                    onClick={() => removePendingFile(idx)}
                    className="rounded p-0.5 text-cyan-300/75 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                    aria-label={`Remove ${file.name}`}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          ) : null}

          {/* Clean Internal Bottom Toolbar */}
          <div className="flex flex-col gap-3 border-t border-white/[0.07] pt-3.5 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              {/* Attach Control */}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                onChange={handleAttachFiles}
                className="sr-only"
                id="hero-composer-files"
              />
              <label
                htmlFor="hero-composer-files"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl border border-white/[0.09] bg-white/[0.03] px-3 text-xs font-medium text-slate-200 transition-colors duration-150 hover:border-cyan-400/35 hover:bg-white/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0"
              >
                <Paperclip className="h-3.5 w-3.5 text-cyan-300" />
                <span>Attach Files</span>
              </label>

              {/* Workspace / Challenge Selector */}
              <label className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/[0.09] bg-white/[0.03] px-2.5 text-xs text-slate-300 transition-colors duration-150 hover:border-white/20 focus-within:border-cyan-400/45">
                <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-teal-300" />
                <select
                  value={targetChallengeId}
                  onChange={(e) => {
                    setTargetChallengeId(e.target.value);
                    setValidationError(null);
                  }}
                  aria-label="Select challenge workspace"
                  className="max-w-[165px] cursor-pointer bg-transparent text-xs font-medium text-slate-200 focus:outline-none"
                >
                  <option value="new" className="bg-slate-900 text-slate-100">
                    New Workspace
                  </option>
                  {challenges.map((chal) => (
                    <option key={chal.id} value={chal.id} className="bg-slate-900 text-slate-100">
                      {chal.title}
                    </option>
                  ))}
                </select>
              </label>

              {/* Dynamic Model Catalogue Trigger */}
              <button
                type="button"
                onClick={() => setCatalogueOpen((prev) => !prev)}
                aria-expanded={catalogueOpen}
                aria-label="Select AI model routing"
                className={`inline-flex h-9 max-w-[230px] items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0 ${
                  catalogueOpen
                    ? 'border-cyan-400/45 bg-cyan-500/10 text-cyan-100'
                    : 'border-white/[0.09] bg-white/[0.03] text-slate-200 hover:border-white/20 hover:bg-white/[0.06]'
                }`}
              >
                <Cpu className="h-3.5 w-3.5 shrink-0 text-sky-300" />
                <span className="truncate">
                  {modelChoice === 'auto'
                    ? 'Auto-Detect (Free-First)'
                    : activeSelectedModel?.displayName ?? modelChoice}
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform duration-150 ${
                    catalogueOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {/* Execution Mode Selector */}
              <label className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/[0.09] bg-white/[0.03] px-2.5 text-xs text-slate-300 transition-colors duration-150 hover:border-white/20 focus-within:border-cyan-400/45">
                <Bot className="h-3.5 w-3.5 shrink-0 text-cyan-300" />
                <select
                  value={executionMode}
                  onChange={(e) => setExecutionMode(e.target.value as ExecutionMode)}
                  aria-label="Select execution mode"
                  className="cursor-pointer bg-transparent text-xs font-medium text-slate-200 focus:outline-none"
                >
                  <option value="guided" className="bg-slate-900 text-slate-100">
                    Guided Mode
                  </option>
                  <option value="agent" className="bg-slate-900 text-slate-100">
                    Agent Mode (Approval Gated)
                  </option>
                </select>
              </label>
            </div>

            {/* Primary Action Button */}
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex h-9 w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-cyan-400 via-teal-400 to-sky-400 px-5 text-xs font-semibold text-slate-950 shadow-[0_0_24px_-4px_rgba(34,211,238,0.5)] transition-all duration-150 hover:brightness-110 active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0 sm:w-auto sm:text-sm"
            >
              <span>{submitting ? 'Starting Investigation...' : 'Start Investigation'}</span>
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowRight className="h-4 w-4" />
              )}
            </button>
          </div>

          {/* Expandable Searchable Model Catalogue Panel */}
          {catalogueOpen ? (
            <div className="mt-3.5 border-t border-white/[0.08] pt-3.5">
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-slate-500" />
                  <input
                    type="search"
                    value={modelSearch}
                    onChange={(e) => onModelSearchChange(e.target.value)}
                    placeholder="Search models by name or ID..."
                    aria-label="Search models"
                    className="h-9 w-full rounded-lg border border-white/10 bg-slate-950/75 py-1.5 pr-3 pl-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    aria-pressed={freeOnlyModels}
                    onClick={() => onFreeOnlyChange(!freeOnlyModels)}
                    className={`h-9 rounded-lg border px-3 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      freeOnlyModels
                        ? 'border-cyan-400/45 bg-cyan-500/15 text-cyan-200'
                        : 'border-white/10 bg-white/[0.03] text-slate-300 hover:bg-white/[0.06]'
                    }`}
                  >
                    Free only
                  </button>

                  <select
                    value={modelCapabilityFilter}
                    onChange={(e) =>
                      onCapabilityFilterChange(e.target.value as ModelCapability | '')
                    }
                    aria-label="Filter by documented capability"
                    className="h-9 rounded-lg border border-white/10 bg-slate-950/75 px-2.5 text-xs text-slate-200 focus:border-cyan-400/50 focus:outline-none"
                  >
                    <option value="" className="bg-slate-900">
                      All capabilities
                    </option>
                    <option value="triage" className="bg-slate-900">
                      Text / Triage
                    </option>
                    <option value="vision" className="bg-slate-900">
                      Vision
                    </option>
                    <option value="reasoning" className="bg-slate-900">
                      Reasoning
                    </option>
                  </select>

                  <button
                    type="button"
                    onClick={onRefreshModels}
                    disabled={refreshingModels}
                    className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 text-xs font-medium text-slate-200 transition-colors hover:border-cyan-400/40 hover:bg-white/[0.07] disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 text-cyan-300 ${
                        refreshingModels ? 'animate-spin' : ''
                      }`}
                    />
                    <span>{refreshingModels ? 'Refreshing...' : 'Refresh'}</span>
                  </button>
                </div>
              </div>

              {/* Status & Freshness Line */}
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    {openRouterProvider?.configured
                      ? 'OpenRouter key configured (discovery active · execution unlocks Stage 3B)'
                      : 'OpenRouter key not configured on backend (read-only discovery)'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    Updated: {formatUpdatedTimestamp(modelsCatalogue?.lastUpdatedAt ?? null)}
                    {modelsCatalogue?.stale ? ' (stale cache)' : ''}
                  </span>
                </div>
                <span className="font-mono tabular-nums text-slate-500">
                  Showing {availableModels.length} of {modelsCatalogue?.filteredCount ?? 0} matching (
                  {modelsCatalogue?.totalCount ?? 0} total)
                </span>
              </div>

              {modelsError ? (
                <div className="mt-2.5 rounded-lg border border-amber-500/30 bg-amber-950/35 px-3 py-2 text-xs text-amber-200">
                  {modelsError}
                </div>
              ) : null}

              {/* Scrollable Model List */}
              <div className="mt-2.5 max-h-64 divide-y divide-white/[0.06] overflow-y-auto rounded-xl border border-white/[0.08] bg-slate-950/60">
                <button
                  type="button"
                  onClick={() => handleSelectModel(null)}
                  className={`flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-white/[0.04] ${
                    modelChoice === 'auto' ? 'bg-cyan-500/10' : ''
                  }`}
                >
                  <div>
                    <div className="text-xs font-semibold text-slate-100">
                      Auto-Detect (Free-First)
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-400">
                      Automatically selects the highest-priority configured free model when inference runs.
                    </div>
                  </div>
                  {modelChoice === 'auto' ? (
                    <Check className="h-4 w-4 shrink-0 text-cyan-300" />
                  ) : null}
                </button>

                {loadingModels && availableModels.length === 0 ? (
                  <div className="px-3.5 py-4 text-xs text-slate-400">
                    Loading dynamic model catalogue...
                  </div>
                ) : availableModels.length === 0 ? (
                  <div className="px-3.5 py-4 text-xs text-slate-400">
                    No models match the active filters.
                  </div>
                ) : (
                  availableModels.map((model) => {
                    const selectable = model.enabled && model.providerConfigured !== false;
                    const isSelected = modelChoice === model.id;
                    const ctxLabel = formatContextWindow(model.contextLength);
                    const tierLabel = model.isFree || model.tier === 'free' ? 'Free' : 'Paid';

                    return (
                      <button
                        key={`${model.providerId}::${model.id}`}
                        type="button"
                        disabled={!selectable}
                        onClick={() => handleSelectModel(model)}
                        className={`flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors ${
                          selectable
                            ? 'hover:bg-white/[0.04]'
                            : 'cursor-not-allowed opacity-60'
                        } ${isSelected ? 'bg-cyan-500/10' : ''}`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-xs font-medium text-slate-100">
                              {model.displayName}
                            </span>
                            <span className="truncate font-mono text-[11px] text-slate-500">
                              {model.id}
                            </span>
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                            <span>{model.providerId}</span>
                            <span aria-hidden="true">·</span>
                            <span className={tierLabel === 'Free' ? 'text-emerald-400' : 'text-amber-300'}>
                              {tierLabel}
                            </span>
                            {ctxLabel ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono tabular-nums">{ctxLabel}</span>
                              </>
                            ) : null}
                            {model.capabilities.length > 0 ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{model.capabilities.join(', ')}</span>
                              </>
                            ) : null}
                          </div>
                        </div>

                        <div className="shrink-0 text-[11px] font-medium">
                          {isSelected ? (
                            <span className="inline-flex items-center gap-1 text-cyan-300">
                              <Check className="h-3.5 w-3.5" />
                              Selected
                            </span>
                          ) : model.providerConfigured === false ? (
                            <span className="text-slate-500">Key required</span>
                          ) : (
                            <span className="text-slate-400">Select</span>
                          )}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          ) : null}
        </form>
      </div>

      {/* Suggestion Category Chips */}
      <div
        className="mt-6 flex flex-wrap items-center justify-center gap-2"
        role="group"
        aria-label="CTF challenge categories"
      >
        {CATEGORY_CHIPS.map((chip) => {
          const isActive = category === chip.category;
          return (
            <button
              key={chip.label}
              type="button"
              onClick={() => handleChipClick(chip.category)}
              aria-pressed={isActive}
              className={`rounded-full border px-3.5 py-1.5 text-xs font-medium transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0 ${
                isActive
                  ? 'border-cyan-400/50 bg-cyan-500/15 text-cyan-100 shadow-[0_0_18px_-5px_rgba(34,211,238,0.45)]'
                  : 'border-white/[0.08] bg-white/[0.02] text-slate-400 hover:border-white/20 hover:bg-white/[0.06] hover:text-slate-100'
              }`}
            >
              {chip.label}
            </button>
          );
        })}
      </div>
    </section>
  );
}
