import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLOUD_SYNC_PATHS,
  applyCloudSyncPull,
  buildCloudSyncFiles,
  computeCloudSyncDataHash,
  inspectCloudSyncOnGitHubDirect,
  pullCloudSyncFromGitHubDirect,
  pushCloudSyncToGitHubDirect,
} from './githubCloudSync.ts';
import { base64ToUtf8, utf8ToBase64 } from './githubDirectSync.ts';
import { analyzeHtmlDocument } from './extractor.ts';
import { SAMPLE_SITE_FIXTURES } from './sampleFixtures.ts';
import { buildFullBackupPayload } from './fullBackup.ts';
import type { RepoWorkspace, SiteMemoryRecord } from '../types/cloudstream.ts';
import type { WatchHistoryItem } from './watchHistory.ts';

function makeSampleWorkspace(
  id: string,
  label: string,
  githubRepoName: string,
  siteFixtureIdx = 0
): RepoWorkspace {
  const fixture = SAMPLE_SITE_FIXTURES[siteFixtureIdx] || SAMPLE_SITE_FIXTURES[0];
  const site = analyzeHtmlDocument(fixture.html, fixture.url, { sourceMode: 'sample' });
  return {
    id,
    label,
    category: '综合影视',
    githubRepoName,
    createdAt: '2026-12-20T08:00:00.000Z',
    config: {
      name: label,
      description: '云同步测试仓库描述',
      author: 'StreamForge',
      repositoryUrl: `https://github.com/alice/${githubRepoName}`,
      baseRawUrl: `https://raw.githubusercontent.com/alice/${githubRepoName}/builds`,
      manifestVersion: 1,
      apiVersion: 1,
    },
    sites: [
      {
        ...site,
        searchConfig: {
          method: 'GET',
          responseType: 'html',
          verified: true,
          autoCookie: 'cf_clearance=secret_ephemeral_token; session=123',
        },
      },
    ],
    hostedResult: null,
    githubSyncResult: null,
  };
}

function makeSampleMemory(domain: string, name: string): SiteMemoryRecord {
  return {
    id: `mem-${domain}`,
    domain,
    rootDomain: domain,
    mainUrl: `https://${domain}`,
    name,
    internalName: name.replace(/\W+/g, '') || 'MemSite',
    description: '测试备注（中文）',
    language: 'zh',
    iconUrl: '',
    cmsType: 'Custom',
    tvTypes: ['Movie'],
    searchUrlTemplate: '/search?q={query}',
    searchConfig: {
      method: 'GET',
      responseType: 'html',
      verified: true,
      autoCookie: 'cf_clearance=secret-memory-cookie',
    },
    selectors: {
      listItem: '.card',
      title: 'h3',
      link: 'a',
      poster: 'img',
      posterAttr: 'src',
      badge: '',
      episodeItem: '',
      playerIframe: 'iframe',
    },
    categories: [],
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: [], playerPattern: '' },
    decryptionMethods: ['direct-scan'],
    solutionSummary: 'direct-scan',
    playableCount: 1,
    totalRoutesTested: 1,
    searchVerified: true,
    playbackVerified: true,
    ignoredStreamHosts: ['dmm.co.jp'],
    summaryText: 'ok',
    firstMemorizedAt: '2026-12-20T00:00:00.000Z',
    lastVerifiedAt: '2026-12-22T10:00:00.000Z',
    successCount: 2,
  };
}

function makeSampleHistory(domain: string, title: string, posSec: number): WatchHistoryItem {
  return {
    id: `https://${domain}/watch/${posSec}`,
    title,
    siteName: domain,
    siteUrl: `https://${domain}`,
    pageUrl: `https://${domain}/watch/${posSec}`,
    streamUrl: `https://cdn.${domain}/video.m3u8?token=ephemeral`,
    streamType: 'hls',
    posterUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    currentTimeSeconds: posSec,
    durationSeconds: 3600,
    progressRatio: posSec / 3600,
    completed: false,
    watchCount: 1,
    firstWatchedAt: '2026-12-22T12:00:00.000Z',
    lastWatchedAt: '2026-12-23T12:00:00.000Z',
    tags: ['收藏', '高画质'],
  };
}

