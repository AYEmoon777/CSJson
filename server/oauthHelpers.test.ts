import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SESSION_RENEW_THRESHOLD_MS,
  SESSION_TTL_MS,
  deleteSession,
  getSession,
  renewSession,
  saveSession,
  shouldRenewSessionCookie,
} from './oauthHelpers.ts';

const sampleUser = {
  login: 'octocat',
  name: 'The Octocat',
  avatarUrl: 'https://avatars.githubusercontent.com/u/583231',
  htmlUrl: 'https://github.com/octocat',
};

const g = globalThis as typeof globalThis & {
  __oauthSessions?: Map<string, unknown>;
  __oauthRevokedSessions?: Map<string, number>;
};

test('sealed session cookie survives simulated server restart (empty RAM cache)', () => {
  const prevSessionSecret = process.env['SESSION_SECRET'];
  const prevClientSecret = process.env['GITHUB_CLIENT_SECRET'];
  process.env['SESSION_SECRET'] = 'unit-test-persistent-secret-0123456789';
  delete process.env['GITHUB_CLIENT_SECRET'];

  try {
    const tokenExp = Date.now() + 8 * 3600 * 1000;
    const cookieVal = saveSession('sid_restart_1', 'ghu_access_token_abc', sampleUser, {
      refreshToken: 'ghr_refresh_token_xyz',
      tokenExpiresAt: tokenExp,
      clientId: 'Iv23testclient',
    });

    assert.ok(cookieVal.startsWith('v2.'), 'expected AES-256-GCM sealed cookie prefix');
    assert.ok(!cookieVal.includes('ghu_access_token_abc'), 'plaintext token must not appear in cookie');
    assert.ok(!cookieVal.includes('ghr_refresh_token_xyz'), 'plaintext refresh token must not appear in cookie');

    // Simulate process restart / Cloud Run cold start
    g.__oauthSessions?.clear();

    const restored = getSession(cookieVal);
    assert.ok(restored, 'session should restore from sealed cookie after RAM wipe');
    assert.equal(restored.sid, 'sid_restart_1');
    assert.equal(restored.accessToken, 'ghu_access_token_abc');
    assert.equal(restored.refreshToken, 'ghr_refresh_token_xyz');
    assert.equal(restored.tokenExpiresAt, tokenExp);
    assert.equal(restored.clientId, 'Iv23testclient');
    assert.equal(restored.user.login, 'octocat');

    // Tampered cookie must be rejected
    const tampered = cookieVal.slice(0, -2) + (cookieVal.endsWith('AA') ? 'BB' : 'AA');
    assert.equal(getSession(tampered), null);

    // Explicit logout revokes even a valid sealed cookie
    deleteSession(cookieVal);
    assert.equal(getSession(cookieVal), null);
  } finally {
    if (prevSessionSecret === undefined) delete process.env['SESSION_SECRET'];
    else process.env['SESSION_SECRET'] = prevSessionSecret;
    if (prevClientSecret === undefined) delete process.env['GITHUB_CLIENT_SECRET'];
    else process.env['GITHUB_CLIENT_SECRET'] = prevClientSecret;
    g.__oauthSessions?.clear();
    g.__oauthRevokedSessions?.clear();
  }
});

test('sliding session renewal triggers when remaining TTL is below threshold', () => {
  const prevSecret = process.env['SESSION_SECRET'];
  process.env['SESSION_SECRET'] = 'unit-test-renew-secret-0123456789';
  try {
    const cookieVal = saveSession('sid_renew_1', 'gho_token_1', sampleUser);
    const entry = getSession(cookieVal);
    assert.ok(entry);
    assert.equal(shouldRenewSessionCookie(entry), false);

    const aging = {
      ...entry,
      expiresAt: Date.now() + SESSION_RENEW_THRESHOLD_MS - 60_000,
    };
    assert.equal(shouldRenewSessionCookie(aging), true);

    const renewed = renewSession(aging);
    assert.ok(renewed.entry.expiresAt > Date.now() + SESSION_TTL_MS - 60_000);
    assert.ok(renewed.cookieValue.startsWith('v2.'));
  } finally {
    if (prevSecret === undefined) delete process.env['SESSION_SECRET'];
    else process.env['SESSION_SECRET'] = prevSecret;
    g.__oauthSessions?.clear();
    g.__oauthRevokedSessions?.clear();
  }
});

test('falls back cleanly to in-memory session id when no persistent env secret exists', () => {
  const prevSessionSecret = process.env['SESSION_SECRET'];
  const prevClientSecret = process.env['GITHUB_CLIENT_SECRET'];
  delete process.env['SESSION_SECRET'];
  delete process.env['GITHUB_CLIENT_SECRET'];
  try {
    const cookieVal = saveSession('sid_plain_1', 'ghp_token_plain', sampleUser);
    assert.equal(cookieVal, 'sid_plain_1');
    assert.equal(getSession(cookieVal)?.accessToken, 'ghp_token_plain');
    deleteSession(cookieVal);
    assert.equal(getSession(cookieVal), null);
  } finally {
    if (prevSessionSecret !== undefined) process.env['SESSION_SECRET'] = prevSessionSecret;
    if (prevClientSecret !== undefined) process.env['GITHUB_CLIENT_SECRET'] = prevClientSecret;
    g.__oauthSessions?.clear();
    g.__oauthRevokedSessions?.clear();
  }
});
