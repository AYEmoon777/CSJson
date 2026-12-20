import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getTokenFormatHint,
  pollGitHubDeviceFlowDirect,
  startGitHubDeviceFlow,
  syncToGitHubDirect,
  utf8ToBase64,
  verifyGitHubToken,
} from './githubDirectSync.ts';
import { normalizeApiBaseUrl } from './api.ts';
import { analyzeHtmlDocument } from './extractor.ts';
import { SAMPLE_SITE_FIXTURES } from './sampleFixtures.ts';
import type { RepoConfig } from '../types/cloudstream.ts';

const baseConfig: RepoConfig = {
  name: 'APK直连测试仓库',
  description: '离线 APK 直连 GitHub 同步测试',
  author: 'StreamForge',
  repositoryUrl: '',
  baseRawUrl: '',
  manifestVersion: 1,
  apiVersion: 1,
};

test('utf8ToBase64 encodes CJK and JSON accurately', () => {
  const sample = JSON.stringify({ title: '云流源工坊', ok: true });
  const encoded = utf8ToBase64(sample);
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  assert.equal(decoded, sample);
});

test('normalizeApiBaseUrl validates HTTP/HTTPS origins cleanly', () => {
  assert.deepEqual(normalizeApiBaseUrl(''), { ok: true, url: '' });
  assert.deepEqual(normalizeApiBaseUrl('https://example.run.app/foo/bar/'), {
    ok: true,
    url: 'https://example.run.app',
  });
  assert.deepEqual(normalizeApiBaseUrl('example.run.app'), {
    ok: true,
    url: 'https://example.run.app',
  });
  assert.equal(normalizeApiBaseUrl('javascript:alert(1)').ok, false);
  assert.equal(normalizeApiBaseUrl('https://user:pass@example.com').ok, false);
});

