import { prepareGitHubSyncFiles, validateGitHubRepoName } from './githubSync.ts';
import type {
  ExtractedSiteProfile,
  GitHubBuildStatus,
  GitHubSyncResult,
  GitHubUserInfo,
  ModuleHashesManifest,
  RepoConfig,
} from '../types/cloudstream.ts';

const GITHUB_API_BASE = 'https://api.github.com';

export function defaultGitHubFetch(): typeof fetch {
  const hook = (globalThis as { __sfProxyFetch?: typeof fetch }).__sfProxyFetch;
  return typeof hook === 'function' ? hook : fetch;
}

export const GITHUB_CREATE_TOKEN_URL =
  'https://github.com/settings/tokens/new?scopes=repo,workflow&description=CloudStreamForge';

/**
 * Encodes arbitrary UTF-8 strings (including Chinese titles & JSON) to Base64
 * cleanly in browsers, Android WebView, and Node.js.
 */
export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Decodes Base64-encoded UTF-8 strings (including multi-byte Chinese characters)
 * cleanly in browsers, Android WebView, and Node.js.
 */
export function base64ToUtf8(b64: string): string {
  const clean = b64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

export function directGitHubHeaders(token: string): Record<string, string> {
  const clean = token
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/^(?:Bearer|token)\s+/i, '')
    .trim();
  return {
    Authorization: `Bearer ${clean}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

export function encodeRepoPath(filePath: string): string {
  return filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export async function waitForBranchReady(
  token: string,
  owner: string,
  repoName: string,
  branch: string,
  fetchImpl: typeof fetch
): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const resp = await fetchImpl(
      `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
        repoName
      )}/branches/${encodeURIComponent(branch)}`,
      { headers: directGitHubHeaders(token) }
    );
    if (resp.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
}

export async function upsertFileDirect(params: {
  token: string;
  owner: string;
  repoName: string;
  branch: string;
  filePath: string;
  content: string;
  message: string;
  fetchImpl: typeof fetch;
}): Promise<void> {
  const { token, owner, repoName, branch, filePath, content, message, fetchImpl } = params;
  const endpoint = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repoName
  )}/contents/${encodeRepoPath(filePath)}`;

  let existingSha: string | undefined;
  const getResp = await fetchImpl(`${endpoint}?ref=${encodeURIComponent(branch)}`, {
    headers: directGitHubHeaders(token),
  });
  if (getResp.ok) {
    const existingData = (await getResp.json().catch(() => ({}))) as { sha?: string };
    if (typeof existingData.sha === 'string') {
      existingSha = existingData.sha;
    }
  } else if (getResp.status !== 404) {
    const errData = (await getResp.json().catch(() => ({}))) as { message?: string };
    throw new Error(
      `读取远端文件 ${filePath} 失败 (HTTP ${getResp.status})${
        errData.message ? `：${errData.message}` : ''
      }`
    );
  }

  const putResp = await fetchImpl(endpoint, {
    method: 'PUT',
    headers: {
      ...directGitHubHeaders(token),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message,
      content: utf8ToBase64(content),
      branch,
      ...(existingSha ? { sha: existingSha } : {}),
    }),
  });

  if (!putResp.ok) {
    const errData = (await putResp.json().catch(() => ({}))) as { message?: string };
    const scopeHint =
      putResp.status === 403 && filePath.startsWith('.github/workflows/')
        ? '（请确认令牌勾选了 workflow 权限）'
        : '';
    throw new Error(
      `写入文件 ${filePath} 失败 (HTTP ${putResp.status})${
        errData.message ? `：${errData.message}` : ''
      }${scopeHint}`
    );
  }
}

export class GitHubAuthError extends Error {
  readonly status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.name = 'GitHubAuthError';
    this.status = status;
  }
}

export const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code';
export const GITHUB_OAUTH_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const GITHUB_DEVICE_VERIFY_URL = 'https://github.com/login/device';

