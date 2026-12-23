import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import {
  applyImportedRepoToWorkspaces,
  buildWorkspaceBackupPayload,
  parseRepositoryZip,
} from './repoImporter';
import { createWorkspace, DEFAULT_REPO_CONFIG } from './workspaces';
import type { ExtractedSiteProfile, RepoConfig } from '../types/cloudstream';

function makeSampleSite(overrides: Partial<ExtractedSiteProfile> = {}): ExtractedSiteProfile {
  return {
    id: 'site-1',
    enabled: true,
    sourceMode: 'live',
    name: 'TestFlix',
    internalName: 'TestFlix',
    mainUrl: 'https://testflix.example',
    description: 'Sample test site',
    language: 'zh',
    iconUrl: 'https://testflix.example/favicon.ico',
    tvTypes: ['Movie', 'TvSeries'],
    cmsType: 'MacCMS v10',
    searchUrlTemplate: '/index.php/vod/search.html?wd={query}',
    selectors: {
      listItem: '.vod-item',
      title: 'h3 a',
      link: 'a[href]',
      poster: 'img',
      posterAttr: 'data-src',
      badge: '.remarks',
      episodeItem: '.ep a',
      playerIframe: 'iframe[src]',
    },
    categories: [{ name: '电影', path: '/type/1.html', tvType: 'Movie' }],
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: ['player.example'], playerPattern: '' },
    sampleItems: [],
    matchedCardCount: 12,
    version: 1,
    status: 1,
    warnings: [],
    extractedAt: '2026-12-23T00:00:00.000Z',
    searchConfig: {
      method: 'GET',
      responseType: 'html',
      verified: true,
      verifiedQuery: 'ABC-123',
      verifiedCount: 3,
      autoCookie: 'secret_cookie=123',
    },
    playbackVerification: {
      verifiedAt: '2026-12-23T00:00:00.000Z',
      status: 'playable',
      playableCount: 1,
      totalRoutesTested: 1,
      decryptionMethods: ['hls-direct'],
      capturedCookies: 'cf_clearance=secret',
      summaryText: '实测可播',
      routes: [
        {
          serverLabel: 'HD',
          streamUrl: 'https://cdn.example/video.m3u8',
          streamType: 'hls',
          decryptionChain: ['direct'],
          capturedHeaders: { referer: 'https://testflix.example/', cookie: 'temp=abc' },
          playable: true,
          statusText: 'OK',
          source: 'http-decrypt',
        },
      ],
    },
    ...overrides,
  };
}

test('parses lossless workspace-backup.json and strips ephemeral cookies', async () => {
  const config: RepoConfig = {
    ...DEFAULT_REPO_CONFIG,
    name: '我的精选库',
    author: 'alice',
    repositoryUrl: 'https://github.com/alice/my-repo',
    baseRawUrl: 'https://raw.githubusercontent.com/alice/my-repo/builds',
  };
  const backup = buildWorkspaceBackupPayload({
    label: '精选库',
    category: '动漫番剧',
    githubRepoName: 'my-repo',
    config,
    sites: [makeSampleSite()],
  });

  // Ensure backup payload stripped cookies before zipping
  assert.equal(backup.workspace.sites[0].searchConfig?.autoCookie, undefined);
  assert.equal(backup.workspace.sites[0].playbackVerification?.capturedCookies, undefined);
  assert.equal(
    backup.workspace.sites[0].playbackVerification?.routes[0].capturedHeaders.cookie,
    undefined
  );

  const zip = new JSZip();
  zip.file('workspace-backup.json', JSON.stringify(backup));
  const buffer = await zip.generateAsync({ type: 'uint8array' });

  const parsed = await parseRepositoryZip(buffer);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.data.sourceFormat, 'backup');
  assert.equal(parsed.data.label, '精选库');
  assert.equal(parsed.data.category, '动漫番剧');
  assert.equal(parsed.data.githubRepoName, 'my-repo');
  assert.equal(parsed.data.sites.length, 1);
  assert.equal(parsed.data.sites[0].mainUrl, 'https://testflix.example');
  assert.equal(parsed.data.sites[0].searchConfig?.verified, true);
});

