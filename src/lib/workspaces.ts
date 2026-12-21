import { DEFAULT_GITHUB_REPO_NAME } from './githubSync.ts';
import type {
  ExtractedSiteProfile,
  GitHubSyncResult,
  HostedRepoResult,
  RepoConfig,
  RepoWorkspace,
} from '../types/cloudstream.ts';

export const STORAGE_WORKSPACES_KEY = 'cloudstream_forge_workspaces_v1';
export const STORAGE_ACTIVE_WORKSPACE_KEY = 'cloudstream_forge_active_workspace_v1';

// Legacy single-repo keys preserved for seamless one-time migration
export const LEGACY_STORAGE_SITES_KEY = 'cloudstream_forge_sites_v1';
export const LEGACY_STORAGE_CONFIG_KEY = 'cloudstream_forge_config_v1';
export const LEGACY_STORAGE_HOSTED_KEY = 'cloudstream_forge_hosted_v1';
export const LEGACY_STORAGE_GITHUB_SYNC_KEY = 'cloudstream_forge_github_sync_v1';
export const LEGACY_STORAGE_REPO_NAME_KEY = 'cloudstream_forge_github_repo_name_v1';

export interface WorkspaceCategoryPreset {
  label: string;
  slug: string;
  description: string;
}

export const WORKSPACE_CATEGORY_PRESETS: WorkspaceCategoryPreset[] = [
  { label: '综合影视', slug: 'custom', description: '综合电影、剧集与常用视频站点仓库' },
  { label: '动漫番剧', slug: 'anime', description: '动漫、新番与二次元视频站点专用仓库' },
  { label: '欧美影视', slug: 'movies', description: '欧美电影、美剧与高清影视站点仓库' },
  { label: '亚洲剧集', slug: 'drama', description: '日剧、韩剧、港台与国产剧集站点仓库' },
  { label: '纪录片', slug: 'docs', description: '纪录片与科普专题视频站点仓库' },
  { label: '海外/成人', slug: 'adult', description: '按独立分类隔离管理的海外/成人站点仓库' },
  { label: '自定义', slug: 'collection', description: '按自定义站点主题分类建立的独立仓库' },
];

export const DEFAULT_REPO_CONFIG: RepoConfig = {
  name: '我的云流自建影视仓库',
  description: '通过云流源工坊自动提取并生成的自定义视频站点仓库',
  author: 'StreamForge',
  repositoryUrl: 'https://github.com/your-username/cloudstream-custom-repo',
  baseRawUrl: 'https://raw.githubusercontent.com/your-username/cloudstream-custom-repo/builds',
  manifestVersion: 1,
  apiVersion: 1,
};

function readStorageJson<T>(storage: Storage, key: string): T | null {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function suggestGithubRepoName(
  label: string,
  category: string,
  existingRepoNames: string[] = []
): string {
  const existing = new Set(existingRepoNames.map((n) => n.trim().toLowerCase()).filter(Boolean));
  const combined = `${label} ${category}`.toLowerCase();

  let slug = '';
  if (/动漫|番剧|anime|acg|漫画/.test(combined)) {
    slug = 'anime';
  } else if (/欧美|电影|movie|film/.test(combined)) {
    slug = 'movies';
  } else if (/日剧|韩剧|剧集|drama|tv/.test(combined)) {
    slug = 'drama';
  } else if (/纪录|doc/.test(combined)) {
    slug = 'docs';
  } else if (/成人|jav|18|nsfw|av|私密/.test(combined)) {
    slug = 'adult';
  } else if (/直播|live|iptv/.test(combined)) {
    slug = 'live';
  } else if (/综艺|variety/.test(combined)) {
    slug = 'variety';
  } else {
    const ascii = label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28);
    slug = ascii || 'custom';
  }

  const base = slug === 'custom' ? DEFAULT_GITHUB_REPO_NAME : `cloudstream-${slug}-repo`;
  if (!existing.has(base.toLowerCase())) {
    return base;
  }
  let idx = 2;
  while (existing.has(`${base}-${idx}`.toLowerCase())) {
    idx += 1;
  }
  return `${base}-${idx}`;
}

