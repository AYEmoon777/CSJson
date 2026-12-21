import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LEGACY_STORAGE_CONFIG_KEY,
  LEGACY_STORAGE_REPO_NAME_KEY,
  LEGACY_STORAGE_SITES_KEY,
  createWorkspace,
  loadInitialWorkspaces,
  saveWorkspaces,
  suggestGithubRepoName,
  transferSiteBetweenWorkspaces,
} from './workspaces.ts';
import { analyzeHtmlDocument } from './extractor.ts';
import { SAMPLE_SITE_FIXTURES } from './sampleFixtures.ts';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

test('loadInitialWorkspaces migrates legacy single-repo storage without losing sites or repo name', () => {
  const store = createMemoryStorage();
  const sampleSite = analyzeHtmlDocument(
    SAMPLE_SITE_FIXTURES[0].html,
    SAMPLE_SITE_FIXTURES[0].url,
    { sourceMode: 'sample' }
  );
  store.setItem(LEGACY_STORAGE_SITES_KEY, JSON.stringify([sampleSite]));
  store.setItem(
    LEGACY_STORAGE_CONFIG_KEY,
    JSON.stringify({ name: '老仓库', author: 'alice' })
  );
  store.setItem(LEGACY_STORAGE_REPO_NAME_KEY, 'my-legacy-cs-repo');

  const loaded = loadInitialWorkspaces(store);
  assert.equal(loaded.workspaces.length, 1);
  assert.equal(loaded.workspaces[0].label, '老仓库');
  assert.equal(loaded.workspaces[0].githubRepoName, 'my-legacy-cs-repo');
  assert.equal(loaded.workspaces[0].sites.length, 1);
  assert.equal(loaded.workspaces[0].sites[0].mainUrl, sampleSite.mainUrl);
});

test('suggestGithubRepoName maps categories to clean ASCII slugs and deduplicates', () => {
  assert.equal(suggestGithubRepoName('动漫番剧库', '动漫番剧', []), 'cloudstream-anime-repo');
  assert.equal(
    suggestGithubRepoName('动漫二库', '动漫番剧', ['cloudstream-anime-repo']),
    'cloudstream-anime-repo-2'
  );
  assert.equal(suggestGithubRepoName('海外成人专库', '海外/成人', []), 'cloudstream-adult-repo');
  assert.equal(suggestGithubRepoName('My SciFi', '自定义', []), 'cloudstream-my-scifi-repo');
});

test('saveWorkspaces persists multiple categorized repos and transferSiteBetweenWorkspaces moves/copies cleanly', () => {
  const store = createMemoryStorage();
  const wsMain = createWorkspace({
    label: '综合影视库',
    category: '综合影视',
    githubRepoName: 'cloudstream-custom-repo',
    author: 'alice',
  });
  const wsAnime = createWorkspace({
    label: '动漫番剧库',
    category: '动漫番剧',
    githubRepoName: 'cloudstream-anime-repo',
    author: 'alice',
    existingWorkspaces: [wsMain],
  });

  const site = analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[0].html, SAMPLE_SITE_FIXTURES[0].url, {
    sourceMode: 'sample',
  });
  wsMain.sites = [site];

  // Move site from wsMain -> wsAnime
  const moved = transferSiteBetweenWorkspaces({
    workspaces: [wsMain, wsAnime],
    fromWorkspaceId: wsMain.id,
    toWorkspaceId: wsAnime.id,
    siteId: site.id,
    mode: 'move',
  });
  assert.equal(moved.transferredSiteName, site.name);
  assert.equal(moved.workspaces[0].sites.length, 0);
  assert.equal(moved.workspaces[1].sites.length, 1);

  // Copy back from wsAnime -> wsMain
  const copied = transferSiteBetweenWorkspaces({
    workspaces: moved.workspaces,
    fromWorkspaceId: wsAnime.id,
    toWorkspaceId: wsMain.id,
    siteId: site.id,
    mode: 'copy',
  });
  assert.equal(copied.workspaces[0].sites.length, 1);
  assert.equal(copied.workspaces[1].sites.length, 1);
  assert.notEqual(copied.workspaces[0].sites[0].id, copied.workspaces[1].sites[0].id);

  // Persist & reload
  saveWorkspaces(copied.workspaces, wsAnime.id, store);
  const reloaded = loadInitialWorkspaces(store);
  assert.equal(reloaded.workspaces.length, 2);
  assert.equal(reloaded.activeId, wsAnime.id);
  assert.equal(reloaded.workspaces[1].githubRepoName, 'cloudstream-anime-repo');
});
