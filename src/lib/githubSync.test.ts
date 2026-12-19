import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeHtmlDocument } from './extractor.ts';
import {
  buildGitHubRawUrls,
  prepareGitHubSyncFiles,
  validateGitHubRepoName,
} from './githubSync.ts';
import { SAMPLE_SITE_FIXTURES } from './sampleFixtures.ts';
import type { RepoConfig } from '../types/cloudstream.ts';

const baseConfig: RepoConfig = {
  name: '测试公开影视仓库',
  description: '自动同步到 GitHub 的 CloudStream 仓库',
  author: 'StreamForge',
  repositoryUrl: 'https://github.com/your-username/cloudstream-custom-repo',
  baseRawUrl: 'https://raw.githubusercontent.com/your-username/cloudstream-custom-repo/builds',
  manifestVersion: 1,
  apiVersion: 1,
};

test('validateGitHubRepoName accepts clean names and rejects unsafe paths', () => {
  assert.deepEqual(validateGitHubRepoName('cloudstream-custom-repo'), {
    ok: true,
    repoName: 'cloudstream-custom-repo',
  });
  assert.deepEqual(validateGitHubRepoName(' my_repo.v2 '), {
    ok: true,
    repoName: 'my_repo.v2',
  });

  assert.equal(validateGitHubRepoName('').ok, false);
  assert.equal(validateGitHubRepoName('../escape').ok, false);
  assert.equal(validateGitHubRepoName('foo/bar').ok, false);
  assert.equal(validateGitHubRepoName('.hidden').ok, false);
  assert.equal(validateGitHubRepoName('demo.git').ok, false);
  assert.equal(validateGitHubRepoName('中文仓库').ok, false);
});

test('buildGitHubRawUrls generates exact builds-branch plugins URL and CloudStream deep link', () => {
  const urls = buildGitHubRawUrls('alice', 'my-cs-repo', 'main', true);
  assert.equal(urls.repoUrl, 'https://github.com/alice/my-cs-repo');
  assert.equal(urls.actionsUrl, 'https://github.com/alice/my-cs-repo/actions');
  assert.equal(
    urls.repoJsonUrl,
    'https://raw.githubusercontent.com/alice/my-cs-repo/main/repo.json'
  );
  assert.equal(
    urls.pluginsJsonUrl,
    'https://raw.githubusercontent.com/alice/my-cs-repo/builds/plugins.json'
  );
  assert.equal(
    urls.sourcesJsonUrl,
    'https://raw.githubusercontent.com/alice/my-cs-repo/main/sources.json'
  );
  assert.equal(
    urls.deepLink,
    'cloudstreamrepo://https://raw.githubusercontent.com/alice/my-cs-repo/main/repo.json'
  );
});

test('prepareGitHubSyncFiles generates complete official CloudStream 3 Gradle project for .cs3 auto-build', () => {
  const fixture = SAMPLE_SITE_FIXTURES[0];
  const site = analyzeHtmlDocument(fixture.html, fixture.url, { sourceMode: 'sample' });

  const prepared = prepareGitHubSyncFiles({
    owner: 'octocat',
    repoName: 'cs-sources',
    branch: 'main',
    config: baseConfig,
    sites: [site],
    includeKotlinProviders: true,
  });

  const byPath = new Map(prepared.files.map((f) => [f.path, f.content]));
  assert.ok(byPath.has('repo.json'));
  assert.ok(byPath.has('plugins.json'));
  assert.ok(byPath.has('sources.json'));
  assert.ok(byPath.has('README.md'));
  assert.ok(byPath.has('settings.gradle.kts'));
  assert.ok(byPath.has('build.gradle.kts'));
  assert.ok(byPath.has('gradle.properties'));
  assert.ok(byPath.has('.github/workflows/build.yml'));

  const workflow = byPath.get('.github/workflows/build.yml')!;
  assert.ok(workflow.includes('gradle make makePluginsJson'));
  assert.ok(workflow.includes('platforms;android-35'));
  assert.ok(workflow.includes('peaceiris/actions-gh-pages@v4'));

  const repoJson = JSON.parse(byPath.get('repo.json')!);
  assert.deepEqual(repoJson.pluginLists, [
    'https://raw.githubusercontent.com/octocat/cs-sources/builds/plugins.json',
  ]);

  const pluginsJson = JSON.parse(byPath.get('plugins.json')!);
  assert.equal(pluginsJson.length, 1);
  assert.equal(pluginsJson[0].repositoryUrl, 'https://github.com/octocat/cs-sources');
  assert.ok(
    pluginsJson[0].url.startsWith('https://raw.githubusercontent.com/octocat/cs-sources/builds/')
  );
  assert.deepEqual(pluginsJson[0].authors, ['octocat']);

  // Verify root-level module structure with @CloudstreamPlugin & AndroidManifest.xml
  const internalName = pluginsJson[0].internalName;
  const pkgSlug = internalName.toLowerCase();
  assert.ok(byPath.has(`${internalName}/build.gradle.kts`));
  assert.ok(byPath.has(`${internalName}/src/main/AndroidManifest.xml`));
  assert.ok(
    byPath.has(`${internalName}/src/main/kotlin/com/cloudstream/custom/${pkgSlug}/${internalName}.kt`)
  );
  const pluginEntryPath = `${internalName}/src/main/kotlin/com/cloudstream/custom/${pkgSlug}/${internalName}Plugin.kt`;
  assert.ok(byPath.has(pluginEntryPath));
  assert.ok(byPath.get(pluginEntryPath)!.includes('@CloudstreamPlugin'));
  assert.ok(byPath.get(pluginEntryPath)!.includes(`registerMainAPI(${internalName}())`));
});
