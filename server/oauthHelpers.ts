import crypto from 'node:crypto';
import type { GitHubUserInfo } from '../src/types/cloudstream.ts';

const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PENDING_STATES = 1000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days sliding
export const SESSION_RENEW_THRESHOLD_MS = 15 * 24 * 60 * 60 * 1000; // Renew when < 15 days left
const MAX_SESSIONS = 5000;
const MAX_REVOKED_SESSIONS = 10000;
const SEALED_PREFIX = 'v2.';

interface PendingStateEntry {
  nonceHash: string;
  expiresAt: number;
}

export interface OAuthSessionEntry {
  sid: string;
  accessToken: string;
  refreshToken?: string;
  tokenExpiresAt?: number;
  clientId?: string;
  user: GitHubUserInfo;
  expiresAt: number;
}

const globalStore = globalThis as typeof globalThis & {
  __oauthPendingStates?: Map<string, PendingStateEntry>;
  __oauthSessions?: Map<string, OAuthSessionEntry>;
  __oauthRevokedSessions?: Map<string, number>;
  __oauthEphemeralKey?: Buffer;
};

const pendingStates = (globalStore.__oauthPendingStates ??= new Map());
const sessions = (globalStore.__oauthSessions ??= new Map());
const revokedSessions = (globalStore.__oauthRevokedSessions ??= new Map());

export const STATE_COOKIE_NAME = 'oauth_state_nonce';
export const SESSION_COOKIE_NAME = 'oauth_session';

export function getAppUrl(): string {
  const raw = process.env['APP_URL']?.trim() || 'http://localhost:3000';
  return raw.replace(/\/+$/, '');
}

export function getExpectedOrigin(): string {
  return new URL(getAppUrl()).origin;
}

export function isAllowedRequestOrigin(originHeader: string | undefined): boolean {
  return Boolean(originHeader && originHeader === getExpectedOrigin());
}

export function getRedirectUri(callbackPath = '/auth/callback'): string {
  return `${getAppUrl()}${callbackPath}`;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function getPersistentKeyMaterial(): string | null {
  const sessionSecret = process.env['SESSION_SECRET']?.trim();
  if (sessionSecret) return `session:${sessionSecret}`;
  const clientSecret = process.env['GITHUB_CLIENT_SECRET']?.trim();
  if (clientSecret) return `ghcs:${clientSecret}`;
  return null;
}

function deriveEncryptionKey(material: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(material, 'utf8'),
      Buffer.from('cloudstream-forge-oauth-session-v2-salt', 'utf8'),
      Buffer.from('aes-256-gcm-session-cookie', 'utf8'),
      32
    )
  );
}

function getSessionEncryptionKey(): Buffer | null {
  const material = getPersistentKeyMaterial();
  if (!material) return null;
  return deriveEncryptionKey(material);
}

export function hasPersistentSessionSecret(): boolean {
  return Boolean(getPersistentKeyMaterial());
}

function pruneRevokedSessions(now: number): void {
  for (const [sid, expiresAt] of revokedSessions.entries()) {
    if (expiresAt <= now) revokedSessions.delete(sid);
  }
  while (revokedSessions.size > MAX_REVOKED_SESSIONS) {
    const oldest = revokedSessions.keys().next().value;
    if (!oldest) break;
    revokedSessions.delete(oldest);
  }
}

function pruneSessions(now: number): void {
  for (const [key, entry] of sessions.entries()) {
    if (entry.expiresAt <= now) sessions.delete(key);
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    sessions.delete(oldestKey);
  }
}

function isValidUserInfo(raw: unknown): raw is GitHubUserInfo {
  if (!raw || typeof raw !== 'object') return false;
  const u = raw as Partial<GitHubUserInfo>;
  return (
    typeof u.login === 'string' &&
    u.login.trim().length > 0 &&
    (u.name === null || typeof u.name === 'string') &&
    typeof u.avatarUrl === 'string' &&
    typeof u.htmlUrl === 'string'
  );
}

