import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCloudStreamDeepLink,
  buildPluginsJson,
  buildRepoJson,
  buildSourcesJson,
  generateApkGitHubWorkflow,
  generateBuildGradle,
  generateGitHubWorkflow,
  generateGradleProperties,
  generateKotlinProvider,
  generateRootBuildGradle,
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

test('buildSourcesJson and generateKotlinProvider include extracted selectors, verified searchConfig, and 6-stage playback', () => {
  const s1 = analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[0].html, SAMPLE_SITE_FIXTURES[0].url);
  const sources = buildSourcesJson(baseConfig, [s1]);
  assert.equal(sources.sources.length, 1);
  assert.equal(sources.sources[0].selectors.listItem, '.module-item');
  assert.ok(sources.sources[0].searchConfig);

  const kotlin = generateKotlinProvider(s1, baseConfig);
  assert.ok(kotlin.includes('class '));
  assert.ok(kotlin.includes(': MainAPI()'));
  assert.ok(kotlin.includes('override val hasQuickSearch = true'));
  assert.ok(kotlin.includes('override suspend fun quickSearch('));
  assert.ok(kotlin.includes('.module-item'));
  assert.ok(kotlin.includes('/index.php/vod/search.html?wd={query}'));
  assert.ok(kotlin.includes('URLEncoder.encode(trimmed, "UTF-8")'));
  assert.ok(kotlin.includes('cardFallbackSelectors'));
  assert.ok(kotlin.includes('.module-card-item'));
  assert.ok(kotlin.includes('playlistContainerSelectors'));
  assert.ok(kotlin.includes('episodeFallbackSelectors'));
  assert.ok(kotlin.includes('trySearchMacCmsJson'));
  assert.ok(kotlin.includes('trySearchMacCmsSuggest'));
  assert.ok(kotlin.includes('trySearchWordPressJson'));
  assert.ok(kotlin.includes('tryPostSearch'));
  assert.ok(kotlin.includes('extractVideoLinksFallback'));
  assert.ok(kotlin.includes('extractEmbeddedJsonSearchResults'));
  assert.ok(kotlin.includes('searchCardSelectors'));
  assert.ok(kotlin.includes('encodedQuery.replace("+", "%20")'));
  assert.ok(kotlin.includes('isRootOnlyUrl'));
  assert.ok(kotlin.includes('matchesQuery'));
  assert.ok(kotlin.includes('rankSearchResults'));
  assert.ok(kotlin.includes('tryLoadFromMacCmsApi'));
  assert.ok(kotlin.includes('isDirectMediaUrl'));
  assert.ok(kotlin.includes('inspectEmbedUrl'));
  assert.ok(kotlin.includes('timeout = 8L'));
  assert.ok(kotlin.includes('timeout = 12L'));
  assert.ok(kotlin.includes('import org.json.JSONArray'));
  assert.equal(kotlin.includes('a[href*=/voddetail/]'), false);
  assert.equal(kotlin.includes('script[type=application/ld+json]'), false);
  assert.equal(kotlin.includes('(?:/|?|'), false);
  assert.ok(kotlin.includes('(?:/|\\?|[-_.]|$)'));
  assert.ok(kotlin.includes('video source[src], video[src]'));
  assert.ok(kotlin.includes('val sep = if (baseUrl.contains("?")) "&" else "?"'));
  assert.ok(kotlin.includes('apiBase.startsWith("http")'));
  assert.equal(kotlin.includes('\\\\s+'), false);
  assert.equal(kotlin.includes('\\\\d+'), false);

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
  assert.equal(fileYaml.includes('actions/upload-artifact'), false);
  assert.ok(fileYaml.includes('assembleDebug'));
  assert.ok(fileYaml.includes('assembleRelease'));
  assert.ok(fileYaml.includes('@capacitor/android@6'));
  assert.ok(fileYaml.includes('@capacitor/filesystem@6'));
  assert.ok(fileYaml.includes('@capacitor/share@6'));
  assert.equal(fileYaml.includes('--no-save'), false);
  assert.ok(fileYaml.includes('requestLegacyExternalStorage'));
  assert.ok(fileYaml.includes('extractNativeLibs'));
  assert.ok(fileYaml.includes('WRITE_EXTERNAL_STORAGE'));
  assert.ok(fileYaml.includes('capacitor.plugins.json'));
  assert.ok(fileYaml.includes('android-assets/java'));
  assert.ok(fileYaml.includes('InAppBrowserActivity'));
  assert.ok(fileYaml.includes('NativeBrowserPlugin.class'));
  assert.ok(fileYaml.includes('android-debug-keystore-v1'));
  assert.ok(fileYaml.includes('restore-keys:'));
  assert.ok(fileYaml.includes('1000 + runNumber'));
  assert.ok(fileYaml.includes('1000 + RUN_NUM'));
  assert.ok(fileYaml.includes('openssl pkcs12'));
  assert.ok(fileYaml.includes('CERT_SHA256'));
  assert.ok(fileYaml.includes('--v4-signing-enabled false'));
  assert.ok(fileYaml.includes('apksigner" verify --verbose --print-certs'));
  assert.ok(fileYaml.includes('raw-keystore.p12 normalized-keystore.p12'));
  assert.ok(fileYaml.includes('fetch-depth: 0'));
  assert.ok(fileYaml.includes('publish_release'));
  assert.ok(fileYaml.includes('Generate Changelog & Release Notes'));
  assert.ok(fileYaml.includes('Publish GitHub Release'));
  assert.ok(fileYaml.includes('gh release create'));
  assert.ok(fileYaml.includes('sha256sum'));
  assert.ok(fileYaml.includes('CHANGELOG.md'));
  assert.ok(fileYaml.includes('SHA256SUMS.txt'));
  assert.equal(fileYaml.includes("cache: 'npm'"), false);

  const generatedYaml = generateApkGitHubWorkflow();
  assert.ok(generatedYaml.includes('actions/setup-java@v5'));
  assert.ok(generatedYaml.includes('android-actions/setup-android@v4'));
  assert.equal(generatedYaml.includes('actions/upload-artifact'), false);
  assert.ok(generatedYaml.includes('@capacitor/filesystem@6'));
  assert.ok(generatedYaml.includes('@capacitor/share@6'));
  assert.equal(generatedYaml.includes('--no-save'), false);
  assert.ok(generatedYaml.includes('extractNativeLibs'));
  assert.ok(generatedYaml.includes('capacitor.plugins.json'));
  assert.ok(generatedYaml.includes('android-assets/java'));
  assert.ok(generatedYaml.includes('InAppBrowserActivity'));
  assert.ok(generatedYaml.includes('NativeBrowserPlugin.class'));
  assert.ok(generatedYaml.includes('android-debug-keystore-v1'));
  assert.ok(generatedYaml.includes('restore-keys:'));
  assert.ok(generatedYaml.includes('1000 + runNumber'));
  assert.ok(generatedYaml.includes('1000 + RUN_NUM'));
  assert.ok(generatedYaml.includes('openssl pkcs12'));
  assert.ok(generatedYaml.includes('CERT_SHA256'));
  assert.ok(generatedYaml.includes('--v4-signing-enabled false'));
  assert.ok(generatedYaml.includes('apksigner" verify --verbose --print-certs'));
  assert.ok(generatedYaml.includes('raw-keystore.p12 normalized-keystore.p12'));
  assert.ok(generatedYaml.includes('fetch-depth: 0'));
  assert.ok(generatedYaml.includes('publish_release'));
  assert.ok(generatedYaml.includes('Generate Changelog & Release Notes'));
  assert.ok(generatedYaml.includes('Publish GitHub Release'));
  assert.ok(generatedYaml.includes('gh release create'));
  assert.ok(generatedYaml.includes('sha256sum'));
  assert.ok(generatedYaml.includes('CHANGELOG.md'));
  assert.ok(generatedYaml.includes('SHA256SUMS.txt'));
  assert.ok(generatedYaml.includes('assembleDebug'));
  assert.ok(generatedYaml.includes('assembleRelease'));
  assert.ok(generatedYaml.includes('npx cap sync android'));
  assert.equal(generatedYaml.includes("cache: 'npm'"), false);

  const extractChangelogScript = (yamlText: string) => {
    const match = yamlText.match(/node <<'NODE_CHANGELOG'\r?\n([\s\S]*?)\r?\n\s*NODE_CHANGELOG/);
    assert.ok(match, 'workflow must contain NODE_CHANGELOG heredoc script');
    return match[1]
      .split(/\r?\n/)
      .map((line) => line.replace(/^ {10}/, ''))
      .join('\n');
  };

  for (const [label, yamlText] of [
    ['fileYaml', fileYaml],
    ['generatedYaml', generatedYaml],
  ] as const) {
    assert.ok(yamlText.includes('<queries>'), `${label} missing Android <queries>`);
    assert.ok(yamlText.includes('com.lagradost.cloudstream3'), `${label} missing CloudStream package query`);
    assert.ok(yamlText.includes('com.lagradost.cloudstream3.prerelease'), `${label} missing CloudStream prerelease query`);
    assert.ok(yamlText.includes('org.videolan.vlc'), `${label} missing video player query package`);
    assert.ok(yamlText.includes('BEFORE_SHA'), `${label} missing BEFORE_SHA`);
    assert.ok(yamlText.includes('GEMINI_API_KEY'), `${label} missing optional GEMINI_API_KEY`);
    assert.ok(yamlText.includes('✨ 新增功能'), `${label} missing feat category`);
    assert.ok(yamlText.includes('🐛 Bug 修复'), `${label} missing fix category`);
    assert.ok(yamlText.includes('⚡ 优化与改进'), `${label} missing perf category`);
    assert.equal(yamlText.includes('查看涉及文件与原始提交明细'), false, `${label} should not include noisy file details dump`);
    const scriptBody = extractChangelogScript(yamlText);
    assert.doesNotThrow(() => new vm.Script(scriptBody), `${label} NODE_CHANGELOG JS syntax invalid`);
  }
  const changelogScript = extractChangelogScript(fileYaml);
  assert.equal(
    changelogScript,
    extractChangelogScript(generatedYaml),
    'fileYaml and generatedYaml NODE_CHANGELOG script should match'
  );

  // End-to-end check on a temporary git repo verifying concise output without code/file/test clutter
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-test-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8' });
    git('init');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Tester');
    fs.mkdirSync(path.join(tmpRepo, 'src/lib'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'src/lib/playbackVerifier.ts'), 'export function createCookieSession(c) { return c.split(\';\')[0]; }\n');
    git('add', '.');
    git('commit', '-m', 'chore: init');
    git('tag', 'v1.0.0');

    // Second push with generic commit title adding CloudStream external player + fixing cookie truncation + adding test
    fs.writeFileSync(
      path.join(tmpRepo, 'src/lib/externalPlayer.ts'),
      'export const PLAYERS = [{ packageName: "com.lagradost.cloudstream3", label: "CloudStream" }];\n'
    );
    fs.writeFileSync(
      path.join(tmpRepo, 'src/lib/playbackVerifier.ts'),
      'export function createCookieSession(c: string) {\n  return c.split(\';\').map(x => x.trim()).filter(Boolean);\n}\n'
    );
    fs.writeFileSync(
      path.join(tmpRepo, 'src/lib/playbackVerifier.test.ts'),
      'test(\'internal test title that must not appear\', () => {});\n'
    );
    git('add', '.');
    git('commit', '-m', 'Update');

    execFileSync(process.execPath, ['-e', changelogScript], {
      cwd: tmpRepo,
      env: {
        ...process.env,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_SHA: 'HEAD',
        RELEASE_TAG: 'v1.0.1',
        VERSION_NAME: '1.0.1',
        VERSION_CODE: '1002',
        GITHUB_REF_NAME: 'main',
        GEMINI_API_KEY: '',
      },
      encoding: 'utf8',
    });

    const md = fs.readFileSync(path.join(tmpRepo, 'CHANGELOG.md'), 'utf8');
    assert.ok(md.includes('### ✨ 新增功能'));
    assert.ok(md.includes('支持第三方播放器与 CloudStream 跳转播放'));
    assert.ok(md.includes('### 🐛 Bug 修复'));
    assert.ok(md.includes('修复多段 Cookie 拼接截断问题'));
    assert.equal(md.includes('playbackVerifier.test.ts'), false);
    assert.equal(md.includes('internal test title that must not appear'), false);
    assert.equal(md.includes('<details>'), false);
    assert.equal(md.includes('src/lib/'), false);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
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

test('Gradle build template matches live CloudStream pre-release toolchain and sanitizes multiline Kotlin strings', () => {
  const rootGradle = generateRootBuildGradle();
  assert.ok(rootGradle.includes('kotlin-gradle-plugin:2.4.0'));
  assert.ok(rootGradle.includes('JvmTarget.JVM_11'));
  assert.ok(rootGradle.includes('JavaVersion.VERSION_11'));
  assert.ok(rootGradle.includes('minSdk = 23'));
  assert.ok(rootGradle.includes('NiceHttp:0.4.18'));
  assert.ok(rootGradle.includes('jsoup:1.22.1'));
  assert.ok(rootGradle.includes('jackson-module-kotlin:2.13.1'));
  assert.ok(rootGradle.includes('tasks.register<Delete>("clean")'));

  const props = generateGradleProperties();
  assert.ok(props.includes('android.suppressUnsupportedCompileSdk=35'));

  const wf = generateGitHubWorkflow();
  assert.ok(wf.includes('set -euo pipefail'));
  assert.ok(wf.includes('No .cs3 plugin binaries were generated'));

  const s1 = analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[0].html, SAMPLE_SITE_FIXTURES[0].url);
  const dirtySite = {
    ...s1,
    name: '测试影院\n"高清"\t$vip',
    description: '第一行简介\r\n第二行包含 "引号" 和 $符号',
    mainUrl: 'https://example-video.com///',
  };

  const pluginGradle = generateBuildGradle(dirtySite, baseConfig);
  const descLine = pluginGradle.split('\n').find((line) => line.trim().startsWith('description = '));
  assert.ok(descLine);
  assert.ok(descLine.includes('第一行简介 第二行包含 \\"引号\\" 和 \\$符号'));

  const kt = generateKotlinProvider(dirtySite, baseConfig);
  const mainUrlLine = kt.split('\n').find((line) => line.includes('override var mainUrl = '));
  assert.equal(mainUrlLine?.trim(), 'override var mainUrl = "https://example-video.com"');
  const nameLine = kt.split('\n').find((line) => line.includes('override var name = '));
  assert.ok(nameLine?.includes('测试影院 \\"高清\\" \\$vip'));
});

