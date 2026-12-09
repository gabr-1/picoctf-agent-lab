import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { SandboxTerminalService } from './SandboxTerminalService.js';

interface ClientCommandMessage {
  type: 'command';
  command: string;
}

interface ClientResizeMessage {
  type: 'resize';
  cols: number;
  rows: number;
}

interface ClientPingMessage {
  type: 'ping';
}

type IncomingClientMessage =
  | ClientCommandMessage
  | ClientResizeMessage
  | ClientPingMessage;

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function attachTerminalWebSocket(
  httpServer: HttpServer,
  terminalService: SandboxTerminalService
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    if (parsedUrl.pathname !== '/ws/terminal') {
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', async (ws: WebSocket, req: IncomingMessage) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const challengeId = parsedUrl.searchParams.get('challengeId')?.trim() ?? '';

    if (!challengeId) {
      sendJson(ws, { type: 'error', message: 'Missing challengeId query parameter.' });
      ws.close(1008, 'Missing challengeId');
      return;
    }

    let sessionId: string | null = null;
    let commandQueue = Promise.resolve();

    try {
      const session = await terminalService.createSession(challengeId);
      sessionId = session.sessionId;

      const pastEntries = await terminalService.getHistory(challengeId);
      const historyCommands = pastEntries.map((entry) => entry.command).slice(-50);
      const status = terminalService.getStatus();

      sendJson(ws, {
        type: 'ready',
        sessionId: session.sessionId,
        challengeId: session.challengeId,
        virtualCwd: session.virtualCwd,
        driver: status.activeDriver,
        driverName: status.driverName,
        executesHostCommands: status.executesHostCommands,
        historyCommands,
      });

      ws.on('message', (rawData) => {
        let msg: IncomingClientMessage;
        try {
          msg = JSON.parse(rawData.toString('utf-8')) as IncomingClientMessage;
        } catch {
          sendJson(ws, { type: 'error', message: 'Invalid JSON message.' });
          return;
        }

        if (!msg || typeof msg.type !== 'string') {
          return;
        }

        if (msg.type === 'ping') {
          sendJson(ws, { type: 'pong' });
          return;
        }

        if (msg.type === 'resize' && sessionId) {
          if (typeof msg.cols === 'number' && typeof msg.rows === 'number') {
            terminalService.resizeSession(sessionId, msg.cols, msg.rows);
          }
          return;
        }

        if (msg.type === 'command' && sessionId) {
          const cmd = typeof msg.command === 'string' ? msg.command : '';
          const activeSessionId = sessionId;

          commandQueue = commandQueue
            .then(async () => {
              const result = await terminalService.executeManualCommand(activeSessionId, cmd);
              if (result.clearScreen) {
                sendJson(ws, { type: 'clear' });
              }
              if (result.stdout) {
                sendJson(ws, { type: 'output', stream: 'stdout', data: result.stdout });
              }
              if (result.stderr) {
                sendJson(ws, { type: 'output', stream: 'stderr', data: result.stderr });
              }
              sendJson(ws, {
                type: 'prompt',
                virtualCwd: result.virtualCwd,
                exitCode: result.exitCode,
              });
            })
            .catch((err) => {
              sendJson(ws, {
                type: 'error',
                message: err instanceof Error ? err.message : 'Terminal execution error.',
              });
            });
        }
      });

      ws.on('close', () => {
        if (sessionId) {
          const closingId = sessionId;
          sessionId = null;
          void terminalService.closeSession(closingId);
        }
      });
    } catch (err) {
      sendJson(ws, {
        type: 'error',
        message: err instanceof Error ? err.message : 'Unable to start workspace terminal.',
      });
      ws.close(1008, 'Challenge workspace unavailable');
    }
  });

  return wss;
}
