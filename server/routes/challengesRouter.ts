import express, { type NextFunction, type Request, type Response } from 'express';
import net from 'node:net';
import multer from 'multer';
import type { Challenge, ChallengeInstanceStatus } from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import {
  canAccessChallenge,
  getRequestTerminalAuth,
  TerminalAccessController,
  type TerminalAuthContext,
} from '../security/terminalAccessControl.js';
import {
  validateChallengeCreate,
  validateChallengeUpdate,
} from '../validation/challengeValidation.js';
import type { AgentRunManager } from '../services/AgentRunManager.js';
import {
  ChallengeInstanceDetectionService,
  type DetectionUploadedFileInput,
} from '../services/ChallengeInstanceDetectionService.js';
import type { ModelUsageLedger } from '../services/ModelUsageLedger.js';
import type { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import type { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import {
  resolveAndValidateCompetitionTarget,
  type DnsLookupFn,
} from '../terminal/networkPolicy.js';
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import type { ChallengeSolveService } from '../services/ChallengeSolveService.js';
import type { CtfWorkspaceManager } from '../services/CtfWorkspaceManager.js';

export interface ChallengesRouterCleanupDeps {
  stage5Store?: Stage5WorkspaceStore;
  runManager?: AgentRunManager;
  usageLedger?: ModelUsageLedger;
  terminalService?: SandboxTerminalService;
  openCodeStore?: OpenCodeWorkspaceStore;
  detectionService?: ChallengeInstanceDetectionService;
  solveService?: ChallengeSolveService;
  ctfManager?: CtfWorkspaceManager;
  dnsLookup?: DnsLookupFn;
}

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB
const INSTANCE_PROBE_TIMEOUT_MS = 3000;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
});

function paramStr(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

async function authorizeChallenge(
  store: ChallengeStore,
  challengeId: string,
  auth: TerminalAuthContext
): Promise<{ ok: true; challenge: Challenge } | { ok: false; status: number; error: string }> {
  const challenge = await store.getById(challengeId);
  if (!challenge) {
    return { ok: false, status: 404, error: 'Challenge not found.' };
  }
  if (!canAccessChallenge(challenge, auth)) {
    return { ok: false, status: 403, error: 'Cross-user challenge access denied.' };
  }
  if (
    !challenge.ownerId &&
    (auth.via === 'local-dev' || auth.via === 'bearer-token') &&
    store.adoptLegacyChallenge
  ) {
    const adopted = await store.adoptLegacyChallenge(challenge.id, auth.ownerId);
    if (adopted) {
      return { ok: true, challenge: adopted };
    }
  }
  return { ok: true, challenge };
}

function probeTcpConnect(
  ipAddress: string,
  port: number,
  timeoutMs = INSTANCE_PROBE_TIMEOUT_MS
): Promise<{ reachable: boolean; latencyMs: number; message: string }> {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const socket = net.createConnection({
      host: ipAddress,
      port,
      family: net.isIPv6(ipAddress) ? 6 : 4,
    });

    const finish = (reachable: boolean, message: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        reachable,
        latencyMs: Math.max(1, Date.now() - start),
        message,
      });
    };

    socket.setTimeout(timeoutMs);
    socket.on('connect', () => {
      finish(true, `TCP connection succeeded (${ipAddress}:${port}).`);
    });
    socket.on('timeout', () => {
      finish(false, `TCP connection timed out after ${timeoutMs}ms.`);
    });
    socket.on('error', (err) => {
      finish(false, err.message || 'TCP connection failed.');
    });
  });
}