test('parses legacy exported ZIP containing repo.json, plugins.json and sources.json', async () => {
  const zip = new JSZip();
  zip.file(
    'exported-folder/repo.json',
    JSON.stringify({
      name: '旧版导出的仓库',
      description: 'Legacy desc',
      manifestVersion: 1,
      pluginLists: ['https://raw.githubusercontent.com/bob/legacy-repo/builds/plugins.json'],
    })
  );
  zip.file(
    'exported-folder/plugins.json',
    JSON.stringify([
      {
        internalName: 'OldSite',
        name: '老站',
        description: '老站描述',
        language: 'zh',
        authors: ['bob'],
        repositoryUrl: 'https://github.com/bob/legacy-repo',
        iconUrl: 'https://old.example/icon.png',
        tvTypes: ['Movie'],
        version: 2,
        status: 1,
      },
    ])
  );
  zip.file(
    'exported-folder/sources.json',
    JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-12-01T00:00:00.000Z',
      repository: { name: '旧版导出的仓库', description: 'Legacy desc', author: 'bob' },
      sources: [
        {
          name: '老站',
          internalName: 'OldSite',
          mainUrl: 'https://old.example',
          language: 'zh',
          cmsType: 'DooPlay',
          tvTypes: ['Movie'],
          searchUrlTemplate: '/?s={query}',
          categories: [{ name: '最新', path: '/', tvType: 'Movie' }],
          selectors: {
            listItem: 'article',
            title: 'h3',
            link: 'a',
            poster: 'img',
            posterAttr: 'src',
            badge: '.tag',
            episodeItem: '.ep a',
            playerIframe: 'iframe',
          },
          streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: [], playerPattern: '' },
          verifiedPlayable: true,
          playbackSummary: '已实测可播',
          searchConfig: { method: 'GET', responseType: 'html', verified: true },
        },
        {
          name: '恶意站',
          internalName: 'Evil',
          mainUrl: 'javascript:alert(1)',
          language: 'zh',
          cmsType: 'Unknown',
          tvTypes: ['Movie'],
          searchUrlTemplate: '/s',
          categories: [],
          selectors: {
            listItem: '',
            title: '',
            link: '',
            poster: '',
            posterAttr: 'src',
            badge: '',
            episodeItem: '',
            playerIframe: '',
          },
          streamHints: { hasM3u8: false, hasMp4: false, iframeHosts: [], playerPattern: '' },
        },
      ],
    })
  );

  const buffer = await zip.generateAsync({ type: 'uint8array' });
  const parsed = await parseRepositoryZip(buffer);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.data.sourceFormat, 'legacy');
  assert.equal(parsed.data.config.name, '旧版导出的仓库');
  assert.equal(parsed.data.config.author, 'bob');
  assert.equal(parsed.data.githubRepoName, 'legacy-repo');
  assert.equal(parsed.data.sites.length, 1); // javascript: URL rejected
  assert.equal(parsed.data.sites[0].mainUrl, 'https://old.example');
  assert.equal(parsed.data.sites[0].playbackVerification?.status, 'playable');
  assert.equal(parsed.data.sites[0].searchConfig?.verified, true);
});

test('applyImportedRepoToWorkspaces handles new, merge and replace modes safely', async () => {
  const existingWs = createWorkspace({
    label: '默认库',
    category: '综合影视',
    githubRepoName: 'default-repo',
    existingWorkspaces: [],
  });
  existingWs.sites = [makeSampleSite({ mainUrl: 'https://keep.example', name: '保留站', internalName: 'KeepSite' })];

  const zip = new JSZip();
  zip.file(
    'workspace-backup.json',
    JSON.stringify(
      buildWorkspaceBackupPayload({
        label: '导入库',
        category: '综合影视',
        githubRepoName: 'default-repo',
        config: DEFAULT_REPO_CONFIG,
        sites: [makeSampleSite({ mainUrl: 'https://new.example', name: '新站', internalName: 'NewSite' })],
      })
    )
  );
  const parsed = await parseRepositoryZip(await zip.generateAsync({ type: 'uint8array' }));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  // New mode deduplicates repo name
  const newRes = applyImportedRepoToWorkspaces({
    workspaces: [existingWs],
    activeWorkspaceId: existingWs.id,
    imported: parsed.data,
    mode: 'new',
  });
  assert.equal(newRes.workspaces.length, 2);
  assert.notEqual(newRes.workspaces[1].githubRepoName, 'default-repo');

  // Merge mode keeps existing site and adds new site
  const mergeRes = applyImportedRepoToWorkspaces({
    workspaces: [existingWs],
    activeWorkspaceId: existingWs.id,
    imported: parsed.data,
    mode: 'merge',
  });
  assert.equal(mergeRes.workspaces[0].sites.length, 2);

  // Replace mode overwrites sites
  const replaceRes = applyImportedRepoToWorkspaces({
    workspaces: [existingWs],
    activeWorkspaceId: existingWs.id,
    imported: parsed.data,
    mode: 'replace',
  });
  assert.equal(replaceRes.workspaces[0].sites.length, 1);
  assert.equal(replaceRes.workspaces[0].sites[0].mainUrl, 'https://new.example');
});

test('rejects invalid non-zip data', async () => {
  const result = await parseRepositoryZip(new TextEncoder().encode('not a zip file'));
  assert.equal(result.ok, false);
});
