import type { PublicDualTaskResult, WorkspaceHandoff, WorkspaceHandoffType } from './types.js';

export type AppPrimaryNav = 'cli' | 'challenges' | 'assistant' | 'history' | 'settings';

export interface ParsedAppRoute {
  nav: AppPrimaryNav;
  challengeId: string | null;
  conversationId: string | null;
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

export function buildCliRoute(challengeId?: string | null): string {
  const safe = challengeId ? sanitizeSegment(challengeId) : null;
  return safe ? `/cli/${encodeURIComponent(safe)}` : '/cli';
}

export function buildChallengeLabRoute(challengeId?: string | null): string {
  const safe = challengeId ? sanitizeSegment(challengeId) : null;
  return safe ? `/challenge-lab/challenges/${encodeURIComponent(safe)}` : '/challenge-lab';
}

export function buildAssistantRoute(conversationId?: string | null): string {
  const safe = conversationId ? sanitizeSegment(conversationId) : null;
  return safe ? `/assistant/conversations/${encodeURIComponent(safe)}` : '/assistant';
}

/** @deprecated Retained for backend compatibility with DualAgentOrchestratorService handoff records. */
export function buildBuilderRoute(projectId?: string | null): string {
  const safe = projectId ? sanitizeSegment(projectId) : null;
  return safe ? `/builder/projects/${encodeURIComponent(safe)}` : '/builder';
}

export function buildNavRoute(
  nav: AppPrimaryNav,
  ids?: {
    challengeId?: string | null;
    conversationId?: string | null;
  }
): string {
  switch (nav) {
    case 'cli':
      return buildCliRoute(ids?.challengeId);
    case 'challenges':
      return '/challenges';
    case 'assistant':
      return buildAssistantRoute(ids?.conversationId);
    case 'history':
      return '/history';
    case 'settings':
      return '/settings';
  }
}

export function parseAppRoute(pathname: string): ParsedAppRoute {
  const clean = (pathname || '/').split('?')[0].split('#')[0].replace(/\/+$/, '') || '/';
  const parts = clean.split('/').filter(Boolean);

  if (parts.length === 0) {
    return { nav: 'cli', challengeId: null, conversationId: null };
  }

  const [head, second, third] = parts;

  if (head === 'cli') {
    return {
      nav: 'cli',
      challengeId: sanitizeSegment(second),
      conversationId: null,
    };
  }

  // Preserve deep-links to existing challenge workspaces by opening them in CTF Agent.
  if (head === 'challenge-lab' || head === 'lab') {
    if (second === 'challenges') {
      return {
        nav: 'cli',
        challengeId: sanitizeSegment(third),
        conversationId: null,
      };
    }
    return {
      nav: 'cli',
      challengeId: sanitizeSegment(second),
      conversationId: null,
    };
  }

  if (head === 'workspace' && second === 'challenges') {
    return {
      nav: 'cli',
      challengeId: sanitizeSegment(third),
      conversationId: null,
    };
  }

  if (head === 'challenges') {
    return { nav: 'challenges', challengeId: null, conversationId: null };
  }

  if (head === 'assistant') {
    if (second === 'conversations') {
      return {
        nav: 'assistant',
        challengeId: null,
        conversationId: sanitizeSegment(third),
      };
    }
    return {
      nav: 'assistant',
      challengeId: null,
      conversationId: sanitizeSegment(second),
    };
  }

  if (head === 'history') {
    return { nav: 'history', challengeId: null, conversationId: null };
  }

  if (head === 'settings') {
    return { nav: 'settings', challengeId: null, conversationId: null };
  }

  // Obsolete Builder, Projects, Diagnostics, and unknown routes default to CTF Agent.
  return { nav: 'cli', challengeId: null, conversationId: null };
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
