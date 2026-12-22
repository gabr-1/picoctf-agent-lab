import { useState } from 'react';
import {
  ChevronDown,
  Globe,
  Loader2,
  Play,
  RefreshCw,
  Square,
} from 'lucide-react';
import type { ProjectPreviewState } from '@shared/types';
import {
  startProjectPreview,
  stopProjectPreview,
} from '@/api/client';

export interface ProjectPreviewPanelProps {
  workspaceId: string;
  initialPreview?: ProjectPreviewState;
  onPreviewChange?: (next: ProjectPreviewState) => void;
}

export function ProjectPreviewPanel({
  workspaceId,
  initialPreview,
  onPreviewChange,
}: ProjectPreviewPanelProps) {
  const [previewState, setPreviewState] = useState<ProjectPreviewState>(
    initialPreview ?? { workspaceId, status: 'stopped', logs: [] }
  );
  const [busy, setBusy] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [logsOpen, setLogsOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const preview =
    initialPreview && previewState.workspaceId !== workspaceId
      ? initialPreview
      : previewState;

  const isRunning = preview.status === 'running' && Boolean(preview.previewPath);

  const handleStart = async () => {
    setBusy(true);
    setActionError(null);
    try {
      const next = await startProjectPreview(workspaceId);
      setPreviewState(next);
      setReloadNonce((n) => n + 1);
      onPreviewChange?.(next);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to start project preview.');
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setBusy(true);
    setActionError(null);
    try {
      const next = await stopProjectPreview(workspaceId);
      setPreviewState(next);
      onPreviewChange?.(next);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to stop project preview.');
    } finally {
      setBusy(false);
    }
  };

  const handleRefresh = () => {
    setReloadNonce((n) => n + 1);
  };

  const statusLabel =
    preview.status === 'running'
      ? `Running${preview.port ? ` · Port ${preview.port}` : ''}`
      : preview.status === 'starting'
        ? 'Starting'
        : preview.status === 'failed'
          ? 'Startup failed'
          : preview.status === 'unsupported'
            ? 'No web preview entrypoint'
            : 'Stopped';

  const statusTone =
    preview.status === 'running'
      ? 'text-emerald-300'
      : preview.status === 'failed'
        ? 'text-red-300'
        : preview.status === 'unsupported'
          ? 'text-amber-300'
          : 'text-slate-400';

  const iframeSrc = isRunning
    ? `${preview.previewPath}${preview.previewPath?.includes('?') ? '&' : '?'}v=${reloadNonce}`
    : '';

  return (
    <div className="rounded-xl border border-white/10 bg-[#070d19] overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <Globe className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span className="font-medium text-slate-200 whitespace-nowrap shrink-0">
            Live Preview
          </span>
          <span aria-hidden="true" className="text-slate-600">·</span>
          <span className={`truncate tabular-nums ${statusTone}`}>{statusLabel}</span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isRunning ? (
            <>
              <button
                type="button"
                onClick={handleRefresh}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-white/10 bg-white/[0.03] px-2.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.08] whitespace-nowrap shrink-0"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Refresh</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleStop()}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-white/10 bg-white/[0.03] px-2.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.08] disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Square className="h-3 w-3" />
                <span>Stop</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleStart()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-cyan-400 px-3 text-xs font-semibold text-slate-950 transition-colors hover:bg-cyan-300 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              <span>{busy ? 'Starting...' : 'Start Preview'}</span>
            </button>
          )}
        </div>
      </div>

      {actionError ? (
        <div className="border-b border-red-500/25 bg-red-950/35 px-4 py-2 text-xs text-red-200">
          {actionError}
        </div>
      ) : null}

      {isRunning ? (
        <iframe
          key={iframeSrc}
          src={iframeSrc}
          title="Live project preview"
          sandbox="allow-scripts allow-forms allow-same-origin"
          className="h-[380px] w-full bg-white"
        />
      ) : (
        <div className="flex min-h-[160px] flex-col items-center justify-center px-6 py-8 text-center">
          <p className="text-sm font-medium text-slate-200">
            {preview.status === 'failed'
              ? 'Preview server could not start'
              : preview.status === 'unsupported'
                ? 'No previewable web entrypoint found'
                : 'Preview server is stopped'}
          </p>
          <p className="mt-1.5 max-w-md text-xs leading-relaxed text-slate-400">
            {preview.error ??
              'Start the preview server to run the actual workspace application inside this panel (supports static HTML/JS apps and standalone Node.js HTTP servers).'}
          </p>
        </div>
      )}

      {preview.logs.length > 0 ? (
        <div className="border-t border-white/[0.07] px-4 py-2">
          <button
            type="button"
            onClick={() => setLogsOpen((prev) => !prev)}
            aria-expanded={logsOpen}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-400 transition-colors hover:text-slate-200"
          >
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform ${logsOpen ? 'rotate-180' : ''}`}
            />
            <span>{logsOpen ? 'Hide server logs' : `Show server logs (${preview.logs.length})`}</span>
          </button>
          {logsOpen ? (
            <pre className="mt-2 max-h-40 overflow-auto rounded-md bg-[#04070e] p-2.5 font-mono text-[11px] leading-relaxed text-slate-300">
              {preview.logs.join('\n')}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
