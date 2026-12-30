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
  Globe,
  Hammer,
  Loader2,
  Monitor,
  Package,
  PanelBottom,
  PanelLeft,
  PanelRight,
  Pencil,
  Play,
  RefreshCw,
  Search,
  Send,
  Shield,
  Smartphone,
  Square,
  Tablet,
  Terminal,
  TestTube2,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  ArchitectureOverviewResponse,
  BuilderCommandHistoryEntry,
  BuilderCommandResult,
  BuilderDiagnosticItem,
  BuilderFileEntry,
  BuilderProjectMeta,
  BuilderSearchMatch,
  Challenge,
  CtfAcquisitionSummary,
  CtfWorkspaceFileEntry,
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
  fetchCtfAcquisition,
  fetchCtfWorkspaceFile,
  fetchCtfWorkspaceTree,
  fetchDualTask,
  fetchDualTasks,
  fetchProjectWorkspace,
  getBuilderExportUrl,
  getBuilderFileDownloadUrl,
  getChallengeFileDownloadUrl,
  iterateProjectWorkspace,
  probeChallengeInstance,
  readProjectFile,
  renameBuilderEntry,
  searchBuilderFiles,
  startProjectPreview,
  stopProjectPreview,
  triggerCtfResourceAcquisition,
  updateBuilderProject,
  uploadBuilderFile,
  writeProjectFile,
} from '@/api/client';
import { ChallengeIntelligencePanel } from './ChallengeIntelligencePanel';
import { CodeEditorPanel, type OpenEditorTab } from './CodeEditorPanel';
import { EvidenceWorkspacePanel } from './EvidenceWorkspacePanel';
import { VerificationReportPanel } from './VerificationReportPanel';
import { WorkspaceTerminalPanel } from './WorkspaceTerminalPanel';

export type UnifiedWorkspaceType = 'project' | 'challenge';

export interface UnifiedWorkspaceViewProps {
  workspaceType: UnifiedWorkspaceType;
  projectId: string | null;
  challengeId: string | null;
  projects: ProjectWorkspaceSummary[];
  challenges: Challenge[];
  architecture?: ArchitectureOverviewResponse | null;
  selectedModelId?: string;
  handedOffTask?: PublicDualTaskResult | null;
  onTaskUpdated?: (task: PublicDualTaskResult) => void;
  onCancelTask?: (taskId: string) => void;
  onRetryTask?: (taskId: string) => void;
  onSelectProject: (workspaceId: string) => void;
  onSelectChallenge: (challengeId: string) => void;
  onCreateNewProject: () => void;
  onCreateNewChallenge: () => void;
  onUploadChallengeFile: (challengeId: string, file: File) => Promise<void>;
  onDeleteChallengeFile: (challengeId: string, fileId: string) => Promise<void>;
  onChallengeUpdated: (challenge: Challenge) => void;
  onProjectsChanged: () => void;
}

type LeftTab = 'files' | 'search' | 'resources';
type ProjectRightTab = 'preview' | 'assistant';
type ChallengeRightTab = 'overview' | 'evidence' | 'analysis' | 'report' | 'assistant';
type BottomTab = 'terminal' | 'problems' | 'logs' | 'activity';
type ViewportMode = 'desktop' | 'tablet' | 'mobile';
type MobilePane = 'files' | 'editor' | 'right' | 'terminal';

