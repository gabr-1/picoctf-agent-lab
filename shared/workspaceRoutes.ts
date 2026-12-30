import type { PublicDualTaskResult, WorkspaceHandoff, WorkspaceHandoffType } from './types.js';

export type AppPrimaryNav =
  | 'home'
  | 'cli'
  | 'workspace'
  | 'builder'
  | 'lab'
  | 'assistant'
  | 'projects'
  | 'challenges'
  | 'history'
  | 'settings'
  | 'details';

export type AppDetailsTab = 'platforms' | 'orchestration' | 'architecture';

export interface ParsedAppRoute {
  nav: AppPrimaryNav;
  workspaceType?: 'project' | 'challenge';
  projectId: string | null;
  challengeId: string | null;
  conversationId: string | null;
  detailsTab?: AppDetailsTab;
}

const SAFE_ROUTE_SEGMENT = /^[a-zA-Z0-9_-]{1,80}$/;

function sanitizeSegment(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const decoded = decodeURIComponent(raw).trim();
    return SAFE_ROUTE_SEGMENT.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export function buildWorkspaceRoute(opts?: {
  projectId?: string | null;
  challengeId?: string | null;
}): string {
  const safeProject = opts?.projectId ? sanitizeSegment(opts.projectId) : null;
  if (safeProject) {
    return `/workspace/projects/${encodeURIComponent(safeProject)}`;
  }
  const safeChallenge = opts?.challengeId ? sanitizeSegment(opts.challengeId) : null;
  if (safeChallenge) {
    return `/workspace/challenges/${encodeURIComponent(safeChallenge)}`;
  }
  return '/workspace';
}

export function buildBuilderRoute(projectId?: string | null): string {
  const safe = projectId ? sanitizeSegment(projectId) : null;
  return safe ? `/builder/projects/${encodeURIComponent(safe)}` : '/builder';
}

export function buildChallengeLabRoute(challengeId?: string | null): string {
  const safe = challengeId ? sanitizeSegment(challengeId) : null;
  return safe ? `/challenge-lab/challenges/${encodeURIComponent(safe)}` : '/challenge-lab';
}

export function buildAssistantRoute(conversationId?: string | null): string {
  const safe = conversationId ? sanitizeSegment(conversationId) : null;
  return safe ? `/assistant/conversations/${encodeURIComponent(safe)}` : '/assistant';
}

export function buildCliRoute(challengeId?: string | null): string {
  const safe = challengeId ? sanitizeSegment(challengeId) : null;
  return safe ? `/cli/${encodeURIComponent(safe)}` : '/cli';
}

export function buildNavRoute(
  nav: AppPrimaryNav,
  ids?: {
    projectId?: string | null;
    challengeId?: string | null;
    conversationId?: string | null;
    detailsTab?: AppDetailsTab;
  }
): string {
  switch (nav) {
    case 'home':
      return '/';
    case 'cli':
      return buildCliRoute(ids?.challengeId);
    case 'workspace':
      return buildWorkspaceRoute({
        projectId: ids?.projectId,
        challengeId: ids?.challengeId,
      });
    case 'builder':
      return buildBuilderRoute(ids?.projectId);
    case 'lab':
      return buildChallengeLabRoute(ids?.challengeId);
    case 'assistant':
      return buildAssistantRoute(ids?.conversationId);
    case 'projects':
      return '/projects';
    case 'challenges':
      return '/challenges';
    case 'history':
      return '/history';
    case 'settings':
      return '/settings';
    case 'details':
      return ids?.detailsTab && ids.detailsTab !== 'platforms'
        ? `/details/${ids.detailsTab}`
        : '/details';
  }
}

export function parseAppRoute(pathname: string): ParsedAppRoute {
  const clean = (pathname || '/').split('?')[0].split('#')[0].replace(/\/+$/, '') || '/';
  const parts = clean.split('/').filter(Boolean);

  if (parts.length === 0) {
    return { nav: 'home', projectId: null, challengeId: null, conversationId: null };
  }

  const [head, second, third] = parts;

  if (head === 'cli') {
    return {
      nav: 'cli',
      workspaceType: 'challenge',
      projectId: null,
      challengeId: sanitizeSegment(second),
      conversationId: null,
    };
  }

  if (head === 'workspace') {
    if (second === 'projects') {
      return {
        nav: 'workspace',
        workspaceType: 'project',
        projectId: sanitizeSegment(third),
        challengeId: null,
        conversationId: null,
      };
    }
    if (second === 'challenges') {
      return {
        nav: 'workspace',
        workspaceType: 'challenge',
        projectId: null,
        challengeId: sanitizeSegment(third),
        conversationId: null,
      };
    }
    const seg = sanitizeSegment(second);
    if (seg && seg.startsWith('prj_')) {
      return {
        nav: 'workspace',
        workspaceType: 'project',
        projectId: seg,
        challengeId: null,
        conversationId: null,
      };
    }
    if (seg && seg.startsWith('chal_')) {
      return {
        nav: 'workspace',
        workspaceType: 'challenge',
        projectId: null,
        challengeId: seg,
        conversationId: null,
      };
    }
    return {
      nav: 'workspace',
      projectId: null,
      challengeId: null,
      conversationId: null,
    };
  }

  if (head === 'builder') {
    if (second === 'projects') {
      return {
        nav: 'builder',
        workspaceType: 'project',
        projectId: sanitizeSegment(third),
        challengeId: null,
        conversationId: null,
      };
    }
    return {
      nav: 'builder',
      workspaceType: 'project',
      projectId: sanitizeSegment(second),
      challengeId: null,
      conversationId: null,
    };
  }

  if (head === 'challenge-lab' || head === 'lab') {
    if (second === 'challenges') {
      return {
        nav: 'lab',
        workspaceType: 'challenge',
        projectId: null,
        challengeId: sanitizeSegment(third),
        conversationId: null,
      };
    }
    return {
      nav: 'lab',
      workspaceType: 'challenge',
      projectId: null,
      challengeId: sanitizeSegment(second),
      conversationId: null,
    };
  }

  if (head === 'assistant') {
    if (second === 'conversations') {
      return {
        nav: 'assistant',
        projectId: null,
        challengeId: null,
        conversationId: sanitizeSegment(third),
      };
    }
    return {
      nav: 'assistant',
      projectId: null,
      challengeId: null,
      conversationId: sanitizeSegment(second),
    };
  }

  if (head === 'projects') {
    return { nav: 'projects', projectId: null, challengeId: null, conversationId: null };
  }
  if (head === 'challenges') {
    return { nav: 'challenges', projectId: null, challengeId: null, conversationId: null };
  }
  if (head === 'history') {
    return { nav: 'history', projectId: null, challengeId: null, conversationId: null };
  }
  if (head === 'settings') {
    return { nav: 'settings', projectId: null, challengeId: null, conversationId: null };
  }
  if (head === 'details') {
    const detailsTab: AppDetailsTab =
      second === 'orchestration' || second === 'architecture' ? second : 'platforms';
    return {
      nav: 'details',
      projectId: null,
      challengeId: null,
      conversationId: null,
      detailsTab,
    };
  }

  return { nav: 'home', projectId: null, challengeId: null, conversationId: null };
}

export function buildHandoffPayload(params: {
  taskId: string;
  workspaceId: string;
  workspaceType: WorkspaceHandoffType;
  status: PublicDualTaskResult['status'];
  initialRequest: string;
  conversationId?: string;
  matchedExisting?: boolean;
  createdWorkspace?: boolean;
  targetName?: string;
}): WorkspaceHandoff {
  const { workspaceType, workspaceId, conversationId } = params;
  if (workspaceType === 'builder') {
    return {
      taskId: params.taskId,
      workspaceId,
      workspaceType: 'builder',
      projectId: workspaceId,
      route: buildBuilderRoute(workspaceId),
      status: params.status,
      initialRequest: params.initialRequest,
      ...(params.matchedExisting !== undefined ? { matchedExisting: params.matchedExisting } : {}),
      ...(params.createdWorkspace !== undefined ? { createdWorkspace: params.createdWorkspace } : {}),
      ...(params.targetName ? { targetName: params.targetName } : {}),
    };
  }
  if (workspaceType === 'ctf') {
    return {
      taskId: params.taskId,
      workspaceId,
      workspaceType: 'ctf',
      challengeId: workspaceId,
      route: buildChallengeLabRoute(workspaceId),
      status: params.status,
      initialRequest: params.initialRequest,
      ...(params.matchedExisting !== undefined ? { matchedExisting: params.matchedExisting } : {}),
      ...(params.createdWorkspace !== undefined ? { createdWorkspace: params.createdWorkspace } : {}),
      ...(params.targetName ? { targetName: params.targetName } : {}),
    };
  }
  const convId = conversationId ?? (workspaceId !== 'pending' ? workspaceId : undefined);
  return {
    taskId: params.taskId,
    workspaceId: convId ?? workspaceId,
    workspaceType: 'assistant',
    ...(convId ? { conversationId: convId } : {}),
    route: buildAssistantRoute(convId ?? null),
    status: params.status,
    initialRequest: params.initialRequest,
    ...(params.matchedExisting !== undefined ? { matchedExisting: params.matchedExisting } : {}),
    ...(params.createdWorkspace !== undefined ? { createdWorkspace: params.createdWorkspace } : {}),
  };
}

export function resolveTaskHandoff(task: PublicDualTaskResult | null | undefined): WorkspaceHandoff | null {
  if (!task) return null;
  if (task.handoff && task.handoff.route) {
    return {
      ...task.handoff,
      status: task.status,
    };
  }
  if (task.mode === 'NEEDS_CLARIFICATION') {
    return null;
  }
  if (task.mode === 'ASSISTANT' || task.platform === 'assistant') {
    return buildHandoffPayload({
      taskId: task.taskId,
      workspaceId: task.assistantConversationId ?? task.workspaceId,
      workspaceType: 'assistant',
      conversationId: task.assistantConversationId,
      status: task.status,
      initialRequest: task.requestText,
    });
  }
  if (task.workspaceId && task.workspaceId !== 'pending') {
    const isBuilder =
      task.platform === 'builder' ||
      task.workspaceId.startsWith('prj_') ||
      (task.mode === 'BUILD' && task.platform !== 'ctf');
    return buildHandoffPayload({
      taskId: task.taskId,
      workspaceId: task.workspaceId,
      workspaceType: isBuilder ? 'builder' : 'ctf',
      status: task.status,
      initialRequest: task.requestText,
      targetName: task.title,
    });
  }
  return null;
}
