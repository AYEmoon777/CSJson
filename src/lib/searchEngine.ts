import * as cheerio from 'cheerio';
import { normalizeSafeUrl } from './extractor.ts';
import type {
  ExtractedSelectors,
  ExtractedSiteProfile,
  SampleVideoItem,
  SearchRuleConfig,
} from '../types/cloudstream.ts';

export interface SearchCandidate {
  template: string;
  method: 'GET' | 'POST';
  paramName?: string;
  kind: 'html' | 'json';
  label: string;
}

export interface SearchFetchOptions {
  method?: 'GET' | 'POST';
  body?: Record<string, string>;
  timeoutMs?: number;
  acceptJson?: boolean;
  referer?: string;
}

export interface SearchFetchResponse {
  finalUrl: string;
  body: string;
  status?: number;
}

export type GenericSearchFetcher = (
  url: string,
  options?: SearchFetchOptions
) => Promise<SearchFetchResponse>;

export interface ParsedSearchResult {
  items: SampleVideoItem[];
  matchedSelector?: string;
  responseType: 'html' | 'json';
  detailUrlPattern?: string;
  directMatchCount: number;
}

export interface LiveSearchTestResult {
  query: string;
  items: SampleVideoItem[];
  usedTemplate: string;
  usedMethod: 'GET' | 'POST';
  usedSelector?: string;
  responseType: 'html' | 'json';
  detailUrlPattern?: string;
  directMatchCount: number;
  discoveredConfig?: SearchRuleConfig;
  discoveredApiEndpoint?: string;
  trace: string[];
}

export const SEARCH_CARD_SELECTORS: string[] = [
  // Chinese MacCMS / MXPro / Conch / Stui / Myui / Fed / Short-drama search result layouts
  '.module-search-item',
  '.module-card-item',
  '.search-item',
  '.result-item',
  '.search-page .result-item',
  '.searchlist_item',
  '.search-list li',
  '.search-result',
  '.search-result-item',
  '.hl-list-item',
  '.public-list-box',
  '.fed-deta-info',
  '.fed-list-deta',
  '.fed-list-item',
  '.stui-vodlist__media li',
  '.myui-vodlist__media li',
  '.pack-ykpack',
  '.vodlist_item',
  '.pic-text-list li',
  '.vod-search-item',
  '.list-vod li',
  // English / WordPress / DooPlay / ToroFlix / FlixHQ / Generic layouts
  'article.item',
  'article.TPost',
  '.TPost',
  '.TPostMv',
  '.flw-item',
  '.ml-item',
  '.film-item',
  '.movie-item',
  '.movie-card',
  '.video-item',
  '.video-card',
  '.media-card',
  // Homepage grid fallbacks (checked after dedicated search layouts)
  '.module-item',
  '.stui-vodlist__box',
  '.myui-vodlist__box',
  '.anime-card',
  '.anime-item',
];

const ACTION_TITLE_NOISE_RE =
  /^(立即播放|在线播放|马上观看|开始播放|播放|正片|详情|查看详情|影片详情|剧情简介|更多|展开|收起|收藏|下载|分享|watch\s*now|play\s*now|play|watch|details?|view\s*details?|more|download|trailer)$/i;

const NON_DETAIL_LINK_RE =
  /\/(vodtype|vodshow|vodsearch|type|show|cat|category|categories|genre|genres|tag|tags|actor|actors|director|directors|star|stars|area|region|year|lang|login|signin|signup|register|logout|user|member|account|history|download|app|about|contact|privacy|terms|feedback|gbook|comment|search)(\/|$|\?|[-_.])/i;

const DETAIL_LINK_HINT_RE =
  /\/(voddetail|vod\/detail|detail|vodplay|vod\/play|play|watch|movie|movies|film|films|tv|series|drama|anime|bangumi|video|videos|v|item|post|episode|ep)\b/i;

export function normalizeSearchText(text: string): string {
  return (text || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function matchesSearchQuery(title: string, rawQuery: string): boolean {
  const qTrim = (rawQuery || '').trim().toLowerCase().normalize('NFKC');
  const tLower = (title || '').trim().toLowerCase().normalize('NFKC');
  if (!qTrim || !tLower) return false;
  if (tLower.includes(qTrim)) return true;

  const tNorm = normalizeSearchText(title);
  const qNorm = normalizeSearchText(rawQuery);
  if (qNorm.length >= 1 && tNorm.includes(qNorm)) return true;

  // Multi-word English / mixed queries (e.g. "The Matrix", "Spider Man")
  const tokens = qTrim.split(/\s+/).filter((t) => t.length >= 2);
  if (tokens.length >= 2 && tokens.every((tok) => tLower.includes(tok) || tNorm.includes(normalizeSearchText(tok)))) {
    return true;
  }

  // Partial match for longer CJK titles (4+ chars) when title omits subtitle
  const cjkOnly = qNorm.replace(/[^\u4e00-\u9fff]/g, '');
  if (cjkOnly.length >= 4 && tNorm.includes(cjkOnly.slice(0, 3))) {
    return true;
  }

  return false;
}

export function isRootOnlyUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const p = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    return p === '' || p === '/index.php' || p === '/index.html';
  } catch {
    return false;
  }
}

/**
 * Encodes `{query}` properly for BOTH path segments (`%20` for spaces, UTF-8 for CJK)
 * and query parameters (`encodeURIComponent`).
 */
