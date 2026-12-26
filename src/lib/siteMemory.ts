import type {
  CategoryEntry,
  DynamicPlayerConfig,
  ExtractedSelectors,
  ExtractedSiteProfile,
  SearchRuleConfig,
  SiteMemoryExportBundle,
  SiteMemoryRecord,
  StreamHints,
  TvType,
} from '../types/cloudstream.ts';
import { stripEphemeralAntiBotCookies } from './nativeBrowser.ts';
import { extractNonUniversalIgnoredStreamHosts } from './autoDecrypt.ts';

export const SITE_MEMORY_STORAGE_KEY = 'cloudstream_forge_site_memory_v1';

const TWO_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'com.tw',
  'com.hk',
  'co.jp',
  'ne.jp',
  'or.jp',
  'com.au',
  'com.br',
  'com.sg',
  'co.kr',
  'co.in',
]);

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

export interface NormalizedSiteHost {
  domain: string;
  rootDomain: string;
  origin: string;
}

export function normalizeSiteHost(rawUrl: string): NormalizedSiteHost | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const domain = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!domain || !domain.includes('.')) return null;

    const labels = domain.split('.').filter(Boolean);
    let rootDomain = domain;
    if (labels.length >= 3) {
      const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
      if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
        rootDomain = labels.slice(-3).join('.');
      } else {
        rootDomain = lastTwo;
      }
    }

    return {
      domain,
      rootDomain,
      origin: parsed.origin,
    };
  } catch {
    return null;
  }
}

export function isSiteSearchVerified(site: ExtractedSiteProfile | null | undefined): boolean {
  if (!site) return false;
  return Boolean(
    site.searchConfig?.verified || site.savedSniffResult?.bestAttempt?.status === 'verified'
  );
}

export function isSitePlayableVerified(site: ExtractedSiteProfile | null | undefined): boolean {
  const pv = site?.playbackVerification;
  if (!pv) return false;
  if (Array.isArray(pv.routes) && pv.routes.length > 0) {
    return pv.routes.some((r) => r.playable && !r.isAdSuspect && !r.isShortClip);
  }
  return pv.status === 'playable' && pv.playableCount > 0;
}

export function isSitePlaybackTrailerOnly(site: ExtractedSiteProfile | null | undefined): boolean {
  const pv = site?.playbackVerification;
  if (!pv || !Array.isArray(pv.routes) || pv.routes.length === 0) return false;
  const hasAnyPlayable = pv.routes.some((r) => r.playable);
  const hasFullLength = pv.routes.some((r) => r.playable && !r.isAdSuspect && !r.isShortClip);
  return hasAnyPlayable && !hasFullLength;
}

function sanitizeSearchConfigForMemory(config?: SearchRuleConfig): SearchRuleConfig | undefined {
  if (!config) return undefined;
  const cleanCookie = stripEphemeralAntiBotCookies(config.autoCookie);
  const next: SearchRuleConfig = {
    method: config.method === 'POST' ? 'POST' : 'GET',
    responseType: config.responseType === 'json' ? 'json' : 'html',
    verified: Boolean(config.verified),
    ...(config.paramName ? { paramName: String(config.paramName).slice(0, 64) } : {}),
    ...(config.listItemSelector ? { listItemSelector: String(config.listItemSelector).slice(0, 200) } : {}),
    ...(config.titleSelector ? { titleSelector: String(config.titleSelector).slice(0, 200) } : {}),
    ...(config.linkSelector ? { linkSelector: String(config.linkSelector).slice(0, 200) } : {}),
    ...(config.posterSelector ? { posterSelector: String(config.posterSelector).slice(0, 200) } : {}),
    ...(config.verifiedQuery ? { verifiedQuery: String(config.verifiedQuery).slice(0, 120) } : {}),
    ...(typeof config.verifiedCount === 'number' && Number.isFinite(config.verifiedCount)
      ? { verifiedCount: Math.max(0, Math.floor(config.verifiedCount)) }
      : {}),
    ...(config.detailUrlPattern ? { detailUrlPattern: String(config.detailUrlPattern).slice(0, 260) } : {}),
    ...(Array.isArray(config.fallbackTemplates) && config.fallbackTemplates.length > 0
      ? {
          fallbackTemplates: config.fallbackTemplates
            .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            .slice(0, 10),
        }
      : {}),
    ...(config.mode ? { mode: config.mode } : {}),
    ...(config.slugDetailPattern ? { slugDetailPattern: String(config.slugDetailPattern).slice(0, 260) } : {}),
    ...(config.rssFeedPath ? { rssFeedPath: String(config.rssFeedPath).slice(0, 200) } : {}),
    ...(config.idField ? { idField: String(config.idField).slice(0, 64) } : {}),
    ...(typeof config.slugNormalize === 'boolean' ? { slugNormalize: config.slugNormalize } : {}),
    ...(cleanCookie ? { autoCookie: cleanCookie } : {}),
  };
  return next;
}

