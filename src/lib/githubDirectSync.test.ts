import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GitHubAuthError,
  fetchGitHubBuildStatus,
  formatBuildDuration,
  getTokenFormatHint,
  isTokenExpiringSoon,
  pollGitHubDeviceFlowDirect,
  refreshGitHubOAuthToken,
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

test('syncToGitHubDirect performs single atomic Git Data commit and auto-bumps existing plugin versions', async () => {
  const calls: { url: string; method: string; body?: string }[] = [];
  const existingPluginsB64 = utf8ToBase64(
    JSON.stringify([{ internalName: 'DemoSiteProvider', version: 2 }])
  );
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, method, body });

    if (url.endsWith('/repos/alice/my-repo') && method === 'GET') {
      return new Response(JSON.stringify({ private: false, default_branch: 'main' }), { status: 200 });
    }
    if (url.includes('/contents/plugins.json?ref=builds')) {
      return new Response(JSON.stringify({ content: existingPluginsB64 }), { status: 200 });
    }
    if (url.includes('/git/ref/heads/main') && method === 'GET') {
      return new Response(JSON.stringify({ object: { sha: 'head111' } }), { status: 200 });
    }
    if (url.includes('/git/commits/head111') && method === 'GET') {
      return new Response(JSON.stringify({ tree: { sha: 'tree111' } }), { status: 200 });
    }
    if (url.endsWith('/git/trees') && method === 'POST') {
      return new Response(JSON.stringify({ sha: 'tree222' }), { status: 200 });
    }
    if (url.endsWith('/git/commits') && method === 'POST') {
      return new Response(JSON.stringify({ sha: 'commit222' }), { status: 200 });
    }
    if (url.includes('/git/refs/heads/main') && method === 'PATCH') {
      return new Response(JSON.stringify({ object: { sha: 'commit222' } }), { status: 200 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const site = {
    ...analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[0].html, SAMPLE_SITE_FIXTURES[0].url, {
      sourceMode: 'sample',
    }),
    internalName: 'DemoSiteProvider',
    version: 1,
  };

  const result = await syncToGitHubDirect({
    token: 'ghp_test',
    owner: 'alice',
    repoName: 'my-repo',
    config: baseConfig,
    sites: [site],
    includeKotlinProviders: true,
    fetchImpl: mockFetch,
  });

  assert.equal(result.createdNewRepo, false);
  // Zero individual PUT /contents calls — single atomic PATCH /git/refs!
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 0);
  assert.equal(calls.filter((c) => c.method === 'PATCH' && c.url.includes('/git/refs/heads/main')).length, 1);

  const treeCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/git/trees'));
  assert.ok(treeCall?.body);
  const treePayload = JSON.parse(treeCall.body) as { tree: Array<{ path: string; content: string }> };
  const gradleFile = treePayload.tree.find((f) => f.path === 'DemoSiteProvider/build.gradle.kts');
  assert.ok(gradleFile?.content.includes('version = 3'));
  const settingsFile = treePayload.tree.find((f) => f.path === 'settings.gradle.kts');
  assert.ok(settingsFile?.content.includes('"DemoSiteProvider"'));
  assert.ok(settingsFile?.content.includes('providers.gradleProperty("onlyModules")'));
});

test('computeContentHash matches Node.js SHA-256 and incremental sync skips bumping unchanged sites', async () => {
  const { createHash } = await import('node:crypto');
  const { computeContentHash, prepareGitHubSyncFiles } = await import('./githubSync.ts');

  const sampleInput = '云流源工坊 CloudStream Incremental Build 测试 12345';
  assert.equal(
    computeContentHash(sampleInput),
    createHash('sha256').update(sampleInput, 'utf8').digest('hex')
  );

  const siteA = {
    ...analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[0].html, SAMPLE_SITE_FIXTURES[0].url, {
      sourceMode: 'sample',
    }),
    internalName: 'AlphaSite',
    version: 1,
  };
  const siteB = {
    ...analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[1].html, SAMPLE_SITE_FIXTURES[1].url, {
      sourceMode: 'sample',
    }),
    internalName: 'BetaSite',
    version: 1,
  };

  // Initial build produces module-hashes.json
  const first = prepareGitHubSyncFiles({
    owner: 'alice',
    repoName: 'my-repo',
    branch: 'main',
    config: baseConfig,
    sites: [siteA, siteB],
    includeKotlinProviders: true,
  });
  assert.deepEqual(first.changedModules, ['AlphaSite', 'BetaSite']);
  assert.deepEqual(first.unchangedModules, []);
  assert.ok(first.moduleHashes);

  const workflowFile = first.files.find((f) => f.path === '.github/workflows/build.yml');
  assert.ok(workflowFile?.content.includes('prev-builds'));
  assert.ok(workflowFile?.content.includes('module-hashes.json'));
  assert.ok(workflowFile?.content.includes('-PonlyModules='));
  assert.ok(workflowFile?.content.includes("steps.plan.outputs.has_changes == 'true'"));

  // Second build: AlphaSite unchanged, BetaSite search URL modified
  const modifiedSiteB = {
    ...siteB,
    searchUrlTemplate: `${siteB.mainUrl}/new-search?q={query}`,
  };
  const second = prepareGitHubSyncFiles({
    owner: 'alice',
    repoName: 'my-repo',
    branch: 'main',
    config: baseConfig,
    sites: [siteA, modifiedSiteB],
    includeKotlinProviders: true,
    existingVersions: { AlphaSite: 4, BetaSite: 2 },
    existingHashes: first.moduleHashes,
  });

  assert.deepEqual(second.unchangedModules, ['AlphaSite']);
  assert.deepEqual(second.changedModules, ['BetaSite']);

  const alphaGradle = second.files.find((f) => f.path === 'AlphaSite/build.gradle.kts');
  const betaGradle = second.files.find((f) => f.path === 'BetaSite/build.gradle.kts');
  // AlphaSite stays at v4; BetaSite bumps from v2 -> v3
  assert.ok(alphaGradle?.content.includes('version = 4'));
  assert.ok(betaGradle?.content.includes('version = 3'));
});

