import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bot,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Loader2,
  Monitor,
  Package,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Smartphone,
  Square,
  Tablet,
  Terminal,
  Trash2,
  Upload,
  Wrench,
} from 'lucide-react';
import type {
  BuilderCommandHistoryEntry,
  BuilderCommandResult,
  BuilderDiagnosticItem,
  BuilderFileEntry,
  BuilderProjectMeta,
  BuilderSearchMatch,
  ProjectConversationTurn,
  ProjectPreviewState,
  ProjectWorkspaceSummary,
  PublicDualTaskResult,
} from '@shared/types';
import {
  createBuilderFolder,
  deleteBuilderEntry,
  execBuilderCommand,
  fetchBuilderCommandHistory,
  fetchBuilderDiagnostics,
  fetchBuilderMeta,
  fetchBuilderTree,
  fetchDualTask,
  fetchProjectWorkspace,
  getBuilderExportUrl,
  getBuilderFileDownloadUrl,
  iterateProjectWorkspace,
  readProjectFile,
  renameBuilderEntry,
  searchBuilderFiles,
  startProjectPreview,
  stopProjectPreview,
  updateBuilderProject,
  uploadBuilderFile,
  writeProjectFile,
} from '@/api/client';
import { CodeEditorPanel, type OpenEditorTab } from './CodeEditorPanel';

interface BuilderWorkspaceViewProps {
  workspaceId: string | null;
  projects: ProjectWorkspaceSummary[];
  handedOffTask?: PublicDualTaskResult | null;
  onTaskUpdated?: (task: PublicDualTaskResult) => void;
  onCancelTask?: (taskId: string) => void;
  onRetryTask?: (taskId: string) => void;
  onSelectProject: (workspaceId: string) => void;
  onCreateNewProject: () => void;
  onProjectsChanged: () => void;
}

type LeftTab = 'files' | 'search' | 'tools';
type BottomTab = 'terminal' | 'problems' | 'logs';
type ViewportMode = 'desktop' | 'tablet' | 'mobile';
type MobilePane = 'files' | 'editor' | 'preview' | 'terminal' | 'agent';

const QUICK_COMMANDS = [
  { label: 'List Files', cmd: 'ls -la' },
  { label: 'Run Tests', cmd: 'npm test' },
  { label: 'Run Build', cmd: 'npm run build' },
  { label: 'Type Check', cmd: 'npx tsc --noEmit' },
  { label: 'Git Status', cmd: 'git status' },
];

