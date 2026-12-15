import express from 'express';
import type { ExecutionHostManager } from './ExecutionHostManager.js';

export function createExecutionServiceRouter(
  manager: ExecutionHostManager
): express.Router {
  const router = express.Router();

  // 1. Health check & driver verification
  router.get('/health', async (_req, res) => {
    try {
      const health = await manager.getHealth();
      res.json(health);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Health check failed.',
      });
    }
  });

  // 2. Host environment report
  router.get('/environment', (_req, res) => {
    const hostEnv = manager.getHostEnvironment();
    res.json({
      environment: hostEnv,
      isolation: manager.getIsolationStatus(),
      driver: manager.getDriverKind(),
      driverDisplayName: manager.getDriverDisplayName(),
      executesRealLinuxProcesses: manager.executesRealLinuxProcesses(),
    });
  });

  // 3. Tool availability probe
  router.get('/tools', async (_req, res) => {
    try {
      const tools = await manager.getTools();
      res.json(tools);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Tool probe failed.',
      });
    }
  });

  // 4. Verification test execution
  router.post('/test', async (req, res) => {
    try {
      const command = typeof req.body?.command === 'string' ? req.body.command : undefined;
      const result = await manager.runVerificationTest(command);
      res.json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Verification test failed.',
      });
    }
  });

  // 5. Workspace file synchronization
  router.post('/workspace/sync', async (req, res) => {
    try {
      const challengeId =
        typeof req.body?.challengeId === 'string' ? req.body.challengeId.trim() : '';
      if (!challengeId) {
        res.status(400).json({ error: 'Missing challengeId parameter.' });
        return;
      }

      const files = Array.isArray(req.body?.files) ? req.body.files : [];
      const cleanObsolete = Boolean(req.body?.cleanObsolete);

      const syncResult = await manager.syncWorkspace({
        challengeId,
        files,
        cleanObsolete,
      });

      res.status(200).json(syncResult);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to sync workspace files.',
      });
    }
  });

  // 6. List workspace files
  router.get('/workspace/files/:challengeId', async (req, res) => {
    try {
      const challengeId = req.params.challengeId?.trim() ?? '';
      if (!challengeId) {
        res.status(400).json({ error: 'Missing challengeId parameter.' });
        return;
      }
      const files = await manager.listWorkspaceFiles(challengeId);
      res.json({ challengeId, files });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to list workspace files.';
      const isForbidden = /traversal|blocked|outside/i.test(msg);
      res.status(isForbidden ? 403 : 400).json({
        error: msg,
      });
    }
  });

  // 6b. Read confined workspace file
  router.get('/workspace/file', async (req, res) => {
    try {
      const challengeId =
        typeof req.query?.challengeId === 'string' ? req.query.challengeId.trim() : '';
      const relativePath =
        typeof req.query?.path === 'string' ? req.query.path.trim() : '';
      if (!challengeId || !relativePath) {
        res.status(400).json({ error: 'Missing challengeId or path query parameter.' });
        return;
      }
      const file = await manager.readWorkspaceFile(challengeId, relativePath);
      res.json(file);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to read workspace file.';
      const isForbidden = /traversal|blocked|outside|symlink/i.test(msg);
      const isMissing = /ENOENT|no such file/i.test(msg);
      res.status(isForbidden ? 403 : isMissing ? 404 : 400).json({
        error: msg,
      });
    }
  });

  // 6c. Delete workspace directory
  router.delete('/workspace/files/:challengeId', async (req, res) => {
    try {
      const challengeId = req.params.challengeId?.trim() ?? '';
      if (!challengeId) {
        res.status(400).json({ error: 'Missing challengeId parameter.' });
        return;
      }
      await manager.deleteWorkspace(challengeId);
      res.json({ challengeId, deleted: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete workspace.';
      const isForbidden = /traversal|blocked|outside/i.test(msg);
      res.status(isForbidden ? 403 : 400).json({ error: msg });
    }
  });

  // 7. Confined command execution
  router.post('/execute', async (req, res) => {
    try {
      const challengeId =
        typeof req.body?.challengeId === 'string' ? req.body.challengeId.trim() : '';
      const sessionId =
        typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
      const command =
        typeof req.body?.command === 'string' ? req.body.command : '';
      const args = req.body?.args;
      const virtualCwd =
        typeof req.body?.virtualCwd === 'string' ? req.body.virtualCwd : undefined;
      const limits = req.body?.limits;
      const networkPolicy = req.body?.networkPolicy;
      const approval = req.body?.approval;
      const shouldStream = Boolean(req.body?.stream);

      if (!challengeId || !sessionId || !command.trim()) {
        res.status(400).json({ error: 'Missing challengeId, sessionId, or command.' });
        return;
      }

      if (args !== undefined && (!Array.isArray(args) || !args.every((a) => typeof a === 'string'))) {
        res.status(400).json({ error: 'Invalid args: must be an array of strings.' });
        return;
      }

      if (shouldStream) {
        const outcome = await manager.executeCommand({
          challengeId,
          sessionId,
          command,
          ...(args ? { args } : {}),
          virtualCwd,
          limits,
          networkPolicy,
          approval,
          onOutput: (stream, data) => {
            if (!res.headersSent) {
              res.setHeader('Content-Type', 'application/x-ndjson');
              res.setHeader('Transfer-Encoding', 'chunked');
            }
            res.write(JSON.stringify({ type: 'output', stream, data }) + '\n');
          },
        });

        if (!res.headersSent) {
          if (outcome.exitCode === 126 || outcome.exitCode === 127) {
            res.status(403).json(outcome);
            return;
          }
          res.setHeader('Content-Type', 'application/x-ndjson');
        }

        res.write(JSON.stringify({ type: 'outcome', ...outcome }) + '\n');
        res.end();
      } else {
        const outcome = await manager.executeCommand({
          challengeId,
          sessionId,
          command,
          ...(args ? { args } : {}),
          virtualCwd,
          limits,
          networkPolicy,
          approval,
        });

        if (outcome.exitCode === 126 || outcome.exitCode === 127) {
          res.status(403).json(outcome);
          return;
        }

        res.json(outcome);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Execution failed.';
      const isSecurityOrForbidden =
        /blocked|denied|traversal|security|not permitted|unrestricted|approval|hash mismatch|binary name/i.test(
          msg
        );
      if (!res.headersSent) {
        res.status(isSecurityOrForbidden ? 403 : 400).json({
          error: msg,
        });
      } else {
        res.end();
      }
    }
  });

  // 7b. Execution status & output retrieval
  router.get('/executions/:executionId', (req, res) => {
    const executionId = req.params.executionId?.trim() ?? '';
    if (!executionId) {
      res.status(400).json({ error: 'Missing executionId.' });
      return;
    }
    const record = manager.getExecution(executionId);
    if (!record) {
      res.status(404).json({ error: 'Execution record not found.' });
      return;
    }
    res.json(record);
  });

  // 8. Cancel execution (by sessionId or executionId)
  router.post('/cancel', (req, res) => {
    const sessionId =
      typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    const executionId =
      typeof req.body?.executionId === 'string' ? req.body.executionId.trim() : '';
    if (!sessionId && !executionId) {
      res.status(400).json({ error: 'Missing sessionId or executionId.' });
      return;
    }
    const cancelled = executionId
      ? manager.cancelExecutionById(executionId)
      : manager.cancelExecution(sessionId);
    res.json({
      ...(sessionId ? { sessionId } : {}),
      ...(executionId ? { executionId } : {}),
      cancelled,
    });
  });

  // 9. Close session
  router.post('/session/close', async (req, res) => {
    const sessionId =
      typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    if (!sessionId) {
      res.status(400).json({ error: 'Missing sessionId.' });
      return;
    }
    await manager.closeSession(sessionId);
    res.json({ sessionId, closed: true });
  });

  return router;
}