export interface GitHubDeviceStartResult {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type GitHubDevicePollResult =
  | { status: 'pending' }
  | { status: 'slow_down'; interval?: number }
  | {
      status: 'authorized';
      accessToken?: string;
      refreshToken?: string;
      expiresIn?: number;
      refreshTokenExpiresIn?: number;
      user: GitHubUserInfo;
    }
  | { status: 'expired'; error: string }
  | { status: 'denied'; error: string };

export interface GitHubRefreshTokenResult {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  refreshTokenExpiresIn?: number;
}

const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

export function isTokenExpiringSoon(
  tokenExpiresAt: number | undefined | null,
  bufferMs = TOKEN_REFRESH_BUFFER_MS
): boolean {
  if (typeof tokenExpiresAt !== 'number' || !Number.isFinite(tokenExpiresAt)) {
    return false;
  }
  return Date.now() >= tokenExpiresAt - bufferMs;
}

/**
 * Exchanges a GitHub refresh_token (`ghr_...`) for a fresh access_token (`ghu_...`).
 * Needed when the user authenticates with a GitHub App or expiring OAuth token
 * (default 8-hour access token TTL, 6-month refresh token TTL).
 */
export async function refreshGitHubOAuthToken(params: {
  clientId: string;
  refreshToken: string;
  clientSecret?: string;
  fetchImpl?: typeof fetch;
}): Promise<GitHubRefreshTokenResult> {
  const { clientId, refreshToken, clientSecret, fetchImpl = defaultGitHubFetch() } = params;
  const cleanClientId = clientId.trim();
  const cleanRefreshToken = normalizeGitHubToken(refreshToken);
  if (!cleanClientId || !cleanRefreshToken) {
    throw new GitHubAuthError('缺少 refresh_token 或 clientId，无法自动续期 GitHub 登录', 401);
  }

  const body = new URLSearchParams({
    client_id: cleanClientId,
    grant_type: 'refresh_token',
    refresh_token: cleanRefreshToken,
  });
  if (clientSecret?.trim()) {
    body.set('client_secret', clientSecret.trim());
  }

  const resp = await fetchImpl(GITHUB_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  const data = (await resp.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    refresh_token_expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!resp.ok || !data.access_token) {
    const authRejected =
      resp.status === 401 ||
      data.error === 'bad_refresh_token' ||
      data.error === 'invalid_grant' ||
      data.error === 'incorrect_client_credentials';
    const message =
      data.error_description || data.error || `自动续期 GitHub 登录失败 (HTTP ${resp.status})`;
    if (authRejected) {
      throw new GitHubAuthError(message, 401);
    }
    throw new Error(message);
  }

  return {
    accessToken: data.access_token,
    ...(typeof data.refresh_token === 'string' && data.refresh_token
      ? { refreshToken: data.refresh_token }
      : { refreshToken: cleanRefreshToken }),
    ...(typeof data.expires_in === 'number' && Number.isFinite(data.expires_in)
      ? { expiresIn: data.expires_in }
      : {}),
    ...(typeof data.refresh_token_expires_in === 'number' &&
    Number.isFinite(data.refresh_token_expires_in)
      ? { refreshTokenExpiresIn: data.refresh_token_expires_in }
      : {}),
  };
}

export function normalizeGitHubToken(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/^(?:Bearer|token)\s+/i, '')
    .trim();
}

export interface NormalizedDeviceUserCode {
  /** Pure 8-character alphanumeric code without hyphens or spaces (best for pasting into GitHub split boxes) */
  clean: string;
  /** Standard XXXX-XXXX format */
  formatted: string;
  firstHalf: string;
  secondHalf: string;
}

/**
 * Normalizes a GitHub Device Flow 8-character user code into clean alphanumeric
 * (no hyphen/whitespace) and 4+4 display groups.
 */
export function normalizeDeviceUserCode(raw: string): NormalizedDeviceUserCode {
  const clean = (raw || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
  if (clean.length === 8) {
    const firstHalf = clean.slice(0, 4);
    const secondHalf = clean.slice(4);
    return {
      clean,
      formatted: `${firstHalf}-${secondHalf}`,
      firstHalf,
      secondHalf,
    };
  }
  const fallback = (raw || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toUpperCase();
  const mid = Math.ceil(clean.length / 2);
  return {
    clean: clean || fallback,
    formatted: fallback,
    firstHalf: clean.slice(0, mid),
    secondHalf: clean.slice(mid),
  };
}

/**
 * Appends `?user_code=XXXX-YYYY` to GitHub's device verification URL so supported
 * GitHub login flows pre-fill the 8-character code automatically.
 */
export function buildDeviceVerificationUrl(verificationUri: string, userCode: string): string {
  const base = (verificationUri || GITHUB_DEVICE_VERIFY_URL).trim() || GITHUB_DEVICE_VERIFY_URL;
  const { formatted } = normalizeDeviceUserCode(userCode);
  if (!formatted) return base;
  try {
    const u = new URL(base);
    u.searchParams.set('user_code', formatted);
    return u.toString();
  } catch {
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}user_code=${encodeURIComponent(formatted)}`;
  }
}

/**
 * Detects common copy-paste mistakes before hitting GitHub API
 * (e.g. pasting an OAuth App Client ID or Client Secret into the PAT box).
 */
export function getTokenFormatHint(raw: string): string | null {
  const token = normalizeGitHubToken(raw);
  if (!token) return null;
  if (/^(?:Ov23|Iv1\.)[A-Za-z0-9]{10,}$/.test(token)) {
    return '检测到这像是 GitHub OAuth App 的 Client ID，不是访问令牌（PAT）。请点击上方「8 位授权码快捷登录」，或生成以 ghp_ / github_pat_ 开头的个人访问令牌。';
  }
  if (/^[a-f0-9]{40}$/i.test(token) && !/^gh[pousr]_/i.test(token)) {
    return '检测到 40 位十六进制字符串：这很可能是 OAuth App 的 Client Secret（客户端密钥），不能当作访问令牌填入。请改用「8 位授权码快捷登录」，或去生成 ghp_ / github_pat_ 开头的个人访问令牌。';
  }
  if (token.length < 16) {
    return '令牌长度过短，请完整复制 GitHub 生成的 ghp_... 或 github_pat_... 访问令牌。';
  }
  return null;
}

export async function verifyGitHubToken(
  rawToken: string,
  fetchImpl: typeof fetch = defaultGitHubFetch()
): Promise<GitHubUserInfo> {
  const token = normalizeGitHubToken(rawToken);
  if (!token) {
    throw new Error('请粘贴 GitHub Personal Access Token（访问令牌）');
  }
  const formatHint = getTokenFormatHint(token);
  if (formatHint && (/^(?:Ov23|Iv1\.)/.test(token) || /^[a-f0-9]{40}$/i.test(token))) {
    throw new GitHubAuthError(formatHint, 400);
  }

  const resp = await fetchImpl(`${GITHUB_API_BASE}/user`, {
    headers: directGitHubHeaders(token),
  });
  if (resp.status === 401) {
    throw new GitHubAuthError(
      'GitHub 令牌无效或已过期（HTTP 401）。请确认填入的是 Personal Access Token（ghp_ / github_pat_ 开头），而不是 OAuth App 的 Client Secret 或已失效旧令牌。',
      401
    );
  }
  if (!resp.ok) {
    const errData = (await resp.json().catch(() => ({}))) as { message?: string };
    throw new Error(
      `验证 GitHub 账号失败 (HTTP ${resp.status})${errData.message ? `：${errData.message}` : ''}`
    );
  }

  const rawUser = (await resp.json()) as {
    login?: string;
    name?: string | null;
    avatar_url?: string;
    html_url?: string;
  };
  if (!rawUser.login) {
    throw new Error('GitHub 返回的用户信息缺少用户名');
  }

  return {
    login: rawUser.login,
    name: rawUser.name ?? null,
    avatarUrl: rawUser.avatar_url || '',
    htmlUrl: rawUser.html_url || `https://github.com/${encodeURIComponent(rawUser.login)}`,
  };
}

/**
 * Starts GitHub OAuth 2.0 Device Flow (8-character user code).
 * Works with zero Client Secret and zero Callback URL in both Web (via proxy)
 * and native Android APK (direct request via CapacitorHttp).
 */
export async function startGitHubDeviceFlow(params: {
  clientId: string;
  fetchImpl?: typeof fetch;
}): Promise<GitHubDeviceStartResult> {
  const { clientId: rawId, fetchImpl = defaultGitHubFetch() } = params;
  const clientId = rawId.trim();
  if (!clientId) {
    throw new Error('请输入 GitHub OAuth App 的 Client ID（例如 Ov23...）');
  }

  const resp = await fetchImpl(GITHUB_DEVICE_CODE_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      client_id: clientId,
      scope: 'repo workflow',
    }),
  });

  const data = (await resp.json().catch(() => ({}))) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    expires_in?: number;
    interval?: number;
    error?: string;
    error_description?: string;
  };

  if (data.error === 'device_flow_disabled') {
    throw new Error(
      '该 GitHub OAuth App 尚未开启 Device Flow。请打开 Settings → Developer settings → OAuth Apps → 点开你的应用，勾选「Enable Device Flow」并保存即可立即使用。'
    );
  }
  if (!resp.ok || !data.device_code || !data.user_code) {
    throw new Error(
      data.error_description || data.error || `启动 GitHub 快捷授权失败 (HTTP ${resp.status})`
    );
  }

  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri || GITHUB_DEVICE_VERIFY_URL,
    expiresIn: data.expires_in || 900,
    interval: data.interval || 5,
  };
}

