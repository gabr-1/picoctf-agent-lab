import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import type { Challenge } from '../../shared/types.js';

import { adminAuth } from '../../src/lib/firebase-admin.ts';

const OWNER_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const WS_TICKET_TTL_MS = 30_000;

export interface TerminalAuthContext {
  authenticated: boolean;
  ownerId: string;
  via: 'bearer-token' | 'scoped-token' | 'firebase-id-token' | 'ws-ticket' | 'local-dev';
}

export interface TerminalAccessConfig {
  authToken?: string;
  authRequired?: boolean;
  allowedOrigins?: string[];
  requireOrigin?: boolean;
  nodeEnv?: string;
  signingKey?: Buffer;
}

interface WsTicketPayload {
  nonce: string;
  ownerId: string;
  challengeId: string;
  origin: string;
  exp: number;
}

function normalizeOrigin(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractBearerToken(headerValue: string | string[] | undefined): string | null {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith('bearer ')) {
    const token = trimmed.slice(7).trim();
    return token || null;
  }
  return null;
}

function sanitizeOwnerId(raw: string | string[] | undefined): string | null {
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!value || !OWNER_ID_REGEX.test(value)) {
    return null;
  }
  return value;
}

export class TerminalAccessController {
  private configuredToken: string | null;
  private readonly authRequired: boolean;
  private readonly isProduction: boolean;
  private readonly allowedOrigins: Set<string>;
  private readonly requireOrigin: boolean;
  private readonly signingKey: Buffer;
  private readonly activeWsTickets = new Map<string, number>();

