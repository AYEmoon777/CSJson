import JSZip from 'jszip';
import type {
  CategoryEntry,
  CloudStreamPluginEntry,
  CloudStreamRepoJson,
  CloudStreamSourceRule,
  CloudStreamSourcesJson,
  DynamicPlayerConfig,
  ExtractedSelectors,
  ExtractedSiteProfile,
  RepoConfig,
  RepoWorkspace,
  SearchRuleConfig,
  StreamHints,
  TvType,
} from '../types/cloudstream.ts';
import { sanitizeInternalName } from './cloudstream.ts';
import {
  DEFAULT_REPO_CONFIG,
  createWorkspace,
  suggestGithubRepoName,
} from './workspaces.ts';

export const MAX_REPO_ZIP_BYTES = 25 * 1024 * 1024;
export const MAX_REPO_ZIP_ENTRIES = 250;
export const MAX_REPO_JSON_BYTES = 5 * 1024 * 1024;

export interface WorkspaceBackupFile {
  schemaVersion: 1;
  app: 'CloudStreamForge';
  exportedAt: string;
  workspace: {
    label: string;
    category: string;
    githubRepoName: string;
    config: RepoConfig;
    sites: ExtractedSiteProfile[];
  };
}

export interface ParsedRepoImport {
  sourceFormat: 'backup' | 'legacy';
  label: string;
  category: string;
  githubRepoName: string;
  config: RepoConfig;
  sites: ExtractedSiteProfile[];
  exportedAt?: string;
  warnings: string[];
}

export type ParseRepoImportResult =
  | { ok: true; data: ParsedRepoImport }
  | { ok: false; error: string };

export type RepoImportMode = 'new' | 'merge' | 'replace';

const VALID_TV_TYPES = new Set<TvType>([
  'Movie',
  'TvSeries',
  'Anime',
  'AsianDrama',
  'Documentary',
  'Live',
  'Cartoon',
  'Others',
]);

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function stripDangerousKeys<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripDangerousKeys(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      out[k] = stripDangerousKeys(v);
    }
    return out as T;
  }
  return value;
}

export function safeHttpUrl(raw: unknown, fallback = ''): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString().replace(/\/$/, trimmed.endsWith('/') ? '/' : '');
    }
  } catch {
    return fallback;
  }
  return fallback;
}

function safeOriginUrl(raw: unknown): string {
  const full = safeHttpUrl(raw, '');
  if (!full) return '';
  try {
    return new URL(full).origin;
  } catch {
    return '';
  }
}

export function safeString(raw: unknown, fallback = '', maxLen = 500): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, maxLen) : fallback;
}

function normalizeTvTypes(raw: unknown): TvType[] {
  if (!Array.isArray(raw)) return ['Movie', 'TvSeries'];
  const list = raw
    .filter((item): item is TvType => typeof item === 'string' && VALID_TV_TYPES.has(item as TvType));
  return list.length > 0 ? Array.from(new Set(list)) : ['Movie', 'TvSeries'];
}

function normalizeSelectors(raw: unknown): ExtractedSelectors {
  const obj = raw && typeof raw === 'object' ? (raw as Partial<ExtractedSelectors>) : {};
  return {
    listItem: safeString(obj.listItem, '.video-item, .card, article'),
    title: safeString(obj.title, 'a[title], h3, h2, .title'),
    link: safeString(obj.link, 'a[href]'),
    poster: safeString(obj.poster, 'img'),
    posterAttr: safeString(obj.posterAttr, 'src', 64),
    badge: safeString(obj.badge, '.badge, .tag, .label'),
    episodeItem: safeString(obj.episodeItem, '.episode a, .episodes li a'),
    playerIframe: safeString(obj.playerIframe, 'iframe[src]'),
  };
}

function normalizeCategories(raw: unknown): CategoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: CategoryEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const cat = item as Partial<CategoryEntry>;
    const name = safeString(cat.name, '', 80);
    const path = safeString(cat.path, '', 260);
    if (!name || !path) continue;
    if (/^javascript:/i.test(path) || /^data:/i.test(path)) continue;
    const tvType =
      typeof cat.tvType === 'string' && VALID_TV_TYPES.has(cat.tvType as TvType)
        ? (cat.tvType as TvType)
        : 'Movie';
    out.push({ name, path, tvType });
  }
  return out;
}

