import type {
  ExtractedSiteProfile,
  SiteMemoryRecord,
} from '../types/cloudstream';
import { normalizeSiteHost } from './siteMemory';
import { stripEphemeralAntiBotCookies } from './nativeBrowser';

export type HostTransportPolicy = 'http-race' | 'webview-first';

interface HostTransportRecord {
  policy: HostTransportPolicy;
  reason: string;
  updatedAt: number;
}

const HOST_POLICY_TTL_MS = 30 * 60 * 1000;
const hostTransportMap = new Map<string, HostTransportRecord>();

export function recordHostHttpFailure(rawUrl: string, reason: string): void {
  const host = normalizeSiteHost(rawUrl);
  if (!host) return;
  hostTransportMap.set(host.domain, {
    policy: 'webview-first',
    reason,
    updatedAt: Date.now(),
  });
}

export function recordHostHttpSuccess(rawUrl: string): void {
  const host = normalizeSiteHost(rawUrl);
  if (!host) return;
  hostTransportMap.set(host.domain, {
    policy: 'http-race',
    reason: 'HTTP直连正常',
    updatedAt: Date.now(),
  });
}

export function getHostTransportPolicy(rawUrl: string): {
  policy: HostTransportPolicy;
  reason?: string;
} {
  const host = normalizeSiteHost(rawUrl);
  if (!host) return { policy: 'http-race' };
  const rec = hostTransportMap.get(host.domain);
  if (!rec) return { policy: 'http-race' };
  if (Date.now() - rec.updatedAt > HOST_POLICY_TTL_MS) {
    hostTransportMap.delete(host.domain);
    return { policy: 'http-race' };
  }
  return { policy: rec.policy, reason: rec.reason };
}

export function clearHostTransportPolicies(): void {
  hostTransportMap.clear();
}

export interface SiteStructuralDna {
  cmsFamily: string;
  playerSignatures: string[];
  iframeHosts: string[];
  searchFamily: string;
  selectorTokens: string[];
}

function classifyCmsFamily(cmsType?: string, html?: string): string {
  const hay = `${cmsType || ''} ${(html || '').slice(0, 12000)}`.toLowerCase();
  if (/dooplay|toroflix|halim|wordpress|wp-content|wp-json/.test(hay)) return 'wordpress';
  if (/maccms|applecms|vodsearch|player_aaaa|mac_url/.test(hay)) return 'maccms';
  if (/__next_data__|next\.js|_next\/static/.test(hay)) return 'nextjs';
  if (/__nuxt__|nuxt/.test(hay)) return 'nuxt';
  if (/dplayer|video\.js|videojs|plyr|artplayer/.test(hay)) return 'html5-player';
  return (cmsType || 'custom').toLowerCase().trim() || 'custom';
}