/**
 * Polls GitHub OAuth 2.0 Device Flow once for direct Android APK usage.
 */
export async function pollGitHubDeviceFlowDirect(params: {
  clientId: string;
  deviceCode: string;
  fetchImpl?: typeof fetch;
}): Promise<GitHubDevicePollResult> {
  const { clientId, deviceCode, fetchImpl = defaultGitHubFetch() } = params;
  const resp = await fetchImpl(GITHUB_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      client_id: clientId.trim(),
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
  });

  const data = (await resp.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    refresh_token_expires_in?: number;
    error?: string;
    error_description?: string;
    interval?: number;
  };

  if (data.access_token) {
    const user = await verifyGitHubToken(data.access_token, fetchImpl);
    return {
      status: 'authorized',
      accessToken: data.access_token,
      ...(typeof data.refresh_token === 'string' && data.refresh_token
        ? { refreshToken: data.refresh_token }
        : {}),
      ...(typeof data.expires_in === 'number' && Number.isFinite(data.expires_in)
        ? { expiresIn: data.expires_in }
        : {}),
      ...(typeof data.refresh_token_expires_in === 'number' &&
      Number.isFinite(data.refresh_token_expires_in)
        ? { refreshTokenExpiresIn: data.refresh_token_expires_in }
        : {}),
      user,
    };
  }
  if (data.error === 'authorization_pending') {
    return { status: 'pending' };
  }
  if (data.error === 'slow_down') {
    return { status: 'slow_down', interval: data.interval };
  }
  if (data.error === 'expired_token') {
    return { status: 'expired', error: '授权码已过期，请重新点击获取新的 8 位授权码。' };
  }
  if (data.error === 'access_denied') {
    return { status: 'denied', error: '你在 GitHub 取消了本次授权。' };
  }

  throw new Error(
    data.error_description || data.error || `等待 GitHub 授权返回异常 (HTTP ${resp.status})`
  );
}

