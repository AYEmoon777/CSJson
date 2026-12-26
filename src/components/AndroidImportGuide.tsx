import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  CloudUpload,
  Copy,
  ExternalLink,
  GitBranch,
  KeyRound,
  Link2,
  Loader2,
  LogOut,
  Package,
  RefreshCw,
  Server,
  Smartphone,
  XCircle,
} from 'lucide-react';
import type {
  CloudStreamPluginEntry,
  CloudStreamRepoJson,
  CloudStreamSourcesJson,
  ExtractedSiteProfile,
  GitHubAuthStatus,
  GitHubBuildStatus,
  GitHubSyncResult,
  GitHubUserInfo,
  HostedRepoResult,
  RepoConfig,
} from '../types/cloudstream';
import { apiUrl, clearApiBaseUrl, getApiBaseUrl, setApiBaseUrl } from '../lib/api';
import {
  GITHUB_CREATE_TOKEN_URL,
  GITHUB_DEVICE_VERIFY_URL,
  GitHubAuthError,
  buildDeviceVerificationUrl,
  fetchGitHubBuildStatus,
  formatBuildDuration,
  getTokenFormatHint,
  isTokenExpiringSoon,
  normalizeDeviceUserCode,
  normalizeGitHubToken,
  pollGitHubDeviceFlowDirect,
  refreshGitHubOAuthToken,
  startGitHubDeviceFlow,
  syncToGitHubDirect,
  verifyGitHubToken,
} from '../lib/githubDirectSync';
import type { GitHubDeviceStartResult } from '../lib/githubDirectSync';
import { DEFAULT_GITHUB_REPO_NAME, validateGitHubRepoName } from '../lib/githubSync';
import { isTrustedOAuthOrigin } from '../lib/oauthOrigin';
import { KeystoreGeneratorCard } from './KeystoreGeneratorCard';
import { AppUpdateCard } from './AppUpdateCard';
import { GitHubCloudSyncCard } from './GitHubCloudSyncCard';
import type { AppUpdateCheckResult, AppVersionInfo } from '../lib/appUpdater';
import { proxyAwareFetch } from '../lib/nativeBrowser';
import type { RepoWorkspace, SiteMemoryRecord } from '../types/cloudstream';
import type { WatchHistoryItem } from '../lib/watchHistory';
import type { UnifiedRestoreMode } from '../lib/fullBackup';
import type { GitHubCloudPullResult } from '../lib/githubCloudSync';

const STORAGE_REPO_NAME_KEY = 'cloudstream_forge_github_repo_name_v1';
const STORAGE_DIRECT_TOKEN_KEY = 'cloudstream_forge_gh_token_v1';
const STORAGE_DIRECT_REFRESH_TOKEN_KEY = 'cloudstream_forge_gh_refresh_v1';
const STORAGE_DIRECT_TOKEN_EXP_KEY = 'cloudstream_forge_gh_token_exp_v1';
const STORAGE_DIRECT_USER_KEY = 'cloudstream_forge_gh_user_v1';
const STORAGE_REMEMBER_TOKEN_KEY = 'cloudstream_forge_remember_gh_token_v1';
const STORAGE_CLIENT_ID_KEY = 'cloudstream_forge_gh_client_id_v1';
const GITHUB_OAUTH_APPS_URL = 'https://github.com/settings/developers';

