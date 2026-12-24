import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyFullBackupRestore,
  buildFullBackupPayload,
  parseUnifiedBackupJson,
  serializeFullBackup,
} from './fullBackup';
import { exportSiteMemoryBundle } from './siteMemory';
import type { ExtractedSiteProfile, RepoWorkspace, SiteMemoryRecord } from '../types/cloudstream';

function makeSite(name: string, origin: string, extra?: Partial<ExtractedSiteProfile>): ExtractedSiteProfile {
  return {
    id: `site-${name}`,
    enabled: true,
    sourceMode: 'html',
    name,
    internalName: name.replace(/\W+/g, '') || 'Site',
    mainUrl: origin,
    description: `${name} test`,
    language: 'zh',
    iconUrl: `${origin}/favicon.ico`,
    tvTypes: ['Movie'],
    cmsType: 'Custom',
    searchUrlTemplate: '/search?q={query}',
    selectors: {
      listItem: '.card',
      title: 'h3',
      link: 'a',
      poster: 'img',
      posterAttr: 'src',
      badge: '.badge',
      episodeItem: '.ep a',
      playerIframe: 'iframe',
    },
    categories: [{ name: '电影', path: '/movie', tvType: 'Movie' }],
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: [], playerPattern: '' },
    sampleItems: [],
    matchedCardCount: 1,
    version: 1,
    status: 1,
    warnings: [],
    extractedAt: '2026-12-20T00:00:00.000Z',
    ...extra,
  };
}

function makeWorkspace(
  id: string,
  label: string,
  repoName: string,
  sites: ExtractedSiteProfile[]
): RepoWorkspace {
  return {
    id,
    label,
    category: '综合影视',
    githubRepoName: repoName,
    createdAt: '2026-12-20T00:00:00.000Z',
    config: {
      name: label,
      description: `${label} desc`,
      author: 'tester',
      repositoryUrl: `https://github.com/tester/${repoName}`,
      baseRawUrl: `https://raw.githubusercontent.com/tester/${repoName}/builds`,
      manifestVersion: 1,
      apiVersion: 1,
    },
    sites,
    hostedResult: null,
    githubSyncResult: null,
  };
}