  constructor(config: TerminalAccessConfig = {}) {
    const envNode = (config.nodeEnv ?? process.env.NODE_ENV ?? 'development').trim();
    this.isProduction = envNode === 'production';

    const rawToken = (config.authToken ?? process.env.TERMINAL_ACCESS_TOKEN ?? '').trim();
    this.configuredToken = rawToken.length > 0 ? rawToken : null;

    const envAuthRaw = process.env.TERMINAL_AUTH_REQUIRED?.trim().toLowerCase();
    const envAuthRequired = envAuthRaw === 'true';
    const envAuthExplicitlyDisabled = envAuthRaw === 'false';
    this.authRequired =
      config.authRequired ??
      (this.isProduction || envAuthRequired || (!envAuthExplicitlyDisabled && this.configuredToken !== null));

    const explicitOrigins =
      config.allowedOrigins ??
      (process.env.ALLOWED_WS_ORIGINS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    const runtimeAppOrigins =
      config.allowedOrigins === undefined
        ? [
            ...(process.env.APP_URL ? [process.env.APP_URL] : []),
            ...(process.env.SHARED_APP_URL ? [process.env.SHARED_APP_URL] : []),
          ]
        : [];

    const normalizedExplicit = explicitOrigins
      .map((o) => normalizeOrigin(o))
      .filter((o): o is string => Boolean(o));

    this.allowedOrigins = new Set(
      [...normalizedExplicit, ...runtimeAppOrigins.map((o) => normalizeOrigin(o)).filter((o): o is string => Boolean(o))]
    );

    const envRequireOrigin = process.env.TERMINAL_REQUIRE_WS_ORIGIN?.trim() === 'true';
    this.requireOrigin =
      config.requireOrigin ?? (this.isProduction || normalizedExplicit.length > 0 || envRequireOrigin);

    // Ephemeral per-process HMAC key used only for short-lived tickets or scoped dev tokens;
    // never a hardcoded production secret.
    this.signingKey = config.signingKey ?? crypto.randomBytes(32);
  }

  public isAuthRequired(): boolean {
    return this.authRequired;
  }

  public hasConfiguredToken(): boolean {
    return this.configuredToken !== null;
  }

  public getConfiguredToken(): string | null {
    return this.configuredToken;
  }

  public setConfiguredToken(newToken: string): void {
    const clean = newToken.trim();
    if (clean.length < 24) {
      throw new Error('TERMINAL_ACCESS_TOKEN must be at least 24 characters.');
    }
    this.configuredToken = clean;
    this.activeWsTickets.clear();
  }

  public validateHttpOrigin(req: IncomingMessage): { ok: boolean; reason?: string } {
    const rawOrigin = req.headers.origin;
    if (!rawOrigin) {
      // Non-browser curl / same-process local requests omit Origin; enforce when Origin IS sent
      return { ok: true };
    }

    const normalized = normalizeOrigin(rawOrigin);
    if (!normalized) {
      return { ok: false, reason: 'Malformed Origin header.' };
    }

    if (this.allowedOrigins.size > 0 && this.allowedOrigins.has(normalized)) {
      return { ok: true };
    }

    const forwardedHost = req.headers['x-forwarded-host'];
    const rawHost =
      (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) ?? req.headers.host;
    if (!rawHost) {
      return { ok: false, reason: 'Missing Host header.' };
    }

    const originHost = new URL(normalized).host.toLowerCase();
    const requestHost = rawHost.split(',')[0].trim().toLowerCase();
    if (originHost === requestHost) {
      return { ok: true };
    }

    return {
      ok: false,
      reason: `Cross-origin request rejected (${originHost} !== ${requestHost}).`,
    };
  }

  public isMisconfiguredProduction(): boolean {
    return this.isProduction && !this.configuredToken;
  }

  public issueScopedBearerToken(ownerId: string, ttlMs = 3600_000): string {
    if (this.isMisconfiguredProduction()) {
      throw new Error('Cannot issue terminal token in production without TERMINAL_ACCESS_TOKEN.');
    }
    const cleanOwner = sanitizeOwnerId(ownerId);
    if (!cleanOwner) {
      throw new Error('Invalid workspace owner identifier.');
    }
    const payload = Buffer.from(
      JSON.stringify({
        sub: cleanOwner,
        exp: Date.now() + ttlMs,
        jti: crypto.randomBytes(8).toString('hex'),
      }),
      'utf-8'
    ).toString('base64url');
    const mac = crypto
      .createHmac('sha256', this.getSigningSecretBuffer())
      .update(`scoped:${payload}`)
      .digest('base64url');
    return `ptok.${payload}.${mac}`;
  }

  public verifyScopedBearerToken(token: string): string | null {
    if (!token.startsWith('ptok.')) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [, payloadB64, sigB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', this.getSigningSecretBuffer())
      .update(`scoped:${payloadB64}`)
      .digest('base64url');
    if (!safeStringEqual(sigB64, expectedSig)) {
      return null;
    }
    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8')) as {
        sub?: unknown;
        exp?: unknown;
      };
      if (typeof parsed.sub !== 'string' || typeof parsed.exp !== 'number') {
        return null;
      }
      if (Date.now() > parsed.exp) {
        return null;
      }
      return sanitizeOwnerId(parsed.sub);
    } catch {
      return null;
    }
  }

  public authenticateHeaders(headers: IncomingMessage['headers']): TerminalAuthContext | null {
    if (this.isMisconfiguredProduction()) {
      return null;
    }

    const bearer =
      extractBearerToken(headers.authorization) ??
      (typeof headers['x-terminal-token'] === 'string'
        ? headers['x-terminal-token'].trim() || null
        : null);

    if (bearer) {
      if (this.configuredToken && safeStringEqual(bearer, this.configuredToken)) {
        // Server-derived operator identity; never trust client-supplied owner headers
        return { authenticated: true, ownerId: 'operator', via: 'bearer-token' };
      }

      const scopedOwner = this.verifyScopedBearerToken(bearer);
      if (scopedOwner) {
        return { authenticated: true, ownerId: scopedOwner, via: 'scoped-token' };
      }

      // Invalid credentials are always rejected, even in local dev
      return null;
    }

    if (this.authRequired) {
      return null;
    }

    // Local single-user installation identity; never trust client-supplied owner headers
    return { authenticated: true, ownerId: 'local-dev', via: 'local-dev' };
  }

