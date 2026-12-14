import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  TerminalAccessController,
  type TerminalAuthContext,
} from '../security/terminalAccessControl.js';
import type { SandboxTerminalService } from './SandboxTerminalService.js';

interface ClientCommandMessage {
  type: 'command';
  command: string;
}

interface ClientCancelMessage {
  type: 'cancel';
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
  | ClientCancelMessage
  | ClientResizeMessage
  | ClientPingMessage;

interface AuthenticatedSocket extends WebSocket {
  terminalAuth?: TerminalAuthContext;
  challengeId?: string;
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  const statusText =
    statusCode === 401
      ? 'Unauthorized'
      : statusCode === 403
        ? 'Forbidden'
        : statusCode === 503
          ? 'Service Unavailable'
          : 'Bad Request';
  if (!socket.destroyed) {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${reason}\n`
    );
    socket.destroy();
  }
}

export function attachTerminalWebSocket(
  httpServer: HttpServer,
  terminalService: SandboxTerminalService,
  accessController: TerminalAccessController = new TerminalAccessController()
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    if (parsedUrl.pathname !== '/ws/terminal') {
      return;
    }

    const challengeId = parsedUrl.searchParams.get('challengeId')?.trim() ?? '';
    if (!challengeId) {
      rejectUpgrade(socket, 400, 'Missing challengeId query parameter.');
      return;
    }

    const ticketParam = parsedUrl.searchParams.get('ticket')?.trim() ?? null;
    const decision = accessController.authorizeWebSocketUpgrade(req, challengeId, ticketParam);
    if (!decision.ok) {
      rejectUpgrade(socket, decision.statusCode, decision.reason);
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const authedWs = ws as AuthenticatedSocket;
      authedWs.terminalAuth = decision.context;
      authedWs.challengeId = challengeId;
      wss.emit('connection', authedWs, req);
    });
  });

  wss.on('connection', async (ws: AuthenticatedSocket) => {
    const challengeId = ws.challengeId ?? '';
    const ownerId = ws.terminalAuth?.ownerId ?? 'local-dev';

    if (!challengeId) {
      sendJson(ws, { type: 'error', message: 'Missing challengeId.' });
      ws.close(1008, 'Missing challengeId');
      return;
    }

    let sessionId: string | null = null;
    let commandQueue = Promise.resolve();

    try {
      const session = await terminalService.createSession(challengeId, ownerId);
      sessionId = session.sessionId;

      const pastEntries = await terminalService.getHistory(challengeId, ownerId);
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
        networkMode: session.networkMode,
        isolation: status.isolation,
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

        if (msg.type === 'cancel' && sessionId) {
          const cancelled = terminalService.cancelSessionCommand(sessionId, ownerId);
          sendJson(ws, { type: 'cancelled', cancelled });
          return;
        }

        if (msg.type === 'resize' && sessionId) {
          if (typeof msg.cols === 'number' && typeof msg.rows === 'number') {
            terminalService.resizeSession(sessionId, msg.cols, msg.rows, ownerId);
          }
          return;
        }

        if (msg.type === 'command' && sessionId) {
          const cmd = typeof msg.command === 'string' ? msg.command : '';
          const activeSessionId = sessionId;

          commandQueue = commandQueue
            .then(async () => {
              let streamedChunks = false;
              const result = await terminalService.executeManualCommand(
                activeSessionId,
                cmd,
                ownerId,
                challengeId,
                (stream, data) => {
                  streamedChunks = true;
                  sendJson(ws, { type: 'output', stream, data });
                }
              );
              if (result.clearScreen) {
                sendJson(ws, { type: 'clear' });
              }
              if (!result.streamed && !streamedChunks) {
                if (result.stdout) {
                  sendJson(ws, { type: 'output', stream: 'stdout', data: result.stdout });
                }
                if (result.stderr) {
                  sendJson(ws, { type: 'output', stream: 'stderr', data: result.stderr });
                }
              }
              sendJson(ws, {
                type: 'prompt',
                virtualCwd: result.virtualCwd,
                exitCode: result.exitCode,
                timedOut: result.timedOut,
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
          void terminalService.closeSession(closingId, ownerId);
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