function sanitizeDynamicPlayerForMemory(player?: DynamicPlayerConfig): DynamicPlayerConfig | undefined {
  if (!player || !player.endpoint) return undefined;
  const encryption: DynamicPlayerConfig['encryption'] =
    player.encryption === 'base64-xor' ||
    player.encryption === 'base64' ||
    player.encryption === 'aes-cbc' ||
    player.encryption === 'plain'
      ? player.encryption
      : 'plain';
  return {
    endpoint: String(player.endpoint).slice(0, 300),
    method: player.method === 'GET' ? 'GET' : 'POST',
    encryption,
    ...(player.tokenVar ? { tokenVar: String(player.tokenVar).slice(0, 80) } : {}),
    ...(player.tokenParam ? { tokenParam: String(player.tokenParam).slice(0, 80) } : {}),
    ...(player.keyVar ? { keyVar: String(player.keyVar).slice(0, 80) } : {}),
    ...(player.filmIdParam ? { filmIdParam: String(player.filmIdParam).slice(0, 80) } : {}),
    ...(player.episodeParam ? { episodeParam: String(player.episodeParam).slice(0, 80) } : {}),
    ...(player.filmIdAttr ? { filmIdAttr: String(player.filmIdAttr).slice(0, 80) } : {}),
    ...(player.episodeAttr ? { episodeAttr: String(player.episodeAttr).slice(0, 80) } : {}),
    ...(player.encField ? { encField: String(player.encField).slice(0, 80) } : {}),
    ...(player.nextTokenField ? { nextTokenField: String(player.nextTokenField).slice(0, 80) } : {}),
    ...(player.nextKeyField ? { nextKeyField: String(player.nextKeyField).slice(0, 80) } : {}),
    ...(player.serverButtonSelector
      ? { serverButtonSelector: String(player.serverButtonSelector).slice(0, 160) }
      : {}),
    ...(player.embedApiAttr ? { embedApiAttr: String(player.embedApiAttr).slice(0, 80) } : {}),
    ...(player.embedHostHint ? { embedHostHint: String(player.embedHostHint).slice(0, 160) } : {}),
    ...(typeof player.embedNeedsAbZero === 'boolean' ? { embedNeedsAbZero: player.embedNeedsAbZero } : {}),
    ...(Array.isArray(player.sourceScriptUrls) && player.sourceScriptUrls.length > 0
      ? {
          sourceScriptUrls: player.sourceScriptUrls
            .filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u))
            .slice(0, 8),
        }
      : {}),
    ...(player.sourceMode ? { sourceMode: player.sourceMode } : {}),
  };
}

export function buildSolutionSummary(input: {
  extractionStrategy?: string;
  requiresWebView?: boolean;
  usedBrowserSniff?: boolean;
  searchConfig?: SearchRuleConfig;
  searchUrlTemplate?: string;
  dynamicPlayer?: DynamicPlayerConfig;
  decryptionMethods?: string[];
  bestStreamType?: 'hls' | 'mp4' | 'dash';
  requiresReferer?: boolean;
}): string {
  const parts: string[] = [];

  if (input.usedBrowserSniff) {
    parts.push('WebView/浏览器实时抓流');
  } else if (input.requiresWebView) {
    parts.push('WebView 辅助提取');
  } else if (input.extractionStrategy) {
    parts.push(input.extractionStrategy);
  } else {
    parts.push('纯 HTTP 提取');
  }

  if (input.searchUrlTemplate) {
    const method = input.searchConfig?.method || 'GET';
    const respType = (input.searchConfig?.responseType || 'html').toUpperCase();
    const verifiedMark = input.searchConfig?.verified ? '已验' : '候选';
    parts.push(`搜索 ${method}/${respType}(${verifiedMark})`);
  }

  if (input.dynamicPlayer?.endpoint) {
    parts.push(`动态接口 ${input.dynamicPlayer.method} ${input.dynamicPlayer.endpoint}`);
  } else if (input.decryptionMethods && input.decryptionMethods.length > 0) {
    parts.push(`解密 ${input.decryptionMethods.slice(0, 2).join(' + ')}`);
  }

  if (input.bestStreamType) {
    parts.push(
      `${input.bestStreamType.toUpperCase()}${input.requiresReferer ? '(需Referer)' : ''}`
    );
  }

  return parts.join(' · ');
}