function normalizeStreamHints(raw: unknown): StreamHints {
  const obj = raw && typeof raw === 'object' ? (raw as Partial<StreamHints>) : {};
  const hosts = Array.isArray(obj.iframeHosts)
    ? obj.iframeHosts
        .filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
        .map((h) => h.trim().slice(0, 120))
    : [];
  return {
    hasM3u8: Boolean(obj.hasM3u8),
    hasMp4: Boolean(obj.hasMp4),
    iframeHosts: Array.from(new Set(hosts)),
    playerPattern: safeString(obj.playerPattern, '', 160),
  };
}

function sanitizeSearchConfig(raw: unknown): SearchRuleConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Partial<SearchRuleConfig>;
  const cleaned: SearchRuleConfig = {
    method: obj.method === 'POST' ? 'POST' : 'GET',
    responseType: obj.responseType === 'json' ? 'json' : 'html',
    verified: Boolean(obj.verified),
  };
  if (typeof obj.paramName === 'string' && obj.paramName.trim()) {
    cleaned.paramName = obj.paramName.trim().slice(0, 80);
  }
  if (typeof obj.listItemSelector === 'string' && obj.listItemSelector.trim()) {
    cleaned.listItemSelector = obj.listItemSelector.trim().slice(0, 260);
  }
  if (typeof obj.titleSelector === 'string' && obj.titleSelector.trim()) {
    cleaned.titleSelector = obj.titleSelector.trim().slice(0, 260);
  }
  if (typeof obj.linkSelector === 'string' && obj.linkSelector.trim()) {
    cleaned.linkSelector = obj.linkSelector.trim().slice(0, 260);
  }
  if (typeof obj.posterSelector === 'string' && obj.posterSelector.trim()) {
    cleaned.posterSelector = obj.posterSelector.trim().slice(0, 260);
  }
  if (typeof obj.verifiedQuery === 'string' && obj.verifiedQuery.trim()) {
    cleaned.verifiedQuery = obj.verifiedQuery.trim().slice(0, 120);
  }
  if (typeof obj.verifiedCount === 'number' && Number.isFinite(obj.verifiedCount)) {
    cleaned.verifiedCount = Math.max(0, Math.round(obj.verifiedCount));
  }
  if (typeof obj.detailUrlPattern === 'string' && obj.detailUrlPattern.trim()) {
    cleaned.detailUrlPattern = obj.detailUrlPattern.trim().slice(0, 300);
  }
  if (Array.isArray(obj.fallbackTemplates)) {
    cleaned.fallbackTemplates = obj.fallbackTemplates
      .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      .map((t) => t.trim().slice(0, 300));
  }
  if (
    obj.mode === 'standard' ||
    obj.mode === 'slug-direct' ||
    obj.mode === 'rss' ||
    obj.mode === 'proxy-api'
  ) {
    cleaned.mode = obj.mode;
  }
  if (typeof obj.slugDetailPattern === 'string' && obj.slugDetailPattern.trim()) {
    cleaned.slugDetailPattern = obj.slugDetailPattern.trim().slice(0, 300);
  }
  if (typeof obj.rssFeedPath === 'string' && obj.rssFeedPath.trim()) {
    cleaned.rssFeedPath = obj.rssFeedPath.trim().slice(0, 260);
  }
  if (typeof obj.idField === 'string' && obj.idField.trim()) {
    cleaned.idField = obj.idField.trim().slice(0, 80);
  }
  if (obj.slugNormalize !== undefined) {
    cleaned.slugNormalize = Boolean(obj.slugNormalize);
  }
  return cleaned;
}