export function createWorkspace(params: {
  label: string;
  category?: string;
  githubRepoName?: string;
  author?: string;
  existingWorkspaces?: RepoWorkspace[];
}): RepoWorkspace {
  const category = (params.category || '综合影视').trim() || '综合影视';
  const label = params.label.trim() || `${category}仓库`;
  const existingNames = (params.existingWorkspaces || []).map((w) => w.githubRepoName);
  const githubRepoName =
    params.githubRepoName?.trim() || suggestGithubRepoName(label, category, existingNames);
  const author = params.author?.trim() || 'StreamForge';
  const ownerPlaceholder = author && author !== 'StreamForge' ? author : 'your-username';
  const preset = WORKSPACE_CATEGORY_PRESETS.find((p) => p.label === category);

  return {
    id: `ws_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    label,
    category,
    githubRepoName,
    config: {
      ...DEFAULT_REPO_CONFIG,
      name: label,
      description: preset?.description || `${label} — 通过云流源工坊自动生成的分类站点仓库`,
      author,
      repositoryUrl: `https://github.com/${ownerPlaceholder}/${githubRepoName}`,
      baseRawUrl: `https://raw.githubusercontent.com/${ownerPlaceholder}/${githubRepoName}/builds`,
    },
    sites: [],
    hostedResult: null,
    githubSyncResult: null,
    createdAt: new Date().toISOString(),
  };
}

function isValidWorkspace(item: unknown): item is RepoWorkspace {
  if (!item || typeof item !== 'object') return false;
  const w = item as Partial<RepoWorkspace>;
  return (
    typeof w.id === 'string' &&
    w.id.length > 0 &&
    typeof w.label === 'string' &&
    typeof w.githubRepoName === 'string' &&
    Boolean(w.config && typeof w.config === 'object') &&
    Array.isArray(w.sites)
  );
}

export function loadInitialWorkspaces(storage?: Storage): {
  workspaces: RepoWorkspace[];
  activeId: string;
} {
  const store = storage || (typeof localStorage !== 'undefined' ? localStorage : undefined);
  if (!store) {
    const fallback = createWorkspace({
      label: DEFAULT_REPO_CONFIG.name,
      category: '综合影视',
      githubRepoName: DEFAULT_GITHUB_REPO_NAME,
    });
    return { workspaces: [fallback], activeId: fallback.id };
  }

  const savedList = readStorageJson<unknown>(store, STORAGE_WORKSPACES_KEY);
  if (Array.isArray(savedList)) {
    const valid = savedList
      .filter(isValidWorkspace)
      .map((w) => ({
        ...w,
        category: w.category || '综合影视',
        githubRepoName: w.githubRepoName?.trim() || DEFAULT_GITHUB_REPO_NAME,
        config: { ...DEFAULT_REPO_CONFIG, ...w.config },
        sites: Array.isArray(w.sites) ? w.sites : [],
        hostedResult:
          w.hostedResult && typeof w.hostedResult.repoJsonUrl === 'string' ? w.hostedResult : null,
        githubSyncResult:
          w.githubSyncResult && typeof w.githubSyncResult.repoJsonUrl === 'string'
            ? w.githubSyncResult
            : null,
        createdAt: w.createdAt || new Date().toISOString(),
      }));

    if (valid.length > 0) {
      const savedActive = store.getItem(STORAGE_ACTIVE_WORKSPACE_KEY)?.trim() || '';
      const activeId = valid.some((w) => w.id === savedActive) ? savedActive : valid[0].id;
      return { workspaces: valid, activeId };
    }
  }

  // One-time migration from legacy single-repository localStorage keys
  const legacySitesRaw = readStorageJson<unknown>(store, LEGACY_STORAGE_SITES_KEY);
  const legacySites = Array.isArray(legacySitesRaw)
    ? (legacySitesRaw as ExtractedSiteProfile[])
    : [];
  const legacyConfigRaw = readStorageJson<Partial<RepoConfig>>(store, LEGACY_STORAGE_CONFIG_KEY);
  const legacyConfig: RepoConfig = legacyConfigRaw
    ? { ...DEFAULT_REPO_CONFIG, ...legacyConfigRaw }
    : { ...DEFAULT_REPO_CONFIG };
  const legacyHostedRaw = readStorageJson<HostedRepoResult>(store, LEGACY_STORAGE_HOSTED_KEY);
  const legacyHosted =
    legacyHostedRaw && typeof legacyHostedRaw.repoJsonUrl === 'string' ? legacyHostedRaw : null;
  const legacySyncRaw = readStorageJson<GitHubSyncResult>(store, LEGACY_STORAGE_GITHUB_SYNC_KEY);
  const legacySync =
    legacySyncRaw && typeof legacySyncRaw.repoJsonUrl === 'string' ? legacySyncRaw : null;
  const legacyRepoName =
    legacySync?.repoName?.trim() ||
    store.getItem(LEGACY_STORAGE_REPO_NAME_KEY)?.trim() ||
    DEFAULT_GITHUB_REPO_NAME;

  const migrated: RepoWorkspace = {
    id: 'ws_default',
    label: legacyConfig.name?.trim() || '默认影视库',
    category: '综合影视',
    githubRepoName: legacyRepoName,
    config: legacyConfig,
    sites: legacySites,
    hostedResult: legacyHosted,
    githubSyncResult: legacySync,
    createdAt: new Date().toISOString(),
  };

  return { workspaces: [migrated], activeId: migrated.id };
}