/**
 * Reads existing remote `plugins.json` (preferring `builds` branch, falling back to `main`)
 * so each re-sync automatically increments provider `version` and triggers CloudStream 3 updates.
 */
export async function fetchExistingPluginVersions(params: {
  token: string;
  owner: string;
  repoName: string;
  branch: string;
  fetchImpl?: typeof fetch;
}): Promise<Record<string, number>> {
  const { token, owner, repoName, branch, fetchImpl = defaultGitHubFetch() } = params;
  const versions: Record<string, number> = {};
  const refsToCheck = Array.from(new Set(['builds', branch]));

  for (const ref of refsToCheck) {
    try {
      const resp = await fetchImpl(
        `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
          repoName
        )}/contents/plugins.json?ref=${encodeURIComponent(ref)}`,
        { headers: directGitHubHeaders(token) }
      );
      if (!resp.ok) continue;
      const meta = (await resp.json().catch(() => null)) as { content?: string } | null;
      if (!meta?.content) continue;
      const decoded = atob(meta.content.replace(/\s+/g, ''));
      const parsed = JSON.parse(decoded) as unknown;
      if (!Array.isArray(parsed)) continue;
      for (const entry of parsed) {
        if (
          entry &&
          typeof entry === 'object' &&
          typeof (entry as { internalName?: unknown }).internalName === 'string' &&
          typeof (entry as { version?: unknown }).version === 'number'
        ) {
          const name = (entry as { internalName: string }).internalName;
          const ver = Math.floor((entry as { version: number }).version);
          if (ver > (versions[name] || 0)) {
            versions[name] = ver;
          }
        }
      }
    } catch {
      // Best-effort version lookup
    }
  }
  return versions;
}

/**
 * Reads existing remote `module-hashes.json` from the given ref (default `builds`,
 * or the default branch like `main` to detect identical re-syncs before Actions finishes).
 */