function sanitizeDynamicPlayer(raw: unknown): DynamicPlayerConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Partial<DynamicPlayerConfig>;
  const endpoint = safeString(obj.endpoint, '', 300);
  if (!endpoint) return undefined;
  const encryption =
    obj.encryption === 'base64-xor' ||
    obj.encryption === 'base64' ||
    obj.encryption === 'plain' ||
    obj.encryption === 'aes-cbc'
      ? obj.encryption
      : 'plain';
  const cleaned: DynamicPlayerConfig = {
    endpoint,
    method: obj.method === 'GET' ? 'GET' : 'POST',
    encryption,
  };
  const optFields = [
    'tokenVar',
    'tokenParam',
    'keyVar',
    'filmIdParam',
    'episodeParam',
    'filmIdAttr',
    'episodeAttr',
    'encField',
    'nextTokenField',
    'nextKeyField',
    'serverButtonSelector',
    'embedApiAttr',
    'embedHostHint',
  ] as const;
  for (const field of optFields) {
    const val = obj[field];
    if (typeof val === 'string' && val.trim()) {
      cleaned[field] = val.trim().slice(0, 200);
    }
  }
  if (obj.embedNeedsAbZero !== undefined) {
    cleaned.embedNeedsAbZero = Boolean(obj.embedNeedsAbZero);
  }
  if (Array.isArray(obj.sourceScriptUrls)) {
    cleaned.sourceScriptUrls = obj.sourceScriptUrls
      .map((u) => safeHttpUrl(u, ''))
      .filter(Boolean);
  }
  if (obj.sourceMode === 'inline' || obj.sourceMode === 'script' || obj.sourceMode === 'fallback') {
    cleaned.sourceMode = obj.sourceMode;
  }
  return cleaned;
}

/**
 * Strips ephemeral cookies/session headers before embedding a workspace backup inside exported ZIPs.
 */
export function buildWorkspaceBackupPayload(params: {
  label: string;
  category: string;
  githubRepoName: string;
  config: RepoConfig;
  sites: ExtractedSiteProfile[];
}): WorkspaceBackupFile {
  const sanitizedSites: ExtractedSiteProfile[] = params.sites.map((site) => {
    const nextSearchConfig = site.searchConfig ? { ...site.searchConfig } : undefined;
    if (nextSearchConfig && 'autoCookie' in nextSearchConfig) {
      delete nextSearchConfig.autoCookie;
    }

    let nextPlayback = site.playbackVerification;
    if (nextPlayback) {
      const nextPatch = nextPlayback.suggestedSitePatch
        ? { ...nextPlayback.suggestedSitePatch }
        : undefined;
      if (nextPatch && 'autoCookie' in nextPatch) {
        delete nextPatch.autoCookie;
      }
      nextPlayback = {
        ...nextPlayback,
        capturedCookies: undefined,
        routes: (nextPlayback.routes || []).map((route) => {
          const nextHeaders = { ...(route.capturedHeaders || {}) };
          delete nextHeaders.cookie;
          return { ...route, capturedHeaders: nextHeaders };
        }),
        suggestedSitePatch: nextPatch,
      };
    }

    const nextSniff = site.savedSniffResult
      ? { ...site.savedSniffResult, autoCookie: undefined }
      : undefined;

    return {
      ...site,
      searchConfig: nextSearchConfig,
      playbackVerification: nextPlayback,
      savedSniffResult: nextSniff,
    };
  });

  return {
    schemaVersion: 1,
    app: 'CloudStreamForge',
    exportedAt: new Date().toISOString(),
    workspace: {
      label: params.label.trim() || params.config.name.trim() || '导入仓库',
      category: params.category.trim() || '综合影视',
      githubRepoName: params.githubRepoName.trim(),
      config: { ...params.config },
      sites: sanitizedSites,
    },
  };
}

export function makeImportedSiteId(internalName: string, index: number): string {
  return `imp-${sanitizeInternalName(internalName, `site${index + 1}`).toLowerCase()}-${Date.now().toString(36)}-${index}`;
}