export function createChallengesRouter(
  store: ChallengeStore,
  accessController: TerminalAccessController = new TerminalAccessController({
    authRequired: false,
    nodeEnv: 'development',
  }),
  cleanupDeps: ChallengesRouterCleanupDeps = {}
): express.Router {
  const router = express.Router();
  const detectionService =
    cleanupDeps.detectionService ?? new ChallengeInstanceDetectionService({ store });

  const enforceInstanceLifecycle = async (challenge: Challenge): Promise<Challenge> => {
    const inst = challenge.instance;
    if (!inst) {
      return challenge;
    }
    const expiresAtMs = inst.expiresAt ? Date.parse(inst.expiresAt) : NaN;
    const isExpiredByTime = Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now();
    const stoppedOrExpired =
      !inst.active ||
      inst.status === 'stopped' ||
      inst.status === 'expired' ||
      isExpiredByTime;

    if (!stoppedOrExpired) {
      return challenge;
    }

    cleanupDeps.terminalService?.revokeChallengeTarget(challenge.id);
    if (inst.allowedInNetworkPolicy || (isExpiredByTime && (inst.status !== 'expired' || inst.active))) {
      const updated = await store.update(challenge.id, {
        instance: {
          ...inst,
          allowedInNetworkPolicy: false,
          ...(isExpiredByTime ? { active: false, status: 'expired' as const } : {}),
        },
      });
      if (updated) {
        return updated;
      }
    }
    return challenge;
  };

  router.use(accessController.requireHttpAuth);

  router.post('/detect-instance', async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Request body must be a JSON object.' });
      return;
    }

    const rawUploaded: unknown[] = Array.isArray(body.uploadedFiles) ? body.uploadedFiles : [];
    const uploadedFiles: DetectionUploadedFileInput[] = rawUploaded
      .filter(
        (item: unknown): item is { name: unknown; contentPreview?: unknown } =>
          Boolean(item && typeof item === 'object' && !Array.isArray(item))
      )
      .slice(0, 10)
      .map((item: { name: unknown; contentPreview?: unknown }) => ({
        name: typeof item.name === 'string' ? item.name.slice(0, 160) : 'attachment',
        ...(typeof item.contentPreview === 'string'
          ? { contentPreview: item.contentPreview.slice(0, 32 * 1024) }
          : {}),
      }));

    const officialLinks = Array.isArray(body.officialLinks)
      ? body.officialLinks
          .filter((link: unknown): link is string => typeof link === 'string' && link.trim().length > 0)
          .map((link: string) => link.trim().slice(0, 500))
          .slice(0, 20)
      : undefined;

    const result = await detectionService.detectFromSubmission({
      title: typeof body.title === 'string' ? body.title.slice(0, 200) : undefined,
      description: typeof body.description === 'string' ? body.description.slice(0, 5000) : undefined,
      notes: typeof body.notes === 'string' ? body.notes.slice(0, 10000) : undefined,
      instructions:
        typeof body.instructions === 'string' ? body.instructions.slice(0, 5000) : undefined,
      officialLinks,
      uploadedFiles,
      useAi: typeof body.useAi === 'boolean' ? body.useAi : true,
      modelChoice: typeof body.modelChoice === 'string' ? body.modelChoice : undefined,
    });

    res.json({
      detection: result.detection,
      proposedInstance: result.proposedInstance ?? null,
    });
  });

  router.get('/', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const all = await store.list();
    const accessible = all.filter((item) => canAccessChallenge(item, auth));
    const challenges = await Promise.all(accessible.map((item) => enforceInstanceLifecycle(item)));
    res.json({ challenges });
  });

  router.get('/:id', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const challenge = await enforceInstanceLifecycle(check.challenge);
    res.json({ challenge });
  });

  router.post('/', async (req, res) => {
    const validated = validateChallengeCreate(req.body);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const createData = { ...validated.data };

    // Automatic competition instance detection on submission when enabled and no manual instance supplied
    if (createData.autoDetectInstance && !createData.instance) {
      const detected = await detectionService.detectFromSubmission({
        title: createData.title,
        description: createData.description,
        notes: createData.notes,
        instructions: createData.instructions,
        officialLinks: createData.officialLinks,
        declaredCategory: createData.category,
        useAi: typeof req.body?.useAi === 'boolean' ? req.body.useAi : true,
        modelChoice: typeof req.body?.modelChoice === 'string' ? req.body.modelChoice : undefined,
      });
      createData.instanceDetection = detected.detection;
      // Never auto-authorize network access on detection
      if (detected.detection.status === 'INSTANCE_AVAILABLE' && detected.proposedInstance) {
        createData.instance = {
          ...detected.proposedInstance,
          allowedInNetworkPolicy: false,
        };
      }
      if (
        req.body?.autoDetectCategory === true &&
        detected.detection.categoryConfidence !== 'low'
      ) {
        createData.category = detected.detection.detectedCategory;
      }
    }

    const auth = getRequestTerminalAuth(req);
    // Derive ownerId strictly from server-verified auth context, never req.body
    const challenge = await store.create({
      ...createData,
      ownerId: auth.ownerId,
    });
    res.status(201).json({ challenge });
  });

  router.post('/:id/instance/detect', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    const officialLinks = Array.isArray(req.body?.officialLinks)
      ? req.body.officialLinks
          .filter((l: unknown): l is string => typeof l === 'string' && l.trim().length > 0)
          .map((l: string) => l.trim().slice(0, 500))
          .slice(0, 20)
      : undefined;

    const detected = await detectionService.detectForStoredChallenge(check.challenge, {
      instructions:
        typeof req.body?.instructions === 'string' ? req.body.instructions.slice(0, 5000) : undefined,
      officialLinks,
      useAi: typeof req.body?.useAi === 'boolean' ? req.body.useAi : true,
      modelChoice: typeof req.body?.modelChoice === 'string' ? req.body.modelChoice : undefined,
    });

    const prevInst = check.challenge.instance;
    let nextInstance = prevInst;

    if (detected.detection.status === 'INSTANCE_AVAILABLE' && detected.proposedInstance) {
      const sameTarget =
        prevInst &&
        prevInst.host === detected.proposedInstance.host &&
        prevInst.port === detected.proposedInstance.port &&
        prevInst.protocol === detected.proposedInstance.protocol;
      if (!sameTarget && prevInst?.allowedInNetworkPolicy) {
        cleanupDeps.terminalService?.revokeChallengeTarget(check.challenge.id);
      }
      nextInstance = sameTarget
        ? {
            ...prevInst,
            connectionCommand:
              detected.proposedInstance.connectionCommand ?? prevInst.connectionCommand,
          }
        : {
            host: detected.proposedInstance.host!,
            port: detected.proposedInstance.port!,
            protocol: detected.proposedInstance.protocol ?? 'nc',
            ...(detected.proposedInstance.connectionCommand
              ? { connectionCommand: detected.proposedInstance.connectionCommand }
              : {}),
            active: true,
            status: 'unknown',
            allowedInNetworkPolicy: false,
          };
    } else if (!prevInst) {
      cleanupDeps.terminalService?.revokeChallengeTarget(check.challenge.id);
      nextInstance = undefined;
    }

    const updated = await store.update(check.challenge.id, {
      instanceDetection: detected.detection,
      ...(nextInstance === undefined && prevInst === undefined
        ? {}
        : nextInstance
          ? { instance: nextInstance }
          : { instance: null }),
    });

    res.json({
      challenge: updated ?? check.challenge,
      detection: detected.detection,
    });
  });

  router.patch('/:id', async (req, res) => {
    const validated = validateChallengeUpdate(req.body);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    const prevInst = check.challenge.instance;
    let updated = await store.update(check.challenge.id, validated.data);
    if (!updated) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }

    const nextInst = updated.instance;
    const expiresAtMs = nextInst?.expiresAt ? Date.parse(nextInst.expiresAt) : NaN;
    const isExpired = Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now();
    const targetChangedOrDisabled =
      !nextInst ||
      !nextInst.active ||
      nextInst.status === 'stopped' ||
      nextInst.status === 'expired' ||
      isExpired ||
      (prevInst &&
        (nextInst.host !== prevInst.host ||
          nextInst.port !== prevInst.port ||
          nextInst.protocol !== prevInst.protocol));

    if (prevInst?.allowedInNetworkPolicy && targetChangedOrDisabled) {
      cleanupDeps.terminalService?.revokeChallengeTarget(check.challenge.id);
    }

    updated = await enforceInstanceLifecycle(updated);

    res.json({ challenge: updated });
  });

  router.post('/:id/instance/probe', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    const inst = check.challenge.instance;
    if (!inst || !inst.host || !inst.port) {
      res.status(400).json({ error: 'Challenge does not have an instance host and port configured.' });
      return;
    }

    let resolvedIps: string[];
    let validatedTarget: { host: string; port: number; protocol: 'tcp' | 'udp' };
    try {
      const resolved = await resolveAndValidateCompetitionTarget(
        {
          host: inst.host,
          port: inst.port,
          protocol: inst.protocol === 'udp' ? 'udp' : 'tcp',
        },
        cleanupDeps.dnsLookup
      );
      validatedTarget = resolved.target;
      resolvedIps = resolved.resolvedIps;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Instance target blocked by security policy.';
      await store.update(check.challenge.id, {
        instance: {
          ...inst,
          status: 'unreachable',
          lastProbedAt: new Date().toISOString(),
          probeLatencyMs: null,
          probeMessage: msg,
        },
      });
      res.status(400).json({ error: msg });
      return;
    }

    const probedAt = new Date().toISOString();
    let probeOutcome: { reachable: boolean; latencyMs: number; message: string };
    let nextStatus: ChallengeInstanceStatus;

    if (inst.expiresAt && Date.parse(inst.expiresAt) < Date.now()) {
      probeOutcome = {
        reachable: false,
        latencyMs: 0,
        message: 'Instance expiration timestamp has passed.',
      };
      nextStatus = 'expired';
    } else if (validatedTarget.protocol === 'udp') {
      probeOutcome = {
        reachable: true,
        latencyMs: 0,
        message: `DNS validated (${resolvedIps[0]}); UDP sockets cannot be probed without protocol payload.`,
      };
      nextStatus = 'unknown';
    } else {
      probeOutcome = await probeTcpConnect(resolvedIps[0], validatedTarget.port);
      nextStatus = probeOutcome.reachable ? 'running' : 'unreachable';
    }

    const updated = await store.update(check.challenge.id, {
      instance: {
        ...inst,
        status: nextStatus,
        lastProbedAt: probedAt,
        probeLatencyMs: probeOutcome.latencyMs,
        probeMessage: probeOutcome.message,
      },
    });

    res.json({
      challenge: updated ?? check.challenge,
      probe: {
        reachable: probeOutcome.reachable,
        status: nextStatus,
        latencyMs: probeOutcome.latencyMs,
        message: probeOutcome.message,
        probedAt,
      },
    });
  });

  router.post('/:id/instance/allow', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    if (typeof req.body?.approved !== 'boolean') {
      res.status(400).json({ error: 'Explicit boolean field "approved" is required.' });
      return;
    }

    const inst = check.challenge.instance;
    if (!inst || !inst.host || !inst.port) {
      res.status(400).json({ error: 'Challenge does not have a configured instance to authorize.' });
      return;
    }

    if (!req.body.approved) {
      cleanupDeps.terminalService?.revokeChallengeTarget(check.challenge.id);
      const updated = await store.update(check.challenge.id, {
        instance: {
          ...inst,
          allowedInNetworkPolicy: false,
        },
      });
      res.json({
        ok: true,
        challenge: updated ?? check.challenge,
        allowedTarget: null,
      });
      return;
    }

    if (!inst.active || inst.status === 'stopped' || inst.status === 'expired') {
      cleanupDeps.terminalService?.revokeChallengeTarget(check.challenge.id);
      res.status(400).json({ error: 'Cannot allowlist a stopped or inactive challenge instance.' });
      return;
    }

    if (inst.expiresAt && Date.parse(inst.expiresAt) <= Date.now()) {
      await enforceInstanceLifecycle(check.challenge);
      res.status(400).json({ error: 'Cannot allowlist an expired challenge instance.' });
      return;
    }

    let validatedTarget: { host: string; port: number; protocol: 'tcp' | 'udp' };
    try {
      const resolved = await resolveAndValidateCompetitionTarget(
        {
          host: inst.host,
          port: inst.port,
          protocol: inst.protocol === 'udp' ? 'udp' : 'tcp',
        },
        cleanupDeps.dnsLookup
      );
      validatedTarget = resolved.target;
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Instance target blocked by network policy.',
      });
      return;
    }

    cleanupDeps.terminalService?.allowChallengeTarget(
      validatedTarget.host,
      validatedTarget.port,
      validatedTarget.protocol,
      check.challenge.id,
      inst.expiresAt ?? null
    );

    const updated = await store.update(check.challenge.id, {
      instance: {
        ...inst,
        allowedInNetworkPolicy: true,
      },
    });

    res.json({
      ok: true,
      challenge: updated ?? check.challenge,
      allowedTarget: validatedTarget,
    });
  });

  router.delete('/:id', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    const challengeId = check.challenge.id;
    const deleted = await store.delete(challengeId);
    if (!deleted) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }

    const deletedRunIds = cleanupDeps.runManager
      ? await cleanupDeps.runManager.deleteByChallenge(challengeId, auth.ownerId)
      : [];

    cleanupDeps.solveService?.deleteByChallenge(challengeId, auth.ownerId);

    await Promise.all([
      cleanupDeps.stage5Store?.deleteRecord(auth.ownerId, challengeId),
      cleanupDeps.openCodeStore?.deleteChallengeData(challengeId, auth.ownerId),
      cleanupDeps.terminalService?.cleanupChallengeResources(challengeId, auth.ownerId),
      deletedRunIds.length > 0 && cleanupDeps.usageLedger
        ? cleanupDeps.usageLedger.deleteByRunIds(deletedRunIds, auth.ownerId)
        : Promise.resolve(0),
    ]);

    res.json({ deleted: true });
  });

  router.post('/:id/files', upload.single('file'), async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded. Use multipart field "file".' });
      return;
    }

    try {
      const uploadedFile = await store.attachFile(check.challenge.id, {
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
        buffer: req.file.buffer,
      });
      res.status(201).json({ file: uploadedFile });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'File upload failed.';
      res.status(400).json({ error: message });
    }
  });

  router.get('/:id/files/:fileId/download', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    const resolved = await store.resolveFileDownload(
      check.challenge.id,
      paramStr(req.params.fileId)
    );
    if (!resolved) {
      res.status(404).json({ error: 'Challenge file not found.' });
      return;
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.download(resolved.absolutePath, resolved.file.originalName, (err) => {
      if (err && !res.headersSent) {
        res.status(500).json({ error: 'Failed to stream challenge file.' });
      }
    });
  });

  router.delete('/:id/files/:fileId', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    const removed = await store.removeFile(
      check.challenge.id,
      paramStr(req.params.fileId)
    );
    if (!removed) {
      res.status(404).json({ error: 'Challenge file not found.' });
      return;
    }
    res.json({ deleted: true });
  });

  router.post('/:id/acquire', async (req, res) => {
    if (!cleanupDeps.ctfManager) {
      res.status(503).json({ error: 'CTF workspace manager is not attached.' });
      return;
    }
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const officialLinks = Array.isArray(req.body?.officialLinks)
      ? req.body.officialLinks.filter((u: unknown): u is string => typeof u === 'string').slice(0, 10)
      : undefined;
    try {
      const acquisition = await cleanupDeps.ctfManager.acquireResources({
        challengeId: check.challenge.id,
        officialLinks,
        ownerId: auth.ownerId,
      });
      res.json({ acquisition });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Resource acquisition failed.' });
    }
  });

  router.get('/:id/workspace/acquisition', async (req, res) => {
    if (!cleanupDeps.ctfManager) {
      res.json({ acquisition: null });
      return;
    }
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const acquisition = await cleanupDeps.ctfManager.getAcquisitionSummary(check.challenge.id);
    res.json({ acquisition });
  });

  router.get('/:id/workspace/tree', async (req, res) => {
    if (!cleanupDeps.ctfManager) {
      res.status(503).json({ error: 'CTF workspace manager is not attached.' });
      return;
    }
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    try {
      const entries = await cleanupDeps.ctfManager.listWorkspaceEntries(check.challenge.id);
      res.json({ entries });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to list CTF workspace files.' });
    }
  });

  router.get('/:id/workspace/file', async (req, res) => {
    if (!cleanupDeps.ctfManager) {
      res.status(503).json({ error: 'CTF workspace manager is not attached.' });
      return;
    }
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const rawPath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!rawPath) {
      res.status(400).json({ error: 'path query parameter is required.' });
      return;
    }
    try {
      const file = await cleanupDeps.ctfManager.readFilePreview(check.challenge.id, rawPath);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ file });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'File not found.' });
    }
  });

  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: 'File exceeds the 25 MB upload limit.' });
        return;
      }
      res.status(400).json({ error: err.message });
      return;
    }
    next(err);
  });

  return router;
}
