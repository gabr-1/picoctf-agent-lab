import React, { useRef, useState } from 'react';
import {
  ArrowRight,
  ChevronDown,
  Loader2,
  Paperclip,
  X,
} from 'lucide-react';
import type {
  Challenge,
  ChallengeCategory,
  ModelCapability,
  ModelsCatalogueResponse,
  PublicModelDescriptor,
} from '@shared/types';

export type ExecutionMode = 'guided' | 'agent' | 'solve';

const STARTER_PROMPTS = [
  'Build a modern e-commerce store with product listings, shopping cart, and admin dashboard',
  'Create a school management app with student registration and teacher dashboards',
  'Build a Python automation tool that validates and summarizes CSV reports',
  'Debug an existing React application and fix failing tests',
];

export interface ComposerSubmitPayload {
  targetChallengeId: string | 'new';
  title: string;
  objective: string;
  description: string;
  instructions?: string;
  officialLinks?: string[];
  preferredStack?: string;
  category: ChallengeCategory;
  autoDetectCategory: boolean;
  modelChoice: string;
  selectedModel?: PublicModelDescriptor | null;
  executionMode: ExecutionMode;
  files: File[];
}

export interface HeroComposerProps {
  challenges?: Challenge[];
  modelsCatalogue?: ModelsCatalogueResponse | null;
  loadingModels?: boolean;
  refreshingModels?: boolean;
  modelsError?: string | null;
  modelSearch?: string;
  freeOnlyModels?: boolean;
  modelCapabilityFilter?: ModelCapability | '';
  onModelSearchChange?: (value: string) => void;
  onFreeOnlyChange?: (value: boolean) => void;
  onCapabilityFilterChange?: (value: ModelCapability | '') => void;
  onRefreshModels?: () => void;
  submitting: boolean;
  progressMessage?: string | null;
  error: string | null;
  onSubmit: (payload: ComposerSubmitPayload) => Promise<void>;
}

function formatCompactSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function HeroComposer({
  submitting,
  progressMessage = null,
  error,
  onSubmit,
}: HeroComposerProps) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [preferredStack, setPreferredStack] = useState('');
  const [instructions, setInstructions] = useState('');
  const [officialLinksText, setOfficialLinksText] = useState('');
  const [contextFieldsOpen, setContextFieldsOpen] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [validationError, setValidationError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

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

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    if (description.trim().length === 0 && pendingFiles.length === 0) {
      setValidationError(
        'Describe what you want to build, fix, or analyze—or attach project files to get started.'
      );
      return;
    }

    if (title.trim().length > 140) {
      setValidationError('Project title must be 140 characters or fewer.');
      return;
    }

    if (description.trim().length > 5000) {
      setValidationError('Request description must be 5000 characters or fewer.');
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
          setValidationError('Reference links must start with http:// or https://.');
          return;
        }
      } catch {
        setValidationError(`Invalid URL: ${rawLink}`);
        return;
      }
    }

    await onSubmit({
      targetChallengeId: 'new',
      title: title.trim(),
      objective: '',
      description: description.trim(),
      ...(preferredStack.trim() ? { preferredStack: preferredStack.trim() } : {}),
      ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
      ...(parsedLinks.length > 0 ? { officialLinks: parsedLinks } : {}),
      category: 'General Skills',
      autoDetectCategory: true,
      modelChoice: 'auto',
      selectedModel: null,
      executionMode: 'agent',
      files: pendingFiles,
    });
  };

  const activeError = validationError ?? error;

  return (
    <section className="mx-auto flex w-full max-w-3xl flex-col items-center pt-10 pb-4 text-center sm:pt-14 sm:pb-6">
      <h1 className="max-w-2xl text-balance font-display text-3xl font-semibold tracking-[-0.025em] text-slate-50 sm:text-[2.75rem] sm:leading-[1.12]">
        What do you want to build today?
      </h1>

      <p className="mt-3 max-w-xl text-sm leading-relaxed text-slate-400 sm:text-[15px]">
        Describe an app, feature, bug fix, automation script, or upload an existing project.
        B345T 44 plans, writes files, runs tests, and coordinates OpenRouter and OpenCode automatically.
      </p>

      <div className="mt-8 w-full rounded-2xl border border-white/10 bg-[#080e1c]/95 shadow-[0_24px_64px_-28px_rgba(0,0,0,0.75)] transition-colors duration-150 focus-within:border-cyan-400/45">
        <form onSubmit={handleFormSubmit} noValidate className="p-4 text-left sm:p-5">
          {activeError ? (
            <div
              role="alert"
              className="mb-3.5 rounded-lg border border-red-500/35 bg-red-950/45 px-3.5 py-2.5 text-xs text-red-200"
            >
              {activeError}
            </div>
          ) : null}

          {submitting && progressMessage ? (
            <div
              role="status"
              aria-live="polite"
              className="mb-3.5 flex items-center gap-2 rounded-lg border border-cyan-400/30 bg-cyan-950/35 px-3.5 py-2.5 text-xs text-cyan-100"
            >
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-cyan-300" />
              <span>{progressMessage}</span>
            </div>
          ) : null}

          <textarea
            rows={5}
            maxLength={5000}
            value={description}
            onChange={(e) => {
              setDescription(e.target.value);
              setValidationError(null);
            }}
            aria-label="Describe what you want to build, fix, or analyze"
            placeholder="Build me a modern school management application with student registration, teacher dashboards, and an admin panel..."
            className="min-h-[132px] w-full resize-y bg-transparent text-sm leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none sm:text-[15px]"
          />

          {/* Queued Attachments */}
          {pendingFiles.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-2 border-t border-white/[0.06] pt-3">
              {pendingFiles.map((file, idx) => (
                <div
                  key={`${file.name}-${idx}`}
                  className="inline-flex items-center gap-2 rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1 text-xs text-slate-200"
                >
                  <span className="max-w-[180px] truncate font-mono">{file.name}</span>
                  <span className="font-mono text-[11px] tabular-nums text-slate-400">
                    {formatCompactSize(file.size)}
                  </span>
                  <button
                    type="button"
                    onClick={() => removePendingFile(idx)}
                    className="rounded p-0.5 text-slate-400 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                    aria-label={`Remove ${file.name}`}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          ) : null}

          {/* Optional extra project context disclosure */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
            <button
              type="button"
              onClick={() => setContextFieldsOpen((prev) => !prev)}
              aria-expanded={contextFieldsOpen}
              className="inline-flex items-center gap-1 rounded py-0.5 text-xs font-medium text-slate-400 transition-colors hover:text-slate-200"
            >
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform duration-150 ${
                  contextFieldsOpen ? 'rotate-180' : ''
                }`}
              />
              <span>Optional project title, stack &amp; links</span>
            </button>
          </div>

          {contextFieldsOpen ? (
            <div className="mt-2.5 grid grid-cols-1 gap-3 rounded-lg border border-white/[0.08] bg-slate-950/60 p-3.5 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  Project Title (optional)
                </label>
                <input
                  type="text"
                  maxLength={140}
                  value={title}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    setValidationError(null);
                  }}
                  placeholder="Auto-named from your request if blank"
                  aria-label="Project title"
                  className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  Preferred Stack (optional)
                </label>
                <input
                  type="text"
                  maxLength={120}
                  value={preferredStack}
                  onChange={(e) => setPreferredStack(e.target.value)}
                  placeholder="e.g. HTML/JS, Node.js, Python..."
                  aria-label="Preferred technology stack"
                  className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  Extra Instructions (optional)
                </label>
                <textarea
                  rows={2}
                  maxLength={5000}
                  value={instructions}
                  onChange={(e) => {
                    setInstructions(e.target.value);
                    setValidationError(null);
                  }}
                  placeholder="Constraints, design goals, or test notes..."
                  aria-label="Additional instructions"
                  className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  Reference Links (optional)
                </label>
                <textarea
                  rows={2}
                  maxLength={2000}
                  value={officialLinksText}
                  onChange={(e) => {
                    setOfficialLinksText(e.target.value);
                    setValidationError(null);
                  }}
                  placeholder="https://..."
                  aria-label="Reference links"
                  className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
                />
              </div>
            </div>
          ) : null}

          {/* Action Toolbar */}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.07] pt-3.5">
            <div className="flex items-center gap-2">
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
                className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-lg border border-white/12 bg-white/[0.03] px-3.5 text-xs font-medium text-slate-200 transition-colors hover:border-white/25 hover:bg-white/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 whitespace-nowrap shrink-0"
              >
                <Paperclip className="h-3.5 w-3.5 text-cyan-300" />
                <span>Attach Files</span>
              </label>
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-cyan-400 px-6 text-sm font-semibold text-slate-950 transition-colors hover:bg-cyan-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <span>{submitting ? 'Starting...' : 'Run Agent'}</span>
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowRight className="h-4 w-4" />
              )}
            </button>
          </div>
        </form>
      </div>

      {/* Subtle Starter Examples */}
      <div className="mt-5 flex w-full flex-wrap items-center justify-center gap-2">
        {STARTER_PROMPTS.map((example) => (
          <button
            key={example}
            type="button"
            onClick={() => {
              setDescription(example);
              setValidationError(null);
            }}
            className="max-w-full truncate rounded-lg border border-white/[0.07] bg-white/[0.02] px-3 py-1.5 text-xs text-slate-400 transition-colors hover:border-white/15 hover:bg-white/[0.05] hover:text-slate-200"
          >
            {example}
          </button>
        ))}
      </div>
    </section>
  );
}