export function sanitizeImportedSite(raw: unknown, index: number): ExtractedSiteProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<ExtractedSiteProfile>;
  const mainUrl = safeOriginUrl(obj.mainUrl) || safeHttpUrl(obj.mainUrl, '');
  if (!mainUrl) return null;

  let hostname = '';
  try {
    hostname = new URL(mainUrl).hostname.replace(/^www\./i, '');
  } catch {
    hostname = `site${index + 1}`;
  }

  const name = safeString(obj.name, hostname, 120);
  const internalName = sanitizeInternalName(
    safeString(obj.internalName, name, 80),
    `Site${index + 1}`
  );
  const iconUrl =
    safeHttpUrl(obj.iconUrl, '') || `https://www.google.com/s2/favicons?sz=128&domain=${encodeURIComponent(hostname)}`;
  const searchConfig = sanitizeSearchConfig(obj.searchConfig);
  const dynamicPlayer = sanitizeDynamicPlayer(obj.dynamicPlayer);
  const apiEndpoint = safeHttpUrl(obj.apiEndpoint, '') || undefined;

  const statusRaw = obj.status;
  const status: 0 | 1 | 2 | 3 =
    statusRaw === 0 || statusRaw === 1 || statusRaw === 2 || statusRaw === 3 ? statusRaw : 1;

  const sourceMode: 'live' | 'html' | 'sample' =
    obj.sourceMode === 'live' || obj.sourceMode === 'html' || obj.sourceMode === 'sample'
      ? obj.sourceMode
      : 'html';

  const playbackVerification =
    obj.playbackVerification && typeof obj.playbackVerification === 'object'
      ? {
          ...obj.playbackVerification,
          capturedCookies: undefined,
          routes: Array.isArray(obj.playbackVerification.routes)
            ? obj.playbackVerification.routes.map((route) => {
                const nextHeaders = { ...(route.capturedHeaders || {}) };
                delete nextHeaders.cookie;
                return { ...route, capturedHeaders: nextHeaders };
              })
            : [],
        }
      : undefined;

  return {
    id: safeString(obj.id, '', 100) || makeImportedSiteId(internalName, index),
    enabled: obj.enabled !== false,
    sourceMode,
    name,
    internalName,
    mainUrl,
    description: safeString(obj.description, `${name}（从仓库包导入）`, 400),
    language: safeString(obj.language, 'zh', 16),
    iconUrl,
    tvTypes: normalizeTvTypes(obj.tvTypes),
    cmsType: safeString(obj.cmsType, 'Unknown', 80),
    searchUrlTemplate: safeString(obj.searchUrlTemplate, '/search?q={query}', 300),
    selectors: normalizeSelectors(obj.selectors),
    categories: normalizeCategories(obj.categories),
    streamHints: normalizeStreamHints(obj.streamHints),
    sampleItems: Array.isArray(obj.sampleItems) ? obj.sampleItems.slice(0, 24) : [],
    matchedCardCount:
      typeof obj.matchedCardCount === 'number' && Number.isFinite(obj.matchedCardCount)
        ? Math.max(0, Math.round(obj.matchedCardCount))
        : 0,
    version:
      typeof obj.version === 'number' && Number.isFinite(obj.version) && obj.version >= 1
        ? Math.round(obj.version)
        : 1,
    status,
    warnings: Array.isArray(obj.warnings)
      ? obj.warnings.filter((w): w is string => typeof w === 'string').slice(0, 20)
      : [],
    extractedAt: safeString(obj.extractedAt, new Date().toISOString(), 64),
    ...(apiEndpoint ? { apiEndpoint } : {}),
    ...(typeof obj.extractionStrategy === 'string' && obj.extractionStrategy.trim()
      ? { extractionStrategy: obj.extractionStrategy.trim().slice(0, 120) }
      : {}),
    ...(Array.isArray(obj.fallbackTrace)
      ? {
          fallbackTrace: obj.fallbackTrace
            .filter((t): t is string => typeof t === 'string')
            .slice(0, 40),
        }
      : {}),
    ...(Array.isArray(obj.toolSteps) ? { toolSteps: obj.toolSteps.slice(0, 20) } : {}),
    ...(obj.savedSniffResult && typeof obj.savedSniffResult === 'object'
      ? { savedSniffResult: { ...obj.savedSniffResult, autoCookie: undefined } }
      : {}),
    ...(playbackVerification ? { playbackVerification } : {}),
    ...(obj.requiresWebView ? { requiresWebView: true } : {}),
    ...(searchConfig ? { searchConfig } : {}),
    ...(typeof obj.homePageUrl === 'string' && safeHttpUrl(obj.homePageUrl, '')
      ? { homePageUrl: safeHttpUrl(obj.homePageUrl, '').slice(0, 500) }
      : {}),
    ...(obj.searchTemplateLocked === true ? { searchTemplateLocked: true } : {}),
    ...(typeof obj.useProxy === 'boolean' ? { useProxy: obj.useProxy } : {}),
    ...(dynamicPlayer ? { dynamicPlayer } : {}),
  };
}

