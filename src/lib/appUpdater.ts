import { getNativeAppInfo, proxyAwareFetch } from './nativeBrowser';

export const APP_UPDATE_REPO_STORAGE_KEY = 'cloudstream_forge_update_repo_v1';
export const APP_UPDATE_AUTO_CHECK_KEY = 'cloudstream_forge_auto_update_check_v1';
export const APP_UPDATE_SKIPPED_TAG_KEY = 'cloudstream_forge_skipped_update_tag_v1';
export const APP_UPDATE_LAST_CHECK_KEY = 'cloudstream_forge_last_update_check_v1';

const ENV_META = (import.meta as { env?: Record<string, string | undefined> }).env || {};
export const BUILD_APP_VERSION = (ENV_META.VITE_APP_VERSION || '1.0.0').trim();
export const BUILD_APP_VERSION_CODE = Number.parseInt(ENV_META.VITE_APP_VERSION_CODE || '0', 10) || 0;
export const BUILD_APP_GITHUB_REPO = (ENV_META.VITE_APP_GITHUB_REPO || '').trim();

export interface AppVersionInfo {
  versionName: string;
  versionCode: number;
  isNative: boolean;
  packageName: string;
}

export interface GitHubReleaseAsset {
  name: string;
  size: number;
  browserDownloadUrl: string;
  contentType?: string;
}

export interface AppUpdateInfo {
  repo: string;
  tagName: string;
  versionName: string;
  buildCode: number;
  title: string;
  releaseUrl: string;
  publishedAt: string;
  notesLines: string[];
  apkAsset: GitHubReleaseAsset | null;
  expectedSha256?: string;
  certSha256?: string;
}

export interface AppUpdateCheckResult {
  status: 'update_available' | 'up_to_date' | 'no_repo' | 'error';
  checkedAt: string;
  repo: string;
  current: AppVersionInfo;
  latest?: AppUpdateInfo;
  error?: string;
}

const GITHUB_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/;

export function normalizeUpdateRepo(raw: string): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;

  // Accept direct owner/repo format
  if (GITHUB_SLUG_RE.test(trimmed)) {
    return trimmed.replace(/\.git$/i, '');
  }

  // Accept https://github.com/owner/repo URLs
  try {
    const parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname.toLowerCase() !== 'github.com') return null;
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const slug = `${parts[0]}/${parts[1].replace(/\.git$/i, '')}`;
    return GITHUB_SLUG_RE.test(slug) ? slug : null;
  } catch {
    return null;
  }
}

export function isTrustedGitHubDownloadUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'github.com' ||
      host.endsWith('.github.com') ||
      host.endsWith('.githubusercontent.com')
    );
  } catch {
    return false;
  }
}

export function loadSavedUpdateRepo(): string {
  try {
    const saved = localStorage.getItem(APP_UPDATE_REPO_STORAGE_KEY)?.trim();
    if (saved) {
      const normalized = normalizeUpdateRepo(saved);
      if (normalized) return normalized;
    }
  } catch {
    // ignore storage errors
  }
  return normalizeUpdateRepo(BUILD_APP_GITHUB_REPO) || '';
}