export async function fetchExistingModuleHashes(params: {
  token: string;
  owner: string;
  repoName: string;
  ref?: string;
  fetchImpl?: typeof fetch;
}): Promise<ModuleHashesManifest | null> {
  const { token, owner, repoName, ref = 'builds', fetchImpl = defaultGitHubFetch() } = params;
  try {
    const resp = await fetchImpl(
      `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
        repoName
      )}/contents/module-hashes.json?ref=${encodeURIComponent(ref)}`,
      { headers: directGitHubHeaders(token) }
    );
    if (!resp.ok) return null;
    const meta = (await resp.json().catch(() => null)) as { content?: string } | null;
    if (!meta?.content) return null;
    const decoded = atob(meta.content.replace(/\s+/g, ''));
    const parsed = JSON.parse(decoded) as Partial<ModuleHashesManifest> | null;
    if (
      parsed &&
      parsed.schemaVersion === 1 &&
      typeof parsed.rootHash === 'string' &&
      parsed.modules &&
      typeof parsed.modules === 'object'
    ) {
      return parsed as ModuleHashesManifest;
    }
    return null;
  } catch {
    return null;
  }
}

export type AtomicCommitOutcome = 'committed' | 'unchanged' | 'failed';

/**
 * Commits all generated repository files in ONE SINGLE ATOMIC COMMIT via GitHub Git Data API.
 * Prevents GitHub Actions push-burst throttling that otherwise compiles stale `.kt` files
 * before all files finish uploading. If the resulting Git tree SHA matches HEAD's tree SHA,
 * skips creating a commit entirely (`'unchanged'`) so no duplicate Actions run is triggered.
 */
export async function commitFilesAtomically(params: {
  token: string;
  owner: string;
  repoName: string;
  branch: string;
  files: Array<{ path: string; content: string }>;
  message: string;
  onProgress?: (current: number, total: number, filePath: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<AtomicCommitOutcome> {
  const { token, owner, repoName, branch, files, message, onProgress, fetchImpl = defaultGitHubFetch() } = params;
  const baseApi = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repoName
  )}`;
  const headers = directGitHubHeaders(token);

  const refResp = await fetchImpl(`${baseApi}/git/ref/heads/${encodeURIComponent(branch)}`, {
    headers,
  });
  if (!refResp.ok) return 'failed';
  const refData = (await refResp.json().catch(() => null)) as { object?: { sha?: string } } | null;
  const headCommitSha = refData?.object?.sha;
  if (!headCommitSha) return 'failed';

  const commitResp = await fetchImpl(`${baseApi}/git/commits/${headCommitSha}`, { headers });
  if (!commitResp.ok) return 'failed';
  const commitData = (await commitResp.json().catch(() => null)) as {
    tree?: { sha?: string };
  } | null;
  const baseTreeSha = commitData?.tree?.sha;
  if (!baseTreeSha) return 'failed';

  onProgress?.(Math.max(1, Math.floor(files.length * 0.4)), files.length, '打包单次原子提交树...');

  const treeResp = await fetchImpl(`${baseApi}/git/trees`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      base_tree: baseTreeSha,
      tree: files.map((f) => ({
        path: f.path,
        mode: '100644',
        type: 'blob',
        content: f.content,
      })),
    }),
  });
  if (!treeResp.ok) return 'failed';
  const treeData = (await treeResp.json().catch(() => null)) as { sha?: string } | null;
  const newTreeSha = treeData?.sha;
  if (!newTreeSha) return 'failed';

  if (newTreeSha === baseTreeSha) {
    onProgress?.(files.length, files.length, '文件内容与上次同步一致，已跳过重复提交');
    return 'unchanged';
  }

  onProgress?.(Math.max(1, Math.floor(files.length * 0.75)), files.length, '创建 Git 原子提交...');

  const newCommitResp = await fetchImpl(`${baseApi}/git/commits`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      tree: newTreeSha,
      parents: [headCommitSha],
    }),
  });
  if (!newCommitResp.ok) return 'failed';
  const newCommitData = (await newCommitResp.json().catch(() => null)) as { sha?: string } | null;
  const newCommitSha = newCommitData?.sha;
  if (!newCommitSha) return 'failed';

  const patchResp = await fetchImpl(`${baseApi}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sha: newCommitSha, force: false }),
  });
  if (!patchResp.ok) return 'failed';

  onProgress?.(files.length, files.length, files[files.length - 1]?.path || 'done');
  return 'committed';
}