function siteFromLegacyRule(
  rule: Partial<CloudStreamSourceRule>,
  plugin: Partial<CloudStreamPluginEntry> | undefined,
  index: number,
  exportedAt: string
): ExtractedSiteProfile | null {
  const mainUrl = safeOriginUrl(rule.mainUrl) || safeHttpUrl(rule.mainUrl, '');
  if (!mainUrl) return null;

  let hostname = '';
  try {
    hostname = new URL(mainUrl).hostname.replace(/^www\./i, '');
  } catch {
    hostname = `site${index + 1}`;
  }

  const name = safeString(rule.name || plugin?.name, hostname, 120);
  const internalName = sanitizeInternalName(
    safeString(rule.internalName || plugin?.internalName, name, 80),
    `Site${index + 1}`
  );
  const iconUrl =
    safeHttpUrl(plugin?.iconUrl, '') ||
    `https://www.google.com/s2/favicons?sz=128&domain=${encodeURIComponent(hostname)}`;
  const searchConfig = sanitizeSearchConfig(rule.searchConfig);
  const dynamicPlayer = sanitizeDynamicPlayer(rule.dynamicPlayer);
  const apiEndpoint = safeHttpUrl(rule.apiEndpoint, '') || undefined;
  const statusRaw = plugin?.status;
  const status: 0 | 1 | 2 | 3 =
    statusRaw === 0 || statusRaw === 1 || statusRaw === 2 || statusRaw === 3 ? statusRaw : 1;

  const playbackVerification = rule.verifiedPlayable
    ? {
        verifiedAt: exportedAt,
        status: 'playable' as const,
        playableCount: 1,
        totalRoutesTested: 1,
        decryptionMethods: [],
        summaryText: safeString(rule.playbackSummary, '仓库包导入：已标记为实测可播', 260),
        routes: [],
      }
    : undefined;

  return {
    id: makeImportedSiteId(internalName, index),
    enabled: true,
    sourceMode: 'html',
    name,
    internalName,
    mainUrl,
    description: safeString(plugin?.description, `${name}（从仓库包导入）`, 400),
    language: safeString(rule.language || plugin?.language, 'zh', 16),
    iconUrl,
    tvTypes: normalizeTvTypes(rule.tvTypes || plugin?.tvTypes),
    cmsType: safeString(rule.cmsType, 'Unknown', 80),
    searchUrlTemplate: safeString(rule.searchUrlTemplate, '/search?q={query}', 300),
    selectors: normalizeSelectors(rule.selectors),
    categories: normalizeCategories(rule.categories),
    streamHints: normalizeStreamHints(rule.streamHints),
    sampleItems: [],
    matchedCardCount: 0,
    version:
      typeof plugin?.version === 'number' && Number.isFinite(plugin.version) && plugin.version >= 1
        ? Math.round(plugin.version)
        : 1,
    status,
    warnings: [],
    extractedAt: exportedAt,
    ...(apiEndpoint ? { apiEndpoint } : {}),
    ...(typeof rule.extractionStrategy === 'string' && rule.extractionStrategy.trim()
      ? { extractionStrategy: rule.extractionStrategy.trim().slice(0, 120) }
      : {}),
    ...(rule.requiresWebView ? { requiresWebView: true } : {}),
    ...(typeof rule.useProxy === 'boolean' ? { useProxy: rule.useProxy } : {}),
    ...(searchConfig ? { searchConfig } : {}),
    ...(dynamicPlayer ? { dynamicPlayer } : {}),
    ...(playbackVerification ? { playbackVerification } : {}),
  };
}

function findZipJsonEntry(zip: JSZip, targetBasename: string): JSZip.JSZipObject | null {
  const lowerTarget = targetBasename.toLowerCase();
  const matches: JSZip.JSZipObject[] = [];
  zip.forEach((relativePath, entry) => {
    if (entry.dir) return;
    const normalized = relativePath.replace(/\\/g, '/');
    if (normalized.includes('..') || normalized.startsWith('/')) return;
    const parts = normalized.split('/').filter(Boolean);
    const basename = parts[parts.length - 1]?.toLowerCase();
    // Only accept root-level or single top-level wrapper folder (e.g. repo-main/sources.json)
    if (basename === lowerTarget && parts.length <= 2) {
      matches.push(entry);
    }
  });
  // Prefer shortest path (exact root file first)
  matches.sort((a, b) => a.name.length - b.name.length);
  return matches[0] || null;
}