  public issueWsTicket(params: {
    ownerId: string;
    challengeId: string;
    origin?: string;
  }): string {
    this.pruneExpiredTickets();
    const cleanOwner = sanitizeOwnerId(params.ownerId) ?? 'local-dev';
    const payload: WsTicketPayload = {
      nonce: crypto.randomBytes(12).toString('hex'),
      ownerId: cleanOwner,
      challengeId: params.challengeId,
      origin: params.origin ? (normalizeOrigin(params.origin) ?? '') : '',
      exp: Date.now() + WS_TICKET_TTL_MS,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.getSigningSecretBuffer())
      .update(`wsticket:${encoded}`)
      .digest('base64url');
    this.activeWsTickets.set(payload.nonce, payload.exp);
    return `${encoded}.${sig}`;
  }

  public consumeWsTicket(
    rawTicket: string,
    expectedChallengeId: string,
    requestOrigin?: string
  ): TerminalAuthContext | null {
    this.pruneExpiredTickets();
    const dotIdx = rawTicket.indexOf('.');
    if (dotIdx <= 0) return null;

    const encoded = rawTicket.slice(0, dotIdx);
    const sig = rawTicket.slice(dotIdx + 1);
    const expectedSig = crypto
      .createHmac('sha256', this.getSigningSecretBuffer())
      .update(`wsticket:${encoded}`)
      .digest('base64url');

    if (!safeStringEqual(sig, expectedSig)) {
      return null;
    }

    try {
      const payload = JSON.parse(
        Buffer.from(encoded, 'base64url').toString('utf-8')
      ) as WsTicketPayload;
      if (
        !payload ||
        typeof payload.nonce !== 'string' ||
        typeof payload.exp !== 'number' ||
        Date.now() > payload.exp
      ) {
        return null;
      }
      if (!this.activeWsTickets.has(payload.nonce)) {
        return null;
      }
      if (payload.challengeId !== expectedChallengeId) {
        return null;
      }
      if (payload.origin) {
        const normalizedReqOrigin = requestOrigin ? normalizeOrigin(requestOrigin) : null;
        if (!normalizedReqOrigin || normalizedReqOrigin !== payload.origin) {
          return null;
        }
      }
      const cleanOwner = sanitizeOwnerId(payload.ownerId);
      if (!cleanOwner) {
        return null;
      }

      // Single-use consumption
      this.activeWsTickets.delete(payload.nonce);
      return { authenticated: true, ownerId: cleanOwner, via: 'ws-ticket' };
    } catch {
      return null;
    }
  }

  public validateWebSocketOrigin(req: IncomingMessage): { ok: boolean; reason?: string } {
    const rawOrigin = req.headers.origin;

    if (!rawOrigin) {
      if (this.requireOrigin) {
        return { ok: false, reason: 'Missing Origin header on WebSocket upgrade.' };
      }
      return { ok: true };
    }

    const normalized = normalizeOrigin(rawOrigin);
    if (!normalized) {
      return { ok: false, reason: 'Malformed Origin header.' };
    }

    if (this.allowedOrigins.has(normalized)) {
      return { ok: true };
    }

    // Strict same-host check against Host / X-Forwarded-Host (supports Cloud Run, AI Studio & Cloud Shell preview proxies)
    const forwardedHost = req.headers['x-forwarded-host'];
    const rawHost =
      (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) ?? req.headers.host;
    if (!rawHost) {
      return { ok: false, reason: 'Missing Host header.' };
    }

    const parsedOrigin = new URL(normalized);
    const originHost = parsedOrigin.host.toLowerCase();
    let requestHost = rawHost.split(',')[0].trim().toLowerCase();
    if (parsedOrigin.protocol === 'https:' && requestHost.endsWith(':443')) {
      requestHost = requestHost.slice(0, -4);
    } else if (parsedOrigin.protocol === 'http:' && requestHost.endsWith(':80')) {
      requestHost = requestHost.slice(0, -3);
    }

    if (originHost === requestHost) {
      return { ok: true };
    }

    return {
      ok: false,
      reason: `Cross-origin WebSocket rejected (${originHost} !== ${requestHost}).`,
    };
  }

