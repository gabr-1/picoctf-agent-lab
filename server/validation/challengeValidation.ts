import {
  CHALLENGE_CATEGORIES,
  CHALLENGE_DIFFICULTIES,
  CHALLENGE_STATUSES,
  INSTANCE_DETECTION_STATUSES,
  type ChallengeCategory,
  type ChallengeCreateInput,
  type ChallengeDifficulty,
  type ChallengeInstanceConfig,
  type ChallengeInstanceDetection,
  type ChallengeInstanceDetectionStatus,
  type ChallengeInstanceProtocol,
  type ChallengeInstanceStatus,
  type ChallengeStatus,
  type ChallengeUpdateInput,
} from '../../shared/types.js';
import { validateCompetitionTarget } from '../terminal/networkPolicy.js';

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

const INSTANCE_PROTOCOLS: readonly ChallengeInstanceProtocol[] = ['nc', 'tcp', 'udp', 'http'];
const INSTANCE_STATUSES: readonly ChallengeInstanceStatus[] = [
  'stopped',
  'running',
  'expired',
  'unreachable',
  'unknown',
];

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

function validateChallengeInstanceInput(
  raw: unknown
): ValidationResult<Partial<ChallengeInstanceConfig>> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Challenge instance configuration must be an object.' };
  }

  if (typeof raw.host !== 'string' || raw.host.trim().length === 0) {
    return { ok: false, error: 'Instance host is required.' };
  }
  if (raw.host.trim().length > 253) {
    return { ok: false, error: 'Instance host must be 253 characters or fewer.' };
  }

  const portNum = Number(raw.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return { ok: false, error: 'Instance port must be an integer between 1 and 65535.' };
  }

  const protocolRaw = raw.protocol === undefined ? 'nc' : raw.protocol;
  if (
    typeof protocolRaw !== 'string' ||
    !(INSTANCE_PROTOCOLS as readonly string[]).includes(protocolRaw)
  ) {
    return { ok: false, error: 'Instance protocol must be one of: nc, tcp, udp, http.' };
  }
  const protocol = protocolRaw as ChallengeInstanceProtocol;

  try {
    validateCompetitionTarget({
      host: raw.host.trim(),
      port: portNum,
      protocol: protocol === 'udp' ? 'udp' : 'tcp',
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid challenge instance target.',
    };
  }

  let connectionCommand: string | undefined;
  if (raw.connectionCommand !== undefined) {
    if (typeof raw.connectionCommand !== 'string' || raw.connectionCommand.length > 300) {
      return {
        ok: false,
        error: 'Instance connectionCommand must be a string of 300 characters or fewer.',
      };
    }
    connectionCommand = raw.connectionCommand.trim() || undefined;
  }

  const active = raw.active === undefined ? true : Boolean(raw.active);

  let status: ChallengeInstanceStatus = 'unknown';
  if (raw.status !== undefined) {
    if (
      typeof raw.status !== 'string' ||
      !(INSTANCE_STATUSES as readonly string[]).includes(raw.status)
    ) {
      return { ok: false, error: 'Invalid instance status.' };
    }
    status = raw.status as ChallengeInstanceStatus;
  }

  let expiresAt: string | null | undefined;
  if (raw.expiresAt !== undefined) {
    if (raw.expiresAt === null || raw.expiresAt === '') {
      expiresAt = null;
    } else if (typeof raw.expiresAt === 'string') {
      const parsedDate = Date.parse(raw.expiresAt.trim());
      if (!Number.isFinite(parsedDate)) {
        return { ok: false, error: 'Instance expiresAt must be a valid ISO date/time.' };
      }
      expiresAt = new Date(parsedDate).toISOString();
    } else {
      return { ok: false, error: 'Instance expiresAt must be an ISO string or null.' };
    }
  }

  const cleanHost = raw.host.trim().toLowerCase();
  const defaultCommand =
    protocol === 'http'
      ? `http://${cleanHost}:${portNum}`
      : protocol === 'udp'
        ? `nc -u ${cleanHost} ${portNum}`
        : `nc ${cleanHost} ${portNum}`;

  return {
    ok: true,
    data: {
      host: cleanHost,
      port: portNum,
      protocol,
      connectionCommand: connectionCommand ?? defaultCommand,
      active,
      status,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    },
  };
}

function isDetectionStatus(val: unknown): val is ChallengeInstanceDetectionStatus {
  return (
    typeof val === 'string' &&
    (INSTANCE_DETECTION_STATUSES as readonly string[]).includes(val)
  );
}

function validateOfficialLinksInput(raw: unknown): ValidationResult<string[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'officialLinks must be an array of URL strings.' };
  }
  if (raw.length > 20) {
    return { ok: false, error: 'officialLinks supports at most 20 URLs.' };
  }
  const clean: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.trim().length > 500) {
      return { ok: false, error: 'Each official link must be a non-empty URL of 500 characters or fewer.' };
    }
    try {
      const parsed = new URL(item.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'Official links must use http:// or https://.' };
      }
      clean.push(parsed.toString());
    } catch {
      return { ok: false, error: `Invalid official link URL: ${item}` };
    }
  }
  return { ok: true, data: clean };
}