const QUICK_COMMANDS = [
  { label: 'List files', cmd: 'ls -la' },
  { label: 'Build', cmd: 'npm run build' },
  { label: 'Test', cmd: 'npm test' },
  { label: 'Type check', cmd: 'npx tsc --noEmit' },
  { label: 'Git status', cmd: 'git status' },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatStageLabel(stage: string, status: PublicDualTaskResult['status']): string {
  if (status === 'failed') return 'Stopped because of an error.';
  if (status === 'needs_clarification') return 'Waiting for your input.';
  if (status === 'completed') return 'Finished.';
  switch (stage) {
    case 'classifying':
    case 'analyzing':
      return 'Checking your request.';
    case 'planning':
      return 'Planning the changes.';
    case 'building':
    case 'executing':
    case 'applying':
      return 'Your application is being built.';
    case 'testing':
    case 'verifying':
      return 'Running tests and checking the result.';
    case 'acquiring':
      return 'Gathering challenge resources.';
    default:
      return stage ? `${stage.replace(/_/g, ' ')}.` : 'Working on it.';
  }
}

export const UnifiedWorkspaceView: React.FC<UnifiedWorkspaceViewProps> = ({
  workspaceType,
  projectId,
  challengeId,
  projects,
  challenges,
  architecture = null,
  selectedModelId = 'auto',
  handedOffTask = null,
  onTaskUpdated,
  onCancelTask,
  onRetryTask,
  onSelectProject,
  onSelectChallenge,
  onCreateNewProject,
  onCreateNewChallenge,
  onUploadChallengeFile,
  onDeleteChallengeFile,
  onChallengeUpdated,
  onProjectsChanged,
}) => {
  const isProject = workspaceType === 'project';
  const activeChallenge = useMemo(
    () => (challengeId ? challenges.find((c) => c.id === challengeId) ?? null : challenges[0] ?? null),
    [challenges, challengeId]
  );
  const activeProject = useMemo(
    () => (projectId ? projects.find((p) => p.workspaceId === projectId) ?? null : projects[0] ?? null),
    [projects, projectId]
  );
  const effectiveProjectId = isProject ? (activeProject?.workspaceId ?? projectId) : null;
  const effectiveChallengeId = !isProject ? (activeChallenge?.id ?? challengeId) : null;
  const activeWorkspaceId = isProject ? effectiveProjectId : effectiveChallengeId;

  // Shared editor & layout state
  const [tabs, setTabs] = useState<OpenEditorTab[]>([]);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [showExplorer, setShowExplorer] = useState(true);
  const [showRightPanel, setShowRightPanel] = useState(true);
  const [showBottomPanel, setShowBottomPanel] = useState(true);
  const [explorerWidth, setExplorerWidth] = useState(252);
  const [rightWidth, setRightWidth] = useState(410);
  const [bottomHeight, setBottomHeight] = useState(220);
  const [leftTab, setLeftTab] = useState<LeftTab>('files');
  const [projectRightTab, setProjectRightTab] = useState<ProjectRightTab>('preview');
  const [challengeRightTab, setChallengeRightTab] = useState<ChallengeRightTab>('overview');
  const [bottomTab, setBottomTab] = useState<BottomTab>('terminal');
  const [mobilePane, setMobilePane] = useState<MobilePane>('editor');

  // Transient feedback
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Project-specific state (kept isolated from challenge state)
  const [projectTree, setProjectTree] = useState<BuilderFileEntry[]>([]);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set(['src', 'tests']));
  const [diagnostics, setDiagnostics] = useState<BuilderDiagnosticItem[]>([]);
  const [meta, setMeta] = useState<BuilderProjectMeta | null>(null);
  const [preview, setPreview] = useState<ProjectPreviewState>({
    workspaceId: effectiveProjectId ?? '',
    status: 'stopped',
    logs: [],
  });
  const [previewKey, setPreviewKey] = useState(0);
  const [previewPath, setPreviewPath] = useState('');
  const [viewport, setViewport] = useState<ViewportMode>('desktop');
  const [busyPreview, setBusyPreview] = useState(false);
  const [renamingProject, setRenamingProject] = useState(false);
  const [projectNameDraft, setProjectNameDraft] = useState('');
  const [newEntryMode, setNewEntryMode] = useState<'file' | 'folder' | null>(null);
  const [newEntryPath, setNewEntryPath] = useState('');
  const [renamingEntryPath, setRenamingEntryPath] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState<BuilderSearchMatch[]>([]);
  const [commandInput, setCommandInput] = useState('');
  const [commandResults, setCommandResults] = useState<BuilderCommandResult[]>([]);
  const [commandHistory, setCommandHistory] = useState<BuilderCommandHistoryEntry[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [runningCmd, setRunningCmd] = useState(false);
  const [agentInput, setAgentInput] = useState('');
  const [agentTurns, setAgentTurns] = useState<ProjectConversationTurn[]>([]);
  const [sendingAgent, setSendingAgent] = useState(false);

  // Challenge-specific state (kept isolated from project state)
  const [challengeEntries, setChallengeEntries] = useState<CtfWorkspaceFileEntry[]>([]);
  const [acquisition, setAcquisition] = useState<CtfAcquisitionSummary | null>(null);
  const [acquiring, setAcquiring] = useState(false);
  const [uploadingChallenge, setUploadingChallenge] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeMessage, setProbeMessage] = useState<string | null>(null);
  const [intelRefreshNonce, setIntelRefreshNonce] = useState(0);
  const [policyRefreshNonce, setPolicyRefreshNonce] = useState(0);
  const [confirmDeleteFileId, setConfirmDeleteFileId] = useState<string | null>(null);
  const [challengeSearch, setChallengeSearch] = useState('');

  // Shared active task state for whichever workspace is open
  const [loadedTask, setLoadedTask] = useState<PublicDualTaskResult | null>(null);

  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const challengeUploadRef = useRef<HTMLInputElement | null>(null);
  const handedOffTaskRef = useRef(handedOffTask);
  const loadedKeyRef = useRef<string | null>(null);
  const tabsRef = useRef<OpenEditorTab[]>(tabs);

  useEffect(() => {
    handedOffTaskRef.current = handedOffTask;
  }, [handedOffTask]);

  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  const activeTask = useMemo(() => {
    if (
      handedOffTask &&
      handedOffTask.workspaceId === activeWorkspaceId &&
      (!loadedTask ||
        loadedTask.workspaceId !== activeWorkspaceId ||
        handedOffTask.taskId !== loadedTask.taskId ||
        handedOffTask.updatedAt >= loadedTask.updatedAt)
    ) {
      return handedOffTask;
    }
    return loadedTask && loadedTask.workspaceId === activeWorkspaceId ? loadedTask : null;
  }, [handedOffTask, loadedTask, activeWorkspaceId]);

  const openRouterConfigured = useMemo(() => {
    const provider = architecture?.providers?.find((p) => p.id === 'openrouter');
    return provider ? Boolean(provider.configured) : null;
  }, [architecture]);

  const openCodeStatus = architecture?.openCode ?? null;

  const loadProjectData = useCallback(async (id: string) => {
    const switchKey = `project:${id}`;
    const isSwitch = loadedKeyRef.current !== switchKey;
    if (isSwitch) setLoading(true);
    setErrorBanner(null);
    try {
      const [detail, fileTree, diags, projMeta, hist] = await Promise.all([
        fetchProjectWorkspace(id),
        fetchBuilderTree(id).catch(() => []),
        fetchBuilderDiagnostics(id).catch(() => []),
        fetchBuilderMeta(id).catch(() => null),
        fetchBuilderCommandHistory(id).catch(() => []),
      ]);
      setProjectTree(fileTree);
      setDiagnostics(diags);
      setMeta(projMeta);
      setPreview(detail.preview);
      setAgentTurns(detail.conversationTurns ?? []);
      setCommandHistory(hist);
      setProjectNameDraft(detail.summary.title);

      const currentHandedOff = handedOffTaskRef.current;
      const latestTask =
        currentHandedOff && currentHandedOff.workspaceId === id
          ? currentHandedOff
          : (detail.tasks?.[0] ?? null);
      setLoadedTask(latestTask);

      if (isSwitch || tabsRef.current.length === 0) {
        loadedKeyRef.current = switchKey;
        const firstFile =
          detail.files.find((f) =>
            /^(?:src\/)?(?:index\.html|app\.js|main\.js|App\.tsx|server\.mjs|server\.js)$/i.test(f.path)
          ) ?? detail.files[0];
        if (firstFile) {
          try {
            const read = await readProjectFile(id, firstFile.path);
            setTabs([
              {
                path: read.path,
                content: read.content,
                savedContent: read.content,
                readOnly: false,
              },
            ]);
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
      setErrorBanner(err instanceof Error ? err.message : 'Unable to load project workspace.');
    } finally {
      if (isSwitch) setLoading(false);
    }
  }, []);

  const loadChallengeData = useCallback(async (id: string) => {
    const switchKey = `challenge:${id}`;
    const isSwitch = loadedKeyRef.current !== switchKey;
    if (isSwitch) {
      setLoading(true);
      setTabs([]);
      setActiveFilePath(null);
      setProbeMessage(null);
      loadedKeyRef.current = switchKey;
    }
    setErrorBanner(null);
    try {
      const [acq, tree, workspaceTasks] = await Promise.all([
        fetchCtfAcquisition(id).catch(() => null),
        fetchCtfWorkspaceTree(id).catch(() => []),
        fetchDualTasks(10, id).catch(() => [] as PublicDualTaskResult[]),
      ]);
      setAcquisition(acq);
      setChallengeEntries(tree);
      const currentHandedOff = handedOffTaskRef.current;
      const latestTask =
        currentHandedOff && currentHandedOff.workspaceId === id
          ? currentHandedOff
          : (workspaceTasks[0] ?? null);
      setLoadedTask(latestTask);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to load challenge workspace.');
    } finally {
      if (isSwitch) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isProject && effectiveProjectId) {
      const timer = window.setTimeout(() => {
        setStatusMessage(null);
        setCommandResults([]);
        void loadProjectData(effectiveProjectId);
      }, 0);
      return () => window.clearTimeout(timer);
    }
    if (!isProject && effectiveChallengeId) {
      const timer = window.setTimeout(() => {
        setStatusMessage(null);
        void loadChallengeData(effectiveChallengeId);
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, [isProject, effectiveProjectId, effectiveChallengeId, loadProjectData, loadChallengeData]);

  // Poll active running task for whichever workspace is open
  const activeTaskId = activeTask?.taskId;
  const activeTaskStatus = activeTask?.status;
  useEffect(() => {
    if (!activeTaskId || activeTaskStatus !== 'running' || !activeWorkspaceId) return;
    let cancelled = false;
    const interval = window.setInterval(() => {
      void fetchDualTask(activeTaskId)
        .then((latest) => {
          if (cancelled) return;
          setLoadedTask(latest);
          onTaskUpdated?.(latest);
          if (isProject && latest.conversationTurns) {
            setAgentTurns(latest.conversationTurns);
          }
          if (!isProject && latest.acquisitionSummary) {
            setAcquisition(latest.acquisitionSummary);
          }
          if (isProject) {
            void fetchBuilderTree(activeWorkspaceId)
              .then((t) => {
                if (!cancelled) setProjectTree(t);
              })
              .catch(() => {});
          }
          if (latest.status !== 'running') {
            if (isProject) {
              void loadProjectData(activeWorkspaceId);
              onProjectsChanged();
            } else {
              void loadChallengeData(activeWorkspaceId);
              setIntelRefreshNonce((n) => n + 1);
            }
          }
        })
        .catch(() => {});
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [
    activeTaskId,
    activeTaskStatus,
    activeWorkspaceId,
    isProject,
    loadProjectData,
    loadChallengeData,
    onProjectsChanged,
    onTaskUpdated,
  ]);

  // Project file operations
  const openProjectFile = async (relPath: string) => {
    if (!effectiveProjectId) return;
    const existing = tabs.find((t) => t.path === relPath && !t.readOnly);
    if (existing) {
      setActiveFilePath(relPath);
      setMobilePane('editor');
      return;
    }
    try {
      const read = await readProjectFile(effectiveProjectId, relPath);
      setTabs((prev) => [
        ...prev,
        { path: read.path, content: read.content, savedContent: read.content, readOnly: false },
      ]);
      setActiveFilePath(read.path);
      setMobilePane('editor');
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to open file.');
    }
  };

  const openChallengeFile = async (entry: CtfWorkspaceFileEntry) => {
    if (!effectiveChallengeId || entry.kind !== 'file') return;
    const existing = tabs.find((t) => t.path === entry.path && t.readOnly);
    if (existing) {
      setActiveFilePath(entry.path);
      setMobilePane('editor');
      return;
    }
    try {
      const data = await fetchCtfWorkspaceFile(effectiveChallengeId, entry.path);
      setTabs((prev) => [
        ...prev,
        {
          path: data.path,
          content: data.content,
          savedContent: data.content,
          readOnly: true,
        },
      ]);
      setActiveFilePath(data.path);
      setMobilePane('editor');
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to preview challenge file.');
    }
  };

  const handleSaveFile = async (relPath: string) => {
    if (!isProject || !effectiveProjectId) return;
    const tab = tabs.find((t) => t.path === relPath);
    if (!tab || tab.readOnly) return;
    setTabs((prev) => prev.map((t) => (t.path === relPath ? { ...t, saving: true } : t)));
    try {
      await writeProjectFile(effectiveProjectId, relPath, tab.content);
      setTabs((prev) =>
        prev.map((t) =>
          t.path === relPath ? { ...t, savedContent: t.content, saving: false } : t
        )
      );
      setStatusMessage(`Saved ${relPath}.`);
      const [nextDiags, nextMeta] = await Promise.all([
        fetchBuilderDiagnostics(effectiveProjectId).catch(() => []),
        fetchBuilderMeta(effectiveProjectId).catch(() => null),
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

  const refreshProjectMeta = async () => {
    if (!effectiveProjectId) return;
    const [nextTree, nextDiags, nextMeta] = await Promise.all([
      fetchBuilderTree(effectiveProjectId).catch(() => []),
      fetchBuilderDiagnostics(effectiveProjectId).catch(() => []),
      fetchBuilderMeta(effectiveProjectId).catch(() => null),
    ]);
    setProjectTree(nextTree);
    setDiagnostics(nextDiags);
    setMeta(nextMeta);
  };

  const handleCreateEntry = async () => {
    if (!effectiveProjectId || !newEntryMode || !newEntryPath.trim()) return;
    const clean = newEntryPath.trim().replace(/^\/+/, '');
    try {
      if (newEntryMode === 'folder') {
        await createBuilderFolder(effectiveProjectId, clean);
        setExpandedFolders((prev) => new Set(prev).add(clean));
        setStatusMessage(`Created folder ${clean}.`);
      } else {
        await writeProjectFile(effectiveProjectId, clean, '');
        setStatusMessage(`Created ${clean}.`);
        await openProjectFile(clean);
      }
      setNewEntryMode(null);
      setNewEntryPath('');
      await refreshProjectMeta();
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to create entry.');
    }
  };

  const handleDeleteEntry = async (relPath: string) => {
    if (!effectiveProjectId) return;
    setConfirmDeletePath(null);
    try {
      await deleteBuilderEntry(effectiveProjectId, relPath);
      setTabs((prev) => prev.filter((t) => t.path !== relPath && !t.path.startsWith(`${relPath}/`)));
      if (activeFilePath === relPath) setActiveFilePath(null);
      setStatusMessage(`Deleted ${relPath}.`);
      await refreshProjectMeta();
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to delete entry.');
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent, relPath: string) => {
    e.preventDefault();
    if (!effectiveProjectId) return;
    const nextPath = renameDraft.trim();
    setRenamingEntryPath(null);
    if (!nextPath || nextPath === relPath) return;
    try {
      const res = await renameBuilderEntry(effectiveProjectId, relPath, nextPath);
      setTabs((prev) => prev.map((t) => (t.path === res.from ? { ...t, path: res.to } : t)));
      if (activeFilePath === res.from) setActiveFilePath(res.to);
      setStatusMessage(`Renamed ${res.from} to ${res.to}.`);
      await refreshProjectMeta();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to rename entry.');
    }
  };

  const handleProjectUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !effectiveProjectId) return;
    try {
      const uploaded = await uploadBuilderFile(effectiveProjectId, file);
      setStatusMessage(`Uploaded ${uploaded.path}.`);
      await refreshProjectMeta();
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      e.target.value = '';
    }
  };

  const handleProjectSearch = async () => {
    if (!effectiveProjectId || searchQuery.trim().length < 2) {
      setSearchMatches([]);
      return;
    }
    try {
      const matches = await searchBuilderFiles(effectiveProjectId, searchQuery.trim());
      setSearchMatches(matches);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Search failed.');
    }
  };

  const handleRunCommand = async (cmdToRun?: string) => {
    if (!effectiveProjectId) return;
    const cmd = (cmdToRun ?? commandInput).trim();
    if (!cmd) return;
    setRunningCmd(true);
    setBottomTab('terminal');
    setShowBottomPanel(true);
    if (!cmdToRun) setCommandInput('');
    setHistoryIndex(-1);
    setStatusMessage(
      cmd === 'npm test'
        ? 'Running tests.'
        : cmd === 'npm run build'
          ? 'Checking the build.'
          : null
    );
    try {
      const res = await execBuilderCommand(effectiveProjectId, cmd);
      setCommandResults((prev) => [res, ...prev].slice(0, 25));
      const [hist, nextMeta] = await Promise.all([
        fetchBuilderCommandHistory(effectiveProjectId).catch(() => []),
        fetchBuilderMeta(effectiveProjectId).catch(() => null),
      ]);
      setCommandHistory(hist);
      setMeta(nextMeta);
      setStatusMessage(
        res.status === 'passed'
          ? `Finished: ${cmd}.`
          : res.status === 'blocked'
            ? `Blocked by workspace policy: ${cmd}.`
            : `Command exited with code ${res.exitCode}.`
      );
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Command execution failed.');
    } finally {
      setRunningCmd(false);
    }
  };

  const handleStartPreview = async () => {
    if (!effectiveProjectId) return;
    setBusyPreview(true);
    setStatusMessage('Starting live preview.');
    try {
      const next = await startProjectPreview(effectiveProjectId);
      setPreview(next);
      setPreviewKey((k) => k + 1);
      setProjectRightTab('preview');
      setShowRightPanel(true);
      setStatusMessage(next.status === 'running' ? 'Live preview is running.' : 'Preview did not start.');
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to start preview.');
    } finally {
      setBusyPreview(false);
    }
  };

  const handleStopPreview = async () => {
    if (!effectiveProjectId) return;
    setBusyPreview(true);
    try {
      const next = await stopProjectPreview(effectiveProjectId);
      setPreview(next);
      setStatusMessage('Preview stopped.');
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to stop preview.');
    } finally {
      setBusyPreview(false);
    }
  };

  const handleSaveProjectName = async () => {
    if (!effectiveProjectId || !projectNameDraft.trim()) return;
    try {
      await updateBuilderProject(effectiveProjectId, { title: projectNameDraft.trim() });
      setRenamingProject(false);
      setStatusMessage('Project renamed.');
      onProjectsChanged();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to rename project.');
    }
  };

  const handleSendAgent = async () => {
    if (!effectiveProjectId || !agentInput.trim()) return;
    setSendingAgent(true);
    const instruction = agentInput.trim();
    setAgentInput('');
    try {
      const task = await iterateProjectWorkspace(effectiveProjectId, instruction);
      setLoadedTask(task);
      onTaskUpdated?.(task);
      setAgentTurns((prev) => [
        ...prev,
        { role: 'user', text: instruction, timestamp: new Date().toISOString() },
      ]);
      setProjectRightTab('assistant');
      setShowRightPanel(true);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to reach workspace agent.');
    } finally {
      setSendingAgent(false);
    }
  };

  // Challenge operations
  const handleReacquireResources = async () => {
    if (!activeChallenge) return;
    setAcquiring(true);
    setErrorBanner(null);
    setStatusMessage('Checking for challenge resources.');
    try {
      const summary = await triggerCtfResourceAcquisition(activeChallenge.id);
      setAcquisition(summary);
      const tree = await fetchCtfWorkspaceTree(activeChallenge.id).catch(() => []);
      setChallengeEntries(tree);
      const downloaded = summary.resources.filter((r) => r.status === 'downloaded').length;
      const failed = summary.resources.filter((r) => r.status === 'failed').length;
      setStatusMessage(
        downloaded > 0
          ? `Your challenge resources are ready (${downloaded} downloaded${failed > 0 ? `, ${failed} failed` : ''}).`
          : failed > 0
            ? `Some resources could not be downloaded (${failed} failed).`
            : 'No external downloadable resources were found.'
      );
      setIntelRefreshNonce((n) => n + 1);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Resource acquisition failed.');
    } finally {
      setAcquiring(false);
    }
  };

  const handleChallengeUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !activeChallenge) return;
    setUploadingChallenge(true);
    setErrorBanner(null);
    try {
      await onUploadChallengeFile(activeChallenge.id, file);
      setStatusMessage(`Uploaded ${file.name} to challenge workspace.`);
      await loadChallengeData(activeChallenge.id);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploadingChallenge(false);
      e.target.value = '';
    }
  };

  const handleDeleteChallengeAttachment = async (fileId: string, name: string) => {
    if (!activeChallenge) return;
    setConfirmDeleteFileId(null);
    try {
      await onDeleteChallengeFile(activeChallenge.id, fileId);
      setStatusMessage(`Removed ${name}.`);
      setTabs((prev) => prev.filter((t) => !t.path.endsWith(`/${name}`) && t.path !== name));
      await loadChallengeData(activeChallenge.id);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to remove attachment.');
    }
  };

  const handleProbeInstance = async () => {
    if (!activeChallenge) return;
    setProbing(true);
    setProbeMessage(null);
    setErrorBanner(null);
    try {
      const res = await probeChallengeInstance(activeChallenge.id);
      if (res.challenge) onChallengeUpdated(res.challenge);
      setProbeMessage(
        res.probe?.message ||
          (res.probe?.reachable ? 'Challenge instance is reachable.' : 'Instance probe finished.')
      );
      setPolicyRefreshNonce((n) => n + 1);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Gateway probe failed.');
    } finally {
      setProbing(false);
    }
  };

  const handleWorkspaceSwitch = (rawValue: string) => {
    if (rawValue.startsWith('project:')) {
      onSelectProject(rawValue.slice('project:'.length));
    } else if (rawValue.startsWith('challenge:')) {
      onSelectChallenge(rawValue.slice('challenge:'.length));
    }
  };

  // Drag resize handlers
  const startResize = (kind: 'explorer' | 'right' | 'bottom', startEvent: React.MouseEvent) => {
    startEvent.preventDefault();
    const startX = startEvent.clientX;
    const startY = startEvent.clientY;
    const initExplorer = explorerWidth;
    const initRight = rightWidth;
    const initBottom = bottomHeight;

    const onMove = (e: MouseEvent) => {
      if (kind === 'explorer') {
        setExplorerWidth(Math.max(190, Math.min(420, initExplorer + (e.clientX - startX))));
      } else if (kind === 'right') {
        setRightWidth(Math.max(280, Math.min(680, initRight - (e.clientX - startX))));
      } else {
        setBottomHeight(Math.max(130, Math.min(420, initBottom - (e.clientY - startY))));
      }
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const renderProjectTree = (nodes: BuilderFileEntry[], depth = 0) =>
    nodes.map((node) => {
      const isExpanded = expandedFolders.has(node.path);
      const isSelected = activeFilePath === node.path;
      return (
        <div key={node.path}>
          <div
            className={`group flex items-center gap-1 rounded px-1.5 py-1 text-xs transition ${
              isSelected ? 'bg-white/[0.08] text-cyan-200' : 'text-slate-300 hover:bg-white/[0.04]'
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
                  void openProjectFile(node.path);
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
                    <FolderOpen className="h-3.5 w-3.5 shrink-0 text-cyan-400/90" />
                  ) : (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-cyan-400/75" />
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
            <div
              className={`${confirmDeletePath === node.path ? 'flex' : 'hidden group-hover:flex'} shrink-0 items-center gap-0.5`}
            >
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
                    className="rounded bg-slate-700/80 px-1.5 py-0.5 text-[10px] text-slate-200"
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <>
                  {node.kind === 'file' && effectiveProjectId && (
                    <a
                      href={getBuilderFileDownloadUrl(effectiveProjectId, node.path)}
                      title="Download"
                      className="rounded p-0.5 text-slate-500 hover:text-slate-200"
                    >
                      <Download className="h-3 w-3" />
                    </a>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setRenamingEntryPath(node.path);
                      setRenameDraft(node.path);
                    }}
                    title="Rename"
                    className="rounded p-0.5 text-slate-500 hover:text-slate-200"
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
                aria-label="New path"
                className="min-w-0 flex-1 rounded border border-white/20 bg-slate-950 px-1.5 py-0.5 font-mono text-[11px] text-slate-100 focus:border-cyan-400 focus:outline-none"
              />
              <button
                type="submit"
                className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-slate-100 hover:bg-white/20"
              >
                Save
              </button>
            </form>
          ) : null}
          {node.kind === 'folder' && isExpanded && node.children?.length ? (
            <div>{renderProjectTree(node.children, depth + 1)}</div>
          ) : null}
        </div>
      );
    });

  // Empty state when no workspace exists yet
  if (!activeWorkspaceId) {
    return (
      <div className="flex min-h-[540px] flex-col items-center justify-center rounded-xl border border-white/10 bg-[#080e1a] p-8 text-center">
        <FolderOpen className="mb-3 h-9 w-9 text-slate-500" />
        <h2 className="font-display text-xl font-semibold text-slate-100">Open a workspace</h2>
        <p className="mt-2 max-w-md text-sm text-slate-400">
          Start a software project or open a challenge workspace. Both share the same editor, file explorer, terminal, and assistant layout while keeping their files and permissions isolated.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-3">
          <button
            type="button"
            onClick={onCreateNewProject}
            className="rounded-lg bg-cyan-400 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-cyan-300"
          >
            New Project
          </button>
          <button
            type="button"
            onClick={onCreateNewChallenge}
            className="rounded-lg border border-white/15 bg-white/[0.04] px-4 py-2 text-sm font-medium text-slate-200 hover:bg-white/[0.08]"
          >
            New Challenge
          </button>
        </div>
      </div>
    );
  }

  const hasUnsavedTabs = tabs.some((t) => !t.readOnly && t.content !== t.savedContent);
  const iframeSrc =
    isProject && preview.status === 'running' && preview.previewPath
      ? `${preview.previewPath}${previewPath.replace(/^\/+/, '')}?v=${previewKey}`
      : null;

  const viewportWidthClass =
    viewport === 'mobile'
      ? 'w-[360px] max-w-full'
      : viewport === 'tablet'
        ? 'w-[768px] max-w-full'
        : 'w-full';

  const filteredChallengeEntries = challengeSearch.trim()
    ? challengeEntries.filter((e) =>
        e.path.toLowerCase().includes(challengeSearch.trim().toLowerCase())
      )
    : challengeEntries;

  const switcherValue = isProject
    ? `project:${effectiveProjectId ?? ''}`
    : `challenge:${effectiveChallengeId ?? ''}`;

  return (
    <div className="flex h-[calc(100vh-108px)] min-h-[600px] flex-col overflow-hidden rounded-xl border border-white/10 bg-[#060a13] text-slate-100">
      {/* 1. Unified Top Toolbar */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-[#0a101d] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <select
            value={switcherValue}
            onChange={(e) => handleWorkspaceSwitch(e.target.value)}
            aria-label="Switch workspace"
            className="max-w-[230px] rounded-md border border-white/15 bg-[#060a13] px-2.5 py-1 text-xs font-medium text-slate-100 outline-none focus:border-cyan-400"
          >
            {projects.length > 0 && (
              <optgroup label="Software Projects" className="bg-slate-950">
                {projects.map((p) => (
                  <option key={p.workspaceId} value={`project:${p.workspaceId}`}>
                    {p.title}
                  </option>
                ))}
              </optgroup>
            )}
            {challenges.length > 0 && (
              <optgroup label="Challenges" className="bg-slate-950">
                {challenges.map((c) => (
                  <option key={c.id} value={`challenge:${c.id}`}>
                    {c.title}
                  </option>
                ))}
              </optgroup>
            )}
          </select>

          {isProject && renamingProject ? (
            <div className="flex items-center gap-1">
              <input
                value={projectNameDraft}
                onChange={(e) => setProjectNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSaveProjectName();
                  if (e.key === 'Escape') setRenamingProject(false);
                }}
                aria-label="Project name"
                className="w-40 rounded border border-white/25 bg-slate-950 px-2 py-0.5 text-xs text-white outline-none focus:border-cyan-400"
              />
              <button
                type="button"
                onClick={() => void handleSaveProjectName()}
                className="rounded bg-cyan-400 px-2 py-0.5 text-[11px] font-semibold text-slate-950"
              >
                Save
              </button>
            </div>
          ) : isProject ? (
            <button
              type="button"
              onClick={() => {
                setProjectNameDraft(activeProject?.title ?? '');
                setRenamingProject(true);
              }}
              title="Rename project"
              className="rounded p-1 text-slate-500 hover:bg-white/[0.06] hover:text-slate-200"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          ) : null}

          <span className="hidden text-xs text-slate-400 md:inline">
            {isProject ? (
              <>
                Software project
                <span className="mx-1.5 text-slate-600">·</span>
                <span className={hasUnsavedTabs ? 'text-amber-300' : 'text-slate-400'}>
                  {hasUnsavedTabs ? 'Unsaved edits' : 'Saved'}
                </span>
                <span className="mx-1.5 text-slate-600">·</span>
                <span>{preview.status === 'running' ? 'Preview running' : 'Preview stopped'}</span>
              </>
            ) : (
              <>
                Challenge
                {activeChallenge?.category ? (
                  <>
                    <span className="mx-1.5 text-slate-600">·</span>
                    <span>{activeChallenge.category}</span>
                  </>
                ) : null}
                <span className="mx-1.5 text-slate-600">·</span>
                <span>{activeChallenge?.status === 'solved' ? 'Solved' : 'Active'}</span>
              </>
            )}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {isProject && effectiveProjectId ? (
            <>
              <button
                type="button"
                onClick={preview.status === 'running' ? handleStopPreview : handleStartPreview}
                disabled={busyPreview}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  preview.status === 'running'
                    ? 'border border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20'
                    : 'bg-cyan-400 text-slate-950 hover:bg-cyan-300'
                }`}
              >
                {preview.status === 'running' ? (
                  <>
                    <Square className="h-3 w-3" /> Stop
                  </>
                ) : (
                  <>
                    <Play className="h-3 w-3" /> Run
                  </>
                )}
              </button>
              <button
                type="button"
                disabled={runningCmd}
                onClick={() => void handleRunCommand('npm run build')}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-white/15 bg-white/[0.03] px-2.5 py-1 text-xs text-slate-200 hover:bg-white/[0.08] disabled:opacity-50"
              >
                <Hammer className="h-3 w-3" /> Build
              </button>
              <button
                type="button"
                disabled={runningCmd}
                onClick={() => void handleRunCommand('npm test')}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-white/15 bg-white/[0.03] px-2.5 py-1 text-xs text-slate-200 hover:bg-white/[0.08] disabled:opacity-50"
              >
                <TestTube2 className="h-3 w-3" /> Test
              </button>
              <button
                type="button"
                disabled={runningCmd}
                onClick={() => {
                  setLeftTab('resources');
                  setShowExplorer(true);
                  void handleRunCommand('git status');
                }}
                className="hidden items-center gap-1 whitespace-nowrap rounded-md border border-white/15 bg-white/[0.03] px-2.5 py-1 text-xs text-slate-200 hover:bg-white/[0.08] sm:inline-flex"
              >
                <GitBranch className="h-3 w-3" /> Git
              </button>
              <a
                href={getBuilderExportUrl(effectiveProjectId)}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-white/15 bg-white/[0.03] px-2.5 py-1 text-xs text-slate-200 hover:bg-white/[0.08]"
              >
                <Download className="h-3 w-3" /> Export
              </a>
            </>
          ) : activeChallenge ? (
            <>
              <button
                type="button"
                onClick={() => void handleReacquireResources()}
                disabled={acquiring}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-white/15 bg-white/[0.03] px-2.5 py-1 text-xs text-slate-200 hover:bg-white/[0.08] disabled:opacity-50"
              >
                {acquiring ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <RefreshCw className="h-3 w-3" />
                )}
                Resources
              </button>
              <button
                type="button"
                onClick={() => {
                  setChallengeRightTab('analysis');
                  setShowRightPanel(true);
                  setIntelRefreshNonce((n) => n + 1);
                }}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-amber-400 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-300"
              >
                <Play className="h-3 w-3" /> Run Analysis
              </button>
            </>
          ) : null}

          <div className="hidden items-center gap-0.5 border-l border-white/10 pl-1.5 lg:flex">
            <button
              type="button"
              onClick={() => setShowExplorer((v) => !v)}
              title="Toggle file explorer"
              aria-label="Toggle file explorer"
              className={`rounded p-1.5 ${showExplorer ? 'bg-white/10 text-slate-100' : 'text-slate-500 hover:text-slate-300'}`}
            >
              <PanelLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setShowBottomPanel((v) => !v)}
              title="Toggle terminal panel"
              aria-label="Toggle terminal panel"
              className={`rounded p-1.5 ${showBottomPanel ? 'bg-white/10 text-slate-100' : 'text-slate-500 hover:text-slate-300'}`}
            >
              <PanelBottom className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setShowRightPanel((v) => !v)}
              title="Toggle right panel"
              aria-label="Toggle right panel"
              className={`rounded p-1.5 ${showRightPanel ? 'bg-white/10 text-slate-100' : 'text-slate-500 hover:text-slate-300'}`}
            >
              <PanelRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Pane Switcher */}
      <div className="flex border-b border-white/[0.08] bg-[#0a101d] text-xs lg:hidden">
        {(
          [
            { id: 'files', label: 'Files' },
            { id: 'editor', label: 'Editor' },
            { id: 'right', label: isProject ? 'Preview' : 'Details' },
            { id: 'terminal', label: 'Terminal' },
          ] as Array<{ id: MobilePane; label: string }>
        ).map((pane) => (
          <button
            key={pane.id}
            type="button"
            onClick={() => setMobilePane(pane.id)}
            className={`flex-1 py-2 font-medium ${
              mobilePane === pane.id
                ? 'border-b-2 border-cyan-400 text-slate-100'
                : 'text-slate-400'
            }`}
          >
            {pane.label}
          </button>
        ))}
      </div>

      {/* Natural-language live execution / status bar */}
      {activeTask && (activeTask.status === 'running' || activeTask.status === 'failed') ? (
        <div
          role={activeTask.status === 'failed' ? 'alert' : 'status'}
          className={`flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-xs ${
            activeTask.status === 'running'
              ? 'border-white/[0.08] bg-[#0d1629] text-slate-200'
              : 'border-rose-500/30 bg-rose-950/30 text-rose-100'
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            {activeTask.status === 'running' ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-cyan-400" />
            ) : (
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-300" />
            )}
            <span className="font-medium">
              {formatStageLabel(activeTask.stage, activeTask.status)}
            </span>
            {activeTask.summary ? (
              <span className="truncate text-slate-400">{activeTask.summary}</span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setBottomTab('activity');
                setShowBottomPanel(true);
              }}
              className="rounded border border-white/15 px-2 py-0.5 text-[11px] hover:bg-white/10"
            >
              Details
            </button>
            {activeTask.status === 'running' && onCancelTask ? (
              <button
                type="button"
                onClick={() => onCancelTask(activeTask.taskId)}
                className="rounded border border-rose-400/35 px-2 py-0.5 text-[11px] text-rose-200 hover:bg-rose-500/15"
              >
                Stop
              </button>
            ) : null}
            {activeTask.status === 'failed' && onRetryTask ? (
              <button
                type="button"
                onClick={() => onRetryTask(activeTask.taskId)}
                className="rounded bg-white/15 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-white/25"
              >
                Retry
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {(errorBanner || statusMessage) && (
        <div
          className={`flex items-center justify-between border-b px-3 py-1 text-xs ${
            errorBanner
              ? 'border-rose-500/25 bg-rose-950/30 text-rose-200'
              : 'border-white/[0.06] bg-[#0c1424] text-slate-300'
          }`}
        >
          <span>{errorBanner || statusMessage}</span>
          <button
            type="button"
            onClick={() => {
              setErrorBanner(null);
              setStatusMessage(null);
            }}
            className="text-[11px] text-slate-400 hover:text-slate-100"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 2. Main Multi-Pane IDE Area */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* LEFT PANEL: Explorer / Search / Resources */}
        <aside
          className={`${showExplorer ? 'lg:flex' : 'lg:hidden'} ${mobilePane === 'files' ? 'flex w-full' : 'hidden'} shrink-0 flex-col border-r border-white/[0.08] bg-[#080d18]`}
          style={{
            width:
              typeof window !== 'undefined' && window.innerWidth >= 1024
                ? `${explorerWidth}px`
                : undefined,
          }}
        >
          <div className="flex border-b border-white/[0.08] text-[11px]">
            {(
              [
                { id: 'files', label: 'Files' },
                { id: 'search', label: 'Search' },
                { id: 'resources', label: isProject ? 'Project' : 'Resources' },
              ] as Array<{ id: LeftTab; label: string }>
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setLeftTab(t.id)}
                className={`flex-1 py-2 font-medium transition-colors ${
                  leftTab === t.id
                    ? 'border-b border-cyan-400 text-slate-100'
                    : 'text-slate-500 hover:text-slate-300'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {leftTab === 'files' && isProject && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex items-center justify-between border-b border-white/[0.06] px-2.5 py-1.5">
                <span className="truncate text-[11px] font-medium text-slate-400">
                  {activeProject?.title ?? 'Project files'}
                </span>
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => setNewEntryMode('file')}
                    title="New file"
                    className="rounded p-1 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
                  >
                    <FilePlus className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewEntryMode('folder')}
                    title="New folder"
                    className="rounded p-1 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => uploadInputRef.current?.click()}
                    title="Upload file"
                    className="rounded p-1 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
                  >
                    <Upload className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void refreshProjectMeta()}
                    title="Refresh files"
                    className="rounded p-1 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                  <input
                    ref={uploadInputRef}
                    type="file"
                    onChange={(e) => void handleProjectUpload(e)}
                    className="hidden"
                  />
                </div>
              </div>

              {newEntryMode && (
                <div className="flex items-center gap-1 border-b border-white/[0.06] bg-slate-950 p-1.5">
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
                    placeholder={newEntryMode === 'folder' ? 'src/components' : 'src/app.js'}
                    className="min-w-0 flex-1 rounded border border-white/20 bg-slate-900 px-2 py-1 text-xs text-white outline-none focus:border-cyan-400"
                  />
                  <button
                    type="button"
                    onClick={() => void handleCreateEntry()}
                    className="rounded bg-cyan-400 px-2 py-1 text-[11px] font-semibold text-slate-950"
                  >
                    Add
                  </button>
                </div>
              )}

              <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                {loading && projectTree.length === 0 ? (
                  <p className="p-2 text-xs text-slate-500">Loading files...</p>
                ) : projectTree.length === 0 ? (
                  <p className="p-2 text-xs text-slate-500">
                    No files yet. Create a file or describe what to build in the assistant panel.
                  </p>
                ) : (
                  renderProjectTree(projectTree)
                )}
              </div>
            </div>
          )}

          {leftTab === 'files' && !isProject && activeChallenge && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex items-center justify-between border-b border-white/[0.06] px-2.5 py-1.5">
                <span className="truncate text-[11px] font-medium text-slate-400">
                  Challenge files
                </span>
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => challengeUploadRef.current?.click()}
                    disabled={uploadingChallenge}
                    title="Upload file"
                    className="rounded p-1 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
                  >
                    <Upload className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void loadChallengeData(activeChallenge.id)}
                    title="Refresh files"
                    className="rounded p-1 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                  <input
                    ref={challengeUploadRef}
                    type="file"
                    onChange={(e) => void handleChallengeUpload(e)}
                    className="hidden"
                  />
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                {loading && challengeEntries.length === 0 ? (
                  <p className="p-2 text-xs text-slate-500">Loading files...</p>
                ) : challengeEntries.length === 0 ? (
                  <p className="p-2 text-xs text-slate-500">
                    No files yet. Upload a challenge artifact or acquire resources from the top bar.
                  </p>
                ) : (
                  challengeEntries.map((entry) => (
                    <div
                      key={entry.path}
                      className={`group flex items-center justify-between gap-1 rounded px-2 py-1.5 text-xs ${
                        activeFilePath === entry.path
                          ? 'bg-white/[0.08] text-amber-200'
                          : 'text-slate-300 hover:bg-white/[0.04]'
                      }`}
                    >
                      <button
                        type="button"
                        disabled={entry.kind !== 'file'}
                        onClick={() => void openChallengeFile(entry)}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        {entry.kind === 'folder' ? (
                          <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
                        ) : (
                          <FileText className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                        )}
                        <div className="min-w-0">
                          <div className="truncate font-mono">{entry.name}</div>
                          <div className="text-[10px] text-slate-500">
                            {entry.kind === 'file' ? formatBytes(entry.sizeBytes) : 'Folder'}
                          </div>
                        </div>
                      </button>
                      {entry.fileId ? (
                        confirmDeleteFileId === entry.fileId ? (
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() =>
                                void handleDeleteChallengeAttachment(entry.fileId!, entry.name)
                              }
                              className="rounded bg-rose-600/80 px-1.5 py-0.5 text-[10px] text-white"
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteFileId(null)}
                              className="rounded bg-slate-700 px-1.5 py-0.5 text-[10px] text-slate-200"
                            >
                              No
                            </button>
                          </div>
                        ) : (
                          <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                            <a
                              href={getChallengeFileDownloadUrl(activeChallenge.id, entry.fileId)}
                              title="Download"
                              className="rounded p-0.5 text-slate-500 hover:text-slate-200"
                            >
                              <Download className="h-3 w-3" />
                            </a>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteFileId(entry.fileId!)}
                              title="Delete"
                              className="rounded p-0.5 text-slate-500 hover:text-rose-400"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        )
                      ) : null}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {leftTab === 'search' && (
            <div className="flex min-h-0 flex-1 flex-col p-2">
              {isProject ? (
                <>
                  <div className="flex gap-1">
                    <input
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleProjectSearch();
                      }}
                      placeholder="Search project files..."
                      className="min-w-0 flex-1 rounded border border-white/15 bg-slate-950 px-2 py-1 text-xs text-white outline-none focus:border-cyan-400"
                    />
                    <button
                      type="button"
                      onClick={() => void handleProjectSearch()}
                      className="rounded border border-white/15 bg-white/[0.04] px-2 text-slate-300 hover:bg-white/[0.08]"
                    >
                      <Search className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="mt-2 min-h-0 flex-1 space-y-1 overflow-y-auto">
                    {searchMatches.length === 0 ? (
                      <p className="text-[11px] text-slate-500">
                        Enter at least 2 characters and press Enter.
                      </p>
                    ) : (
                      searchMatches.map((m, idx) => (
                        <button
                          key={`${m.path}-${m.line}-${idx}`}
                          type="button"
                          onClick={() => void openProjectFile(m.path)}
                          className="block w-full rounded border border-white/[0.06] bg-white/[0.02] p-2 text-left text-[11px] hover:border-white/20"
                        >
                          <div className="font-mono text-cyan-300">
                            {m.path}:{m.line}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-slate-400">
                            {m.preview}
                          </div>
                        </button>
                      ))
                    )}
                  </div>
                </>
              ) : (
                <>
                  <input
                    value={challengeSearch}
                    onChange={(e) => setChallengeSearch(e.target.value)}
                    placeholder="Filter challenge files..."
                    className="w-full rounded border border-white/15 bg-slate-950 px-2 py-1 text-xs text-white outline-none focus:border-amber-400"
                  />
                  <div className="mt-2 min-h-0 flex-1 space-y-1 overflow-y-auto">
                    {filteredChallengeEntries
                      .filter((e) => e.kind === 'file')
                      .map((entry) => (
                        <button
                          key={entry.path}
                          type="button"
                          onClick={() => void openChallengeFile(entry)}
                          className="block w-full truncate rounded border border-white/[0.06] bg-white/[0.02] p-2 text-left font-mono text-[11px] text-slate-300 hover:border-white/20"
                        >
                          {entry.path}
                        </button>
                      ))}
                  </div>
                </>
              )}
            </div>
          )}

          {leftTab === 'resources' && isProject && (
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 text-xs">
              <section>
                <h4 className="mb-1.5 flex items-center gap-1.5 font-medium text-slate-200">
                  <Package className="h-3.5 w-3.5 text-slate-400" /> Dependencies
                </h4>
                {meta?.dependencies.hasPackageJson ? (
                  <div className="space-y-1 text-[11px] text-slate-400">
                    <div className="text-slate-300">
                      {meta.dependencies.name ?? 'package'} · v{meta.dependencies.version ?? '0.0.0'}
                    </div>
                    {Object.entries(meta.dependencies.dependencies).length > 0 ? (
                      Object.entries(meta.dependencies.dependencies).map(([k, v]) => (
                        <div key={k} className="font-mono text-slate-400">
                          {k}@{v}
                        </div>
                      ))
                    ) : (
                      <div className="text-slate-500">No runtime packages installed.</div>
                    )}
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-500">No package.json in this project.</p>
                )}
              </section>
              <section>
                <h4 className="mb-1.5 flex items-center gap-1.5 font-medium text-slate-200">
                  <GitBranch className="h-3.5 w-3.5 text-slate-400" /> Git
                </h4>
                <p className="text-[11px] text-slate-400">{meta?.git.summary ?? 'Not initialized.'}</p>
                {meta?.git.branch ? (
                  <p className="mt-1 font-mono text-[11px] text-slate-300">{meta.git.branch}</p>
                ) : null}
              </section>
              <section>
                <h4 className="mb-1.5 font-medium text-slate-200">Environment keys</h4>
                {meta?.envConfig.length ? (
                  meta.envConfig.map((envFile) => (
                    <div key={envFile.file} className="space-y-0.5">
                      <div className="font-mono text-[11px] text-slate-300">{envFile.file}</div>
                      {envFile.keys.map((k) => (
                        <div key={k.key} className="font-mono text-[10px] text-slate-500">
                          {k.key}
                        </div>
                      ))}
                    </div>
                  ))
                ) : (
                  <p className="text-[11px] text-slate-500">No .env.example file.</p>
                )}
              </section>
            </div>
          )}

          {leftTab === 'resources' && !isProject && activeChallenge && (
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 text-xs">
              <section>
                <h4 className="mb-1.5 font-medium text-slate-200">Original attachments</h4>
                {activeChallenge.files.length === 0 ? (
                  <p className="text-[11px] text-slate-500">No attachments uploaded yet.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {activeChallenge.files.map((f) => (
                      <li key={f.id} className="text-[11px]">
                        <div className="truncate font-mono text-slate-200">{f.originalName}</div>
                        <div className="text-slate-500">{formatBytes(f.sizeBytes)}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section>
                <h4 className="mb-1.5 font-medium text-slate-200">Resource acquisition</h4>
                <p className="text-[11px] text-slate-400">
                  {acquisition?.resources.length
                    ? `${acquisition.resources.length} resource(s) tracked.`
                    : 'Not scanned yet.'}
                </p>
              </section>
            </div>
          )}
        </aside>

        {/* Left Splitter */}
        {showExplorer && (
          <div
            onMouseDown={(e) => startResize('explorer', e)}
            className="hidden w-1 shrink-0 cursor-col-resize bg-transparent transition hover:bg-white/15 lg:block"
          />
        )}

        {/* CENTER STACK: Shared Tabbed Code Editor + Bottom Panel */}
        <div
          className={`${mobilePane === 'editor' || mobilePane === 'terminal' ? 'flex' : 'hidden lg:flex'} min-w-0 flex-1 flex-col`}
        >
          <div
            className={`${mobilePane === 'terminal' ? 'hidden lg:flex' : 'flex'} min-h-0 flex-1 flex-col`}
          >
            <CodeEditorPanel
              tabs={tabs}
              activePath={activeFilePath}
              diagnostics={isProject ? diagnostics : []}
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
                setTabs((prev) =>
                  prev.map((t) => (t.path === p && !t.readOnly ? { ...t, content } : t))
                )
              }
              onSaveFile={(p) => void handleSaveFile(p)}
              onDownloadFile={
                isProject && effectiveProjectId
                  ? (p) => {
                      window.location.href = getBuilderFileDownloadUrl(effectiveProjectId, p);
                    }
                  : undefined
              }
            />
          </div>

          {showBottomPanel && (
            <div
              onMouseDown={(e) => startResize('bottom', e)}
              className="hidden h-1 shrink-0 cursor-row-resize border-t border-white/[0.08] transition hover:bg-white/15 lg:block"
            />
          )}

          {/* BOTTOM PANEL: Terminal, Problems, Logs, Activity */}
          {(showBottomPanel || mobilePane === 'terminal') && (
            <section
              className={`${mobilePane === 'terminal' ? 'flex flex-1 lg:flex-none' : 'hidden lg:flex'} shrink-0 flex-col border-t border-white/[0.08] bg-[#070c16]`}
              style={{
                height:
                  typeof window !== 'undefined' && window.innerWidth >= 1024
                    ? `${bottomHeight}px`
                    : undefined,
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] bg-[#0a101d] px-3 py-1.5 text-[11px]">
                <div className="flex items-center gap-4">
                  <button
                    type="button"
                    onClick={() => setBottomTab('terminal')}
                    className={`inline-flex items-center gap-1 font-medium ${bottomTab === 'terminal' ? 'text-slate-100' : 'text-slate-500 hover:text-slate-300'}`}
                  >
                    <Terminal className="h-3 w-3" /> Terminal
                  </button>
                  {isProject && (
                    <button
                      type="button"
                      onClick={() => setBottomTab('problems')}
                      className={`inline-flex items-center gap-1 font-medium ${bottomTab === 'problems' ? 'text-slate-100' : 'text-slate-500 hover:text-slate-300'}`}
                    >
                      <AlertCircle className="h-3 w-3" /> Problems ({diagnostics.length})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setBottomTab('logs')}
                    className={`font-medium ${bottomTab === 'logs' ? 'text-slate-100' : 'text-slate-500 hover:text-slate-300'}`}
                  >
                    Logs
                  </button>
                  <button
                    type="button"
                    onClick={() => setBottomTab('activity')}
                    className={`font-medium ${bottomTab === 'activity' ? 'text-slate-100' : 'text-slate-500 hover:text-slate-300'}`}
                  >
                    Agent details
                  </button>
                </div>

                {isProject && (
                  <div className="hidden items-center gap-1 sm:flex">
                    {QUICK_COMMANDS.map((qc) => (
                      <button
                        key={qc.cmd}
                        type="button"
                        disabled={runningCmd}
                        onClick={() => void handleRunCommand(qc.cmd)}
                        className="rounded border border-white/10 bg-white/[0.03] px-2 py-0.5 text-[10px] text-slate-300 hover:bg-white/[0.08]"
                      >
                        {qc.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {bottomTab === 'terminal' && isProject && (
                <div className="flex min-h-0 flex-1 flex-col">
                  <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5 font-mono text-[11.5px]">
                    {commandResults.length === 0 ? (
                      <p className="text-slate-500">
                        Isolated project terminal ready. Run tests, build checks, or read-only git commands.
                      </p>
                    ) : (
                      commandResults.map((res, idx) => (
                        <div key={`${res.executedAt}-${idx}`} className="border-b border-white/[0.06] pb-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-cyan-300">$ {res.command}</span>
                            <span
                              className={`tabular-nums text-[10px] ${
                                res.status === 'passed'
                                  ? 'text-emerald-400'
                                  : res.status === 'blocked'
                                    ? 'text-amber-300'
                                    : 'text-rose-400'
                              }`}
                            >
                              exit {res.exitCode} · {res.durationMs}ms
                            </span>
                          </div>
                          {res.stdout ? (
                            <pre className="mt-1 whitespace-pre-wrap text-slate-200">{res.stdout}</pre>
                          ) : null}
                          {res.stderr ? (
                            <pre className="mt-1 whitespace-pre-wrap text-rose-300">{res.stderr}</pre>
                          ) : null}
                        </div>
                      ))
                    )}
                  </div>
                  <div className="flex items-center gap-2 border-t border-white/[0.07] bg-[#060a13] px-2.5 py-1.5">
                    <span className="font-mono text-xs text-slate-400">$</span>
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
                          setCommandInput(
                            nextIdx >= 0 ? (commandHistory[nextIdx]?.command ?? '') : ''
                          );
                        }
                      }}
                      placeholder="ls, npm test, npm run build, node --check app.js, git status"
                      className="min-w-0 flex-1 bg-transparent font-mono text-xs text-slate-100 outline-none placeholder:text-slate-600"
                    />
                    <button
                      type="button"
                      disabled={runningCmd || !commandInput.trim()}
                      onClick={() => void handleRunCommand()}
                      className="rounded bg-white/10 px-2.5 py-0.5 text-[11px] font-medium text-slate-100 hover:bg-white/20 disabled:opacity-40"
                    >
                      {runningCmd ? 'Running' : 'Run'}
                    </button>
                  </div>
                </div>
              )}

              {bottomTab === 'terminal' && !isProject && activeChallenge && (
                <div className="min-h-0 flex-1 overflow-auto p-2">
                  <WorkspaceTerminalPanel
                    key={activeChallenge.id}
                    challengeId={activeChallenge.id}
                    policyRefreshTrigger={policyRefreshNonce}
                  />
                </div>
              )}

              {bottomTab === 'problems' && isProject && (
                <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2.5 text-xs">
                  {diagnostics.length === 0 ? (
                    <p className="text-emerald-400">No syntax or JSON errors found.</p>
                  ) : (
                    diagnostics.map((d, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => void openProjectFile(d.path)}
                        className="flex w-full items-start gap-2 rounded border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 text-left hover:border-white/20"
                      >
                        <AlertCircle
                          className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${d.severity === 'error' ? 'text-rose-400' : 'text-amber-300'}`}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="font-mono text-[11px] text-slate-200">
                            {d.path}:{d.line}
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
                  {isProject ? (
                    meta?.logs.length ? (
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
                      <p className="text-slate-500">No build or runtime logs yet.</p>
                    )
                  ) : acquisition?.warnings?.length ? (
                    acquisition.warnings.map((w, idx) => (
                      <div key={idx} className="text-amber-300">
                        {w}
                      </div>
                    ))
                  ) : (
                    <p className="text-slate-500">No challenge logs recorded yet.</p>
                  )}
                </div>
              )}

              {bottomTab === 'activity' && (
                <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3 text-xs">
                  <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-400">
                    <span>
                      OpenRouter:{' '}
                      <span
                        className={
                          openRouterConfigured === true
                            ? 'text-emerald-400'
                            : openRouterConfigured === false
                              ? 'text-amber-300'
                              : 'text-slate-400'
                        }
                      >
                        {openRouterConfigured === true
                          ? 'Configured'
                          : openRouterConfigured === false
                            ? 'API key not configured'
                            : 'Checking'}
                      </span>
                    </span>
                    <span>
                      OpenCode:{' '}
                      <span className={openCodeStatus?.available ? 'text-emerald-400' : 'text-amber-300'}>
                        {openCodeStatus?.available
                          ? `Running${openCodeStatus.version ? ` v${openCodeStatus.version}` : ''}`
                          : openCodeStatus?.enabled
                            ? 'Unavailable'
                            : 'Not started'}
                      </span>
                    </span>
                  </div>
                  {activeTask ? (
                    <div className="space-y-1.5 border-t border-white/[0.06] pt-2">
                      <div className="font-medium text-slate-200">
                        {activeTask.title} · {formatStageLabel(activeTask.stage, activeTask.status)}
                      </div>
                      {activeTask.summary ? (
                        <p className="text-[11px] text-slate-400">{activeTask.summary}</p>
                      ) : null}
                      {activeTask.specialists?.length ? (
                        <div className="grid grid-cols-1 gap-1 pt-1 sm:grid-cols-2">
                          {activeTask.specialists
                            .filter((s) => s.status !== 'idle' && s.status !== 'skipped')
                            .map((spec) => (
                              <div
                                key={spec.role}
                                className="flex items-center justify-between rounded border border-white/[0.06] px-2 py-1 text-[11px]"
                              >
                                <span className="truncate text-slate-300">{spec.displayName}</span>
                                <span className="text-slate-500">{spec.status}</span>
                              </div>
                            ))}
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <p className="text-slate-500">No recent agent run for this workspace.</p>
                  )}
                </div>
              )}
            </section>
          )}
        </div>

        {/* Right Splitter */}
        {showRightPanel && (
          <div
            onMouseDown={(e) => startResize('right', e)}
            className="hidden w-1 shrink-0 cursor-col-resize bg-transparent transition hover:bg-white/15 lg:block"
          />
        )}

        {/* RIGHT PANEL: Preview / Challenge Info / Contextual Assistant */}
        <section
          className={`${showRightPanel ? 'lg:flex' : 'lg:hidden'} ${mobilePane === 'right' ? 'flex w-full' : 'hidden'} shrink-0 flex-col border-l border-white/[0.08] bg-[#080d18]`}
          style={{
            width:
              typeof window !== 'undefined' && window.innerWidth >= 1024
                ? `${rightWidth}px`
                : undefined,
          }}
        >
          {/* Right Panel Tabs */}
          <div className="flex items-center gap-3 overflow-x-auto border-b border-white/[0.08] bg-[#0a101d] px-3 text-[11px]">
            {isProject ? (
              <>
                <button
                  type="button"
                  onClick={() => setProjectRightTab('preview')}
                  className={`border-b-2 py-2 font-medium whitespace-nowrap ${projectRightTab === 'preview' ? 'border-cyan-400 text-slate-100' : 'border-transparent text-slate-500 hover:text-slate-300'}`}
                >
                  Preview
                </button>
                <button
                  type="button"
                  onClick={() => setProjectRightTab('assistant')}
                  className={`inline-flex items-center gap-1 border-b-2 py-2 font-medium whitespace-nowrap ${projectRightTab === 'assistant' ? 'border-cyan-400 text-slate-100' : 'border-transparent text-slate-500 hover:text-slate-300'}`}
                >
                  <Bot className="h-3 w-3" /> Assistant
                </button>
              </>
            ) : (
              <>
                {(
                  [
                    { id: 'overview', label: 'Overview' },
                    { id: 'evidence', label: 'Evidence' },
                    { id: 'analysis', label: 'Analysis' },
                    { id: 'report', label: 'Report' },
                    { id: 'assistant', label: 'Assistant' },
                  ] as Array<{ id: ChallengeRightTab; label: string }>
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setChallengeRightTab(t.id)}
                    className={`border-b-2 py-2 font-medium whitespace-nowrap ${challengeRightTab === t.id ? 'border-amber-400 text-slate-100' : 'border-transparent text-slate-500 hover:text-slate-300'}`}
                  >
                    {t.label}
                  </button>
                ))}
              </>
            )}
          </div>

          {/* PROJECT: LIVE PREVIEW */}
          {isProject && projectRightTab === 'preview' && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-2.5 py-1.5">
                <input
                  value={previewPath}
                  onChange={(e) => setPreviewPath(e.target.value)}
                  placeholder="/"
                  aria-label="Preview path"
                  className="min-w-0 flex-1 rounded border border-white/10 bg-[#060a13] px-2 py-0.5 font-mono text-[10.5px] text-slate-300 outline-none focus:border-cyan-400"
                />
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => setViewport('desktop')}
                    title="Desktop"
                    className={`rounded p-1 ${viewport === 'desktop' ? 'bg-white/10 text-slate-100' : 'text-slate-500'}`}
                  >
                    <Monitor className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewport('tablet')}
                    title="Tablet"
                    className={`rounded p-1 ${viewport === 'tablet' ? 'bg-white/10 text-slate-100' : 'text-slate-500'}`}
                  >
                    <Tablet className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewport('mobile')}
                    title="Mobile"
                    className={`rounded p-1 ${viewport === 'mobile' ? 'bg-white/10 text-slate-100' : 'text-slate-500'}`}
                  >
                    <Smartphone className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewKey((k) => k + 1)}
                    title="Refresh preview"
                    className="rounded p-1 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                  {iframeSrc ? (
                    <a
                      href={iframeSrc}
                      target="_blank"
                      rel="noreferrer"
                      title="Open in new tab"
                      className="rounded p-1 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  ) : null}
                </div>
              </div>

              {preview.error ? (
                <div className="border-b border-rose-500/25 bg-rose-950/30 px-3 py-1.5 text-[11px] text-rose-200">
                  {preview.error}
                </div>
              ) : null}

              <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-[#04070e] p-2">
                {iframeSrc ? (
                  <iframe
                    key={iframeSrc}
                    src={iframeSrc}
                    title="Live Application Preview"
                    sandbox="allow-scripts allow-forms allow-same-origin"
                    className={`h-full min-h-[380px] rounded border border-white/10 bg-white ${viewportWidthClass}`}
                  />
                ) : (
                  <div className="flex h-full flex-col items-center justify-center p-6 text-center">
                    <Play className="mb-3 h-7 w-7 text-slate-600" />
                    <p className="text-xs font-medium text-slate-300">No preview running</p>
                    <p className="mt-1 max-w-[230px] text-[11px] text-slate-500">
                      Click Run to start the server for this project and view the live application here.
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleStartPreview()}
                      disabled={busyPreview}
                      className="mt-4 rounded-md bg-cyan-400 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-300 disabled:opacity-50"
                    >
                      {busyPreview ? 'Starting...' : 'Run preview'}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* PROJECT: CONTEXTUAL ASSISTANT */}
          {isProject && projectRightTab === 'assistant' && (
            <div className="flex min-h-0 flex-1 flex-col">
              {openRouterConfigured === false && (
                <div className="border-b border-amber-500/25 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-200">
                  OpenRouter API key is not configured. Planning requests need an active key in Settings.
                </div>
              )}
              <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3 text-xs">
                {agentTurns.length === 0 ? (
                  <p className="text-slate-500">
                    Ask to add features, fix an error, or update tests in this project.
                  </p>
                ) : (
                  agentTurns.map((turn, idx) => (
                    <div
                      key={idx}
                      className={`rounded-lg p-2.5 ${
                        turn.role === 'user'
                          ? 'ml-4 border border-cyan-500/20 bg-cyan-500/10 text-cyan-50'
                          : 'mr-2 border border-white/[0.07] bg-white/[0.03] text-slate-200'
                      }`}
                    >
                      <p className="whitespace-pre-wrap leading-relaxed">{turn.text}</p>
                      {turn.summary ? (
                        <p className="mt-1 text-[10px] text-slate-400">{turn.summary}</p>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
              <div className="border-t border-white/[0.08] p-2">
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
                    placeholder="Ask for a change or bug fix..."
                    className="min-w-0 flex-1 resize-none rounded-md border border-white/15 bg-[#060a13] px-2.5 py-1.5 text-xs text-white outline-none focus:border-cyan-400"
                  />
                  <button
                    type="button"
                    disabled={sendingAgent || !agentInput.trim()}
                    onClick={() => void handleSendAgent()}
                    className="rounded-md bg-cyan-400 px-3 text-slate-950 hover:bg-cyan-300 disabled:opacity-40"
                  >
                    <Send className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* CHALLENGE: OVERVIEW */}
          {!isProject && activeChallenge && challengeRightTab === 'overview' && (
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
              <section className="space-y-2">
                <div className="flex items-center gap-2 text-slate-100">
                  <Shield className="h-4 w-4 text-amber-400" />
                  <h2 className="font-semibold">{activeChallenge.title}</h2>
                </div>
                <p className="whitespace-pre-wrap leading-relaxed text-slate-300">
                  {activeChallenge.description || 'No description provided.'}
                </p>
                {activeChallenge.notes ? (
                  <div className="border-t border-white/[0.06] pt-2 text-slate-400">
                    <div className="font-medium text-slate-300">Notes</div>
                    <p className="mt-1 whitespace-pre-wrap">{activeChallenge.notes}</p>
                  </div>
                ) : null}
              </section>

              <section className="space-y-2 border-t border-white/[0.07] pt-3">
                <div className="flex items-center gap-1.5 font-medium text-slate-200">
                  <Globe className="h-3.5 w-3.5 text-emerald-400" />
                  <span>Network boundary</span>
                </div>
                {activeChallenge.instance?.host ? (
                  <div className="space-y-2 rounded-md border border-white/[0.08] bg-[#060a13] p-2.5">
                    <div className="break-all font-mono text-[11px] text-slate-200">
                      {activeChallenge.instance.connectionCommand ||
                        `${activeChallenge.instance.protocol}://${activeChallenge.instance.host}:${activeChallenge.instance.port}`}
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleProbeInstance()}
                      disabled={probing}
                      className="inline-flex items-center gap-1.5 rounded border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] text-emerald-200 hover:bg-emerald-500/20 disabled:opacity-50"
                    >
                      {probing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Globe className="h-3 w-3" />}
                      Probe instance
                    </button>
                    {probeMessage ? <p className="text-[11px] text-emerald-300">{probeMessage}</p> : null}
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-500">
                    Offline workspace. No authorized remote instance is configured.
                  </p>
                )}
              </section>

              <section className="space-y-2 border-t border-white/[0.07] pt-3">
                <div className="font-medium text-slate-200">Resources</div>
                {acquisition && acquisition.resources.length > 0 ? (
                  <ul className="space-y-1.5">
                    {acquisition.resources.map((res, idx) => (
                      <li
                        key={`${res.url}-${idx}`}
                        className="rounded border border-white/[0.06] bg-white/[0.02] p-2 text-[11px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-slate-200">
                            {res.fileName || res.url}
                          </span>
                          <span
                            className={
                              res.status === 'downloaded'
                                ? 'text-emerald-400'
                                : res.status === 'failed'
                                  ? 'text-rose-300'
                                  : 'text-amber-300'
                            }
                          >
                            {res.status}
                          </span>
                        </div>
                        {res.sha256 ? (
                          <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500">
                            SHA-256: {res.sha256}
                          </div>
                        ) : res.error ? (
                          <div className="mt-0.5 text-[10px] text-rose-300">{res.error}</div>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-[11px] text-slate-500">
                    No external resources acquired yet.
                  </p>
                )}
              </section>
            </div>
          )}

          {!isProject && activeChallenge && challengeRightTab === 'evidence' && (
            <div className="min-h-0 flex-1 overflow-auto p-3">
              <EvidenceWorkspacePanel key={activeChallenge.id} challenge={activeChallenge} />
            </div>
          )}

          {!isProject && activeChallenge && challengeRightTab === 'analysis' && (
            <div className="min-h-0 flex-1 overflow-auto p-3">
              <ChallengeIntelligencePanel
                key={activeChallenge.id}
                challenge={activeChallenge}
                selectedModelId={selectedModelId}
                refreshTrigger={intelRefreshNonce}
              />
            </div>
          )}

          {!isProject && activeChallenge && challengeRightTab === 'report' && (
            <div className="min-h-0 flex-1 overflow-auto p-3">
              <VerificationReportPanel
                key={activeChallenge.id}
                challenge={activeChallenge}
                selectedModelId={selectedModelId}
              />
            </div>
          )}

          {!isProject && activeChallenge && challengeRightTab === 'assistant' && (
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs">
              {openRouterConfigured === false && (
                <div className="rounded-md border border-amber-500/25 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-200">
                  OpenRouter API key is not configured. Configure a key in Settings to run model-assisted analysis.
                </div>
              )}
              {activeTask ? (
                <div className="space-y-2">
                  <div className="font-medium text-slate-100">{activeTask.title}</div>
                  <p className="leading-relaxed text-slate-300">{activeTask.summary}</p>
                  {activeTask.warnings?.length ? (
                    <div className="rounded border border-amber-500/25 bg-amber-950/20 p-2 text-[11px] text-amber-200">
                      {activeTask.warnings[0]}
                    </div>
                  ) : null}
                </div>
              ) : (
                <p className="text-slate-500">
                  Use Analysis or Report tabs to review structured evidence and notes for this challenge.
                </p>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