export function buildEncodedSearchUrl(
  template: string,
  rawQuery: string,
  baseUrl: string
): string {
  const trimmed = rawQuery.trim();
  const encoded = encodeURIComponent(trimmed);
  const replaced = template.includes('{query}')
    ? template.replace(/\{query\}/g, encoded)
    : `${template}${template.includes('?') ? '&' : '?'}q=${encoded}`;

  if (/^https?:\/\//i.test(replaced)) return replaced;
  const origin = new URL(baseUrl).origin;
  return replaced.startsWith('/') ? `${origin}${replaced}` : `${origin}/${replaced}`;
}

/**
 * Infers a detail URL template containing `{id}` from observed sample video URLs
 * (e.g., `/voddetail/12345.html` -> `/voddetail/{id}.html`).
 */
export function inferDetailUrlPatternFromSamples(
  sampleItems: SampleVideoItem[],
  baseUrl: string
): string | undefined {
  let origin = '';
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    origin = '';
  }
  for (const item of sampleItems) {
    if (!item.url) continue;
    let pathname = item.url;
    if (origin && pathname.startsWith(origin)) {
      pathname = pathname.slice(origin.length);
    } else {
      try {
        pathname = new URL(item.url).pathname;
      } catch {
        continue;
      }
    }
    const vodDetailMatch = pathname.match(/^(\/[a-z0-9/_-]*?(?:voddetail|vod\/detail\/id|detail|video|movie|vod|v)\/)(\d+)(\.html?)?$/i);
    if (vodDetailMatch) {
      return `${vodDetailMatch[1]}{id}${vodDetailMatch[3] || ''}`;
    }
  }
  return undefined;
}

/**
 * Scans inline scripts and form/button handlers in HTML to recover JS-triggered search routes
 * such as `location.href = '/vodsearch/' + wd + '-------------.html'` or `/api/search?keyword=`.
 */
