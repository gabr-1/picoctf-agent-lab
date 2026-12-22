import { useState } from 'react';
import {
  ArrowRight,
  FolderCode,
  Loader2,
  Search,
  Trash2,
} from 'lucide-react';
import type {
  GeneralTaskCategory,
  ProjectWorkspaceSummary,
} from '@shared/types';

export interface ProjectsViewProps {
  projects: ProjectWorkspaceSummary[];
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onOpenProject: (project: ProjectWorkspaceSummary) => void;
  onNewProject: () => void;
  onDeleteProject: (workspaceId: string) => void;
}

const CATEGORY_FILTERS: Array<{ key: 'ALL' | GeneralTaskCategory; label: string }> = [
  { key: 'ALL', label: 'All' },
  { key: 'NEW_PROJECT', label: 'Projects' },
  { key: 'MODIFY_PROJECT', label: 'Updates' },
  { key: 'DEBUG_PROJECT', label: 'Debugging' },
  { key: 'AUTOMATE_TASK', label: 'Automation' },
  { key: 'SECURITY_CTF', label: 'Security' },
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
      return 'Security / CTF';
    case 'OTHER':
    default:
      return 'General Task';
  }
}

export function ProjectsView({
  projects,
  loading,
  error,
  onRefresh,
  onOpenProject,
  onNewProject,
  onDeleteProject,
}: ProjectsViewProps) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'ALL' | GeneralTaskCategory>('ALL');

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

  return (
    <section className="mx-auto w-full max-w-5xl py-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.07] pb-5">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-50">
            Projects
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Persistent isolated workspaces managed by B345T 44. Open any project to inspect files,
            run its preview, or continue iterating.
          </p>
        </div>
        <button
          type="button"
          onClick={onNewProject}
          className="inline-flex h-10 items-center gap-2 rounded-lg bg-cyan-400 px-4 text-sm font-semibold text-slate-950 transition-colors hover:bg-cyan-300 whitespace-nowrap shrink-0"
        >
          <span>New Project</span>
          <ArrowRight className="h-4 w-4" />
        </button>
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
              ? 'Describe any application, tool, or update on Home and B345T 44 will create a workspace automatically.'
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
          <table className="w-full min-w-[680px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.07] text-slate-400">
                <th className="px-4 py-3 font-medium">Project</th>
                <th className="px-4 py-3 font-medium">Category</th>
                <th className="px-4 py-3 font-medium text-right">Files</th>
                <th className="px-4 py-3 font-medium">Preview</th>
                <th className="px-4 py-3 font-medium">Updated</th>
                <th className="px-4 py-3 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {filtered.map((proj) => (
                <tr
                  key={proj.workspaceId}
                  className="transition-colors hover:bg-white/[0.025]"
                >
                  <td className="px-4 py-3">
                    <button
                      type="button"
                      onClick={() => onOpenProject(proj)}
                      className="text-left font-medium text-slate-100 hover:text-cyan-300"
                    >
                      {proj.title}
                    </button>
                    <p className="mt-0.5 max-w-xs truncate text-[11px] text-slate-500">
                      {proj.techStack.length > 0
                        ? `${proj.techStack.slice(0, 3).join(' · ')} · `
                        : ''}
                      <span className="font-mono">{proj.workspaceId}</span>
                    </p>
                  </td>
                  <td className="px-4 py-3 text-slate-300 whitespace-nowrap">
                    {formatCategoryLabel(proj.category)}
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
                      <button
                        type="button"
                        onClick={() => onOpenProject(proj)}
                        className="rounded-md border border-white/12 bg-white/[0.04] px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-white/[0.09]"
                      >
                        Open
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteProject(proj.workspaceId)}
                        aria-label={`Delete ${proj.title}`}
                        className="rounded-md p-1.5 text-slate-500 transition-colors hover:bg-red-950/50 hover:text-red-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
