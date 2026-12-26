import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  CloudDownload,
  CloudUpload,
  ExternalLink,
  Globe,
  Loader2,
  Lock,
  RefreshCw,
  Smartphone,
} from 'lucide-react';
import type { GitHubUserInfo, RepoWorkspace, SiteMemoryRecord } from '../types/cloudstream';
import type { UnifiedRestoreMode } from '../lib/fullBackup';
import type { WatchHistoryItem } from '../lib/watchHistory';
import { loadTagColorMap } from '../lib/watchHistory';
import { apiUrl } from '../lib/api';
import { proxyAwareFetch } from '../lib/nativeBrowser';
import { GITHUB_CREATE_TOKEN_URL, GitHubAuthError } from '../lib/githubDirectSync';
import { validateGitHubRepoName } from '../lib/githubSync';
import {
  DEFAULT_CLOUD_SYNC_REPO_NAME,
  buildCloudSyncFiles,
  detectSyncDeviceLabel,
  inspectCloudSyncOnGitHubDirect,
  pullCloudSyncFromGitHubDirect,
  pushCloudSyncToGitHubDirect,
  type GitHubCloudInspectResult,
  type GitHubCloudPullResult,
  type GitHubCloudPushResult,
} from '../lib/githubCloudSync';

const STORAGE_CLOUD_SYNC_REPO_KEY = 'cloudstream_forge_cloud_sync_repo_v1';
const STORAGE_CLOUD_SYNC_PRIVATE_KEY = 'cloudstream_forge_cloud_sync_private_v1';
const STORAGE_CLOUD_SYNC_LAST_META_KEY = 'cloudstream_forge_cloud_sync_last_v1';
const GITHUB_TOKENS_SETTINGS_URL = 'https://github.com/settings/tokens';

function isPrivateRepoScopeError(text: string): boolean {
  return /public_repo|私有同步库|repo\s*权限|HTTP\s*403/i.test(text);
}

function isTokenAuthOrScopeError(text: string): boolean {
  return isPrivateRepoScopeError(text) || /令牌已失效|重新登录|重新授权|401/.test(text);
}

interface SavedSyncMeta {
  lastPushAt?: string;
  lastPullAt?: string;
  repoName?: string;
}

function loadSavedSyncRepoName(): string {
  try {
    return localStorage.getItem(STORAGE_CLOUD_SYNC_REPO_KEY)?.trim() || DEFAULT_CLOUD_SYNC_REPO_NAME;
  } catch {
    return DEFAULT_CLOUD_SYNC_REPO_NAME;
  }
}

