import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearEphemeralHostSession,
  clearEphemeralHostSessions,
  getEphemeralHostSession,
  saveEphemeralHostSession,
  solveNativeChallenge,
  stripEphemeralAntiBotCookies,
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

test('stripEphemeralAntiBotCookies removes temporary anti-bot cookies while keeping normal session cookies', () => {
  assert.equal(
    stripEphemeralAntiBotCookies(
      'cf_clearance=dead_token; __cf_bm=bm123; cf_chl_2=x; _cfuvid=u1; __ddg1_=d1; session_gate=ok123; lang=zh'
    ),
    'session_gate=ok123; lang=zh'
  );
  assert.equal(stripEphemeralAntiBotCookies('cf_clearance=only_cf'), '');
  assert.equal(stripEphemeralAntiBotCookies(''), '');
});

test('clearEphemeralHostSession clears only the target host and notifies native clearHostCookies', async () => {
  clearEphemeralHostSessions();
  const clearedUrls: string[] = [];

  saveEphemeralHostSession('https://site-a.example.com/', 'cf_clearance=stale_a', 'UA-A');
  saveEphemeralHostSession('https://site-b.example.com/', 'session=keep_b', 'UA-B');

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        NativeBrowser: {
          open: async () => null,
          clearHostCookies: async (opts: { url: string }) => {
            clearedUrls.push(opts.url);
          },
        },
      },
    },
  };

  try {
    await clearEphemeralHostSession('https://site-a.example.com/search');
    assert.equal(getEphemeralHostSession('https://site-a.example.com/'), null);
    assert.equal(getEphemeralHostSession('https://site-b.example.com/')?.cookies, 'session=keep_b');
    assert.deepEqual(clearedUrls, ['https://site-a.example.com/search']);
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
    clearEphemeralHostSessions();
  }
});

test('solveNativeChallenge deduplicates concurrent calls per host and caches returned cookies', async () => {
  clearEphemeralHostSessions();
  let callCount = 0;
  const seenUrls: string[] = [];
  const seenForceFresh: Array<boolean | undefined> = [];
  const clearedUrls: string[] = [];

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        NativeBrowser: {
          open: async () => null,
          clearHostCookies: async (opts: { url: string }) => {
            clearedUrls.push(opts.url);
          },
          solveChallenge: async (opts: { url: string; forceFresh?: boolean }) => {
            callCount += 1;
            seenUrls.push(opts.url);
            seenForceFresh.push(opts.forceFresh);
            await new Promise((r) => setTimeout(r, 25));
            return {
              solved: true,
              url: 'https://cf-demo.example.com/',
              cookies: opts.forceFresh ? 'cf_clearance=fresh_222' : 'cf_clearance=token_999',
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
    assert.equal(seenForceFresh[0], undefined);
    assert.equal(r1.solved, true);
    assert.equal(r2.solved, true);
    const cached = getEphemeralHostSession('https://cf-demo.example.com/c');
    assert.equal(cached?.cookies, 'cf_clearance=token_999');
    assert.equal(cached?.userAgent, 'TestMobileUA/1.0');

    const freshRes = await solveNativeChallenge({
      url: 'https://cf-demo.example.com/v/123',
      forceFresh: true,
    });
    assert.equal(freshRes.solved, true);
    assert.deepEqual(clearedUrls, ['https://cf-demo.example.com/']);
    assert.equal(seenForceFresh[1], true);
    assert.equal(
      getEphemeralHostSession('https://cf-demo.example.com/c')?.cookies,
      'cf_clearance=fresh_222'
    );
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
    clearEphemeralHostSessions();
  }
});
