import { useState } from 'react';
import {
  ArrowRight,
  Check,
  Clock,
  FolderCode,
  Loader2,
  Pencil,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type {
  GeneralTaskCategory,
  ProjectWorkspaceSummary,
} from '@shared/types';

export interface ProjectsViewProps {
  projects: ProjectWorkspaceSummary[];
  loading: boolean;
  error: string | null;
  lastOpenedProjectId?: string | null;
  onRefresh: () => void;
  onOpenProject: (project: ProjectWorkspaceSummary) => void;
  onNewProject: () => void;
  onRenameProject?: (workspaceId: string, nextTitle: string) => Promise<void>;
  onDeleteProject: (workspaceId: string) => void;
}

const CATEGORY_FILTERS: Array<{ key: 'ALL' | GeneralTaskCategory; label: string }> = [
  { key: 'ALL', label: 'All' },
  { key: 'NEW_PROJECT', label: 'Projects' },
  { key: 'MODIFY_PROJECT', label: 'Updates' },
  { key: 'DEBUG_PROJECT', label: 'Debugging' },
  { key: 'AUTOMATE_TASK', label: 'Automation' },
];

function formatCategoryLabel(category: GeneralTaskCategory): string {
  switch (category) {
    case 'NEW_PROJECT':
      return 'New Project';
    case 'MODIFY_PROJECT':
      return 'Modify Project';
    case 'DEBUG_PROJECT':
      return 'Debug Project';
    case 'EXPLAIN_CODE':
      return 'Explain Code';
    case 'AUTOMATE_TASK':
      return 'Automation';
    case 'DATA_ANALYSIS':
      return 'Data Analysis';
    case 'SECURITY_CTF':
    case 'CHALLENGE_ANALYSIS':
      return 'Security / CTF';
    case 'GENERAL_ASSISTANCE':
      return 'Assistant';
    case 'NEEDS_CLARIFICATION':
      return 'Clarification';
    case 'OTHER':
    default:
      return 'General Task';
  }
}

export function ProjectsView({
  projects,
  loading,
  error,
  lastOpenedProjectId = null,
  onRefresh,
  onOpenProject,
  onNewProject,
  onRenameProject,
  onDeleteProject,
}: ProjectsViewProps) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'ALL' | GeneralTaskCategory>('ALL');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const filtered = projects.filter((proj) => {
    if (filter !== 'ALL' && proj.category !== filter) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      proj.title.toLowerCase().includes(q) ||
      proj.description.toLowerCase().includes(q) ||
      proj.workspaceId.toLowerCase().includes(q) ||
      proj.techStack.some((t) => t.toLowerCase().includes(q))
    );
  });

  const lastProject = lastOpenedProjectId
    ? projects.find((p) => p.workspaceId === lastOpenedProjectId) ?? null
    : null;

  const commitRename = async (workspaceId: string) => {
    const clean = titleDraft.trim();
    if (!clean || !onRenameProject) {
      setEditingId(null);
      return;
    }
    setSavingId(workspaceId);
    try {
      await onRenameProject(workspaceId, clean);
      setEditingId(null);
    } finally {
      setSavingId(null);
    }
  };

  return (
    <section className="mx-auto w-full max-w-6xl py-4">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-cyan-500/20 pb-5">
        <div>
          <div className="font-mono text-[11px] font-semibold tracking-wider text-cyan-400 uppercase">
            Platform A · AI Studio Builder
          </div>
          <h1 className="mt-1 font-display text-2xl font-semibold tracking-tight text-slate-50">
            Projects
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Isolated software development workspaces stored separately under workspaces/projects/.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {lastProject ? (
            <button
              type="button"
              onClick={() => onOpenProject(lastProject)}
              className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-3.5 text-xs font-medium text-cyan-200 transition-colors hover:bg-cyan-500/20 whitespace-nowrap"
            >
              <Clock className="h-3.5 w-3.5" />
              <span>Reopen Last Workspace</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={onNewProject}
            className="inline-flex h-10 items-center gap-2 rounded-lg bg-cyan-400 px-4 text-sm font-semibold text-slate-950 transition-colors hover:bg-cyan-300 whitespace-nowrap shrink-0"
          >
            <span>New Project</span>
            <ArrowRight className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Search + Interactive Filter Segmented Control */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
        <div className="relative w-full max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search projects or stack..."
            aria-label="Search projects"
            className="h-9 w-full rounded-lg border border-white/10 bg-[#080e1c] pl-9 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1 rounded-lg bg-white/[0.04] p-1">
          {CATEGORY_FILTERS.map((item) => {
            const active = filter === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setFilter(item.key)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-slate-800 text-slate-50'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      {error ? (
        <div className="mt-5 rounded-lg border border-red-500/30 bg-red-950/35 px-4 py-3 text-xs text-red-200">
          {error}{' '}
          <button
            type="button"
            onClick={onRefresh}
            className="ml-2 underline hover:text-white"
          >
            Retry
          </button>
        </div>
      ) : null}

      {loading && projects.length === 0 ? (
        <div className="mt-10 flex items-center justify-center gap-2 py-12 text-sm text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
          <span>Loading project workspaces...</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="mt-8 rounded-xl border border-white/[0.08] bg-[#080e1c]/80 px-6 py-12 text-center">
          <FolderCode className="mx-auto h-7 w-7 text-slate-500" />
          <p className="mt-3 text-sm font-medium text-slate-200">
            {projects.length === 0 ? 'No projects yet' : 'No matching projects'}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            {projects.length === 0
              ? 'Describe any application on Home or click New Project to open the AI Studio Builder IDE.'
              : 'Try clearing your search or selecting a different filter.'}
          </p>
          {projects.length === 0 ? (
            <button
              type="button"
              onClick={onNewProject}
              className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.05] px-4 text-xs font-medium text-slate-100 hover:bg-white/[0.1]"
            >
              Start first project
            </button>
          ) : null}
        </div>
      ) : (
        <div className="mt-5 overflow-x-auto rounded-xl border border-white/[0.08] bg-[#080e1c]/90">
          <table className="w-full min-w-[780px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.07] text-slate-400">
                <th className="px-4 py-3 font-medium">Project &amp; Root</th>
                <th className="px-4 py-3 font-medium">Category</th>
                <th className="px-4 py-3 font-medium">Build</th>
                <th className="px-4 py-3 font-medium text-right">Files</th>
                <th className="px-4 py-3 font-medium">Preview</th>
                <th className="px-4 py-3 font-medium">Updated</th>
                <th className="px-4 py-3 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {filtered.map((proj) => {
                const isEditing = editingId === proj.workspaceId;
                return (
                  <tr
                    key={proj.workspaceId}
                    className="transition-colors hover:bg-white/[0.025]"
                  >
                    <td className="px-4 py-3">
                      {isEditing ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void commitRename(proj.workspaceId);
                          }}
                          className="flex items-center gap-1.5"
                        >
                          <input
                            type="text"
                            autoFocus
                            value={titleDraft}
                            onChange={(e) => setTitleDraft(e.target.value)}
                            className="h-7 w-52 rounded border border-cyan-500/50 bg-slate-950 px-2 text-xs text-slate-100 focus:outline-none"
                          />
                          <button
                            type="submit"
                            disabled={savingId === proj.workspaceId}
                            aria-label="Save name"
                            className="rounded p-1 text-emerald-300 hover:bg-emerald-950/50"
                          >
                            <Check className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingId(null)}
                            aria-label="Cancel rename"
                            className="rounded p-1 text-slate-400 hover:bg-white/10"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </form>
                      ) : (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => onOpenProject(proj)}
                            className="text-left font-medium text-slate-100 hover:text-cyan-300"
                          >
                            {proj.title}
                          </button>
                          {onRenameProject ? (
                            <button
                              type="button"
                              onClick={() => {
                                setEditingId(proj.workspaceId);
                                setTitleDraft(proj.title);
                              }}
                              aria-label={`Rename ${proj.title}`}
                              className="rounded p-0.5 text-slate-500 hover:text-cyan-300"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                          ) : null}
                        </div>
                      )}
                      <p className="mt-0.5 max-w-xs truncate font-mono text-[11px] text-slate-500">
                        {proj.rootPathLabel || `projects/${proj.workspaceId}/`}
                        {proj.techStack.length > 0
                          ? ` · ${proj.techStack.slice(0, 2).join(', ')}`
                          : ''}
                      </p>
                    </td>
                    <td className="px-4 py-3 text-slate-300 whitespace-nowrap">
                      {formatCategoryLabel(proj.category)}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <span
                        className={
                          proj.buildStatus === 'verified_passing'
                            ? 'text-emerald-400'
                            : proj.buildStatus === 'build_failed'
                              ? 'text-red-300'
                              : 'text-slate-400'
                        }
                      >
                        {proj.buildStatus === 'verified_passing'
                          ? 'Passing'
                          : proj.buildStatus === 'build_failed'
                            ? 'Failed'
                            : proj.buildStatus === 'files_generated_untested'
                              ? 'Untested'
                              : 'Ready'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-300">
                      {proj.fileCount}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <span
                        className={
                          proj.previewStatus === 'running'
                            ? 'text-emerald-300'
                            : proj.previewStatus === 'failed'
                              ? 'text-red-300'
                              : 'text-slate-500'
                        }
                      >
                        {proj.previewStatus === 'running'
                          ? 'Running'
                          : proj.previewStatus === 'failed'
                            ? 'Failed'
                            : 'Stopped'}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono tabular-nums text-slate-400 whitespace-nowrap">
                      {new Date(proj.updatedAt).toLocaleDateString()}
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-2">
                        {confirmDeleteId === proj.workspaceId ? (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmDeleteId(null);
                                onDeleteProject(proj.workspaceId);
                              }}
                              className="rounded-md bg-red-600/85 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-500"
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="rounded-md border border-white/15 px-2 py-1 text-xs text-slate-300 hover:bg-white/5"
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => onOpenProject(proj)}
                              className="rounded-md border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20"
                            >
                              Open in Builder
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(proj.workspaceId)}
                              aria-label={`Delete ${proj.title}`}
                              className="rounded-md p-1.5 text-slate-500 transition-colors hover:bg-red-950/50 hover:text-red-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