/**
 * Syncs repository JSON, Gradle `.cs3` template, and GitHub Actions workflow
 * directly from the browser / offline Android APK to GitHub's REST API
 * (no backend server or `API_BASE_URL` required).
 */
export async function syncToGitHubDirect(params: {
  token: string;
  owner: string;
  repoName: string;
  config: RepoConfig;
  sites: ExtractedSiteProfile[];
  includeKotlinProviders: boolean;
  onProgress?: (current: number, total: number, filePath: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<GitHubSyncResult> {
  const {
    token: rawToken,
    owner,
    repoName: rawRepoName,
    config,
    sites,
    includeKotlinProviders,
    onProgress,
    fetchImpl = defaultGitHubFetch(),
  } = params;

  const token = rawToken.trim();
  if (!token) {
    throw new Error('请先输入并验证 GitHub 访问令牌');
  }

  const repoCheck = validateGitHubRepoName(rawRepoName);
  if (!repoCheck.ok || !repoCheck.repoName) {
    throw new Error(repoCheck.error || '公开仓库名称格式不正确');
  }
  const repoName = repoCheck.repoName;

  const enabledSites = sites.filter((s) => s && s.enabled);
  if (enabledSites.length === 0) {
    throw new Error('请先在“提取工坊”中提取并启用至少一个视频站点后再同步。');
  }

  let branch = 'main';
  let createdNewRepo = false;

  const repoCheckResp = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`,
    { headers: directGitHubHeaders(token) }
  );

  if (repoCheckResp.status === 401) {
    throw new GitHubAuthError('GitHub 令牌已失效，请重新验证', 401);
  }

  if (repoCheckResp.ok) {
    const existingRepo = (await repoCheckResp.json()) as {
      private?: boolean;
      default_branch?: string;
    };
    if (existingRepo.private) {
      throw new Error(
        `仓库 "${repoName}" 已存在且为私有仓库，CloudStream 无法读取私有仓库。请更换一个新的仓库名称，或在 GitHub 将其改为 Public。`
      );
    }
    branch = existingRepo.default_branch || 'main';
  } else if (repoCheckResp.status === 404) {
    const createResp = await fetchImpl(`${GITHUB_API_BASE}/user/repos`, {
      method: 'POST',
      headers: {
        ...directGitHubHeaders(token),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: repoName,
        description: config.description || 'CloudStream custom video source repository',
        private: false,
        auto_init: true,
      }),
    });

    if (!createResp.ok) {
      const errData = (await createResp.json().catch(() => ({}))) as { message?: string };
      throw new Error(
        `自动创建公开仓库失败 (HTTP ${createResp.status})${
          errData.message ? `：${errData.message}` : ''
        }（请确认令牌勾选了 public_repo 权限）`
      );
    }

    const createdRepo = (await createResp.json()) as { default_branch?: string };
    branch = createdRepo.default_branch || 'main';
    createdNewRepo = true;
    await waitForBranchReady(token, owner, repoName, branch, fetchImpl);
  } else {
    const errData = (await repoCheckResp.json().catch(() => ({}))) as { message?: string };
    throw new Error(
      `检查 GitHub 仓库失败 (HTTP ${repoCheckResp.status})${
        errData.message ? `：${errData.message}` : ''
      }`
    );
  }

  const [existingVersions, existingBuildsHashes, existingMainHashes] = createdNewRepo
    ? [{}, null, null]
    : await Promise.all([
        fetchExistingPluginVersions({ token, owner, repoName, branch, fetchImpl }),
        includeKotlinProviders
          ? fetchExistingModuleHashes({ token, owner, repoName, ref: 'builds', fetchImpl })
          : Promise.resolve(null),
        includeKotlinProviders
          ? fetchExistingModuleHashes({ token, owner, repoName, ref: branch, fetchImpl })
          : Promise.resolve(null),
      ]);

  const prepared = prepareGitHubSyncFiles({
    owner,
    repoName,
    branch,
    config,
    sites: enabledSites,
    includeKotlinProviders,
    existingVersions,
    existingHashes: existingBuildsHashes,
  });

  const commitTime = new Date().toISOString();

  // Deduplication guard: if the remote default branch already holds the exact same sync snapshot
  // (including when the previous GitHub Actions build is still in progress and `builds` hasn't updated yet),
  // skip committing entirely so GitHub Actions will NOT queue or start a duplicate build run.
  if (
    !createdNewRepo &&
    includeKotlinProviders &&
    existingMainHashes?.syncHash &&
    existingMainHashes.syncHash === prepared.syncHash
  ) {
    onProgress?.(prepared.files.length, prepared.files.length, '文件内容与上次同步一致，已跳过重复提交');
    return {
      owner,
      repoName,
      branch,
      createdNewRepo: false,
      repoUrl: prepared.urls.repoUrl,
      actionsUrl: prepared.urls.actionsUrl,
      repoJsonUrl: prepared.urls.repoJsonUrl,
      pluginsJsonUrl: prepared.urls.pluginsJsonUrl,
      sourcesJsonUrl: prepared.urls.sourcesJsonUrl,
      deepLink: prepared.urls.deepLink,
      syncedFiles: [],
      syncedAt: commitTime,
      changedModules: [],
      unchangedModules: Object.keys(prepared.moduleHashes?.modules || {}),
      skippedNoChanges: true,
    };
  }

  const syncedFiles: string[] = [];

  const atomicOutcome = await commitFilesAtomically({
    token,
    owner,
    repoName,
    branch,
    files: prepared.files,
    message: `Sync ${enabledSites.length} CloudStream provider(s) via CloudStream Source Forge (${commitTime})`,
    onProgress,
    fetchImpl,
  }).catch(() => 'failed' as const);

  if (atomicOutcome === 'unchanged') {
    return {
      owner,
      repoName,
      branch,
      createdNewRepo,
      repoUrl: prepared.urls.repoUrl,
      actionsUrl: prepared.urls.actionsUrl,
      repoJsonUrl: prepared.urls.repoJsonUrl,
      pluginsJsonUrl: prepared.urls.pluginsJsonUrl,
      sourcesJsonUrl: prepared.urls.sourcesJsonUrl,
      deepLink: prepared.urls.deepLink,
      syncedFiles: [],
      syncedAt: commitTime,
      ...(includeKotlinProviders
        ? {
            changedModules: [],
            unchangedModules: Object.keys(prepared.moduleHashes?.modules || {}),
          }
        : {}),
      skippedNoChanges: true,
    };
  }

  if (atomicOutcome === 'committed') {
    for (const f of prepared.files) syncedFiles.push(f.path);
  } else {
    for (let i = 0; i < prepared.files.length; i++) {
      const file = prepared.files[i];
      onProgress?.(i + 1, prepared.files.length, file.path);
      await upsertFileDirect({
        token,
        owner,
        repoName,
        branch,
        filePath: file.path,
        content: file.content,
        message: `Sync ${file.path} via CloudStream Source Forge (${commitTime})`,
        fetchImpl,
      });
      syncedFiles.push(file.path);
    }
  }

  return {
    owner,
    repoName,
    branch,
    createdNewRepo,
    repoUrl: prepared.urls.repoUrl,
    actionsUrl: prepared.urls.actionsUrl,
    repoJsonUrl: prepared.urls.repoJsonUrl,
    pluginsJsonUrl: prepared.urls.pluginsJsonUrl,
    sourcesJsonUrl: prepared.urls.sourcesJsonUrl,
    deepLink: prepared.urls.deepLink,
    syncedFiles,
    syncedAt: commitTime,
    ...(includeKotlinProviders
      ? {
          changedModules: prepared.changedModules,
          unchangedModules: prepared.unchangedModules,
        }
      : {}),
  };
}

/**
 * Formats compile duration in Chinese (e.g. `38 秒`, `1 分 42 秒`).
 */
export function formatBuildDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.round(totalSeconds));
  if (sec < 60) return `${sec} 秒`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins < 60) {
    return `${mins} 分 ${String(rem).padStart(2, '0')} 秒`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours} 小时 ${String(remMins).padStart(2, '0')} 分 ${String(rem).padStart(2, '0')} 秒`;
}

interface GitHubWorkflowRunRaw {
  id?: number;
  run_number?: number;
  name?: string;
  path?: string;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
  created_at?: string;
  run_started_at?: string;
  updated_at?: string;
  head_commit?: { message?: string } | null;
}

interface GitHubJobStepRaw {
  name?: string;
  status?: string;
  conclusion?: string | null;
}

interface GitHubJobRaw {
  steps?: GitHubJobStepRaw[];
}

/**
 * Fetches the latest `.github/workflows/build.yml` GitHub Actions run status,
 * active/failed step name, and exact compile duration for `.cs3` extension builds.
 * Works both with a Bearer token (higher rate limit) and unauthenticated on public repos.
 */
export async function fetchGitHubBuildStatus(params: {
  owner: string;
  repoName: string;
  token?: string;
  fetchImpl?: typeof fetch;
}): Promise<GitHubBuildStatus> {
  const { owner, repoName, token, fetchImpl = defaultGitHubFetch() } = params;
  const headers: Record<string, string> = token?.trim()
    ? directGitHubHeaders(token)
    : {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      };
  const checkedAt = new Date().toISOString();
  const baseRepoApi = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repoName
  )}`;

  let runs: GitHubWorkflowRunRaw[] = [];
  const wfResp = await fetchImpl(
    `${baseRepoApi}/actions/workflows/build.yml/runs?per_page=3`,
    { headers }
  );
  if (wfResp.ok) {
    const data = (await wfResp.json().catch(() => ({}))) as {
      workflow_runs?: GitHubWorkflowRunRaw[];
    };
    runs = Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
  } else if (wfResp.status === 404) {
    const allResp = await fetchImpl(`${baseRepoApi}/actions/runs?per_page=5`, { headers });
    if (allResp.ok) {
      const data = (await allResp.json().catch(() => ({}))) as {
        workflow_runs?: GitHubWorkflowRunRaw[];
      };
      const allRuns = Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
      runs = allRuns.filter(
        (r) =>
          (r.path && r.path.endsWith('/build.yml')) ||
          /Build CloudStream Extensions/i.test(r.name || '')
      );
      if (runs.length === 0) runs = allRuns;
    }
  } else if (wfResp.status === 401) {
    throw new GitHubAuthError('GitHub 令牌已失效，请重新验证', 401);
  } else {
    const errData = (await wfResp.json().catch(() => ({}))) as { message?: string };
    throw new Error(
      `查询 .cs3 编译状态失败 (HTTP ${wfResp.status})${
        errData.message ? `：${errData.message}` : ''
      }`
    );
  }

  const latest = runs[0];
  if (!latest || typeof latest.id !== 'number') {
    return {
      found: false,
      status: 'none',
      checkedAt,
    };
  }

  const rawStatus = (latest.status || '').toLowerCase();
  const normalizedStatus: GitHubBuildStatus['status'] =
    rawStatus === 'completed'
      ? 'completed'
      : rawStatus === 'in_progress'
        ? 'in_progress'
        : 'queued';

  const allowedConclusions = new Set([
    'success',
    'failure',
    'cancelled',
    'skipped',
    'timed_out',
    'action_required',
  ]);
  const conclusion =
    latest.conclusion && allowedConclusions.has(latest.conclusion)
      ? (latest.conclusion as GitHubBuildStatus['conclusion'])
      : null;

  const startIso = latest.run_started_at || latest.created_at;
  const endIso = normalizedStatus === 'completed' ? latest.updated_at : undefined;
  let durationSec: number | undefined;
  if (startIso) {
    const startMs = Date.parse(startIso);
    const endMs = endIso ? Date.parse(endIso) : Date.now();
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      durationSec = Math.max(0, Math.round((endMs - startMs) / 1000));
    }
  }

  let stepName: string | undefined;
  if (normalizedStatus === 'in_progress' || conclusion === 'failure') {
    try {
      const jobsResp = await fetchImpl(
        `${baseRepoApi}/actions/runs/${latest.id}/jobs?per_page=1`,
        { headers }
      );
      if (jobsResp.ok) {
        const jobsData = (await jobsResp.json().catch(() => ({}))) as { jobs?: GitHubJobRaw[] };
        const steps = jobsData.jobs?.[0]?.steps || [];
        if (conclusion === 'failure') {
          const failedStep = steps.find((s) => s.conclusion === 'failure');
          if (failedStep?.name) stepName = failedStep.name;
        } else {
          const activeStep = steps.find((s) => s.status === 'in_progress');
          if (activeStep?.name) stepName = activeStep.name;
        }
      }
    } catch {
      // Best-effort step lookup
    }
  }

  return {
    found: true,
    runId: latest.id,
    runNumber: latest.run_number,
    status: normalizedStatus,
    conclusion,
    htmlUrl: latest.html_url,
    createdAt: latest.created_at,
    startedAt: latest.run_started_at,
    updatedAt: latest.updated_at,
    durationSec,
    stepName,
    commitMessage: latest.head_commit?.message?.split('\n')[0],
    checkedAt,
  };
}