function makeMemory(domain: string, name: string): SiteMemoryRecord {
  return {
    id: `mem-${domain}`,
    domain,
    rootDomain: domain,
    mainUrl: `https://${domain}`,
    name,
    internalName: name,
    description: '',
    language: 'zh',
    iconUrl: '',
    cmsType: 'Custom',
    tvTypes: ['Movie'],
    searchUrlTemplate: '/search?q={query}',
    searchConfig: {
      method: 'GET',
      responseType: 'html',
      verified: true,
      autoCookie: 'cf_clearance=secret-cookie',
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
    summaryText: 'ok',
    firstMemorizedAt: '2026-12-20T00:00:00.000Z',
    lastVerifiedAt: '2026-12-22T00:00:00.000Z',
    successCount: 2,
  };
}

test('buildFullBackupPayload includes ALL non-empty repos, excludes empty repos, and strips ephemeral cookies', () => {
  const ws1 = makeWorkspace('w1', '综合库', 'repo-main', [
    makeSite('Alpha', 'https://alpha.example', {
      searchConfig: { method: 'GET', responseType: 'html', verified: true, autoCookie: 'cf_clearance=abc' },
      playbackVerification: {
        verifiedAt: '2026-12-20T00:00:00.000Z',
        status: 'playable',
        playableCount: 1,
        totalRoutesTested: 1,
        decryptionMethods: ['direct-scan'],
        summaryText: 'ok',
        capturedCookies: 'cf_clearance=xyz',
        routes: [
          {
            serverLabel: 'R1',
            decryptionChain: ['direct-scan'],
            capturedHeaders: { referer: 'https://alpha.example/', cookie: 'secret=1' },
            playable: true,
            statusText: 'ok',
            streamType: 'hls',
            streamUrl: 'https://cdn.example/a.m3u8',
            source: 'http-decrypt',
          },
        ],
      },
    }),
    makeSite('DisabledSite', 'https://disabled.example', { enabled: false }),
  ]);
  const wsEmpty = makeWorkspace('w2', '空仓库', 'repo-empty', []);
  const ws3 = makeWorkspace('w3', '动漫库', 'repo-anime', [makeSite('Beta', 'https://beta.example')]);
  const memories = [makeMemory('alpha.example', 'Alpha')];

  const payload = buildFullBackupPayload({
    workspaces: [ws1, wsEmpty, ws3],
    activeWorkspaceId: 'w3',
    memoryRecords: memories,
  });

  assert.equal(payload.schemaVersion, 2);
  assert.equal(payload.format, 'full-backup');
  assert.equal(payload.summary.repoCount, 2);
  assert.equal(payload.summary.siteCount, 3);
  assert.equal(payload.summary.memoryCount, 1);
  assert.equal(payload.activeWorkspaceGithubRepoName, 'repo-anime');
  assert.deepEqual(
    payload.workspaces.map((w) => w.githubRepoName),
    ['repo-main', 'repo-anime']
  );

  // Verify cookie stripping across both workspaces and memory records
  const serialized = serializeFullBackup(payload);
  assert.equal(serialized.includes('cf_clearance'), false);
  assert.equal(serialized.includes('secret=1'), false);
});

test('parseUnifiedBackupJson round-trips full backup and blocks prototype keys', () => {
  const payload = buildFullBackupPayload({
    workspaces: [
      makeWorkspace('w1', '主库', 'repo-one', [makeSite('One', 'https://one.example')]),
      makeWorkspace('w2', '副库', 'repo-two', [makeSite('Two', 'https://two.example')]),
    ],
    activeWorkspaceId: 'w2',
    memoryRecords: [makeMemory('one.example', 'One')],
  });

  const injected = serializeFullBackup(payload).replace(
    '"format": "full-backup",',
    '"format": "full-backup", "__proto__": { "polluted": true },'
  );
  const parsed = parseUnifiedBackupJson(injected);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.data.kind, 'full-backup');
  if (parsed.data.kind !== 'full-backup') return;
  assert.equal(parsed.data.workspaces.length, 2);
  assert.equal(parsed.data.memoryRecords.length, 1);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('parseUnifiedBackupJson supports legacy memory-only JSON bundle', () => {
  const legacyJson = exportSiteMemoryBundle([makeMemory('legacy.example', 'Legacy')]);
  const parsed = parseUnifiedBackupJson(legacyJson);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.data.kind, 'memory-only');
  if (parsed.data.kind !== 'memory-only') return;
  assert.equal(parsed.data.memoryRecords.length, 1);
  assert.equal(parsed.data.memoryRecords[0].domain, 'legacy.example');
});

test('applyFullBackupRestore handles merge and replace modes accurately', () => {
  const existingWorkspaces = [
    makeWorkspace('w1', '主库', 'repo-one', [makeSite('OldOne', 'https://old.example')]),
  ];
  const existingMemory = [makeMemory('old.example', 'Old')];

  const payload = buildFullBackupPayload({
    workspaces: [
      makeWorkspace('b1', '主库', 'repo-one', [makeSite('NewOne', 'https://new.example')]),
      makeWorkspace('b2', '动漫库', 'repo-anime', [makeSite('Anime', 'https://anime.example')]),
    ],
    activeWorkspaceId: 'b2',
    memoryRecords: [makeMemory('anime.example', 'Anime')],
  });
  const parsed = parseUnifiedBackupJson(serializeFullBackup(payload));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  // Merge keeps old sites + adds new sites + adds new repo + merges memories
  const merged = applyFullBackupRestore({
    workspaces: existingWorkspaces,
    activeWorkspaceId: 'w1',
    memoryRecords: existingMemory,
    parsed: parsed.data,
    mode: 'merge',
  });
  assert.equal(merged.workspaces.length, 2);
  assert.equal(merged.workspaces[0].sites.length, 2);
  assert.equal(merged.workspaces[1].githubRepoName, 'repo-anime');
  assert.equal(merged.memoryRecords.length, 2);
  assert.equal(merged.summary.createdRepoCount, 1);
  assert.equal(merged.summary.mergedRepoCount, 1);

  // Replace swaps workspaces and memories cleanly & respects selection
  const replaced = applyFullBackupRestore({
    workspaces: existingWorkspaces,
    activeWorkspaceId: 'w1',
    memoryRecords: existingMemory,
    parsed: parsed.data,
    mode: 'replace',
    selectedRepoKeys: ['repo-anime'],
    includeMemory: true,
  });
  assert.equal(replaced.workspaces.length, 1);
  assert.equal(replaced.workspaces[0].githubRepoName, 'repo-anime');
  assert.equal(replaced.memoryRecords.length, 1);
  assert.equal(replaced.memoryRecords[0].domain, 'anime.example');
});
