import type { RepoWorkspace, SiteMemoryRecord } from '../types/cloudstream.ts';
import {
  applyFullBackupRestore,
  buildFullBackupPayload,
  parseUnifiedBackupJson,
  serializeFullBackup,
  type FullBackupWorkspaceEntry,
  type UnifiedRestoreMode,
} from './fullBackup.ts';
import {
  GitHubAuthError,
  base64ToUtf8,
  commitFilesAtomically,
  defaultGitHubFetch,
  directGitHubHeaders,
  encodeRepoPath,
  upsertFileDirect,
  waitForBranchReady,
} from './githubDirectSync.ts';
import { validateGitHubRepoName } from './githubSync.ts';
import {
  exportSiteMemoryBundle,
  mergeSiteMemoryRecords,
  parseAndValidateMemoryImport,
} from './siteMemory.ts';
import {
  mergeWatchHistoryItems,
  parseWatchHistoryImportText,
  serializeWatchHistoryExport,
  type WatchHistoryItem,
} from './watchHistory.ts';

const GITHUB_API_BASE = 'https://api.github.com';

export const DEFAULT_CLOUD_SYNC_REPO_NAME = 'cloudstream-forge-sync';
export const CLOUD_SYNC_SCHEMA_VERSION = 1 as const;
export const CLOUD_SYNC_FORMAT = 'github-cloud-sync' as const;

export const CLOUD_SYNC_PATHS = {
  manifest: 'sync-manifest.json',
  workspaces: 'workspaces.json',
  memory: 'site-memory.json',
  watchHistory: 'watch-history.json',
  readme: 'README.md',
} as const;

export interface CloudSyncCounts {
  repoCount: number;
  siteCount: number;
  memoryCount: number;
  historyCount: number;
}

export interface CloudSyncManifest {
  schemaVersion: 1;
  app: 'CloudStreamForge';
  format: 'github-cloud-sync';
  syncedAt: string;
  deviceLabel: string;
  activeWorkspaceGithubRepoName?: string;
  dataHash: string;
  counts: CloudSyncCounts;
  tagColorMap?: Record<string, number>;
}

export interface GitHubCloudPushResult {
  owner: string;
  repoName: string;
  branch: string;
  isPrivate: boolean;
  createdNewRepo: boolean;
  repoUrl: string;
  syncedAt: string;
  deviceLabel: string;
  dataHash: string;
  counts: CloudSyncCounts;
  skippedNoChanges?: boolean;
}

export interface GitHubCloudInspectResult {
  exists: boolean;
  hasManifest: boolean;
  owner: string;
  repoName: string;
  branch: string;
  isPrivate: boolean;
  repoUrl: string;
  syncedAt?: string;
  deviceLabel?: string;
  dataHash?: string;
  counts?: CloudSyncCounts;
}

export interface GitHubCloudPullResult {
  owner: string;
  repoName: string;
  branch: string;
  isPrivate: boolean;
  repoUrl: string;
  syncedAt?: string;
  deviceLabel?: string;
  dataHash?: string;
  activeWorkspaceGithubRepoName?: string;
  workspaces: FullBackupWorkspaceEntry[];
  memoryRecords: SiteMemoryRecord[];
  watchHistory: WatchHistoryItem[];
  tagColorMap: Record<string, number>;
  warnings: string[];
}

export function detectSyncDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Web 浏览器';
  const ua = navigator.userAgent || '';
  if (/Android/i.test(ua)) return 'Android 设备';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS 设备';
  if (/Mac OS X/i.test(ua)) return 'macOS 浏览器';
  if (/Windows/i.test(ua)) return 'Windows 浏览器';
  if (/Linux/i.test(ua)) return 'Linux 浏览器';
  return 'Web 浏览器';
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function sanitizeTagColorMap(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim().slice(0, 64);
    if (key && typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      out[key] = Math.floor(v);
    }
  }
  return out;
}