function loadSavedSyncPrivate(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_CLOUD_SYNC_PRIVATE_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

function loadSavedSyncMeta(): SavedSyncMeta {
  try {
    const raw = localStorage.getItem(STORAGE_CLOUD_SYNC_LAST_META_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SavedSyncMeta;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveSyncMeta(next: SavedSyncMeta): void {
  try {
    localStorage.setItem(STORAGE_CLOUD_SYNC_LAST_META_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
}

function formatSyncTime(iso?: string): string {
  if (!iso) return '尚未同步';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface GitHubCloudSyncCardProps {
  connected: boolean;
  user: GitHubUserInfo | null;
  useDirectApi: boolean;
  getDirectToken: (options?: { forceRefresh?: boolean }) => Promise<string | null>;
  onAuthExpired?: () => void;
  workspaces: RepoWorkspace[];
  activeWorkspaceId: string;
  memoryRecords: SiteMemoryRecord[];
  watchHistory: WatchHistoryItem[];
  onApplyPullResult: (params: {
    pulled: GitHubCloudPullResult;
    mode: UnifiedRestoreMode;
    includeWorkspaces: boolean;
    includeMemory: boolean;
    includeHistory: boolean;
  }) => {
    restoredRepoCount: number;
    restoredSiteCount: number;
    restoredMemoryCount: number;
    restoredHistoryCount: number;
  };
  onNotify?: (msg: string) => void;
}

export function GitHubCloudSyncCard({
  connected,
  user,
  useDirectApi,
  getDirectToken,
  onAuthExpired,
  workspaces,
  activeWorkspaceId,
  memoryRecords,
  watchHistory,
  onApplyPullResult,
  onNotify,
}: GitHubCloudSyncCardProps) {
  const [syncRepoName, setSyncRepoName] = useState<string>(loadSavedSyncRepoName);
  const [preferPrivate, setPreferPrivate] = useState<boolean>(loadSavedSyncPrivate);
  const [pullMode, setPullMode] = useState<UnifiedRestoreMode>('merge');
  const [includeWorkspaces, setIncludeWorkspaces] = useState<boolean>(true);
  const [includeMemory, setIncludeMemory] = useState<boolean>(true);
  const [includeHistory, setIncludeHistory] = useState<boolean>(true);

  const [inspectResult, setInspectResult] = useState<GitHubCloudInspectResult | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [pulling, setPulling] = useState(false);
  const [progressText, setProgressText] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{
    tone: 'success' | 'info' | 'error';
    text: string;
  } | null>(null);
  const [lastMeta, setLastMeta] = useState<SavedSyncMeta>(loadSavedSyncMeta);

  const autoInspectedKeyRef = useRef<string>('');

  // Persist user preferences locally
  useEffect(() => {
    try {
      const clean = syncRepoName.trim();
      if (clean) localStorage.setItem(STORAGE_CLOUD_SYNC_REPO_KEY, clean);
    } catch {
      // ignore
    }
  }, [syncRepoName]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_CLOUD_SYNC_PRIVATE_KEY, preferPrivate ? '1' : '0');
    } catch {
      // ignore
    }
  }, [preferPrivate]);

  // Compute local summary & deterministic dataHash for live diff comparison against cloud
  const localSnapshot = useMemo(() => {
    const { manifest } = buildCloudSyncFiles({
      workspaces,
      activeWorkspaceId,
      memoryRecords,
      watchHistory,
      tagColorMap: loadTagColorMap(),
      syncedAt: '1970-01-01T00:00:00.000Z',
    });
    return {
      counts: manifest.counts,
      dataHash: manifest.dataHash,
    };
  }, [workspaces, activeWorkspaceId, memoryRecords, watchHistory]);

  const isInSyncWithCloud = Boolean(
    inspectResult?.hasManifest &&
      inspectResult.dataHash &&
      inspectResult.dataHash === localSnapshot.dataHash
  );

  const runInspect = useCallback(
    async (silent = false) => {
      if (!connected || !user) return;
      const check = validateGitHubRepoName(syncRepoName);
      if (!check.ok || !check.repoName) {
        if (!silent) {
          setStatusMessage({ tone: 'error', text: check.error || '云同步仓库名称格式不正确' });
        }
        return;
      }
      setInspecting(true);
      if (!silent) setStatusMessage(null);
      try {
        let res: GitHubCloudInspectResult;
        if (useDirectApi) {
          const token = await getDirectToken();
          if (!token) {
            throw new GitHubAuthError('请先登录 GitHub 账号', 401);
          }
          try {
            res = await inspectCloudSyncOnGitHubDirect({
              token,
              owner: user.login,
              repoName: check.repoName,
            });
          } catch (directErr) {
            if (directErr instanceof GitHubAuthError && directErr.status === 401) {
              const refreshed = await getDirectToken({ forceRefresh: true });
              if (refreshed && refreshed !== token) {
                res = await inspectCloudSyncOnGitHubDirect({
                  token: refreshed,
                  owner: user.login,
                  repoName: check.repoName,
                });
              } else {
                throw directErr;
              }
            } else {
              throw directErr;
            }
          }
        } else {
          const resp = await proxyAwareFetch(
            apiUrl(`/api/github/cloud-sync/inspect?repo=${encodeURIComponent(check.repoName)}`),
            { credentials: 'include' },
            true
          );
          const data = (await resp.json().catch(() => ({}))) as Partial<GitHubCloudInspectResult> & {
            error?: string;
          };
          if (resp.status === 401) {
            throw new GitHubAuthError(data.error || 'GitHub 登录已失效，请重新登录', 401);
          }
          if (!resp.ok) {
            throw new Error(data.error || `检查云端状态失败 (HTTP ${resp.status})`);
          }
          res = data as GitHubCloudInspectResult;
        }
        setInspectResult(res);
      } catch (err) {
        if (err instanceof GitHubAuthError && err.status === 401) {
          onAuthExpired?.();
        }
        if (!silent) {
          setStatusMessage({
            tone: 'error',
            text: err instanceof Error ? err.message : '检查云端同步库状态失败',
          });
        }
      } finally {
        setInspecting(false);
      }
    },
    [connected, user, syncRepoName, useDirectApi, getDirectToken, onAuthExpired]
  );

  // Auto-inspect once when GitHub connects
  useEffect(() => {
    if (!connected || !user?.login) {
      setInspectResult(null);
      autoInspectedKeyRef.current = '';
      return;
    }
    const key = `${user.login}/${syncRepoName.trim()}`;
    if (autoInspectedKeyRef.current === key) return;
    const check = validateGitHubRepoName(syncRepoName);
    if (!check.ok) return;
    autoInspectedKeyRef.current = key;
    void runInspect(true);
  }, [connected, user?.login, syncRepoName, runInspect]);

  async function handlePush() {
    if (!connected || !user || pushing || pulling) return;
    const check = validateGitHubRepoName(syncRepoName);
    if (!check.ok || !check.repoName) {
      setStatusMessage({ tone: 'error', text: check.error || '云同步仓库名称格式不正确' });
      return;
    }

    setPushing(true);
    setStatusMessage(null);
    setProgressText('准备推送全量云同步数据...');

    try {
      const deviceLabel = detectSyncDeviceLabel();
      const tagColorMap = loadTagColorMap();
      let res: GitHubCloudPushResult;

      if (useDirectApi) {
        const token = await getDirectToken();
        if (!token) {
          throw new GitHubAuthError('请先登录 GitHub 账号后再推送', 401);
        }
        const validRepoName = check.repoName;
        const runPush = (tk: string) =>
          pushCloudSyncToGitHubDirect({
            token: tk,
            owner: user.login,
            repoName: validRepoName,
            isPrivate: preferPrivate,
            workspaces,
            activeWorkspaceId,
            memoryRecords,
            watchHistory,
            tagColorMap,
            deviceLabel,
            onProgress: (txt) => setProgressText(txt),
          });
        try {
          res = await runPush(token);
        } catch (directErr) {
          if (directErr instanceof GitHubAuthError && directErr.status === 401) {
            const refreshed = await getDirectToken({ forceRefresh: true });
            if (refreshed && refreshed !== token) {
              res = await runPush(refreshed);
            } else {
              throw directErr;
            }
          } else {
            throw directErr;
          }
        }
      } else {
        setProgressText('正在通过服务端推送到 GitHub 云同步库...');
        const resp = await proxyAwareFetch(
          apiUrl('/api/github/cloud-sync/push'),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
              repoName: check.repoName,
              isPrivate: preferPrivate,
              workspaces,
              activeWorkspaceId,
              memoryRecords,
              watchHistory,
              tagColorMap,
              deviceLabel,
            }),
          },
          true
        );
        const data = (await resp.json().catch(() => ({}))) as Partial<GitHubCloudPushResult> & {
          error?: string;
        };
        if (resp.status === 401) {
          throw new GitHubAuthError(data.error || 'GitHub 登录已失效，请重新登录', 401);
        }
        if (!resp.ok) {
          throw new Error(data.error || `推送云同步失败 (HTTP ${resp.status})`);
        }
        res = data as GitHubCloudPushResult;
      }

      setInspectResult({
        exists: true,
        hasManifest: true,
        owner: res.owner,
        repoName: res.repoName,
        branch: res.branch,
        isPrivate: res.isPrivate,
        repoUrl: res.repoUrl,
        syncedAt: res.syncedAt,
        deviceLabel: res.deviceLabel,
        dataHash: res.dataHash,
        counts: res.counts,
      });

      const nextMeta: SavedSyncMeta = {
        ...lastMeta,
        lastPushAt: res.syncedAt,
        repoName: res.repoName,
      };
      setLastMeta(nextMeta);
      saveSyncMeta(nextMeta);

      const msg = res.skippedNoChanges
        ? `本地与云端库 ${res.repoName} 数据已完全一致，无需重复提交`
        : `${res.createdNewRepo ? `已自动创建${res.isPrivate ? '私有' : '公开'}同步库并` : '已'}推送 ${res.counts.repoCount} 个仓库、${res.counts.siteCount} 个站点、${res.counts.memoryCount} 条记忆与 ${res.counts.historyCount} 条历史到 GitHub`;

      setStatusMessage({ tone: res.skippedNoChanges ? 'info' : 'success', text: msg });
      onNotify?.(msg);
    } catch (err) {
      if (err instanceof GitHubAuthError && err.status === 401) {
        onAuthExpired?.();
      }
      setStatusMessage({
        tone: 'error',
        text: err instanceof Error ? err.message : '推送到 GitHub 云同步库失败',
      });
    } finally {
      setPushing(false);
      setProgressText(null);
    }
  }

  async function handlePull() {
    if (!connected || !user || pushing || pulling) return;
    if (!includeWorkspaces && !includeMemory && !includeHistory) {
      setStatusMessage({ tone: 'error', text: '请至少勾选一项要拉取的数据模块' });
      return;
    }
    const check = validateGitHubRepoName(syncRepoName);
    if (!check.ok || !check.repoName) {
      setStatusMessage({ tone: 'error', text: check.error || '云同步仓库名称格式不正确' });
      return;
    }

    setPulling(true);
    setStatusMessage(null);
    setProgressText('正在从 GitHub 拉取云端同步快照...');

    try {
      let pulled: GitHubCloudPullResult;
      if (useDirectApi) {
        const token = await getDirectToken();
        if (!token) {
          throw new GitHubAuthError('请先登录 GitHub 账号后再拉取', 401);
        }
        const validRepoName = check.repoName;
        const runPull = (tk: string) =>
          pullCloudSyncFromGitHubDirect({
            token: tk,
            owner: user.login,
            repoName: validRepoName,
            onProgress: (txt) => setProgressText(txt),
          });
        try {
          pulled = await runPull(token);
        } catch (directErr) {
          if (directErr instanceof GitHubAuthError && directErr.status === 401) {
            const refreshed = await getDirectToken({ forceRefresh: true });
            if (refreshed && refreshed !== token) {
              pulled = await runPull(refreshed);
            } else {
              throw directErr;
            }
          } else {
            throw directErr;
          }
        }
      } else {
        const resp = await proxyAwareFetch(
          apiUrl(`/api/github/cloud-sync/pull?repo=${encodeURIComponent(check.repoName)}`),
          { credentials: 'include' },
          true
        );
        const data = (await resp.json().catch(() => ({}))) as Partial<GitHubCloudPullResult> & {
          error?: string;
        };
        if (resp.status === 401) {
          throw new GitHubAuthError(data.error || 'GitHub 登录已失效，请重新登录', 401);
        }
        if (!resp.ok) {
          throw new Error(data.error || `拉取云端数据失败 (HTTP ${resp.status})`);
        }
        pulled = data as GitHubCloudPullResult;
      }

      const applied = onApplyPullResult({
        pulled,
        mode: pullMode,
        includeWorkspaces,
        includeMemory,
        includeHistory,
      });

      const siteCount = pulled.workspaces.reduce((acc, w) => acc + w.sites.length, 0);
      setInspectResult({
        exists: true,
        hasManifest: true,
        owner: pulled.owner,
        repoName: pulled.repoName,
        branch: pulled.branch,
        isPrivate: pulled.isPrivate,
        repoUrl: pulled.repoUrl,
        syncedAt: pulled.syncedAt,
        deviceLabel: pulled.deviceLabel,
        dataHash: pulled.dataHash,
        counts: {
          repoCount: pulled.workspaces.length,
          siteCount,
          memoryCount: pulled.memoryRecords.length,
          historyCount: pulled.watchHistory.length,
        },
      });

      const nowIso = new Date().toISOString();
      const nextMeta: SavedSyncMeta = {
        ...lastMeta,
        lastPullAt: nowIso,
        repoName: pulled.repoName,
      };
      setLastMeta(nextMeta);
      saveSyncMeta(nextMeta);

      const modeLabel = pullMode === 'replace' ? '覆盖拉取' : '智能合并';
      const parts: string[] = [];
      if (includeWorkspaces) parts.push(`${applied.restoredRepoCount} 个仓库（${applied.restoredSiteCount} 个站点）`);
      if (includeMemory) parts.push(`${applied.restoredMemoryCount} 条记忆`);
      if (includeHistory) parts.push(`${applied.restoredHistoryCount} 条观看历史`);

      const msg = `已从 GitHub ${modeLabel}：${parts.join(' · ')}`;
      setStatusMessage({ tone: 'success', text: msg });
      onNotify?.(msg);
    } catch (err) {
      if (err instanceof GitHubAuthError && err.status === 401) {
        onAuthExpired?.();
      }
      setStatusMessage({
        tone: 'error',
        text: err instanceof Error ? err.message : '从 GitHub 拉取数据失败',
      });
    } finally {
      setPulling(false);
      setProgressText(null);
    }
  }

  return (
    <section
      aria-label="全量数据多端云同步"
      data-testid="github-cloud-sync-card"
      className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm sm:text-base font-semibold text-slate-900 flex items-center gap-2">
            <Cloud className="w-4 h-4 text-indigo-600 shrink-0" aria-hidden="true" />
            <span>全量云同步（仓库 · 站点 · 记忆库 · 历史记录）</span>
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            将本机全部数据原子推送到同一个 GitHub 仓库，支持一键 Push / Pull 跨手机、平板、电脑多端同步。
          </p>
        </div>

        {connected && user && (
          <div className="flex items-center gap-2">
            {inspectResult?.exists && (
              <a
                href={inspectResult.repoUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border border-slate-200 bg-slate-50 text-slate-700 hover:text-indigo-600 hover:border-indigo-200 transition-colors"
              >
                {inspectResult.isPrivate ? (
                  <Lock className="w-3 h-3 text-amber-600" aria-hidden="true" />
                ) : (
                  <Globe className="w-3 h-3 text-emerald-600" aria-hidden="true" />
                )}
                <span>{inspectResult.isPrivate ? '私有库' : '公开库'}</span>
                <ExternalLink className="w-3 h-3 opacity-60" aria-hidden="true" />
              </a>
            )}
            <button
              type="button"
              onClick={() => void runInspect(false)}
              disabled={inspecting || pushing || pulling}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-600 hover:text-slate-900 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-md transition-colors disabled:opacity-50"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${inspecting ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>刷新云端</span>
            </button>
          </div>
        )}
      </div>

      {!connected || !user ? (
        <div className="rounded-lg border border-indigo-100 bg-indigo-50/55 px-3.5 py-3 space-y-1.5 text-xs text-slate-700">
          <div className="font-medium text-indigo-950 flex items-center gap-1.5">
            <Smartphone className="w-3.5 h-3.5 text-indigo-600 shrink-0" aria-hidden="true" />
            <span>先在上方登录 GitHub 账号即可开启多端云同步</span>
          </div>
          <p className="text-[11.5px] text-slate-600 leading-relaxed">
            GitHub 原生支持多台设备同时登录同一账号且互不踢下线。在另一台手机或电脑登录同一个 GitHub 账号并填入相同的同步库名称，点击「一键 Pull」即可同步所有仓库、站点、记忆库与观看历史。
          </p>
        </div>
      ) : (
        <div className="space-y-3.5">
          {/* Sync repository name + visibility preference */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
            <div className="sm:col-span-7 space-y-1">
              <label
                htmlFor="cloud-sync-repo-input"
                className="block text-[11px] font-medium text-slate-600"
              >
                云同步仓库名称（所有设备填写相同名称即可互通）
              </label>
              <div className="flex items-center rounded-lg border border-slate-200 bg-slate-50/70 focus-within:bg-white focus-within:border-indigo-400 focus-within:ring-2 focus-within:ring-indigo-100 transition-all overflow-hidden">
                <span className="px-2.5 py-2 text-xs font-mono text-slate-400 border-r border-slate-200/80 select-none shrink-0">
                  {user.login}/
                </span>
                <input
                  id="cloud-sync-repo-input"
                  type="text"
                  value={syncRepoName}
                  onChange={(e) => setSyncRepoName(e.target.value)}
                  onBlur={() => void runInspect(true)}
                  placeholder={DEFAULT_CLOUD_SYNC_REPO_NAME}
                  className="w-full px-2.5 py-2 text-xs font-mono text-slate-900 bg-transparent focus:outline-none"
                />
              </div>
            </div>

            <div className="sm:col-span-5 flex items-center sm:pb-2">
              <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={preferPrivate}
                  onChange={(e) => setPreferPrivate(e.target.checked)}
                  className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                />
                <span>新建时设为私有仓库（保护隐私，推荐）</span>
              </label>
            </div>
          </div>

          {/* Local vs Cloud 2-column snapshot summary */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="rounded-lg border border-slate-200/80 bg-slate-50/70 px-3 py-2.5 space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-slate-800">本机当前数据</span>
                {lastMeta.lastPushAt && (
                  <span className="text-slate-400 tabular-nums">
                    上次推送 {formatSyncTime(lastMeta.lastPushAt)}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-4 gap-1.5 text-center">
                {[
                  { label: '仓库', value: localSnapshot.counts.repoCount },
                  { label: '站点', value: localSnapshot.counts.siteCount },
                  { label: '记忆库', value: localSnapshot.counts.memoryCount },
                  { label: '历史', value: localSnapshot.counts.historyCount },
                ].map((stat) => (
                  <div
                    key={stat.label}
                    className="rounded-md bg-white border border-slate-200/70 py-1.5 px-1"
                  >
                    <div className="text-sm font-bold text-slate-900 tabular-nums leading-tight">
                      {stat.value}
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5">{stat.label}</div>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-lg border border-slate-200/80 bg-slate-50/70 px-3 py-2.5 space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-semibold text-slate-800">云端 GitHub 快照</span>
                {inspecting ? (
                  <span className="inline-flex items-center gap-1 text-slate-400">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    检测中
                  </span>
                ) : inspectResult?.hasManifest ? (
                  <span
                    className={`font-medium ${
                      isInSyncWithCloud ? 'text-emerald-600' : 'text-indigo-600'
                    }`}
                  >
                    {isInSyncWithCloud ? '已与本地同步' : '可同步更新'}
                  </span>
                ) : inspectResult?.exists ? (
                  <span className="text-amber-600">仓库为空</span>
                ) : (
                  <span className="text-slate-400">尚未创建</span>
                )}
              </div>

              {inspectResult?.hasManifest && inspectResult.counts ? (
                <>
                  <div className="grid grid-cols-4 gap-1.5 text-center">
                    {[
                      { label: '仓库', value: inspectResult.counts.repoCount },
                      { label: '站点', value: inspectResult.counts.siteCount },
                      { label: '记忆库', value: inspectResult.counts.memoryCount },
                      { label: '历史', value: inspectResult.counts.historyCount },
                    ].map((stat) => (
                      <div
                        key={stat.label}
                        className="rounded-md bg-white border border-slate-200/70 py-1.5 px-1"
                      >
                        <div className="text-sm font-bold text-slate-900 tabular-nums leading-tight">
                          {stat.value}
                        </div>
                        <div className="text-[10px] text-slate-500 mt-0.5">{stat.label}</div>
                      </div>
                    ))}
                  </div>
                  <div className="text-[10.5px] text-slate-500 flex items-center justify-between gap-2 pt-0.5">
                    <span className="truncate">
                      来源：{inspectResult.deviceLabel || '其他设备'}
                    </span>
                    <span className="tabular-nums shrink-0">
                      {formatSyncTime(inspectResult.syncedAt)}
                    </span>
                  </div>
                </>
              ) : (
                <div className="py-3 text-center text-[11.5px] text-slate-500">
                  {inspecting
                    ? '正在读取云端 sync-manifest.json...'
                    : '点击下方「一键 Push」将自动建库并上传全部数据'}
                </div>
              )}
            </div>
          </div>

          {/* Pull strategy + module checkboxes */}
          <div className="rounded-lg border border-slate-200/70 bg-slate-50/50 px-3 py-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-600">
                <span>Pull 拉取方式：</span>
                <div className="inline-flex rounded-md border border-slate-200 bg-white p-0.5">
                  <button
                    type="button"
                    onClick={() => setPullMode('merge')}
                    className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                      pullMode === 'merge'
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    智能合并（推荐）
                  </button>
                  <button
                    type="button"
                    onClick={() => setPullMode('replace')}
                    className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                      pullMode === 'replace'
                        ? 'bg-amber-600 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    覆盖本地
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-slate-700">
                <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeWorkspaces}
                    onChange={(e) => setIncludeWorkspaces(e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                  />
                  <span>仓库与站点</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeMemory}
                    onChange={(e) => setIncludeMemory(e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                  />
                  <span>记忆库</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeHistory}
                    onChange={(e) => setIncludeHistory(e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                  />
                  <span>观看历史</span>
                </label>
              </div>
            </div>

            {pullMode === 'replace' && (
              <div className="flex items-center gap-1.5 text-[11px] text-amber-700">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>覆盖模式会以云端快照替换已勾选的本地模块，适合新设备初始化或回滚。</span>
              </div>
            )}
          </div>

          {/* Primary Push / Pull buttons */}
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              data-testid="cloud-sync-push-btn"
              onClick={() => void handlePush()}
              disabled={pushing || pulling}
              className="flex-1 min-w-[148px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs sm:text-sm font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-700 active:scale-[0.99] text-white shadow-xs disabled:opacity-50 transition-all"
            >
              {pushing ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <CloudUpload className="w-4 h-4" aria-hidden="true" />
              )}
              <span>{pushing ? '正在 Push...' : '一键 Push 推送到云端'}</span>
            </button>

            <button
              type="button"
              data-testid="cloud-sync-pull-btn"
              onClick={() => void handlePull()}
              disabled={pushing || pulling}
              className="flex-1 min-w-[148px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs sm:text-sm font-semibold rounded-lg bg-slate-900 hover:bg-slate-800 active:scale-[0.99] text-white shadow-xs disabled:opacity-50 transition-all"
            >
              {pulling ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <CloudDownload className="w-4 h-4" aria-hidden="true" />
              )}
              <span>{pulling ? '正在 Pull...' : '一键 Pull 拉取进软件'}</span>
            </button>
          </div>

          {progressText && (
            <div className="flex items-center gap-2 text-xs text-indigo-700 bg-indigo-50/70 border border-indigo-100 rounded-lg px-3 py-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
              <span className="truncate">{progressText}</span>
            </div>
          )}

          {statusMessage && (
            <div
              className={`text-xs rounded-lg px-3 py-2.5 border space-y-2 ${
                statusMessage.tone === 'error'
                  ? 'bg-rose-50 text-rose-700 border-rose-200'
                  : statusMessage.tone === 'success'
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                    : 'bg-slate-50 text-slate-700 border-slate-200'
              }`}
            >
              <div className="flex items-start gap-2">
                {statusMessage.tone === 'error' ? (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                )}
                <span className="leading-relaxed">{statusMessage.text}</span>
              </div>

              {statusMessage.tone === 'error' && isTokenAuthOrScopeError(statusMessage.text) && (
                <div className="pl-5 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={GITHUB_CREATE_TOKEN_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 min-h-[32px] px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-700 text-white text-[11.5px] font-medium whitespace-nowrap transition-colors"
                    >
                      <span>一键生成 repo 权限令牌</span>
                      <ExternalLink className="w-3 h-3 opacity-85" aria-hidden="true" />
                    </a>
                    <a
                      href={GITHUB_TOKENS_SETTINGS_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 min-h-[32px] px-2.5 py-1 rounded-md bg-white hover:bg-rose-100/60 border border-rose-200 text-rose-700 text-[11.5px] font-medium whitespace-nowrap transition-colors"
                    >
                      <span>前往修改已有令牌</span>
                      <ExternalLink className="w-3 h-3 opacity-75" aria-hidden="true" />
                    </a>
                    {preferPrivate && isPrivateRepoScopeError(statusMessage.text) && (
                      <button
                        type="button"
                        onClick={() => {
                          setPreferPrivate(false);
                          setStatusMessage({
                            tone: 'info',
                            text: '已取消勾选「新建时设为私有仓库」，可再次点击「一键 Push 推送到云端」以公开库模式测试。',
                          });
                        }}
                        className="inline-flex items-center gap-1 min-h-[32px] px-2.5 py-1 rounded-md bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 text-[11.5px] font-medium whitespace-nowrap transition-colors"
                      >
                        <Globe className="w-3 h-3 text-emerald-600" aria-hidden="true" />
                        <span>改为公开库模式</span>
                      </button>
                    )}
                  </div>
                  <p className="text-[11px] text-rose-600/90 leading-relaxed">
                    若通过上方 OAuth / 设备码授权登录，退出后重新授权即可获取完整 repo 权限。
                  </p>
                </div>
              )}
            </div>
          )}

          <p className="text-[11px] text-slate-400 leading-relaxed">
            多端提示：GitHub 支持在多部手机/电脑同时登录同一账号互不互踢；推送时会自动剥离临时反爬 Cookie、令牌与封面图片缓存（其他设备拉取后封面将按需自动加载）。
          </p>
        </div>
      )}
    </section>
  );
}
