import type { BuilderProjectRecord, Challenge } from '../../shared/types.js';

export interface WorkspaceMatchCandidate {
  workspaceType: 'builder' | 'ctf';
  workspaceId: string;
  title: string;
  score: number;
  updatedAt: string;
  reason: string;
}

export type WorkspaceMatchResolution =
  | {
      action: 'use_existing';
      workspaceType: 'builder' | 'ctf';
      workspaceId: string;
      title: string;
      reason: string;
    }
  | {
      action: 'clarify';
      workspaceType: 'builder' | 'ctf';
      question: string;
      candidates: WorkspaceMatchCandidate[];
    }
  | {
      action: 'none';
    };

const STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'my',
  'our',
  'your',
  'this',
  'that',
  'for',
  'with',
  'and',
  'or',
  'to',
  'in',
  'on',
  'of',
  'is',
  'are',
  'was',
  'be',
  'app',
  'application',
  'project',
  'website',
  'site',
  'web',
  'challenge',
  'ctf',
  'picoctf',
  'workspace',
  'existing',
  'current',
  'previous',
  'please',
  'can',
  'you',
  'help',
  'me',
  'fix',
  'update',
  'modify',
  'edit',
  'debug',
  'add',
  'change',
  'refactor',
  'improve',
  'continue',
  'resume',
  'solve',
  'build',
  'create',
  'make',
  'new',
  'feature',
  'bug',
  'error',
  'issue',
  'dark',
  'mode',
  'page',
  'test',
  'tests',
]);

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function tokenizeSignificant(value: string): string[] {
  return normalizeText(value)
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok));
}

function detectModificationIntent(text: string): boolean {
  return (
    /\b(?:modify|update|edit|change|refactor|debug|repair|improve|redesign|extend|fix|resolve)\b/i.test(
      text
    ) ||
    /\badd\s+(?:a|an|the|dark|light|new|more)?\s*[a-z0-9_-]+\s+(?:to|in|into|for)\s+(?:my|the|this|our|existing)\b/i.test(
      text
    ) ||
    /\b(?:in|on|to)\s+(?:my|the|existing|previous|current)\s+(?:project|app|application|website|site|api|server|dashboard|workspace)\b/i.test(
      text
    )
  );
}

function detectExplicitNewProjectIntent(text: string): boolean {
  return /\b(?:build|create|develop|scaffold|generate|start|make)\s+(?:a|an|me\s+a|me\s+an|a\s+new|an\s+new|brand\s+new)\b/i.test(
    text
  );
}