export function computeCloudSyncDataHash(params: {
  workspaces: FullBackupWorkspaceEntry[];
  memoryRecords: SiteMemoryRecord[];
  watchHistory: WatchHistoryItem[];
  tagColorMap?: Record<string, number>;
}): string {
  const canonical = JSON.stringify({
    workspaces: params.workspaces.map((w) => ({
      label: w.label,
      category: w.category,
      githubRepoName: w.githubRepoName,
      sites: w.sites.map((s) => [s.mainUrl, s.name, s.enabled, s.searchUrlTemplate]),
    })),
    memory: params.memoryRecords.map((m) => [
      m.domain,
      m.lastVerifiedAt,
      m.searchVerified,
      m.playbackVerified,
      m.ignoredStreamHosts || [],
    ]),
    history: params.watchHistory.map((h) => [
      h.id,
      Math.floor(h.currentTimeSeconds),
      h.lastWatchedAt,
      h.tags || [],
    ]),
    tagColorMap: params.tagColorMap || {},
  });
  return fnv1aHex(canonical);
}

/**
 * Packages all app data (repositories & sites, site memory bank, watch history & tag colors)
 * into clean, cookie-free, image-free files ready for a single atomic GitHub commit.
 */
export function buildCloudSyncFiles(params: {
  workspaces: RepoWorkspace[];
  activeWorkspaceId: string;
  memoryRecords: SiteMemoryRecord[];
  watchHistory: WatchHistoryItem[];
  tagColorMap?: Record<string, number>;
  deviceLabel?: string;
  syncedAt?: string;
}): {
  files: Array<{ path: string; content: string }>;
  manifest: CloudSyncManifest;
} {
  const syncedAt = params.syncedAt || new Date().toISOString();
  const deviceLabel = (params.deviceLabel || detectSyncDeviceLabel()).trim().slice(0, 64) || '未知设备';
  const cleanTagColorMap = sanitizeTagColorMap(params.tagColorMap);

  const workspacesPayload = buildFullBackupPayload({
    workspaces: params.workspaces,
    activeWorkspaceId: params.activeWorkspaceId,
    memoryRecords: [],
  });
  workspacesPayload.exportedAt = syncedAt;

  const memoryText = exportSiteMemoryBundle(params.memoryRecords);
  const memoryParsed = JSON.parse(memoryText) as { records?: SiteMemoryRecord[] };
  const cleanMemory = Array.isArray(memoryParsed.records) ? memoryParsed.records : [];

  const historyText = `${serializeWatchHistoryExport(params.watchHistory)}\n`;
  const historyParsed = parseWatchHistoryImportText(historyText);
  const cleanHistory = historyParsed.ok ? historyParsed.items : [];

  const counts: CloudSyncCounts = {
    repoCount: workspacesPayload.workspaces.length,
    siteCount: workspacesPayload.summary.siteCount,
    memoryCount: cleanMemory.length,
    historyCount: cleanHistory.length,
  };

  const dataHash = computeCloudSyncDataHash({
    workspaces: workspacesPayload.workspaces,
    memoryRecords: cleanMemory,
    watchHistory: cleanHistory,
    tagColorMap: cleanTagColorMap,
  });

  const manifest: CloudSyncManifest = {
    schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
    app: 'CloudStreamForge',
    format: CLOUD_SYNC_FORMAT,
    syncedAt,
    deviceLabel,
    ...(workspacesPayload.activeWorkspaceGithubRepoName
      ? { activeWorkspaceGithubRepoName: workspacesPayload.activeWorkspaceGithubRepoName }
      : {}),
    dataHash,
    counts,
    ...(Object.keys(cleanTagColorMap).length > 0 ? { tagColorMap: cleanTagColorMap } : {}),
  };

  const readme = [
    '# 云流源工坊 · GitHub 多端云同步库',
    '',
    '本仓库由 **云流源工坊 (CloudStream Source Forge)** 自动维护，用于跨设备同步仓库、站点配置、记忆库与观看历史。',
    '',
    '| 数据模块 | 数量 | 文件 |',
    '| --- | ---: | --- |',
    `| 分类仓库 | ${counts.repoCount} | \`${CLOUD_SYNC_PATHS.workspaces}\` |`,
    `| 已提取站点 | ${counts.siteCount} | \`${CLOUD_SYNC_PATHS.workspaces}\` |`,
    `| 网站记忆库 | ${counts.memoryCount} | \`${CLOUD_SYNC_PATHS.memory}\` |`,
    `| 观看历史 | ${counts.historyCount} | \`${CLOUD_SYNC_PATHS.watchHistory}\` |`,
    '',
    `- 最近同步时间：\`${syncedAt}\``,
    `- 最近推送设备：\`${deviceLabel}\``,
    '- 安全说明：已自动剥离临时反爬 Cookie、登录令牌、代理密码与本地封面图片缓存，仅保留纯配置与播放进度元数据。',
    '',
  ].join('\n');

  return {
    manifest,
    files: [
      { path: CLOUD_SYNC_PATHS.manifest, content: `${JSON.stringify(manifest, null, 2)}\n` },
      { path: CLOUD_SYNC_PATHS.workspaces, content: serializeFullBackup(workspacesPayload) },
      { path: CLOUD_SYNC_PATHS.memory, content: memoryText },
      { path: CLOUD_SYNC_PATHS.watchHistory, content: historyText },
      { path: CLOUD_SYNC_PATHS.readme, content: readme },
    ],
  };
}