test('verifyGitHubToken fetches user profile and rejects 401 tokens', async () => {
  const okFetch = (async () =>
    new Response(
      JSON.stringify({
        login: 'alice',
        name: 'Alice',
        avatar_url: 'https://avatars.githubusercontent.com/u/1',
        html_url: 'https://github.com/alice',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;

  const user = await verifyGitHubToken('ghp_valid_token', okFetch);
  assert.equal(user.login, 'alice');

  const badFetch = (async () =>
    new Response(JSON.stringify({ message: 'Bad credentials' }), {
      status: 401,
    })) as typeof fetch;

  await assert.rejects(() => verifyGitHubToken('ghp_bad', badFetch), /令牌无效/);
});

test('syncToGitHubDirect creates public repo and commits files cleanly', async () => {
  const calls: { url: string; method: string }[] = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    calls.push({ url, method });

    if (url.endsWith('/repos/alice/my-repo') && method === 'GET') {
      return new Response(null, { status: 404 });
    }
    if (url.endsWith('/user/repos') && method === 'POST') {
      return new Response(JSON.stringify({ default_branch: 'main' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/branches/main')) {
      return new Response(JSON.stringify({ name: 'main' }), { status: 200 });
    }
    if (url.includes('/contents/') && method === 'GET') {
      return new Response(null, { status: 404 });
    }
    if (url.includes('/contents/') && method === 'PUT') {
      return new Response(JSON.stringify({ content: { path: 'ok' } }), { status: 201 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const site = analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[0].html, SAMPLE_SITE_FIXTURES[0].url, {
    sourceMode: 'sample',
  });

  const progressEvents: number[] = [];
  const result = await syncToGitHubDirect({
    token: 'ghp_test',
    owner: 'alice',
    repoName: 'my-repo',
    config: baseConfig,
    sites: [site],
    includeKotlinProviders: false,
    onProgress: (cur) => progressEvents.push(cur),
    fetchImpl: mockFetch,
  });

  assert.equal(result.createdNewRepo, true);
  assert.equal(result.repoJsonUrl, 'https://raw.githubusercontent.com/alice/my-repo/main/repo.json');
  assert.deepEqual(progressEvents, [1, 2, 3, 4]);
  assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/user/repos')));
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 4);
});

test('getTokenFormatHint detects OAuth Client ID/Secret paste mistakes and allows valid PAT formats', async () => {
  assert.match(getTokenFormatHint('Ov23liQfDWjEhWG7YL1t') || '', /Client ID/);
  assert.match(
    getTokenFormatHint('0123456789abcdef0123456789abcdef01234567') || '',
    /Client Secret/
  );
  assert.match(getTokenFormatHint('short') || '', /长度过短/);
  assert.equal(getTokenFormatHint('ghp_1234567890abcdefghijklmnop'), null);
  assert.equal(getTokenFormatHint('github_pat_11ABCDEF_1234567890abcdef'), null);

  let called = false;
  const neverFetch = (async () => {
    called = true;
    return new Response(null, { status: 500 });
  }) as typeof fetch;

  await assert.rejects(
    () => verifyGitHubToken('0123456789abcdef0123456789abcdef01234567', neverFetch),
    /Client Secret/
  );
  assert.equal(called, false);
});

test('startGitHubDeviceFlow and pollGitHubDeviceFlowDirect handle disabled, pending, and authorized states', async () => {
  const disabledFetch = (async () =>
    new Response(JSON.stringify({ error: 'device_flow_disabled' }), { status: 200 })) as typeof fetch;
  await assert.rejects(
    () => startGitHubDeviceFlow({ clientId: 'Ov23test123456', fetchImpl: disabledFetch }),
    /Enable Device Flow/
  );

  const startFetch = (async () =>
    new Response(
      JSON.stringify({
        device_code: 'dev_abc',
        user_code: 'WXYZ-1234',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      }),
      { status: 200 }
    )) as typeof fetch;
  const started = await startGitHubDeviceFlow({ clientId: 'Ov23test123456', fetchImpl: startFetch });
  assert.equal(started.userCode, 'WXYZ-1234');
  assert.equal(started.deviceCode, 'dev_abc');

  const pendingFetch = (async () =>
    new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 200 })) as typeof fetch;
  const pending = await pollGitHubDeviceFlowDirect({
    clientId: 'Ov23test123456',
    deviceCode: 'dev_abc',
    fetchImpl: pendingFetch,
  });
  assert.equal(pending.status, 'pending');

  const authFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/oauth/access_token')) {
      return new Response(JSON.stringify({ access_token: 'gho_valid_device_token_12345' }), {
        status: 200,
      });
    }
    return new Response(
      JSON.stringify({
        login: 'bob',
        name: 'Bob',
        avatar_url: 'https://avatars.githubusercontent.com/u/2',
        html_url: 'https://github.com/bob',
      }),
      { status: 200 }
    );
  }) as typeof fetch;
  const authorized = await pollGitHubDeviceFlowDirect({
    clientId: 'Ov23test123456',
    deviceCode: 'dev_abc',
    fetchImpl: authFetch,
  });
  assert.equal(authorized.status, 'authorized');
  if (authorized.status === 'authorized') {
    assert.equal(authorized.user.login, 'bob');
    assert.equal(authorized.accessToken, 'gho_valid_device_token_12345');
  }
});

test('normalizeDeviceUserCode strips hyphens for pasting and buildDeviceVerificationUrl appends user_code', async () => {
  const { normalizeDeviceUserCode, buildDeviceVerificationUrl } = await import('./githubDirectSync');
  const norm = normalizeDeviceUserCode(' wxyz-1234 \n');
  assert.equal(norm.clean, 'WXYZ1234');
  assert.equal(norm.formatted, 'WXYZ-1234');
  assert.equal(norm.firstHalf, 'WXYZ');
  assert.equal(norm.secondHalf, '1234');

  const url = buildDeviceVerificationUrl('https://github.com/login/device', 'wxyz-1234');
  assert.equal(url, 'https://github.com/login/device?user_code=WXYZ-1234');
});