function validateChallengeInstanceDetectionInput(
  raw: unknown
): ValidationResult<ChallengeInstanceDetection> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'instanceDetection must be an object.' };
  }
  if (!isDetectionStatus(raw.status)) {
    return { ok: false, error: 'Invalid instanceDetection status.' };
  }
  if (!isCategory(raw.detectedCategory)) {
    return { ok: false, error: 'Invalid instanceDetection detectedCategory.' };
  }
  const confidence =
    raw.categoryConfidence === 'high' ||
    raw.categoryConfidence === 'medium' ||
    raw.categoryConfidence === 'low'
      ? raw.categoryConfidence
      : 'low';

  let hostname: string | null = null;
  let port: number | null = null;
  let protocol: ChallengeInstanceProtocol | null = null;

  if (raw.status === 'INSTANCE_AVAILABLE') {
    if (typeof raw.hostname !== 'string' || raw.hostname.trim().length === 0) {
      return { ok: false, error: 'INSTANCE_AVAILABLE requires a hostname.' };
    }
    const portNum = Number(raw.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, error: 'INSTANCE_AVAILABLE requires a valid port (1-65535).' };
    }
    const protoRaw = raw.protocol ?? 'nc';
    if (
      typeof protoRaw !== 'string' ||
      !(INSTANCE_PROTOCOLS as readonly string[]).includes(protoRaw)
    ) {
      return { ok: false, error: 'Invalid instanceDetection protocol.' };
    }
    protocol = protoRaw as ChallengeInstanceProtocol;
    try {
      const target = validateCompetitionTarget({
        host: raw.hostname.trim(),
        port: portNum,
        protocol: protocol === 'udp' ? 'udp' : 'tcp',
      });
      hostname = target.host;
      port = target.port;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Blocked instanceDetection target.',
      };
    }
  }

  const strOrNull = (val: unknown, maxLen: number): string | null =>
    typeof val === 'string' && val.trim().length > 0 ? val.trim().slice(0, maxLen) : null;

  const strList = (val: unknown, maxItems = 20): string[] =>
    Array.isArray(val)
      ? val
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim().slice(0, 400))
          .slice(0, maxItems)
      : [];

  return {
    ok: true,
    data: {
      status: raw.status,
      detectedCategory: raw.detectedCategory,
      categoryConfidence: confidence,
      hostname,
      port,
      protocol,
      connectionInstructions: strOrNull(raw.connectionInstructions, 350),
      credentialsRequired: Boolean(raw.credentialsRequired),
      credentialsHint: strOrNull(raw.credentialsHint, 300),
      sourceExcerpt: strOrNull(raw.sourceExcerpt, 400),
      sourceLocation: strOrNull(raw.sourceLocation, 120),
      missingInformation: strList(raw.missingInformation, 8),
      downloadableFiles: strList(raw.downloadableFiles, 20),
      referenceLinks: strList(raw.referenceLinks, 20),
      reason: strOrNull(raw.reason, 500) ?? 'Instance detection completed.',
      detectionMode: raw.detectionMode === 'ai_assisted' ? 'ai_assisted' : 'deterministic',
      analyzedAt: strOrNull(raw.analyzedAt, 64) ?? new Date().toISOString(),
    },
  };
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
    raw.instructions !== undefined &&
    (typeof raw.instructions !== 'string' || raw.instructions.length > 5000)
  ) {
    return { ok: false, error: 'Instructions must be a string of 5000 characters or fewer.' };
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

  let officialLinks: string[] | undefined;
  if (raw.officialLinks !== undefined) {
    const linksRes = validateOfficialLinksInput(raw.officialLinks);
    if (!linksRes.ok) {
      return { ok: false, error: linksRes.error };
    }
    officialLinks = linksRes.data;
  }

  let validatedInstance: Partial<ChallengeInstanceConfig> | undefined;
  if (raw.instance !== undefined && raw.instance !== null) {
    const instRes = validateChallengeInstanceInput(raw.instance);
    if (!instRes.ok) {
      return { ok: false, error: instRes.error };
    }
    validatedInstance = instRes.data;
  }

  let validatedDetection: ChallengeInstanceDetection | undefined;
  if (raw.instanceDetection !== undefined && raw.instanceDetection !== null) {
    const detRes = validateChallengeInstanceDetectionInput(raw.instanceDetection);
    if (!detRes.ok) {
      return { ok: false, error: detRes.error };
    }
    validatedDetection = detRes.data;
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
      ...(validatedInstance ? { instance: validatedInstance } : {}),
      ...(validatedDetection ? { instanceDetection: validatedDetection } : {}),
      ...(raw.autoDetectInstance !== undefined
        ? { autoDetectInstance: Boolean(raw.autoDetectInstance) }
        : {}),
      ...(typeof raw.instructions === 'string' && raw.instructions.trim()
        ? { instructions: raw.instructions.trim() }
        : {}),
      ...(officialLinks && officialLinks.length > 0 ? { officialLinks } : {}),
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

  if (raw.instance !== undefined) {
    if (raw.instance === null) {
      patch.instance = null;
    } else {
      const instRes = validateChallengeInstanceInput(raw.instance);
      if (!instRes.ok) {
        return { ok: false, error: instRes.error };
      }
      patch.instance = instRes.data;
    }
  }

  if (raw.instanceDetection !== undefined) {
    if (raw.instanceDetection === null) {
      patch.instanceDetection = null;
    } else {
      const detRes = validateChallengeInstanceDetectionInput(raw.instanceDetection);
      if (!detRes.ok) {
        return { ok: false, error: detRes.error };
      }
      patch.instanceDetection = detRes.data;
    }
  }

  return { ok: true, data: patch };
}
