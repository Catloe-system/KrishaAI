/**
 * Local operator authorization (SPF + LPV Security Phase 2).
 *
 * Sensitive local HTTP endpoints (vault access, approvals, permissions,
 * emergency stop, containment, rollback/quarantine, security views) require
 * an operator session token. The token is generated per server boot (or read
 * from KRISHA_OPERATOR_TOKEN for isolated test processes) and is never
 * accepted after a restart: a token from another server session is invalid.
 *
 * Delivery:
 *  - the browser UI receives the token as an HttpOnly, SameSite=Strict cookie
 *    when the application shell is served (same-origin requests send it);
 *  - local operator tooling/tests may present it as `x-krisha-operator`.
 *
 * Honest boundary: the token also exists in the protected E5 store file
 * `operator-session.json` (owner-only ACL, same-user readable) so a
 * same-user local process that knows where to look can still obtain it. This
 * raises the bar for unauthenticated/opportunistic local requests and blocks
 * cross-session and cross-site reuse; it is not an OS-level boundary between
 * processes running under the same Windows account (documented).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response, NextFunction } from 'express';
import { appendAuditSyncSafe, getStorageInfo } from '../../serverSafety';

export const OPERATOR_COOKIE_NAME = 'krisha_operator';
export const OPERATOR_HEADER_NAME = 'x-krisha-operator';
const SESSION_FILE = 'operator-session.json';

let operatorToken: string | null = null;
let tokenBootId: string | null = null;

function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  if (ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** Initialize the per-boot operator token. Idempotent. */
export function initOperatorAuth(): { bootId: string } {
  if (operatorToken && tokenBootId) return { bootId: tokenBootId };
  const fromEnv = (process.env.KRISHA_OPERATOR_TOKEN ?? '').trim();
  operatorToken = fromEnv.length >= 16 ? fromEnv : crypto.randomBytes(32).toString('hex');
  tokenBootId = crypto.randomBytes(8).toString('hex');
  // Persist in the protected store so local operator tooling can read it.
  // The file lives inside the E5 store (protected subtree) and is best-effort.
  try {
    const root = getStorageInfo().root;
    if (root) {
      const file = path.join(root, SESSION_FILE);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({ schemaVersion: 1, bootId: tokenBootId, token: operatorToken, startedAt: Date.now() }),
        { encoding: 'utf8', mode: 0o600 }
      );
    }
  } catch {
    /* storage unavailable: the in-memory token still protects this session */
  }
  return { bootId: tokenBootId };
}

export function getOperatorToken(): string {
  if (!operatorToken) initOperatorAuth();
  return operatorToken as string;
}

export function getOperatorBootId(): string {
  if (!tokenBootId) initOperatorAuth();
  return tokenBootId as string;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

/** True when the request carries the current boot's operator token. */
export function isOperatorAuthorized(req: Request): boolean {
  const token = getOperatorToken();
  const headerToken = req.headers?.[OPERATOR_HEADER_NAME];
  const suppliedHeader = Array.isArray(headerToken) ? headerToken[0] : headerToken;
  if (typeof suppliedHeader === 'string' && suppliedHeader.length > 0) {
    return constantTimeEquals(suppliedHeader, token);
  }
  const auth = req.headers?.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    if (constantTimeEquals(auth.slice(7).trim(), token)) return true;
  }
  const cookies = parseCookies(req.headers?.cookie);
  const cookieToken = cookies[OPERATOR_COOKIE_NAME];
  return typeof cookieToken === 'string' && constantTimeEquals(cookieToken, token);
}

/**
 * Routes that read sensitive data, approve actions, modify permissions,
 * unlock/restore the vault, or trigger stop/recovery operations.
 * `/api/vault/status` stays ungated: it returns state flags only.
 */
export function isSensitiveOperatorPath(p: string): boolean {
  if (!p.startsWith('/api/')) return false;
  if (p === '/api/vault/status') return false;
  if (p.startsWith('/api/vault/')) return true;
  if (p.startsWith('/api/approvals/')) return true;
  if (p.startsWith('/api/containment/')) return true;
  if (p.startsWith('/api/rollback/')) return true;
  if (p.startsWith('/api/quarantine/')) return true;
  if (p.startsWith('/api/security/')) return true;
  if (p.startsWith('/api/redteam/')) return true;
  return (
    p === '/api/permissions/session' ||
    p === '/api/safety/stop/activate' ||
    p === '/api/execgate/approve' ||
    p === '/api/app/trusted/revoke' ||
    p === '/api/incidents/contain' ||
    p === '/api/integrity/status' ||
    p === '/api/app/trusted'
  );
}

/** Middleware: reject sensitive requests without the operator session token. */
export function operatorAuthMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!isSensitiveOperatorPath(req.path)) {
    next();
    return;
  }
  if (isOperatorAuthorized(req)) {
    next();
    return;
  }
  try {
    appendAuditSyncSafe({
      kind: 'operator_auth_denied',
      route: req.path,
      method: req.method,
    });
  } catch {
    /* audit degradation must not turn a denial into an allow */
  }
  res.status(401).json({ success: false, error: 'operator_auth_required' });
}

/**
 * Middleware: hand the browser UI its same-origin session cookie when the
 * application shell (any non-API GET) is served. API responses never set it.
 */
export function operatorCookieMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'GET' && !req.path.startsWith('/api/')) {
    const token = getOperatorToken();
    res.setHeader(
      'Set-Cookie',
      `${OPERATOR_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`
    );
  }
  next();
}