function classifySearchFamily(template?: string, method?: string): string {
  const t = (template || '').toLowerCase();
  if (!t) return 'unknown';
  if (/api\.php\/provide\/vod/.test(t)) return 'maccms-api';
  if (/vodsearch|\/search\/-+/.test(t)) return 'maccms-vodsearch';
  if (/[?&]s=\{query\}/.test(t)) return 'wp-s';
  if (/admin-ajax\.php/.test(t) || (method === 'POST' && /ajax|search/.test(t))) return 'post-ajax';
  if (/[?&](?:q|wd|keyword|key)=\{query\}/.test(t)) return 'query-param';
  if (/\/search\//.test(t)) return 'search-path';
  return 'custom';
}

function extractPlayerSignatures(
  input: {
    dynamicEndpoint?: string;
    playerPattern?: string;
    decryptionMethods?: string[];
    iframeHosts?: string[];
  },
  rawHtml?: string
): string[] {
  const sigs = new Set<string>();
  const hay = [
    input.dynamicEndpoint || '',
    input.playerPattern || '',
    ...(input.decryptionMethods || []),
    ...(input.iframeHosts || []),
    (rawHtml || '').slice(0, 25000),
  ]
    .join(' ')
    .toLowerCase();

  const rules: Array<[RegExp, string]> = [
    [/dooplay|doo_player|admin-ajax\.php/, 'dooplay'],
    [/\/ajax\/player/, 'ajax-player'],
    [/\/api\/stream|mirror/, 'api-stream-mirror'],
    [/player_aaaa|maccms/, 'player-aaaa'],
    [/jwplayer/, 'jwplayer'],
    [/videojs|video-js|data-setup/, 'videojs'],
    [/hls\.js|hls\.min\.js/, 'hlsjs'],
    [/plyr/, 'plyr'],
    [/dplayer/, 'dplayer'],
    [/artplayer/, 'artplayer'],
    [/streamtape|strtape/, 'streamtape'],
    [/dood|ds2play|d000d/, 'doodstream'],
    [/f4scdn|f4splay/, 'f4scdn'],
    [/filemoon|mixdrop|vidhide|streamwish/, 'embed-host-packer'],
    [/packer|eval\(function\(p,a,c,k,e/, 'packer'],
  ];

  for (const [re, name] of rules) {
    if (re.test(hay)) sigs.add(name);
  }
  return Array.from(sigs);
}

function tokenizeSelectors(listItem?: string, playerIframe?: string): string[] {
  const raw = `${listItem || ''} ${playerIframe || ''}`.toLowerCase();
  const tokens = raw.match(/[.#]?[a-z][a-z0-9_-]{2,}/g) || [];
  return Array.from(new Set(tokens)).slice(0, 16);
}

export function extractSiteDna(
  site: Pick<
    ExtractedSiteProfile,
    'cmsType' | 'searchUrlTemplate' | 'searchConfig' | 'selectors' | 'streamHints' | 'dynamicPlayer'
  >,
  rawHtml?: string
): SiteStructuralDna {
  return {
    cmsFamily: classifyCmsFamily(site.cmsType, rawHtml),
    playerSignatures: extractPlayerSignatures(
      {
        dynamicEndpoint: site.dynamicPlayer?.endpoint,
        playerPattern: site.streamHints?.playerPattern,
        iframeHosts: site.streamHints?.iframeHosts,
      },
      rawHtml
    ),
    iframeHosts: (site.streamHints?.iframeHosts || []).map((h) => h.toLowerCase()),
    searchFamily: classifySearchFamily(site.searchUrlTemplate, site.searchConfig?.method),
    selectorTokens: tokenizeSelectors(site.selectors?.listItem, site.selectors?.playerIframe),
  };
}

function extractMemoryDna(rec: SiteMemoryRecord): SiteStructuralDna {
  return {
    cmsFamily: classifyCmsFamily(rec.cmsType),
    playerSignatures: extractPlayerSignatures({
      dynamicEndpoint: rec.dynamicPlayer?.endpoint,
      playerPattern: rec.streamHints?.playerPattern,
      decryptionMethods: rec.decryptionMethods,
      iframeHosts: rec.streamHints?.iframeHosts,
    }),
    iframeHosts: (rec.streamHints?.iframeHosts || []).map((h) => h.toLowerCase()),
    searchFamily: classifySearchFamily(rec.searchUrlTemplate, rec.searchConfig?.method),
    selectorTokens: tokenizeSelectors(rec.selectors?.listItem, rec.selectors?.playerIframe),
  };
}

export interface TransferLearningMatch {
  record: SiteMemoryRecord;
  score: number;
  matchedTraits: string[];
}

/**
 * Compares a newly discovered site's Structural DNA against all memorized sites
 * in the History Site Memory Library and finds the best transfer-learning donor (score >= 60).
 */
export function findSimilarSiteMemory(
  records: SiteMemoryRecord[],
  site: ExtractedSiteProfile,
  rawHtml?: string
): TransferLearningMatch | null {
  if (records.length === 0) return null;
  const targetHost = normalizeSiteHost(site.mainUrl);
  const targetDna = extractSiteDna(site, rawHtml);

  let best: TransferLearningMatch | null = null;

  for (const rec of records) {
    if (targetHost && rec.domain === targetHost.domain) continue;
    const memDna = extractMemoryDna(rec);
    let score = 0;
    const traits: string[] = [];

    if (
      targetDna.cmsFamily !== 'custom' &&
      targetDna.cmsFamily !== 'generic' &&
      targetDna.cmsFamily === memDna.cmsFamily
    ) {
      score += 38;
      traits.push(`同构CMS(${targetDna.cmsFamily})`);
    }

    const sharedPlayers = targetDna.playerSignatures.filter((s) =>
      memDna.playerSignatures.includes(s)
    );
    if (sharedPlayers.length > 0) {
      const unionSize = new Set([...targetDna.playerSignatures, ...memDna.playerSignatures]).size || 1;
      score += Math.min(35, Math.round(18 + (sharedPlayers.length / unionSize) * 22));
      traits.push(`播放器指纹(${sharedPlayers.slice(0, 2).join('+')})`);
    }

    const sharedEmbeds = targetDna.iframeHosts.filter((h) => memDna.iframeHosts.includes(h));
    if (sharedEmbeds.length > 0) {
      score += Math.min(22, sharedEmbeds.length * 14);
      traits.push(`同源外链(${sharedEmbeds[0]})`);
    }

    if (
      targetDna.searchFamily !== 'unknown' &&
      targetDna.searchFamily !== 'custom' &&
      targetDna.searchFamily === memDna.searchFamily
    ) {
      score += 16;
      traits.push(`搜索结构(${targetDna.searchFamily})`);
    }

    const sharedSelectors = targetDna.selectorTokens.filter((t) =>
      memDna.selectorTokens.includes(t)
    );
    if (sharedSelectors.length >= 2) {
      score += Math.min(14, sharedSelectors.length * 4);
      traits.push('相似DOM骨架');
    }

    const clamped = Math.min(99, score);
    if (clamped >= 60 && (!best || clamped > best.score)) {
      best = { record: rec, score: clamped, matchedTraits: traits };
    }
  }

  return best;
}

/**
 * Safely transfers proven decryption & search recipes from a structurally similar site
 * onto a new target site without overwriting the new site's identity or categories.
 */
export function applyTransferLearningRecipe(
  site: ExtractedSiteProfile,
  match: TransferLearningMatch
): ExtractedSiteProfile {
  const donor = match.record;
  const cleanCookie = stripEphemeralAntiBotCookies(donor.searchConfig?.autoCookie);
  const canBorrowSearch = Boolean(
    donor.searchUrlTemplate &&
      donor.searchConfig?.verified &&
      !site.searchConfig?.verified
  );

  return {
    ...site,
    searchUrlTemplate: canBorrowSearch ? donor.searchUrlTemplate : site.searchUrlTemplate,
    searchConfig: canBorrowSearch
      ? {
          ...donor.searchConfig!,
          verified: false, // Must still live-verify on the new site!
          ...(cleanCookie ? { autoCookie: cleanCookie } : { autoCookie: undefined }),
        }
      : site.searchConfig,
    dynamicPlayer: site.dynamicPlayer || donor.dynamicPlayer,
    requiresWebView:
      site.requiresWebView !== undefined ? site.requiresWebView : donor.requiresWebView,
    streamHints: {
      ...site.streamHints,
      playerPattern: site.streamHints.playerPattern || donor.streamHints.playerPattern,
      iframeHosts: Array.from(
        new Set([...(site.streamHints.iframeHosts || []), ...(donor.streamHints.iframeHosts || [])])
      ).slice(0, 12),
    },
    fallbackTrace: [
      `跨站基因迁移：参考 ${donor.domain}（相似度 ${match.score}% · ${match.matchedTraits.join(' / ')}）`,
      ...(site.fallbackTrace || []),
    ],
  };
}

/**
 * Builds prioritized candidate GET search URLs for direct Chromium WebView execution
 * when HTTP search requests are blocked by TLS fingerprinting or Cloudflare edge rules.
 */
export function buildWebViewSearchCandidates(
  site: ExtractedSiteProfile,
  query: string
): Array<{ template: string; url: string; label: string }> {
  const encoded = encodeURIComponent(query.trim());
  if (!encoded) return [];

  let origin = site.mainUrl.replace(/\/+$/, '');
  try {
    origin = new URL(site.mainUrl).origin;
  } catch {
    // keep trimmed mainUrl
  }

  const rawTemplates: Array<{ template: string; label: string }> = [];
  if (site.searchUrlTemplate && site.searchUrlTemplate.includes('{query}')) {
    rawTemplates.push({
      template: site.searchUrlTemplate,
      label: '本站已识别搜索目录',
    });
  }

  const cms = classifyCmsFamily(site.cmsType);
  if (cms === 'wordpress') {
    rawTemplates.push(
      { template: '/?s={query}', label: 'WordPress 标准搜索' },
      { template: '/search/{query}/', label: 'WordPress 路径搜索' }
    );
  } else if (cms === 'maccms') {
    rawTemplates.push(
      { template: '/vodsearch/-------------.html?wd={query}', label: 'MacCMS 静态搜索' },
      { template: '/index.php/vod/search.html?wd={query}', label: 'MacCMS 标准搜索' }
    );
  } else {
    rawTemplates.push(
      { template: '/?s={query}', label: '通用 ?s= 搜索' },
      { template: '/search?q={query}', label: '通用 /search?q= 搜索' },
      { template: '/search/{query}', label: '通用 /search/ 路径搜索' }
    );
  }

  const seen = new Set<string>();
  const out: Array<{ template: string; url: string; label: string }> = [];
  for (const cand of rawTemplates) {
    const cleanTpl = cand.template.trim();
    if (!cleanTpl || seen.has(cleanTpl)) continue;
    seen.add(cleanTpl);
    const resolved = /^https?:\/\//i.test(cleanTpl)
      ? cleanTpl.replace(/\{query\}/g, encoded)
      : `${origin}${cleanTpl.startsWith('/') ? '' : '/'}${cleanTpl.replace(/\{query\}/g, encoded)}`;
    out.push({ template: cleanTpl, url: resolved, label: cand.label });
    if (out.length >= 3) break;
  }

  return out;
}