test('syncToGitHubDirect skips committing and avoids queuing duplicate Actions build when remote main matches syncHash', async () => {
  const { prepareGitHubSyncFiles } = await import('./githubSync.ts');
  const site = {
    ...analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[0].html, SAMPLE_SITE_FIXTURES[0].url, {
      sourceMode: 'sample',
    }),
    internalName: 'DemoSiteProvider',
    version: 1,
  };

  // Simulate what Sync #1 pushed to `main` (while Actions is STILL running, so `builds` returns 404)
  const firstPrepared = prepareGitHubSyncFiles({
    owner: 'alice',
    repoName: 'my-repo',
    branch: 'main',
    config: baseConfig,
    sites: [site],
    includeKotlinProviders: true,
  });
  assert.ok(firstPrepared.syncHash);
  assert.equal(firstPrepared.moduleHashes?.syncHash, firstPrepared.syncHash);

  const mainHashesB64 = utf8ToBase64(JSON.stringify(firstPrepared.moduleHashes));
  const mainPluginsB64 = utf8ToBase64(
    JSON.stringify([{ internalName: 'DemoSiteProvider', version: 1 }])
  );

  const writeCalls: { url: string; method: string }[] = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    if (method !== 'GET') {
      writeCalls.push({ url, method });
    }
    if (url.endsWith('/repos/alice/my-repo') && method === 'GET') {
      return new Response(JSON.stringify({ private: false, default_branch: 'main' }), { status: 200 });
    }
    if (url.includes('/contents/module-hashes.json?ref=main')) {
      return new Response(JSON.stringify({ content: mainHashesB64 }), { status: 200 });
    }
    if (url.includes('/contents/plugins.json?ref=main')) {
      return new Response(JSON.stringify({ content: mainPluginsB64 }), { status: 200 });
    }
    // `builds` branch not ready yet (first Actions build is still in progress)
    if (url.includes('ref=builds')) {
      return new Response(null, { status: 404 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  // Sync #2 immediately with identical sites & config -> MUST skip commit completely
  const duplicateResult = await syncToGitHubDirect({
    token: 'ghp_test',
    owner: 'alice',
    repoName: 'my-repo',
    config: baseConfig,
    sites: [site],
    includeKotlinProviders: true,
    fetchImpl: mockFetch,
  });

  assert.equal(duplicateResult.skippedNoChanges, true);
  assert.deepEqual(duplicateResult.syncedFiles, []);
  assert.deepEqual(duplicateResult.changedModules, []);
  assert.deepEqual(duplicateResult.unchangedModules, ['DemoSiteProvider']);
  assert.equal(writeCalls.length, 0);

  // If the site is actually modified, syncHash changes so Sync #3 DOES commit
  const modifiedSite = {
    ...site,
    searchUrlTemplate: `${site.mainUrl}/custom-search?q={query}`,
  };
  const modifiedPrepared = prepareGitHubSyncFiles({
    owner: 'alice',
    repoName: 'my-repo',
    branch: 'main',
    config: baseConfig,
    sites: [modifiedSite],
    includeKotlinProviders: true,
  });
  assert.notEqual(modifiedPrepared.syncHash, firstPrepared.syncHash);
});

test('formatBuildDuration and fetchGitHubBuildStatus report success duration, active step, and failure step', async () => {
  assert.equal(formatBuildDuration(42), '42 秒');
  assert.equal(formatBuildDuration(105), '1 分 45 秒');
  assert.equal(formatBuildDuration(3665), '1 小时 01 分 05 秒');

  const successFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/actions/workflows/build.yml/runs')) {
      return new Response(
        JSON.stringify({
          workflow_runs: [
            {
              id: 901,
              run_number: 14,
              status: 'completed',
              conclusion: 'success',
              html_url: 'https://github.com/alice/my-repo/actions/runs/901',
              created_at: '2026-12-21T10:00:00Z',
              run_started_at: '2026-12-21T10:00:10Z',
              updated_at: '2026-12-21T10:01:52Z',
              head_commit: { message: 'Sync 1 CloudStream provider(s)' },
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const okStatus = await fetchGitHubBuildStatus({
    owner: 'alice',
    repoName: 'my-repo',
    fetchImpl: successFetch,
  });
  assert.equal(okStatus.found, true);
  assert.equal(okStatus.status, 'completed');
  assert.equal(okStatus.conclusion, 'success');
  assert.equal(okStatus.runNumber, 14);
  assert.equal(okStatus.durationSec, 102);

  const failFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/actions/workflows/build.yml/runs')) {
      return new Response(
        JSON.stringify({
          workflow_runs: [
            {
              id: 902,
              run_number: 15,
              status: 'completed',
              conclusion: 'failure',
              html_url: 'https://github.com/alice/my-repo/actions/runs/902',
              created_at: '2026-12-21T10:05:00Z',
              run_started_at: '2026-12-21T10:05:05Z',
              updated_at: '2026-12-21T10:06:15Z',
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.includes('/actions/runs/902/jobs')) {
      return new Response(
        JSON.stringify({
          jobs: [
            {
              steps: [
                { name: 'Checkout repository', status: 'completed', conclusion: 'success' },
                {
                  name: 'Build changed .cs3 plugins and merge plugins.json',
                  status: 'completed',
                  conclusion: 'failure',
                },
              ],
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const failStatus = await fetchGitHubBuildStatus({
    owner: 'alice',
    repoName: 'my-repo',
    token: 'ghp_test',
    fetchImpl: failFetch,
  });
  assert.equal(failStatus.status, 'completed');
  assert.equal(failStatus.conclusion, 'failure');
  assert.equal(failStatus.durationSec, 70);
  assert.equal(failStatus.stepName, 'Build changed .cs3 plugins and merge plugins.json');
});

test('pollGitHubDeviceFlowDirect captures refresh_token and refreshGitHubOAuthToken rotates expiring tokens', async () => {
  assert.equal(isTokenExpiringSoon(undefined), false);
  assert.equal(isTokenExpiringSoon(Date.now() + 60 * 60 * 1000), false);
  assert.equal(isTokenExpiringSoon(Date.now() + 60 * 1000), true);

  const authFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/oauth/access_token')) {
      return new Response(
        JSON.stringify({
          access_token: 'ghu_expiring_access_1',
          expires_in: 28800,
          refresh_token: 'ghr_refresh_1',
          refresh_token_expires_in: 15811200,
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        login: 'carol',
        name: 'Carol',
        avatar_url: 'https://avatars.githubusercontent.com/u/3',
        html_url: 'https://github.com/carol',
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const authorized = await pollGitHubDeviceFlowDirect({
    clientId: 'Iv23testapp',
    deviceCode: 'dev_expiring',
    fetchImpl: authFetch,
  });
  assert.equal(authorized.status, 'authorized');
  if (authorized.status === 'authorized') {
    assert.equal(authorized.refreshToken, 'ghr_refresh_1');
    assert.equal(authorized.expiresIn, 28800);
  }

  const refreshOkFetch = (async () =>
    new Response(
      JSON.stringify({
        access_token: 'ghu_new_access_2',
        expires_in: 28800,
        refresh_token: 'ghr_new_refresh_2',
      }),
      { status: 200 }
    )) as typeof fetch;

  const refreshed = await refreshGitHubOAuthToken({
    clientId: 'Iv23testapp',
    refreshToken: 'ghr_refresh_1',
    fetchImpl: refreshOkFetch,
  });
  assert.equal(refreshed.accessToken, 'ghu_new_access_2');
  assert.equal(refreshed.refreshToken, 'ghr_new_refresh_2');
  assert.equal(refreshed.expiresIn, 28800);

  const refreshBadFetch = (async () =>
    new Response(
      JSON.stringify({
        error: 'bad_refresh_token',
        error_description: 'The refresh token passed is incorrect or expired.',
      }),
      { status: 200 }
    )) as typeof fetch;

  await assert.rejects(
    () =>
      refreshGitHubOAuthToken({
        clientId: 'Iv23testapp',
        refreshToken: 'ghr_expired',
        fetchImpl: refreshBadFetch,
      }),
    (err: unknown) => err instanceof GitHubAuthError && err.status === 401
  );
});