export function extractInlineSearchTemplates(html: string): string[] {
  const found: string[] = [];
  const add = (tpl: string) => {
    const clean = tpl.trim();
    if (clean && !found.includes(clean)) found.push(clean);
  };

  // MacCMS rewrite search URLs in scripts or templates
  const vodSearchPathRe = /['"](\/(?:vodsearch|vsearch|search)\/)['"]\s*\+\s*[^+;\n]+\+\s*['"](-+[^'"]*\.html)['"]/gi;
  let m: RegExpExecArray | null;
  while ((m = vodSearchPathRe.exec(html)) !== null) {
    add(`${m[1]}{query}${m[2]}`);
  }

  // Direct `/vodsearch/-------------.html` reference
  const dashRe = /(\/(?:vodsearch|vsearch)\/(-{5,}\.html))/i;
  const dashMatch = html.match(dashRe);
  if (dashMatch?.[1]) {
    add(`/${dashMatch[1].replace(/^\/+/, '').replace(/^([^/]+\/)/, '$1{query}')}`);
    add(`${dashMatch[1]}?wd={query}`);
  }

  // Ajax suggest endpoint
  if (/\/index\.php\/ajax\/suggest/i.test(html)) {
    add('/index.php/ajax/suggest?mid=1&wd={query}&limit=20');
  }

  // MacCMS API endpoint
  const apiMatch = html.match(/(\/api\.php\/provide\/vod\/?)/i);
  if (apiMatch?.[1]) {
    const base = apiMatch[1].endsWith('/') ? apiMatch[1] : `${apiMatch[1]}/`;
    add(`${base}?ac=detail&wd={query}`);
    add(`${base}?ac=videolist&wd={query}`);
  }

  // Generic JS search routes like `"/search?keyword=" + ...` or `"/api/search?q=" + ...`
  const jsSearchQueryRe = /['"](\/(?:api\/(?:v\d+\/)?)?(?:vod\/)?search(?:\.php|\.html)?\?(?:wd|q|s|kw|key|keyword|keywords|searchword|query)=)['"]/gi;
  while ((m = jsSearchQueryRe.exec(html)) !== null) {
    add(`${m[1]}{query}`);
  }

  return found;
}

/**
 * Generates an ordered, CMS-aware list of search candidates to try during live probing
 * or runtime fallback.
 */
export function buildSearchCandidates(
  profile: Pick<
    ExtractedSiteProfile,
    'cmsType' | 'searchUrlTemplate' | 'apiEndpoint' | 'searchConfig' | 'language'
  >,
  html?: string
): SearchCandidate[] {
  const candidates: SearchCandidate[] = [];
  const seen = new Set<string>();

  const push = (c: SearchCandidate) => {
    const key = `${c.method}:${c.template}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(c);
  };

  const isMacCms =
    /maccms|苹果/i.test(profile.cmsType || '') ||
    Boolean(profile.apiEndpoint?.includes('api.php/provide/vod')) ||
    Boolean(html && /maccms|player_aaaa|mac_url|stui-vodlist|module-item|voddetail|vodsearch/i.test(html));
  const isWordPress =
    /wordpress|dooplay/i.test(profile.cmsType || '') ||
    Boolean(html && /wp-content|dooplay|wp-json/i.test(html));
  const isSeaCms = Boolean(html && /seacms|search\.php\?searchword=/i.test(html));

  // 1. Existing verified config comes first
  if (profile.searchConfig?.verified && profile.searchUrlTemplate) {
    push({
      template: profile.searchUrlTemplate,
      method: profile.searchConfig.method,
      paramName: profile.searchConfig.paramName,
      kind: profile.searchConfig.responseType,
      label: '已验证搜索规则',
    });
  }

  // 2. Primary extracted search template (and MacCMS path-rewrite companion)
  if (profile.searchUrlTemplate) {
    const tpl = profile.searchUrlTemplate.trim();
    const isJsonTpl = /api\.php\/provide\/vod|ajax\/suggest|wp-json/i.test(tpl);
    push({
      template: tpl,
      method: profile.searchConfig?.method || 'GET',
      paramName: profile.searchConfig?.paramName,
      kind: isJsonTpl ? 'json' : 'html',
      label: '表单/提取模板',
    });

    // If template is `/vodsearch/-------------.html?wd={query}`, also try path injection `/vodsearch/{query}-------------.html`
    const dashQueryMatch = tpl.match(/^(\/(?:vodsearch|vsearch)\/)(-{5,}\.html)\?/i);
    if (dashQueryMatch) {
      push({
        template: `${dashQueryMatch[1]}{query}${dashQueryMatch[2]}`,
        method: 'GET',
        kind: 'html',
        label: 'MacCMS 伪静态路径搜索',
      });
    }
  }

  // 3. Inline JS sniffed routes
  if (html) {
    for (const tpl of extractInlineSearchTemplates(html)) {
      const isJsonTpl = /api\.php\/provide\/vod|ajax\/suggest|\/api\//i.test(tpl);
      push({
        template: tpl,
        method: 'GET',
        kind: isJsonTpl ? 'json' : 'html',
        label: '页面脚本嗅探搜索接口',
      });
    }
  }

  // 4. Configured MacCMS API endpoint
  if (profile.apiEndpoint?.includes('api.php/provide/vod')) {
    const apiBase = profile.apiEndpoint.split('?')[0];
    push({
      template: `${apiBase}?ac=detail&wd={query}`,
      method: 'GET',
      kind: 'json',
      label: 'MacCMS 详情 JSON 搜索',
    });
    push({
      template: `${apiBase}?ac=videolist&wd={query}`,
      method: 'GET',
      kind: 'json',
      label: 'MacCMS 列表 JSON 搜索',
    });
  }

  // 5. CMS-prioritized standard routes
  if (isMacCms) {
    push({
      template: '/index.php/ajax/suggest?mid=1&wd={query}&limit=20',
      method: 'GET',
      kind: 'json',
      label: 'MacCMS 联想搜索 JSON',
    });
    push({
      template: '/api.php/provide/vod/?ac=detail&wd={query}',
      method: 'GET',
      kind: 'json',
      label: 'MacCMS 公开 JSON 接口 (detail)',
    });
    push({
      template: '/vodsearch/{query}-------------.html',
      method: 'GET',
      kind: 'html',
      label: 'MacCMS 伪静态搜索页',
    });
    push({
      template: '/index.php/vod/search.html?wd={query}',
      method: 'GET',
      kind: 'html',
      label: 'MacCMS 标准搜索页',
    });
    push({
      template: '/index.php/vod/search/wd/{query}.html',
      method: 'GET',
      kind: 'html',
      label: 'MacCMS 路径参数搜索页',
    });
    push({
      template: '/vodsearch/-------------.html?wd={query}',
      method: 'GET',
      kind: 'html',
      label: 'MacCMS 伪静态查询搜索页',
    });
    push({
      template: '/index.php/vod/search.html',
      method: 'POST',
      paramName: 'wd',
      kind: 'html',
      label: 'MacCMS POST 搜索表单',
    });
  }

  if (isWordPress) {
    push({
      template: '/?s={query}',
      method: 'GET',
      kind: 'html',
      label: 'WordPress 标准搜索',
    });
    push({
      template: '/wp-json/wp/v2/posts?search={query}&per_page=20&_embed=1',
      method: 'GET',
      kind: 'json',
      label: 'WordPress REST JSON 搜索',
    });
  }

  if (isSeaCms) {
    push({
      template: '/search.php?searchword={query}',
      method: 'GET',
      kind: 'html',
      label: '海洋 CMS 搜索页',
    });
    push({
      template: '/search.php',
      method: 'POST',
      paramName: 'searchword',
      kind: 'html',
      label: '海洋 CMS POST 搜索',
    });
  }

  // 6. Universal Chinese & English fallbacks
  const universal: SearchCandidate[] = [
    { template: '/search?q={query}', method: 'GET', kind: 'html', label: '通用 /search?q= 搜索' },
    { template: '/search?keyword={query}', method: 'GET', kind: 'html', label: '通用 /search?keyword= 搜索' },
    { template: '/search?wd={query}', method: 'GET', kind: 'html', label: '通用 /search?wd= 搜索' },
    { template: '/search/{query}', method: 'GET', kind: 'html', label: '通用路径 /search/{query}' },
    { template: '/?s={query}', method: 'GET', kind: 'html', label: '通用 /?s= 搜索' },
    { template: '/index.php/ajax/suggest?mid=1&wd={query}&limit=20', method: 'GET', kind: 'json', label: 'MacCMS 联想接口探测' },
    { template: '/api.php/provide/vod/?ac=detail&wd={query}', method: 'GET', kind: 'json', label: 'MacCMS JSON 接口探测' },
    { template: '/vodsearch/{query}-------------.html', method: 'GET', kind: 'html', label: 'MacCMS 伪静态探测' },
    { template: '/index.php/vod/search.html?wd={query}', method: 'GET', kind: 'html', label: 'MacCMS 搜索页探测' },
    { template: '/search.php?searchword={query}', method: 'GET', kind: 'html', label: '海洋 CMS 搜索探测' },
    { template: '/wp-json/wp/v2/posts?search={query}&per_page=20&_embed=1', method: 'GET', kind: 'json', label: 'WordPress JSON 探测' },
    { template: '/search.php', method: 'POST', paramName: 'searchword', kind: 'html', label: 'POST 搜索探测' },
  ];

  for (const u of universal) push(u);
  return candidates;
}

function resolveDetailUrlFromJsonItem(
  obj: Record<string, unknown>,
  baseUrl: string,
  rootUrlPattern?: string
): string {
  const origin = new URL(baseUrl).origin;
  const directFields = ['url', 'link', 'href', 'detailUrl', 'detail_url'];
  for (const f of directFields) {
    const val = obj[f];
    if (typeof val === 'string' && val.trim()) {
      const safe = normalizeSafeUrl(val, baseUrl);
      if (safe) return safe;
    }
  }

  const rawId = obj['vod_id'] ?? obj['id'];
  if (rawId !== undefined && rawId !== null && String(rawId).trim()) {
    const idStr = encodeURIComponent(String(rawId).trim());
    if (rootUrlPattern && rootUrlPattern.includes('{id}')) {
      return normalizeSafeUrl(rootUrlPattern.replace(/\{id\}/g, idStr), baseUrl);
    }
    return `${origin}/index.php/vod/detail/id/${idStr}.html`;
  }
  return '';
}

function normalizeSuggestUrlPattern(rawRootUrl: unknown): string | undefined {
  if (typeof rawRootUrl !== 'string' || !rawRootUrl.trim()) return undefined;
  const trimmed = rawRootUrl.trim();
  // MacCMS ajax/suggest returns e.g. "/voddetail/id.html" or "/index.php/vod/detail/id/id.html"
  if (/\/id(\.html?)?$/i.test(trimmed)) {
    return trimmed.replace(/\/id(\.html?)?$/i, '/{id}$1');
  }
  if (/id/i.test(trimmed)) {
    return trimmed.replace(/id(?=\.html|$|\?)/i, '{id}');
  }
  return undefined;
}

function parseJsonSearchBody(
  rawText: string,
  baseUrl: string,
  query: string,
  preferredDetailPattern?: string
): ParsedSearchResult {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return { items: [], responseType: 'json', directMatchCount: 0 };
  }

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    let detailUrlPattern = preferredDetailPattern;
    const records: Record<string, unknown>[] = [];

    if (Array.isArray(parsed)) {
      for (const el of parsed.slice(0, 40)) {
        if (el && typeof el === 'object' && !Array.isArray(el)) {
          records.push(el as Record<string, unknown>);
        }
      }
    } else if (parsed && typeof parsed === 'object') {
      const root = parsed as Record<string, unknown>;
      const suggestPattern = normalizeSuggestUrlPattern(root['url']);
      if (suggestPattern) detailUrlPattern = suggestPattern;

      const candidateArrays: unknown[] = [
        root['list'],
        root['data'],
        root['results'],
        root['items'],
      ];
      if (root['data'] && typeof root['data'] === 'object' && !Array.isArray(root['data'])) {
        const nested = root['data'] as Record<string, unknown>;
        candidateArrays.push(nested['list'], nested['items'], nested['results']);
      }
      for (const arr of candidateArrays) {
        if (!Array.isArray(arr)) continue;
        for (const el of arr.slice(0, 40)) {
          if (el && typeof el === 'object' && !Array.isArray(el)) {
            records.push(el as Record<string, unknown>);
          }
        }
      }
    }

    const items: SampleVideoItem[] = [];
    const seen = new Set<string>();
    for (const rec of records) {
      const titleField =
        rec['vod_name'] ??
        (rec['title'] && typeof rec['title'] === 'object'
          ? (rec['title'] as Record<string, unknown>)['rendered']
          : rec['title']) ??
        rec['name'] ??
        rec['videoName'];
      const title =
        typeof titleField === 'string'
          ? titleField.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
          : '';
      if (!title || title.length > 120) continue;

      const url = resolveDetailUrlFromJsonItem(rec, baseUrl, detailUrlPattern);
      if (!url || seen.has(url)) continue;
      seen.add(url);

      const embedded = rec['_embedded'] as Record<string, unknown> | undefined;
      const featured = Array.isArray(embedded?.['wp:featuredmedia'])
        ? (embedded?.['wp:featuredmedia']?.[0] as Record<string, unknown> | undefined)?.['source_url']
        : undefined;
      const posterRaw =
        rec['vod_pic'] ??
        rec['pic'] ??
        rec['poster'] ??
        rec['cover'] ??
        rec['image'] ??
        rec['thumb'] ??
        featured;
      const posterUrl =
        typeof posterRaw === 'string' ? normalizeSafeUrl(posterRaw, baseUrl) : '';
      const badgeRaw = rec['vod_remarks'] ?? rec['remarks'] ?? rec['type_name'] ?? rec['badge'];
      const badge = typeof badgeRaw === 'string' ? badgeRaw.trim().slice(0, 28) : '';

      items.push({ title: title.slice(0, 100), url, posterUrl, badge });
    }

    const directMatchCount = items.filter((item) => matchesSearchQuery(item.title, query)).length;
    const ranked = [
      ...items.filter((item) => matchesSearchQuery(item.title, query)),
      ...items.filter((item) => !matchesSearchQuery(item.title, query)),
    ];

    return {
      items: ranked.slice(0, 30),
      responseType: 'json',
      detailUrlPattern,
      directMatchCount,
    };
  } catch {
    return { items: [], responseType: 'json', directMatchCount: 0 };
  }
}

function extractCardFromElement(
  $: cheerio.CheerioAPI,
  node: cheerio.Cheerio<any>,
  baseUrl: string,
  siteSelectors?: Partial<ExtractedSelectors>
): SampleVideoItem | null {
  // Prefer detail/play links inside the card; skip category/tag/actor links
  const anchors = node.is('a[href]')
    ? node.toArray()
    : node.find('a[href]').toArray();

  let bestAnchor: cheerio.Cheerio<any> | null = null;
  let bestAnchorScore = -1;

  for (const rawEl of anchors) {
    const a = $(rawEl);
    const href = (a.attr('href') || '').trim();
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue;
    if (NON_DETAIL_LINK_RE.test(href)) continue;
    let score = 1;
    if (/\/(voddetail|vod\/detail|detail)\b/i.test(href)) score += 6;
    else if (DETAIL_LINK_HINT_RE.test(href)) score += 3;
    if (a.attr('title') && !ACTION_TITLE_NOISE_RE.test(a.attr('title')!.trim())) score += 2;
    if (a.find('img').length > 0) score += 1;
    if (score > bestAnchorScore) {
      bestAnchorScore = score;
      bestAnchor = a;
    }
  }

  if (!bestAnchor) return null;
  const fullUrl = normalizeSafeUrl(bestAnchor.attr('href'), baseUrl);
  if (!fullUrl) return null;

  const titleCandidates: Array<string | undefined> = [];
  if (siteSelectors?.title) {
    try {
      const tEl = node.find(siteSelectors.title).first();
      if (tEl.length > 0) {
        titleCandidates.push(tEl.attr('title'), tEl.text());
      }
    } catch {
      // ignore invalid custom selector
    }
  }
  const headingEl = node
    .find('.module-card-item-title, .module-poster-item-title, .hl-item-title, .public-list-subtitle, .title, .name, h1, h2, h3, h4')
    .first();
  if (headingEl.length > 0) {
    titleCandidates.push(headingEl.attr('title'), headingEl.text());
  }
  titleCandidates.push(
    bestAnchor.attr('title'),
    node.find('img').first().attr('alt'),
    bestAnchor.text()
  );

  const title = titleCandidates
    .map((t) => (t || '').replace(/\s+/g, ' ').trim())
    .find((t) => t.length >= 1 && t.length <= 120 && !ACTION_TITLE_NOISE_RE.test(t));

  if (!title) return null;

  const imgEl = node.find('img').first();
  const posterRaw =
    imgEl.attr('data-original') ||
    imgEl.attr('data-src') ||
    imgEl.attr('data-lazy-src') ||
    imgEl.attr('src') ||
    '';
  const posterUrl = normalizeSafeUrl(posterRaw, baseUrl);
  const badge = node
    .find('.module-item-note, .pic-text, .pic-tag, .quality, .rating, .badge, .remarks')
    .first()
    .text()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 28);

  return { title: title.slice(0, 100), url: fullUrl, posterUrl, badge };
}

/**
 * Parses either a JSON or HTML search response and scores selectors by query relevance
 * so trending/sidebar widgets on the search page never shadow real search results.
 */
export function parseSearchResponse(
  rawText: string,
  searchUrl: string,
  baseUrl: string,
  query: string,
  siteSelectors?: Partial<ExtractedSelectors>,
  preferredDetailPattern?: string
): ParsedSearchResult {
  const trimmed = (rawText || '').trim();
  if (!trimmed) {
    return { items: [], responseType: 'html', directMatchCount: 0 };
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return parseJsonSearchBody(trimmed, baseUrl, query, preferredDetailPattern);
  }

  const $ = cheerio.load(trimmed);
  const candidateSelectors = Array.from(
    new Set(
      [
        ...SEARCH_CARD_SELECTORS,
        ...(siteSelectors?.listItem ? [siteSelectors.listItem] : []),
      ].filter(Boolean)
    )
  );

  // Also discover repeating card containers inside <main> / search result regions dynamically
  const dynamicCounts = new Map<string, number>();
  $('main li, main article, main div, section li, section div, .search li, .search div, .result li, .result div').each(
    (_, el) => {
      const node = $(el);
      if (node.closest('header, nav, footer').length > 0) return;
      if (node.find('a[href]').length === 0 || node.find('img').length === 0) return;
      if (node.find('img').length > 2) return;
      const cls = (node.attr('class') || '')
        .trim()
        .split(/\s+/)
        .filter(
          (c) =>
            c &&
            !/^(col-|grid|flex|w-|h-|p-|m-|bg-|text-|row|container|clearfix|hidden|active)/.test(c) &&
            !/(banner|swiper|slider|nav|menu|header|footer|ad-|ads|promo)/i.test(c)
        )[0];
      if (!cls) return;
      const sel = `${el.tagName.toLowerCase()}.${cls}`;
      dynamicCounts.set(sel, (dynamicCounts.get(sel) || 0) + 1);
    }
  );
  for (const [sel, count] of dynamicCounts.entries()) {
    if (count >= 1 && !candidateSelectors.includes(sel)) {
      candidateSelectors.push(sel);
    }
  }

  let bestItems: SampleVideoItem[] = [];
  let bestSelector: string | undefined;
  let bestDirectMatches = -1;

  for (const sel of candidateSelectors) {
    let nodes: cheerio.Cheerio<any>;
    try {
      nodes = $(sel);
    } catch {
      continue;
    }
    if (nodes.length === 0) continue;

    const extracted: SampleVideoItem[] = [];
    const seen = new Set<string>();
    nodes.each((_, el) => {
      if (extracted.length >= 30) return;
      const node = $(el);
      if (node.closest('header, nav, footer').length > 0) return;
      const card = extractCardFromElement($, node, baseUrl, siteSelectors);
      if (card && !seen.has(card.url)) {
        seen.add(card.url);
        extracted.push(card);
      }
    });

    if (extracted.length === 0) continue;
    const directMatches = extracted.filter((item) => matchesSearchQuery(item.title, query)).length;

    // Prefer selector with direct matches; tie-break on earlier dedicated search selector
    if (directMatches > bestDirectMatches || (bestDirectMatches === -1 && extracted.length > 0)) {
      bestDirectMatches = directMatches;
      bestItems = extracted;
      bestSelector = sel;
      // Dedicated search selector with direct hits — strong winner
      if (directMatches > 0 && SEARCH_CARD_SELECTORS.indexOf(sel) !== -1 && SEARCH_CARD_SELECTORS.indexOf(sel) < 25) {
        break;
      }
    }
  }

  // Fallback 1: Embedded JSON-LD / __NEXT_DATA__
  if (bestDirectMatches <= 0) {
    const embeddedItems: SampleVideoItem[] = [];
    const seen = new Set<string>();
    $('script[type="application/ld+json"], script#__NEXT_DATA__').each((_, el) => {
      const txt = $(el).text().trim();
      if (!txt || txt.length > 400_000) return;
      const res = parseJsonSearchBody(txt, baseUrl, query, preferredDetailPattern);
      for (const item of res.items) {
        if (!seen.has(item.url)) {
          seen.add(item.url);
          embeddedItems.push(item);
        }
      }
    });
    const embMatches = embeddedItems.filter((i) => matchesSearchQuery(i.title, query)).length;
    if (embMatches > bestDirectMatches || (bestItems.length === 0 && embeddedItems.length > 0)) {
      bestDirectMatches = embMatches;
      bestItems = embeddedItems;
      bestSelector = undefined;
    }
  }

  // Fallback 2: Filtered video detail links in body
  if (bestDirectMatches <= 0) {
    const linkItems: SampleVideoItem[] = [];
    const seen = new Set<string>();
    $('a[href]').each((_, el) => {
      if (linkItems.length >= 30) return;
      const a = $(el);
      if (a.closest('header, nav, footer').length > 0) return;
      const rawHref = (a.attr('href') || '').trim();
      if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;
      if (!DETAIL_LINK_HINT_RE.test(rawHref) || NON_DETAIL_LINK_RE.test(rawHref)) return;
      const fullUrl = normalizeSafeUrl(rawHref, baseUrl);
      if (!fullUrl || seen.has(fullUrl)) return;
      const img = a.find('img').first().length > 0 ? a.find('img').first() : a.parent().find('img').first();
      const title = [a.attr('title'), img.attr('alt'), a.text()]
        .map((t) => (t || '').replace(/\s+/g, ' ').trim())
        .find((t) => t.length >= 2 && t.length <= 120 && !ACTION_TITLE_NOISE_RE.test(t));
      if (!title) return;
      seen.add(fullUrl);
      const posterUrl = normalizeSafeUrl(
        img.attr('data-original') || img.attr('data-src') || img.attr('src') || '',
        baseUrl
      );
      linkItems.push({ title: title.slice(0, 100), url: fullUrl, posterUrl, badge: '' });
    });
    const linkMatches = linkItems.filter((i) => matchesSearchQuery(i.title, query)).length;
    if (linkMatches > bestDirectMatches || (bestItems.length === 0 && linkItems.length > 0)) {
      bestDirectMatches = linkMatches;
      bestItems = linkItems;
      bestSelector = undefined;
    }
  }

  const ranked = [
    ...bestItems.filter((item) => matchesSearchQuery(item.title, query)),
    ...bestItems.filter((item) => !matchesSearchQuery(item.title, query)),
  ];
  const inferredPattern =
    preferredDetailPattern || inferDetailUrlPatternFromSamples(ranked, baseUrl);

  return {
    items: ranked.slice(0, 30),
    matchedSelector: bestSelector,
    responseType: 'html',
    detailUrlPattern: inferredPattern,
    directMatchCount: Math.max(0, bestDirectMatches),
  };
}

/**
 * Picks a guaranteed-present search keyword from the site's own homepage sample titles
 * (with bilingual fallback) so live search probing has ground-truth verification.
 */
export function pickProbeKeywords(profile: Pick<ExtractedSiteProfile, 'sampleItems' | 'language'>): string[] {
  const keywords: string[] = [];
  const add = (k: string) => {
    const clean = k.trim();
    if (clean.length >= 2 && !keywords.includes(clean)) keywords.push(clean);
  };

  for (const item of profile.sampleItems.slice(0, 4)) {
    const raw = (item.title || '')
      .replace(/[《》「」【】()（）\[\]:：·•\-_]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!raw) continue;
    const cjkMatch = raw.match(/[\u4e00-\u9fff]{2,6}/);
    if (cjkMatch) {
      add(cjkMatch[0].slice(0, 4));
      continue;
    }
    const words = raw.split(/\s+/).filter((w) => w.length >= 3 && !/^(the|and|for|season|episode|part)$/i.test(w));
    if (words.length >= 2) {
      add(`${words[0]} ${words[1]}`);
    } else if (words.length === 1) {
      add(words[0]);
    } else if (raw.length >= 2) {
      add(raw.slice(0, 12));
    }
  }

  if (keywords.length === 0) {
    if (profile.language === 'en') {
      add('Love');
      add('Dark');
    } else {
      add('爱');
      add('电影');
    }
  }

  return keywords.slice(0, 2);
}

/**
 * Actively probes candidate search endpoints against the live site using a real title
 * from `sampleItems` so the generated CloudStream plugin starts with a verified search rule.
 */
export async function probeWorkingSearchRule(
  profile: ExtractedSiteProfile,
  fetcher: GenericSearchFetcher,
  options?: { html?: string; maxCandidates?: number; timeoutMs?: number }
): Promise<{
  searchUrlTemplate: string;
  searchConfig: SearchRuleConfig;
  apiEndpoint?: string;
  trace: string[];
}> {
  const trace: string[] = [];
  const candidates = buildSearchCandidates(profile, options?.html).slice(
    0,
    options?.maxCandidates ?? 7
  );
  const probeKeywords = pickProbeKeywords(profile);
  const probeQuery = probeKeywords[0] || (profile.language === 'en' ? 'Love' : '爱');
  const samplePattern = inferDetailUrlPatternFromSamples(profile.sampleItems, profile.mainUrl);
  const timeoutMs = options?.timeoutMs ?? 4500;

  let bestPartial: {
    candidate: SearchCandidate;
    parsed: ParsedSearchResult;
  } | null = null;

  for (const candidate of candidates) {
    const targetUrl =
      candidate.method === 'POST'
        ? buildEncodedSearchUrl(candidate.template, '', profile.mainUrl).split('?')[0]
        : buildEncodedSearchUrl(candidate.template, probeQuery, profile.mainUrl);

    try {
      const res = await fetcher(targetUrl, {
        method: candidate.method,
        body:
          candidate.method === 'POST'
            ? {
                [candidate.paramName || 'wd']: probeQuery,
                wd: probeQuery,
                searchword: probeQuery,
                keyword: probeQuery,
                q: probeQuery,
              }
            : undefined,
        timeoutMs,
        acceptJson: candidate.kind === 'json',
        referer: `${profile.mainUrl}/`,
      });

      const parsed = parseSearchResponse(
        res.body,
        res.finalUrl || targetUrl,
        profile.mainUrl,
        probeQuery,
        profile.selectors,
        samplePattern
      );

      if (parsed.directMatchCount > 0) {
        trace.push(
          `搜索实测通过：${candidate.label} (${candidate.template})，关键词「${probeQuery}」命中 ${parsed.directMatchCount}/${parsed.items.length} 条`
        );
        const detailPattern = parsed.detailUrlPattern || samplePattern;
        const apiEndpoint = candidate.template.includes('api.php/provide/vod')
          ? candidate.template.split('?')[0]
          : profile.apiEndpoint;

        return {
          searchUrlTemplate: candidate.template,
          apiEndpoint,
          searchConfig: {
            method: candidate.method,
            paramName: candidate.paramName,
            listItemSelector: parsed.matchedSelector,
            responseType: parsed.responseType,
            verified: true,
            verifiedQuery: probeQuery,
            verifiedCount: parsed.directMatchCount,
            detailUrlPattern: detailPattern,
            fallbackTemplates: candidates
              .map((c) => c.template)
              .filter((t) => t !== candidate.template)
              .slice(0, 6),
          },
          trace,
        };
      }

      if (
        !bestPartial &&
        parsed.items.length > 0 &&
        !isRootOnlyUrl(res.finalUrl || targetUrl)
      ) {
        bestPartial = { candidate, parsed };
      }
    } catch {
      // Silently try next candidate
    }
  }

  if (bestPartial) {
    trace.push(
      `搜索探测返回列表但未直接匹配样本词「${probeQuery}」，采用候选接口：${bestPartial.candidate.template}`
    );
    return {
      searchUrlTemplate: bestPartial.candidate.template,
      apiEndpoint: bestPartial.candidate.template.includes('api.php/provide/vod')
        ? bestPartial.candidate.template.split('?')[0]
        : profile.apiEndpoint,
      searchConfig: {
        method: bestPartial.candidate.method,
        paramName: bestPartial.candidate.paramName,
        listItemSelector: bestPartial.parsed.matchedSelector,
        responseType: bestPartial.parsed.responseType,
        verified: false,
        verifiedQuery: probeQuery,
        verifiedCount: 0,
        detailUrlPattern: bestPartial.parsed.detailUrlPattern || samplePattern,
        fallbackTemplates: candidates
          .map((c) => c.template)
          .filter((t) => t !== bestPartial!.candidate.template)
          .slice(0, 6),
      },
      trace,
    };
  }

  trace.push('搜索接口在线实测未命中，已保留多级搜索兜底链（GET / POST / MacCMS JSON / 联想接口）');
  return {
    searchUrlTemplate: profile.searchUrlTemplate,
    apiEndpoint: profile.apiEndpoint,
    searchConfig: {
      method: profile.searchConfig?.method || 'GET',
      paramName: profile.searchConfig?.paramName,
      listItemSelector: profile.searchConfig?.listItemSelector,
      responseType: profile.searchConfig?.responseType || 'html',
      verified: false,
      detailUrlPattern: samplePattern,
      fallbackTemplates: candidates
        .map((c) => c.template)
        .filter((t) => t !== profile.searchUrlTemplate)
        .slice(0, 6),
    },
    trace,
  };
}

/**
 * Executes a live Chinese or English search test against a configured site profile
 * using the exact multi-stage strategy embedded into the compiled CloudStream `.cs3` plugin.
 */
export async function liveSearchSite(
  profile: ExtractedSiteProfile,
  rawQuery: string,
  fetcher: GenericSearchFetcher,
  options?: { maxCandidates?: number; timeoutMs?: number }
): Promise<LiveSearchTestResult> {
  const query = rawQuery.trim();
  const trace: string[] = [];
  if (!query) {
    return {
      query: '',
      items: [],
      usedTemplate: profile.searchUrlTemplate,
      usedMethod: profile.searchConfig?.method || 'GET',
      responseType: profile.searchConfig?.responseType || 'html',
      directMatchCount: 0,
      trace: ['请输入中文或英文片名关键词'],
    };
  }

  const candidates = buildSearchCandidates(profile).slice(0, options?.maxCandidates ?? 9);
  const samplePattern =
    profile.searchConfig?.detailUrlPattern ||
    inferDetailUrlPatternFromSamples(profile.sampleItems, profile.mainUrl);
  const timeoutMs = options?.timeoutMs ?? 6000;

  let bestFallback: {
    candidate: SearchCandidate;
    parsed: ParsedSearchResult;
  } | null = null;

  for (const candidate of candidates) {
    const targetUrl =
      candidate.method === 'POST'
        ? buildEncodedSearchUrl(candidate.template, '', profile.mainUrl).split('?')[0]
        : buildEncodedSearchUrl(candidate.template, query, profile.mainUrl);

    try {
      const res = await fetcher(targetUrl, {
        method: candidate.method,
        body:
          candidate.method === 'POST'
            ? {
                [candidate.paramName || 'wd']: query,
                wd: query,
                searchword: query,
                keyword: query,
                q: query,
              }
            : undefined,
        timeoutMs,
        acceptJson: candidate.kind === 'json',
        referer: `${profile.mainUrl}/`,
      });

      const parsed = parseSearchResponse(
        res.body,
        res.finalUrl || targetUrl,
        profile.mainUrl,
        query,
        profile.selectors,
        samplePattern
      );

      if (parsed.directMatchCount > 0) {
        trace.push(`命中 ${candidate.label} (${candidate.template})：精确匹配 ${parsed.directMatchCount} 条`);
        const discoveredConfig: SearchRuleConfig = {
          method: candidate.method,
          paramName: candidate.paramName,
          listItemSelector: parsed.matchedSelector,
          responseType: parsed.responseType,
          verified: true,
          verifiedQuery: query,
          verifiedCount: parsed.directMatchCount,
          detailUrlPattern: parsed.detailUrlPattern || samplePattern,
          fallbackTemplates: candidates
            .map((c) => c.template)
            .filter((t) => t !== candidate.template)
            .slice(0, 6),
        };
        return {
          query,
          items: parsed.items,
          usedTemplate: candidate.template,
          usedMethod: candidate.method,
          usedSelector: parsed.matchedSelector,
          responseType: parsed.responseType,
          detailUrlPattern: parsed.detailUrlPattern || samplePattern,
          directMatchCount: parsed.directMatchCount,
          discoveredConfig,
          discoveredApiEndpoint: candidate.template.includes('api.php/provide/vod')
            ? candidate.template.split('?')[0]
            : undefined,
          trace,
        };
      }

      if (parsed.items.length > 0 && !isRootOnlyUrl(res.finalUrl || targetUrl)) {
        trace.push(`${candidate.label} 返回 ${parsed.items.length} 条，但标题未直接包含「${query}」`);
        if (!bestFallback) bestFallback = { candidate, parsed };
      } else {
        trace.push(`${candidate.label} 无结果`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '请求失败';
      trace.push(`${candidate.label} 跳过 (${msg.slice(0, 48)})`);
    }
  }

  if (bestFallback) {
    return {
      query,
      items: bestFallback.parsed.items,
      usedTemplate: bestFallback.candidate.template,
      usedMethod: bestFallback.candidate.method,
      usedSelector: bestFallback.parsed.matchedSelector,
      responseType: bestFallback.parsed.responseType,
      detailUrlPattern: bestFallback.parsed.detailUrlPattern || samplePattern,
      directMatchCount: 0,
      trace,
    };
  }

  return {
    query,
    items: [],
    usedTemplate: profile.searchUrlTemplate,
    usedMethod: profile.searchConfig?.method || 'GET',
    responseType: profile.searchConfig?.responseType || 'html',
    directMatchCount: 0,
    trace,
  };
}