export function buildMemoryRecordFromSite(
  site: ExtractedSiteProfile,
  existing?: SiteMemoryRecord | null
): SiteMemoryRecord | null {
  const host = normalizeSiteHost(site.mainUrl);
  const pv = site.playbackVerification;
  if (!host || !pv || (!isSitePlayableVerified(site))) {
    return null;
  }

  const now = new Date().toISOString();
  const patch = pv.suggestedSitePatch;

  const mergedDynamicPlayer = sanitizeDynamicPlayerForMemory(
    patch?.dynamicPlayer || site.dynamicPlayer || existing?.dynamicPlayer
  );
  const mergedRequiresWebView =
    patch?.requiresWebView !== undefined
      ? patch.requiresWebView
      : site.requiresWebView !== undefined
        ? site.requiresWebView
        : existing?.requiresWebView;

  const baseSearchConfig = sanitizeSearchConfigForMemory(site.searchConfig || existing?.searchConfig);
  const searchVerified = Boolean(
    isSiteSearchVerified(site) || existing?.searchVerified || existing?.searchConfig?.verified
  );
  const patchCleanCookie = stripEphemeralAntiBotCookies(patch?.autoCookie);
  const mergedSearchConfig: SearchRuleConfig | undefined = baseSearchConfig
    ? {
        ...baseSearchConfig,
        verified: Boolean(baseSearchConfig.verified || searchVerified),
        ...(patchCleanCookie ? { autoCookie: patchCleanCookie } : {}),
      }
    : patchCleanCookie
      ? {
          method: 'GET',
          responseType: 'html',
          verified: searchVerified,
          autoCookie: patchCleanCookie,
        }
      : undefined;

  const mergedIframeHosts = Array.from(
    new Set([
      ...(site.streamHints?.iframeHosts || []),
      ...(patch?.streamHints?.iframeHosts || []),
      ...(existing?.streamHints?.iframeHosts || []),
    ])
  ).slice(0, 12);

  const mergedStreamHints: StreamHints = {
    hasM3u8: Boolean(
      site.streamHints?.hasM3u8 ||
        patch?.streamHints?.hasM3u8 ||
        pv.bestStreamType === 'hls' ||
        existing?.streamHints?.hasM3u8
    ),
    hasMp4: Boolean(
      site.streamHints?.hasMp4 ||
        patch?.streamHints?.hasMp4 ||
        pv.bestStreamType === 'mp4' ||
        existing?.streamHints?.hasMp4
    ),
    iframeHosts: mergedIframeHosts,
    playerPattern:
      patch?.streamHints?.playerPattern ||
      site.streamHints?.playerPattern ||
      existing?.streamHints?.playerPattern ||
      '',
  };

  const decryptionMethods = Array.from(
    new Set([
      ...(pv.decryptionMethods || []),
      ...(pv.routes || [])
        .filter((r) => r.playable)
        .flatMap((r) => r.decryptionChain || []),
    ])
  )
    .map((m) => m.trim())
    .filter(Boolean)
    .slice(0, 12);

  const learnedScripts = Array.from(
    new Set([...(pv.learnedScripts || []), ...(existing?.learnedScripts || [])])
  ).slice(0, 8);

  const playableRoutes = (pv.routes || []).filter((r) => r.playable);
  const fullFeatureUrls = playableRoutes
    .filter((r) => !r.isAdSuspect && !r.isShortClip)
    .map((r) => r.streamUrl)
    .filter(Boolean);
  const badOrPreviewUrls = (pv.routes || [])
    .filter((r) => r.isAdSuspect || r.isShortClip || !r.playable)
    .map((r) => r.streamUrl)
    .filter(Boolean);
  const newlyIgnoredHosts = extractNonUniversalIgnoredStreamHosts(
    badOrPreviewUrls,
    fullFeatureUrls,
    6
  );
  const fullFeatureHosts = new Set(
    fullFeatureUrls
      .map((u) => {
        try {
          return new URL(u).hostname.toLowerCase();
        } catch {
          return '';
        }
      })
      .filter(Boolean)
  );
  const ignoredStreamHosts = Array.from(
    new Set([...(existing?.ignoredStreamHosts || []), ...newlyIgnoredHosts])
  )
    .filter((h) => h && !fullFeatureHosts.has(h))
    .slice(0, 6);

  const requiresReferer =
    playableRoutes.some((r) => r.requiresReferer || Boolean(r.capturedHeaders?.referer)) ||
    Boolean(pv.bestHeaders?.referer);

  const searchUrlTemplate = site.searchUrlTemplate?.trim() || existing?.searchUrlTemplate || '';

  const solutionSummary = buildSolutionSummary({
    extractionStrategy: site.extractionStrategy || existing?.extractionStrategy,
    requiresWebView: mergedRequiresWebView,
    usedBrowserSniff: Boolean(pv.usedBrowserSniff),
    searchConfig: mergedSearchConfig,
    searchUrlTemplate,
    dynamicPlayer: mergedDynamicPlayer,
    decryptionMethods,
    bestStreamType: pv.bestStreamType,
    requiresReferer,
  });

  return {
    id: existing?.id || `mem_${host.domain.replace(/[^a-z0-9]/g, '_')}`,
    domain: host.domain,
    rootDomain: host.rootDomain,
    mainUrl: host.origin,
    name: site.name?.trim() || existing?.name || host.domain,
    internalName: site.internalName?.trim() || existing?.internalName || host.domain.replace(/\W+/g, ''),
    description: site.description?.trim() || existing?.description || '',
    language: site.language || existing?.language || 'zh',
    iconUrl: site.iconUrl || existing?.iconUrl || '',
    cmsType: site.cmsType || existing?.cmsType || 'Custom',
    tvTypes:
      site.tvTypes && site.tvTypes.length > 0
        ? site.tvTypes
        : existing?.tvTypes || ['Movie'],
    extractionStrategy: site.extractionStrategy || existing?.extractionStrategy,
    requiresWebView: mergedRequiresWebView,
    usedBrowserSniff: Boolean(pv.usedBrowserSniff),
    apiEndpoint: site.apiEndpoint || existing?.apiEndpoint,
    searchUrlTemplate,
    searchConfig: mergedSearchConfig,
    ...(site.homePageUrl || existing?.homePageUrl
      ? { homePageUrl: site.homePageUrl || existing?.homePageUrl }
      : {}),
    ...(site.searchTemplateLocked ? { searchTemplateLocked: true } : {}),
    ...(site.useProxy !== undefined
      ? { useProxy: site.useProxy }
      : existing?.useProxy !== undefined
        ? { useProxy: existing.useProxy }
        : {}),
    selectors: { ...site.selectors },
    categories: (site.categories && site.categories.length > 0
      ? site.categories
      : existing?.categories || []
    ).slice(0, 40),
    streamHints: mergedStreamHints,
    dynamicPlayer: mergedDynamicPlayer,
    decryptionMethods,
    ...(learnedScripts.length > 0 ? { learnedScripts } : {}),
    ...(ignoredStreamHosts.length > 0 ? { ignoredStreamHosts } : {}),
    bestStreamType: pv.bestStreamType,
    requiresReferer,
    solutionSummary,
    testedTitle: pv.testedTitle || existing?.testedTitle,
    testedDetailUrl: pv.testedDetailUrl || existing?.testedDetailUrl,
    playableCount: pv.playableCount,
    totalRoutesTested: pv.totalRoutesTested,
    searchVerified,
    playbackVerified: true,
    summaryText: pv.summaryText || existing?.summaryText || '实测可播',
    firstMemorizedAt: existing?.firstMemorizedAt || now,
    lastVerifiedAt: pv.verifiedAt || now,
    successCount: (existing?.successCount || 0) + 1,
    ...(existing?.notes ? { notes: existing.notes } : {}),
  };
}

