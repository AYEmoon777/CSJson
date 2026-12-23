import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkGitHubAppUpdate,
  compareSemver,
  extractCleanReleaseNoteLines,
  extractReleaseCertSha256,
  extractReleaseSha256,
  isRemoteVersionNewer,
  isTrustedGitHubDownloadUrl,
  normalizeUpdateRepo,
  parseReleaseBuildCode,
  pickBestApkAsset,
} from './appUpdater.ts';

test('normalizeUpdateRepo accepts owner/repo and GitHub HTTPS URLs only', () => {
  assert.equal(normalizeUpdateRepo('alice/cloudstream-forge'), 'alice/cloudstream-forge');
  assert.equal(
    normalizeUpdateRepo('https://github.com/alice/cloudstream-forge.git'),
    'alice/cloudstream-forge'
  );
  assert.equal(
    normalizeUpdateRepo('https://github.com/alice/cloudstream-forge/releases'),
    'alice/cloudstream-forge'
  );
  assert.equal(normalizeUpdateRepo('https://evil.com/alice/repo'), null);
  assert.equal(normalizeUpdateRepo('javascript:alert(1)'), null);
  assert.equal(normalizeUpdateRepo(''), null);
});

test('isTrustedGitHubDownloadUrl restricts to HTTPS GitHub domains', () => {
  assert.equal(
    isTrustedGitHubDownloadUrl(
      'https://github.com/alice/app/releases/download/v1.0.9/app-release.apk'
    ),
    true
  );
  assert.equal(
    isTrustedGitHubDownloadUrl(
      'https://objects.githubusercontent.com/github-production-release-asset-123/abc'
    ),
    true
  );
  assert.equal(
    isTrustedGitHubDownloadUrl('http://github.com/alice/app/releases/download/v1.0.9/app.apk'),
    false
  );
  assert.equal(isTrustedGitHubDownloadUrl('https://evil.example/app.apk'), false);
});

test('version comparison prioritizes buildCode when present, else semver', () => {
  assert.equal(compareSemver('1.0.10', '1.0.9'), 1);
  assert.equal(compareSemver('1.0.9', '1.0.10'), -1);
  assert.equal(compareSemver('v1.2.0', '1.2.0'), 0);

  assert.equal(
    isRemoteVersionNewer(
      { versionName: '1.0.10', versionCode: 1010 },
      { versionName: '1.0.10', buildCode: 1011 }
    ),
    true
  );
  assert.equal(
    isRemoteVersionNewer(
      { versionName: '1.0.10', versionCode: 1010 },
      { versionName: '1.0.11', buildCode: 1010 }
    ),
    false
  );
  assert.equal(
    isRemoteVersionNewer(
      { versionName: '1.0.9', versionCode: 0 },
      { versionName: '1.0.10', buildCode: 1010 }
    ),
    true
  );
});

test('parses build code, cert SHA-256, APK SHA-256, and clean release notes', () => {
  const fileSha = 'a'.repeat(64);
  const certSha = 'b'.repeat(64);
  const body = [
    '## 云流源工坊 v1.0.42',
    '',
    `> 版本 \`1.0.42\` (build \`1042\`) · Secret 正式签名 (Release) · 证书 SHA-256: \`${certSha}\``,
    '',
    '### ✨ 新增功能',
    '1. **自动检测更新**：支持检测 GitHub 最新版本并下载安装。',
    '',
    '### APK 下载与校验',
    `- **cloudstream-forge-v1.0.42.apk** (15.20 MB) · SHA-256: \`${fileSha}\``,
  ].join('\n');

  assert.equal(parseReleaseBuildCode(body), 1042);
  assert.equal(extractReleaseCertSha256(body), certSha);
  assert.equal(extractReleaseSha256(body, 'cloudstream-forge-v1.0.42.apk'), fileSha);
  assert.deepEqual(extractCleanReleaseNoteLines(body), [
    '✨ 新增功能',
    '• 自动检测更新：支持检测 GitHub 最新版本并下载安装。',
  ]);
});

test('pickBestApkAsset prefers release APK over debug APK', () => {
  const picked = pickBestApkAsset([
    {
      name: 'cloudstream-forge-v1.0.2-debug.apk',
      size: 100,
      browser_download_url: 'https://github.com/a/b/releases/download/v1.0.2/debug.apk',
    },
    {
      name: 'cloudstream-forge-v1.0.2.apk',
      size: 200,
      browser_download_url: 'https://github.com/a/b/releases/download/v1.0.2/release.apk',
    },
  ]);
  assert.equal(picked?.name, 'cloudstream-forge-v1.0.2.apk');
  assert.equal(picked?.size, 200);
});

test('checkGitHubAppUpdate detects available updates and up-to-date state', async () => {
  const fileSha = 'c'.repeat(64);
  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        tag_name: 'v1.0.25',
        name: '云流源工坊 v1.0.25',
        html_url: 'https://github.com/alice/forge/releases/tag/v1.0.25',
        published_at: '2026-12-23T10:00:00Z',
        body: `> 版本 \`1.0.25\` (build \`1025\`) · 证书 SHA-256: \`${'d'.repeat(64)}\`\n\n### APK 下载与校验\n- **cloudstream-forge-v1.0.25.apk** (12.00 MB) · SHA-256: \`${fileSha}\``,
        assets: [
          {
            name: 'cloudstream-forge-v1.0.25.apk',
            size: 12582912,
            browser_download_url:
              'https://github.com/alice/forge/releases/download/v1.0.25/cloudstream-forge-v1.0.25.apk',
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  const newer = await checkGitHubAppUpdate({
    repo: 'alice/forge',
    current: {
      versionName: '1.0.20',
      versionCode: 1020,
      isNative: true,
      packageName: 'com.streamforge.cloudstream',
    },
    fetchImpl: mockFetch,
  });
  assert.equal(newer.status, 'update_available');
  assert.equal(newer.latest?.expectedSha256, fileSha);

  const same = await checkGitHubAppUpdate({
    repo: 'alice/forge',
    current: {
      versionName: '1.0.25',
      versionCode: 1025,
      isNative: true,
      packageName: 'com.streamforge.cloudstream',
    },
    fetchImpl: mockFetch,
  });
  assert.equal(same.status, 'up_to_date');
});