function detectCtfIntent(text: string): boolean {
  return /\b(?:picoctf|ctf|flag\{|picoctf\{|cipher|decrypt|decode|pcap|elf\s+binary|buffer\s+overflow|reverse\s+engineer|challenge)\b/i.test(
    text
  );
}

function detectCtfContinuationIntent(text: string): boolean {
  return /\b(?:continue|resume|revisit|reopen|re-?analyze|keep\s+working\s+on|next\s+step\s+on|back\s+to)\b/i.test(
    text
  );
}

function detectGeneralQuestionOnly(text: string): boolean {
  const trimmed = text.trim();
  const looksLikeQuestion =
    trimmed.endsWith('?') ||
    /^(?:explain|describe|define|what is|what are|what's|how do|how does|how can|why is|why do|why does|when should|where can|who is|tell me about|compare|difference between|which)\b/i.test(
      trimmed
    );
  return (
    looksLikeQuestion &&
    !detectModificationIntent(text) &&
    !detectExplicitNewProjectIntent(text) &&
    !detectCtfContinuationIntent(text) &&
    !/\b(?:this|my|the|existing)\s+(?:project|app|website|challenge|workspace|code|repo)\b/i.test(
      text
    )
  );
}

function scoreTitleAndContextMatch(
  normalizedPrompt: string,
  promptTokens: Set<string>,
  itemId: string,
  title: string,
  description: string,
  extraLinks?: string[]
): { score: number; reason: string; exactId: boolean; exactTitle: boolean } {
  const lowerPrompt = normalizedPrompt;
  if (itemId && new RegExp(`\\b${itemId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lowerPrompt)) {
    return { score: 100, reason: `Matched exact workspace ID ${itemId}.`, exactId: true, exactTitle: true };
  }

  const normTitle = normalizeText(title);
  if (normTitle.length >= 4 && lowerPrompt.includes(normTitle)) {
    return { score: 40 + normTitle.length / 10, reason: `Matched project/challenge title "${title}".`, exactId: false, exactTitle: true };
  }

  if (extraLinks && extraLinks.length > 0) {
    for (const link of extraLinks) {
      const normLink = link.trim().toLowerCase();
      if (normLink.length >= 10 && lowerPrompt.includes(normalizeText(normLink))) {
        return { score: 35, reason: `Matched challenge link ${link}.`, exactId: false, exactTitle: false };
      }
    }
  }

  const titleTokens = Array.from(new Set(tokenizeSignificant(title)));
  const descTokens = Array.from(new Set(tokenizeSignificant(description)));
  let titleOverlap = 0;
  const matchedTokens: string[] = [];
  for (const tok of titleTokens) {
    if (promptTokens.has(tok)) {
      titleOverlap += 1;
      matchedTokens.push(tok);
    }
  }
  let descOverlap = 0;
  for (const tok of descTokens) {
    if (promptTokens.has(tok)) {
      descOverlap += 1;
    }
  }

  const titleCoverage = titleTokens.length > 0 ? titleOverlap / titleTokens.length : 0;
  const score = titleOverlap * 4 + (titleCoverage >= 0.5 && titleOverlap >= 1 ? 4 : 0) + Math.min(descOverlap, 3) * 0.8;
  const reason =
    matchedTokens.length > 0
      ? `Matched keywords (${matchedTokens.join(', ')}) in "${title}".`
      : `Matched context for "${title}".`;

  return { score, reason, exactId: false, exactTitle: false };
}

export function resolveExistingWorkspaceCandidate(params: {
  description: string;
  instructions?: string;
  officialLinks?: string[];
  projects: BuilderProjectRecord[];
  challenges: Challenge[];
  recentProjectId?: string | null;
  recentChallengeId?: string | null;
}): WorkspaceMatchResolution {
  const combined = [params.description, params.instructions ?? '', ...(params.officialLinks ?? [])]
    .join('\n')
    .trim();
  if (!combined) {
    return { action: 'none' };
  }

  // Ordinary conceptual questions should go to Assistant, never hijack a workspace
  if (detectGeneralQuestionOnly(params.description)) {
    return { action: 'none' };
  }

  const normalizedPrompt = normalizeText(combined);
  const promptTokens = new Set(tokenizeSignificant(combined));
  const isExplicitNew = detectExplicitNewProjectIntent(combined);
  const isModify = detectModificationIntent(combined);
  const isCtf = detectCtfIntent(combined);
  const isCtfContinue = detectCtfContinuationIntent(combined);

  // 1. Check exact workspace ID mentions first (unambiguous across both platforms)
  for (const proj of params.projects) {
    if (combined.includes(proj.id)) {
      return {
        action: 'use_existing',
        workspaceType: 'builder',
        workspaceId: proj.id,
        title: proj.title,
        reason: `Matched Builder project ID ${proj.id}.`,
      };
    }
  }
  for (const chal of params.challenges) {
    if (combined.includes(chal.id)) {
      return {
        action: 'use_existing',
        workspaceType: 'ctf',
        workspaceId: chal.id,
        title: chal.title,
        reason: `Matched Challenge Lab ID ${chal.id}.`,
      };
    }
  }

  // Score Builder projects
  const builderCandidates: WorkspaceMatchCandidate[] = params.projects
    .map((proj) => {
      const m = scoreTitleAndContextMatch(
        normalizedPrompt,
        promptTokens,
        proj.id,
        proj.title,
        proj.description
      );
      const recencyBonus = proj.id === params.recentProjectId ? 0.5 : 0;
      return {
        workspaceType: 'builder' as const,
        workspaceId: proj.id,
        title: proj.title,
        score: m.score + recencyBonus,
        updatedAt: proj.updatedAt,
        reason: m.reason,
      };
    })
    .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));

  // Score CTF challenges
  const challengeCandidates: WorkspaceMatchCandidate[] = params.challenges
    .map((chal) => {
      const m = scoreTitleAndContextMatch(
        normalizedPrompt,
        promptTokens,
        chal.id,
        chal.title,
        chal.description,
        chal.instanceDetection?.referenceLinks ?? (chal.source ? [chal.source] : undefined)
      );
      const recencyBonus = chal.id === params.recentChallengeId ? 0.5 : 0;
      return {
        workspaceType: 'ctf' as const,
        workspaceId: chal.id,
        title: chal.title,
        score: m.score + recencyBonus,
        updatedAt: chal.updatedAt,
        reason: m.reason,
      };
    })
    .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));

  // 2. Check CTF challenge reuse / continuation
  if (isCtf || isCtfContinue) {
    const topCtf = challengeCandidates[0];
    const secondCtf = challengeCandidates[1];
    if (topCtf && topCtf.score >= 8) {
      if (!secondCtf || topCtf.score - secondCtf.score >= 4 || topCtf.score >= 35) {
        return {
          action: 'use_existing',
          workspaceType: 'ctf',
          workspaceId: topCtf.workspaceId,
          title: topCtf.title,
          reason: topCtf.reason,
        };
      }
      const listLabel = challengeCandidates
        .slice(0, 4)
        .map((c) => `"${c.title}"`)
        .join(', ');
      return {
        action: 'clarify',
        workspaceType: 'ctf',
        question: `Which existing CTF challenge would you like to open (${listLabel}), or should I create a new challenge workspace?`,
        candidates: challengeCandidates.slice(0, 5),
      };
    }

    if (
      isCtf &&
      isCtfContinue &&
      !isExplicitNew &&
      params.challenges.length === 1
    ) {
      const only = params.challenges[0];
      return {
        action: 'use_existing',
        workspaceType: 'ctf',
        workspaceId: only.id,
        title: only.title,
        reason: `Continuing your active CTF challenge "${only.title}".`,
      };
    }

    if (
      isCtf &&
      isCtfContinue &&
      !isExplicitNew &&
      params.challenges.length > 1
    ) {
      const listLabel = challengeCandidates
        .slice(0, 4)
        .map((c) => `"${c.title}"`)
        .join(', ');
      return {
        action: 'clarify',
        workspaceType: 'ctf',
        question: `Which existing CTF challenge should I continue (${listLabel}), or should I create a new one?`,
        candidates: challengeCandidates.slice(0, 5),
      };
    }
  }

  // 3. Check Builder project modification / continuation
  if (!isCtf) {
    const topBuilder = builderCandidates[0];
    const secondBuilder = builderCandidates[1];

    // Strong title/token match on a non-"create brand new" request
    if (topBuilder && topBuilder.score >= 8 && (!isExplicitNew || isModify || topBuilder.score >= 35)) {
      if (!secondBuilder || topBuilder.score - secondBuilder.score >= 4 || topBuilder.score >= 35) {
        return {
          action: 'use_existing',
          workspaceType: 'builder',
          workspaceId: topBuilder.workspaceId,
          title: topBuilder.title,
          reason: topBuilder.reason,
        };
      }
      const listLabel = builderCandidates
        .slice(0, 4)
        .map((c) => `"${c.title}"`)
        .join(', ');
      return {
        action: 'clarify',
        workspaceType: 'builder',
        question: `Which existing Builder project should I open and modify (${listLabel})?`,
        candidates: builderCandidates.slice(0, 5),
      };
    }

    // Weak token match (score >= 4) only if it clearly asks to modify/fix/update and isn't creating a new project
    if (
      (isModify || isCtfContinue) &&
      !isExplicitNew &&
      topBuilder &&
      topBuilder.score >= 4 &&
      (!secondBuilder || topBuilder.score - secondBuilder.score >= 2)
    ) {
      return {
        action: 'use_existing',
        workspaceType: 'builder',
        workspaceId: topBuilder.workspaceId,
        title: topBuilder.title,
        reason: topBuilder.reason,
      };
    }

    // Generic modification intent ("fix the bug in my project", "update the existing app") with ambiguous projects
    const refersToExistingProject =
      /\b(?:existing|previous|current|my|the)\s+(?:project|app|application|website|site|api|dashboard|workspace)\b/i.test(
        combined
      );
    if ((isModify || refersToExistingProject) && !isExplicitNew && params.projects.length > 0) {
      if (params.projects.length === 1) {
        const only = params.projects[0];
        return {
          action: 'use_existing',
          workspaceType: 'builder',
          workspaceId: only.id,
          title: only.title,
          reason: `Matched your existing Builder project "${only.title}".`,
        };
      }
      if (refersToExistingProject || (isModify && !isExplicitNew)) {
        const listLabel = builderCandidates
          .slice(0, 4)
          .map((c) => `"${c.title}"`)
          .join(', ');
        return {
          action: 'clarify',
          workspaceType: 'builder',
          question: `I found multiple existing Builder projects (${listLabel}). Which project should I open and modify, or would you like to create a new project?`,
          candidates: builderCandidates.slice(0, 5),
        };
      }
    }
  }

  return { action: 'none' };
}