test('base64ToUtf8 and utf8ToBase64 round-trip Chinese text, emojis, and multiline GitHub base64', () => {
  const text = '云流源工坊 ☁️ 多端同步测试：仓库/站点/记忆库/历史记录！';
  const encoded = utf8ToBase64(text);
  // GitHub Contents API wraps base64 lines with \n every 60 chars
  const wrapped = encoded.replace(/(.{20})/g, '$1\n');
  assert.equal(base64ToUtf8(wrapped), text);
});

test('buildCloudSyncFiles outputs all 5 clean files, strips ephemeral secrets/images, and computes stable hash', () => {
  const ws = makeSampleWorkspace('ws-1', '测试仓库', 'my-ext-repo', 0);
  const mem = makeSampleMemory('demo.example.com', 'DemoSite');
  const hist = makeSampleHistory('demo.example.com', '中文字幕测试视频', 420);

  const builtA = buildCloudSyncFiles({
    workspaces: [ws],
    activeWorkspaceId: ws.id,
    memoryRecords: [mem],
    watchHistory: [hist],
    tagColorMap: { 收藏: 2 },
    deviceLabel: 'Android 设备',
    syncedAt: '2026-12-25T10:00:00.000Z',
  });

  const paths = builtA.files.map((f) => f.path).sort();
  assert.deepEqual(
    paths,
    [
      CLOUD_SYNC_PATHS.manifest,
      CLOUD_SYNC_PATHS.workspaces,
      CLOUD_SYNC_PATHS.memory,
      CLOUD_SYNC_PATHS.watchHistory,
      CLOUD_SYNC_PATHS.readme,
    ].sort()
  );

  // Ephemeral anti-bot cookies and base64 poster / volatile stream URLs should NOT be pushed
  const workspacesText = builtA.files.find((f) => f.path === CLOUD_SYNC_PATHS.workspaces)?.content || '';
  assert.equal(workspacesText.includes('cf_clearance'), false);
  const memoryText = builtA.files.find((f) => f.path === CLOUD_SYNC_PATHS.memory)?.content || '';
  assert.equal(memoryText.includes('cf_clearance'), false);
  const historyText = builtA.files.find((f) => f.path === CLOUD_SYNC_PATHS.watchHistory)?.content || '';
  assert.equal(historyText.includes('data:image/jpeg;base64'), false);
  assert.equal(historyText.includes('token=ephemeral'), false);
  assert.equal(historyText.includes('中文字幕测试视频'), true);

  // Same logical data at a different timestamp must produce the exact same dataHash
  const builtB = buildCloudSyncFiles({
    workspaces: [ws],
    activeWorkspaceId: ws.id,
    memoryRecords: [mem],
    watchHistory: [hist],
    tagColorMap: { 收藏: 2 },
    deviceLabel: 'Windows 浏览器',
    syncedAt: '2026-12-26T18:30:00.000Z',
  });
  assert.equal(builtA.manifest.dataHash, builtB.manifest.dataHash);

  const backupPayload = buildFullBackupPayload({
    workspaces: [ws],
    activeWorkspaceId: ws.id,
    memoryRecords: [],
  });
  assert.equal(
    computeCloudSyncDataHash({
      workspaces: backupPayload.workspaces,
      memoryRecords: [mem],
      watchHistory: [hist],
      tagColorMap: { 收藏: 2 },
    }),
    builtA.manifest.dataHash
  );
});