const ENV_GITHUB_CLIENT_ID = (
  (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_GITHUB_CLIENT_ID || ''
).trim();

function loadSavedClientId(): string {
  try {
    return localStorage.getItem(STORAGE_CLIENT_ID_KEY)?.trim() || ENV_GITHUB_CLIENT_ID;
  } catch {
    return ENV_GITHUB_CLIENT_ID;
  }
}

function loadSavedDirectToken(): string {
  try {
    return localStorage.getItem(STORAGE_DIRECT_TOKEN_KEY)?.trim() || '';
  } catch {
    return '';
  }
}

function loadSavedDirectRefreshToken(): string {
  try {
    return localStorage.getItem(STORAGE_DIRECT_REFRESH_TOKEN_KEY)?.trim() || '';
  } catch {
    return '';
  }
}

function loadSavedDirectTokenExpiresAt(): number | undefined {
  try {
    const raw = localStorage.getItem(STORAGE_DIRECT_TOKEN_EXP_KEY)?.trim();
    if (!raw) return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function saveDirectRefreshMeta(refreshToken: string, expiresAt?: number): void {
  try {
    if (refreshToken) {
      localStorage.setItem(STORAGE_DIRECT_REFRESH_TOKEN_KEY, refreshToken);
    } else {
      localStorage.removeItem(STORAGE_DIRECT_REFRESH_TOKEN_KEY);
    }
    if (typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > 0) {
      localStorage.setItem(STORAGE_DIRECT_TOKEN_EXP_KEY, String(Math.floor(expiresAt)));
    } else {
      localStorage.removeItem(STORAGE_DIRECT_TOKEN_EXP_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function clearSavedDirectAuth(): void {
  try {
    localStorage.removeItem(STORAGE_DIRECT_TOKEN_KEY);
    localStorage.removeItem(STORAGE_DIRECT_REFRESH_TOKEN_KEY);
    localStorage.removeItem(STORAGE_DIRECT_TOKEN_EXP_KEY);
    localStorage.removeItem(STORAGE_DIRECT_USER_KEY);
  } catch {
    // ignore storage errors
  }
}

function loadSavedDirectUser(): GitHubUserInfo | null {
  try {
    if (!loadSavedDirectToken()) return null;
    const raw = localStorage.getItem(STORAGE_DIRECT_USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<GitHubUserInfo> | null;
    if (!parsed || typeof parsed.login !== 'string' || !parsed.login.trim()) return null;
    return {
      login: parsed.login,
      name: typeof parsed.name === 'string' ? parsed.name : null,
      avatarUrl: typeof parsed.avatarUrl === 'string' ? parsed.avatarUrl : '',
      htmlUrl:
        typeof parsed.htmlUrl === 'string' && parsed.htmlUrl
          ? parsed.htmlUrl
          : `https://github.com/${encodeURIComponent(parsed.login)}`,
    };
  } catch {
    return null;
  }
}

function saveCachedDirectUser(user: GitHubUserInfo | null) {
  try {
    if (user) {
      localStorage.setItem(STORAGE_DIRECT_USER_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(STORAGE_DIRECT_USER_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function loadRememberTokenPref(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_REMEMBER_TOKEN_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

interface AndroidImportGuideProps {
  config: RepoConfig;
  sites: ExtractedSiteProfile[];
  repoJson: CloudStreamRepoJson;
  pluginsJson: CloudStreamPluginEntry[];
  sourcesJson: CloudStreamSourcesJson;
  repoName?: string;
  onRepoNameChange?: (name: string) => void;
  githubSyncResult: GitHubSyncResult | null;
  onGitHubSynced: (result: GitHubSyncResult) => void;
  hostedResult: HostedRepoResult | null;
  onHostedCreated: (result: HostedRepoResult) => void;
  onExportZip: () => void;
  isExporting: boolean;
  appUpdate?: {
    currentVersion: AppVersionInfo;
    updateRepo: string;
    onChangeUpdateRepo: (repo: string) => void;
    autoCheckEnabled: boolean;
    onToggleAutoCheck: (enabled: boolean) => void;
    checkResult: AppUpdateCheckResult | null;
    checking: boolean;
    onCheckNow: (repoOverride?: string) => void;
    onOpenUpdateModal: () => void;
  };
  cloudSync?: {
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
  };
}

function loadSavedRepoName(): string {
  try {
    const saved = localStorage.getItem(STORAGE_REPO_NAME_KEY)?.trim();
    return saved || DEFAULT_GITHUB_REPO_NAME;
  } catch {
    return DEFAULT_GITHUB_REPO_NAME;
  }
}

export function AndroidImportGuide({
  config,
  sites,
  repoJson,
  pluginsJson,
  sourcesJson,
  repoName: controlledRepoName,
  onRepoNameChange,
  githubSyncResult,
  onGitHubSynced,
  hostedResult,
  onHostedCreated,
  onExportZip,
  isExporting,
  appUpdate,
  cloudSync,
}: AndroidImportGuideProps) {
  // GitHub OAuth + Sync state
  const [authStatus, setAuthStatus] = useState<GitHubAuthStatus | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [localRepoName, setLocalRepoName] = useState<string>(
    () => controlledRepoName || loadSavedRepoName()
  );
  const repoName = controlledRepoName !== undefined ? controlledRepoName : localRepoName;
  const setRepoName = (next: string) => {
    setLocalRepoName(next);
    onRepoNameChange?.(next);
  };
  const [includeKotlinProviders, setIncludeKotlinProviders] = useState<boolean>(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncProgress, setSyncProgress] = useState<string | null>(null);
  const [backendOffline, setBackendOffline] = useState(false);

  // Direct APK GitHub token sync state (optionally remembered in device localStorage, never exported or committed)
  const [directTokenInput, setDirectTokenInput] = useState('');
  const [directToken, setDirectToken] = useState<string>(loadSavedDirectToken);
  const [directRefreshToken, setDirectRefreshToken] = useState<string>(loadSavedDirectRefreshToken);
  const [directTokenExpiresAt, setDirectTokenExpiresAt] = useState<number | undefined>(
    loadSavedDirectTokenExpiresAt
  );
  const [directUser, setDirectUser] = useState<GitHubUserInfo | null>(loadSavedDirectUser);
  const [rememberToken, setRememberToken] = useState<boolean>(loadRememberTokenPref);
  const [verifyingToken, setVerifyingToken] = useState(false);
  const mountedRef = useRef(true);
  const authStatusRef = useRef<GitHubAuthStatus | null>(null);
  authStatusRef.current = authStatus;
  const refreshInFlightRef = useRef<Promise<string | null> | null>(null);

  // Quick Device Flow (8-character code login) state — works in both Web and APK
  const [deviceClientIdInput, setDeviceClientIdInput] = useState<string>(loadSavedClientId);
  const [showDeviceClientIdInput, setShowDeviceClientIdInput] = useState<boolean>(
    () => !loadSavedClientId()
  );
  const [deviceFlow, setDeviceFlow] = useState<
    (GitHubDeviceStartResult & { clientId: string; mode: 'web' | 'direct' }) | null
  >(null);
  const [deviceStarting, setDeviceStarting] = useState(false);
  const [deviceStatusText, setDeviceStatusText] = useState<string | null>(null);
  const [showWebPatBox, setShowWebPatBox] = useState(false);
  const [showApkPatBox, setShowApkPatBox] = useState(false);
  const devicePollTimerRef = useRef<number | null>(null);

  // Optional runtime backend URL override (eliminates rebuilding APK just to change API_BASE_URL)
  const [showBackendConfig, setShowBackendConfig] = useState(false);
  const [showOAuthUrls, setShowOAuthUrls] = useState(false);
  const [showHostedCard, setShowHostedCard] = useState<boolean>(() => Boolean(hostedResult));
  const [showImportSteps, setShowImportSteps] = useState(false);
  const [backendUrlInput, setBackendUrlInput] = useState<string>(() => getApiBaseUrl());
  const [backendUrlError, setBackendUrlError] = useState<string | null>(null);

  // Temporary hosted endpoint state
  const [isPublishing, setIsPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);

  // QR + copy state
  const [qrMode, setQrMode] = useState<'deeplink' | 'http'>('deeplink');
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copiedField, setCopiedField] = useState<string | null>(null);

  // Live .cs3 GitHub Actions build receipt state (auto-polls until completed)
  const [buildStatus, setBuildStatus] = useState<GitHubBuildStatus | null>(null);
  const [buildStatusLoading, setBuildStatusLoading] = useState(false);
  const [buildStatusError, setBuildStatusError] = useState<string | null>(null);
  const [buildNowMs, setBuildNowMs] = useState<number>(() => Date.now());

  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const stopDevicePolling = useCallback(() => {
    if (devicePollTimerRef.current !== null) {
      window.clearTimeout(devicePollTimerRef.current);
      devicePollTimerRef.current = null;
    }
  }, []);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const checkBuildStatus = useCallback(
    async (target: { owner: string; repoName: string }) => {
      setBuildStatusLoading(true);
      setBuildStatusError(null);
      try {
        if (backendOffline) {
          const status = await fetchGitHubBuildStatus({
            owner: target.owner,
            repoName: target.repoName,
            token: directToken || undefined,
          });
          if (!mountedRef.current) return;
          setBuildStatus(status);
          return;
        }
        const resp = await proxyAwareFetch(
          apiUrl(
            `/api/github/build-status?owner=${encodeURIComponent(
              target.owner
            )}&repo=${encodeURIComponent(target.repoName)}`
          ),
          { credentials: 'include' },
          true
        );
        const contentType = (resp.headers.get('content-type') || '').toLowerCase();
        if (!contentType.includes('application/json')) {
          const status = await fetchGitHubBuildStatus({
            owner: target.owner,
            repoName: target.repoName,
            token: directToken || undefined,
          });
          if (!mountedRef.current) return;
          setBuildStatus(status);
          return;
        }
        const data = (await resp.json().catch(() => ({}))) as GitHubBuildStatus & {
          error?: string;
        };
        if (!resp.ok || typeof data.status !== 'string') {
          throw new Error(data.error || `查询 .cs3 编译状态失败 (HTTP ${resp.status})`);
        }
        if (!mountedRef.current) return;
        setBuildStatus(data);
      } catch (err) {
        if (!mountedRef.current) return;
        setBuildStatusError(err instanceof Error ? err.message : '查询 .cs3 编译状态失败');
      } finally {
        if (mountedRef.current) setBuildStatusLoading(false);
      }
    },
    [backendOffline, directToken]
  );

  // Determine whether the latest observed run is older than a just-completed non-skipped sync
  const syncAgeMs = githubSyncResult?.syncedAt
    ? Math.max(0, buildNowMs - Date.parse(githubSyncResult.syncedAt))
    : Infinity;
  const waitingForNewRun = Boolean(
    githubSyncResult &&
      !githubSyncResult.skippedNoChanges &&
      syncAgeMs < 45000 &&
      (!buildStatus ||
        !buildStatus.found ||
        (buildStatus.createdAt &&
          Date.parse(buildStatus.createdAt) < Date.parse(githubSyncResult.syncedAt) - 10000))
  );
  const isBuildActive = Boolean(
    githubSyncResult &&
      (waitingForNewRun ||
        buildStatus?.status === 'queued' ||
        buildStatus?.status === 'in_progress')
  );

  // Trigger initial build receipt check whenever githubSyncResult changes
  useEffect(() => {
    if (!githubSyncResult?.owner || !githubSyncResult?.repoName) {
      setBuildStatus(null);
      setBuildStatusError(null);
      return;
    }
    const target = { owner: githubSyncResult.owner, repoName: githubSyncResult.repoName };
    const isFreshPush =
      !githubSyncResult.skippedNoChanges &&
      Boolean(githubSyncResult.syncedAt) &&
      Date.now() - Date.parse(githubSyncResult.syncedAt) < 6000;
    const initialDelay = isFreshPush ? 2500 : 0;
    const timer = window.setTimeout(() => {
      void checkBuildStatus(target);
    }, initialDelay);
    return () => window.clearTimeout(timer);
  }, [
    githubSyncResult?.owner,
    githubSyncResult?.repoName,
    githubSyncResult?.syncedAt,
    githubSyncResult?.skippedNoChanges,
    checkBuildStatus,
  ]);

  // Auto-poll GitHub Actions every 6s while queued / in_progress / waiting for new run, and stop automatically once completed
  useEffect(() => {
    if (!githubSyncResult?.owner || !githubSyncResult?.repoName || !isBuildActive) return;
    const target = { owner: githubSyncResult.owner, repoName: githubSyncResult.repoName };
    const pollId = window.setInterval(() => {
      void checkBuildStatus(target);
    }, 6000);
    return () => window.clearInterval(pollId);
  }, [githubSyncResult?.owner, githubSyncResult?.repoName, isBuildActive, checkBuildStatus]);

  // Smooth 1s elapsed timer only while compiling/queued
  useEffect(() => {
    if (!isBuildActive) return;
    const tickId = window.setInterval(() => {
      setBuildNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(tickId);
  }, [isBuildActive]);

  const attemptDirectTokenRefresh = useCallback(
    async (explicitRefreshToken?: string): Promise<string | null> => {
      if (refreshInFlightRef.current) {
        return refreshInFlightRef.current;
      }
      const rt = (explicitRefreshToken ?? directRefreshToken) || loadSavedDirectRefreshToken();
      const clientId = loadSavedClientId() || deviceClientIdInput.trim();
      if (!rt || !clientId) return null;

      const task = (async (): Promise<string | null> => {
        const refreshed = await refreshGitHubOAuthToken({
          clientId,
          refreshToken: rt,
        });
        const nextExp =
          typeof refreshed.expiresIn === 'number'
            ? Date.now() + refreshed.expiresIn * 1000
            : undefined;
        const nextRt = refreshed.refreshToken || rt;

        if (mountedRef.current) {
          setDirectToken(refreshed.accessToken);
          setDirectRefreshToken(nextRt);
          setDirectTokenExpiresAt(nextExp);
        }
        if (loadRememberTokenPref()) {
          try {
            localStorage.setItem(STORAGE_DIRECT_TOKEN_KEY, refreshed.accessToken);
          } catch {
            // ignore
          }
          saveDirectRefreshMeta(nextRt, nextExp);
        }
        return refreshed.accessToken;
      })().finally(() => {
        if (refreshInFlightRef.current === task) {
          refreshInFlightRef.current = null;
        }
      });
      refreshInFlightRef.current = task;
      return task;
    },
    [directRefreshToken, deviceClientIdInput]
  );

  const verifySavedOfflineToken = useCallback(async () => {
    let activeToken = loadSavedDirectToken();
    const savedRefresh = loadSavedDirectRefreshToken();
    const savedExpiresAt = loadSavedDirectTokenExpiresAt();
    if (!activeToken && !savedRefresh) return;

    setVerifyingToken(true);
    try {
      // Proactively refresh expiring GitHub App / OAuth tokens before calling /user
      if (savedRefresh && (!activeToken || isTokenExpiringSoon(savedExpiresAt))) {
        try {
          const refreshed = await attemptDirectTokenRefresh(savedRefresh);
          if (refreshed) activeToken = refreshed;
        } catch (refreshErr) {
          if (refreshErr instanceof GitHubAuthError && refreshErr.status === 401 && !activeToken) {
            throw refreshErr;
          }
          // Fall through and test activeToken if network blipped or refresh failed transiently
        }
      }
      if (!activeToken) return;

      let user: GitHubUserInfo;
      try {
        user = await verifyGitHubToken(activeToken);
      } catch (verifyErr) {
        if (verifyErr instanceof GitHubAuthError && verifyErr.status === 401 && savedRefresh) {
          const refreshed = await attemptDirectTokenRefresh(savedRefresh);
          if (!refreshed) throw verifyErr;
          activeToken = refreshed;
          user = await verifyGitHubToken(activeToken);
        } else {
          throw verifyErr;
        }
      }

      if (!mountedRef.current) return;
      setDirectToken(activeToken);
      setDirectUser(user);
      if (loadRememberTokenPref()) {
        saveCachedDirectUser(user);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      // Only wipe saved credentials when GitHub explicitly rejects them (401 invalid/expired)
      // and refresh_token (if any) also failed.
      if (err instanceof GitHubAuthError && err.status === 401) {
        clearSavedDirectAuth();
        setDirectToken('');
        setDirectRefreshToken('');
        setDirectTokenExpiresAt(undefined);
        setDirectUser(null);
        setAuthError('本机保存的 GitHub 授权已失效或被撤销，请重新授权连接（建议开启 8 位授权码登录或使用长效 PAT）。');
      }
    } finally {
      if (mountedRef.current) setVerifyingToken(false);
    }
  }, [attemptDirectTokenRefresh]);

  const refreshAuthStatus = useCallback(async () => {
    setAuthLoading(true);
    let offline = false;
    let networkError = false;
    try {
      const response = await proxyAwareFetch(
        apiUrl('/api/auth/status'),
        {
          credentials: 'include',
          cache: 'no-store',
        },
        true
      );
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (!response.ok || !contentType.includes('application/json')) {
        offline = true;
      } else {
        const data = (await response.json()) as GitHubAuthStatus;
        if (!mountedRef.current) return;
        setBackendOffline(false);
        setAuthStatus(data);
        setAuthLoading(false);
        return;
      }
    } catch {
      offline = true;
      networkError = true;
    }

    if (!offline || !mountedRef.current) return;

    // If Web mode already had a confirmed connected session and /api/auth/status only
    // suffered a transient network hiccup, keep the existing logged-in UI instead of flashing logout.
    if (networkError && authStatusRef.current?.connected) {
      setAuthLoading(false);
      return;
    }

    setAuthStatus(null);
    setBackendOffline(true);

    const savedToken = loadSavedDirectToken();
    const cachedUser = loadSavedDirectUser();
    if (savedToken && cachedUser) {
      // Show cached authorized view immediately with zero login flash, re-verify silently in background
      setDirectToken(savedToken);
      setDirectUser(cachedUser);
      setAuthLoading(false);
      void verifySavedOfflineToken();
      return;
    }
    if (savedToken || loadSavedDirectRefreshToken()) {
      // Hold loading state until token verification/refresh finishes so the 8-char login card never flashes
      await verifySavedOfflineToken();
    }
    if (mountedRef.current) {
      setAuthLoading(false);
    }
  }, [verifySavedOfflineToken]);

  useEffect(() => {
    mountedRef.current = true;
    refreshAuthStatus();
    return () => {
      mountedRef.current = false;
    };
  }, [refreshAuthStatus]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_REPO_NAME_KEY, repoName);
    } catch {
      // ignore storage errors
    }
  }, [repoName]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_REMEMBER_TOKEN_KEY, rememberToken ? '1' : '0');
      if (!rememberToken) {
        clearSavedDirectAuth();
      } else if (directToken) {
        localStorage.setItem(STORAGE_DIRECT_TOKEN_KEY, directToken);
        if (directUser) saveCachedDirectUser(directUser);
        saveDirectRefreshMeta(directRefreshToken, directTokenExpiresAt);
      }
    } catch {
      // ignore storage errors
    }
  }, [rememberToken, directToken, directRefreshToken, directTokenExpiresAt, directUser]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (!isTrustedOAuthOrigin(event.origin)) return;
      if (!popupRef.current || event.source !== popupRef.current) return;

      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        setAuthError(null);
        refreshAuthStatus();
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        setAuthError(
          typeof event.data.error === 'string' && event.data.error
            ? event.data.error
            : 'GitHub 授权未完成，请重试'
        );
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
      stopPolling();
      stopDevicePolling();
    };
  }, [refreshAuthStatus, stopPolling, stopDevicePolling]);

  const activeQrSource = githubSyncResult
    ? {
        label: 'GitHub 公开库永久直链',
        repoJsonUrl: githubSyncResult.repoJsonUrl,
        deepLink: githubSyncResult.deepLink,
      }
    : hostedResult
      ? {
          label: '临时在线托管直链',
          repoJsonUrl: hostedResult.repoJsonUrl,
          deepLink: hostedResult.deepLink,
        }
      : null;

  const qrTargetValue = activeQrSource
    ? qrMode === 'deeplink'
      ? activeQrSource.deepLink
      : activeQrSource.repoJsonUrl
    : '';

  useEffect(() => {
    let cancelled = false;
    if (!qrTargetValue) {
      setQrDataUrl('');
      return;
    }
    QRCode.toDataURL(qrTargetValue, {
      width: 220,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });

    return () => {
      cancelled = true;
    };
  }, [qrTargetValue]);

  async function handleConnectGitHub() {
    setAuthError(null);
    setSyncError(null);
    setConnecting(true);

    try {
      const response = await proxyAwareFetch(
        apiUrl('/api/auth/url'),
        {
          credentials: 'include',
        },
        true
      );
      const data = (await response.json().catch(() => ({}))) as {
        url?: string;
        error?: string;
      };
      if (!response.ok || !data.url) {
        setConnecting(false);
        setAuthError(data.error || '无法获取 GitHub 授权地址，请检查 OAuth 配置。');
        return;
      }

      const popup = window.open(data.url, 'github_oauth_popup', 'width=600,height=720');
      if (!popup) {
        setConnecting(false);
        setAuthError('浏览器拦截了授权弹窗，请允许弹窗后重试。');
        return;
      }

      popupRef.current = popup;
      stopPolling();
      pollTimerRef.current = window.setInterval(async () => {
        if (!popup.closed) return;
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        await refreshAuthStatus();
      }, 500);
    } catch {
      setConnecting(false);
      setAuthError('连接 GitHub 授权服务失败，请检查网络连接后重试。');
    }
  }

  const cancelDeviceFlow = useCallback(() => {
    stopDevicePolling();
    setDeviceFlow(null);
    setDeviceStatusText(null);
  }, [stopDevicePolling]);

  async function handleStartDeviceFlow(mode: 'web' | 'direct') {
    setAuthError(null);
    setSyncError(null);
    stopDevicePolling();
    setDeviceStatusText(null);
    const resolvedClientId =
      mode === 'web'
        ? deviceClientIdInput.trim() || authStatus?.clientId || ''
        : deviceClientIdInput.trim();

    if (!resolvedClientId) {
      setShowDeviceClientIdInput(true);
      setAuthError('请先填写 GitHub OAuth App 的 Client ID（例如 Ov23...，无需填写 Client Secret）。');
      return;
    }

    setDeviceStarting(true);
    try {
      let started: GitHubDeviceStartResult & { clientId: string };
      if (mode === 'web') {
        const resp = await proxyAwareFetch(
          apiUrl('/api/auth/device/start'),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ clientId: resolvedClientId }),
          },
          true
        );
        const data = (await resp.json().catch(() => ({}))) as Partial<GitHubDeviceStartResult> & {
          clientId?: string;
          error?: string;
        };
        if (!resp.ok || !data.deviceCode || !data.userCode) {
          throw new Error(data.error || '无法启动 GitHub 快捷授权');
        }
        started = {
          deviceCode: data.deviceCode,
          userCode: data.userCode,
          verificationUri: data.verificationUri || GITHUB_DEVICE_VERIFY_URL,
          expiresIn: data.expiresIn || 900,
          interval: data.interval || 5,
          clientId: data.clientId || resolvedClientId,
        };
        try {
          localStorage.setItem(STORAGE_CLIENT_ID_KEY, started.clientId);
        } catch {
          // ignore
        }
      } else {
        const res = await startGitHubDeviceFlow({ clientId: resolvedClientId });
        started = { ...res, clientId: resolvedClientId };
        try {
          localStorage.setItem(STORAGE_CLIENT_ID_KEY, resolvedClientId);
        } catch {
          // ignore
        }
      }

      setDeviceFlow({ ...started, mode });
      setDeviceStatusText('正在等待你在 GitHub 页面点击 Authorize 授权...');
      const normalizedStartCode = normalizeDeviceUserCode(started.userCode);
      void writeToClipboard(normalizedStartCode.clean);

      let currentDelayMs = Math.max(5, started.interval) * 1000;
      const pollOnce = async () => {
        try {
          if (mode === 'web') {
            const resp = await proxyAwareFetch(
              apiUrl('/api/auth/device/poll'),
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({
                  clientId: started.clientId,
                  deviceCode: started.deviceCode,
                }),
              },
              true
            );
            const data = (await resp.json().catch(() => ({}))) as {
              status?: string;
              interval?: number;
              error?: string;
            };
            if (data.status === 'authorized') {
              stopDevicePolling();
              setDeviceFlow(null);
              setDeviceStatusText(null);
              await refreshAuthStatus();
              return;
            }
            if (data.status === 'slow_down') {
              currentDelayMs = Math.max(currentDelayMs + 5000, (data.interval || 10) * 1000);
            } else if (data.status === 'expired' || data.status === 'denied') {
              stopDevicePolling();
              setDeviceFlow(null);
              setDeviceStatusText(null);
              setAuthError(data.error || '授权已取消或过期，请重试。');
              return;
            } else if (!resp.ok) {
              stopDevicePolling();
              setDeviceFlow(null);
              setDeviceStatusText(null);
              setAuthError(data.error || '快捷授权轮询失败，请重试。');
              return;
            }
          } else {
            const res = await pollGitHubDeviceFlowDirect({
              clientId: started.clientId,
              deviceCode: started.deviceCode,
            });
            if (res.status === 'authorized' && res.accessToken) {
              stopDevicePolling();
              setDeviceFlow(null);
              setDeviceStatusText(null);
              const nextRefresh = res.refreshToken || '';
              const nextExp =
                typeof res.expiresIn === 'number'
                  ? Date.now() + res.expiresIn * 1000
                  : undefined;
              setDirectToken(res.accessToken);
              setDirectRefreshToken(nextRefresh);
              setDirectTokenExpiresAt(nextExp);
              setDirectUser(res.user);
              try {
                if (rememberToken) {
                  localStorage.setItem(STORAGE_DIRECT_TOKEN_KEY, res.accessToken);
                  saveCachedDirectUser(res.user);
                  saveDirectRefreshMeta(nextRefresh, nextExp);
                } else {
                  clearSavedDirectAuth();
                }
              } catch {
                // ignore
              }
              return;
            }
            if (res.status === 'slow_down') {
              currentDelayMs = Math.max(currentDelayMs + 5000, (res.interval || 10) * 1000);
            } else if (res.status === 'expired' || res.status === 'denied') {
              stopDevicePolling();
              setDeviceFlow(null);
              setDeviceStatusText(null);
              setAuthError(res.error);
              return;
            }
          }
          devicePollTimerRef.current = window.setTimeout(pollOnce, currentDelayMs);
        } catch (err) {
          stopDevicePolling();
          setDeviceFlow(null);
          setDeviceStatusText(null);
          setAuthError(err instanceof Error ? err.message : '等待 GitHub 授权时网络异常，请重试。');
        }
      };

      devicePollTimerRef.current = window.setTimeout(pollOnce, currentDelayMs);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : '启动 GitHub 快捷授权失败');
    } finally {
      setDeviceStarting(false);
    }
  }

  async function handleConnectDirectToken() {
    setAuthError(null);
    setSyncError(null);
    const trimmed = normalizeGitHubToken(directTokenInput);
    setVerifyingToken(true);
    try {
      if (!backendOffline) {
        const resp = await proxyAwareFetch(
          apiUrl('/api/auth/token'),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ token: trimmed }),
          },
          true
        );
        const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || 'GitHub 令牌验证失败');
        }
        setDirectTokenInput('');
        await refreshAuthStatus();
        return;
      }

      const user = await verifyGitHubToken(trimmed);
      setDirectToken(trimmed);
      setDirectRefreshToken('');
      setDirectTokenExpiresAt(undefined);
      setDirectUser(user);
      setDirectTokenInput('');
      try {
        if (rememberToken) {
          localStorage.setItem(STORAGE_DIRECT_TOKEN_KEY, trimmed);
          saveCachedDirectUser(user);
          saveDirectRefreshMeta('', undefined);
        } else {
          clearSavedDirectAuth();
        }
      } catch {
        // ignore storage errors
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'GitHub 令牌验证失败，请检查权限与网络');
    } finally {
      setVerifyingToken(false);
    }
  }

  async function handleDisconnectGitHub() {
    setAuthError(null);
    setSyncError(null);
    setSyncProgress(null);
    cancelDeviceFlow();
    if (backendOffline) {
      setDirectToken('');
      setDirectRefreshToken('');
      setDirectTokenExpiresAt(undefined);
      setDirectUser(null);
      setDirectTokenInput('');
      clearSavedDirectAuth();
      return;
    }
    try {
      await proxyAwareFetch(
        apiUrl('/api/auth/logout'),
        {
          method: 'POST',
          credentials: 'include',
        },
        true
      );
    } finally {
      await refreshAuthStatus();
    }
  }

  async function handleSaveBackendUrl() {
    setBackendUrlError(null);
    const saved = setApiBaseUrl(backendUrlInput);
    if (!saved.ok) {
      setBackendUrlError(saved.error || '后端地址格式不正确');
      return;
    }
    setBackendUrlInput(saved.url);
    await refreshAuthStatus();
  }

  async function handleClearBackendUrl() {
    setBackendUrlError(null);
    clearApiBaseUrl();
    setBackendUrlInput('');
    await refreshAuthStatus();
  }

  async function handleSyncToGitHub() {
    setSyncError(null);
    setSyncProgress(null);
    if (pluginsJson.length === 0) {
      setSyncError('请先在“提取工坊”中提取并启用至少一个视频站点后再同步。');
      return;
    }

    const nameCheck = validateGitHubRepoName(repoName);
    if (!nameCheck.ok || !nameCheck.repoName) {
      setSyncError(nameCheck.error || '公开仓库名称格式不正确');
      return;
    }

    setIsSyncing(true);
    try {
      // Standalone APK / direct-token mode: commit straight to api.github.com (no API_BASE_URL needed)
      const useDirectSync =
        (backendOffline || !authStatus?.connected) && Boolean(directToken && directUser);
      if (useDirectSync && directUser) {
        let tokenToUse = loadSavedDirectToken() || directToken;
        const activeRefresh = loadSavedDirectRefreshToken() || directRefreshToken;
        const activeExp = loadSavedDirectTokenExpiresAt() ?? directTokenExpiresAt;
        if (activeRefresh && isTokenExpiringSoon(activeExp)) {
          try {
            const refreshed = await attemptDirectTokenRefresh(activeRefresh);
            if (refreshed) tokenToUse = refreshed;
          } catch {
            // Fall through and let syncToGitHubDirect surface actual error or retry on 401
          }
        }
        try {
          const result = await syncToGitHubDirect({
            token: tokenToUse,
            owner: directUser.login,
            repoName: nameCheck.repoName,
            config,
            sites,
            includeKotlinProviders,
            onProgress: (current, total, filePath) => {
              setSyncProgress(`正在同步 ${current}/${total}：${filePath}`);
            },
          });
          setSyncProgress(null);
          onGitHubSynced(result);
          return;
        } catch (directErr) {
          if (directErr instanceof GitHubAuthError && directErr.status === 401 && activeRefresh) {
            const refreshed = await attemptDirectTokenRefresh(activeRefresh);
            if (refreshed) {
              const result = await syncToGitHubDirect({
                token: refreshed,
                owner: directUser.login,
                repoName: nameCheck.repoName,
                config,
                sites,
                includeKotlinProviders,
                onProgress: (current, total, filePath) => {
                  setSyncProgress(`正在同步 ${current}/${total}：${filePath}`);
                },
              });
              setSyncProgress(null);
              onGitHubSynced(result);
              return;
            }
          }
          throw directErr;
        }
      }

      const response = await proxyAwareFetch(
        apiUrl('/api/github/sync'),
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            repoName: nameCheck.repoName,
            config,
            sites,
            includeKotlinProviders,
          }),
        },
        true
      );
      const data = (await response.json().catch(() => ({}))) as GitHubSyncResult & {
        error?: string;
      };
      if (!response.ok || !data.repoJsonUrl) {
        if (response.status === 401) {
          await refreshAuthStatus();
        }
        setSyncError(data.error || '同步到 GitHub 失败，请稍后重试');
        return;
      }
      onGitHubSynced(data);
    } catch (err) {
      if (
        err instanceof GitHubAuthError &&
        err.status === 401 &&
        (backendOffline || !authStatus?.connected)
      ) {
        clearSavedDirectAuth();
        setDirectToken('');
        setDirectRefreshToken('');
        setDirectTokenExpiresAt(undefined);
        setDirectUser(null);
      }
      setSyncError(
        err instanceof Error ? err.message : '无法连接 GitHub 同步服务，请检查网络后重试。'
      );
    } finally {
      setSyncProgress(null);
      setIsSyncing(false);
    }
  }

  async function handlePublishHosted() {
    setPublishError(null);
    if (pluginsJson.length === 0) {
      setPublishError('请先在“提取工坊”中提取并启用至少一个视频网站。');
      return;
    }

    setIsPublishing(true);
    try {
      const response = await proxyAwareFetch(
        apiUrl('/api/hosted'),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repoJson, pluginsJson, sourcesJson }),
        },
        true
      );
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (!contentType.includes('application/json')) {
        setPublishError(
          '临时测试直链需要在线后端服务支持。当前在手机本地运行，请直接使用上方“APK 直连 GitHub 同步”获取永久公开地址，或点击下方下载导出包。'
        );
        return;
      }
      const data = (await response.json()) as HostedRepoResult & { error?: string };
      if (!response.ok || !data.repoJsonUrl) {
        setPublishError(data.error || '生成在线托管链接失败');
        return;
      }
      onHostedCreated(data);
    } catch {
      setPublishError(
        '当前未连接在线托管后端，请直接使用上方“APK 直连 GitHub 同步”获取永久链接，或点击下方下载导出包。'
      );
    } finally {
      setIsPublishing(false);
    }
  }

  async function writeToClipboard(text: string): Promise<boolean> {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below for Android WebView / restricted iframe contexts
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.top = '-9999px';
      textarea.style.left = '-9999px';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      textarea.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }

  async function copyText(key: string, text: string) {
    const ok = await writeToClipboard(text);
    if (ok) {
      setCopiedField(key);
      setTimeout(() => setCopiedField(null), 1800);
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900">
          GitHub 同步与安卓导入
        </h1>
        <p className="mt-0.5 text-xs text-slate-500">
          自动创建公开仓库并推送配置与扩展源码，扫码即可导入 CloudStream。
        </p>
      </div>

      {/* Primary Card: 1-Click GitHub Auto-Sync + QR Code */}
      <section
        aria-label="一键同步到 GitHub 公开库"
        className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5"
      >
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <div className="lg:col-span-8 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm sm:text-base font-semibold text-slate-900 flex items-center gap-2">
                  <GitBranch className="w-4 h-4 text-blue-600 shrink-0" aria-hidden="true" />
                  <span>同步到 GitHub 公开库</span>
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  自动修正 Raw 直链并提交当前已启用的{' '}
                  <span className="font-semibold text-slate-900 tabular-nums">{pluginsJson.length}</span>{' '}
                  个站点。
                </p>
              </div>

              {(() => {
                const activeUser = backendOffline ? directUser : authStatus?.connected ? authStatus.user : null;
                if (!activeUser) return null;
                return (
                  <div className="flex items-center gap-2.5 text-xs text-slate-700">
                    {activeUser.avatarUrl && (
                      <img
                        src={activeUser.avatarUrl}
                        alt={activeUser.login}
                        width={24}
                        height={24}
                        className="w-6 h-6 rounded-full border border-slate-200"
                      />
                    )}
                    <a
                      href={activeUser.htmlUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-mono font-medium text-slate-900 hover:text-blue-600"
                    >
                      @{activeUser.login}
                    </a>
                    <button
                      type="button"
                      onClick={handleDisconnectGitHub}
                      className="inline-flex items-center gap-1 px-2 py-1 text-xs text-slate-500 hover:text-red-600 rounded border border-slate-200 hover:border-red-200 transition-colors whitespace-nowrap shrink-0"
                    >
                      <LogOut className="w-3 h-3" aria-hidden="true" />
                      <span>断开</span>
                    </button>
                  </div>
                );
              })()}
            </div>

            {authLoading || (backendOffline && !directUser && verifyingToken) ? (
              <div className="flex items-center gap-2 text-sm text-slate-500 py-2">
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>正在检查 GitHub 连接状态...</span>
              </div>
            ) : backendOffline && !directUser ? (
              <div className="space-y-4">
                {!githubSyncResult && (() => {
                  const hasClientId = Boolean(deviceClientIdInput.trim());
                  const deviceQuickParts =
                    deviceFlow && deviceFlow.mode === 'direct'
                      ? normalizeDeviceUserCode(deviceFlow.userCode)
                      : null;
                  const deviceQuickHref =
                    deviceFlow && deviceFlow.mode === 'direct'
                      ? buildDeviceVerificationUrl(deviceFlow.verificationUri, deviceFlow.userCode)
                      : hasClientId
                        ? GITHUB_DEVICE_VERIFY_URL
                        : GITHUB_OAUTH_APPS_URL;
                  const deviceQuickLabel = deviceQuickParts
                    ? '一键打开 GitHub 填码授权'
                    : hasClientId
                      ? '一键打开 GitHub 授权页'
                      : '一键去 GitHub 获取 Client ID';
                  return (
                    <div
                      data-testid="github-sync-quick-links"
                      className="rounded-lg border border-blue-200 bg-slate-50 p-3 space-y-2"
                    >
                      <p className="text-xs font-medium text-slate-700">
                        一键跳转（同步完成后自动隐藏）
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <a
                          href={deviceQuickHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={() => {
                            if (deviceQuickParts) {
                              void writeToClipboard(deviceQuickParts.clean);
                            }
                          }}
                          className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 transition-colors min-h-[38px] text-center"
                        >
                          <span className="truncate">方式 1：{deviceQuickLabel}</span>
                          <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        </a>
                        <a
                          href={GITHUB_CREATE_TOKEN_URL}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={() => setShowApkPatBox(true)}
                          className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-100 transition-colors min-h-[38px] text-center"
                        >
                          <span className="truncate">方式 2：一键去 GitHub 生成 PAT 令牌</span>
                          <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        </a>
                      </div>
                    </div>
                  );
                })()}

                {/* Recommended: 8-char Device Flow (no Client Secret / no Callback URL / no PAT expiry) */}
                <div className="rounded-lg border border-blue-200 bg-blue-50/70 p-4 space-y-3">
                  <div className="flex items-start gap-2.5">
                    <GitBranch className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" aria-hidden="true" />
                    <div className="space-y-1 text-xs text-slate-700 leading-relaxed">
                      <p className="text-sm font-semibold text-slate-900">
                        快捷授权：8 位授权码一键登录（免 Secret / 免回调 / 默认不过期）
                      </p>
                      <p>
                        只需填入公开的 OAuth App <strong>Client ID</strong>（确保在 GitHub 勾选了 <strong>Enable Device Flow</strong>），点击获取 8 位授权码后在 GitHub 点一下确认即可自动连接。
                      </p>
                    </div>
                  </div>

                  {deviceFlow && deviceFlow.mode === 'direct' ? (() => {
                    const codeParts = normalizeDeviceUserCode(deviceFlow.userCode);
                    const verifyUrl = buildDeviceVerificationUrl(
                      deviceFlow.verificationUri,
                      deviceFlow.userCode
                    );
                    return (
                      <div
                        data-testid="device-flow-card"
                        className="rounded-lg border border-blue-300 bg-white p-4 space-y-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-medium text-slate-600">
                            打开 GitHub 核对/填入下方 8 位授权码并点击 Authorize：
                          </span>
                          <button
                            type="button"
                            onClick={cancelDeviceFlow}
                            className="text-xs text-slate-500 hover:text-slate-800"
                          >
                            取消
                          </button>
                        </div>
                        <div className="flex flex-wrap items-center gap-3">
                          <div
                            aria-label={codeParts.formatted}
                            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-900 text-white font-mono text-xl font-bold select-none"
                          >
                            {codeParts.firstHalf.split('').map((ch, idx) => (
                              <span
                                key={`d1-${idx}`}
                                className="inline-flex items-center justify-center w-7 h-8 rounded bg-slate-800 border border-slate-700"
                              >
                                {ch}
                              </span>
                            ))}
                            <span className="text-slate-400 px-0.5">-</span>
                            {codeParts.secondHalf.split('').map((ch, idx) => (
                              <span
                                key={`d2-${idx}`}
                                className="inline-flex items-center justify-center w-7 h-8 rounded bg-slate-800 border border-slate-700"
                              >
                                {ch}
                              </span>
                            ))}
                          </div>
                          <button
                            type="button"
                            onClick={() => copyText('device-code', codeParts.clean)}
                            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50"
                          >
                            {copiedField === 'device-code' ? (
                              <>
                                <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                                <span>已复制 ({codeParts.clean})</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>复制纯 8 位码</span>
                              </>
                            )}
                          </button>
                          <a
                            href={verifyUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={() => {
                              void writeToClipboard(codeParts.clean);
                            }}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700"
                          >
                            <span>打开 GitHub 自动填码</span>
                            <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                          </a>
                        </div>
                        <p className="text-[11px] leading-relaxed text-slate-500">
                          已按无横线纯 8 位格式（<span className="font-mono font-semibold text-slate-700">{codeParts.clean}</span>）复制，点击蓝色按钮会尽量自动带入。若 GitHub 需要手动粘贴，请<strong className="text-slate-700">长按第 1 个方框 → 点浏览器弹出的「粘贴」</strong>（勿点手机输入法剪贴板条，输入法条会被单格限制截断为 1 位）。
                        </p>
                        {deviceStatusText && (
                          <div className="flex items-center gap-2 text-xs text-blue-700">
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                            <span>{deviceStatusText}</span>
                          </div>
                        )}
                      </div>
                    );
                  })() : (
                    <div className="space-y-2.5">
                      {(showDeviceClientIdInput || !deviceClientIdInput.trim()) && (
                        <div className="flex flex-col sm:flex-row gap-2">
                          <input
                            type="text"
                            value={deviceClientIdInput}
                            onChange={(e) => setDeviceClientIdInput(e.target.value)}
                            placeholder="输入 OAuth App Client ID（例如 Ov23...，非 Secret）"
                            aria-label="GitHub OAuth Client ID"
                            className="flex-1 min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                          />
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2.5">
                        <button
                          type="button"
                          onClick={() => handleStartDeviceFlow('direct')}
                          disabled={deviceStarting}
                          data-testid="start-device-flow-btn"
                          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
                        >
                          {deviceStarting ? (
                            <>
                              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                              <span>获取授权码中...</span>
                            </>
                          ) : (
                            <>
                              <KeyRound className="w-4 h-4" aria-hidden="true" />
                              <span>获取 8 位授权码登录</span>
                            </>
                          )}
                        </button>
                        {!showDeviceClientIdInput && deviceClientIdInput.trim() && (
                          <button
                            type="button"
                            onClick={() => setShowDeviceClientIdInput(true)}
                            className="text-xs text-slate-600 underline underline-offset-2 hover:text-slate-900"
                          >
                            更换 Client ID
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={rememberToken}
                      onChange={(e) => setRememberToken(e.target.checked)}
                      data-testid="remember-github-token-checkbox"
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    <span>记住授权在本机（下次打开免重填，仅保存在本手机，点击“断开”即清除）</span>
                  </label>
                </div>

                {/* Alternative: PAT paste (expanded by default only if user toggles) */}
                <div className="border-t border-slate-100 pt-2.5 space-y-2">
                  <button
                    type="button"
                    onClick={() => setShowApkPatBox((v) => !v)}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
                  >
                    {showApkPatBox ? (
                      <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>备用方式：粘贴个人访问令牌 PAT（ghp_... / github_pat_...）</span>
                  </button>
                  {showApkPatBox && (
                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-2.5 text-xs">
                      <p className="text-slate-600 leading-relaxed">
                        注意：此处<strong>仅支持 Personal Access Token</strong>（以 <span className="font-mono">ghp_</span> 或 <span className="font-mono">github_pat_</span> 开头），<strong>切勿填入 OAuth App 的 Client Secret</strong>。
                      </p>
                      <a
                        href={GITHUB_CREATE_TOKEN_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-white border border-slate-200 text-blue-700 font-medium hover:bg-blue-50 whitespace-nowrap"
                      >
                        <span>去 GitHub 生成令牌（已预选 repo + workflow，支持私有/公开库）</span>
                        <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                      </a>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="password"
                          value={directTokenInput}
                          onChange={(e) => setDirectTokenInput(e.target.value)}
                          placeholder="粘贴 ghp_... 或 github_pat_... 访问令牌"
                          autoComplete="off"
                          aria-label="GitHub 访问令牌"
                          className="flex-1 min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                        />
                        <button
                          type="button"
                          onClick={handleConnectDirectToken}
                          disabled={verifyingToken || !directTokenInput.trim()}
                          data-testid="connect-github-token-btn"
                          className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
                        >
                          {verifyingToken ? (
                            <>
                              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                              <span>验证中...</span>
                            </>
                          ) : (
                            <>
                              <GitBranch className="w-4 h-4" aria-hidden="true" />
                              <span>验证并连接</span>
                            </>
                          )}
                        </button>
                      </div>
                      {(() => {
                        const hint = getTokenFormatHint(directTokenInput);
                        if (!hint) return null;
                        return (
                          <p className="text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5 leading-relaxed">
                            {hint}
                          </p>
                        );
                      })()}
                    </div>
                  )}
                </div>

                <div className="border-t border-slate-100 pt-2.5">
                  <button
                    type="button"
                    onClick={() => setShowBackendConfig((v) => !v)}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
                  >
                    {showBackendConfig ? (
                      <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <Server className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>可选：手动绑定在线后端地址（用于网页 OAuth / 临时托管链接）</span>
                  </button>
                  {showBackendConfig && (
                    <div className="mt-2.5 space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                      <p className="text-slate-600 leading-relaxed">
                        如果你部署了云流源工坊在线版，可将网页地址填在下方保存（无需重新打包 APK）。
                      </p>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="text"
                          value={backendUrlInput}
                          onChange={(e) => setBackendUrlInput(e.target.value)}
                          placeholder="https://your-app.run.app"
                          aria-label="在线后端服务地址"
                          className="flex-1 min-w-0 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={handleSaveBackendUrl}
                          className="px-3 py-1.5 rounded-md bg-blue-600 text-white font-medium hover:bg-blue-700 whitespace-nowrap shrink-0"
                        >
                          保存并连接
                        </button>
                        {backendUrlInput && (
                          <button
                            type="button"
                            onClick={handleClearBackendUrl}
                            className="px-2.5 py-1.5 rounded-md border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 whitespace-nowrap shrink-0"
                          >
                            清除
                          </button>
                        )}
                      </div>
                      {backendUrlError && <p className="text-red-700">{backendUrlError}</p>}
                    </div>
                  )}
                </div>
              </div>
            ) : !backendOffline && !authStatus?.connected ? (
              <div className="space-y-4">
                {!githubSyncResult && (() => {
                  const hasClientId = Boolean(deviceClientIdInput.trim() || authStatus?.clientId);
                  const deviceQuickParts =
                    deviceFlow && deviceFlow.mode === 'web'
                      ? normalizeDeviceUserCode(deviceFlow.userCode)
                      : null;
                  const deviceQuickHref =
                    deviceFlow && deviceFlow.mode === 'web'
                      ? buildDeviceVerificationUrl(deviceFlow.verificationUri, deviceFlow.userCode)
                      : hasClientId
                        ? GITHUB_DEVICE_VERIFY_URL
                        : GITHUB_OAUTH_APPS_URL;
                  const deviceQuickLabel = deviceQuickParts
                    ? '一键打开 GitHub 填码授权'
                    : hasClientId
                      ? '一键打开 GitHub 授权页'
                      : '一键去 GitHub 获取 Client ID';
                  return (
                    <div
                      data-testid="github-sync-quick-links"
                      className="rounded-lg border border-blue-200 bg-slate-50 p-3 space-y-2"
                    >
                      <p className="text-xs font-medium text-slate-700">
                        一键跳转（同步完成后自动隐藏）
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <a
                          href={deviceQuickHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={() => {
                            if (deviceQuickParts) {
                              void writeToClipboard(deviceQuickParts.clean);
                            }
                          }}
                          className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 transition-colors min-h-[38px] text-center"
                        >
                          <span className="truncate">方式 1：{deviceQuickLabel}</span>
                          <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        </a>
                        <a
                          href={GITHUB_CREATE_TOKEN_URL}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={() => setShowWebPatBox(true)}
                          className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-100 transition-colors min-h-[38px] text-center"
                        >
                          <span className="truncate">方式 2：一键去 GitHub 生成 PAT 令牌</span>
                          <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        </a>
                      </div>
                    </div>
                  );
                })()}

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => handleStartDeviceFlow('web')}
                    disabled={deviceStarting || (!authStatus?.clientId && !deviceClientIdInput.trim())}
                    data-testid="web-device-flow-btn"
                    className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap shrink-0 min-h-[42px]"
                  >
                    {deviceStarting ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                        <span>获取授权码...</span>
                      </>
                    ) : (
                      <>
                        <KeyRound className="w-4 h-4" aria-hidden="true" />
                        <span>8 位授权码快捷登录</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={handleConnectGitHub}
                    disabled={connecting || !authStatus?.configured}
                    data-testid="connect-github-btn"
                    className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap shrink-0 min-h-[42px]"
                  >
                    {connecting ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                        <span>等待 GitHub 授权完成...</span>
                      </>
                    ) : (
                      <>
                        <GitBranch className="w-4 h-4" aria-hidden="true" />
                        <span>网页弹窗登录</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={refreshAuthStatus}
                    className="inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium rounded-lg border border-slate-200 text-slate-600 hover:text-slate-900 hover:bg-slate-50 whitespace-nowrap shrink-0"
                  >
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>刷新状态</span>
                  </button>
                </div>

                {deviceFlow && deviceFlow.mode === 'web' && (() => {
                  const codeParts = normalizeDeviceUserCode(deviceFlow.userCode);
                  const verifyUrl = buildDeviceVerificationUrl(
                    deviceFlow.verificationUri,
                    deviceFlow.userCode
                  );
                  return (
                    <div
                      data-testid="device-flow-card"
                      className="rounded-lg border border-blue-300 bg-blue-50/70 p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium text-slate-700">
                          打开 GitHub 核对/填入下方 8 位授权码并点击 Authorize（免回调 URL / 免 Client Secret）：
                        </span>
                        <button
                          type="button"
                          onClick={cancelDeviceFlow}
                          className="text-xs text-slate-500 hover:text-slate-800"
                        >
                          取消
                        </button>
                      </div>
                      <div className="flex flex-wrap items-center gap-3">
                        <div
                          aria-label={codeParts.formatted}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-900 text-white font-mono text-xl font-bold select-none"
                        >
                          {codeParts.firstHalf.split('').map((ch, idx) => (
                            <span
                              key={`w1-${idx}`}
                              className="inline-flex items-center justify-center w-7 h-8 rounded bg-slate-800 border border-slate-700"
                            >
                              {ch}
                            </span>
                          ))}
                          <span className="text-slate-400 px-0.5">-</span>
                          {codeParts.secondHalf.split('').map((ch, idx) => (
                            <span
                              key={`w2-${idx}`}
                              className="inline-flex items-center justify-center w-7 h-8 rounded bg-slate-800 border border-slate-700"
                            >
                              {ch}
                            </span>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => copyText('device-code', codeParts.clean)}
                          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50"
                        >
                          {copiedField === 'device-code' ? (
                            <>
                              <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                              <span>已复制 ({codeParts.clean})</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>复制纯 8 位码</span>
                            </>
                          )}
                        </button>
                        <a
                          href={verifyUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={() => {
                            void writeToClipboard(codeParts.clean);
                          }}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700"
                        >
                          <span>打开 GitHub 自动填码</span>
                          <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                        </a>
                      </div>
                      <p className="text-[11px] leading-relaxed text-slate-600">
                        已按无横线纯 8 位格式（<span className="font-mono font-semibold text-slate-800">{codeParts.clean}</span>）复制，点击蓝色按钮会尽量自动带入。若 GitHub 需要手动粘贴，请<strong className="text-slate-800">长按第 1 个方框 → 点浏览器弹出的「粘贴」</strong>（勿点手机输入法剪贴板条，输入法条会被单格限制截断为 1 位）。
                      </p>
                      {deviceStatusText && (
                        <div className="flex items-center gap-2 text-xs text-blue-700">
                          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                          <span>{deviceStatusText}</span>
                        </div>
                      )}
                    </div>
                  );
                })()}

                <div className="border-t border-slate-100 pt-2.5 space-y-2">
                  <button
                    type="button"
                    onClick={() => setShowWebPatBox((v) => !v)}
                    data-testid="toggle-web-pat-btn"
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
                  >
                    {showWebPatBox ? (
                      <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>备用方式：粘贴个人访问令牌 PAT（仅限 ghp_... / github_pat_...，勿填 Client Secret）</span>
                  </button>
                  {showWebPatBox && (
                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-2.5 text-xs">
                      <a
                        href={GITHUB_CREATE_TOKEN_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-white border border-slate-200 text-blue-700 font-medium hover:bg-blue-50 whitespace-nowrap"
                      >
                        <span>去 GitHub 生成令牌（已预选 repo + workflow，支持私有/公开库）</span>
                        <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                      </a>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="password"
                          value={directTokenInput}
                          onChange={(e) => setDirectTokenInput(e.target.value)}
                          placeholder="粘贴 ghp_... 或 github_pat_... 访问令牌"
                          autoComplete="off"
                          aria-label="GitHub 个人访问令牌"
                          className="flex-1 min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={handleConnectDirectToken}
                          disabled={verifyingToken || !directTokenInput.trim()}
                          data-testid="connect-web-pat-btn"
                          className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
                        >
                          {verifyingToken ? (
                            <>
                              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                              <span>验证中...</span>
                            </>
                          ) : (
                            <span>验证并登录</span>
                          )}
                        </button>
                      </div>
                      {(() => {
                        const hint = getTokenFormatHint(directTokenInput);
                        if (!hint) return null;
                        return (
                          <p className="text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5 leading-relaxed">
                            {hint}
                          </p>
                        );
                      })()}
                    </div>
                  )}
                </div>

                {authStatus && authStatus.configured && (() => {
                  const homepageUrl = authStatus.callbackUrl.replace(/\/auth\/callback\/?$/, '');
                  return (
                    <div className="border-t border-slate-100 pt-2.5">
                      <button
                        type="button"
                        onClick={() => setShowOAuthUrls((v) => !v)}
                        data-testid="toggle-oauth-urls-btn"
                        className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
                      >
                        {showOAuthUrls ? (
                          <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                        <span>查看当前 GitHub OAuth 的 Homepage URL 与回调地址</span>
                      </button>
                      {showOAuthUrls && (
                        <div className="mt-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-2.5 text-xs">
                          <p className="text-slate-600 leading-relaxed">
                            请确保 GitHub OAuth App 设置里的两项地址与下方完全一致（个人访问令牌 PAT 不使用这两项地址）：
                          </p>
                          {(
                            [
                              ['oauth-homepage', 'Homepage URL', homepageUrl],
                              ['oauth-callback-info', 'Authorization callback URL', authStatus.callbackUrl],
                            ] as const
                          ).map(([key, label, value]) => (
                            <div key={key}>
                              <div className="font-medium text-slate-700 mb-1">{label}</div>
                              <div className="flex items-center gap-2">
                                <input
                                  type="text"
                                  readOnly
                                  value={value}
                                  aria-label={label}
                                  className="flex-1 min-w-0 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-mono text-slate-800"
                                />
                                <button
                                  type="button"
                                  onClick={() => copyText(key, value)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                                >
                                  {copiedField === key ? (
                                    <>
                                      <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                                      <span>已复制</span>
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                                      <span>复制</span>
                                    </>
                                  )}
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {authStatus && !authStatus.configured && (
                  <div
                    data-testid="github-oauth-setup-hint"
                    className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-2.5 text-xs text-slate-700"
                  >
                    <p className="font-semibold text-slate-900">
                      首次使用需在环境变量中配置 GitHub OAuth 应用密钥
                    </p>
                    <ol className="list-decimal list-inside space-y-1 text-slate-600 leading-relaxed">
                      <li>
                        在 GitHub 打开{' '}
                        <a
                          href="https://github.com/settings/developers"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-blue-600 underline underline-offset-2"
                        >
                          Settings → Developer settings → OAuth Apps → New OAuth App
                        </a>
                      </li>
                      <li>
                        将下方回调地址填写到 <strong>Authorization callback URL</strong>：
                      </li>
                      <li>
                        将生成的 <span className="font-mono text-slate-900">GITHUB_CLIENT_ID</span>{' '}
                        和 <span className="font-mono text-slate-900">GITHUB_CLIENT_SECRET</span>{' '}
                        保存到 AI Studio 的 <strong>Settings → Secrets</strong>，然后刷新状态即可一键连接。
                      </li>
                    </ol>
                    <div className="flex items-center gap-2 pt-1">
                      <input
                        type="text"
                        readOnly
                        value={authStatus.callbackUrl}
                        aria-label="GitHub OAuth 回调地址"
                        className="flex-1 min-w-0 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-mono text-slate-800"
                      />
                      <button
                        type="button"
                        onClick={() => copyText('oauth-callback', authStatus.callbackUrl)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                      >
                        {copiedField === 'oauth-callback' ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                            <span>已复制</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>复制回调地址</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                  <div className="sm:col-span-7">
                    <label
                      htmlFor="github-repo-name"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      公开仓库名称（不存在时将自动创建 Public 公开库）
                    </label>
                    <div className="flex items-center rounded-lg border border-slate-300 bg-white overflow-hidden focus-within:border-blue-600">
                      <span className="px-2.5 py-2 text-xs font-mono text-slate-500 bg-slate-50 border-r border-slate-200 shrink-0">
                        {(backendOffline ? directUser?.login : authStatus?.user?.login) || ''}/
                      </span>
                      <input
                        id="github-repo-name"
                        type="text"
                        value={repoName}
                        onChange={(e) => setRepoName(e.target.value)}
                        placeholder={DEFAULT_GITHUB_REPO_NAME}
                        className="flex-1 min-w-0 px-3 py-2 text-sm font-mono text-slate-900 focus:outline-none"
                      />
                    </div>
                  </div>
                  <div className="sm:col-span-5">
                    <button
                      type="button"
                      onClick={handleSyncToGitHub}
                      disabled={isSyncing || pluginsJson.length === 0}
                      data-testid="sync-github-btn"
                      className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
                    >
                      {isSyncing ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                          <span>{syncProgress ? '同步中...' : '正在创建/同步到 GitHub...'}</span>
                        </>
                      ) : (
                        <>
                          <CloudUpload className="w-4 h-4" aria-hidden="true" />
                          <span>
                            {githubSyncResult ? '同步更新到 GitHub' : '一键创建公开库并同步'}
                          </span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {syncProgress && (
                  <p className="text-xs font-mono text-blue-700">{syncProgress}</p>
                )}

                <label className="inline-flex items-center gap-2 text-xs text-slate-600 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeKotlinProviders}
                    onChange={(e) => setIncludeKotlinProviders(e.target.checked)}
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  <span>
                    同时推送官方 CloudStream Gradle 模板与 <span className="font-mono">.github/workflows/build.yml</span>（自动编译生成可安装的 <span className="font-mono">.cs3</span> 与 <span className="font-mono">plugins.json</span>）
                  </span>
                </label>
              </div>
            )}

            {(authError || syncError) && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
              >
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{syncError || authError}</span>
              </div>
            )}

            {githubSyncResult && (
              <div
                className="pt-4 border-t border-slate-100 space-y-3"
                data-testid="github-synced-urls-panel"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-medium text-emerald-800">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
                    <span>
                      {githubSyncResult.skippedNoChanges ? (
                        <>
                          内容与上次同步完全一致，已跳过重复提交（未新增扩展编译任务） ·{' '}
                          <span className="font-mono">
                            {githubSyncResult.owner}/{githubSyncResult.repoName}
                          </span>
                        </>
                      ) : (
                        <>
                          已{githubSyncResult.createdNewRepo ? '自动创建公开库并' : ''}同步{' '}
                          {githubSyncResult.syncedFiles.length} 个文件到{' '}
                          <span className="font-mono">
                            {githubSyncResult.owner}/{githubSyncResult.repoName}
                          </span>
                        </>
                      )}
                    </span>
                  </div>
                  <div className="flex items-center gap-3">
                    {githubSyncResult.actionsUrl && (
                      <a
                        href={githubSyncResult.actionsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 hover:text-emerald-800 whitespace-nowrap"
                      >
                        <span>查看 .cs3 编译进度</span>
                        <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                      </a>
                    )}
                    <a
                      href={githubSyncResult.repoUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-700 whitespace-nowrap"
                    >
                      <span>打开 GitHub 仓库</span>
                      <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                    </a>
                    <a
                      href={githubSyncResult.deepLink}
                      className="inline-flex items-center gap-1 text-xs font-medium text-slate-800 hover:text-blue-600 whitespace-nowrap"
                    >
                      <Smartphone className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>唤起 CloudStream</span>
                    </a>
                  </div>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {githubSyncResult.skippedNoChanges ? (
                    <>
                      检测到本次待同步文件与远端仓库最新提交完全一致，已自动跳过 Git 推送，<strong>不会在 GitHub Actions 中新增或排队新的扩展编译任务</strong>；若上一次编译仍在进行中，也不会被打断。
                    </>
                  ) : (
                    <>
                      提示：已同步官方 Gradle 模板与增量编译脚本，GitHub Actions 仅重新编译有改动的站点模块并复用未改动站点的 <span className="font-mono">.cs3</span> 缓存；等 Actions 变绿后再用下方 <span className="font-mono">repo.json</span> 链接导入 CloudStream 即可直接安装使用。
                    </>
                  )}
                </p>
                {!githubSyncResult.skippedNoChanges &&
                  (githubSyncResult.changedModules || githubSyncResult.unchangedModules) && (
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-900">
                      {githubSyncResult.changedModules && githubSyncResult.changedModules.length > 0 ? (
                        <span>
                          增量编译：本次有{' '}
                          <strong>{githubSyncResult.changedModules.length}</strong> 个站点改动将重新编译（
                          <span className="font-mono">
                            {githubSyncResult.changedModules.join(', ')}
                          </span>
                          ）
                          {githubSyncResult.unchangedModules &&
                          githubSyncResult.unchangedModules.length > 0
                            ? `；另有 ${githubSyncResult.unchangedModules.length} 个未改动站点跳过编译并保留原版本号。`
                            : '。'}
                        </span>
                      ) : (
                        <span>
                          增量编译：所有{' '}
                          <strong>{githubSyncResult.unchangedModules?.length || 0}</strong>{' '}
                          个站点规则均无改动，GitHub Actions 将直接跳过 Gradle 编译并复用已有缓存。
                        </span>
                      )}
                    </div>
                  )}

                {/* Live .cs3 GitHub Actions Build Status Receipt */}
                {(() => {
                  const isSuccess =
                    !waitingForNewRun &&
                    buildStatus?.status === 'completed' &&
                    buildStatus.conclusion === 'success';
                  const isFailed =
                    !waitingForNewRun &&
                    buildStatus?.status === 'completed' &&
                    (buildStatus.conclusion === 'failure' ||
                      buildStatus.conclusion === 'timed_out' ||
                      buildStatus.conclusion === 'action_required');
                  const isCancelled =
                    !waitingForNewRun &&
                    buildStatus?.status === 'completed' &&
                    (buildStatus.conclusion === 'cancelled' ||
                      buildStatus.conclusion === 'skipped');
                  const isRunning = !waitingForNewRun && buildStatus?.status === 'in_progress';
                  const isQueued = !waitingForNewRun && buildStatus?.status === 'queued';

                  const liveElapsedSec = (() => {
                    if (waitingForNewRun && githubSyncResult.syncedAt) {
                      return Math.max(
                        0,
                        Math.round((buildNowMs - Date.parse(githubSyncResult.syncedAt)) / 1000)
                      );
                    }
                    if ((isRunning || isQueued) && (buildStatus?.startedAt || buildStatus?.createdAt)) {
                      const baseIso = buildStatus.startedAt || buildStatus.createdAt!;
                      return Math.max(0, Math.round((buildNowMs - Date.parse(baseIso)) / 1000));
                    }
                    return buildStatus?.durationSec;
                  })();

                  const finishedTimeStr =
                    buildStatus?.status === 'completed' && buildStatus.updatedAt
                      ? new Date(buildStatus.updatedAt).toLocaleTimeString('zh-CN', {
                          hour12: false,
                        })
                      : null;

                  const cardStyle = isSuccess
                    ? 'border-emerald-200 bg-emerald-50/80 text-emerald-900'
                    : isFailed
                      ? 'border-red-200 bg-red-50/80 text-red-900'
                      : isRunning || waitingForNewRun
                        ? 'border-blue-200 bg-blue-50/80 text-blue-900'
                        : isQueued
                          ? 'border-amber-200 bg-amber-50/80 text-amber-900'
                          : 'border-slate-200 bg-slate-50 text-slate-700';

                  return (
                    <div
                      data-testid="cs3-build-receipt-card"
                      className={`rounded-lg border px-3 py-2.5 text-xs space-y-1.5 ${cardStyle}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 font-medium min-w-0">
                          {isSuccess ? (
                            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                          ) : isFailed ? (
                            <XCircle className="w-4 h-4 text-red-600 shrink-0" />
                          ) : isRunning || waitingForNewRun ? (
                            <Loader2 className="w-4 h-4 text-blue-600 animate-spin shrink-0" />
                          ) : isQueued ? (
                            <Clock className="w-4 h-4 text-amber-600 shrink-0" />
                          ) : (
                            <Clock className="w-4 h-4 text-slate-500 shrink-0" />
                          )}
                          <span className="truncate">
                            {waitingForNewRun
                              ? '.cs3 编译回执：已推送，等待 GitHub Actions 启动本次编译...'
                              : isSuccess
                                ? `.cs3 编译回执：#${buildStatus?.runNumber ?? ''} 编译成功，可直接导入 CloudStream`
                                : isFailed
                                  ? `.cs3 编译回执：#${buildStatus?.runNumber ?? ''} 编译失败`
                                  : isCancelled
                                    ? `.cs3 编译回执：#${buildStatus?.runNumber ?? ''} 本次编译已取消`
                                    : isRunning
                                      ? `.cs3 编译回执：#${buildStatus?.runNumber ?? ''} 正在云端编译扩展...`
                                      : isQueued
                                        ? `.cs3 编译回执：#${buildStatus?.runNumber ?? ''} 排队等待编译节点...`
                                        : buildStatusLoading && !buildStatus
                                          ? '.cs3 编译回执：正在查询云端编译状态...'
                                          : buildStatus && !buildStatus.found
                                            ? '.cs3 编译回执：暂未检测到编译记录'
                                            : '.cs3 编译回执：点击右侧刷新查看最新编译状态'}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {buildStatus?.htmlUrl && (
                            <a
                              href={buildStatus.htmlUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-[11px] font-medium underline underline-offset-2 opacity-85 hover:opacity-100"
                            >
                              <span>{isFailed ? '查看失败日志' : '本次记录'}</span>
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              void checkBuildStatus({
                                owner: githubSyncResult.owner,
                                repoName: githubSyncResult.repoName,
                              })
                            }
                            disabled={buildStatusLoading}
                            className="inline-flex items-center gap-1 rounded border border-current/20 bg-white/75 px-2 py-0.5 text-[11px] font-medium hover:bg-white disabled:opacity-60"
                          >
                            <RefreshCw
                              className={`w-3 h-3 ${buildStatusLoading ? 'animate-spin' : ''}`}
                            />
                            <span>刷新状态</span>
                          </button>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] opacity-90">
                        {typeof liveElapsedSec === 'number' && (
                          <span className="inline-flex items-center gap-1 font-mono">
                            <Clock className="w-3 h-3 shrink-0" />
                            {isRunning || waitingForNewRun
                              ? `已耗时 ${formatBuildDuration(liveElapsedSec)}`
                              : isQueued
                                ? `已等待 ${formatBuildDuration(liveElapsedSec)}`
                                : `编译耗时 ${formatBuildDuration(liveElapsedSec)}`}
                          </span>
                        )}
                        {finishedTimeStr && <span>完成时间：{finishedTimeStr}</span>}
                        {buildStatus?.stepName && (isRunning || isFailed) && (
                          <span className="truncate">
                            {isFailed ? '失败步骤：' : '当前步骤：'}
                            <span className="font-mono">{buildStatus.stepName}</span>
                          </span>
                        )}
                        {isBuildActive && <span>· 每 6 秒自动刷新，完成后自动停止</span>}
                      </div>

                      {buildStatusError && (
                        <div className="text-[11px] text-red-700">{buildStatusError}</div>
                      )}
                    </div>
                  );
                })()}

                {(
                  [
                    [
                      'gh-repo',
                      'repo.json 永久直链（复制此地址到 CloudStream → 设置 → 扩展 → 添加仓库）',
                      githubSyncResult.repoJsonUrl,
                    ],
                    ['gh-deeplink', 'cloudstreamrepo:// 安卓一键导入深链', githubSyncResult.deepLink],
                    ['gh-plugins', 'plugins.json 插件索引直链', githubSyncResult.pluginsJsonUrl],
                    ['gh-sources', 'sources.json 提取规则直链', githubSyncResult.sourcesJsonUrl],
                  ] as const
                ).map(([key, label, value]) => (
                  <div key={key}>
                    <div className="text-xs font-medium text-slate-600 mb-1">{label}</div>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        readOnly
                        value={value}
                        aria-label={label}
                        className="flex-1 min-w-0 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-mono text-slate-800"
                      />
                      <button
                        type="button"
                        onClick={() => copyText(key, value)}
                        aria-label={`复制 ${label}`}
                        className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                      >
                        {copiedField === key ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                            <span>已复制</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>复制</span>
                          </>
                        )}
                      </button>
                      {key !== 'gh-deeplink' && (
                        <a
                          href={value}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`在新标签查看 ${label}`}
                          className="p-2 rounded-lg border border-slate-200 text-slate-600 hover:text-blue-600 hover:bg-slate-50 shrink-0"
                        >
                          <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* QR Code Column */}
          <div className="lg:col-span-4 pt-5 border-t border-slate-100 lg:pt-0 lg:border-t-0 lg:border-l lg:pl-6 flex flex-col items-center text-center">
            <div className="inline-flex p-1 bg-slate-100 rounded-lg mb-3">
              <button
                type="button"
                onClick={() => setQrMode('deeplink')}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  qrMode === 'deeplink' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                }`}
              >
                深链扫码
              </button>
              <button
                type="button"
                onClick={() => setQrMode('http')}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  qrMode === 'http' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                }`}
              >
                JSON 地址
              </button>
            </div>

            {qrDataUrl ? (
              <img
                src={qrDataUrl}
                alt={qrMode === 'deeplink' ? 'CloudStream 深链导入二维码' : 'repo.json 链接二维码'}
                width={180}
                height={180}
                className="rounded-lg border border-slate-200 bg-white p-1.5"
              />
            ) : (
              <div className="w-[180px] h-[180px] rounded-lg border border-dashed border-slate-300 bg-slate-50 flex flex-col items-center justify-center p-4 text-xs text-slate-500">
                <Smartphone className="w-6 h-6 text-slate-400 mb-2" aria-hidden="true" />
                <span>同步到 GitHub 或生成临时托管链接后显示扫码二维码</span>
              </div>
            )}

            <p className="mt-3 text-xs text-slate-600 leading-relaxed max-w-[220px]">
              {activeQrSource
                ? `当前来源：${activeQrSource.label}`
                : '使用安卓手机扫描二维码，即可直接传递仓库地址给 CloudStream 客户端。'}
            </p>
          </div>
        </div>
      </section>

      {cloudSync && (() => {
        const useDirect = backendOffline || (!authStatus?.connected && Boolean(directToken && directUser));
        const activeUser = useDirect ? directUser : authStatus?.connected ? authStatus.user : null;
        const isConnected = Boolean(activeUser && (useDirect ? directToken : authStatus?.connected));
        return (
          <GitHubCloudSyncCard
            connected={isConnected}
            user={activeUser || null}
            useDirectApi={useDirect}
            getDirectToken={async (options?: { forceRefresh?: boolean }) => {
              let tokenToUse = loadSavedDirectToken() || directToken;
              const activeRefresh = loadSavedDirectRefreshToken() || directRefreshToken;
              const activeExp = loadSavedDirectTokenExpiresAt() ?? directTokenExpiresAt;
              if (activeRefresh && (options?.forceRefresh || isTokenExpiringSoon(activeExp))) {
                try {
                  const refreshed = await attemptDirectTokenRefresh(activeRefresh);
                  if (refreshed) tokenToUse = refreshed;
                } catch {
                  // let caller handle 401
                }
              }
              return tokenToUse || null;
            }}
            onAuthExpired={() => {
              if (useDirect) {
                clearSavedDirectAuth();
                setDirectToken('');
                setDirectRefreshToken('');
                setDirectTokenExpiresAt(undefined);
                setDirectUser(null);
              } else {
                void refreshAuthStatus();
              }
            }}
            workspaces={cloudSync.workspaces}
            activeWorkspaceId={cloudSync.activeWorkspaceId}
            memoryRecords={cloudSync.memoryRecords}
            watchHistory={cloudSync.watchHistory}
            onApplyPullResult={cloudSync.onApplyPullResult}
            onNotify={cloudSync.onNotify}
          />
        );
      })()}

      {/* Secondary Card: Temporary Hosted Preview Link (collapsible) */}
      <section
        aria-label="临时在线托管预览"
        className="bg-white border border-slate-200 rounded-xl overflow-hidden"
      >
        <button
          type="button"
          onClick={() => setShowHostedCard((v) => !v)}
          aria-expanded={showHostedCard}
          className="w-full px-4 sm:px-5 py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50 transition-colors"
        >
          <div className="min-w-0">
            <div className="text-sm font-semibold text-slate-900">
              临时测试直链
              <span className="ml-2 text-[11px] font-normal text-slate-500">
                免登录 GitHub
              </span>
            </div>
          </div>
          <span className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 whitespace-nowrap shrink-0">
            <span>{showHostedCard ? '收起' : hostedResult ? '查看直链' : '展开'}</span>
            {showHostedCard ? (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </span>
        </button>

        {showHostedCard && (
          <div className="px-4 sm:px-5 pb-4 pt-3 border-t border-slate-100 space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <p className="text-xs text-slate-500">
                仅用于临时验证 JSON 结构；长期使用请优先同步到上方 GitHub 仓库。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handlePublishHosted}
                  disabled={isPublishing || pluginsJson.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 text-slate-800 hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  {isPublishing ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      <span>生成中...</span>
                    </>
                  ) : (
                    <>
                      <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>{hostedResult ? '更新临时直链' : '生成临时链接'}</span>
                    </>
                  )}
                </button>
                {hostedResult && (
                  <a
                    href={hostedResult.deepLink}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
                  >
                    <Smartphone className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>唤起测试</span>
                  </a>
                )}
              </div>
            </div>

            {publishError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
              >
                <AlertTriangle className="w-3.5 h-3.5 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{publishError}</span>
              </div>
            )}

            {hostedResult && (
              <div className="space-y-2.5" data-testid="hosted-urls-panel">
                {(
                  [
                    ['repo', '临时 repo.json 地址', hostedResult.repoJsonUrl],
                    ['deeplink', '临时 cloudstreamrepo:// 深链', hostedResult.deepLink],
                    ['plugins', '临时 plugins.json 地址', hostedResult.pluginsJsonUrl],
                  ] as const
                ).map(([key, label, value]) => (
                  <div key={key}>
                    <div className="text-[11px] font-medium text-slate-500 mb-1">{label}</div>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        readOnly
                        value={value}
                        aria-label={label}
                        className="flex-1 min-w-0 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono text-slate-800"
                      />
                      <button
                        type="button"
                        onClick={() => copyText(key, value)}
                        aria-label={`复制 ${label}`}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                      >
                        {copiedField === key ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                            <span>已复制</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>复制</span>
                          </>
                        )}
                      </button>
                      {key !== 'deeplink' && (
                        <a
                          href={value}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`在新标签查看 ${label}`}
                          className="p-1.5 rounded-lg border border-slate-200 text-slate-600 hover:text-blue-600 hover:bg-slate-50 shrink-0"
                        >
                          <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Step-by-step Android Import Guide (collapsible) */}
      <section
        aria-label="安卓 CloudStream 完整使用步骤"
        className="bg-white border border-slate-200 rounded-xl overflow-hidden"
      >
        <button
          type="button"
          onClick={() => setShowImportSteps((v) => !v)}
          aria-expanded={showImportSteps}
          className="w-full px-4 sm:px-5 py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50 transition-colors"
        >
          <span className="text-sm font-semibold text-slate-900">
            客户端导入步骤与离线构建包
          </span>
          <span className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 whitespace-nowrap shrink-0">
            <span>{showImportSteps ? '收起' : '展开'}</span>
            {showImportSteps ? (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </span>
        </button>

        {showImportSteps && (
          <div className="px-4 sm:px-5 pb-4 pt-3 border-t border-slate-100 space-y-4">
            <ol className="grid grid-cols-1 md:grid-cols-2 gap-3.5 text-xs">
              <li className="space-y-1">
                <div className="font-semibold text-slate-900">01. 安装 CloudStream 客户端</div>
                <p className="text-slate-600 leading-relaxed">
                  访问{' '}
                  <a
                    href="https://cloudstreamrepo.com/download.html"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-mono text-blue-600 underline underline-offset-2"
                  >
                    cloudstreamrepo.com/download.html
                  </a>{' '}
                  下载最新 APK。
                </p>
              </li>
              <li className="space-y-1">
                <div className="font-semibold text-slate-900">02. 同步 GitHub 获取直链</div>
                <p className="text-slate-600 leading-relaxed">
                  在上方完成同步后复制 <span className="font-mono">repo.json</span> Raw 直链或直接扫码。
                </p>
              </li>
              <li className="space-y-1">
                <div className="font-semibold text-slate-900">03. 客户端添加仓库</div>
                <p className="text-slate-600 leading-relaxed">
                  打开 设置 → 扩展 → 添加仓库，粘贴 <span className="font-mono">repo.json</span> 地址并确认。
                </p>
              </li>
              <li className="space-y-1">
                <div className="font-semibold text-slate-900">04. 安装扩展开始播放</div>
                <p className="text-slate-600 leading-relaxed">
                  GitHub Actions 自动产出 <span className="font-mono">.cs3</span> 后即可在客户端安装使用。
                </p>
              </li>
            </ol>

            <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2.5">
              <a
                href="https://cloudstreamrepo.com/download.html"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-700"
              >
                <span>CloudStream 官方下载页</span>
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              </a>
              <button
                type="button"
                onClick={onExportZip}
                disabled={isExporting || pluginsJson.length === 0}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap shrink-0"
              >
                <Package className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{isExporting ? '打包中...' : '导出构建包 (.zip)'}</span>
              </button>
            </div>
          </div>
        )}
      </section>

      {appUpdate && <AppUpdateCard {...appUpdate} />}

      <KeystoreGeneratorCard />
    </div>
  );
}
