import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCloudStreamDeepLink,
  buildPluginsJson,
  buildRepoJson,
  buildSourcesJson,
  generateApkGitHubWorkflow,
  generateKotlinProvider,
  sanitizeInternalName,
  validateCloudStreamRepo,
} from './cloudstream';
import { analyzeHtmlDocument } from './extractor';
import { SAMPLE_SITE_FIXTURES } from './sampleFixtures';
import type { RepoConfig } from '../types/cloudstream';

const baseConfig: RepoConfig = {
  name: '我的云流影视库',
  description: '自动提取的多站点 CloudStream 仓库',
  author: 'Alex',
  repositoryUrl: 'https://github.com/alex/cloudstream-repo',
  baseRawUrl: 'https://raw.githubusercontent.com/alex/cloudstream-repo/builds',
  manifestVersion: 1,
  apiVersion: 1,
};

test('sanitizeInternalName creates valid ASCII PascalCase identifiers', () => {
  assert.equal(sanitizeInternalName('nordic-film archive'), 'NordicFilmArchive');
  assert.equal(sanitizeInternalName('星辰影院', 'cinehub-demo'), 'CinehubDemo');
});

test('buildRepoJson and buildPluginsJson adhere to CloudStream 3 schema and deduplicate internalName', () => {
  const s1 = analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[0].html, SAMPLE_SITE_FIXTURES[0].url);
  const s2 = { ...s1, id: 'dup_site', name: '星辰影院镜像' };
  const repo = buildRepoJson(baseConfig);
  const plugins = buildPluginsJson(baseConfig, [s1, s2]);

  assert.equal(repo.manifestVersion, 1);
  assert.deepEqual(repo.pluginLists, [
    'https://raw.githubusercontent.com/alex/cloudstream-repo/builds/plugins.json',
  ]);
  assert.equal(plugins.length, 2);
  assert.notEqual(plugins[0].internalName, plugins[1].internalName);
  assert.equal(plugins[0].apiVersion, 1);
  assert.ok(plugins[0].url.endsWith('.cs3'));

  const issues = validateCloudStreamRepo(baseConfig, [s1, s2], repo, plugins);
  const errors = issues.filter((i) => i.severity === 'error');
  assert.equal(errors.length, 0);
});

test('buildSourcesJson and generateKotlinProvider include extracted selectors and deep link formatting', () => {
  const s1 = analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[0].html, SAMPLE_SITE_FIXTURES[0].url);
  const sources = buildSourcesJson(baseConfig, [s1]);
  assert.equal(sources.sources.length, 1);
  assert.equal(sources.sources[0].selectors.listItem, '.module-item');

  const kotlin = generateKotlinProvider(s1, baseConfig);
  assert.ok(kotlin.includes('class '));
  assert.ok(kotlin.includes(': MainAPI()'));
  assert.ok(kotlin.includes('.module-item'));
  assert.ok(kotlin.includes('/index.php/vod/search.html?wd={query}'));

  assert.equal(
    buildCloudStreamDeepLink('https://myhost.app/api/hosted/abc/repo.json'),
    'cloudstreamrepo://https://myhost.app/api/hosted/abc/repo.json'
  );
});

test('APK GitHub Actions workflow exists and contains Capacitor + Gradle APK build steps', () => {
  const workflowPath = path.resolve(process.cwd(), '.github/workflows/build-apk.yml');
  assert.equal(fs.existsSync(workflowPath), true);

  const fileYaml = fs.readFileSync(workflowPath, 'utf-8');
  assert.ok(fileYaml.includes('actions/checkout@v5'));
  assert.ok(fileYaml.includes('actions/setup-node@v5'));
  assert.ok(fileYaml.includes('actions/setup-java@v5'));
  assert.ok(fileYaml.includes('android-actions/setup-android@v4'));
  assert.ok(fileYaml.includes('actions/upload-artifact@v6'));
  assert.ok(fileYaml.includes('assembleDebug'));
  assert.ok(fileYaml.includes('assembleRelease'));
  assert.ok(fileYaml.includes('@capacitor/android@6'));
  assert.ok(fileYaml.includes('@capacitor/filesystem@6'));
  assert.ok(fileYaml.includes('@capacitor/share@6'));
  assert.equal(fileYaml.includes('--no-save'), false);
  assert.ok(fileYaml.includes('requestLegacyExternalStorage'));
  assert.ok(fileYaml.includes('WRITE_EXTERNAL_STORAGE'));
  assert.ok(fileYaml.includes('capacitor.plugins.json'));
  assert.equal(fileYaml.includes("cache: 'npm'"), false);

  const generatedYaml = generateApkGitHubWorkflow();
  assert.ok(generatedYaml.includes('actions/setup-java@v5'));
  assert.ok(generatedYaml.includes('android-actions/setup-android@v4'));
  assert.ok(generatedYaml.includes('@capacitor/filesystem@6'));
  assert.ok(generatedYaml.includes('@capacitor/share@6'));
  assert.equal(generatedYaml.includes('--no-save'), false);
  assert.ok(generatedYaml.includes('capacitor.plugins.json'));
  assert.ok(generatedYaml.includes('assembleDebug'));
  assert.ok(generatedYaml.includes('npx cap sync android'));
  assert.equal(generatedYaml.includes("cache: 'npm'"), false);
});

test('validateCloudStreamRepo flags placeholder your-username URL as an error', () => {
  const placeholderConfig: RepoConfig = {
    ...baseConfig,
    repositoryUrl: 'https://github.com/your-username/cloudstream-custom-repo',
    baseRawUrl: 'https://raw.githubusercontent.com/your-username/cloudstream-custom-repo/builds',
  };
  const s1 = analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[0].html, SAMPLE_SITE_FIXTURES[0].url);
  const repo = buildRepoJson(placeholderConfig);
  const plugins = buildPluginsJson(placeholderConfig, [s1]);
  const issues = validateCloudStreamRepo(placeholderConfig, [s1], repo, plugins);
  assert.ok(
    issues.some((i) => i.severity === 'error' && i.field === 'config.baseRawUrl')
  );
});

