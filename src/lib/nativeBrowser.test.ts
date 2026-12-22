import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearEphemeralHostSessions,
  getEphemeralHostSession,
  saveEphemeralHostSession,
  solveNativeChallenge,
} from './nativeBrowser.ts';

test('ephemeral host session store saves, sanitizes, and clears per-host cookies and UA in memory', () => {
  clearEphemeralHostSessions();

  saveEphemeralHostSession(
    'https://sample-vod.example.com/search/test',
    'cf_clearance=abc123;\r\nsid=xyz',
    'Mozilla/5.0\nMobile'
  );

  const session = getEphemeralHostSession('https://sample-vod.example.com/item/42');
  assert.ok(session);
  assert.equal(session.cookies, 'cf_clearance=abc123; sid=xyz');
  assert.equal(session.userAgent, 'Mozilla/5.0 Mobile');
  assert.equal(getEphemeralHostSession('https://other.example.com/'), null);

  clearEphemeralHostSessions();
  assert.equal(getEphemeralHostSession('https://sample-vod.example.com/'), null);
});

test('solveNativeChallenge deduplicates concurrent calls per host and caches returned cookies', async () => {
  clearEphemeralHostSessions();
  let callCount = 0;
  const seenUrls: string[] = [];

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        NativeBrowser: {
          open: async () => null,
          solveChallenge: async (opts: { url: string }) => {
            callCount += 1;
            seenUrls.push(opts.url);
            await new Promise((r) => setTimeout(r, 25));
            return {
              solved: true,
              url: 'https://cf-demo.example.com/',
              cookies: 'cf_clearance=token_999',
              userAgent: 'TestMobileUA/1.0',
              mode: 'silent',
            };
          },
        },
      },
    },
  };

  try {
    const [r1, r2] = await Promise.all([
      solveNativeChallenge({ url: 'https://cf-demo.example.com/ajax/search' }),
      solveNativeChallenge({ url: 'https://cf-demo.example.com/search/test' }),
    ]);

    assert.equal(callCount, 1);
    assert.equal(seenUrls[0], 'https://cf-demo.example.com/');
    assert.equal(r1.solved, true);
    assert.equal(r2.solved, true);
    const cached = getEphemeralHostSession('https://cf-demo.example.com/c');
    assert.equal(cached?.cookies, 'cf_clearance=token_999');
    assert.equal(cached?.userAgent, 'TestMobileUA/1.0');
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
    clearEphemeralHostSessions();
  }
});