  public authorizeWebSocketUpgrade(
    req: IncomingMessage,
    challengeId: string,
    ticketParam?: string | null
  ): { ok: true; context: TerminalAuthContext } | { ok: false; statusCode: number; reason: string } {
    if (this.isMisconfiguredProduction()) {
      return {
        ok: false,
        statusCode: 503,
        reason: 'TERMINAL_ACCESS_TOKEN must be configured in production.',
      };
    }

    const originCheck = this.validateWebSocketOrigin(req);
    if (!originCheck.ok) {
      return {
        ok: false,
        statusCode: 403,
        reason: originCheck.reason ?? 'Untrusted Origin.',
      };
    }

    const headerAuth = this.authenticateHeaders(req.headers);
    if (headerAuth && (!this.authRequired || headerAuth.via !== 'local-dev')) {
      return { ok: true, context: headerAuth };
    }

    // Check short-lived ticket if provided (required for browser WS when auth is enabled)
    if (ticketParam) {
      const ticketContext = this.consumeWsTicket(ticketParam, challengeId, req.headers.origin);
      if (ticketContext) {
        return { ok: true, context: ticketContext };
      }
      return {
        ok: false,
        statusCode: 401,
        reason: 'Invalid or expired WebSocket terminal ticket.',
      };
    }

    if (!this.authRequired && headerAuth) {
      return { ok: true, context: headerAuth };
    }

    return {
      ok: false,
      statusCode: 401,
      reason: 'Unauthorized terminal WebSocket connection.',
    };
  }

  public requireHttpAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (this.isMisconfiguredProduction()) {
      res.status(503).json({
        error: 'Terminal authentication is misconfigured for production (TERMINAL_ACCESS_TOKEN missing).',
      });
      return;
    }

    const auth = this.authenticateHeaders(req.headers);
    if (auth) {
      (req as Request & { terminalAuth?: TerminalAuthContext }).terminalAuth = auth;
      next();
      return;
    }

    const bearer = extractBearerToken(req.headers.authorization);
    if (bearer && !bearer.startsWith('ptok.') && bearer.split('.').length === 3) {
      void adminAuth
        .verifyIdToken(bearer)
        .then((decoded) => {
          const cleanUid = sanitizeOwnerId(decoded.uid);
          if (!cleanUid) {
            res.status(401).json({ error: 'Unauthorized: Invalid user identifier.' });
            return;
          }
          (req as Request & { terminalAuth?: TerminalAuthContext }).terminalAuth = {
            authenticated: true,
            ownerId: cleanUid,
            via: 'firebase-id-token',
          };
          next();
        })
        .catch(() => {
          res.status(401).json({ error: 'Unauthorized terminal API request.' });
        });
      return;
    }

    res.status(401).json({ error: 'Unauthorized terminal API request.' });
  };

  private getSigningSecretBuffer(): Buffer {
    if (this.configuredToken) {
      return crypto.createHash('sha256').update(this.configuredToken).digest();
    }
    return this.signingKey;
  }

  private pruneExpiredTickets(): void {
    const now = Date.now();
    for (const [nonce, exp] of this.activeWsTickets.entries()) {
      if (exp < now) {
        this.activeWsTickets.delete(nonce);
      }
    }
  }
}

export function getRequestTerminalAuth(req: Request): TerminalAuthContext {
  return (
    (req as Request & { terminalAuth?: TerminalAuthContext }).terminalAuth ?? {
      authenticated: false,
      ownerId: 'local-dev',
      via: 'local-dev',
    }
  );
}

/**
 * Determines whether an authenticated request may access a challenge workspace.
 * - Owned challenges require exact server-verified ownerId equality.
 * - Legacy ownerless challenges are accessible only to the local single-user installation
 *   identities ('local-dev' or 'bearer-token'), never arbitrary scoped multi-user tokens.
 */
export function canAccessChallenge(challenge: Pick<Challenge, 'ownerId'>, auth: TerminalAuthContext): boolean {
  if (challenge.ownerId) {
    return challenge.ownerId === auth.ownerId;
  }
  return auth.via === 'local-dev' || auth.via === 'bearer-token';
}