async function readRepoFileUtf8(params: {
  token: string;
  owner: string;
  repoName: string;
  branch: string;
  filePath: string;
  fetchImpl: typeof fetch;
}): Promise<string | null> {
  const { token, owner, repoName, branch, filePath, fetchImpl } = params;
  const headers = directGitHubHeaders(token);
  const baseRepoApi = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repoName
  )}`;
  const resp = await fetchImpl(
    `${baseRepoApi}/contents/${encodeRepoPath(filePath)}?ref=${encodeURIComponent(branch)}`,
    { headers }
  );
  if (resp.status === 404) return null;
  if (resp.status === 401) {
    throw new GitHubAuthError('GitHub 令牌已失效，请重新登录验证', 401);
  }
  if (!resp.ok) {
    const errData = (await resp.json().catch(() => ({}))) as { message?: string };
    throw new Error(
      `读取云端文件 ${filePath} 失败 (HTTP ${resp.status})${
        errData.message ? `：${errData.message}` : ''
      }`
    );
  }

  const meta = (await resp.json().catch(() => null)) as {
    content?: string;
    encoding?: string;
    sha?: string;
  } | null;
  if (meta?.content && meta.encoding === 'base64') {
    return base64ToUtf8(meta.content);
  }

  // Fallback for files larger than 1MB where GitHub Contents API omits inline content
  if (meta?.sha) {
    const blobResp = await fetchImpl(`${baseRepoApi}/git/blobs/${encodeURIComponent(meta.sha)}`, {
      headers,
    });
    if (blobResp.ok) {
      const blob = (await blobResp.json().catch(() => null)) as {
        content?: string;
        encoding?: string;
      } | null;
      if (blob?.content && blob.encoding === 'base64') {
        return base64ToUtf8(blob.content);
      }
    }
  }

  return null;
}

/**
 * Inspects whether the user's cloud sync repository exists and returns its latest sync manifest summary.
 */
export async function inspectCloudSyncOnGitHubDirect(params: {
  token: string;
  owner: string;
  repoName: string;
  fetchImpl?: typeof fetch;
}): Promise<GitHubCloudInspectResult> {
  const { token: rawToken, owner, repoName: rawRepoName, fetchImpl = defaultGitHubFetch() } = params;
  const token = rawToken.trim();
  if (!token) {
    throw new GitHubAuthError('请先登录 GitHub 账号', 401);
  }
  const repoCheck = validateGitHubRepoName(rawRepoName);
  if (!repoCheck.ok || !repoCheck.repoName) {
    throw new Error(repoCheck.error || '云同步仓库名称格式不正确');
  }
  const repoName = repoCheck.repoName;
  const repoUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;

  const repoResp = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`,
    { headers: directGitHubHeaders(token) }
  );
  if (repoResp.status === 401) {
    throw new GitHubAuthError('GitHub 令牌已失效，请重新登录验证', 401);
  }
  if (repoResp.status === 404) {
    return {
      exists: false,
      hasManifest: false,
      owner,
      repoName,
      branch: 'main',
      isPrivate: true,
      repoUrl,
    };
  }
  if (!repoResp.ok) {
    const errData = (await repoResp.json().catch(() => ({}))) as { message?: string };
    throw new Error(
      `检查云同步仓库失败 (HTTP ${repoResp.status})${errData.message ? `：${errData.message}` : ''}`
    );
  }

  const repoMeta = (await repoResp.json()) as { private?: boolean; default_branch?: string };
  const branch = repoMeta.default_branch || 'main';
  const isPrivate = Boolean(repoMeta.private);

  const manifestRaw = await readRepoFileUtf8({
    token,
    owner,
    repoName,
    branch,
    filePath: CLOUD_SYNC_PATHS.manifest,
    fetchImpl,
  });

  if (!manifestRaw) {
    return {
      exists: true,
      hasManifest: false,
      owner,
      repoName,
      branch,
      isPrivate,
      repoUrl,
    };
  }

  try {
    const parsed = JSON.parse(manifestRaw) as Partial<CloudSyncManifest>;
    return {
      exists: true,
      hasManifest: true,
      owner,
      repoName,
      branch,
      isPrivate,
      repoUrl,
      syncedAt: typeof parsed.syncedAt === 'string' ? parsed.syncedAt : undefined,
      deviceLabel: typeof parsed.deviceLabel === 'string' ? parsed.deviceLabel : undefined,
      dataHash: typeof parsed.dataHash === 'string' ? parsed.dataHash : undefined,
      counts:
        parsed.counts && typeof parsed.counts === 'object'
          ? {
              repoCount: Number(parsed.counts.repoCount) || 0,
              siteCount: Number(parsed.counts.siteCount) || 0,
              memoryCount: Number(parsed.counts.memoryCount) || 0,
              historyCount: Number(parsed.counts.historyCount) || 0,
            }
          : undefined,
    };
  } catch {
    return {
      exists: true,
      hasManifest: false,
      owner,
      repoName,
      branch,
      isPrivate,
      repoUrl,
    };
  }
}