export function saveWorkspaces(
  workspaces: RepoWorkspace[],
  activeId: string,
  storage?: Storage
): void {
  const store = storage || (typeof localStorage !== 'undefined' ? localStorage : undefined);
  if (!store) return;
  try {
    store.setItem(STORAGE_WORKSPACES_KEY, JSON.stringify(workspaces));
    store.setItem(STORAGE_ACTIVE_WORKSPACE_KEY, activeId);
  } catch {
    // ignore storage quota errors
  }
}

export function transferSiteBetweenWorkspaces(params: {
  workspaces: RepoWorkspace[];
  fromWorkspaceId: string;
  toWorkspaceId: string;
  siteId: string;
  mode: 'move' | 'copy';
}): { workspaces: RepoWorkspace[]; transferredSiteName: string | null } {
  const { workspaces, fromWorkspaceId, toWorkspaceId, siteId, mode } = params;
  if (fromWorkspaceId === toWorkspaceId) {
    return { workspaces, transferredSiteName: null };
  }
  const sourceWs = workspaces.find((w) => w.id === fromWorkspaceId);
  const targetWs = workspaces.find((w) => w.id === toWorkspaceId);
  const site = sourceWs?.sites.find((s) => s.id === siteId);
  if (!sourceWs || !targetWs || !site) {
    return { workspaces, transferredSiteName: null };
  }

  const incomingSite: ExtractedSiteProfile =
    mode === 'copy'
      ? {
          ...site,
          id: `site_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        }
      : site;

  const nextWorkspaces = workspaces.map((ws) => {
    if (ws.id === fromWorkspaceId && mode === 'move') {
      return {
        ...ws,
        sites: ws.sites.filter((s) => s.id !== siteId),
      };
    }
    if (ws.id === toWorkspaceId) {
      const byOrigin = new Map(ws.sites.map((item) => [item.mainUrl, item]));
      byOrigin.set(incomingSite.mainUrl, incomingSite);
      return {
        ...ws,
        sites: Array.from(byOrigin.values()),
      };
    }
    return ws;
  });

  return { workspaces: nextWorkspaces, transferredSiteName: site.name };
}