export function loadSiteMemoryRecords(): SiteMemoryRecord[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(SITE_MEMORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    const result = parseAndValidateMemoryImport(JSON.stringify(parsed));
    return result.ok ? result.records : [];
  } catch {
    return [];
  }
}

export function saveSiteMemoryRecords(records: SiteMemoryRecord[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(SITE_MEMORY_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

export function upsertSiteMemoryRecord(
  records: SiteMemoryRecord[],
  site: ExtractedSiteProfile
): { records: SiteMemoryRecord[]; saved: SiteMemoryRecord | null } {
  const host = normalizeSiteHost(site.mainUrl);
  if (!host) return { records, saved: null };
  const existing = records.find((r) => r.domain === host.domain) || null;
  const built = buildMemoryRecordFromSite(site, existing);
  if (!built) return { records, saved: null };
  const next = [built, ...records.filter((r) => r.domain !== host.domain)];
  return { records: next, saved: built };
}

/**
 * Syncs a site's newly verified search directory status into an existing Memory Library record
 * (without creating incomplete memory records for sites whose playback hasn't been decrypted yet).
 */
export function syncSiteSearchStatusToMemory(
  records: SiteMemoryRecord[],
  site: ExtractedSiteProfile
): SiteMemoryRecord[] {
  if (!isSiteSearchVerified(site)) return records;
  const host = normalizeSiteHost(site.mainUrl);
  if (!host) return records;
  const idx = records.findIndex((r) => r.domain === host.domain);
  if (idx < 0) return records;

  const existing = records[idx];
  const mergedSearchConfig = sanitizeSearchConfigForMemory(site.searchConfig || existing.searchConfig);
  const finalSearchConfig: SearchRuleConfig = mergedSearchConfig
    ? { ...mergedSearchConfig, verified: true }
    : { method: 'GET', responseType: 'html', verified: true };
  const searchUrlTemplate = site.searchUrlTemplate?.trim() || existing.searchUrlTemplate;
  const solutionSummary = buildSolutionSummary({
    extractionStrategy: existing.extractionStrategy,
    requiresWebView: existing.requiresWebView,
    usedBrowserSniff: existing.usedBrowserSniff,
    searchConfig: finalSearchConfig,
    searchUrlTemplate,
    dynamicPlayer: existing.dynamicPlayer,
    decryptionMethods: existing.decryptionMethods,
    bestStreamType: existing.bestStreamType,
    requiresReferer: existing.requiresReferer,
  });

  const updated: SiteMemoryRecord = {
    ...existing,
    searchUrlTemplate,
    searchConfig: finalSearchConfig,
    ...(site.homePageUrl ? { homePageUrl: site.homePageUrl } : {}),
    searchTemplateLocked: Boolean(site.searchTemplateLocked),
    searchVerified: true,
    solutionSummary,
  };
  const next = [...records];
  next[idx] = updated;
  return next;
}

/**
 * Reconciles all workspace sites that already passed playback verification into the
 * Memory Library, and upgrades searchVerified status on existing records when needed.
 */
export function syncWorkspaceSitesToMemory(
  records: SiteMemoryRecord[],
  sites: ExtractedSiteProfile[]
): { records: SiteMemoryRecord[]; addedCount: number; updatedCount: number } {
  let next = records;
  let addedCount = 0;
  let updatedCount = 0;

  for (const site of sites) {
    if (!site || !isSitePlayableVerified(site)) continue;
    const host = normalizeSiteHost(site.mainUrl);
    if (!host) continue;
    const existing = next.find((r) => r.domain === host.domain) || null;
    if (!existing) {
      const built = buildMemoryRecordFromSite(site, null);
      if (built) {
        next = [built, ...next];
        addedCount += 1;
      }
      continue;
    }
    const siteHasSearch = isSiteSearchVerified(site);
    const recHasSearch = Boolean(existing.searchVerified || existing.searchConfig?.verified);
    if (siteHasSearch && !recHasSearch) {
      next = syncSiteSearchStatusToMemory(next, site);
      updatedCount += 1;
    }
  }

  return { records: next, addedCount, updatedCount };
}

export function removeSiteMemoryRecord(
  records: SiteMemoryRecord[],
  id: string
): SiteMemoryRecord[] {
  return records.filter((r) => r.id !== id);
}

export function findMatchingSiteMemory(
  records: SiteMemoryRecord[],
  urlOrSite: string | ExtractedSiteProfile
): { record: SiteMemoryRecord; matchType: 'exact' | 'root-domain' } | null {
  const rawUrl = typeof urlOrSite === 'string' ? urlOrSite : urlOrSite.mainUrl;
  const host = normalizeSiteHost(rawUrl);
  if (!host) return null;

  const exact = records.find((r) => r.domain === host.domain);
  if (exact) return { record: exact, matchType: 'exact' };

  const rootMatch = records.find((r) => r.rootDomain === host.rootDomain);
  if (rootMatch) return { record: rootMatch, matchType: 'root-domain' };

  return null;
}

export function applyMemoryRecipeToSite(
  site: ExtractedSiteProfile,
  memory: SiteMemoryRecord
): ExtractedSiteProfile {
  const cleanSearchConfig = sanitizeSearchConfigForMemory(memory.searchConfig);
  const preferMemorySearch =
    !site.searchTemplateLocked &&
    Boolean(memory.searchUrlTemplate) &&
    (Boolean(cleanSearchConfig?.verified) || !site.searchConfig?.verified);

  const nextSelectors: ExtractedSelectors = {
    listItem: site.selectors.listItem || memory.selectors.listItem,
    title: site.selectors.title || memory.selectors.title,
    link: site.selectors.link || memory.selectors.link,
    poster: site.selectors.poster || memory.selectors.poster,
    posterAttr: site.selectors.posterAttr || memory.selectors.posterAttr,
    badge: site.selectors.badge || memory.selectors.badge,
    episodeItem: site.selectors.episodeItem || memory.selectors.episodeItem,
    playerIframe: site.selectors.playerIframe || memory.selectors.playerIframe,
  };

  const mergedIframeHosts = Array.from(
    new Set([...(site.streamHints?.iframeHosts || []), ...(memory.streamHints?.iframeHosts || [])])
  ).slice(0, 12);

  return {
    ...site,
    ...(site.homePageUrl || memory.homePageUrl
      ? { homePageUrl: site.homePageUrl || memory.homePageUrl }
      : {}),
    cmsType: site.cmsType && site.cmsType !== 'Custom' ? site.cmsType : memory.cmsType || site.cmsType,
    searchUrlTemplate: preferMemorySearch
      ? memory.searchUrlTemplate
      : site.searchUrlTemplate || memory.searchUrlTemplate,
    searchConfig: preferMemorySearch
      ? cleanSearchConfig || site.searchConfig
      : site.searchConfig || cleanSearchConfig,
    ...(site.searchTemplateLocked || (preferMemorySearch && memory.searchTemplateLocked)
      ? { searchTemplateLocked: true }
      : {}),
    apiEndpoint: site.apiEndpoint || memory.apiEndpoint,
    selectors: nextSelectors,
    categories: site.categories.length > 0 ? site.categories : memory.categories,
    dynamicPlayer: site.dynamicPlayer || memory.dynamicPlayer,
    requiresWebView:
      site.requiresWebView !== undefined ? site.requiresWebView : memory.requiresWebView,
    ...(site.useProxy !== undefined
      ? { useProxy: site.useProxy }
      : memory.useProxy !== undefined
        ? { useProxy: memory.useProxy }
        : {}),
    streamHints: {
      hasM3u8: Boolean(site.streamHints?.hasM3u8 || memory.streamHints?.hasM3u8),
      hasMp4: Boolean(site.streamHints?.hasMp4 || memory.streamHints?.hasMp4),
      iframeHosts: mergedIframeHosts,
      playerPattern: site.streamHints?.playerPattern || memory.streamHints?.playerPattern || '',
    },
    fallbackTrace: [
      `命中历史记忆库方案（${memory.domain} · ${memory.solutionSummary}）`,
      ...(site.fallbackTrace || []),
    ],
  };
}

export function hydrateSiteProfileFromMemory(memory: SiteMemoryRecord): ExtractedSiteProfile {
  return {
    id: `site_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    enabled: true,
    sourceMode: 'live',
    name: memory.name,
    internalName: memory.internalName,
    mainUrl: memory.mainUrl,
    ...(memory.homePageUrl ? { homePageUrl: memory.homePageUrl } : {}),
    ...(memory.searchTemplateLocked ? { searchTemplateLocked: true } : {}),
    ...(typeof memory.useProxy === 'boolean' ? { useProxy: memory.useProxy } : {}),
    description: memory.description,
    language: memory.language || 'zh',
    iconUrl: memory.iconUrl || '',
    tvTypes: memory.tvTypes.length > 0 ? memory.tvTypes : ['Movie'],
    cmsType: memory.cmsType || 'Custom',
    searchUrlTemplate: memory.searchUrlTemplate,
    selectors: { ...memory.selectors },
    categories: memory.categories.map((c) => ({ ...c })),
    streamHints: {
      ...memory.streamHints,
      iframeHosts: [...(memory.streamHints?.iframeHosts || [])],
    },
    sampleItems: memory.testedDetailUrl
      ? [
          {
            title: memory.testedTitle || memory.name,
            url: memory.testedDetailUrl,
            posterUrl: '',
            badge: '历史记忆',
          },
        ]
      : [],
    matchedCardCount: memory.testedDetailUrl ? 1 : 0,
    version: 1,
    status: 1,
    warnings: [],
    extractedAt: new Date().toISOString(),
    apiEndpoint: memory.apiEndpoint,
    extractionStrategy: memory.extractionStrategy || '历史记忆库方案复用',
    requiresWebView: memory.requiresWebView,
    searchConfig: (() => {
      const cfg = sanitizeSearchConfigForMemory(memory.searchConfig);
      if (cfg) {
        return { ...cfg, verified: Boolean(cfg.verified || memory.searchVerified) };
      }
      if (memory.searchVerified && memory.searchUrlTemplate) {
        return { method: 'GET' as const, responseType: 'html' as const, verified: true };
      }
      return undefined;
    })(),
    dynamicPlayer: sanitizeDynamicPlayerForMemory(memory.dynamicPlayer),
    fallbackTrace: [`从历史网站记忆库一键载入：${memory.solutionSummary}`],
  };
}

export function searchSiteMemoryRecords(
  records: SiteMemoryRecord[],
  query: string
): SiteMemoryRecord[] {
  const q = query.trim().toLowerCase();
  if (!q) return records;
  const tokens = q.split(/\s+/).filter(Boolean);
  return records.filter((rec) => {
    const haystack = [
      rec.name,
      rec.internalName,
      rec.domain,
      rec.rootDomain,
      rec.mainUrl,
      rec.cmsType,
      rec.searchUrlTemplate,
      rec.solutionSummary,
      rec.summaryText,
      rec.testedTitle || '',
      rec.notes || '',
      ...(rec.decryptionMethods || []),
      rec.bestStreamType || '',
    ]
      .join(' ')
      .toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
}

export function exportSiteMemoryBundle(records: SiteMemoryRecord[]): string {
  const sanitized = records.map((rec) => ({
    ...rec,
    searchConfig: sanitizeSearchConfigForMemory(rec.searchConfig),
    dynamicPlayer: sanitizeDynamicPlayerForMemory(rec.dynamicPlayer),
  }));
  const bundle: SiteMemoryExportBundle = {
    schemaVersion: 1,
    app: 'CloudStreamForge',
    exportedAt: new Date().toISOString(),
    count: sanitized.length,
    records: sanitized,
  };
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

function sanitizeSelectors(raw: unknown): ExtractedSelectors {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const pick = (key: keyof ExtractedSelectors, fallback = '') =>
    typeof obj[key] === 'string' ? (obj[key] as string).slice(0, 260) : fallback;
  return {
    listItem: pick('listItem'),
    title: pick('title'),
    link: pick('link', 'a[href]'),
    poster: pick('poster', 'img'),
    posterAttr: pick('posterAttr', 'src'),
    badge: pick('badge'),
    episodeItem: pick('episodeItem'),
    playerIframe: pick('playerIframe', 'iframe[src]'),
  };
}

function sanitizeCategories(raw: unknown): CategoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const list: CategoryEntry[] = [];
  for (const item of raw.slice(0, 40)) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim().slice(0, 80) : '';
    const path = typeof rec.path === 'string' ? rec.path.trim().slice(0, 300) : '';
    const tvType: TvType =
      typeof rec.tvType === 'string' && VALID_TV_TYPES.has(rec.tvType as TvType)
        ? (rec.tvType as TvType)
        : 'Movie';
    if (name && path) {
      list.push({ name, path, tvType });
    }
  }
  return list;
}

export function sanitizeImportedRecord(raw: unknown): SiteMemoryRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawUrl =
    typeof obj.mainUrl === 'string'
      ? obj.mainUrl
      : typeof obj.domain === 'string'
        ? `https://${obj.domain}`
        : '';
  const host = normalizeSiteHost(rawUrl);
  if (!host) return null;

  const tvTypesRaw = Array.isArray(obj.tvTypes) ? obj.tvTypes : [];
  const tvTypes = tvTypesRaw.filter(
    (t): t is TvType => typeof t === 'string' && VALID_TV_TYPES.has(t as TvType)
  );

  const searchConfig = sanitizeSearchConfigForMemory(
    obj.searchConfig && typeof obj.searchConfig === 'object'
      ? (obj.searchConfig as SearchRuleConfig)
      : undefined
  );
  const dynamicPlayer = sanitizeDynamicPlayerForMemory(
    obj.dynamicPlayer && typeof obj.dynamicPlayer === 'object'
      ? (obj.dynamicPlayer as DynamicPlayerConfig)
      : undefined
  );

  const rawHints =
    obj.streamHints && typeof obj.streamHints === 'object'
      ? (obj.streamHints as Record<string, unknown>)
      : {};
  const streamHints: StreamHints = {
    hasM3u8: Boolean(rawHints.hasM3u8),
    hasMp4: Boolean(rawHints.hasMp4),
    iframeHosts: Array.isArray(rawHints.iframeHosts)
      ? rawHints.iframeHosts
          .filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
          .slice(0, 12)
      : [],
    playerPattern:
      typeof rawHints.playerPattern === 'string' ? rawHints.playerPattern.slice(0, 160) : '',
  };

  const decryptionMethods = Array.isArray(obj.decryptionMethods)
    ? obj.decryptionMethods
        .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
        .slice(0, 12)
    : [];

  const learnedScripts = Array.isArray(obj.learnedScripts)
    ? obj.learnedScripts
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .slice(0, 8)
    : [];

  const ignoredStreamHosts = Array.isArray(obj.ignoredStreamHosts)
    ? Array.from(
        new Set(
          obj.ignoredStreamHosts
            .filter((h): h is string => typeof h === 'string' && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(h.trim()))
            .map((h) => h.trim().toLowerCase())
        )
      ).slice(0, 6)
    : [];

  const bestStreamType =
    obj.bestStreamType === 'hls' || obj.bestStreamType === 'mp4' || obj.bestStreamType === 'dash'
      ? obj.bestStreamType
      : undefined;

  const searchUrlTemplate =
    typeof obj.searchUrlTemplate === 'string' ? obj.searchUrlTemplate.slice(0, 300) : '';

  const now = new Date().toISOString();
  const solutionSummary =
    typeof obj.solutionSummary === 'string' && obj.solutionSummary.trim()
      ? obj.solutionSummary.trim().slice(0, 260)
      : buildSolutionSummary({
          extractionStrategy:
            typeof obj.extractionStrategy === 'string' ? obj.extractionStrategy : undefined,
          requiresWebView: typeof obj.requiresWebView === 'boolean' ? obj.requiresWebView : undefined,
          usedBrowserSniff: Boolean(obj.usedBrowserSniff),
          searchConfig,
          searchUrlTemplate,
          dynamicPlayer,
          decryptionMethods,
          bestStreamType,
          requiresReferer: Boolean(obj.requiresReferer),
        });

  const safeDetailUrl =
    typeof obj.testedDetailUrl === 'string' && /^https?:\/\//i.test(obj.testedDetailUrl.trim())
      ? obj.testedDetailUrl.trim().slice(0, 500)
      : undefined;

  const safeIconUrl =
    typeof obj.iconUrl === 'string' && /^https?:\/\//i.test(obj.iconUrl.trim())
      ? obj.iconUrl.trim().slice(0, 400)
      : '';

  return {
    id:
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim().slice(0, 120)
        : `mem_${host.domain.replace(/[^a-z0-9]/g, '_')}`,
    domain: host.domain,
    rootDomain: host.rootDomain,
    mainUrl: host.origin,
    name:
      typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim().slice(0, 120)
        : host.domain,
    internalName:
      typeof obj.internalName === 'string' && obj.internalName.trim()
        ? obj.internalName.trim().slice(0, 80)
        : host.domain.replace(/\W+/g, ''),
    description:
      typeof obj.description === 'string' ? obj.description.trim().slice(0, 400) : '',
    language: typeof obj.language === 'string' && obj.language.trim() ? obj.language.trim().slice(0, 16) : 'zh',
    iconUrl: safeIconUrl,
    cmsType: typeof obj.cmsType === 'string' && obj.cmsType.trim() ? obj.cmsType.trim().slice(0, 80) : 'Custom',
    tvTypes: tvTypes.length > 0 ? tvTypes : ['Movie'],
    ...(typeof obj.extractionStrategy === 'string'
      ? { extractionStrategy: obj.extractionStrategy.slice(0, 120) }
      : {}),
    ...(typeof obj.requiresWebView === 'boolean' ? { requiresWebView: obj.requiresWebView } : {}),
    ...(typeof obj.usedBrowserSniff === 'boolean' ? { usedBrowserSniff: obj.usedBrowserSniff } : {}),
    ...(typeof obj.apiEndpoint === 'string' && obj.apiEndpoint.trim()
      ? { apiEndpoint: obj.apiEndpoint.trim().slice(0, 300) }
      : {}),
    searchUrlTemplate,
    ...(searchConfig ? { searchConfig } : {}),
    ...(typeof obj.homePageUrl === 'string' && /^https?:\/\//i.test(obj.homePageUrl.trim())
      ? { homePageUrl: obj.homePageUrl.trim().slice(0, 500) }
      : {}),
    ...(obj.searchTemplateLocked === true ? { searchTemplateLocked: true } : {}),
    ...(typeof obj.useProxy === 'boolean' ? { useProxy: obj.useProxy } : {}),
    selectors: sanitizeSelectors(obj.selectors),
    categories: sanitizeCategories(obj.categories),
    streamHints,
    ...(dynamicPlayer ? { dynamicPlayer } : {}),
    decryptionMethods,
    ...(learnedScripts.length > 0 ? { learnedScripts } : {}),
    ...(ignoredStreamHosts.length > 0 ? { ignoredStreamHosts } : {}),
    ...(bestStreamType ? { bestStreamType } : {}),
    ...(typeof obj.requiresReferer === 'boolean' ? { requiresReferer: obj.requiresReferer } : {}),
    solutionSummary,
    ...(typeof obj.testedTitle === 'string' && obj.testedTitle.trim()
      ? { testedTitle: obj.testedTitle.trim().slice(0, 200) }
      : {}),
    ...(safeDetailUrl ? { testedDetailUrl: safeDetailUrl } : {}),
    playableCount:
      typeof obj.playableCount === 'number' && Number.isFinite(obj.playableCount)
        ? Math.max(1, Math.floor(obj.playableCount))
        : 1,
    totalRoutesTested:
      typeof obj.totalRoutesTested === 'number' && Number.isFinite(obj.totalRoutesTested)
        ? Math.max(1, Math.floor(obj.totalRoutesTested))
        : 1,
    searchVerified:
      typeof obj.searchVerified === 'boolean'
        ? obj.searchVerified
        : Boolean(searchConfig?.verified),
    playbackVerified:
      typeof obj.playbackVerified === 'boolean' ? obj.playbackVerified : true,
    summaryText:
      typeof obj.summaryText === 'string' && obj.summaryText.trim()
        ? obj.summaryText.trim().slice(0, 240)
        : '导入的历史已验证方案',
    firstMemorizedAt:
      typeof obj.firstMemorizedAt === 'string' && !Number.isNaN(Date.parse(obj.firstMemorizedAt))
        ? obj.firstMemorizedAt
        : now,
    lastVerifiedAt:
      typeof obj.lastVerifiedAt === 'string' && !Number.isNaN(Date.parse(obj.lastVerifiedAt))
        ? obj.lastVerifiedAt
        : now,
    successCount:
      typeof obj.successCount === 'number' && Number.isFinite(obj.successCount)
        ? Math.max(1, Math.floor(obj.successCount))
        : 1,
    ...(typeof obj.notes === 'string' && obj.notes.trim()
      ? { notes: obj.notes.trim().slice(0, 300) }
      : {}),
  };
}

export interface MemoryImportResult {
  ok: boolean;
  records: SiteMemoryRecord[];
  skippedCount: number;
  error?: string;
}

export function parseAndValidateMemoryImport(jsonText: string): MemoryImportResult {
  if (!jsonText || !jsonText.trim()) {
    return { ok: false, records: [], skippedCount: 0, error: '导入文件内容为空' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, records: [], skippedCount: 0, error: '文件不是有效的 JSON 格式' };
  }

  let rawList: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.records)) {
      rawList = obj.records;
    }
  }

  if (!rawList) {
    return {
      ok: false,
      records: [],
      skippedCount: 0,
      error: '未识别到有效的历史记忆库 records 列表',
    };
  }

  const byDomain = new Map<string, SiteMemoryRecord>();
  let skippedCount = 0;
  for (const item of rawList.slice(0, 2000)) {
    const clean = sanitizeImportedRecord(item);
    if (!clean) {
      skippedCount++;
      continue;
    }
    byDomain.set(clean.domain, clean);
  }

  return {
    ok: true,
    records: Array.from(byDomain.values()),
    skippedCount,
  };
}

export function mergeSiteMemoryRecords(
  existing: SiteMemoryRecord[],
  incoming: SiteMemoryRecord[],
  mode: 'merge' | 'replace' = 'merge'
): SiteMemoryRecord[] {
  if (mode === 'replace') {
    return [...incoming];
  }
  const byDomain = new Map<string, SiteMemoryRecord>();
  for (const rec of existing) {
    byDomain.set(rec.domain, rec);
  }
  for (const inc of incoming) {
    const prev = byDomain.get(inc.domain);
    if (!prev) {
      byDomain.set(inc.domain, inc);
      continue;
    }
    const prevTs = Date.parse(prev.lastVerifiedAt) || 0;
    const incTs = Date.parse(inc.lastVerifiedAt) || 0;
    const newer = incTs >= prevTs ? inc : prev;
    const older = incTs >= prevTs ? prev : inc;
    const mergedSearchVerified = Boolean(
      prev.searchVerified || inc.searchVerified || prev.searchConfig?.verified || inc.searchConfig?.verified
    );
    const mergedPlaybackVerified = Boolean(prev.playbackVerified || inc.playbackVerified);
    const mergedIgnoredHosts = Array.from(
      new Set([...(prev.ignoredStreamHosts || []), ...(inc.ignoredStreamHosts || [])])
    ).slice(0, 6);
    byDomain.set(inc.domain, {
      ...older,
      ...newer,
      ...(mergedIgnoredHosts.length > 0 ? { ignoredStreamHosts: mergedIgnoredHosts } : {}),
      searchVerified: mergedSearchVerified,
      playbackVerified: mergedPlaybackVerified,
      firstMemorizedAt:
        (Date.parse(older.firstMemorizedAt) || Number.MAX_SAFE_INTEGER) <
        (Date.parse(newer.firstMemorizedAt) || Number.MAX_SAFE_INTEGER)
          ? older.firstMemorizedAt
          : newer.firstMemorizedAt,
      successCount: Math.max(prev.successCount, inc.successCount),
    });
  }
  return Array.from(byDomain.values()).sort(
    (a, b) => (Date.parse(b.lastVerifiedAt) || 0) - (Date.parse(a.lastVerifiedAt) || 0)
  );
}