/**
 * Pushes ALL workspaces & sites, site memory bank, and watch history into ONE GitHub repository
 * in a single atomic commit (auto-creates a private repo by default if it does not exist yet).
 */
export async function pushCloudSyncToGitHubDirect(params: {
  token: string;
  owner: string;
  repoName: string;
  isPrivate?: boolean;
  workspaces: RepoWorkspace[];
  activeWorkspaceId: string;
  memoryRecords: SiteMemoryRecord[];
  watchHistory: WatchHistoryItem[];
  tagColorMap?: Record<string, number>;
  deviceLabel?: string;
  onProgress?: (stepText: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<GitHubCloudPushResult> {
  const {
    token: rawToken,
    owner,
    repoName: rawRepoName,
    isPrivate: desiredPrivate = true,
    workspaces,
    activeWorkspaceId,
    memoryRecords,
    watchHistory,
    tagColorMap,
    deviceLabel,
    onProgress,
    fetchImpl = defaultGitHubFetch(),
  } = params;

  const token = rawToken.trim();
  if (!token) {
    throw new GitHubAuthError('请先登录 GitHub 账号后再推送云同步数据', 401);
  }

  const repoCheck = validateGitHubRepoName(rawRepoName);
  if (!repoCheck.ok || !repoCheck.repoName) {
    throw new Error(repoCheck.error || '云同步仓库名称格式不正确');
  }
  const repoName = repoCheck.repoName;
  const repoUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;

  onProgress?.('正在检查云同步仓库...');

  let branch = 'main';
  let actualPrivate = desiredPrivate;
  let createdNewRepo = false;

  const repoResp = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`,
    { headers: directGitHubHeaders(token) }
  );

  if (repoResp.status === 401) {
    throw new GitHubAuthError('GitHub 令牌已失效，请重新登录验证', 401);
  }

  if (repoResp.ok) {
    const existingRepo = (await repoResp.json()) as {
      private?: boolean;
      default_branch?: string;
    };
    branch = existingRepo.default_branch || 'main';
    actualPrivate = Boolean(existingRepo.private);
  } else if (repoResp.status === 404) {
    onProgress?.(desiredPrivate ? '正在自动创建私有同步仓库...' : '正在自动创建公开同步仓库...');
    const createResp = await fetchImpl(`${GITHUB_API_BASE}/user/repos`, {
      method: 'POST',
      headers: {
        ...directGitHubHeaders(token),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: repoName,
        description: 'CloudStream Source Forge 多端云同步库（仓库 / 站点 / 记忆库 / 观看历史）',
        private: desiredPrivate,
        auto_init: true,
      }),
    });

    if (!createResp.ok) {
      const errData = (await createResp.json().catch(() => ({}))) as { message?: string };
      if ((createResp.status === 403 || createResp.status === 404) && desiredPrivate) {
        const detail = errData.message ? `（GitHub 返回：${errData.message}）` : '';
        throw new Error(
          `创建私有同步库失败 (HTTP ${createResp.status})${detail}：经典令牌（ghp_）需勾选完整 repo 权限（仅 public_repo 不支持私有库）；精细令牌（github_pat_）需开启 Administration 与 Contents 读写权限。可重新授权/生成令牌，或先取消勾选「私有库」以公开库模式测试。`
        );
      }
      throw new Error(
        `自动创建云同步仓库失败 (HTTP ${createResp.status})${
          errData.message ? `：${errData.message}` : ''
        }`
      );
    }

    const createdRepo = (await createResp.json()) as {
      private?: boolean;
      default_branch?: string;
    };
    branch = createdRepo.default_branch || 'main';
    actualPrivate = Boolean(createdRepo.private);
    createdNewRepo = true;
    await waitForBranchReady(token, owner, repoName, branch, fetchImpl);
  } else {
    const errData = (await repoResp.json().catch(() => ({}))) as { message?: string };
    throw new Error(
      `检查云同步仓库失败 (HTTP ${repoResp.status})${errData.message ? `：${errData.message}` : ''}`
    );
  }

  onProgress?.('正在打包仓库、站点、记忆库与观看历史...');
  const { files, manifest } = buildCloudSyncFiles({
    workspaces,
    activeWorkspaceId,
    memoryRecords,
    watchHistory,
    tagColorMap,
    deviceLabel,
  });

  // Check if remote dataHash already matches local dataHash (skip duplicate commit when data is identical)
  if (!createdNewRepo) {
    try {
      const existingManifestRaw = await readRepoFileUtf8({
        token,
        owner,
        repoName,
        branch,
        filePath: CLOUD_SYNC_PATHS.manifest,
        fetchImpl,
      });
      if (existingManifestRaw) {
        const remoteManifest = JSON.parse(existingManifestRaw) as Partial<CloudSyncManifest>;
        if (remoteManifest.dataHash && remoteManifest.dataHash === manifest.dataHash) {
          onProgress?.('本地与云端数据完全一致，已跳过重复提交');
          return {
            owner,
            repoName,
            branch,
            isPrivate: actualPrivate,
            createdNewRepo: false,
            repoUrl,
            syncedAt: remoteManifest.syncedAt || manifest.syncedAt,
            deviceLabel: remoteManifest.deviceLabel || manifest.deviceLabel,
            dataHash: manifest.dataHash,
            counts: manifest.counts,
            skippedNoChanges: true,
          };
        }
      }
    } catch {
      // Best-effort hash comparison
    }
  }

  const commitMessage = `CloudSync (${manifest.deviceLabel}): ${manifest.counts.repoCount} repos, ${manifest.counts.siteCount} sites, ${manifest.counts.memoryCount} memories, ${manifest.counts.historyCount} history (${manifest.syncedAt})`;

  onProgress?.('正在原子推送到 GitHub 云同步库...');
  const atomicOutcome = await commitFilesAtomically({
    token,
    owner,
    repoName,
    branch,
    files,
    message: commitMessage,
    onProgress: (_cur, _total, text) => onProgress?.(text),
    fetchImpl,
  }).catch(() => 'failed' as const);

  if (atomicOutcome === 'failed') {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      onProgress?.(`正在写入 ${f.path} (${i + 1}/${files.length})...`);
      await upsertFileDirect({
        token,
        owner,
        repoName,
        branch,
        filePath: f.path,
        content: f.content,
        message: commitMessage,
        fetchImpl,
      });
    }
  }

  return {
    owner,
    repoName,
    branch,
    isPrivate: actualPrivate,
    createdNewRepo,
    repoUrl,
    syncedAt: manifest.syncedAt,
    deviceLabel: manifest.deviceLabel,
    dataHash: manifest.dataHash,
    counts: manifest.counts,
    skippedNoChanges: atomicOutcome === 'unchanged',
  };
}

/**
 * Pulls repositories & sites, site memory bank, and watch history from the user's GitHub sync repository.
 */
export async function pullCloudSyncFromGitHubDirect(params: {
  token: string;
  owner: string;
  repoName: string;
  onProgress?: (stepText: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<GitHubCloudPullResult> {
  const { token: rawToken, owner, repoName: rawRepoName, onProgress, fetchImpl = defaultGitHubFetch() } = params;
  const token = rawToken.trim();
  if (!token) {
    throw new GitHubAuthError('请先登录 GitHub 账号后再拉取云同步数据', 401);
  }
  const repoCheck = validateGitHubRepoName(rawRepoName);
  if (!repoCheck.ok || !repoCheck.repoName) {
    throw new Error(repoCheck.error || '云同步仓库名称格式不正确');
  }
  const repoName = repoCheck.repoName;
  const repoUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;

  onProgress?.('正在连接云同步仓库...');
  const repoResp = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`,
    { headers: directGitHubHeaders(token) }
  );
  if (repoResp.status === 401) {
    throw new GitHubAuthError('GitHub 令牌已失效，请重新登录验证', 401);
  }
  if (repoResp.status === 404) {
    throw new Error(
      `未找到云同步仓库 "${owner}/${repoName}"。请确认仓库名称无误，或先在已有数据的设备上执行一次「一键 Push」；若是私有库，请确保当前登录令牌具备 repo 权限。`
    );
  }
  if (!repoResp.ok) {
    const errData = (await repoResp.json().catch(() => ({}))) as { message?: string };
    throw new Error(
      `读取云同步仓库失败 (HTTP ${repoResp.status})${errData.message ? `：${errData.message}` : ''}`
    );
  }

  const repoMeta = (await repoResp.json()) as { private?: boolean; default_branch?: string };
  const branch = repoMeta.default_branch || 'main';
  const isPrivate = Boolean(repoMeta.private);

  onProgress?.('正在拉取仓库、站点、记忆库与观看历史...');
  const [manifestRaw, workspacesRaw, memoryRaw, historyRaw] = await Promise.all([
    readRepoFileUtf8({ token, owner, repoName, branch, filePath: CLOUD_SYNC_PATHS.manifest, fetchImpl }),
    readRepoFileUtf8({ token, owner, repoName, branch, filePath: CLOUD_SYNC_PATHS.workspaces, fetchImpl }),
    readRepoFileUtf8({ token, owner, repoName, branch, filePath: CLOUD_SYNC_PATHS.memory, fetchImpl }),
    readRepoFileUtf8({ token, owner, repoName, branch, filePath: CLOUD_SYNC_PATHS.watchHistory, fetchImpl }),
  ]);

  if (!manifestRaw && !workspacesRaw && !memoryRaw && !historyRaw) {
    throw new Error(
      `仓库 "${owner}/${repoName}" 中尚未找到任何云同步数据文件，请先在另一台设备上执行一次「一键 Push」。`
    );
  }

  const warnings: string[] = [];
  let manifest: Partial<CloudSyncManifest> = {};
  if (manifestRaw) {
    try {
      manifest = JSON.parse(manifestRaw) as Partial<CloudSyncManifest>;
    } catch {
      warnings.push('sync-manifest.json 格式异常，已按数据文件直接解析');
    }
  }

  let workspaces: FullBackupWorkspaceEntry[] = [];
  let activeWorkspaceGithubRepoName =
    typeof manifest.activeWorkspaceGithubRepoName === 'string'
      ? manifest.activeWorkspaceGithubRepoName
      : undefined;
  if (workspacesRaw) {
    const parsedWs = parseUnifiedBackupJson(workspacesRaw);
    if (parsedWs.ok && parsedWs.data.kind === 'full-backup') {
      workspaces = parsedWs.data.workspaces;
      if (!activeWorkspaceGithubRepoName && parsedWs.data.activeWorkspaceGithubRepoName) {
        activeWorkspaceGithubRepoName = parsedWs.data.activeWorkspaceGithubRepoName;
      }
      warnings.push(...parsedWs.data.warnings);
    } else if (!parsedWs.ok) {
      // Allow gracefully empty workspaces array inside workspaces.json
      try {
        const rawObj = JSON.parse(workspacesRaw) as { workspaces?: unknown[] };
        if (!(Array.isArray(rawObj?.workspaces) && rawObj.workspaces.length === 0)) {
          warnings.push(`仓库数据解析提示：${parsedWs.error}`);
        }
      } catch {
        warnings.push(`仓库数据解析提示：${parsedWs.error}`);
      }
    }
  }

  let memoryRecords: SiteMemoryRecord[] = [];
  if (memoryRaw) {
    const parsedMem = parseAndValidateMemoryImport(memoryRaw);
    if (parsedMem.ok) {
      memoryRecords = parsedMem.records;
      if (parsedMem.skippedCount > 0) {
        warnings.push(`已跳过 ${parsedMem.skippedCount} 条无效记忆库记录`);
      }
    } else {
      warnings.push(`记忆库解析提示：${parsedMem.error}`);
    }
  }

  let watchHistory: WatchHistoryItem[] = [];
  if (historyRaw) {
    const parsedHist = parseWatchHistoryImportText(historyRaw);
    if (parsedHist.ok) {
      watchHistory = parsedHist.items;
    } else {
      warnings.push(`观看历史解析提示：${parsedHist.error}`);
    }
  }

  const tagColorMap = sanitizeTagColorMap(manifest.tagColorMap);

  return {
    owner,
    repoName,
    branch,
    isPrivate,
    repoUrl,
    syncedAt: typeof manifest.syncedAt === 'string' ? manifest.syncedAt : undefined,
    deviceLabel: typeof manifest.deviceLabel === 'string' ? manifest.deviceLabel : undefined,
    dataHash: typeof manifest.dataHash === 'string' ? manifest.dataHash : undefined,
    activeWorkspaceGithubRepoName,
    workspaces,
    memoryRecords,
    watchHistory,
    tagColorMap,
    warnings,
  };
}

/**
 * Pure applier that merges or replaces local workspaces, site memory bank, watch history,
 * and tag colors from a pulled GitHub cloud sync snapshot.
 */
export function applyCloudSyncPull(params: {
  localWorkspaces: RepoWorkspace[];
  localActiveWorkspaceId: string;
  localMemoryRecords: SiteMemoryRecord[];
  localWatchHistory: WatchHistoryItem[];
  localTagColorMap: Record<string, number>;
  pulled: GitHubCloudPullResult;
  mode: UnifiedRestoreMode;
  includeWorkspaces?: boolean;
  includeMemory?: boolean;
  includeHistory?: boolean;
}): {
  workspaces: RepoWorkspace[];
  activeWorkspaceId: string;
  memoryRecords: SiteMemoryRecord[];
  watchHistory: WatchHistoryItem[];
  tagColorMap: Record<string, number>;
  summary: {
    restoredRepoCount: number;
    restoredSiteCount: number;
    restoredMemoryCount: number;
    restoredHistoryCount: number;
  };
} {
  const {
    localWorkspaces,
    localActiveWorkspaceId,
    localMemoryRecords,
    localWatchHistory,
    localTagColorMap,
    pulled,
    mode,
    includeWorkspaces = true,
    includeMemory = true,
    includeHistory = true,
  } = params;

  let nextWorkspaces = localWorkspaces;
  let nextActiveId = localActiveWorkspaceId;
  let restoredRepoCount = 0;
  let restoredSiteCount = 0;

  if (includeWorkspaces && pulled.workspaces.length > 0) {
    const applied = applyFullBackupRestore({
      workspaces: localWorkspaces,
      activeWorkspaceId: localActiveWorkspaceId,
      memoryRecords: localMemoryRecords,
      parsed: {
        kind: 'full-backup',
        exportedAt: pulled.syncedAt,
        activeWorkspaceGithubRepoName: pulled.activeWorkspaceGithubRepoName,
        workspaces: pulled.workspaces,
        memoryRecords: [],
        warnings: [],
      },
      mode,
      includeMemory: false,
    });
    nextWorkspaces = applied.workspaces;
    nextActiveId = applied.activeWorkspaceId;
    restoredRepoCount = applied.summary.restoredRepoCount;
    restoredSiteCount = applied.summary.restoredSiteCount;
  }

  const nextMemory = includeMemory
    ? mergeSiteMemoryRecords(localMemoryRecords, pulled.memoryRecords, mode)
    : localMemoryRecords;
  const restoredMemoryCount = includeMemory ? pulled.memoryRecords.length : 0;

  const nextHistory = includeHistory
    ? mode === 'replace'
      ? pulled.watchHistory
      : mergeWatchHistoryItems(localWatchHistory, pulled.watchHistory)
    : localWatchHistory;
  const restoredHistoryCount = includeHistory ? pulled.watchHistory.length : 0;

  const nextTagColorMap = includeHistory
    ? mode === 'replace'
      ? { ...pulled.tagColorMap }
      : { ...pulled.tagColorMap, ...localTagColorMap }
    : localTagColorMap;

  return {
    workspaces: nextWorkspaces,
    activeWorkspaceId: nextActiveId,
    memoryRecords: nextMemory,
    watchHistory: nextHistory,
    tagColorMap: nextTagColorMap,
    summary: {
      restoredRepoCount,
      restoredSiteCount,
      restoredMemoryCount,
      restoredHistoryCount,
    },
  };
}