test('push, inspect, duplicate-skip, and pull (including >1MB blob fallback) work end-to-end', async () => {
  const repoFiles = new Map<string, string>();
  const blobs = new Map<string, string>();
  let repoCreated = false;
  let repoIsPrivate = true;
  let commitCount = 0;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';

    // Repo lookup
    if (url.endsWith('/repos/alice/cloudstream-forge-sync') && method === 'GET') {
      if (!repoCreated) return new Response(null, { status: 404 });
      return new Response(
        JSON.stringify({ private: repoIsPrivate, default_branch: 'main' }),
        { status: 200 }
      );
    }

    // Auto-create private repo
    if (url.endsWith('/user/repos') && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as { private?: boolean };
      repoCreated = true;
      repoIsPrivate = Boolean(body.private);
      return new Response(
        JSON.stringify({ private: repoIsPrivate, default_branch: 'main' }),
        { status: 201 }
      );
    }

    if (url.includes('/branches/main') && method === 'GET') {
      return new Response(JSON.stringify({ name: 'main' }), { status: 200 });
    }

    // Atomic Git Data commit endpoints
    if (url.includes('/git/ref/heads/main') && method === 'GET') {
      return new Response(JSON.stringify({ object: { sha: `head-${commitCount}` } }), { status: 200 });
    }
    if (url.includes('/git/commits/head-') && method === 'GET') {
      return new Response(JSON.stringify({ tree: { sha: `tree-${commitCount}` } }), { status: 200 });
    }
    if (url.endsWith('/git/trees') && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as {
        tree: Array<{ path: string; content: string }>;
      };
      for (const item of body.tree) {
        repoFiles.set(item.path, item.content);
        blobs.set(`sha-${item.path}`, utf8ToBase64(item.content));
      }
      return new Response(JSON.stringify({ sha: `tree-${commitCount + 1}` }), { status: 200 });
    }
    if (url.endsWith('/git/commits') && method === 'POST') {
      commitCount += 1;
      return new Response(JSON.stringify({ sha: `head-${commitCount}` }), { status: 200 });
    }
    if (url.includes('/git/refs/heads/main') && method === 'PATCH') {
      return new Response(JSON.stringify({ object: { sha: `head-${commitCount}` } }), { status: 200 });
    }

    // Contents GET (simulate >1MB omitted inline content for watch-history.json so Blob fallback is exercised!)
    const contentsMatch = url.match(/\/contents\/([^?]+)/);
    if (contentsMatch && method === 'GET') {
      const filePath = decodeURIComponent(contentsMatch[1]);
      const raw = repoFiles.get(filePath);
      if (!raw) return new Response(null, { status: 404 });
      if (filePath === CLOUD_SYNC_PATHS.watchHistory) {
        return new Response(
          JSON.stringify({
            sha: `sha-${filePath}`,
            encoding: 'none',
            content: '',
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          sha: `sha-${filePath}`,
          encoding: 'base64',
          content: utf8ToBase64(raw),
        }),
        { status: 200 }
      );
    }

    // Git Blobs GET fallback
    const blobMatch = url.match(/\/git\/blobs\/([^?]+)/);
    if (blobMatch && method === 'GET') {
      const sha = decodeURIComponent(blobMatch[1]);
      const b64 = blobs.get(sha);
      if (!b64) return new Response(null, { status: 404 });
      return new Response(JSON.stringify({ encoding: 'base64', content: b64 }), { status: 200 });
    }

    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const ws1 = makeSampleWorkspace('ws-1', '动漫专库', 'anime-repo', 0);
  const mem1 = makeSampleMemory('site-a.example', 'SiteA');
  const hist1 = makeSampleHistory('site-a.example', '第 1 集 中文标题', 615);

  // 1) First push auto-creates private repo and commits atomically
  const push1 = await pushCloudSyncToGitHubDirect({
    token: 'ghp_test_token_1234567890',
    owner: 'alice',
    repoName: 'cloudstream-forge-sync',
    isPrivate: true,
    workspaces: [ws1],
    activeWorkspaceId: ws1.id,
    memoryRecords: [mem1],
    watchHistory: [hist1],
    tagColorMap: { 收藏: 4 },
    deviceLabel: 'Android 设备',
    fetchImpl: mockFetch,
  });
  assert.equal(push1.createdNewRepo, true);
  assert.equal(push1.isPrivate, true);
  assert.equal(push1.skippedNoChanges, false);
  assert.equal(push1.counts.repoCount, 1);
  assert.equal(push1.counts.siteCount, 1);
  assert.equal(push1.counts.memoryCount, 1);
  assert.equal(push1.counts.historyCount, 1);
  assert.equal(commitCount, 1);

  // 2) Second identical push skips duplicate commit via dataHash match
  const push2 = await pushCloudSyncToGitHubDirect({
    token: 'ghp_test_token_1234567890',
    owner: 'alice',
    repoName: 'cloudstream-forge-sync',
    isPrivate: true,
    workspaces: [ws1],
    activeWorkspaceId: ws1.id,
    memoryRecords: [mem1],
    watchHistory: [hist1],
    tagColorMap: { 收藏: 4 },
    deviceLabel: 'Android 设备',
    fetchImpl: mockFetch,
  });
  assert.equal(push2.skippedNoChanges, true);
  assert.equal(commitCount, 1);

  // 3) Inspect reports accurate remote counts and hash
  const inspected = await inspectCloudSyncOnGitHubDirect({
    token: 'ghp_test_token_1234567890',
    owner: 'alice',
    repoName: 'cloudstream-forge-sync',
    fetchImpl: mockFetch,
  });
  assert.equal(inspected.exists, true);
  assert.equal(inspected.hasManifest, true);
  assert.equal(inspected.isPrivate, true);
  assert.equal(inspected.dataHash, push1.dataHash);
  assert.deepEqual(inspected.counts, push1.counts);

  // 4) Pull restores all 4 sections cleanly (including blob-fallback watch-history.json)
  const pulled = await pullCloudSyncFromGitHubDirect({
    token: 'ghp_test_token_1234567890',
    owner: 'alice',
    repoName: 'cloudstream-forge-sync',
    fetchImpl: mockFetch,
  });
  assert.equal(pulled.workspaces.length, 1);
  assert.equal(pulled.workspaces[0].githubRepoName, 'anime-repo');
  assert.equal(pulled.memoryRecords.length, 1);
  assert.equal(pulled.memoryRecords[0].domain, 'site-a.example');
  assert.equal(pulled.watchHistory.length, 1);
  assert.equal(pulled.watchHistory[0].title, '第 1 集 中文标题');
  assert.equal(pulled.watchHistory[0].currentTimeSeconds, 615);
  assert.deepEqual(pulled.tagColorMap, { 收藏: 4 });

  // 5) applyCloudSyncPull in 'merge' mode preserves local-only items while adding pulled items
  const localWs = makeSampleWorkspace('ws-local', '本地独有库', 'local-only-repo', 1);
  const localMem = makeSampleMemory('local-only.example', 'LocalOnly');
  const localHist = makeSampleHistory('local-only.example', '本地独有记录', 120);

  const merged = applyCloudSyncPull({
    localWorkspaces: [localWs],
    localActiveWorkspaceId: localWs.id,
    localMemoryRecords: [localMem],
    localWatchHistory: [localHist],
    localTagColorMap: { 待看: 1 },
    pulled,
    mode: 'merge',
  });
  assert.equal(merged.workspaces.length, 2);
  assert.equal(merged.memoryRecords.length, 2);
  assert.equal(merged.watchHistory.length, 2);
  assert.deepEqual(merged.tagColorMap, { 收藏: 4, 待看: 1 });

  // 6) applyCloudSyncPull in 'replace' mode replaces with pulled snapshot
  const replaced = applyCloudSyncPull({
    localWorkspaces: [localWs],
    localActiveWorkspaceId: localWs.id,
    localMemoryRecords: [localMem],
    localWatchHistory: [localHist],
    localTagColorMap: { 待看: 1 },
    pulled,
    mode: 'replace',
  });
  assert.equal(replaced.workspaces.length, 1);
  assert.equal(replaced.workspaces[0].githubRepoName, 'anime-repo');
  assert.equal(replaced.memoryRecords.length, 1);
  assert.equal(replaced.memoryRecords[0].domain, 'site-a.example');
  assert.equal(replaced.watchHistory.length, 1);
  assert.equal(replaced.watchHistory[0].title, '第 1 集 中文标题');
  assert.deepEqual(replaced.tagColorMap, { 收藏: 4 });
});