function sealSessionEntry(entry: OAuthSessionEntry, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const payload = JSON.stringify({
    sid: entry.sid,
    at: entry.accessToken,
    ...(entry.refreshToken ? { rt: entry.refreshToken } : {}),
    ...(typeof entry.tokenExpiresAt === 'number' && Number.isFinite(entry.tokenExpiresAt)
      ? { te: entry.tokenExpiresAt }
      : {}),
    ...(entry.clientId ? { cid: entry.clientId } : {}),
    u: {
      login: entry.user.login,
      name: entry.user.name ?? null,
      avatarUrl: entry.user.avatarUrl || '',
      htmlUrl: entry.user.htmlUrl || `https://github.com/${encodeURIComponent(entry.user.login)}`,
    },
    exp: entry.expiresAt,
  });
  const ciphertext = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${SEALED_PREFIX}${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

function unsealSessionEntry(rawCookie: string, key: Buffer): OAuthSessionEntry | null {
  if (!rawCookie.startsWith(SEALED_PREFIX)) return null;
  const parts = rawCookie.slice(SEALED_PREFIX.length).split('.');
  if (parts.length !== 3) return null;
  const [ivB64, tagB64, ctB64] = parts;
  if (!ivB64 || !tagB64 || !ctB64) return null;
  try {
    const iv = Buffer.from(ivB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    const ciphertext = Buffer.from(ctB64, 'base64url');
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) return null;

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as {
      sid?: unknown;
      at?: unknown;
      rt?: unknown;
      te?: unknown;
      cid?: unknown;
      u?: unknown;
      exp?: unknown;
    };
    if (
      typeof parsed.sid !== 'string' ||
      !parsed.sid ||
      typeof parsed.at !== 'string' ||
      !parsed.at ||
      typeof parsed.exp !== 'number' ||
      !Number.isFinite(parsed.exp) ||
      !isValidUserInfo(parsed.u)
    ) {
      return null;
    }
    return {
      sid: parsed.sid,
      accessToken: parsed.at,
      ...(typeof parsed.rt === 'string' && parsed.rt ? { refreshToken: parsed.rt } : {}),
      ...(typeof parsed.te === 'number' && Number.isFinite(parsed.te) ? { tokenExpiresAt: parsed.te } : {}),
      ...(typeof parsed.cid === 'string' && parsed.cid ? { clientId: parsed.cid } : {}),
      user: parsed.u,
      expiresAt: parsed.exp,
    };
  } catch {
    return null;
  }
}

export function createOAuthState(): { state: string; nonce: string } {
  const now = Date.now();
  for (const [key, entry] of pendingStates.entries()) {
    if (entry.expiresAt <= now) pendingStates.delete(key);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldestKey = pendingStates.keys().next().value;
    if (!oldestKey) break;
    pendingStates.delete(oldestKey);
  }
  const state = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(32).toString('hex');
  pendingStates.set(state, {
    nonceHash: sha256Hex(nonce),
    expiresAt: now + STATE_TTL_MS,
  });
  return { state, nonce };
}

export function consumeOAuthState(
  incomingState: string | undefined,
  cookieNonce: string | undefined
): boolean {
  if (!incomingState || !cookieNonce) return false;
  const entry = pendingStates.get(incomingState);
  if (!entry) return false;
  pendingStates.delete(incomingState); // Single-use
  if (entry.expiresAt <= Date.now()) return false;

  const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  return (
    expectedBuf.length === actualBuf.length &&
    crypto.timingSafeEqual(expectedBuf, actualBuf)
  );
}

/**
 * Saves an OAuth session in the bounded server cache and returns the cookie value.
 * When a persistent server secret is available (SESSION_SECRET or GITHUB_CLIENT_SECRET),
 * returns an AES-256-GCM sealed HttpOnly cookie payload so login survives server restarts
 * and Cloud Run cold starts/multi-instance scaling without storing tokens on disk.
 */
export function saveSession(
  sessionId: string,
  accessToken: string,
  user: GitHubUserInfo,
  meta?: {
    refreshToken?: string;
    tokenExpiresAt?: number;
    clientId?: string;
  }
): string {
  const now = Date.now();
  pruneSessions(now);
  pruneRevokedSessions(now);
  revokedSessions.delete(sessionId);

  const entry: OAuthSessionEntry = {
    sid: sessionId,
    accessToken,
    ...(meta?.refreshToken ? { refreshToken: meta.refreshToken } : {}),
    ...(typeof meta?.tokenExpiresAt === 'number' && Number.isFinite(meta.tokenExpiresAt)
      ? { tokenExpiresAt: meta.tokenExpiresAt }
      : {}),
    ...(meta?.clientId ? { clientId: meta.clientId } : {}),
    user,
    expiresAt: now + SESSION_TTL_MS,
  };
  sessions.set(sessionId, entry);

  const key = getSessionEncryptionKey();
  if (key) {
    const sealed = sealSessionEntry(entry, key);
    if (sealed.length < 3500) {
      return sealed;
    }
  }
  return sessionId;
}

export function encodeSessionCookie(entry: OAuthSessionEntry): string {
  const key = getSessionEncryptionKey();
  if (key) {
    const sealed = sealSessionEntry(entry, key);
    if (sealed.length < 3500) {
      return sealed;
    }
  }
  return entry.sid;
}

export function renewSession(entry: OAuthSessionEntry): {
  entry: OAuthSessionEntry;
  cookieValue: string;
} {
  const now = Date.now();
  const updated: OAuthSessionEntry = {
    ...entry,
    expiresAt: now + SESSION_TTL_MS,
  };
  pruneSessions(now);
  sessions.set(updated.sid, updated);
  return {
    entry: updated,
    cookieValue: encodeSessionCookie(updated),
  };
}

export function shouldRenewSessionCookie(entry: OAuthSessionEntry, now = Date.now()): boolean {
  return entry.expiresAt - now < SESSION_RENEW_THRESHOLD_MS;
}

export function getSession(cookieValue: string | undefined): OAuthSessionEntry | null {
  if (!cookieValue) return null;
  const now = Date.now();
  pruneRevokedSessions(now);

  // Fast path: raw session ID stored in memory
  if (!cookieValue.startsWith(SEALED_PREFIX)) {
    if (revokedSessions.has(cookieValue)) return null;
    const entry = sessions.get(cookieValue);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      sessions.delete(cookieValue);
      return null;
    }
    return entry;
  }

  // Sealed cookie path: survives server restarts, redeploys, and cold starts
  const key = getSessionEncryptionKey();
  if (!key) return null;
  const entry = unsealSessionEntry(cookieValue, key);
  if (!entry) return null;
  if (revokedSessions.has(entry.sid)) return null;
  if (entry.expiresAt <= now) {
    sessions.delete(entry.sid);
    return null;
  }
  // Prefer fresher in-memory copy (e.g. after a token refresh in the same process)
  const cached = sessions.get(entry.sid);
  if (cached && cached.expiresAt > now) {
    return cached;
  }
  pruneSessions(now);
  sessions.set(entry.sid, entry);
  return entry;
}

export function deleteSession(cookieValue: string | undefined): void {
  if (!cookieValue) return;
  const now = Date.now();
  pruneRevokedSessions(now);

  let sid: string | null = null;
  let expiresAt = now + SESSION_TTL_MS;
  if (cookieValue.startsWith(SEALED_PREFIX)) {
    const key = getSessionEncryptionKey();
    if (key) {
      const entry = unsealSessionEntry(cookieValue, key);
      if (entry) {
        sid = entry.sid;
        expiresAt = Math.max(entry.expiresAt, now + 60_000);
      }
    }
  } else {
    sid = cookieValue;
    const entry = sessions.get(cookieValue);
    if (entry) expiresAt = Math.max(entry.expiresAt, now + 60_000);
  }

  if (sid) {
    sessions.delete(sid);
    revokedSessions.set(sid, expiresAt);
  }
}

export function renderOAuthCallbackHtml(
  success: boolean,
  errorMessage?: string
): string {
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS' }
    : { type: 'OAUTH_AUTH_ERROR', error: errorMessage || 'GitHub 授权失败' };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const statusText = success
    ? 'GitHub 授权成功，窗口将自动关闭...'
    : 'GitHub 授权未完成，你可以关闭此窗口并重试。';

  return `<!doctype html>
<html lang="zh-CN">
  <head><meta charset="utf-8" /><title>GitHub 授权回调</title></head>
  <body style="font-family:system-ui,-apple-system,sans-serif;padding:24px;color:#0f172a;">
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          window.location.href = '/';
        }
      })();
    </script>
    <p>${statusText}</p>
  </body>
</html>`;
}
