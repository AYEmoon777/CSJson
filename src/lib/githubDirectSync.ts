import { prepareGitHubSyncFiles, validateGitHubRepoName } from './githubSync.ts';
import type {
  ExtractedSiteProfile,
  GitHubSyncResult,
  GitHubUserInfo,
  RepoConfig,
} from '../types/cloudstream.ts';

const GITHUB_API_BASE = 'https://api.github.com';

export const GITHUB_CREATE_TOKEN_URL =
  'https://github.com/settings/tokens/new?scopes=public_repo,workflow&description=CloudStreamForge';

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

function directGitHubHeaders(token: string): Record<string, string> {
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

function encodeRepoPath(filePath: string): string {
  return filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

async function waitForBranchReady(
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

async function upsertFileDirect(params: {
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

function normalizeGitHubToken(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/^(?:Bearer|token)\s+/i, '')
    .trim();
}

export async function verifyGitHubToken(
  rawToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<GitHubUserInfo> {
  const token = normalizeGitHubToken(rawToken);
  if (!token) {
    throw new Error('请粘贴 GitHub Personal Access Token（访问令牌）');
  }

  const resp = await fetchImpl(`${GITHUB_API_BASE}/user`, {
    headers: directGitHubHeaders(token),
  });
  if (resp.status === 401) {
    throw new GitHubAuthError('GitHub 令牌无效或已过期，请重新生成后粘贴', 401);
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
    fetchImpl = fetch,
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

  const prepared = prepareGitHubSyncFiles({
    owner,
    repoName,
    branch,
    config,
    sites: enabledSites,
    includeKotlinProviders,
  });

  const commitTime = new Date().toISOString();
  const syncedFiles: string[] = [];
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
  };
}
