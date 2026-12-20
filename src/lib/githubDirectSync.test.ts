import assert from 'node:assert/strict';
import test from 'node:test';
import {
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