async function readZipJson<T>(entry: JSZip.JSZipObject, label: string): Promise<T> {
  const text = await entry.async('text');
  if (text.length > MAX_REPO_JSON_BYTES) {
    throw new Error(`压缩包内的 ${label} 体积过大（超过 5MB）`);
  }
  const parsed = JSON.parse(text) as T;
  return stripDangerousKeys(parsed);
}

function deriveBaseRawUrl(repoJson: Partial<CloudStreamRepoJson> | null): string {
  const firstList = Array.isArray(repoJson?.pluginLists) ? repoJson?.pluginLists[0] : undefined;
  const safeList = safeHttpUrl(firstList, '');
  if (safeList) {
    return safeList.replace(/\/plugins\.json(?:\?.*)?$/i, '').replace(/\/+$/, '');
  }
  return DEFAULT_REPO_CONFIG.baseRawUrl;
}

export async function parseRepositoryZip(
  input: ArrayBuffer | Uint8Array
): Promise<ParseRepoImportResult> {
  const byteLength = input instanceof Uint8Array ? input.byteLength : input.byteLength;
  if (byteLength === 0) {
    return { ok: false, error: '所选文件为空，请选择导出的仓库 .zip 包' };
  }
  if (byteLength > MAX_REPO_ZIP_BYTES) {
    return { ok: false, error: '压缩包超过 25MB 大小限制，已拒绝解析' };
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(input);
  } catch {
    return { ok: false, error: '无法读取压缩包，请确认选择的是有效的 .zip 仓库包' };
  }

  let entryCount = 0;
  zip.forEach(() => {
    entryCount += 1;
  });
  if (entryCount > MAX_REPO_ZIP_ENTRIES) {
    return { ok: false, error: `压缩包内文件过多（${entryCount} 项），超过安全上限` };
  }

  const warnings: string[] = [];

  // 1. Prefer lossless workspace-backup.json when available
  const backupEntry = findZipJsonEntry(zip, 'workspace-backup.json');
  if (backupEntry) {
    try {
      const backup = await readZipJson<Partial<WorkspaceBackupFile>>(
        backupEntry,
        'workspace-backup.json'
      );
      const ws = backup?.workspace;
      if (ws && typeof ws === 'object' && Array.isArray(ws.sites)) {
        const rawConfig: Partial<RepoConfig> =
          ws.config && typeof ws.config === 'object' ? ws.config : {};
        const config: RepoConfig = {
          name: safeString(rawConfig.name || ws.label, DEFAULT_REPO_CONFIG.name, 120),
          description: safeString(rawConfig.description, DEFAULT_REPO_CONFIG.description, 400),
          author: safeString(rawConfig.author, DEFAULT_REPO_CONFIG.author, 80),
          repositoryUrl: safeHttpUrl(rawConfig.repositoryUrl, DEFAULT_REPO_CONFIG.repositoryUrl),
          baseRawUrl: safeHttpUrl(rawConfig.baseRawUrl, DEFAULT_REPO_CONFIG.baseRawUrl),
          manifestVersion: 1,
          apiVersion: 1,
        };
        const sites = ws.sites
          .map((item, idx) => sanitizeImportedSite(item, idx))
          .filter((s): s is ExtractedSiteProfile => Boolean(s));
        const skipped = ws.sites.length - sites.length;
        if (skipped > 0) {
          warnings.push(`已跳过 ${skipped} 条网址无效或缺失的站点记录`);
        }
        if (sites.length === 0) {
          return { ok: false, error: '备份包中没有找到有效的视频站点记录' };
        }
        const label = safeString(ws.label, config.name, 100);
        const category = safeString(ws.category, '综合影视', 40);
        const githubRepoName = safeString(
          ws.githubRepoName,
          suggestGithubRepoName(label, category, []),
          80
        );
        return {
          ok: true,
          data: {
            sourceFormat: 'backup',
            label,
            category,
            githubRepoName,
            config,
            sites,
            exportedAt: safeString(backup.exportedAt, '', 64) || undefined,
            warnings,
          },
        };
      }
    } catch (err) {
      warnings.push(
        err instanceof Error
          ? `无损备份文件读取失败（将改用 sources.json 解析）：${err.message}`
          : '无损备份文件读取失败，已改用 sources.json 解析'
      );
    }
  }

  // 2. Fallback: reconstruct from legacy exported repo.json / plugins.json / sources.json
  const sourcesEntry = findZipJsonEntry(zip, 'sources.json');
  const repoEntry = findZipJsonEntry(zip, 'repo.json');
  const pluginsEntry = findZipJsonEntry(zip, 'plugins.json');

  if (!sourcesEntry && !repoEntry && !pluginsEntry) {
    return {
      ok: false,
      error: '压缩包内未找到 workspace-backup.json、sources.json 或 repo.json',
    };
  }

  let repoJson: Partial<CloudStreamRepoJson> | null = null;
  let pluginsJson: Partial<CloudStreamPluginEntry>[] = [];
  let sourcesJson: Partial<CloudStreamSourcesJson> | null = null;

  try {
    if (repoEntry) {
      repoJson = await readZipJson<Partial<CloudStreamRepoJson>>(repoEntry, 'repo.json');
    }
    if (pluginsEntry) {
      const parsed = await readZipJson<unknown>(pluginsEntry, 'plugins.json');
      if (Array.isArray(parsed)) {
        pluginsJson = parsed as Partial<CloudStreamPluginEntry>[];
      }
    }
    if (sourcesEntry) {
      sourcesJson = await readZipJson<Partial<CloudStreamSourcesJson>>(sourcesEntry, 'sources.json');
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? `解析仓库 JSON 失败：${err.message}` : '解析仓库 JSON 失败',
    };
  }

  const exportedAt =
    safeString(sourcesJson?.generatedAt, '', 64) || new Date().toISOString();
  const pluginByInternal = new Map<string, Partial<CloudStreamPluginEntry>>();
  for (const p of pluginsJson) {
    if (p && typeof p.internalName === 'string' && p.internalName.trim()) {
      pluginByInternal.set(p.internalName.trim().toLowerCase(), p);
    }
  }

  const firstPlugin = pluginsJson[0];
  const config: RepoConfig = {
    name: safeString(
      sourcesJson?.repository?.name || repoJson?.name,
      DEFAULT_REPO_CONFIG.name,
      120
    ),
    description: safeString(
      sourcesJson?.repository?.description || repoJson?.description,
      DEFAULT_REPO_CONFIG.description,
      400
    ),
    author: safeString(
      sourcesJson?.repository?.author ||
        (Array.isArray(firstPlugin?.authors) ? firstPlugin?.authors[0] : undefined),
      DEFAULT_REPO_CONFIG.author,
      80
    ),
    repositoryUrl: safeHttpUrl(firstPlugin?.repositoryUrl, DEFAULT_REPO_CONFIG.repositoryUrl),
    baseRawUrl: deriveBaseRawUrl(repoJson),
    manifestVersion: 1,
    apiVersion: 1,
  };

  const rawSources = Array.isArray(sourcesJson?.sources) ? sourcesJson.sources : [];
  if (rawSources.length === 0) {
    return {
      ok: false,
      error: '该压缩包未包含 sources.json 站点规则（仅含 repo.json 无法还原站点选择器）',
    };
  }

  const sites = rawSources
    .map((rule, idx) => {
      const key =
        typeof rule?.internalName === 'string' ? rule.internalName.trim().toLowerCase() : '';
      return siteFromLegacyRule(rule, key ? pluginByInternal.get(key) : undefined, idx, exportedAt);
    })
    .filter((s): s is ExtractedSiteProfile => Boolean(s));

  const skipped = rawSources.length - sites.length;
  if (skipped > 0) {
    warnings.push(`已跳过 ${skipped} 条网址无效的站点规则`);
  }
  if (sites.length === 0) {
    return { ok: false, error: '压缩包内未解析出任何有效站点' };
  }

  const label = config.name;
  const category = '综合影视';
  let githubRepoName = suggestGithubRepoName(label, category, []);
  try {
    const segs = new URL(config.repositoryUrl).pathname.split('/').filter(Boolean);
    if (segs.length >= 2 && segs[1]) {
      githubRepoName = segs[1].replace(/\.git$/i, '');
    }
  } catch {
    // keep suggested name
  }

  warnings.push('当前为旧版导出包，已从 sources.json / repo.json / plugins.json 还原规则（新导出的包会内嵌无损备份）。');

  return {
    ok: true,
    data: {
      sourceFormat: 'legacy',
      label,
      category,
      githubRepoName,
      config,
      sites,
      exportedAt,
      warnings,
    },
  };
}

