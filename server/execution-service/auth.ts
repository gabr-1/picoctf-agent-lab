import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

export interface ExecutionAuthOptions {
  token?: string;
  allowUnauthenticated?: boolean;
  expectedAudience?: string;
}

export function parseBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    return null;
  }
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function timingSafeMatch(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function parseJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  try {
    const payload = Buffer.from(parts[1], 'base64url').toString('utf-8');
    return JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function createExecutionAuthMiddleware(options: ExecutionAuthOptions = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (options.allowUnauthenticated) {
      next();
      return;
    }

    const configuredToken = (
      options.token ??
      process.env.EXECUTION_SERVICE_TOKEN ??
      process.env.TERMINAL_ACCESS_TOKEN ??
      ''
    ).trim();

    const incomingToken = parseBearerToken(req);

    if (!incomingToken) {
      res.status(401).json({
        error: 'Unauthorized: missing Authorization Bearer token.',
        code: 'EXECUTION_AUTH_MISSING',
      });
      return;
    }

    // 1. Direct secret token match (shared bearer secret)
    if (configuredToken && timingSafeMatch(incomingToken, configuredToken)) {
      next();
      return;
    }

    // 2. Google IAM OIDC token validation (Cloud Run service-to-service IAM)
    const claims = parseJwtClaims(incomingToken);
    if (claims) {
      const iss = typeof claims.iss === 'string' ? claims.iss : '';
      const isGoogleIssuer =
        iss === 'https://accounts.google.com' || iss === 'accounts.google.com';
      const exp = typeof claims.exp === 'number' ? claims.exp : 0;
      const notExpired = exp > 0 && exp * 1000 > Date.now();

      const expectedAudience =
        options.expectedAudience ?? process.env.EXECUTION_SERVICE_AUDIENCE?.trim();
      const aud = claims.aud;
      const audMatches =
        !expectedAudience ||
        aud === expectedAudience ||
        (Array.isArray(aud) && aud.includes(expectedAudience));

      if (isGoogleIssuer && notExpired && audMatches) {
        next();
        return;
      }
    }

    res.status(401).json({
      error: configuredToken
        ? 'Unauthorized: invalid execution service token.'
        : 'Unauthorized: valid Google IAM OIDC token or EXECUTION_SERVICE_TOKEN required.',
      code: configuredToken ? 'EXECUTION_AUTH_INVALID' : 'EXECUTION_AUTH_REQUIRED',
    });
  };
}