export const BuilderWorkspaceView: React.FC<BuilderWorkspaceViewProps> = ({
  workspaceId,
  projects,
  handedOffTask = null,
  onTaskUpdated,
  onCancelTask,
  onRetryTask,
  onSelectProject,
  onCreateNewProject,
  onProjectsChanged,
}) => {
  const [tree, setTree] = useState<BuilderFileEntry[]>([]);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set(['src', 'tests']));
  const [tabs, setTabs] = useState<OpenEditorTab[]>([]);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<BuilderDiagnosticItem[]>([]);
  const [meta, setMeta] = useState<BuilderProjectMeta | null>(null);
  const [preview, setPreview] = useState<ProjectPreviewState>({
    workspaceId: workspaceId ?? '',
    status: 'stopped',
    logs: [],
  });
  const [previewKey, setPreviewKey] = useState(0);
  const [previewPath, setPreviewPath] = useState('');
  const [viewport, setViewport] = useState<ViewportMode>('desktop');

  // Panel visibility & sizing (resizable + collapsible)
  const [showExplorer, setShowExplorer] = useState(true);
  const [showPreview, setShowPreview] = useState(true);
  const [showTerminal, setShowTerminal] = useState(true);
  const [showAgent, setShowAgent] = useState(false);
  const [explorerWidth, setExplorerWidth] = useState(248);
  const [previewWidth, setPreviewWidth] = useState(400);
  const [terminalHeight, setTerminalHeight] = useState(210);
  const [mobilePane, setMobilePane] = useState<MobilePane>('editor');

  const [leftTab, setLeftTab] = useState<LeftTab>('files');
  const [bottomTab, setBottomTab] = useState<BottomTab>('terminal');

  // Project rename
  const [renamingProject, setRenamingProject] = useState(false);
  const [projectNameDraft, setProjectNameDraft] = useState('');

  // Explorer inputs
  const [newEntryMode, setNewEntryMode] = useState<'file' | 'folder' | null>(null);
  const [newEntryPath, setNewEntryPath] = useState('');
  const [renamingEntryPath, setRenamingEntryPath] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState<BuilderSearchMatch[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  // Builder terminal
  const [commandInput, setCommandInput] = useState('');
  const [commandResults, setCommandResults] = useState<BuilderCommandResult[]>([]);
  const [commandHistory, setCommandHistory] = useState<BuilderCommandHistoryEntry[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [runningCmd, setRunningCmd] = useState(false);

  // Autonomous Builder Agent drawer
  const [agentInput, setAgentInput] = useState('');
  const [agentTurns, setAgentTurns] = useState<ProjectConversationTurn[]>([]);
  const [loadedAgentTask, setLoadedAgentTask] = useState<PublicDualTaskResult | null>(null);
  const [sendingAgent, setSendingAgent] = useState(false);

  const [busyPreview, setBusyPreview] = useState(false);
  const [loading, setLoading] = useState(false);

  const handedOffTaskRef = useRef(handedOffTask);
  const loadedProjectIdRef = useRef<string | null>(null);
  const tabsRef = useRef<OpenEditorTab[]>(tabs);

  useEffect(() => {
    handedOffTaskRef.current = handedOffTask;
  }, [handedOffTask]);

  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  const activeAgentTask = useMemo(() => {
    if (
      handedOffTask &&
      handedOffTask.workspaceId === workspaceId &&
      (!loadedAgentTask ||
        loadedAgentTask.workspaceId !== workspaceId ||
        handedOffTask.taskId !== loadedAgentTask.taskId ||
        handedOffTask.updatedAt >= loadedAgentTask.updatedAt)
    ) {
      return handedOffTask;
    }
    return loadedAgentTask;
  }, [handedOffTask, loadedAgentTask, workspaceId]);

  const activeProject = useMemo(
    () => projects.find((p) => p.workspaceId === workspaceId) ?? null,
    [projects, workspaceId]
  );

  const loadWorkspace = useCallback(async (id: string) => {
    const isProjectSwitch = loadedProjectIdRef.current !== id;
    if (isProjectSwitch) {
      setLoading(true);
    }
    setErrorBanner(null);
    try {
      const [detail, fileTree, diags, projMeta, hist] = await Promise.all([
        fetchProjectWorkspace(id),
        fetchBuilderTree(id).catch(() => []),
        fetchBuilderDiagnostics(id).catch(() => []),
        fetchBuilderMeta(id).catch(() => null),
        fetchBuilderCommandHistory(id).catch(() => []),
      ]);
      setTree(fileTree);
      setDiagnostics(diags);
      setMeta(projMeta);
      setPreview(detail.preview);
      setAgentTurns(detail.conversationTurns ?? []);
      setCommandHistory(hist);
      setProjectNameDraft(detail.summary.title);

      const currentHandedOff = handedOffTaskRef.current;
      const latestProjectTask =
        currentHandedOff && currentHandedOff.workspaceId === id
          ? currentHandedOff
          : (detail.tasks?.[0] ?? null);
      setLoadedAgentTask(latestProjectTask);
      if (latestProjectTask?.status === 'running') {
        setShowAgent(true);
      }

      if (isProjectSwitch || tabsRef.current.length === 0) {
        loadedProjectIdRef.current = id;
        const firstFile =
          detail.files.find((f) => /^(?:src\/)?(?:index\.html|app\.js|main\.js|server\.mjs|server\.js)$/i.test(f.path)) ??
          detail.files[0];
        if (firstFile) {
          try {
            const read = await readProjectFile(id, firstFile.path);
            setTabs([{ path: read.path, content: read.content, savedContent: read.content }]);
            setActiveFilePath(read.path);
          } catch {
            setTabs([]);
            setActiveFilePath(null);
          }
        } else {
          setTabs([]);
          setActiveFilePath(null);
        }
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to load Builder project.');
    } finally {
      if (isProjectSwitch) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!workspaceId) return;
    const timer = window.setTimeout(() => {
      void loadWorkspace(workspaceId);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [workspaceId, loadWorkspace]);

  // Poll active Builder task (handoff, initial build, or iteration) and stream file tree updates
  const activeAgentTaskId = activeAgentTask?.taskId;
  const activeAgentTaskStatus = activeAgentTask?.status;
  useEffect(() => {
    if (!activeAgentTaskId || activeAgentTaskStatus !== 'running') return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void fetchDualTask(activeAgentTaskId)
        .then((latest) => {
          if (cancelled) return;
          setLoadedAgentTask(latest);
          onTaskUpdated?.(latest);
          if (latest.conversationTurns) setAgentTurns(latest.conversationTurns);
          if (workspaceId) {
            void fetchBuilderTree(workspaceId)
              .then((t) => {
                if (!cancelled) setTree(t);
              })
              .catch(() => {});
          }
          if (latest.status !== 'running' && workspaceId) {
            void loadWorkspace(workspaceId);
            onProjectsChanged();
          }
        })
        .catch(() => {});
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeAgentTaskId, activeAgentTaskStatus, workspaceId, loadWorkspace, onProjectsChanged, onTaskUpdated]);

  const openFile = async (relPath: string) => {
    if (!workspaceId) return;
    const existing = tabs.find((t) => t.path === relPath);
    if (existing) {
      setActiveFilePath(relPath);
      setMobilePane('editor');
      return;
    }
    try {
      const read = await readProjectFile(workspaceId, relPath);
      setTabs((prev) => [
        ...prev,
        { path: read.path, content: read.content, savedContent: read.content },
      ]);
      setActiveFilePath(read.path);
      setMobilePane('editor');
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to open file.');
    }
  };

  const handleSaveFile = async (relPath: string) => {
    if (!workspaceId) return;
    const tab = tabs.find((t) => t.path === relPath);
    if (!tab) return;
    setTabs((prev) => prev.map((t) => (t.path === relPath ? { ...t, saving: true } : t)));
    try {
      await writeProjectFile(workspaceId, relPath, tab.content);
      setTabs((prev) =>
        prev.map((t) =>
          t.path === relPath ? { ...t, savedContent: t.content, saving: false } : t
        )
      );
      setStatusMessage(`Saved ${relPath}`);
      const [nextDiags, nextMeta] = await Promise.all([
        fetchBuilderDiagnostics(workspaceId).catch(() => []),
        fetchBuilderMeta(workspaceId).catch(() => null),
      ]);
      setDiagnostics(nextDiags);
      setMeta(nextMeta);
      if (preview.status === 'running') {
        setPreviewKey((k) => k + 1);
      }
      onProjectsChanged();
    } catch (err) {
      setTabs((prev) => prev.map((t) => (t.path === relPath ? { ...t, saving: false } : t)));
      setErrorBanner(err instanceof Error ? err.message : 'Failed to save file.');
    }
  };

  const refreshTreeAndMeta = async () => {
    if (!workspaceId) return;
    const [nextTree, nextDiags, nextMeta] = await Promise.all([
      fetchBuilderTree(workspaceId).catch(() => []),
      fetchBuilderDiagnostics(workspaceId).catch(() => []),
      fetchBuilderMeta(workspaceId).catch(() => null),
    ]);
    setTree(nextTree);
    setDiagnostics(nextDiags);
    setMeta(nextMeta);
  };

  const handleCreateEntry = async () => {
    if (!workspaceId || !newEntryMode || !newEntryPath.trim()) return;
    const clean = newEntryPath.trim().replace(/^\/+/, '');
    try {
      if (newEntryMode === 'folder') {
        await createBuilderFolder(workspaceId, clean);
        setExpandedFolders((prev) => new Set(prev).add(clean));
        setStatusMessage(`Created folder ${clean}/`);
      } else {
        await writeProjectFile(workspaceId, clean, '');
        setStatusMessage(`Created file ${clean}`);
        await openFile(clean);
      }
      setNewEntryMode(null);
      setNewEntryPath('');
      await refreshTreeAndMeta();
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to create entry.');
    }
  };

  const handleDeleteEntry = async (relPath: string) => {
    if (!workspaceId) return;
    setConfirmDeletePath(null);
    try {
      await deleteBuilderEntry(workspaceId, relPath);
      setTabs((prev) => prev.filter((t) => t.path !== relPath && !t.path.startsWith(`${relPath}/`)));
      if (activeFilePath === relPath) setActiveFilePath(null);
      setStatusMessage(`Deleted ${relPath}`);
      await refreshTreeAndMeta();
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to delete entry.');
    }
  };

  const startRenameEntry = (relPath: string) => {
    setRenamingEntryPath(relPath);
    setRenameDraft(relPath);
  };

  const handleRenameSubmit = async (e: React.FormEvent, relPath: string) => {
    e.preventDefault();
    if (!workspaceId) return;
    const nextPath = renameDraft.trim();
    setRenamingEntryPath(null);
    if (!nextPath || nextPath === relPath) return;
    try {
      const res = await renameBuilderEntry(workspaceId, relPath, nextPath);
      setTabs((prev) =>
        prev.map((t) => (t.path === res.from ? { ...t, path: res.to } : t))
      );
      if (activeFilePath === res.from) setActiveFilePath(res.to);
      setStatusMessage(`Renamed ${res.from} → ${res.to}`);
      await refreshTreeAndMeta();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to rename entry.');
    }
  };

  const handleUploadChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !workspaceId) return;
    try {
      const uploaded = await uploadBuilderFile(workspaceId, file);
      setStatusMessage(`Uploaded ${uploaded.path}`);
      await refreshTreeAndMeta();
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      e.target.value = '';
    }
  };

  const handleSearch = async () => {
    if (!workspaceId || searchQuery.trim().length < 2) {
      setSearchMatches([]);
      return;
    }
    try {
      const matches = await searchBuilderFiles(workspaceId, searchQuery.trim());
      setSearchMatches(matches);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Search failed.');
    }
  };

  const handleRunCommand = async (cmdToRun?: string) => {
    if (!workspaceId) return;
    const cmd = (cmdToRun ?? commandInput).trim();
    if (!cmd) return;
    setRunningCmd(true);
    setBottomTab('terminal');
    setShowTerminal(true);
    if (!cmdToRun) setCommandInput('');
    setHistoryIndex(-1);
    try {
      const res = await execBuilderCommand(workspaceId, cmd);
      setCommandResults((prev) => [res, ...prev].slice(0, 20));
      const [hist, nextMeta] = await Promise.all([
        fetchBuilderCommandHistory(workspaceId).catch(() => []),
        fetchBuilderMeta(workspaceId).catch(() => null),
      ]);
      setCommandHistory(hist);
      setMeta(nextMeta);
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Command execution failed.');
    } finally {
      setRunningCmd(false);
    }
  };

  const handleStartPreview = async () => {
    if (!workspaceId) return;
    setBusyPreview(true);
    try {
      const next = await startProjectPreview(workspaceId);
      setPreview(next);
      setPreviewKey((k) => k + 1);
      setShowPreview(true);
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to start preview.');
    } finally {
      setBusyPreview(false);
    }
  };

  const handleStopPreview = async () => {
    if (!workspaceId) return;
    setBusyPreview(true);
    try {
      const next = await stopProjectPreview(workspaceId);
      setPreview(next);
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to stop preview.');
    } finally {
      setBusyPreview(false);
    }
  };

  const handleSaveProjectName = async () => {
    if (!workspaceId || !projectNameDraft.trim()) return;
    try {
      await updateBuilderProject(workspaceId, { title: projectNameDraft.trim() });
      setRenamingProject(false);
      setStatusMessage('Project renamed');
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to rename project.');
    }
  };

  const handleSendAgent = async () => {
    if (!workspaceId || !agentInput.trim()) return;
    setSendingAgent(true);
    const instruction = agentInput.trim();
    setAgentInput('');
    try {
      const task = await iterateProjectWorkspace(workspaceId, instruction);
      setLoadedAgentTask(task);
      onTaskUpdated?.(task);
      setAgentTurns((prev) => [
        ...prev,
        { role: 'user', text: instruction, timestamp: new Date().toISOString() },
      ]);
      setShowAgent(true);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to message Builder agent.');
    } finally {
      setSendingAgent(false);
    }
  };

  // Drag resize handlers
  const startResize = (kind: 'explorer' | 'preview' | 'terminal', startEvent: React.MouseEvent) => {
    startEvent.preventDefault();
    const startX = startEvent.clientX;
    const startY = startEvent.clientY;
    const initExplorer = explorerWidth;
    const initPreview = previewWidth;
    const initTerm = terminalHeight;

    const onMove = (e: MouseEvent) => {
      if (kind === 'explorer') {
        setExplorerWidth(Math.max(180, Math.min(420, initExplorer + (e.clientX - startX))));
      } else if (kind === 'preview') {
        setPreviewWidth(Math.max(260, Math.min(680, initPreview - (e.clientX - startX))));
      } else {
        setTerminalHeight(Math.max(120, Math.min(420, initTerm - (e.clientY - startY))));
      }
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const renderTreeNodes = (nodes: BuilderFileEntry[], depth = 0) =>
    nodes.map((node) => {
      const isExpanded = expandedFolders.has(node.path);
      const isSelected = activeFilePath === node.path;
      return (
        <div key={node.path}>
          <div
            className={`group flex items-center gap-1 rounded px-1.5 py-1 text-xs transition ${
              isSelected
                ? 'bg-cyan-500/15 text-cyan-200'
                : 'text-slate-300 hover:bg-slate-800/70'
            }`}
            style={{ paddingLeft: `${depth * 12 + 6}px` }}
          >
            <button
              type="button"
              onClick={() => {
                if (node.kind === 'folder') {
                  setExpandedFolders((prev) => {
                    const next = new Set(prev);
                    if (next.has(node.path)) next.delete(node.path);
                    else next.add(node.path);
                    return next;
                  });
                } else {
                  void openFile(node.path);
                }
              }}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              {node.kind === 'folder' ? (
                <>
                  {isExpanded ? (
                    <ChevronDown className="h-3 w-3 shrink-0 text-slate-500" />
                  ) : (
                    <ChevronRight className="h-3 w-3 shrink-0 text-slate-500" />
                  )}
                  {isExpanded ? (
                    <FolderOpen className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
                  ) : (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-cyan-400/80" />
                  )}
                </>
              ) : (
                <>
                  <span className="w-3 shrink-0" />
                  <FileText className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                </>
              )}
              <span className="truncate">{node.name}</span>
            </button>
            <div className={`${confirmDeletePath === node.path ? 'flex' : 'hidden group-hover:flex'} shrink-0 items-center gap-0.5`}>
              {confirmDeletePath === node.path ? (
                <>
                  <button
                    type="button"
                    onClick={() => void handleDeleteEntry(node.path)}
                    className="rounded bg-rose-600/80 px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-rose-500"
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeletePath(null)}
                    className="rounded bg-slate-700/80 px-1.5 py-0.5 text-[10px] font-medium text-slate-200 hover:bg-slate-600"
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <>
                  {node.kind === 'file' && (
                    <a
                      href={workspaceId ? getBuilderFileDownloadUrl(workspaceId, node.path) : '#'}
                      title="Download file"
                      className="rounded p-0.5 text-slate-500 hover:text-cyan-300"
                    >
                      <Download className="h-3 w-3" />
                    </a>
                  )}
                  <button
                    type="button"
                    onClick={() => startRenameEntry(node.path)}
                    title="Rename"
                    className="rounded p-0.5 text-slate-500 hover:text-cyan-300"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeletePath(node.path)}
                    title="Delete"
                    className="rounded p-0.5 text-slate-500 hover:text-rose-400"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </>
              )}
            </div>
          </div>
          {renamingEntryPath === node.path ? (
            <form
              onSubmit={(e) => void handleRenameSubmit(e, node.path)}
              className="flex items-center gap-1 py-1 pr-2"
              style={{ paddingLeft: `${depth * 12 + 12}px` }}
            >
              <input
                type="text"
                autoFocus
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setRenamingEntryPath(null);
                }}
                aria-label="New relative path"
                className="min-w-0 flex-1 rounded border border-cyan-500/50 bg-slate-950 px-1.5 py-0.5 font-mono text-[11px] text-slate-100 focus:outline-none"
              />
              <button
                type="submit"
                className="rounded bg-cyan-500/20 px-1.5 py-0.5 text-[10px] font-medium text-cyan-200 hover:bg-cyan-500/30"
              >
                Save
              </button>
            </form>
          ) : null}
          {node.kind === 'folder' && isExpanded && node.children && node.children.length > 0 && (
            <div>{renderTreeNodes(node.children, depth + 1)}</div>
          )}
        </div>
      );
    });

  if (!workspaceId) {
    return (
      <div className="flex min-h-[540px] flex-col items-center justify-center rounded-2xl border border-slate-800/80 bg-[#070d1b] p-8 text-center">
        <Wrench className="mb-3 h-10 w-10 text-cyan-400" />
        <h2 className="font-display text-xl font-semibold text-white">B345T 44 AI Studio Builder</h2>
        <p className="mt-2 max-w-md text-sm text-slate-400">
          Isolated software development workspace with file explorer, syntax-highlighted editor, live preview, and workspace-confined terminal.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-3">
          <button
            type="button"
            onClick={onCreateNewProject}
            className="rounded-lg bg-cyan-500 px-4 py-2 text-sm font-semibold text-slate-950 transition hover:bg-cyan-400"
          >
            Create New Project
          </button>
          {projects.slice(0, 3).map((p) => (
            <button
              key={p.workspaceId}
              type="button"
              onClick={() => onSelectProject(p.workspaceId)}
              className="rounded-lg border border-slate-700 bg-slate-900/70 px-4 py-2 text-sm text-slate-200 hover:border-cyan-500/60"
            >
              Open {p.title}
            </button>
          ))}
        </div>
      </div>
    );
  }

  const iframeSrc =
    preview.status === 'running' && preview.previewPath
      ? `${preview.previewPath}${previewPath.replace(/^\/+/, '')}?v=${previewKey}`
      : null;

  const viewportWidthClass =
    viewport === 'mobile' ? 'w-[360px] max-w-full' : viewport === 'tablet' ? 'w-[768px] max-w-full' : 'w-full';

  return (
    <div className="flex h-[calc(100vh-116px)] min-h-[600px] flex-col overflow-hidden rounded-xl border border-cyan-500/20 bg-[#050811] text-slate-100">
      {/* 1. TOP APPLICATION TOOLBAR */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/90 bg-[#080f1f] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="shrink-0 rounded border border-cyan-500/35 bg-cyan-500/10 px-2 py-0.5 text-[11px] font-semibold tracking-wide text-cyan-300">
            BUILDER IDE
          </span>
          <select
            value={workspaceId}
            onChange={(e) => onSelectProject(e.target.value)}
            aria-label="Active Builder project"
            className="max-w-[180px] rounded border border-slate-700/80 bg-slate-950 px-2 py-1 text-xs text-slate-200 outline-none focus:border-cyan-500"
          >
            {projects.map((p) => (
              <option key={p.workspaceId} value={p.workspaceId}>
                {p.title}
              </option>
            ))}
          </select>
          {renamingProject ? (
            <div className="flex items-center gap-1">
              <input
                value={projectNameDraft}
                onChange={(e) => setProjectNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSaveProjectName();
                  if (e.key === 'Escape') setRenamingProject(false);
                }}
                className="w-40 rounded border border-cyan-500/60 bg-slate-950 px-2 py-0.5 text-xs text-white outline-none"
              />
              <button
                type="button"
                onClick={() => void handleSaveProjectName()}
                className="rounded bg-cyan-500 px-2 py-0.5 text-[11px] font-medium text-slate-950"
              >
                Save
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setProjectNameDraft(activeProject?.title ?? '');
                setRenamingProject(true);
              }}
              title="Rename project"
              className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-cyan-300"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          )}
          <span className="hidden text-[11px] text-slate-500 md:inline">
            {activeProject?.buildStatus ?? 'ready'}
            {' · '}
            {meta ? `${meta.diagnosticsCount.errors} err` : 'syncing'}
            {' · '}
            {preview.status}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleRunCommand('npm test')}
            className="whitespace-nowrap rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-200 hover:border-cyan-500/60"
          >
            Run Tests
          </button>
          <button
            type="button"
            onClick={preview.status === 'running' ? handleStopPreview : handleStartPreview}
            disabled={busyPreview}
            className={`inline-flex items-center gap-1 whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium ${
              preview.status === 'running'
                ? 'border border-rose-500/40 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                : 'bg-cyan-500 text-slate-950 hover:bg-cyan-400'
            }`}
          >
            {preview.status === 'running' ? (
              <>
                <Square className="h-3 w-3" /> Stop
              </>
            ) : (
              <>
                <Play className="h-3 w-3" /> Preview
              </>
            )}
          </button>
          <a
            href={getBuilderExportUrl(workspaceId)}
            className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-200 hover:border-cyan-500/60"
          >
            <Download className="h-3 w-3" /> Export
          </a>
          <div className="hidden items-center gap-1 border-l border-slate-800 pl-2 lg:flex">
            <button
              type="button"
              onClick={() => setShowExplorer((v) => !v)}
              className={`rounded px-2 py-1 text-[11px] ${showExplorer ? 'bg-slate-800 text-cyan-300' : 'text-slate-500'}`}
            >
              Files
            </button>
            <button
              type="button"
              onClick={() => setShowPreview((v) => !v)}
              className={`rounded px-2 py-1 text-[11px] ${showPreview ? 'bg-slate-800 text-cyan-300' : 'text-slate-500'}`}
            >
              Preview
            </button>
            <button
              type="button"
              onClick={() => setShowTerminal((v) => !v)}
              className={`rounded px-2 py-1 text-[11px] ${showTerminal ? 'bg-slate-800 text-cyan-300' : 'text-slate-500'}`}
            >
              Terminal
            </button>
            <button
              type="button"
              onClick={() => setShowAgent((v) => !v)}
              className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] ${showAgent ? 'bg-cyan-500/20 text-cyan-200' : 'text-slate-400 hover:text-slate-200'}`}
            >
              <Bot className="h-3 w-3" /> Agent
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Pane Switcher */}
      <div className="flex border-b border-slate-800/80 bg-[#080e1c] text-xs lg:hidden">
        {(['files', 'editor', 'preview', 'terminal', 'agent'] as MobilePane[]).map((pane) => (
          <button
            key={pane}
            type="button"
            onClick={() => setMobilePane(pane)}
            className={`flex-1 py-2 capitalize ${
              mobilePane === pane ? 'border-b-2 border-cyan-400 text-cyan-200' : 'text-slate-500'
            }`}
          >
            {pane}
          </button>
        ))}
      </div>

      {/* Active Agent Execution / Honest Failure Status */}
      {activeAgentTask &&
      (activeAgentTask.status === 'running' ||
        activeAgentTask.status === 'failed' ||
        activeAgentTask.buildResult?.buildStatus === 'blocked' ||
        activeAgentTask.buildResult?.buildStatus === 'build_failed') ? (
        <div
          role={activeAgentTask.status === 'failed' ? 'alert' : 'status'}
          className={`flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-xs ${
            activeAgentTask.status === 'running'
              ? 'border-cyan-500/30 bg-cyan-950/25 text-cyan-100'
              : 'border-rose-500/35 bg-rose-950/35 text-rose-100'
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            <Bot className="h-3.5 w-3.5 shrink-0" />
            <span className="font-medium capitalize">
              {activeAgentTask.status === 'running'
                ? `${activeAgentTask.stage.replace(/_/g, ' ')}`
                : 'Build failed'}
            </span>
            <span className="truncate opacity-85">
              {activeAgentTask.summary ||
                activeAgentTask.warnings?.[0] ||
                'Autonomous development update'}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowAgent((v) => !v)}
              className="rounded border border-white/15 px-2 py-0.5 text-[11px] hover:bg-white/10"
            >
              {showAgent ? 'Hide Agent' : 'View Activity'}
            </button>
            {activeAgentTask.status === 'running' && onCancelTask ? (
              <button
                type="button"
                onClick={() => onCancelTask(activeAgentTask.taskId)}
                className="rounded border border-rose-400/40 px-2 py-0.5 text-[11px] text-rose-200 hover:bg-rose-500/20"
              >
                Cancel
              </button>
            ) : null}
            {activeAgentTask.status === 'failed' && onRetryTask ? (
              <button
                type="button"
                onClick={() => onRetryTask(activeAgentTask.taskId)}
                className="rounded bg-rose-500 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-rose-400"
              >
                Retry
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Transient feedback */}
      {(errorBanner || statusMessage) && (
        <div
          className={`flex items-center justify-between border-b px-3 py-1 text-xs ${
            errorBanner
              ? 'border-rose-500/30 bg-rose-950/30 text-rose-200'
              : 'border-cyan-500/20 bg-cyan-950/20 text-cyan-200'
          }`}
        >
          <span>{errorBanner || statusMessage}</span>
          <button
            type="button"
            onClick={() => {
              setErrorBanner(null);
              setStatusMessage(null);
            }}
            className="text-[11px] opacity-80 hover:opacity-100"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main IDE Horizontal Split */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 2. LEFT PROJECT & FILE EXPLORER */}
        <aside
          className={`${showExplorer ? 'flex' : 'hidden'} ${mobilePane === 'files' ? 'flex w-full' : 'hidden lg:flex'} shrink-0 flex-col border-r border-slate-800/80 bg-[#080e1c]`}
          style={{ width: typeof window !== 'undefined' && window.innerWidth >= 1024 ? `${explorerWidth}px` : undefined }}
        >
          <div className="flex border-b border-slate-800/80 text-[11px]">
            {(['files', 'search', 'tools'] as LeftTab[]).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setLeftTab(t)}
                className={`flex-1 py-2 font-medium capitalize ${
                  leftTab === t ? 'border-b border-cyan-400 text-cyan-200' : 'text-slate-500 hover:text-slate-300'
                }`}
              >
                {t}
              </button>
            ))}
          </div>

          {leftTab === 'files' && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex items-center justify-between border-b border-slate-800/60 px-2 py-1.5">
                <span className="truncate text-[10px] font-medium uppercase tracking-wider text-slate-500">
                  Workspace Tree
                </span>
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => setNewEntryMode('file')}
                    title="New File"
                    className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-cyan-300"
                  >
                    <FilePlus className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewEntryMode('folder')}
                    title="New Folder"
                    className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-cyan-300"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => uploadInputRef.current?.click()}
                    title="Upload File"
                    className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-cyan-300"
                  >
                    <Upload className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void refreshTreeAndMeta()}
                    title="Refresh Explorer"
                    className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-cyan-300"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                  <input
                    ref={uploadInputRef}
                    type="file"
                    onChange={handleUploadChange}
                    className="hidden"
                  />
                </div>
              </div>

              {newEntryMode && (
                <div className="flex items-center gap-1 border-b border-slate-800/60 bg-slate-950 p-1.5">
                  <input
                    autoFocus
                    value={newEntryPath}
                    onChange={(e) => setNewEntryPath(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleCreateEntry();
                      if (e.key === 'Escape') {
                        setNewEntryMode(null);
                        setNewEntryPath('');
                      }
                    }}
                    placeholder={newEntryMode === 'folder' ? 'src/components' : 'src/utils.js'}
                    className="min-w-0 flex-1 rounded border border-cyan-500/50 bg-slate-900 px-2 py-1 text-xs text-white outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handleCreateEntry()}
                    className="rounded bg-cyan-500 px-2 py-1 text-[11px] font-medium text-slate-950"
                  >
                    Add
                  </button>
                </div>
              )}

              <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                {loading && tree.length === 0 ? (
                  <p className="p-2 text-xs text-slate-500">Loading workspace...</p>
                ) : tree.length === 0 ? (
                  <p className="p-2 text-xs text-slate-500">
                    No files yet. Create a file or ask the Builder Agent to scaffold this project.
                  </p>
                ) : (
                  renderTreeNodes(tree)
                )}
              </div>
              <div className="border-t border-slate-800/70 px-2.5 py-1.5 font-mono text-[10px] text-slate-500">
                projects/{workspaceId}/
              </div>
            </div>
          )}

          {leftTab === 'search' && (
            <div className="flex min-h-0 flex-1 flex-col p-2">
              <div className="flex gap-1">
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleSearch();
                  }}
                  placeholder="Search project files..."
                  className="min-w-0 flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-white outline-none focus:border-cyan-500"
                />
                <button
                  type="button"
                  onClick={() => void handleSearch()}
                  className="rounded border border-slate-700 bg-slate-900 px-2 text-slate-300 hover:border-cyan-500/60"
                >
                  <Search className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="mt-2 min-h-0 flex-1 space-y-1 overflow-y-auto">
                {searchMatches.length === 0 ? (
                  <p className="text-[11px] text-slate-500">Enter 2+ characters and press Enter.</p>
                ) : (
                  searchMatches.map((m, idx) => (
                    <button
                      key={`${m.path}-${m.line}-${idx}`}
                      type="button"
                      onClick={() => void openFile(m.path)}
                      className="block w-full rounded border border-slate-800/80 bg-slate-950/70 p-2 text-left text-[11px] hover:border-cyan-500/50"
                    >
                      <div className="font-mono text-cyan-300">
                        {m.path}:{m.line}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-slate-400">{m.preview}</div>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}

          {leftTab === 'tools' && (
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 text-xs">
              <section>
                <h4 className="mb-1.5 flex items-center gap-1.5 font-semibold text-slate-200">
                  <Package className="h-3.5 w-3.5 text-cyan-400" /> Dependencies
                </h4>
                {meta?.dependencies.hasPackageJson ? (
                  <div className="space-y-1 text-[11px] text-slate-400">
                    <div>
                      {meta.dependencies.name ?? 'package'} · v{meta.dependencies.version ?? '0.0.0'}
                    </div>
                    {Object.keys(meta.dependencies.scripts).length > 0 && (
                      <div className="mt-1 space-y-0.5">
                        {Object.entries(meta.dependencies.scripts).map(([k, v]) => (
                          <div key={k} className="truncate font-mono text-slate-300">
                            {k}: <span className="text-slate-500">{v}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    {Object.keys(meta.dependencies.dependencies).length > 0 ? (
                      Object.entries(meta.dependencies.dependencies).map(([k, v]) => (
                        <div key={k} className="font-mono text-slate-300">
                          {k}@{v}
                        </div>
                      ))
                    ) : (
                      <div className="text-slate-500">Zero runtime dependencies.</div>
                    )}
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-500">No package.json in workspace.</p>
                )}
              </section>

              <section>
                <h4 className="mb-1.5 flex items-center gap-1.5 font-semibold text-slate-200">
                  <GitBranch className="h-3.5 w-3.5 text-cyan-400" /> Git Integration
                </h4>
                <p className="text-[11px] text-slate-400">{meta?.git.summary ?? 'Unavailable'}</p>
                {meta?.git.branch && (
                  <p className="mt-0.5 font-mono text-[11px] text-cyan-300">{meta.git.branch}</p>
                )}
              </section>

              <section>
                <h4 className="mb-1.5 font-semibold text-slate-200">Environment Config Keys</h4>
                {meta?.envConfig.length ? (
                  meta.envConfig.map((envFile) => (
                    <div key={envFile.file} className="space-y-0.5">
                      <div className="font-mono text-[11px] text-slate-300">{envFile.file}</div>
                      {envFile.keys.map((k) => (
                        <div key={k.key} className="font-mono text-[10px] text-slate-500">
                          {k.key} ({k.hasDefault ? 'default set' : 'required'})
                        </div>
                      ))}
                    </div>
                  ))
                ) : (
                  <p className="text-[11px] text-slate-500">No .env.example detected.</p>
                )}
              </section>
            </div>
          )}
        </aside>

        {/* Left Splitter */}
        {showExplorer && (
          <div
            onMouseDown={(e) => startResize('explorer', e)}
            className="hidden w-1 shrink-0 cursor-col-resize bg-transparent transition hover:bg-cyan-500/40 lg:block"
          />
        )}

        {/* Center Stack: Editor + Bottom Terminal */}
        <div
          className={`${mobilePane === 'editor' || mobilePane === 'terminal' ? 'flex' : 'hidden lg:flex'} min-w-0 flex-1 flex-col`}
        >
          {/* 3. CENTRAL CODE EDITOR */}
          <div className={`${mobilePane === 'terminal' ? 'hidden lg:flex' : 'flex'} min-h-0 flex-1 flex-col`}>
            <CodeEditorPanel
              tabs={tabs}
              activePath={activeFilePath}
              diagnostics={diagnostics}
              onSelectTab={setActiveFilePath}
              onCloseTab={(p) => {
                setTabs((prev) => {
                  const next = prev.filter((t) => t.path !== p);
                  if (activeFilePath === p) {
                    setActiveFilePath(next[next.length - 1]?.path ?? null);
                  }
                  return next;
                });
              }}
              onChangeContent={(p, content) =>
                setTabs((prev) => prev.map((t) => (t.path === p ? { ...t, content } : t)))
              }
              onSaveFile={(p) => void handleSaveFile(p)}
              onDownloadFile={(p) => {
                window.location.href = getBuilderFileDownloadUrl(workspaceId, p);
              }}
            />
          </div>

          {/* Horizontal Splitter */}
          {showTerminal && (
            <div
              onMouseDown={(e) => startResize('terminal', e)}
              className="hidden h-1 shrink-0 cursor-row-resize border-t border-slate-800/80 transition hover:bg-cyan-500/40 lg:block"
            />
          )}

          {/* 5. BOTTOM TERMINAL & EXECUTION PANEL */}
          {(showTerminal || mobilePane === 'terminal') && (
            <section
              className={`${mobilePane === 'terminal' ? 'flex flex-1 lg:flex-none' : 'hidden lg:flex'} shrink-0 flex-col border-t border-slate-800/80 bg-[#070d19]`}
              style={{ height: typeof window !== 'undefined' && window.innerWidth >= 1024 ? `${terminalHeight}px` : undefined }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 bg-[#091022] px-3 py-1.5 text-[11px]">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setBottomTab('terminal')}
                    className={`inline-flex items-center gap-1 font-medium ${bottomTab === 'terminal' ? 'text-cyan-300' : 'text-slate-500 hover:text-slate-300'}`}
                  >
                    <Terminal className="h-3 w-3" /> Terminal
                  </button>
                  <button
                    type="button"
                    onClick={() => setBottomTab('problems')}
                    className={`inline-flex items-center gap-1 font-medium ${bottomTab === 'problems' ? 'text-cyan-300' : 'text-slate-500 hover:text-slate-300'}`}
                  >
                    <AlertCircle className="h-3 w-3" /> Problems ({diagnostics.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setBottomTab('logs')}
                    className={`font-medium ${bottomTab === 'logs' ? 'text-cyan-300' : 'text-slate-500 hover:text-slate-300'}`}
                  >
                    Logs ({meta?.logs.length ?? 0})
                  </button>
                </div>
                <div className="hidden items-center gap-1 sm:flex">
                  {QUICK_COMMANDS.map((qc) => (
                    <button
                      key={qc.cmd}
                      type="button"
                      disabled={runningCmd}
                      onClick={() => void handleRunCommand(qc.cmd)}
                      className="rounded border border-slate-800 bg-slate-950 px-1.5 py-0.5 text-[10px] text-slate-400 hover:border-cyan-500/50 hover:text-cyan-200"
                    >
                      {qc.label}
                    </button>
                  ))}
                </div>
              </div>

              {bottomTab === 'terminal' && (
                <div className="flex min-h-0 flex-1 flex-col">
                  <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5 font-mono text-[11.5px]">
                    {commandResults.length === 0 ? (
                      <p className="text-slate-500">
                        Confined Builder terminal ({meta?.rootPathLabel ?? `projects/${workspaceId}/`}). Offline policy enabled; CTF network gateway denied.
                      </p>
                    ) : (
                      commandResults.map((res, idx) => (
                        <div key={`${res.executedAt}-${idx}`} className="border-b border-slate-800/60 pb-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-cyan-300">$ {res.command}</span>
                            <span
                              className={`tabular-nums text-[10px] ${
                                res.status === 'passed'
                                  ? 'text-emerald-400'
                                  : res.status === 'blocked'
                                    ? 'text-amber-400'
                                    : 'text-rose-400'
                              }`}
                            >
                              exit {res.exitCode} · {res.durationMs}ms
                            </span>
                          </div>
                          {res.stdout && (
                            <pre className="mt-1 whitespace-pre-wrap text-slate-200">{res.stdout}</pre>
                          )}
                          {res.stderr && (
                            <pre className="mt-1 whitespace-pre-wrap text-rose-300">{res.stderr}</pre>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                  <div className="flex items-center gap-2 border-t border-slate-800/80 bg-[#050811] px-2.5 py-1.5">
                    <span className="font-mono text-xs text-cyan-400">$</span>
                    <input
                      value={commandInput}
                      onChange={(e) => setCommandInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !runningCmd) void handleRunCommand();
                        if (e.key === 'ArrowUp' && commandHistory.length > 0) {
                          e.preventDefault();
                          const nextIdx = Math.min(commandHistory.length - 1, historyIndex + 1);
                          setHistoryIndex(nextIdx);
                          setCommandInput(commandHistory[nextIdx]?.command ?? '');
                        }
                        if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          const nextIdx = historyIndex - 1;
                          setHistoryIndex(Math.max(-1, nextIdx));
                          setCommandInput(nextIdx >= 0 ? commandHistory[nextIdx]?.command ?? '' : '');
                        }
                      }}
                      placeholder="ls, node --test, npm test, npm run build, node --check app.js, git status"
                      className="min-w-0 flex-1 bg-transparent font-mono text-xs text-slate-100 outline-none placeholder:text-slate-600"
                    />
                    <button
                      type="button"
                      disabled={runningCmd || !commandInput.trim()}
                      onClick={() => void handleRunCommand()}
                      className="rounded bg-cyan-500/20 px-2.5 py-0.5 text-[11px] font-medium text-cyan-200 hover:bg-cyan-500/30 disabled:opacity-40"
                    >
                      {runningCmd ? 'Running...' : 'Run'}
                    </button>
                  </div>
                </div>
              )}

              {bottomTab === 'problems' && (
                <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2.5 text-xs">
                  {diagnostics.length === 0 ? (
                    <p className="text-emerald-400">No syntax or JSON errors detected in workspace.</p>
                  ) : (
                    diagnostics.map((d, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => void openFile(d.path)}
                        className="flex w-full items-start gap-2 rounded border border-slate-800/80 bg-slate-950/60 px-2.5 py-1.5 text-left hover:border-cyan-500/40"
                      >
                        <AlertCircle
                          className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${d.severity === 'error' ? 'text-rose-400' : 'text-amber-400'}`}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="font-mono text-[11px] text-slate-200">
                            {d.path}:{d.line} · {d.source}
                          </div>
                          <div className="text-[11px] text-slate-400">{d.message}</div>
                        </div>
                      </button>
                    ))
                  )}
                </div>
              )}

              {bottomTab === 'logs' && (
                <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2.5 font-mono text-[11px]">
                  {meta?.logs.length ? (
                    meta.logs.map((l, idx) => (
                      <div key={idx} className="flex gap-2">
                        <span className="shrink-0 text-slate-600">{l.timestamp.slice(11, 19)}</span>
                        <span
                          className={
                            l.level === 'error'
                              ? 'text-rose-300'
                              : l.level === 'warn'
                                ? 'text-amber-300'
                                : 'text-slate-300'
                          }
                        >
                          {l.message}
                        </span>
                      </div>
                    ))
                  ) : (
                    <p className="text-slate-500">No workspace logs recorded yet.</p>
                  )}
                </div>
              )}
            </section>
          )}
        </div>

        {/* Right Preview Splitter */}
        {showPreview && (
          <div
            onMouseDown={(e) => startResize('preview', e)}
            className="hidden w-1 shrink-0 cursor-col-resize bg-transparent transition hover:bg-cyan-500/40 lg:block"
          />
        )}

        {/* 4. RIGHT LIVE PREVIEW PANEL */}
        <section
          className={`${showPreview ? 'flex' : 'hidden'} ${mobilePane === 'preview' ? 'flex w-full' : 'hidden lg:flex'} shrink-0 flex-col border-l border-slate-800/80 bg-[#080e1c]`}
          style={{ width: typeof window !== 'undefined' && window.innerWidth >= 1024 ? `${previewWidth}px` : undefined }}
        >
          <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 px-2.5 py-1.5">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="text-[11px] font-medium text-slate-300">Live Preview</span>
              <input
                value={previewPath}
                onChange={(e) => setPreviewPath(e.target.value)}
                placeholder="/"
                aria-label="Preview path"
                className="w-16 flex-1 rounded border border-slate-800 bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-300 outline-none focus:border-cyan-500"
              />
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() => setViewport('desktop')}
                title="Desktop viewport"
                className={`rounded p-1 ${viewport === 'desktop' ? 'bg-slate-800 text-cyan-300' : 'text-slate-500'}`}
              >
                <Monitor className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setViewport('tablet')}
                title="Tablet viewport"
                className={`rounded p-1 ${viewport === 'tablet' ? 'bg-slate-800 text-cyan-300' : 'text-slate-500'}`}
              >
                <Tablet className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setViewport('mobile')}
                title="Mobile viewport"
                className={`rounded p-1 ${viewport === 'mobile' ? 'bg-slate-800 text-cyan-300' : 'text-slate-500'}`}
              >
                <Smartphone className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setPreviewKey((k) => k + 1)}
                title="Refresh preview"
                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-cyan-300"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
              {iframeSrc && (
                <a
                  href={iframeSrc}
                  target="_blank"
                  rel="noreferrer"
                  title="Open preview in new tab"
                  className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-cyan-300"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
            </div>
          </div>

          {preview.error && (
            <div className="border-b border-rose-500/30 bg-rose-950/30 px-3 py-1.5 text-[11px] text-rose-200">
              {preview.error}
            </div>
          )}

          <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-[#03060d] p-2">
            {iframeSrc ? (
              <iframe
                key={iframeSrc}
                src={iframeSrc}
                title="Live Project Preview"
                sandbox="allow-scripts allow-forms allow-same-origin"
                className={`h-full min-h-[380px] rounded border border-slate-800 bg-white ${viewportWidthClass}`}
              />
            ) : (
              <div className="flex h-full flex-col items-center justify-center p-6 text-center">
                <Play className="mb-3 h-7 w-7 text-slate-600" />
                <p className="text-xs font-medium text-slate-300">Preview server stopped</p>
                <p className="mt-1 max-w-[220px] text-[11px] text-slate-500">
                  Run the live static or Node.js project directly from your isolated workspace.
                </p>
                <button
                  type="button"
                  onClick={() => void handleStartPreview()}
                  disabled={busyPreview}
                  className="mt-4 rounded-lg bg-cyan-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
                >
                  {busyPreview ? 'Starting...' : 'Start Live Preview'}
                </button>
              </div>
            )}
          </div>

          {preview.logs.length > 0 && (
            <div className="max-h-20 overflow-y-auto border-t border-slate-800/80 bg-[#050811] px-2.5 py-1.5 font-mono text-[10px] text-slate-400">
              {preview.logs.slice(-4).map((l, i) => (
                <div key={i} className="truncate">
                  {l}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 6. COLLAPSIBLE AUTONOMOUS BUILDER AGENT DRAWER */}
        {(showAgent || mobilePane === 'agent') && (
          <aside
            className={`${mobilePane === 'agent' ? 'flex w-full' : 'hidden lg:flex w-80'} shrink-0 flex-col border-l border-cyan-500/20 bg-[#080f1f]`}
          >
            <div className="flex items-center justify-between border-b border-slate-800/80 px-3 py-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-semibold text-cyan-200">
                <Bot className="h-3.5 w-3.5" /> Builder Agent
              </span>
              {activeAgentTask?.status === 'running' && (
                <span className="text-[10px] text-cyan-400">{activeAgentTask.stage.replace(/_/g, ' ')}</span>
              )}
            </div>
            <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3 text-xs">
              {agentTurns.length === 0 ? (
                <p className="text-slate-500">
                  Ask the Builder Agent to inspect files, add features, write tests, or fix errors in this project. Context persists between messages.
                </p>
              ) : (
                agentTurns.map((turn, idx) => (
                  <div
                    key={idx}
                    className={`rounded-lg p-2.5 ${
                      turn.role === 'user'
                        ? 'ml-4 border border-cyan-500/25 bg-cyan-500/10 text-cyan-50'
                        : 'mr-2 border border-slate-800 bg-slate-950/70 text-slate-200'
                    }`}
                  >
                    <p className="whitespace-pre-wrap leading-relaxed">{turn.text}</p>
                    {turn.summary && (
                      <p className="mt-1 text-[10px] text-slate-400">{turn.summary}</p>
                    )}
                  </div>
                ))
              )}
              {activeAgentTask?.specialists && activeAgentTask.specialists.length > 0 && (
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-950/60 p-2 text-[11px]">
                  <div className="flex items-center justify-between text-slate-300">
                    <span className="font-semibold">Specialists</span>
                    <span className="font-mono text-[10px] uppercase text-cyan-300">
                      {activeAgentTask.status}
                    </span>
                  </div>
                  {activeAgentTask.specialists.map((spec) => (
                    <div
                      key={spec.role}
                      className="flex items-center justify-between gap-2 text-slate-400"
                    >
                      <span className="truncate">{spec.displayName}</span>
                      <span
                        className={
                          spec.status === 'completed'
                            ? 'text-emerald-300'
                            : spec.status === 'running'
                              ? 'text-cyan-300'
                              : spec.status === 'failed'
                                ? 'text-rose-300'
                                : 'text-slate-500'
                        }
                      >
                        {spec.status}
                      </span>
                    </div>
                  ))}
                  {activeAgentTask.status === 'failed' && activeAgentTask.summary && (
                    <p className="pt-1 text-rose-300">{activeAgentTask.summary}</p>
                  )}
                </div>
              )}
            </div>
            <div className="border-t border-slate-800/80 p-2">
              <div className="flex gap-1.5">
                <textarea
                  rows={2}
                  value={agentInput}
                  onChange={(e) => setAgentInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendAgent();
                    }
                  }}
                  placeholder="Request edits, tests, or bug fixes..."
                  className="min-w-0 flex-1 resize-none rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white outline-none focus:border-cyan-500"
                />
                <button
                  type="button"
                  disabled={sendingAgent || !agentInput.trim()}
                  onClick={() => void handleSendAgent()}
                  className="rounded-lg bg-cyan-500 px-3 text-slate-950 hover:bg-cyan-400 disabled:opacity-40"
                >
                  <Send className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
};