export async function parseRepositoryZipFile(file: File): Promise<ParseRepoImportResult> {
  if (file.size > MAX_REPO_ZIP_BYTES) {
    return { ok: false, error: '文件超过 25MB 大小限制，请选择导出的仓库 .zip 包' };
  }
  const buffer = await file.arrayBuffer();
  return parseRepositoryZip(buffer);
}

export function applyImportedRepoToWorkspaces(params: {
  workspaces: RepoWorkspace[];
  activeWorkspaceId: string;
  imported: ParsedRepoImport;
  mode: RepoImportMode;
  overrideLabel?: string;
  overrideRepoName?: string;
}): {
  workspaces: RepoWorkspace[];
  activeWorkspaceId: string;
  importedSiteCount: number;
  mergedCount: number;
  createdWorkspaceLabel?: string;
} {
  const { workspaces, activeWorkspaceId, imported, mode } = params;
  const activeWs = workspaces.find((w) => w.id === activeWorkspaceId) || workspaces[0];

  if (mode === 'new') {
    const desiredLabel = (params.overrideLabel || imported.label).trim() || '导入仓库';
    const existingNames = workspaces.map((w) => w.githubRepoName);
    const desiredRepo = (params.overrideRepoName || imported.githubRepoName).trim();
    const isDuplicate =
      !desiredRepo ||
      existingNames.some((n) => n.toLowerCase() === desiredRepo.toLowerCase());
    const finalRepoName = isDuplicate
      ? suggestGithubRepoName(desiredLabel, imported.category, existingNames)
      : desiredRepo;

    const created = createWorkspace({
      label: desiredLabel,
      category: imported.category || '综合影视',
      githubRepoName: finalRepoName,
      author: imported.config.author,
      existingWorkspaces: workspaces,
    });

    const populated: RepoWorkspace = {
      ...created,
      config: {
        ...imported.config,
        name: desiredLabel,
      },
      sites: imported.sites.map((s, idx) => ({
        ...s,
        id: makeImportedSiteId(s.internalName, idx),
      })),
      hostedResult: null,
      githubSyncResult: null,
    };

    return {
      workspaces: [...workspaces, populated],
      activeWorkspaceId: populated.id,
      importedSiteCount: populated.sites.length,
      mergedCount: 0,
      createdWorkspaceLabel: populated.label,
    };
  }

  if (mode === 'replace') {
    const nextSites = imported.sites.map((s, idx) => ({
      ...s,
      id: makeImportedSiteId(s.internalName, idx),
    }));
    const nextWorkspaces = workspaces.map((ws) =>
      ws.id === activeWs.id
        ? {
            ...ws,
            label: (params.overrideLabel || imported.config.name || ws.label).trim(),
            config: {
              ...imported.config,
              name: (params.overrideLabel || imported.config.name || ws.label).trim(),
            },
            sites: nextSites,
            hostedResult: null,
            githubSyncResult:
              ws.config.repositoryUrl === imported.config.repositoryUrl
                ? ws.githubSyncResult
                : null,
          }
        : ws
    );
    return {
      workspaces: nextWorkspaces,
      activeWorkspaceId: activeWs.id,
      importedSiteCount: nextSites.length,
      mergedCount: 0,
    };
  }

  // Merge by normalized mainUrl
  const byOrigin = new Map<string, ExtractedSiteProfile>();
  for (const s of activeWs.sites) {
    byOrigin.set(s.mainUrl.replace(/\/+$/, '').toLowerCase(), s);
  }
  let mergedCount = 0;
  for (const [idx, s] of imported.sites.entries()) {
    const key = s.mainUrl.replace(/\/+$/, '').toLowerCase();
    if (byOrigin.has(key)) mergedCount += 1;
    byOrigin.set(key, {
      ...s,
      id: byOrigin.get(key)?.id || makeImportedSiteId(s.internalName, idx),
    });
  }
  const mergedSites = Array.from(byOrigin.values());
  const nextWorkspaces = workspaces.map((ws) =>
    ws.id === activeWs.id ? { ...ws, sites: mergedSites } : ws
  );
  return {
    workspaces: nextWorkspaces,
    activeWorkspaceId: activeWs.id,
    importedSiteCount: imported.sites.length,
    mergedCount,
  };
}
