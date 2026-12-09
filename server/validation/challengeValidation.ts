import {
  CHALLENGE_CATEGORIES,
  CHALLENGE_DIFFICULTIES,
  CHALLENGE_STATUSES,
  type ChallengeCategory,
  type ChallengeCreateInput,
  type ChallengeDifficulty,
  type ChallengeStatus,
  type ChallengeUpdateInput,
} from '../../shared/types.js';

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

function isCategory(val: unknown): val is ChallengeCategory {
  return (
    typeof val === 'string' &&
    (CHALLENGE_CATEGORIES as readonly string[]).includes(val)
  );
}

function isDifficulty(val: unknown): val is ChallengeDifficulty {
  return (
    typeof val === 'string' &&
    (CHALLENGE_DIFFICULTIES as readonly string[]).includes(val)
  );
}

function isStatus(val: unknown): val is ChallengeStatus {
  return (
    typeof val === 'string' &&
    (CHALLENGE_STATUSES as readonly string[]).includes(val)
  );
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function validateChallengeCreate(
  raw: unknown
): ValidationResult<ChallengeCreateInput> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  if (typeof raw.title !== 'string' || raw.title.trim().length === 0) {
    return { ok: false, error: 'Title is required.' };
  }
  if (raw.title.trim().length > 140) {
    return { ok: false, error: 'Title must be 140 characters or fewer.' };
  }

  if (!isCategory(raw.category)) {
    return { ok: false, error: 'Invalid challenge category.' };
  }

  if (!isDifficulty(raw.difficulty)) {
    return { ok: false, error: 'Invalid challenge difficulty.' };
  }

  const pointsNum = Number(raw.points);
  if (!Number.isInteger(pointsNum) || pointsNum < 0 || pointsNum > 10000) {
    return { ok: false, error: 'Points must be an integer between 0 and 10000.' };
  }

  if (raw.status !== undefined && !isStatus(raw.status)) {
    return { ok: false, error: 'Invalid challenge status.' };
  }

  if (typeof raw.description !== 'string' || raw.description.trim().length === 0) {
    return { ok: false, error: 'Description is required.' };
  }
  if (raw.description.trim().length > 5000) {
    return { ok: false, error: 'Description must be 5000 characters or fewer.' };
  }

  if (raw.source !== undefined && (typeof raw.source !== 'string' || raw.source.length > 120)) {
    return { ok: false, error: 'Source must be a string of 120 characters or fewer.' };
  }
  if (raw.notes !== undefined && (typeof raw.notes !== 'string' || raw.notes.length > 10000)) {
    return { ok: false, error: 'Notes must be a string of 10000 characters or fewer.' };
  }
  if (
    raw.flagFormat !== undefined &&
    (typeof raw.flagFormat !== 'string' || raw.flagFormat.length > 120)
  ) {
    return { ok: false, error: 'Flag format must be a string of 120 characters or fewer.' };
  }
  if (
    raw.submittedFlag !== undefined &&
    (typeof raw.submittedFlag !== 'string' || raw.submittedFlag.length > 500)
  ) {
    return { ok: false, error: 'Submitted flag must be a string of 500 characters or fewer.' };
  }

  return {
    ok: true,
    data: {
      title: raw.title.trim(),
      category: raw.category,
      difficulty: raw.difficulty,
      points: pointsNum,
      status: raw.status,
      source: raw.source,
      description: raw.description.trim(),
      notes: raw.notes,
      flagFormat: raw.flagFormat,
      submittedFlag: raw.submittedFlag,
    },
  };
}

export function validateChallengeUpdate(
  raw: unknown
): ValidationResult<ChallengeUpdateInput> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const patch: ChallengeUpdateInput = {};

  if (raw.title !== undefined) {
    if (typeof raw.title !== 'string' || raw.title.trim().length === 0 || raw.title.trim().length > 140) {
      return { ok: false, error: 'Title must be between 1 and 140 characters.' };
    }
    patch.title = raw.title.trim();
  }

  if (raw.category !== undefined) {
    if (!isCategory(raw.category)) {
      return { ok: false, error: 'Invalid challenge category.' };
    }
    patch.category = raw.category;
  }

  if (raw.difficulty !== undefined) {
    if (!isDifficulty(raw.difficulty)) {
      return { ok: false, error: 'Invalid challenge difficulty.' };
    }
    patch.difficulty = raw.difficulty;
  }

  if (raw.points !== undefined) {
    const pointsNum = Number(raw.points);
    if (!Number.isInteger(pointsNum) || pointsNum < 0 || pointsNum > 10000) {
      return { ok: false, error: 'Points must be an integer between 0 and 10000.' };
    }
    patch.points = pointsNum;
  }

  if (raw.status !== undefined) {
    if (!isStatus(raw.status)) {
      return { ok: false, error: 'Invalid challenge status.' };
    }
    patch.status = raw.status;
  }

  if (raw.description !== undefined) {
    if (
      typeof raw.description !== 'string' ||
      raw.description.trim().length === 0 ||
      raw.description.trim().length > 5000
    ) {
      return { ok: false, error: 'Description must be between 1 and 5000 characters.' };
    }
    patch.description = raw.description.trim();
  }

  if (raw.source !== undefined) {
    if (typeof raw.source !== 'string' || raw.source.length > 120) {
      return { ok: false, error: 'Source must be 120 characters or fewer.' };
    }
    patch.source = raw.source;
  }

  if (raw.notes !== undefined) {
    if (typeof raw.notes !== 'string' || raw.notes.length > 10000) {
      return { ok: false, error: 'Notes must be 10000 characters or fewer.' };
    }
    patch.notes = raw.notes;
  }

  if (raw.flagFormat !== undefined) {
    if (typeof raw.flagFormat !== 'string' || raw.flagFormat.length > 120) {
      return { ok: false, error: 'Flag format must be 120 characters or fewer.' };
    }
    patch.flagFormat = raw.flagFormat;
  }

  if (raw.submittedFlag !== undefined) {
    if (typeof raw.submittedFlag !== 'string' || raw.submittedFlag.length > 500) {
      return { ok: false, error: 'Submitted flag must be 500 characters or fewer.' };
    }
    patch.submittedFlag = raw.submittedFlag;
  }

  return { ok: true, data: patch };
}