export function saveUpdateRepo(repo: string): void {
  try {
    const normalized = normalizeUpdateRepo(repo);
    if (normalized) {
      localStorage.setItem(APP_UPDATE_REPO_STORAGE_KEY, normalized);
    } else {
      localStorage.removeItem(APP_UPDATE_REPO_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function loadAutoUpdateCheckEnabled(): boolean {
  try {
    const raw = localStorage.getItem(APP_UPDATE_AUTO_CHECK_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

export function saveAutoUpdateCheckEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(APP_UPDATE_AUTO_CHECK_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

export function loadSkippedUpdateTag(): string {
  try {
    return localStorage.getItem(APP_UPDATE_SKIPPED_TAG_KEY)?.trim() || '';
  } catch {
    return '';
  }
}

export function saveSkippedUpdateTag(tag: string): void {
  try {
    if (tag.trim()) {
      localStorage.setItem(APP_UPDATE_SKIPPED_TAG_KEY, tag.trim());
    } else {
      localStorage.removeItem(APP_UPDATE_SKIPPED_TAG_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function loadLastUpdateCheckAt(): string {
  try {
    return localStorage.getItem(APP_UPDATE_LAST_CHECK_KEY)?.trim() || '';
  } catch {
    return '';
  }
}

function saveLastUpdateCheckAt(iso: string): void {
  try {
    localStorage.setItem(APP_UPDATE_LAST_CHECK_KEY, iso);
  } catch {
    // ignore storage errors
  }
}

export function normalizeVersionName(raw: string): string {
  return (raw || '')
    .trim()
    .replace(/^v/i, '')
    .split(/[-+]/)[0]
    .trim();
}

export function parseReleaseBuildCode(body: string): number {
  const m = (body || '').match(/build\s*`?(\d{2,})`?/i);
  if (!m) return 0;
  return Number.parseInt(m[1], 10) || 0;
}

export function extractReleaseSha256(body: string, assetName: string): string | undefined {
  if (!body) return undefined;
  const escaped = assetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lineMatch = body.match(
    new RegExp(`${escaped}[\\s\\S]{0,120}?SHA-256[:：]\\s*\`?([a-f0-9]{64})\`?`, 'i')
  );
  return lineMatch ? lineMatch[1].toLowerCase() : undefined;
}

export function extractReleaseCertSha256(body: string): string | undefined {
  if (!body) return undefined;
  const m = body.match(/证书\s*SHA-256[:：]\s*`?([a-f0-9]{64})`?/i);
  return m ? m[1].toLowerCase() : undefined;
}

export function extractCleanReleaseNoteLines(body: string): string[] {
  if (!body) return [];
  const out: string[] = [];
  let inDownloadSection = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^###\s*APK\s*下载/.test(line)) {
      inDownloadSection = true;
      continue;
    }
    if (inDownloadSection) continue;
    if (/^##\s/.test(line) || /^>\s*版本\s/.test(line)) continue;
    if (/^###\s*/.test(line)) {
      out.push(line.replace(/^###\s*/, ''));
      continue;
    }
    const cleaned = line
      .replace(/^\d+\.\s*/, '• ')
      .replace(/^[-*]\s*/, '• ')
      .replace(/\*\*/g, '')
      .replace(/`/g, '')
      .trim();
    if (cleaned) out.push(cleaned);
    if (out.length >= 12) break;
  }
  return out;
}

export function compareSemver(a: string, b: string): number {
  const pa = normalizeVersionName(a)
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  const pb = normalizeVersionName(b)
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}

export function isRemoteVersionNewer(
  current: Pick<AppVersionInfo, 'versionName' | 'versionCode'>,
  remote: Pick<AppUpdateInfo, 'versionName' | 'buildCode'>
): boolean {
  if (current.versionCode > 0 && remote.buildCode > 0) {
    return remote.buildCode > current.versionCode;
  }
  return compareSemver(remote.versionName, current.versionName) > 0;
}

export function pickBestApkAsset(
  assets: Array<{
    name?: string;
    size?: number;
    browser_download_url?: string;
    content_type?: string;
  }>
): GitHubReleaseAsset | null {
  const apks = (assets || []).filter(
    (a) =>
      typeof a?.name === 'string' &&
      /\.apk$/i.test(a.name) &&
      typeof a?.browser_download_url === 'string' &&
      isTrustedGitHubDownloadUrl(a.browser_download_url)
  );
  if (apks.length === 0) return null;
  const preferred = apks.find((a) => !/-debug\.apk$/i.test(a.name || '')) || apks[0];
  return {
    name: preferred.name!,
    size: Number(preferred.size) || 0,
    browserDownloadUrl: preferred.browser_download_url!,
    contentType: preferred.content_type,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function getCurrentAppVersion(): Promise<AppVersionInfo> {
  const nativeInfo = await getNativeAppInfo();
  if (nativeInfo) {
    return nativeInfo;
  }
  return {
    versionName: BUILD_APP_VERSION || '1.0.0',
    versionCode: BUILD_APP_VERSION_CODE || 0,
    isNative: false,
    packageName: 'com.streamforge.cloudstream',
  };
}

export async function checkGitHubAppUpdate(options?: {
  repo?: string;
  current?: AppVersionInfo;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<AppUpdateCheckResult> {
  const checkedAt = new Date().toISOString();
  const current = options?.current || (await getCurrentAppVersion());
  const rawRepo = options?.repo !== undefined ? options.repo : loadSavedUpdateRepo();
  const repo = normalizeUpdateRepo(rawRepo) || '';

  if (!repo) {
    return {
      status: 'no_repo',
      checkedAt,
      repo: '',
      current,
    };
  }

  const fetchImpl = options?.fetchImpl || ((input: RequestInfo | URL, init?: RequestInit) => proxyAwareFetch(typeof input === 'string' || input instanceof URL ? input : input.url, init, true));
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), options?.timeoutMs ?? 10000);

  try {
    const resp = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: controller.signal,
    });

    if (resp.status === 404) {
      saveLastUpdateCheckAt(checkedAt);
      return {
        status: 'error',
        checkedAt,
        repo,
        current,
        error: '该仓库暂未发布任何 GitHub Release 版本，或仓库不存在/非公开。',
      };
    }
    if (resp.status === 403 || resp.status === 429) {
      return {
        status: 'error',
        checkedAt,
        repo,
        current,
        error: 'GitHub 接口请求过于频繁，请稍后再试。',
      };
    }
    if (!resp.ok) {
      return {
        status: 'error',
        checkedAt,
        repo,
        current,
        error: `检查更新失败（HTTP ${resp.status}）。`,
      };
    }

    const data = (await resp.json()) as {
      tag_name?: string;
      name?: string;
      html_url?: string;
      body?: string;
      published_at?: string;
      assets?: Array<{
        name?: string;
        size?: number;
        browser_download_url?: string;
        content_type?: string;
      }>;
    };

    const tagName = (data.tag_name || '').trim();
    if (!tagName) {
      return {
        status: 'error',
        checkedAt,
        repo,
        current,
        error: '未读取到有效的版本号。',
      };
    }

    const body = typeof data.body === 'string' ? data.body : '';
    const apkAsset = pickBestApkAsset(data.assets || []);
    const releaseUrl =
      typeof data.html_url === 'string' && isTrustedGitHubDownloadUrl(data.html_url)
        ? data.html_url
        : `https://github.com/${repo}/releases/latest`;

    const latest: AppUpdateInfo = {
      repo,
      tagName,
      versionName: normalizeVersionName(tagName),
      buildCode: parseReleaseBuildCode(body),
      title: (data.name || tagName).trim(),
      releaseUrl,
      publishedAt: typeof data.published_at === 'string' ? data.published_at : '',
      notesLines: extractCleanReleaseNoteLines(body),
      apkAsset,
      expectedSha256: apkAsset ? extractReleaseSha256(body, apkAsset.name) : undefined,
      certSha256: extractReleaseCertSha256(body),
    };

    saveLastUpdateCheckAt(checkedAt);

    return {
      status: isRemoteVersionNewer(current, latest) ? 'update_available' : 'up_to_date',
      checkedAt,
      repo,
      current,
      latest,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      status: 'error',
      checkedAt,
      repo,
      current,
      error: isAbort ? '检查更新超时，请检查网络连接后重试。' : '无法连接 GitHub 检查更新，请检查网络。',
    };
  } finally {
    globalThis.clearTimeout(timer);
  }
}
