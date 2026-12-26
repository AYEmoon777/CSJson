import * as cheerio from 'cheerio';
import { pinyin } from 'pinyin-pro';
import {
  isExternalSocialOrPromoUrl,
  isNonVideoCardUrl,
  isUiOrAccountNoiseTitle,
  normalizeSafeUrl,
} from './extractor.ts';
import {
  extractHydratedCatalogFromHtml,
  filterHydratedCatalogItems,
  isBrowseAllCatalogQuery,
  shouldSearchPageCatalog,
} from './ssrHydrationCatalog.ts';
import type {
  ExtractedSelectors,
  ExtractedSiteProfile,
  SampleVideoItem,
  SearchCandidateSource,
  SearchDirectoryProbeAttempt,
  SearchRuleConfig,
  SniffSearchDirectoriesResult,
} from '../types/cloudstream.ts';

export type {
  SearchCandidateSource,
  SearchDirectoryProbeAttempt,
  SniffSearchDirectoriesResult,
};

export interface SearchCandidate {
  template: string;
  method: 'GET' | 'POST';
  paramName?: string;
  kind: 'html' | 'json';
  label: string;
  source?: SearchCandidateSource;
}

export interface SearchFetchOptions {
  method?: 'GET' | 'POST';
  body?: Record<string, string>;
  timeoutMs?: number;
  acceptJson?: boolean;
  referer?: string;
  cookie?: string;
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
  captchaDetected?: boolean;
  loginRequired?: boolean;
  loginUrl?: string;
  catalogMode?: boolean;
  catalogTotalParsed?: number;
  catalogTotalCount?: number;
  previewLimitSeconds?: number;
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
  '.tray-item',
  '.episode-item',
  '.item-video',
  '.video-box',
  '.thumb-block',
  '.post-item',
  '.col-film',
  '.box-film',
  '.movie-box',
  // Homepage grid fallbacks (checked after dedicated search layouts)
  '.module-item',
  '.stui-vodlist__box',
  '.myui-vodlist__box',
  '.anime-card',
  '.anime-item',
];

const ACTION_TITLE_NOISE_RE =
  /^(立即播放|在线播放|马上观看|开始播放|播放|正片|详情|查看详情|影片详情|剧情简介|更多|展开|收起|收藏|下载|分享|watch\s*now|play\s*now|play|watch|details?|view\s*details?|more|download|trailer)$/i;

const AD_OR_NOISE_TITLE_RE =
  /(?:\badvertise\s+on\b|\byour\s+banner\s+here\b|\bbanner\s+ad\b|\bplace\s+your\s+ad\b|\bbuy\s+ads?\b|\badvertising\b|\bsponsored\b|\bsponsorship\b|\bcontact\s+us\b|\bdmca\b|\bprivacy\s+policy\b|\bterms\s+of\s+(?:service|use)\b|\blog\s*in\b|\blogin\s+to\s+(?:your\s+)?account\b|\bsign\s*in\b|\bsign\s*up\b|\blog\s*out\b|\bsign\s*out\b|\bcreate\s+(?:an\s+)?account\b|\bforgot\s+(?:your\s+)?password\b|\breset\s+password\b|\bmy\s+account\b|\baccount\s+settings?\b|\bremember\s+me\b|\bage\s+verification\b|\bverify\s+your\s+age\b|\bare\s+you\s+(?:over\s+)?18\b|\bcookie\s+(?:settings?|policy|consent|preferences?)\b|\baccept\s+(?:all\s+)?cookies?\b|\benable\s+javascript\b|广告投放|联系广告|商务合作|广告位|赞助商|登录账号|立即登录|免费注册|注册账号|忘记密码|找回密码|退出登录|会员中心|个人中心|年龄验证)/i;

const NON_DETAIL_LINK_RE =
  /\/(vodtype|vodshow|vodsearch|type|show|cat|category|categories|genre|genres|tag|tags|actor|actors|director|directors|star|stars|area|region|year|lang|login|signin|signup|register|logout|user|member|account|history|download|app|about|contact|privacy|terms|feedback|gbook|comment|search|advertise|advertising|banner|sponsor|promo|dmca|faq|support|donate|pricing|vip|upgrade|cdn-cgi|static|assets)(\/|$|\?|[-_.])/i;

/**
 * Matches dynamic locale/shard-prefixed code slug detail URLs universally
 * (e.g. `/dm43/en/club-176`, `/en/dldss-588-uncensored-leak`, `/s2/ja/abc-123`, `/abw-252-rm`).
 */
export function isDynamicCodeSlugHref(rawHref: string): boolean {
  if (!rawHref) return false;
  let pathname = rawHref;
  try {
    if (/^https?:\/\//i.test(rawHref)) pathname = new URL(rawHref).pathname;
  } catch {
    return false;
  }
  pathname = pathname.split(/[?#]/)[0] || '';
  if (!pathname || NON_DETAIL_LINK_RE.test(pathname) || isNonVideoCardUrl(pathname)) return false;
  return /^\/(?:[a-z0-9]{1,8}\/){0,3}[a-z]{2,8}-\d{2,6}(?:-[a-z0-9-]+)?(?:\.html?)?\/?$/i.test(
    pathname
  );
}

/**
 * Returns true if a card/link title looks like an action button or site ad/banner/legal/copyright/auth entry.
 */
export function isAdOrNoiseTitle(title: string): boolean {
  const clean = (title || '').replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  return (
    ACTION_TITLE_NOISE_RE.test(clean) ||
    AD_OR_NOISE_TITLE_RE.test(clean) ||
    isUiOrAccountNoiseTitle(clean)
  );
}

/**
 * Matches a query against a URL only when the URL is a real video detail page (never `/search/...` or `/advertise`).
 */
export function urlMatchesDetailQuery(url: string, query: string): boolean {
  if (!url || !query || NON_DETAIL_LINK_RE.test(url) || isExternalSocialOrPromoUrl(url)) return false;
  return matchesSearchQuery(url, query);
}

const DETAIL_LINK_HINT_RE =
  /\/(voddetail|vod\/detail|detail|vodplay|vod\/play|play|watch|movie|movies|film|films|tv|series|drama|anime|bangumi|video|videos|v|item|post|episode|ep|jav)\b/i;

export function normalizeSearchText(text: string): string {
  return (text || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * Detects whether a search response page is blocked by a site search CAPTCHA
 * (e.g. MacCMS `verify/index.html` / `mac_verify`, slider/Turnstile/reCAPTCHA).
 */
export function isSearchCaptchaPage(rawText: string): boolean {
  const trimmed = (rawText || '').trim();
  if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('[')) return false;
  const hasMacVerify =
    /\/(?:index\.php\/)?verify\/index\.html|mac_verify|verify_img|search_verify|name=["']verify["']/i.test(
      trimmed
    );
  const hasCaptchaPrompt =
    /(?:请输入验证码|搜索验证码|输入验证码|图形验证码|安全验证|人机验证|滑块验证|验证后继续|系统安全验证)/i.test(
      trimmed
    );
  const strippedTurnstile = trimmed.replace(/cf-turnstile-lazy/gi, '');
  const hasThirdPartyCaptcha =
    /(?:(?<![a-z0-9_-])(?:cf-turnstile|g-recaptcha|h-captcha)(?![a-z0-9_-])|challenges\.cloudflare\.com\/turnstile|js\.hcaptcha\.com|geetest|captcha-box|id=["']captcha["']|__?cf_chl_opt|cf-browser-verification|<title>[^<]*(?:checking (?:your )?browser|just a moment)|please wait while we validate your connection|performing security verification|verify you are human|enable javascript and cookies to continue)/i.test(
      strippedTurnstile
    );
  return hasMacVerify || hasCaptchaPrompt || hasThirdPartyCaptcha;
}

const LOGIN_REDIRECT_PATH_RE =
  /\/(?:account\/|member\/|user\/|auth\/)?(?:login|signin|sign-in|log-in)(?:[/?#.]|$)/i;

/**
 * Detects whether a search response is gated behind account login
 * (HTTP 401, redirect to /login, JSON auth-required error, or HTML login form/gate).
 * Carefully avoids false positives on normal search pages that merely show a navbar "登录" link.
 */
export function isSearchLoginRequired(
  rawText: string,
  finalUrl?: string,
  status?: number
): boolean {
  if (status === 401) return true;

  if (finalUrl) {
    try {
      const parsed = new URL(finalUrl);
      if (LOGIN_REDIRECT_PATH_RE.test(parsed.pathname)) return true;
    } catch {
      if (LOGIN_REDIRECT_PATH_RE.test(finalUrl)) return true;
    }
  }

  const trimmed = (rawText || '').trim();
  if (!trimmed) return false;

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const json = JSON.parse(trimmed) as Record<string, unknown>;
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        const code = Number(json.code ?? json.status ?? json.errno ?? json.errCode);
        const msg = String(
          json.msg ?? json.message ?? json.error ?? json.detail ?? json.errMsg ?? ''
        );
        if (code === 401) return true;
        if (
          /(?:请先登录|需要登录|未登录|登录后|仅限会员|无权限|认证失败|登录过期|登录已失效|login\s*required|please\s*log\s*in|please\s*sign\s*in|sign\s*in\s*to|unauthorized|not\s*logged\s*in|token\s*(?:expired|invalid|missing))/i.test(
            msg
          )
        ) {
          return true;
        }
      }
    } catch {
      // ignore malformed json
    }
    return false;
  }

  const hasPasswordInput = /<input[^>]+type=["']password["']/i.test(trimmed);
  const hasExplicitLoginPrompt =
    /(?:请先登录后?(?:搜索|查看|使用|访问)|登录后才能搜索|仅限会员搜索|会员登录后|搜索功能需(?:要)?登录|需要登录才能|未登录[，,、\s]*(?:请先|无法)?登录|sign\s*in\s*to\s*search|log\s*in\s*to\s*search|please\s*log\s*in\s*to\s*(?:search|continue)|login\s*required|must\s*be\s*logged\s*in)/i.test(
      trimmed
    );
  if (hasExplicitLoginPrompt) return true;

  if (hasPasswordInput && trimmed.length < 45_000) {
    const titleMatch = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '';
    if (/(?:登录|login|sign\s*in|会员|账号)/i.test(titleMatch)) return true;
  }

  return false;
}

/**
 * Extracts a likely login page URL from a search redirect or HTML body so the app
 * can send users straight to the site's login screen inside the in-app browser.
 */
export function extractLoginUrlFromResponse(
  rawText: string,
  finalUrl: string | undefined,
  baseUrl: string
): string | undefined {
  if (finalUrl) {
    try {
      const parsed = new URL(finalUrl);
      if (LOGIN_REDIRECT_PATH_RE.test(parsed.pathname)) {
        return finalUrl;
      }
    } catch {
      // ignore
    }
  }
  const trimmed = (rawText || '').trim();
  if (trimmed && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    const match = trimmed.match(
      /href=["']([^"']*\/(?:account\/|member\/|user\/|auth\/)?(?:login|signin|sign-in)(?:[/?#."']|$)[^"']*)["']/i
    );
    if (match?.[1]) {
      return normalizeSafeUrl(match[1], baseUrl) || undefined;
    }
  }
  return undefined;
}

/**
 * Detects lightweight client-side JS password/cookie access gates (e.g. `ddys.run` overseas gate
 * `<title>请输入密码访问</title>` calling `setCookie("pageLogin", "ok", EXPIRE_DAYS)`)
 * and returns the `name=value` cookie pair so requests can unlock automatically.
 */
export function extractJsCookieGate(rawHtml: string): string | null {
  const html = (rawHtml || '').trim();
  if (!html || html.length > 25_000 || html.startsWith('{') || html.startsWith('[')) return null;
  const looksLikeGate =
    /(?:请输入密码访问|password-container|checkPassword|访问密码|密码验证|accessPassword)/i.test(html);
  if (!looksLikeGate) return null;

  const setCookieMatch = html.match(
    /setCookie\s*\(\s*["']([A-Za-z0-9_.-]{1,40})["']\s*,\s*["']([A-Za-z0-9_.-]{1,80})["']/i
  );
  if (setCookieMatch?.[1] && setCookieMatch?.[2]) {
    return `${setCookieMatch[1]}=${setCookieMatch[2]}`;
  }

  const docCookieMatch = html.match(
    /document\.cookie\s*=\s*["']([A-Za-z0-9_.-]{1,40}=[A-Za-z0-9_.-]{1,80})(?:[;\s"']|$)/i
  );
  if (docCookieMatch?.[1]) {
    return docCookieMatch[1];
  }

  return null;
}

/**
 * Infers a pinyin/alphabetical slug detail URL pattern (e.g. `/video/{slug}.html`, `/movie/{slug}.html`)
 * from sample items or homepage HTML links. Used to bypass search CAPTCHA by directly resolving
 * detail URLs for Chinese (pinyin) and English titles.
 */
export function inferSlugDetailPatternFromSamples(
  sampleItems: SampleVideoItem[],
  baseUrl: string,
  html?: string
): string | undefined {
  let origin = '';
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return undefined;
  }

  const patternCounts = new Map<string, number>();
  const inspectUrl = (raw: string) => {
    if (!raw) return;
    let pathname = raw;
    if (origin && pathname.startsWith(origin)) {
      pathname = pathname.slice(origin.length);
    } else if (/^https?:\/\//i.test(pathname)) {
      try {
        const u = new URL(pathname);
        if (u.origin !== origin) return;
        pathname = u.pathname;
      } catch {
        return;
      }
    }
    pathname = pathname.split('?')[0];
    if (NON_DETAIL_LINK_RE.test(pathname)) return;
    const match = pathname.match(
      /^(\/(?:video|voddetail|detail|movie|movies|film|drama|tv|series|anime|bangumi|vod)\/)([a-z][a-z0-9_-]{2,64})(\.html?)?$/i
    );
    if (!match) return;
    const slug = match[2];
    // Require alphabetic letters so pure numeric IDs like `/voddetail/12345.html` don't match as pinyin slugs
    if (!/[a-z]{2,}/i.test(slug)) return;
    const pattern = `${match[1]}{slug}${match[3] || ''}`;
    patternCounts.set(pattern, (patternCounts.get(pattern) || 0) + 1);
  };

  for (const item of sampleItems) {
    inspectUrl(item.url);
  }
  if (patternCounts.size === 0 && html) {
    const $ = cheerio.load(html);
    $('a[href]').each((_, el) => {
      const href = ($(el).attr('href') || '').trim();
      if (href) inspectUrl(href);
    });
  }

  let bestPattern: string | undefined;
  let bestCount = 0;
  for (const [pat, count] of patternCounts.entries()) {
    if (count > bestCount) {
      bestCount = count;
      bestPattern = pat;
    }
  }
  return bestPattern;
}

const CN_SEASON_MAP: Record<string, string> = {
  一: '1',
  二: '2',
  三: '3',
  四: '4',
  五: '5',
  六: '6',
  七: '7',
  八: '8',
  九: '9',
  十: '10',
};

/**
 * Generates compact lowercase pinyin / ASCII slug candidates for both Chinese and English titles.
 * Example: `流浪地球2` -> `['liulangdiqiu2']`; `流浪地球` -> `['liulangdiqiu', 'liulangdiqiu2', 'liulangdiqiu1']`;
 * `Spider-Man` -> `['spider-man', 'spiderman']`.
 */
export function buildQuerySlugCandidates(rawQuery: string): string[] {
  const trimmed = (rawQuery || '').trim();
  if (!trimmed) return [];

  const slugs: string[] = [];
  const push = (s: string) => {
    const clean = s
      .toLowerCase()
      .replace(/^[-_]+|[-_]+$/g, '')
      .replace(/-{2,}/g, '-');
    if (clean.length >= 2 && /^[a-z0-9][a-z0-9_-]{1,63}$/.test(clean) && !slugs.includes(clean)) {
      slugs.push(clean);
    }
  };

  const hasCjk = /[\u4e00-\u9fff]/.test(trimmed);
  if (hasCjk) {
    // Normalize Chinese season/part endings e.g. "庆余年第二季" -> "庆余年2"
    const normalizedSeason = trimmed
      .replace(/第([一二三四五六七八九十])[季部部辑]/g, (_, ch: string) => CN_SEASON_MAP[ch] || ch)
      .replace(/第(\d+)[季部辑]/g, '$1');

    const toPinyinTokens = (input: string): string[] => {
      const cleaned = input.replace(/[^\u4e00-\u9fffA-Za-z0-9]+/g, ' ').trim();
      if (!cleaned) return [];
      const arr = pinyin(cleaned, { toneType: 'none', type: 'array', nonZh: 'consecutive' }) as string[];
      return arr
        .map((t) =>
          t
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-zA-Z0-9]+/g, '')
            .toLowerCase()
        )
        .filter(Boolean);
    };

    const primaryTokens = toPinyinTokens(normalizedSeason);
    const primaryJoined = primaryTokens.join('');
    push(primaryJoined);

    if (normalizedSeason !== trimmed) {
      const literalJoined = toPinyinTokens(trimmed).join('');
      push(literalJoined);
    }

    // If query ends with a single Chinese numeral like "流浪地球二" -> also try "liulangdiqiu2"
    const trailingCnNum = trimmed.match(/^(.*[\u4e00-\u9fff])([一二三四五六七八九])$/);
    if (trailingCnNum?.[1] && trailingCnNum?.[2]) {
      const basePy = toPinyinTokens(trailingCnNum[1]).join('');
      push(`${basePy}${CN_SEASON_MAP[trailingCnNum[2]]}`);
    }

    // If no trailing digit, also probe sequel/part variants (e.g. "流浪地球" -> also finds "流浪地球2")
    if (primaryJoined && !/\d$/.test(primaryJoined)) {
      push(`${primaryJoined}2`);
      push(`${primaryJoined}1`);
    }
  } else {
    const asciiCleaned = trimmed
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    const hyphen = asciiCleaned.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const joined = asciiCleaned.replace(/[^a-z0-9]+/g, '');
    push(joined);
    push(hyphen);
    if (joined && !/\d$/.test(joined)) {
      push(`${joined}2`);
    }
  }

  return slugs.slice(0, 5);
}

/**
 * Parses a fetched video detail page into a `SampleVideoItem` for direct slug-search verification.
 */
export function parseDetailPageAsSearchItem(
  html: string,
  pageUrl: string,
  baseUrl: string
): SampleVideoItem | null {
  const trimmed = (html || '').trim();
  if (!trimmed || trimmed.length < 400) return null;
  if (isSearchCaptchaPage(trimmed)) return null;
  if (extractJsCookieGate(trimmed)) return null;

  const $ = cheerio.load(trimmed);
  const pageTitleText = $('title').first().text().replace(/\s+/g, ' ').trim();
  if (/^(?:404|error|not found|页面不存在|找不到页面|系统发生错误|出错了)/i.test(pageTitleText)) {
    return null;
  }

  const cleanDetailTitle = (raw: string): string =>
    raw
      .replace(/\s+/g, ' ')
      .replace(/(?:详情介绍|剧情介绍|在线观看|免费观看|高清完整版|全集|迅雷下载|百度云|完整版).*$/i, '')
      .replace(/\s*[-_|｜—–]\s*[^-_|｜—–]{1,30}$/, '')
      .trim();

  const candidates = [
    $('.stui-content__detail h1, .module-info-heading h1, .hl-dc-title, .detail-info h1, h1.section__title, h1.title').first().text(),
    $('meta[property="og:title"]').attr('content') || '',
    $('main h1, article h1, h1').first().text(),
    pageTitleText,
  ]
    .map((s) => cleanDetailTitle(s || ''))
    .filter((s) => s.length >= 1 && s.length <= 320 && !ACTION_TITLE_NOISE_RE.test(s));

  const title = candidates[0];
  if (!title) return null;

  // Guard against soft-404 homepage fallback: detail page should have a player/episode link or detail metadata
  const hasDetailSignals =
    $('a[href*="/player/"], a[href*="/vodplay/"], a[href*="/play/"], .stui-content__playlist, .module-play-list, .stui-content__detail, .module-info-heading, .card__meta').length > 0 ||
    /详情介绍|主演|导演|立即播放|线路|选集|player_aaaa/i.test(trimmed);
  if (!hasDetailSignals) return null;

  const isPlaceholderSingle = (val: string) =>
    !val ||
    /^data:image\//i.test(val) ||
    /(?:blank|spacer|transparent|loading|placeholder|1x1|no[-_]?(?:image|cover|poster)|default[-_]?(?:cover|poster|thumb|image|img))\.(?:gif|png|jpe?g|webp|svg)(?:[?#]|$)/i.test(
      val
    ) ||
    /\/(?:flag|flags|badge|badges|icon|icons|emoji|avatar|logo)\//i.test(val);

  const singlePosterCandidates: Array<string | undefined> = [];
  $(
    'img.cover, img.poster, .card__cover img, .stui-content__thumb img, .stui-content__thumb a[data-original], .module-info-poster img, .hl-item-thumb, .detail-pic img, video[poster]'
  ).each((_, el) => {
    const node = $(el);
    singlePosterCandidates.push(
      node.attr('poster'),
      node.attr('data-original'),
      node.attr('data-src'),
      node.attr('data-lazy-src'),
      node.attr('src')
    );
  });
  singlePosterCandidates.push(
    $('meta[property="og:image:secure_url"]').attr('content'),
    $('meta[property="og:image"]').attr('content'),
    $('meta[name="twitter:image"]').attr('content')
  );
  const posterRaw =
    singlePosterCandidates.find((c) => c && !isPlaceholderSingle(c.trim()))?.trim() || '';
  const posterUrl = normalizeSafeUrl(posterRaw, baseUrl);
  const badge = $('.stui-content__thumb .pic-text, .module-item-note, .pic-text')
    .first()
    .text()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 28);

  return {
    title,
    url: normalizeSafeUrl(pageUrl, baseUrl) || pageUrl,
    posterUrl,
    badge,
  };
}

/**
 * Parses an RSS 2.0 XML feed (`/rss.xml`) and filters entries by query against title/author/description.
 * Rewrites mirror/old hosts in `<link>` (e.g. `http://www.ddys.vip/video/...`) to the site's active origin.
 */
export function parseRssSearchItems(
  xml: string,
  baseUrl: string,
  query: string
): SampleVideoItem[] {
  const trimmed = (xml || '').trim();
  if (!trimmed || !/<item[\s>]/i.test(trimmed)) return [];
  let origin = '';
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return [];
  }

  const results: SampleVideoItem[] = [];
  const seen = new Set<string>();
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m: RegExpExecArray | null;

  const decodeTag = (raw: string): string =>
    raw
      .replace(/^<!\[CDATA\[/, '')
      .replace(/\]\]>$/, '')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();

  while ((m = itemRegex.exec(trimmed)) !== null) {
    const block = m[1];
    const rawTitle = decodeTag(block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
    const rawLink = decodeTag(block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1] || '');
    const rawAuthor = decodeTag(block.match(/<author[^>]*>([\s\S]*?)<\/author>/i)?.[1] || '');
    const rawDesc = decodeTag(block.match(/<description[^>]*>([\s\S]*?)<\/description>/i)?.[1] || '');
    if (!rawTitle || !rawLink) continue;

    let normalizedUrl = '';
    try {
      const parsedLink = new URL(rawLink, origin);
      // Rewrite mirror domain host to active mainUrl origin while preserving detail path
      normalizedUrl = `${origin}${parsedLink.pathname}${parsedLink.search}`;
    } catch {
      normalizedUrl = normalizeSafeUrl(rawLink, origin);
    }
    if (!normalizedUrl || seen.has(normalizedUrl)) continue;

    if (
      matchesSearchQuery(rawTitle, query) ||
      (rawAuthor && matchesSearchQuery(rawAuthor, query)) ||
      (rawDesc && matchesSearchQuery(rawDesc.slice(0, 120), query))
    ) {
      seen.add(normalizedUrl);
      const cleanTitle = rawTitle
        .replace(/\s+(?:更新至.*|全\d+集|完结|HD.*|TC.*|蓝光.*)$/i, '')
        .trim() || rawTitle;
      const badgeMatch = rawTitle.match(/(更新至[^\s]+|全\d+集|完结|HD[^\s]*|蓝光[^\s]*)$/i);
      results.push({
        title: cleanTitle.slice(0, 100),
        url: normalizedUrl,
        posterUrl: '',
        badge: badgeMatch?.[1]?.slice(0, 28) || '',
      });
      if (results.length >= 25) break;
    }
  }
  return results;
}

/**
 * Probes direct slug detail URLs (e.g. `/video/{slug}.html`) using Chinese-to-pinyin & English slugification.
 * Completely bypasses server-side search CAPTCHAs on MacCMS / slug-based sites like `ddys.run`.
 */
export async function probeDirectSlugSearch(
  slugPattern: string,
  rawQuery: string,
  baseUrl: string,
  fetcher: GenericSearchFetcher,
  timeoutMs = 5000,
  cookie?: string
): Promise<SampleVideoItem[]> {
  const slugs = buildQuerySlugCandidates(rawQuery);
  if (slugs.length === 0 || !slugPattern.includes('{slug}')) return [];
  let origin = '';
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return [];
  }

  const probeTargets = slugs.map((slug) => {
    const rel = slugPattern.replace(/\{slug\}/g, slug);
    return rel.startsWith('http') ? rel : `${origin}${rel.startsWith('/') ? '' : '/'}${rel}`;
  });

  const settled = await Promise.allSettled(
    probeTargets.map(async (targetUrl) => {
      const res = await fetcher(targetUrl, {
        method: 'GET',
        timeoutMs,
        referer: `${origin}/`,
        cookie,
      });
      return parseDetailPageAsSearchItem(res.body, res.finalUrl || targetUrl, origin);
    })
  );

  const items: SampleVideoItem[] = [];
  const seen = new Set<string>();
  for (const s of settled) {
    if (s.status !== 'fulfilled' || !s.value) continue;
    const key = s.value.url.replace(/\/+$/, '');
    if (!seen.has(key)) {
      seen.add(key);
      items.push(s.value);
    }
  }

  return [
    ...items.filter((i) => matchesSearchQuery(i.title, rawQuery)),
    ...items.filter((i) => !matchesSearchQuery(i.title, rawQuery)),
  ];
}

/**
 * Probes `/rss.xml` (and page 2) for zero-CAPTCHA search matches by title or actor.
 */
export async function probeRssFeedSearch(
  rawQuery: string,
  baseUrl: string,
  fetcher: GenericSearchFetcher,
  timeoutMs = 4500,
  cookie?: string
): Promise<{ items: SampleVideoItem[]; feedPath: string }> {
  let origin = '';
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return { items: [], feedPath: '/rss.xml' };
  }

  const feedPaths = ['/rss.xml', '/index.php/rss/index/page/2.xml'];
  const allItems: SampleVideoItem[] = [];
  const seen = new Set<string>();
  let matchedFeedPath = '/rss.xml';

  for (const feedPath of feedPaths) {
    try {
      const res = await fetcher(`${origin}${feedPath}`, {
        method: 'GET',
        timeoutMs,
        referer: `${origin}/`,
        cookie,
      });
      if (isSearchCaptchaPage(res.body)) continue;
      const hits = parseRssSearchItems(res.body, origin, rawQuery);
      for (const item of hits) {
        const key = item.url.replace(/\/+$/, '');
        if (!seen.has(key)) {
          seen.add(key);
          allItems.push(item);
          matchedFeedPath = feedPath;
        }
      }
      if (allItems.length >= 6) break;
    } catch {
      // try next RSS page
    }
  }

  return { items: allItems, feedPath: matchedFeedPath };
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

  // Catalog release code with suffix (e.g. searching "JUL-920-RM" matches title containing "JUL-920")
  const codeSuffixMatch = qTrim.match(/^([a-z]{2,6})[-_\s]?(\d{2,6})[-_\s](?:rm|c|uc|hd|fhd|4k|ch|sub|uncensored|leaked|mosaic|reduced)$/i);
  if (codeSuffixMatch) {
    const coreCode = `${codeSuffixMatch[1]}${codeSuffixMatch[2]}`.toLowerCase();
    if (tNorm.includes(coreCode)) return true;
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

function hasExplicitSearchQueryParam(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    for (const [k, v] of parsed.searchParams.entries()) {
      if (
        /^(?:s|q|wd|kw|keyword|search|key|query|name|title|text)$/i.test(k) &&
        v.trim().length > 0
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return /[?&](?:s|q|wd|kw|keyword|search|key|query|name|title|text)=[^&]+/i.test(rawUrl);
  }
}

function extractHtmlTitle(html: string): string {
  const m = (html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].replace(/\s+/g, ' ').trim().toLowerCase() : '';
}

/**
 * Detects when a candidate search URL (most commonly `/?s={query}` on non-WordPress sites)
 * silently ignores the query string and echoes the unmodified homepage HTML.
 * Without this guard, searching for a keyword that happens to appear in homepage titles
 * would falsely validate `/?s={query}` as a working search directory.
 */
function isHomepageEchoResponse(
  body: string,
  finalUrl: string,
  parsed: ParsedSearchResult,
  query: string,
  homeTitle: string,
  homeItemUrls: Set<string>
): boolean {
  if (parsed.responseType !== 'html' || parsed.items.length === 0) return false;
  // Explicit WordPress / DooPlay search results page markers (even when URL is /?s=...)
  if (
    /<body[^>]*class=["'][^"']*\bsearch(?:-results|-no-results)?\b/i.test(body) ||
    /class=["'][^"']*(?:search-page|result-item|search_results|search-results)\b/i.test(body) ||
    /\b(?:you searched for|search results for|no results found|nothing found)\b/i.test(body)
  ) {
    return false;
  }
  const respTitle = extractHtmlTitle(body);
  const qLower = query.trim().toLowerCase();
  const titleMentionsSearch =
    (qLower.length >= 2 && respTitle.includes(qLower)) ||
    /search\s*results?|you searched for|搜索|查询结果|检索/i.test(respTitle);
  if (titleMentionsSearch) return false;

  const sampleSlice = parsed.items.slice(0, 12);
  let overlap = 0;
  if (homeItemUrls.size > 0) {
    for (const item of sampleSlice) {
      const norm = item.url.replace(/\/+$/, '').toLowerCase();
      if (homeItemUrls.has(norm)) overlap += 1;
    }
  }
  const overlapRatio = sampleSlice.length > 0 ? overlap / sampleSlice.length : 0;
  const matchRatio = parsed.directMatchCount / Math.max(1, parsed.items.length);
  const sameHomeTitle = Boolean(homeTitle && respTitle && respTitle === homeTitle);

  // Case 1: Response <title> is identical to homepage and shares most homepage video links
  if (sameHomeTitle && homeItemUrls.size >= 3 && overlapRatio >= 0.6 && matchRatio < 0.85) {
    return true;
  }
  // Case 2: Root query URL (e.g. /?s=...) echoes homepage title or homepage cards with low precision
  if (isRootOnlyUrl(finalUrl)) {
    if (sameHomeTitle && matchRatio < 0.85) return true;
    if (homeItemUrls.size >= 4 && overlapRatio >= 0.7 && matchRatio < 0.75) return true;
  }
  return false;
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
  const patterns = new Set<string>();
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
      patterns.add(`${vodDetailMatch[1]}{id}${vodDetailMatch[3] || ''}`);
      continue;
    }
    const slugDetailMatch = pathname.match(/^(\/(?:v|video|watch|movie)\/)([a-z0-9][a-z0-9_-]{2,})(\.html?)?$/i);
    if (slugDetailMatch) {
      patterns.add(`${slugDetailMatch[1]}{id}${slugDetailMatch[3] || ''}`);
      continue;
    }
    // Dynamic shard / locale-prefixed code slugs (e.g. `/dm43/en/club-176` vs `/en/dldss-588`).
    // If samples have different prefixes, return undefined so per-item real hrefs are always preserved.
    const shardedCodeMatch = pathname.match(/^(\/(?:[a-z0-9]{1,8}\/){1,3})([a-z]{2,8}-\d{2,6}(?:-[a-z0-9-]+)?)(\.html?)?\/?$/i);
    if (shardedCodeMatch) {
      patterns.add(`${shardedCodeMatch[1]}{id}${shardedCodeMatch[3] || ''}`);
      continue;
    }
    // Root-level code slug URLs (e.g. sextb.net `/abw-252-rm`, `/sdmm-248-rm`)
    const rootCodeMatch = pathname.match(/^\/([a-z]{2,8}-\d{2,6}(?:-[a-z0-9]{1,8})?)(\.html?)?\/?$/i);
    if (rootCodeMatch) {
      patterns.add(`/{id}${rootCodeMatch[2] || ''}`);
      continue;
    }
  }
  return patterns.size === 1 ? Array.from(patterns)[0] : undefined;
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

  // MacCMS / Conch / MXPro rewrite search URLs in scripts or templates:
  // e.g. `'/vodsearch/' + wd + '-------------.html'`, `'/so/' + kw + '.html'`
  const vodSearchPathRe =
    /['"](\/(?:vodsearch|vsearch|vod\/search|search|so|s)\/)['"]\s*\+\s*[^+;\n]{1,60}\+\s*['"]([-a-z0-9_]*\.html?)['"]/gi;
  let m: RegExpExecArray | null;
  while ((m = vodSearchPathRe.exec(html)) !== null) {
    add(`${m[1]}{query}${m[2]}`);
  }

  // FeiFeiCMS / custom hyphen search routes: `'/vod-search-wd-' + wd + '.html'`
  const hyphenSearchRe =
    /['"](\/[a-z0-9/_-]*search[-_]?(?:wd|kw|q|key|name)[-_])['"]\s*\+\s*[^+;\n]{1,60}(?:\+\s*['"](\.html?)['"])?/gi;
  while ((m = hyphenSearchRe.exec(html)) !== null) {
    add(`${m[1]}{query}${m[2] || '.html'}`);
  }

  // Direct `/vodsearch/-------------.html`, `/search/-------------.html`, or `/vsearch/-------------.html` reference
  const dashRe = /(\/(?:vodsearch|vsearch|search|so)\/(-{5,}\.html))/gi;
  while ((m = dashRe.exec(html)) !== null) {
    if (m[1]) {
      add(`/${m[1].replace(/^\/+/, '').replace(/^([^/]+\/)/, '$1{query}')}`);
      add(`${m[1]}?wd={query}`);
    }
  }

  // Ajax suggest endpoint
  if (/\/index\.php\/ajax\/suggest|\/ajax\/suggest/i.test(html)) {
    const suggestMatch = html.match(/(\/(?:index\.php\/)?ajax\/suggest)/i);
    const suggestBase = suggestMatch?.[1] || '/index.php/ajax/suggest';
    add(`${suggestBase}?mid=1&wd={query}&limit=20`);
  }

  // MacCMS API endpoint
  const apiMatch = html.match(/(\/api\.php\/provide\/vod\/?)/i);
  if (apiMatch?.[1]) {
    const base = apiMatch[1].endsWith('/') ? apiMatch[1] : `${apiMatch[1]}/`;
    add(`${base}?ac=detail&wd={query}`);
    add(`${base}?ac=videolist&wd={query}`);
  }

  // SPA Multi-Source Proxy Aggregator API (e.g. /api/proxy.php)
  const proxyMatch = html.match(/(\/(?:api\/)?proxy\.php)\b/i);
  if (proxyMatch?.[1] || /CESHI_WEBHOME_SETTINGS/i.test(html)) {
    const base = proxyMatch?.[1] || '/api/proxy.php';
    add(`${base}?action=search&wd={query}`);
  }

  // Generic JS search routes like `"/search?keyword=" + ...`, `"/api/v1/search?q=" + ...`, `"/so.html?wd=" + ...`
  const jsSearchQueryRe =
    /['"](\/(?:api\/(?:v\d+\/)?)?(?:index\.php\/)?(?:vod\/|movie\/|video\/)?(?:vodsearch|vsearch|search|so|s|find|query)(?:\.php|\.html)?\?(?:[^'"&\s]*&)?(?:wd|q|s|kw|key|keyword|keywords|searchword|query|title|name|k)=)['"]/gi;
  while ((m = jsSearchQueryRe.exec(html)) !== null) {
    add(`${m[1]}{query}`);
  }

  // Generic path-based JS search routes like `'/search/' + encodeURIComponent(...)`
  const jsPathConcatRe =
    /['"](\/(?:vod\/|movie\/|video\/)?(?:vodsearch|vsearch|search|so)\/)['"]\s*\+\s*(?:encodeURIComponent|normalizeSearchKeyword|kw|keyword|query|q|val)/gi;
  while ((m = jsPathConcatRe.exec(html)) !== null) {
    add(`${m[1]}{query}`);
  }

  // Template literal search routes like `` `/search/${query}` `` or `` `/vodsearch/${wd}-------------.html` ``
  const tplLiteralRe =
    /`(\/(?:api\/(?:v\d+\/)?)?(?:vod\/)?(?:vodsearch|vsearch|search|so|s)\/)\$\{[^}]+\}([-a-z0-9_.]*)`/gi;
  while ((m = tplLiteralRe.exec(html)) !== null) {
    add(`${m[1]}{query}${m[2] || ''}`);
  }

  return found;
}

/**
 * Extracts structured AJAX/fetch search candidates (including POST JSON APIs like
 * `$.ajax({ url: '/ajax/search', method: 'POST', data: { q: keyword } })`) from inline or external JS.
 */
export function extractJsSearchCandidates(jsText: string): SearchCandidate[] {
  const results: SearchCandidate[] = [];
  const seen = new Set<string>();
  const push = (c: SearchCandidate) => {
    const key = `${c.method}:${c.template}`;
    if (!c.template || seen.has(key)) return;
    seen.add(key);
    results.push(c);
  };

  if (!jsText) return results;

  // 1. $.ajax({ url: '/ajax/search', method/type: 'POST'|'GET', dataType: 'json', data: { q: ... } })
  const ajaxObjRe =
    /\$\.ajax\s*\(\s*\{([\s\S]{0,600}?url\s*:\s*['"](\/[^'"]*(?:search|suggest|lookup|find)[^'"]*)['"][\s\S]{0,400}?)\}/gi;
  let m: RegExpExecArray | null;
  while ((m = ajaxObjRe.exec(jsText)) !== null) {
    const block = m[1];
    const urlPath = m[2].split('?')[0];
    if (!urlPath || /\.(?:css|js|png|jpg|svg)$/i.test(urlPath)) continue;
    const isPost = /\b(?:method|type)\s*:\s*['"]POST['"]/i.test(block);
    const isJson = /dataType\s*:\s*['"]json['"]|\/(?:ajax|api)\//i.test(block + ' ' + urlPath);
    const dataParamMatch = block.match(/data\s*:\s*\{\s*['"]?([a-zA-Z0-9_]+)['"]?\s*:/);
    const paramName = dataParamMatch?.[1] || 'q';
    push({
      template: isPost ? urlPath : `${urlPath}?${paramName}={query}`,
      method: isPost ? 'POST' : 'GET',
      paramName,
      kind: isJson ? 'json' : 'html',
      label: `JS Live Search 接口 (${isPost ? 'POST ' : ''}${urlPath})`,
      source: 'script',
    });
  }

  // 2. $.post('/ajax/search', { q: ... }) or $.get('/ajax/search', { q: ... })
  const jqShortRe =
    /\$\.(post|get|getJSON)\s*\(\s*['"](\/[^'"]*(?:search|suggest)[^'"]*)['"](?:\s*,\s*\{\s*['"]?([a-zA-Z0-9_]+)['"]?\s*:)?/gi;
  while ((m = jqShortRe.exec(jsText)) !== null) {
    const fn = m[1].toLowerCase();
    const urlPath = m[2].split('?')[0];
    const paramName = m[3] || 'q';
    const isPost = fn === 'post';
    const isJson = fn === 'getjson' || /\/(?:ajax|api)\//i.test(urlPath);
    push({
      template: isPost ? urlPath : `${urlPath}?${paramName}={query}`,
      method: isPost ? 'POST' : 'GET',
      paramName,
      kind: isJson ? 'json' : 'html',
      label: `JS 搜索接口 (${isPost ? 'POST ' : ''}${urlPath})`,
      source: 'script',
    });
  }

  // 3. Path-based & query-based string routes inside JS
  for (const tpl of extractInlineSearchTemplates(jsText)) {
    const isJsonTpl = /api\.php\/provide\/vod|ajax\/suggest|ajax\/search|\/api\//i.test(tpl);
    push({
      template: tpl,
      method: 'GET',
      kind: isJsonTpl ? 'json' : 'html',
      label: `JS 路由嗅探 (${tpl})`,
      source: 'script',
    });
  }

  return results;
}

/**
 * Inspects a live HTML document to sniff real search directories from:
 * 1) `<form>` elements (action + method + input parameter name + data attributes)
 * 2) `<a href="...">` links pointing to search/so/vodsearch directories
 * 3) Inline `<script>` code referencing search routes or JSON APIs
 * Also returns up to 2 same-origin external JS URLs likely to contain client-side search routing.
 */
export function sniffSearchCandidatesFromHtml(
  html: string,
  baseUrl: string
): {
  candidates: SearchCandidate[];
  scriptUrls: string[];
} {
  const candidates: SearchCandidate[] = [];
  const seen = new Set<string>();
  const scriptUrls: string[] = [];

  let origin = '';
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return { candidates, scriptUrls };
  }

  const push = (c: SearchCandidate) => {
    const key = `${c.method}:${c.template}`;
    if (!c.template || seen.has(key)) return;
    seen.add(key);
    candidates.push(c);
  };

  const toRelativePath = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) return null;
    try {
      const resolved = new URL(trimmed, baseUrl);
      if (resolved.origin !== origin) return null;
      return `${resolved.pathname}${resolved.search}`;
    } catch {
      return null;
    }
  };

  const $ = cheerio.load(html);

  // 1. Inspect every <form> on the page for search forms
  $('form').each((_, formEl) => {
    const form = $(formEl);
    const rawAction =
      form.attr('action') || form.attr('data-action') || form.attr('data-url') || '';
    const formClassId = `${form.attr('class') || ''} ${form.attr('id') || ''} ${form.attr('name') || ''}`;
    const methodAttr = (form.attr('method') || 'GET').toUpperCase();
    const method: 'GET' | 'POST' = methodAttr === 'POST' ? 'POST' : 'GET';

    const inputEl = form
      .find(
        'input[type="search"], input[name*="wd" i], input[name*="search" i], input[name*="key" i], input[name*="kw" i], input[name="q"], input[name="s"], input[type="text"], input:not([type])'
      )
      .first();
    const paramName = (inputEl.attr('name') || '').trim();
    const placeholder = (inputEl.attr('placeholder') || '').trim();
    const looksLikeSearch =
      /search|vodsearch|vsearch|so|find|query|搜索|搜片|片名|关键词/i.test(
        `${rawAction} ${formClassId} ${paramName} ${placeholder}`
      ) || Boolean(inputEl.length && /^(wd|q|s|kw|key|keyword|searchword)$/i.test(paramName));

    if (!looksLikeSearch) return;

    const relAction = rawAction ? toRelativePath(rawAction) : '/';
    if (!relAction) return;
    const effectiveParam = paramName || 'wd';

    // If action is MacCMS rewrite like `/search/-------------.html` or `/vodsearch/-------------.html`
    const dashMatch = relAction.match(/^(\/(?:vodsearch|vsearch|search|so)\/)(-{5,}\.html)/i);
    if (dashMatch) {
      push({
        template: `${dashMatch[1]}{query}${dashMatch[2]}`,
        method: 'GET',
        kind: 'html',
        label: '页面表单嗅探 (伪静态路径)',
        source: 'html-form',
      });
    }

    const baseAction = relAction.split('?')[0] || '/';
    if (method === 'POST') {
      push({
        template: baseAction,
        method: 'POST',
        paramName: effectiveParam,
        kind: 'html',
        label: `页面表单嗅探 (POST ${baseAction})`,
        source: 'html-form',
      });
      // Many sites accept GET on the same form action too
      const sep = relAction.includes('?') ? '&' : '?';
      push({
        template: `${relAction}${sep}${effectiveParam}={query}`,
        method: 'GET',
        paramName: effectiveParam,
        kind: 'html',
        label: `页面表单嗅探 (GET ${baseAction})`,
        source: 'html-form',
      });
    } else {
      const sep = relAction.includes('?') ? '&' : '?';
      push({
        template: `${relAction}${sep}${effectiveParam}={query}`,
        method: 'GET',
        paramName: effectiveParam,
        kind: 'html',
        label: `页面表单嗅探 (${baseAction})`,
        source: 'html-form',
      });
    }
  });

  // 2. Inspect <a href="..."> links that point to search directories (e.g. /so.html, /search.html, /vodsearch/...)
  $('a[href]').each((_, aEl) => {
    const href = $(aEl).attr('href') || '';
    const rel = toRelativePath(href);
    if (!rel || rel === '/') return;
    const pathOnly = rel.split('?')[0];
    if (
      !/^\/(?:index\.php\/)?(?:vod\/|movie\/|video\/)?(?:vodsearch|vsearch|search|so|s)(?:\/|\.html?|\.php|$)/i.test(
        pathOnly
      )
    ) {
      return;
    }

    // Already has a query parameter like `/search?wd=xxx`
    const queryParamMatch = rel.match(/[?&](wd|q|s|kw|key|keyword|searchword|query)=/i);
    if (queryParamMatch) {
      const param = queryParamMatch[1];
      const tpl = rel.replace(new RegExp(`([?&]${param}=)[^&]*`, 'i'), `$1{query}`);
      push({
        template: tpl,
        method: 'GET',
        paramName: param,
        kind: 'html',
        label: `页面链接嗅探 (${pathOnly})`,
        source: 'html-link',
      });
      return;
    }

    // Dash rewrite link like `/search/-------------.html` or `/vodsearch/热播-------------.html`
    const dashLink = pathOnly.match(/^(\/(?:vodsearch|vsearch|search|so)\/)[^/]*(-{5,}\.html)$/i);
    if (dashLink) {
      push({
        template: `${dashLink[1]}{query}${dashLink[2]}`,
        method: 'GET',
        kind: 'html',
        label: `页面链接嗅探 (${dashLink[1]}伪静态)`,
        source: 'html-link',
      });
      return;
    }

    // Bare search entry page like `/so.html`, `/search.html`, `/vod/search.html`, `/search`
    const normalizedBase = pathOnly.replace(/\/+$/, '');
    if (/\.php$/i.test(normalizedBase)) {
      push({
        template: `${normalizedBase}?searchword={query}`,
        method: 'GET',
        paramName: 'searchword',
        kind: 'html',
        label: `页面链接嗅探 (${normalizedBase})`,
        source: 'html-link',
      });
      push({
        template: `${normalizedBase}?wd={query}`,
        method: 'GET',
        paramName: 'wd',
        kind: 'html',
        label: `页面链接嗅探 (${normalizedBase})`,
        source: 'html-link',
      });
    } else if (/\.html?$/i.test(normalizedBase)) {
      push({
        template: `${normalizedBase}?wd={query}`,
        method: 'GET',
        paramName: 'wd',
        kind: 'html',
        label: `页面链接嗅探 (${normalizedBase})`,
        source: 'html-link',
      });
      const dirPrefix = normalizedBase.replace(/\.html?$/i, '');
      push({
        template: `${dirPrefix}/{query}.html`,
        method: 'GET',
        kind: 'html',
        label: `页面链接目录派生 (${dirPrefix}/)`,
        source: 'html-link',
      });
    } else {
      push({
        template: `${normalizedBase}?wd={query}`,
        method: 'GET',
        paramName: 'wd',
        kind: 'html',
        label: `页面链接嗅探 (${normalizedBase}?wd=)`,
        source: 'html-link',
      });
      push({
        template: `${normalizedBase}?q={query}`,
        method: 'GET',
        paramName: 'q',
        kind: 'html',
        label: `页面链接嗅探 (${normalizedBase}?q=)`,
        source: 'html-link',
      });
      push({
        template: `${normalizedBase}/{query}`,
        method: 'GET',
        kind: 'html',
        label: `页面链接目录派生 (${normalizedBase}/{query})`,
        source: 'html-link',
      });
    }
  });

  // 3. Inline JS sniffed routes (including $.ajax POST search)
  for (const c of extractJsSearchCandidates(html)) {
    push(c);
  }

  // 4. Collect up to 3 same-origin external JS files that look like live-search / site / theme scripts
  const highPriorityScriptRe = /(?:live[-_]?search|search[-_]?box|autocomplete|suggest|search\.js)/i;
  const likelyScriptRe =
    /(?:search|common|stui|mxpro|conch|hlhtml|mytheme|fed|mac|vod|site|app|main|custom|script|home)/i;
  const ignoreScriptRe =
    /(?:jquery|bootstrap|swiper|lazyload|analytics|hm\.js|gtag|cnzz|baidu|cloudflare|polyfill|chunk-vendors|(?:^|[/_.-])(?:ads|ad|stat|stats|tongji)(?:[/_.-]|$))/i;

  const highScripts: string[] = [];
  const otherScripts: string[] = [];
  $('script[src]').each((_, sEl) => {
    const src = ($(sEl).attr('src') || '').trim();
    if (!src || ignoreScriptRe.test(src)) return;
    if (!likelyScriptRe.test(src)) return;
    try {
      const resolved = new URL(src, baseUrl);
      if (resolved.origin !== origin) return;
      const full = resolved.toString();
      if (highPriorityScriptRe.test(src)) {
        if (!highScripts.includes(full)) highScripts.push(full);
      } else if (!otherScripts.includes(full)) {
        otherScripts.push(full);
      }
    } catch {
      // Ignore malformed script URL
    }
  });
  for (const s of [...highScripts, ...otherScripts].slice(0, 3)) {
    scriptUrls.push(s);
  }

  return { candidates, scriptUrls };
}

/**
 * Generates an ordered, CMS-aware list of search candidates to try during live probing,
 * directory sniffing, or runtime fallback.
 */
export function buildSearchCandidates(
  profile: Pick<
    ExtractedSiteProfile,
    'cmsType' | 'searchUrlTemplate' | 'apiEndpoint' | 'searchConfig' | 'language' | 'searchTemplateLocked'
  > & { mainUrl?: string },
  html?: string,
  extraCandidates?: SearchCandidate[]
): SearchCandidate[] {
  const candidates: SearchCandidate[] = [];
  const seen = new Set<string>();

  const push = (c: SearchCandidate) => {
    const key = `${c.method}:${c.template}`;
    if (!c.template || seen.has(key)) return;
    seen.add(key);
    candidates.push(c);
  };

  // Strict lock mode: never append CMS presets, dash-rewrites, or sniffed fallbacks
  if (profile.searchTemplateLocked && profile.searchUrlTemplate?.trim()) {
    const lockedTpl = profile.searchUrlTemplate.trim();
    const isJsonTpl = /api\.php\/provide\/vod|ajax\/suggest|wp-json|proxy\.php/i.test(lockedTpl);
    push({
      template: lockedTpl,
      method: profile.searchConfig?.method || 'GET',
      paramName: profile.searchConfig?.paramName,
      kind: profile.searchConfig?.responseType || (isJsonTpl ? 'json' : 'html'),
      label: '已锁定的搜索目录',
      source: 'current',
    });
    return candidates;
  }

  const isMacCms =
    /maccms|苹果/i.test(profile.cmsType || '') ||
    Boolean(profile.apiEndpoint?.includes('api.php/provide/vod')) ||
    /\/(?:vodsearch|search)\/[^?]*-{5,}\.html/i.test(profile.searchUrlTemplate || '') ||
    Boolean(
      html &&
        /maccms|player_aaaa|mac_url|stui-vodlist|module-item|voddetail|vodsearch|\/search\/-{5,}\.html/i.test(
          html
        )
    );
  const isWordPress =
    /wordpress|dooplay/i.test(profile.cmsType || '') ||
    Boolean(html && /wp-content|dooplay|wp-json|wp-includes|name=["']s["']/i.test(html));
  const isSeaCms = Boolean(html && /seacms|search\.php\?searchword=/i.test(html));

  // 1. Existing verified config comes first
  if (profile.searchConfig?.verified && profile.searchUrlTemplate) {
    push({
      template: profile.searchUrlTemplate,
      method: profile.searchConfig.method,
      paramName: profile.searchConfig.paramName,
      kind: profile.searchConfig.responseType,
      label: '当前已验证目录',
      source: 'current',
    });
  }

  // 2. Primary extracted search template (and MacCMS path-rewrite companion)
  if (profile.searchUrlTemplate) {
    const tpl = profile.searchUrlTemplate.trim();
    const isJsonTpl = /api\.php\/provide\/vod|ajax\/suggest|wp-json|proxy\.php/i.test(tpl);
    push({
      template: tpl,
      method: profile.searchConfig?.method || 'GET',
      paramName: profile.searchConfig?.paramName,
      kind: isJsonTpl ? 'json' : 'html',
      label: '当前配置的搜索目录',
      source: 'current',
    });

    // Handle `/search/-------------.html`, `/search/-------------.html?wd={query}`, or `/vodsearch/-------------.html?wd={query}`
    const dashQueryMatch = tpl.match(/^(\/(?:vodsearch|vsearch|search|so)\/)(-{5,}\.html)(?:\?.*)?$/i);
    if (dashQueryMatch) {
      push({
        template: `${dashQueryMatch[1]}{query}${dashQueryMatch[2]}`,
        method: 'GET',
        kind: 'html',
        label: 'MacCMS 伪静态路径搜索',
        source: 'cms-preset',
      });
      push({
        template: `${dashQueryMatch[1]}${dashQueryMatch[2]}`,
        method: 'POST',
        paramName: 'wd',
        kind: 'html',
        label: 'MacCMS 伪静态 POST 搜索',
        source: 'cms-preset',
      });
    }
  }

  // 2b. SPA Multi-Source Proxy Aggregator API (e.g. /api/proxy.php?action=search&wd={query})
  if (
    profile.searchConfig?.mode === 'proxy-api' ||
    profile.apiEndpoint?.includes('proxy.php') ||
    profile.searchUrlTemplate?.includes('proxy.php') ||
    /聚合代理/i.test(profile.cmsType || '')
  ) {
    const proxyBase =
      profile.apiEndpoint && /proxy\.php/i.test(profile.apiEndpoint)
        ? profile.apiEndpoint.split('?')[0]
        : '/api/proxy.php';
    push({
      template: `${proxyBase}?action=search&wd={query}`,
      method: 'GET',
      paramName: 'wd',
      kind: 'json',
      label: '聚合代理全站 JSON 搜索接口',
      source: 'cms-preset',
    });
  }

  // 3. Dynamically sniffed candidates from live HTML (forms + search links + inline JS)
  if (html && profile.mainUrl) {
    const sniffed = sniffSearchCandidatesFromHtml(html, profile.mainUrl);
    for (const c of sniffed.candidates) push(c);
  } else if (html) {
    for (const tpl of extractInlineSearchTemplates(html)) {
      const isJsonTpl = /api\.php\/provide\/vod|ajax\/suggest|\/api\/|proxy\.php/i.test(tpl);
      push({
        template: tpl,
        method: 'GET',
        kind: isJsonTpl ? 'json' : 'html',
        label: '页面脚本嗅探搜索目录',
        source: 'script',
      });
    }
  }

  // 3b. Extra sniffed candidates (e.g. from external theme JS scripts)
  if (extraCandidates?.length) {
    for (const c of extraCandidates) push(c);
  }

  // 4. Configured MacCMS API endpoint
  if (profile.apiEndpoint?.includes('api.php/provide/vod')) {
    const apiBase = profile.apiEndpoint.split('?')[0];
    push({
      template: `${apiBase}?ac=detail&wd={query}`,
      method: 'GET',
      kind: 'json',
      label: 'MacCMS 详情 JSON 接口',
      source: 'cms-preset',
    });
    push({
      template: `${apiBase}?ac=videolist&wd={query}`,
      method: 'GET',
      kind: 'json',
      label: 'MacCMS 列表 JSON 接口',
      source: 'cms-preset',
    });
  }

  // 5. CMS-prioritized standard directories
  if (isMacCms) {
    push({
      template: '/index.php/ajax/suggest?mid=1&wd={query}&limit=20',
      method: 'GET',
      kind: 'json',
      label: 'MacCMS 联想接口 JSON',
      source: 'cms-preset',
    });
    push({
      template: '/api.php/provide/vod/?ac=detail&wd={query}',
      method: 'GET',
      kind: 'json',
      label: 'MacCMS 公开 JSON 接口',
      source: 'cms-preset',
    });
    push({
      template: '/vodsearch/{query}-------------.html',
      method: 'GET',
      kind: 'html',
      label: 'MacCMS 13杠伪静态目录',
      source: 'cms-preset',
    });
    push({
      template: '/search/{query}-------------.html',
      method: 'GET',
      kind: 'html',
      label: 'MacCMS /search/ 13杠伪静态目录',
      source: 'cms-preset',
    });
    push({
      template: '/vodsearch/{query}------------.html',
      method: 'GET',
      kind: 'html',
      label: 'MacCMS 12杠伪静态目录',
      source: 'cms-preset',
    });
    push({
      template: '/index.php/vod/search.html?wd={query}',
      method: 'GET',
      kind: 'html',
      label: 'MacCMS 标准搜索目录',
      source: 'cms-preset',
    });
    push({
      template: '/index.php/vod/search/wd/{query}.html',
      method: 'GET',
      kind: 'html',
      label: 'MacCMS /vod/search/wd 目录',
      source: 'cms-preset',
    });
    push({
      template: '/vod/search.html?wd={query}',
      method: 'GET',
      kind: 'html',
      label: 'MacCMS /vod/search.html 目录',
      source: 'cms-preset',
    });
    push({
      template: '/vodsearch/-------------.html?wd={query}',
      method: 'GET',
      kind: 'html',
      label: 'MacCMS 伪静态查询参数目录',
      source: 'cms-preset',
    });
    push({
      template: '/so/{query}.html',
      method: 'GET',
      kind: 'html',
      label: '海螺/短路径 /so/ 搜索目录',
      source: 'cms-preset',
    });
    push({
      template: '/index.php/vod/search.html',
      method: 'POST',
      paramName: 'wd',
      kind: 'html',
      label: 'MacCMS POST 搜索表单',
      source: 'cms-preset',
    });
  }

  if (isWordPress) {
    push({
      template: '/?s={query}',
      method: 'GET',
      kind: 'html',
      label: 'WordPress 标准搜索',
      source: 'cms-preset',
    });
    push({
      template: '/search/{query}',
      method: 'GET',
      kind: 'html',
      label: 'WordPress /search/{query} 目录',
      source: 'cms-preset',
    });
    push({
      template: '/wp-json/wp/v2/posts?search={query}&per_page=20&_embed=1',
      method: 'GET',
      kind: 'json',
      label: 'WordPress REST JSON 搜索',
      source: 'cms-preset',
    });
  }

  if (isSeaCms) {
    push({
      template: '/search.php?searchword={query}',
      method: 'GET',
      kind: 'html',
      label: '海洋 CMS 搜索目录',
      source: 'cms-preset',
    });
    push({
      template: '/search.php',
      method: 'POST',
      paramName: 'searchword',
      kind: 'html',
      label: '海洋 CMS POST 搜索',
      source: 'cms-preset',
    });
  }

  // 6. Universal Chinese & English video-site search directories
  const universal: SearchCandidate[] = [
    { template: '/?s={query}', method: 'GET', kind: 'html', label: '通用 /?s= 目录', source: 'universal' },
    { template: '/search/{query}', method: 'GET', kind: 'html', label: '通用 /search/{query} 目录', source: 'universal' },
    { template: '/search?q={query}', method: 'GET', kind: 'html', label: '通用 /search?q= 目录', source: 'universal' },
    { template: '/search?wd={query}', method: 'GET', kind: 'html', label: '通用 /search?wd= 目录', source: 'universal' },
    { template: '/search?keyword={query}', method: 'GET', kind: 'html', label: '通用 /search?keyword= 目录', source: 'universal' },
    { template: '/search/{query}.html', method: 'GET', kind: 'html', label: '静态 /search/{query}.html 目录', source: 'universal' },
    { template: '/search.html?wd={query}', method: 'GET', kind: 'html', label: '静态 /search.html?wd= 目录', source: 'universal' },
    { template: '/ajax/search', method: 'POST', paramName: 'q', kind: 'json', label: 'AJAX POST /ajax/search JSON 探测', source: 'universal' },
    { template: '/api/search', method: 'POST', paramName: 'q', kind: 'json', label: 'AJAX POST /api/search JSON 探测', source: 'universal' },
    { template: '/index.php/ajax/suggest?mid=1&wd={query}&limit=20', method: 'GET', kind: 'json', label: 'MacCMS 联想接口探测', source: 'universal' },
    { template: '/api.php/provide/vod/?ac=detail&wd={query}', method: 'GET', kind: 'json', label: 'MacCMS JSON 接口探测', source: 'universal' },
    { template: '/vodsearch/{query}-------------.html', method: 'GET', kind: 'html', label: 'MacCMS 伪静态目录探测', source: 'universal' },
    { template: '/index.php/vod/search.html?wd={query}', method: 'GET', kind: 'html', label: 'MacCMS 标准目录探测', source: 'universal' },
    { template: '/vod/search.html?wd={query}', method: 'GET', kind: 'html', label: '/vod/search.html 目录探测', source: 'universal' },
    { template: '/so/{query}.html', method: 'GET', kind: 'html', label: '/so/{query}.html 目录探测', source: 'universal' },
    { template: '/s/{query}.html', method: 'GET', kind: 'html', label: '/s/{query}.html 目录探测', source: 'universal' },
    { template: '/vod-search-wd-{query}.html', method: 'GET', kind: 'html', label: '飞飞 CMS 搜索目录探测', source: 'universal' },
    { template: '/search.php?searchword={query}', method: 'GET', kind: 'html', label: '海洋 CMS 目录探测', source: 'universal' },
    { template: '/api/search?keyword={query}', method: 'GET', kind: 'json', label: '通用 /api/search JSON 探测', source: 'universal' },
    { template: '/video/search?keyword={query}', method: 'GET', kind: 'html', label: '通用 /video/search 目录探测', source: 'universal' },
    { template: '/api/video/search?keyword={query}', method: 'GET', kind: 'json', label: '通用 /api/video/search JSON 探测', source: 'universal' },
    { template: '/wp-json/wp/v2/posts?search={query}&per_page=20&_embed=1', method: 'GET', kind: 'json', label: 'WordPress JSON 探测', source: 'universal' },
    { template: '/search.php', method: 'POST', paramName: 'searchword', kind: 'html', label: 'POST /search.php 探测', source: 'universal' },
    { template: '/index.php/vod/search.html', method: 'POST', paramName: 'wd', kind: 'html', label: 'POST /vod/search 探测', source: 'universal' },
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
  const directFields = ['url', 'link', 'href', 'detailUrl', 'detail_url', 'permalink', 'page_url', 'path'];
  for (const f of directFields) {
    const val = obj[f];
    if (typeof val === 'string' && val.trim()) {
      const safe = normalizeSafeUrl(val, baseUrl);
      if (safe) return safe;
    }
  }

  const codeOrSlug =
    (typeof obj['code'] === 'string' && obj['code'].trim()) ||
    (typeof obj['slug'] === 'string' && obj['slug'].trim()) ||
    '';
  const preferCode =
    Boolean(codeOrSlug) &&
    Boolean(
      rootUrlPattern &&
        (/^\/v\//i.test(rootUrlPattern) ||
          /^\/\{id\}(?:\.html?)?$/i.test(rootUrlPattern) ||
          rootUrlPattern.includes('{code}') ||
          rootUrlPattern.includes('{slug}'))
    );
  const rawId = preferCode ? codeOrSlug : (obj['vod_id'] ?? obj['id'] ?? obj['code'] ?? obj['slug']);
  if (rawId !== undefined && rawId !== null && String(rawId).trim()) {
    const idStr = encodeURIComponent(String(rawId).trim());
    const rawSource = typeof obj['source'] === 'string' ? obj['source'].trim() : '';
    if (rootUrlPattern && rootUrlPattern.includes('{source}') && rootUrlPattern.includes('{id}')) {
      const srcStr = encodeURIComponent(rawSource || 'qilin');
      return normalizeSafeUrl(
        rootUrlPattern.replace(/\{source\}/g, srcStr).replace(/\{id\}/g, idStr),
        baseUrl
      );
    }
    if (rawSource && (!rootUrlPattern || rootUrlPattern.includes('proxy.php'))) {
      return `${origin}/api/proxy.php?action=detail&source=${encodeURIComponent(rawSource)}&id=${idStr}`;
    }
    if (
      rootUrlPattern &&
      (rootUrlPattern.includes('{id}') ||
        rootUrlPattern.includes('{code}') ||
        rootUrlPattern.includes('{slug}'))
    ) {
      return normalizeSafeUrl(
        rootUrlPattern.replace(/\{(?:id|code|slug)\}/g, idStr),
        baseUrl
      );
    }
    if (codeOrSlug) {
      return `${origin}/v/${encodeURIComponent(codeOrSlug)}`;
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
  preferredDetailPattern?: string,
  searchUrl?: string
): ParsedSearchResult {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return { items: [], responseType: 'json', directMatchCount: 0 };
  }

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    let detailUrlPattern = preferredDetailPattern;
    let isProxyAggregator = Boolean(searchUrl && /proxy\.php/i.test(searchUrl));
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

      if (
        root['sources'] &&
        typeof root['sources'] === 'object' &&
        !Array.isArray(root['sources']) &&
        Array.isArray(root['results'])
      ) {
        isProxyAggregator = true;
        if (!detailUrlPattern || !detailUrlPattern.includes('{source}')) {
          const proxyPath = (() => {
            try {
              const p = searchUrl ? new URL(searchUrl, baseUrl).pathname : '/api/proxy.php';
              return /proxy\.php/i.test(p) ? p : '/api/proxy.php';
            } catch {
              return '/api/proxy.php';
            }
          })();
          detailUrlPattern = `${proxyPath}?action=detail&source={source}&id={id}`;
        }
      }

      const candidateArrays: unknown[] = [
        root['hits'],
        root['list'],
        root['data'],
        root['results'],
        root['items'],
        root['records'],
        root['videos'],
        root['movies'],
        root['posts'],
      ];
      if (root['data'] && typeof root['data'] === 'object' && !Array.isArray(root['data'])) {
        const nested = root['data'] as Record<string, unknown>;
        candidateArrays.push(
          nested['hits'],
          nested['list'],
          nested['items'],
          nested['results'],
          nested['records'],
          nested['videos'],
          nested['movies'],
          nested['posts']
        );
      }
      for (const arr of candidateArrays) {
        if (!Array.isArray(arr)) continue;
        for (const el of arr.slice(0, 60)) {
          if (el && typeof el === 'object' && !Array.isArray(el)) {
            records.push(el as Record<string, unknown>);
          }
        }
      }
    }

    const items: Array<SampleVideoItem & { _directSource?: boolean }> = [];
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
          ? titleField
              .replace(/<[^>]+>/g, '')
              .replace(/&#39;|&#x27;|&apos;/gi, "'")
              .replace(/&quot;/gi, '"')
              .replace(/&amp;/gi, '&')
              .replace(/&lt;/gi, '<')
              .replace(/&gt;/gi, '>')
              .replace(/\s+/g, ' ')
              .trim()
          : '';
      if (!title || isAdOrNoiseTitle(title)) continue;

      const url = resolveDetailUrlFromJsonItem(rec, baseUrl, detailUrlPattern);
      if (!url || NON_DETAIL_LINK_RE.test(url) || isExternalSocialOrPromoUrl(url, title) || seen.has(url)) continue;
      seen.add(url);

      const embedded = rec['_embedded'] as Record<string, unknown> | undefined;
      const featured = Array.isArray(embedded?.['wp:featuredmedia'])
        ? (embedded?.['wp:featuredmedia']?.[0] as Record<string, unknown> | undefined)?.['source_url']
        : undefined;
      const pickPosterVal = (v: unknown): string => {
        if (typeof v === 'string') {
          const s = v.trim();
          if (!s || /^data:image\//i.test(s)) return '';
          // If the field holds an HTML snippet (e.g. `<img src="...">`), pull the image URL
          if (s.includes('<img')) {
            const m = s.match(/(?:data-original|data-src|data-lazy-src|src)=["']([^"']+)["']/i);
            if (m?.[1] && !/^data:image\//i.test(m[1])) return m[1].trim();
          }
          if (/^(?:https?:)?\/\//i.test(s) || s.startsWith('/') || /\.(?:jpe?g|png|webp|avif|gif)(?:[?#]|$)/i.test(s)) {
            return s;
          }
          return '';
        }
        if (Array.isArray(v)) {
          for (const el of v) {
            const hit = pickPosterVal(el);
            if (hit) return hit;
          }
          return '';
        }
        if (v && typeof v === 'object') {
          const obj = v as Record<string, unknown>;
          for (const k of ['url', 'src', 'href', 'large', 'medium', 'original', 'thumb', 'thumbnail', 'cover', 'poster', 'default', 'path']) {
            const hit = pickPosterVal(obj[k]);
            if (hit) return hit;
          }
        }
        return '';
      };
      const posterKeys = [
        'vod_pic',
        'vod_pic_thumb',
        'vod_pic_slide',
        'pic',
        'poster',
        'cover',
        'image',
        'images',
        'thumb',
        'thumbs',
        'img',
        'thumbnail',
        'thumbnails',
        'picture',
        'photo',
        'poster_url',
        'cover_url',
        'img_url',
        'thumb_url',
        'thumbnail_url',
        'pic_url',
        'image_url',
        'photo_url',
        'posterUrl',
        'coverUrl',
        'imgUrl',
        'thumbUrl',
        'picUrl',
        'imageUrl',
        'coverImage',
        'posterImage',
        'preview_img',
        'preview_image',
        'screenshot',
        'og_image',
        'media',
        'src',
        'avatar',
        'banner',
      ];
      let posterRaw = '';
      for (const key of posterKeys) {
        const val = pickPosterVal(rec[key]);
        if (val) {
          posterRaw = val;
          break;
        }
      }
      if (!posterRaw) posterRaw = pickPosterVal(featured);
      // Last-resort JSON scan: inspect any field whose name mentions img/pic/thumb/cover/poster or contains an <img tag
      if (!posterRaw) {
        for (const [k, v] of Object.entries(rec)) {
          const looksHtmlImg = typeof v === 'string' && v.includes('<img');
          if (!looksHtmlImg && !/(?:pic|img|image|thumb|cover|poster|photo|shot)/i.test(k)) continue;
          const val = pickPosterVal(v);
          if (val) {
            posterRaw = val;
            break;
          }
        }
      }
      const posterUrl = posterRaw ? normalizeSafeUrl(posterRaw, baseUrl) : '';

      const sourceKey = typeof rec['source'] === 'string' ? rec['source'].trim() : '';
      const sourceName = typeof rec['source_name'] === 'string' ? rec['source_name'].trim() : '';
      const badgeRaw = rec['vod_remarks'] ?? rec['remarks'] ?? rec['type_name'] ?? rec['type'] ?? rec['badge'];
      const cleanBadge = typeof badgeRaw === 'string' ? badgeRaw.trim() : '';
      const badge = isProxyAggregator && sourceName
        ? `${sourceName}${cleanBadge ? ` · ${cleanBadge}` : ''}`.slice(0, 28)
        : cleanBadge.slice(0, 28);

      const isDirectSource =
        isProxyAggregator &&
        Boolean(sourceKey) &&
        !/^(qilin|fy|official)$/i.test(sourceKey) &&
        !/官采|官方源/.test(sourceName);

      items.push({
        title: title.slice(0, 140),
        url,
        posterUrl,
        badge,
        _directSource: isDirectSource,
      });
    }

    const directMatchCount = items.filter(
      (item) => matchesSearchQuery(item.title, query) || urlMatchesDetailQuery(item.url, query)
    ).length;
    const scoreItem = (item: SampleVideoItem & { _directSource?: boolean }): number => {
      let s = 0;
      if (matchesSearchQuery(item.title, query) || urlMatchesDetailQuery(item.url, query)) s += 100;
      if (item._directSource) s += 20;
      if (item.posterUrl) s += 5;
      return s;
    };
    const ranked = [...items]
      .sort((a, b) => scoreItem(b) - scoreItem(a))
      .map(({ _directSource: _, ...rest }) => rest);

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
    else if (isDynamicCodeSlugHref(href)) score += 5;
    if (a.attr('title') && !ACTION_TITLE_NOISE_RE.test(a.attr('title')!.trim())) score += 2;
    if (a.find('img').length > 0) score += 1;
    if (score > bestAnchorScore) {
      bestAnchorScore = score;
      bestAnchor = a;
    }
  }

  if (!bestAnchor) return null;
    const fullUrl = normalizeSafeUrl(bestAnchor.attr('href'), baseUrl);
    if (!fullUrl || isExternalSocialOrPromoUrl(fullUrl)) return null;
    if (isExternalSocialOrPromoUrl(fullUrl, bestAnchor.attr('title'))) return null;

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
    .find('.card__title, .module-card-item-title, .module-poster-item-title, .hl-item-title, .public-list-subtitle, .title, .name, h1, h2, h3, h4')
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
    .find((t) => t.length >= 1 && t.length <= 360 && !isAdOrNoiseTitle(t));

  if (!title || isExternalSocialOrPromoUrl(fullUrl, title)) return null;

  const isPlaceholderPoster = (val: string) =>
    !val ||
    /^data:image\//i.test(val) ||
    /(?:blank|spacer|transparent|loading|placeholder|1x1|no[-_]?(?:image|cover|poster)|default[-_]?(?:cover|poster|thumb|image|img))\.(?:gif|png|jpe?g|webp|svg)(?:[?#]|$)/i.test(
      val
    ) ||
    /\/(?:flag|flags|badge|badges|icon|icons|emoji|avatar|logo)\//i.test(val);
  const firstFromSrcset = (raw: string | undefined): string => {
    if (!raw) return '';
    const entries = raw
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const tokens = part.split(/\s+/);
        const url = tokens[0]?.trim() || '';
        const desc = tokens[1]?.trim() || '';
        let weight = 0;
        if (/^\d+w$/i.test(desc)) weight = parseInt(desc, 10);
        else if (/^\d+(?:\.\d+)?x$/i.test(desc)) weight = parseFloat(desc) * 1000;
        return { url, weight };
      })
      .filter((e) => e.url);
    if (!entries.length) return '';
    let best = entries[entries.length - 1];
    for (const entry of entries) {
      if (entry.weight > best.weight) best = entry;
    }
    return best.url;
  };
  const extractBgUrl = (style: string | undefined): string => {
    if (!style) return '';
    return style.match(/background(?:-image)?\s*:[^;]*url\(['"]?([^'")]+)['"]?\)/i)?.[1]?.trim() || '';
  };

  const posterCandidates: Array<string | undefined> = [];
  node.find('img').each((_, imgNode) => {
    const img = $(imgNode);
    posterCandidates.push(
      img.attr('data-original'),
      img.attr('data-src'),
      img.attr('data-lazy-src'),
      img.attr('data-lazy'),
      img.attr('data-echo'),
      img.attr('data-cfsrc'),
      img.attr('data-image'),
      img.attr('data-poster'),
      img.attr('data-cover'),
      img.attr('data-thumb'),
      img.attr('data-url'),
      firstFromSrcset(img.attr('data-srcset')),
      firstFromSrcset(img.attr('srcset')),
      img.attr('src')
    );
  });
  node.find('picture source').each((_, srcNode) => {
    const srcEl = $(srcNode);
    posterCandidates.push(
      firstFromSrcset(srcEl.attr('data-srcset')),
      firstFromSrcset(srcEl.attr('srcset'))
    );
  });
  // Some sites (incl. WordPress/video templates) wrap the real <img> inside <noscript>
  node.find('noscript').each((_, nsNode) => {
    const nsHtml = $(nsNode).html() || '';
    const m = nsHtml.match(/(?:data-original|data-src|data-lazy-src|src)=["']([^"']+)["']/i);
    if (m?.[1]) posterCandidates.push(m[1].trim());
  });
  const thumbEl = node
    .find(
      '.stui-vodlist__thumb, .lazyload, a[data-original], [data-original], [data-bg], [data-poster], [data-background], [data-background-image], .thumb, .poster'
    )
    .first();
  posterCandidates.push(
    thumbEl.attr('data-original'),
    thumbEl.attr('data-src'),
    thumbEl.attr('data-poster'),
    thumbEl.attr('data-bg'),
    thumbEl.attr('data-background'),
    thumbEl.attr('data-background-image'),
    bestAnchor.attr('data-original'),
    bestAnchor.attr('data-src'),
    bestAnchor.attr('data-poster'),
    bestAnchor.attr('data-bg'),
    extractBgUrl(thumbEl.attr('style')),
    extractBgUrl(bestAnchor.attr('style')),
    extractBgUrl(node.attr('style'))
  );
  node.find('[style*="url("]').each((_, styledNode) => {
    posterCandidates.push(extractBgUrl($(styledNode).attr('style')));
  });
  const posterRaw = posterCandidates.find((c) => c && !isPlaceholderPoster(c.trim()))?.trim() || '';
  const posterUrl = normalizeSafeUrl(posterRaw, baseUrl);
  const badge = node
    .find('.module-item-note, .pic-text, .pic-tag, .quality, .rating, .badge, .remarks')
    .first()
    .text()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 28);

  return { title: title.slice(0, 140), url: fullUrl, posterUrl, badge };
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
    return parseJsonSearchBody(trimmed, baseUrl, query, preferredDetailPattern, searchUrl);
  }

  const $ = cheerio.load(trimmed);
  const candidateSelectors = Array.from(
    new Set(
      [
        ...SEARCH_CARD_SELECTORS,
        ...(siteSelectors?.listItem ? [siteSelectors.listItem] : []),
        '.card',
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
    const directMatches = extracted.filter(
      (item) => matchesSearchQuery(item.title, query) || urlMatchesDetailQuery(item.url, query)
    ).length;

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
    const embMatches = embeddedItems.filter(
      (i) => matchesSearchQuery(i.title, query) || urlMatchesDetailQuery(i.url, query)
    ).length;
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
    let baseHost = '';
    try {
      baseHost = new URL(baseUrl).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      baseHost = '';
    }
    $('a[href]').each((_, el) => {
      if (linkItems.length >= 30) return;
      const a = $(el);
      if (a.closest('header, nav, footer').length > 0) return;
      const rawHref = (a.attr('href') || '').trim();
      if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;
      if ((!DETAIL_LINK_HINT_RE.test(rawHref) && !isDynamicCodeSlugHref(rawHref)) || NON_DETAIL_LINK_RE.test(rawHref)) return;
      const fullUrl = normalizeSafeUrl(rawHref, baseUrl);
      if (!fullUrl || seen.has(fullUrl) || isExternalSocialOrPromoUrl(fullUrl)) return;
      let img = a.find('img').first();
      if (img.length === 0) img = a.parent().find('img').first();
      if (img.length === 0) {
        const cardAncestor = a.closest(
          'article, li, .card, [class*="card"], [class*="item"], [class*="movie"], [class*="video"]'
        );
        if (cardAncestor.length > 0 && cardAncestor.find('img').length <= 2) {
          img = cardAncestor.find('img').first();
        }
      }
      const title = [a.attr('title'), img.attr('alt'), a.text()]
        .map((t) => (t || '').replace(/\s+/g, ' ').trim())
        .find((t) => t.length >= 2 && t.length <= 360 && !isAdOrNoiseTitle(t));
      if (!title || isExternalSocialOrPromoUrl(fullUrl, title)) return;
      seen.add(fullUrl);
      const fallbackPosterRaw = [
        img.attr('data-original'),
        img.attr('data-src'),
        img.attr('data-lazy-src'),
        img.attr('data-lazy'),
        img.attr('data-echo'),
        img.attr('data-image'),
        img.attr('data-poster'),
        img.attr('data-cover'),
        img.attr('src'),
        a.attr('data-original'),
        a.attr('data-bg'),
      ].find(
        (c) =>
          c &&
          !/^data:image\//i.test(c.trim()) &&
          !/(?:blank|spacer|transparent|loading|placeholder|1x1|no[-_]?(?:image|cover|poster)|default[-_]?(?:cover|poster|thumb|image|img))\.(?:gif|png|jpe?g|webp|svg)(?:[?#]|$)/i.test(
            c.trim()
          )
      );
      const posterUrl = normalizeSafeUrl((fallbackPosterRaw || '').trim(), baseUrl);
      linkItems.push({ title: title.slice(0, 140), url: fullUrl, posterUrl, badge: '' });
    });
    const sameHostLinks = baseHost
      ? linkItems.filter((item) => {
          try {
            const h = new URL(item.url).hostname.toLowerCase().replace(/^www\./, '');
            return h === baseHost || h.endsWith(`.${baseHost}`) || baseHost.endsWith(`.${h}`);
          } catch {
            return false;
          }
        })
      : linkItems;
    const effectiveLinkItems = sameHostLinks.length > 0 ? sameHostLinks : linkItems;
    const linkMatches = effectiveLinkItems.filter(
      (i) => matchesSearchQuery(i.title, query) || urlMatchesDetailQuery(i.url, query)
    ).length;
    if (linkMatches > bestDirectMatches || (bestItems.length === 0 && effectiveLinkItems.length > 0)) {
      bestDirectMatches = linkMatches;
      bestItems = effectiveLinkItems;
      bestSelector = undefined;
    }
  }

  const ranked = [
    ...bestItems.filter(
      (item) => matchesSearchQuery(item.title, query) || urlMatchesDetailQuery(item.url, query)
    ),
    ...bestItems.filter(
      (item) => !matchesSearchQuery(item.title, query) && !urlMatchesDetailQuery(item.url, query)
    ),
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
    // Prefer catalog codes inside URL slug or title (e.g. /v/venu-971-rm -> venu-971)
    const slugCodeMatch = (item.url || '').match(/\/(?:v|video|watch|movie)\/([a-z]{2,6}-\d{2,6})(?:-[a-z0-9]+)?\/?$/i);
    if (slugCodeMatch?.[1]) {
      add(slugCodeMatch[1]);
    }
    const raw = (item.title || '')
      .replace(/^\s*(?:\[[^\]]{1,16}\]|\([^)]{1,16}\)|【[^】]{1,16}】)\s*/g, '')
      .replace(/[《》「」【】()（）\[\]:：·•\-_]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!raw) continue;
    const cjkMatch = raw.match(/[\u4e00-\u9fff]{2,6}/);
    if (cjkMatch) {
      add(cjkMatch[0].slice(0, 4));
      continue;
    }
    const words = raw
      .split(/\s+/)
      .filter((w) => w.length >= 3 && /^[a-z0-9]+$/i.test(w) && !/^(the|and|for|with|from|that|this|into|season|episode|part|ltx|hd|uncensored|censored|sub|raw)$/i.test(w));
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

const KEYWORD_EN_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'into',
  'over',
  'under',
  'your',
  'our',
  'are',
  'was',
  'were',
  'season',
  'episode',
  'part',
  'vol',
  'volume',
  'ltx',
  'hd',
  'fhd',
  'uhd',
  'bluray',
  'bdrip',
  'webrip',
  'webdl',
  'hdtv',
  'hdrip',
  'x264',
  'x265',
  'hevc',
  'aac',
  'uncensored',
  'censored',
  'decensored',
  'reduce',
  'mosaic',
  'leak',
  'leaked',
  'sub',
  'subbed',
  'dub',
  'dubbed',
  'raw',
  'eng',
  'chs',
  'cht',
  'zh',
  'cn',
  'jp',
  'jav',
  'watch',
  'online',
  'free',
  'full',
  'movie',
  'movies',
  'video',
  'videos',
  'film',
  'series',
  'drama',
  'anime',
  'english',
  'chinese',
  'japanese',
  'korean',
  'new',
  'hot',
  'top',
  'best',
  'official',
  'trailer',
  'preview',
  'clip',
  'rm',
  'vr',
  'login',
  'signin',
  'signup',
  'logout',
  'account',
  'register',
  'password',
  'forgot',
  'remember',
  'verify',
  'verification',
  'cookies',
  'cookie',
  'accept',
  'agree',
  'subscribe',
  'member',
  'members',
  'profile',
  'settings',
  'search',
  'menu',
  'home',
  'welcome',
  'please',
  'your',
  'here',
  'click',
  'this',
  'that',
  'with',
  'from',
  'into',
  'create',
  'copyright',
  'reserved',
  'rights',
  'privacy',
  'policy',
  'terms',
  'service',
  'conditions',
  'disclaimer',
  'legal',
  'dmca',
  'compliance',
  'contact',
  'about',
  'support',
  'feedback',
  'report',
  'abuse',
  'advertise',
  'advertising',
  'banner',
  'sponsor',
  'sponsored',
  'affiliate',
  'partner',
  'sitemap',
  'username',
  'email',
  'otp',
  'captcha',
  'cloudflare',
  'javascript',
  'browser',
  'loading',
  'error',
  'denied',
  'forbidden',
  'results',
  'nothing',
  'submit',
  'cancel',
  'confirm',
  'dismiss',
  'close',
  'continue',
  'retry',
  'previous',
  'next',
  'back',
  'scroll',
  'bookmark',
  'bookmarks',
  'favorite',
  'favorites',
  'watchlist',
  'history',
  'notification',
  'notifications',
  'language',
  'languages',
  'upgrade',
  'premium',
  'billing',
  'checkout',
  'donate',
  'donation',
  'patreon',
  'telegram',
  'discord',
  'twitter',
  'reddit',
  'instagram',
  'facebook',
  'youtube',
  'tiktok',
  'whatsapp',
  'unsubscribe',
  'newsletter',
  'already',
  'have',
  'been',
  'blocked',
  'access',
  'disabled',
  'required',
  'adults',
  'only',
  'under',
  'leave',
  'enter',
  'exit',
  'site',
  'website',
  'sign',
  'log',
  'out',
  'accounts',
  'registered',
  'registration',
  'reset',
  'change',
  'update',
  'manage',
  'center',
  'panel',
  'dashboard',
  'faq',
  'help',
  'blog',
  'news',
  'press',
  'careers',
]);

const KEYWORD_CJK_STOPWORDS_RE =
  /(?:最新|高清|超清|蓝光|抢先版?|完整版?|未删减|正片|预告片?|中文字幕|双语字幕|中字|无码|有码|破解|流出|国语|粤语|日语|韩语|英语|免费|在线|观看|全集|完结|更新至\d+[集话期]?|第[0-9一二三四五六七八九十百]+[集话期部季卷])/g;

const KEYWORD_GENERIC_CJK = new Set([
  '电影',
  '视频',
  '在线',
  '观看',
  '最新',
  '高清',
  '免费',
  '完整',
  '完整版',
  '更新',
  '完结',
  '全集',
  '中字',
  '国语',
  '粤语',
  '无码',
  '有码',
  '破解',
  '正片',
  '预告',
  '资源',
  '播放',
  '合集',
  '动漫',
  '电视剧',
  '连续剧',
  '综艺',
  '纪录片',
  '版权',
  '版权所有',
  '声明',
  '免责声明',
  '隐私',
  '隐私政策',
  '条款',
  '服务条款',
  '使用条款',
  '协议',
  '登录',
  '登入',
  '登出',
  '退出',
  '注册',
  '账号',
  '账户',
  '密码',
  '忘记密码',
  '验证码',
  '会员',
  '会员中心',
  '个人中心',
  '设置',
  '联系',
  '联系我们',
  '关于',
  '关于我们',
  '帮助',
  '帮助中心',
  '客服',
  '反馈',
  '举报',
  '投诉',
  '侵权',
  '广告',
  '合作',
  '投放',
  '赞助',
  '友链',
  '站点地图',
  '搜索',
  '首页',
  '菜单',
  '返回',
  '关闭',
  '取消',
  '确定',
  '提交',
  '重试',
  '加载中',
  '下一页',
  '上一页',
  '跳过',
  '推广',
  '下载',
  '客户端',
  '历史',
  '收藏',
]);

function normalizeKeywordDedupKey(keyword: string): string {
  return keyword
    .toLowerCase()
    .replace(/[\s\-_·•:：./]+/g, '')
    .trim();
}

function hashKeywordSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededShuffle<T>(items: T[], seed: number): T[] {
  const arr = items.slice();
  let state = (seed >>> 0) || 1;
  const nextRand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(nextRand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function extractSingleKeywordFromSample(item: SampleVideoItem): string | null {
  if (isAdOrNoiseTitle(item.title || '') || isNonVideoCardUrl(item.url || '')) return null;
  const rawTitle = (item.title || '')
    .replace(/\s*(?:\[[^\]]{1,24}\]|【[^】]{1,24}】|\([^)]{1,18}\)|（[^）]{1,18}）)\s*/g, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ')
    .replace(/\b(?:2160p|1080p|720p|480p|4k|8k)\b/gi, ' ')
    .replace(KEYWORD_CJK_STOPWORDS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 1) Prefer crisp catalog codes from title (e.g. "DLDSS-588", "START 695")
  const titleCode = rawTitle.match(/\b([a-z]{2,6})[-_\s](\d{2,6})\b/i);
  if (titleCode) {
    const prefix = titleCode[1].toUpperCase();
    if (!/^(EP|CH|HD|NO|VOL|PT|PART|SEASON|SS|SE)$/.test(prefix)) {
      return `${prefix}-${titleCode[2]}`;
    }
  }

  // 2) Or catalog codes embedded inside detail URL slug (including sharded/locale paths like `/dm43/en/club-176`)
  const urlCode = (item.url || '').match(
    /\/(?:[a-z0-9]{1,10}\/){0,3}([a-z]{2,6}-\d{2,6})(?:-[a-z0-9-]+)?(?:\.html?)?\/?(?:[?#].*)?$/i
  );
  if (urlCode?.[1]) {
    return urlCode[1].toUpperCase();
  }

  const cleaned = rawTitle
    .replace(/[《》「」『』【】()（）\[\]:：·•,，。!！?？"'“”‘’|\\/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;

  // 3) Chinese title phrase (2-5 chars, skipping generic tags)
  const cjkSegments = cleaned.match(/[\u4e00-\u9fff]{2,8}/g) || [];
  for (const seg of cjkSegments) {
    const trimmed = seg.slice(0, 5);
    if (trimmed.length >= 2 && !KEYWORD_GENERIC_CJK.has(trimmed)) {
      return trimmed.length > 4 ? trimmed.slice(0, 4) : trimmed;
    }
  }

  // 4) English/alphanumeric meaningful words (1-2 words, concise for chip UI)
  const enWords = cleaned
    .split(/[\s\-_]+/)
    .map((w) => w.trim())
    .filter(
      (w) =>
        w.length >= 3 &&
        w.length <= 14 &&
        /^[a-z0-9]+$/i.test(w) &&
        !/^\d+$/.test(w) &&
        !KEYWORD_EN_STOPWORDS.has(w.toLowerCase())
    );

  if (enWords.length >= 2 && enWords[0].length + 1 + enWords[1].length <= 16) {
    return `${enWords[0]} ${enWords[1]}`;
  }
  if (enWords.length >= 1) {
    return enWords[0];
  }

  // 5) Only fall back to non-ASCII non-generic titles (e.g. Japanese kana / Korean)
  if (/[^\x00-\x7f]/.test(cleaned)) {
    const fallback = cleaned.slice(0, 10).trim();
    if (fallback.length >= 2 && !KEYWORD_GENERIC_CJK.has(fallback)) {
      return fallback;
    }
  }
  return null;
}

/**
 * Extracts a deduplicated pool of search-worthy keywords from homepage sample cards
 * (one clean keyword per distinct video item, filtering out generic quality/release noise).
 */
export function extractSuggestedKeywordPool(
  profile: Pick<ExtractedSiteProfile, 'sampleItems'>
): string[] {
  const pool: string[] = [];
  const seen = new Set<string>();
  const addUnique = (raw: string | null | undefined) => {
    const clean = (raw || '').trim();
    if (clean.length < 2) return;
    const key = normalizeKeywordDedupKey(clean);
    if (!key || seen.has(key)) return;
    seen.add(key);
    pool.push(clean);
  };

  for (const item of profile.sampleItems || []) {
    addUnique(extractSingleKeywordFromSample(item));
  }

  // Secondary pass: if pool has fewer than 3 distinct items, extract an extra clean token
  if (pool.length < 3) {
    for (const item of profile.sampleItems || []) {
      if (isAdOrNoiseTitle(item.title || '') || isNonVideoCardUrl(item.url || '')) continue;
      const cleaned = (item.title || '')
        .replace(/\[[^\]]{1,24}\]|【[^】]{1,24}】|\([^)]{1,18}\)/g, ' ')
        .replace(KEYWORD_CJK_STOPWORDS_RE, ' ')
        .replace(/[《》「」【】()（）\[\]:：·•\-_,，。!！?？]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const extraTokens = cleaned
        .split(' ')
        .filter(
          (w) =>
            w.length >= 3 &&
            w.length <= 12 &&
            /^[a-z0-9]+$/i.test(w) &&
            !/^\d+$/.test(w) &&
            !KEYWORD_EN_STOPWORDS.has(w.toLowerCase())
        );
      for (const tok of extraTokens) {
        addUnique(tok);
        if (pool.length >= 6) break;
      }
      if (pool.length >= 6) break;
    }
  }

  return pool;
}

/**
 * Picks 2-3 clickable homepage keywords using a deterministic seeded shuffle so each
 * freshly extracted site gets a smart random set that stays stable across renders
 * and rotates cleanly when the user taps "换一批".
 */
export function pickSuggestedKeywords(
  profile: Pick<ExtractedSiteProfile, 'sampleItems'> & { id?: string; extractedAt?: string },
  opts?: { count?: number; seedKey?: string; batchIndex?: number }
): { keywords: string[]; totalPool: number; hasMore: boolean } {
  const pool = extractSuggestedKeywordPool(profile);
  const count = Math.max(1, Math.min(opts?.count ?? 3, 5));
  if (pool.length === 0) {
    return { keywords: [], totalPool: 0, hasMore: false };
  }
  const seedKey = opts?.seedKey || `${profile.id || 'site'}::${profile.extractedAt || ''}`;
  const shuffled = seededShuffle(pool, hashKeywordSeed(seedKey));
  if (shuffled.length <= count) {
    return { keywords: shuffled, totalPool: pool.length, hasMore: false };
  }
  const batchIndex = Math.max(0, opts?.batchIndex ?? 0);
  const start = (batchIndex * count) % shuffled.length;
  const selected: string[] = [];
  for (let i = 0; i < count; i += 1) {
    selected.push(shuffled[(start + i) % shuffled.length]);
  }
  return {
    keywords: selected,
    totalPool: pool.length,
    hasMore: pool.length > count,
  };
}

/**
 * Solves simple arithmetic CAPTCHA prompts returned by SPA proxy aggregators
 * (e.g. `{"question": "13 + 7 = ?", "token": "..."}`).
 */
export function solveSimpleMathCaptcha(question: string): number | null {
  const m = (question || '').match(/(\d+)\s*([+\-*×xX/÷])\s*(\d+)/);
  if (!m) return null;
  const a = Number.parseInt(m[1], 10);
  const b = Number.parseInt(m[3], 10);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  switch (m[2]) {
    case '+':
      return a + b;
    case '-':
      return a - b;
    case '*':
    case '×':
    case 'x':
    case 'X':
      return a * b;
    case '/':
    case '÷':
      return b === 0 ? null : Math.trunc(a / b);
    default:
      return null;
  }
}

/**
 * If a `/api/proxy.php?action=search` JSON response reports `need_captcha: true`,
 * automatically fetches `?action=captcha`, solves the arithmetic question, and retries.
 */
async function retryProxySearchWithMathCaptcha(
  res: { finalUrl: string; body: string; status?: number },
  targetUrl: string,
  mainUrl: string,
  fetcher: GenericSearchFetcher,
  timeoutMs: number,
  cookie?: string
): Promise<{ finalUrl: string; body: string; status?: number; solvedCaptcha: boolean }> {
  if (!/proxy\.php/i.test(targetUrl) || !/"need_captcha"\s*:\s*true/i.test(res.body || '')) {
    return { ...res, solvedCaptcha: false };
  }
  try {
    const u = new URL(targetUrl);
    const captchaUrl = `${u.origin}${u.pathname}?action=captcha`;
    const capRes = await fetcher(captchaUrl, {
      method: 'GET',
      timeoutMs: Math.min(timeoutMs, 6000),
      acceptJson: true,
      referer: `${mainUrl}/`,
      cookie,
    });
    const capJson = JSON.parse(capRes.body) as { question?: string; token?: string };
    const answer = solveSimpleMathCaptcha(capJson.question || '');
    const token = (capJson.token || '').trim();
    if (answer === null || !token) return { ...res, solvedCaptcha: false };

    const sep = targetUrl.includes('?') ? '&' : '?';
    const retryUrl = `${targetUrl}${sep}captcha=${encodeURIComponent(token)}&captcha_answer=${encodeURIComponent(String(answer))}`;
    const retryRes = await fetcher(retryUrl, {
      method: 'GET',
      timeoutMs,
      acceptJson: true,
      referer: `${mainUrl}/`,
      cookie,
    });
    return { ...retryRes, solvedCaptcha: true };
  } catch {
    return { ...res, solvedCaptcha: false };
  }
}

/**
 * Actively probes candidate search endpoints against the live site using a real title
 * from `sampleItems` so the generated CloudStream plugin starts with a verified search rule.
 */
export async function probeWorkingSearchRule(
  profile: ExtractedSiteProfile,
  fetcher: GenericSearchFetcher,
  options?: { html?: string; maxCandidates?: number; timeoutMs?: number; totalTimeoutMs?: number }
): Promise<{
  searchUrlTemplate: string;
  searchConfig: SearchRuleConfig;
  apiEndpoint?: string;
  trace: string[];
}> {
  const trace: string[] = [];
  const timeoutMs = options?.timeoutMs ?? 4500;
  const deadline = Date.now() + (options?.totalTimeoutMs ?? 14000);
  const jsDiscovered: SearchCandidate[] = [];

  // Inspect up to 2 high-priority external search scripts (e.g. /js/live-search.js)
  if (options?.html) {
    const sniffed = sniffSearchCandidatesFromHtml(options.html, profile.mainUrl);
    for (const sUrl of sniffed.scriptUrls.slice(0, 2)) {
      if (Date.now() > deadline) break;
      if (!/(?:search|suggest|autocomplete)/i.test(sUrl)) continue;
      try {
        const sRes = await fetcher(sUrl, {
          method: 'GET',
          timeoutMs: Math.min(timeoutMs, 3500),
          referer: `${profile.mainUrl}/`,
        });
        const extra = extractJsSearchCandidates(sRes.body);
        if (extra.length > 0) {
          jsDiscovered.push(...extra);
          trace.push(`已解析前端搜索脚本 (${sUrl.split('/').pop()?.split('?')[0]})，发现 ${extra.length} 条搜索候选`);
        }
      } catch {
        // best-effort script sniffing
      }
    }
  }

  const baseCandidates = buildSearchCandidates(profile, options?.html);
  const seenKeys = new Set<string>();
  const candidates: SearchCandidate[] = [];
  for (const c of [...jsDiscovered, ...baseCandidates]) {
    const k = `${c.method}:${c.template}`;
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    candidates.push(c);
  }
  const cappedCandidates = candidates.slice(0, options?.maxCandidates ?? 8);
  const probeKeywords = pickProbeKeywords(profile);
  const probeQuery = probeKeywords[0] || (profile.language === 'en' ? 'Love' : '爱');
  const samplePattern = inferDetailUrlPatternFromSamples(profile.sampleItems, profile.mainUrl);
  const slugDetailPattern =
    profile.searchConfig?.slugDetailPattern ||
    inferSlugDetailPatternFromSamples(profile.sampleItems, profile.mainUrl, options?.html);

  const homeTitle = options?.html ? extractHtmlTitle(options.html) : '';
  const homeItemUrls = new Set(
    profile.sampleItems.map((it) => it.url.replace(/\/+$/, '').toLowerCase()).filter(Boolean)
  );
  let captchaBlockedAny = false;
  let bestPartial: {
    candidate: SearchCandidate;
    parsed: ParsedSearchResult;
  } | null = null;

  for (const candidate of cappedCandidates) {
    if (Date.now() > deadline) {
      trace.push('搜索规则探测已达限时，停止继续轮询');
      break;
    }
    const effectiveQuery =
      candidate.method === 'GET' && /^\/(?:vodsearch|vsearch|search|so)\/\{query\}$/i.test(candidate.template)
        ? probeQuery.toLowerCase().replace(/[\s.:;=+]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
        : probeQuery;
    const targetUrl =
      candidate.method === 'POST'
        ? buildEncodedSearchUrl(candidate.template, '', profile.mainUrl).split('?')[0]
        : buildEncodedSearchUrl(candidate.template, effectiveQuery, profile.mainUrl);

    try {
      const remaining = Math.max(1200, Math.min(timeoutMs, deadline - Date.now()));
      const rawRes = await Promise.race([
        fetcher(targetUrl, {
          method: candidate.method,
          body:
            candidate.method === 'POST'
              ? {
                  [candidate.paramName || 'wd']: probeQuery,
                  ...(candidate.paramName && candidate.paramName !== 'wd' ? {} : { wd: probeQuery, searchword: probeQuery, keyword: probeQuery, q: probeQuery }),
                }
              : undefined,
          timeoutMs: remaining,
          acceptJson: candidate.kind === 'json',
          referer: `${profile.mainUrl}/`,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('timeout')), remaining + 300)
        ),
      ]);
      const res = await retryProxySearchWithMathCaptcha(
        rawRes,
        targetUrl,
        profile.mainUrl,
        fetcher,
        remaining
      );

      const parsed = parseSearchResponse(
        res.body,
        res.finalUrl || targetUrl,
        profile.mainUrl,
        probeQuery,
        profile.selectors,
        samplePattern
      );

      if (parsed.items.length === 0 && isSearchCaptchaPage(res.body)) {
        captchaBlockedAny = true;
        continue;
      }

      if (isHomepageEchoResponse(res.body, res.finalUrl || targetUrl, parsed, probeQuery, homeTitle, homeItemUrls)) {
        continue;
      }

      if (parsed.directMatchCount > 0) {
        trace.push(
          `搜索实测通过：${candidate.label} (${candidate.template})，关键词「${probeQuery}」命中 ${parsed.directMatchCount}/${parsed.items.length} 条`
        );
        const detailPattern = parsed.detailUrlPattern || samplePattern;
        const isProxyHit =
          /proxy\.php/i.test(candidate.template) || Boolean(detailPattern?.includes('{source}'));
        const apiEndpoint =
          candidate.template.includes('api.php/provide/vod') || /proxy\.php/i.test(candidate.template)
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
            slugDetailPattern,
            mode: isProxyHit ? 'proxy-api' : 'standard',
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

  // Zero-CAPTCHA fallback 1: Direct Pinyin / Slug Detail URL Resolution (e.g. /video/{slug}.html)
  if (slugDetailPattern && Date.now() < deadline) {
    const slugQuery =
      profile.sampleItems[0]?.title?.trim() || probeQuery;
    const slugItems = await probeDirectSlugSearch(
      slugDetailPattern,
      slugQuery,
      profile.mainUrl,
      fetcher,
      Math.min(timeoutMs, Math.max(1200, deadline - Date.now()))
    );
    const slugMatches = slugItems.filter((i) => matchesSearchQuery(i.title, slugQuery)).length;
    if (slugMatches > 0 || slugItems.length > 0) {
      trace.push(
        `已自动绕过搜索验证码：启用拼音/别名直达详情页 (${slugDetailPattern})，实测「${slugQuery}」命中 ${slugItems.length} 条`
      );
      return {
        searchUrlTemplate: slugDetailPattern,
        apiEndpoint: profile.apiEndpoint,
        searchConfig: {
          method: 'GET',
          responseType: 'html',
          verified: true,
          verifiedQuery: slugQuery,
          verifiedCount: Math.max(1, slugMatches),
          detailUrlPattern: samplePattern,
          slugDetailPattern,
          mode: 'slug-direct',
          fallbackTemplates: candidates
            .map((c) => c.template)
            .filter((t) => t !== slugDetailPattern)
            .slice(0, 6),
        },
        trace,
      };
    }
  }

  // Zero-CAPTCHA fallback 2: Site RSS Feed Search (/rss.xml)
  if (captchaBlockedAny && Date.now() < deadline) {
    const rssRes = await probeRssFeedSearch(probeQuery, profile.mainUrl, fetcher, Math.min(timeoutMs, Math.max(1200, deadline - Date.now())));
    if (rssRes.items.length > 0) {
      trace.push(
        `已通过免验证码 RSS 订阅源 (${rssRes.feedPath}) 命中「${probeQuery}」共 ${rssRes.items.length} 条`
      );
      return {
        searchUrlTemplate: rssRes.feedPath,
        apiEndpoint: profile.apiEndpoint,
        searchConfig: {
          method: 'GET',
          responseType: 'html',
          verified: true,
          verifiedQuery: probeQuery,
          verifiedCount: rssRes.items.length,
          detailUrlPattern: samplePattern,
          slugDetailPattern,
          rssFeedPath: rssRes.feedPath,
          mode: 'rss',
          fallbackTemplates: candidates.map((c) => c.template).slice(0, 6),
        },
        trace,
      };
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
        slugDetailPattern,
        fallbackTemplates: candidates
          .map((c) => c.template)
          .filter((t) => t !== bestPartial!.candidate.template)
          .slice(0, 6),
      },
      trace,
    };
  }

  // Universal fallback: if no site-wide search endpoint matched and the root URL is a
  // sub-path SSR/SPA directory (e.g. a shared folder link), keep the exact path as a searchable catalog.
  if (shouldSearchPageCatalog(profile.homePageUrl, profile.mainUrl)) {
    const pageUrl = profile.homePageUrl || profile.mainUrl;
    const htmlSource = options?.html || '';
    const catalog = htmlSource
      ? extractHydratedCatalogFromHtml(htmlSource, pageUrl)
      : { items: [], sourceKind: null, hasEmbeddedVideoFile: false };
    if (catalog.items.length > 0) {
      let tpl = pageUrl;
      try {
        const u = new URL(pageUrl);
        tpl = `${u.pathname || '/'}${u.search}`;
      } catch {
        // keep pageUrl
      }
      const totalHint =
        catalog.totalCount && catalog.totalCount > catalog.items.length
          ? `（原目录共约 ${catalog.totalCount} 条）`
          : '';
      trace.push(
        `未探测到站内搜索接口，已切换为通用页面目录检索：从当前页解析出 ${catalog.items.length} 条条目${totalHint}，支持本地关键词筛选或输入「全部」浏览`
      );
      return {
        searchUrlTemplate: tpl,
        apiEndpoint: profile.apiEndpoint,
        searchConfig: {
          method: 'GET',
          responseType: 'json',
          verified: true,
          verifiedCount: catalog.items.length,
          detailUrlPattern: samplePattern,
          slugDetailPattern,
          mode: 'page-catalog',
          fallbackTemplates: candidates.map((c) => c.template).slice(0, 6),
        },
        trace,
      };
    }
  }

  trace.push(
    captchaBlockedAny
      ? '检测到该站搜索页开启了验证码，已内置拼音直达详情页、RSS 订阅源与多级兜底链'
      : '搜索接口在线实测未命中，已保留多级搜索兜底链（GET / POST / MacCMS JSON / 联想接口）'
  );
  return {
    searchUrlTemplate: slugDetailPattern && captchaBlockedAny ? slugDetailPattern : profile.searchUrlTemplate,
    apiEndpoint: profile.apiEndpoint,
    searchConfig: {
      method: profile.searchConfig?.method || 'GET',
      paramName: profile.searchConfig?.paramName,
      listItemSelector: profile.searchConfig?.listItemSelector,
      responseType: profile.searchConfig?.responseType || 'html',
      verified: false,
      detailUrlPattern: samplePattern,
      slugDetailPattern,
      mode: slugDetailPattern && captchaBlockedAny ? 'slug-direct' : 'standard',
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
  options?: {
    maxCandidates?: number;
    timeoutMs?: number;
    primaryTimeoutMs?: number;
    totalTimeoutMs?: number;
  }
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

  const isLocked = Boolean(profile.searchTemplateLocked && profile.searchUrlTemplate?.trim());
  const candidates = buildSearchCandidates(profile).slice(0, isLocked ? 1 : (options?.maxCandidates ?? 9));
  const samplePattern =
    profile.searchConfig?.detailUrlPattern ||
    inferDetailUrlPatternFromSamples(profile.sampleItems, profile.mainUrl);
  const slugDetailPattern =
    profile.searchConfig?.slugDetailPattern ||
    (profile.searchUrlTemplate.includes('{slug}') ? profile.searchUrlTemplate : undefined) ||
    inferSlugDetailPatternFromSamples(profile.sampleItems, profile.mainUrl);
  const isProxySite =
    profile.searchConfig?.mode === 'proxy-api' ||
    /proxy\.php/i.test(profile.searchUrlTemplate || '') ||
    /proxy\.php/i.test(profile.apiEndpoint || '');
  const timeoutMs = options?.timeoutMs ?? (isProxySite ? 10000 : 6000);
  const primaryTimeoutMs = Math.max(timeoutMs, options?.primaryTimeoutMs ?? timeoutMs);
  const deadline = Date.now() + (options?.totalTimeoutMs ?? (isProxySite ? 20000 : 15000));
  let timedOut = false;
  let primaryCaptchaDetected = false;
  let htmlCaptchaDetected = false;
  let htmlRespondedOk = false;

  const tryPageCatalogSearch = async (reasonPrefix: string): Promise<LiveSearchTestResult | null> => {
    const targetPageUrl = profile.homePageUrl || profile.mainUrl;
    if (!targetPageUrl) return null;
    try {
      const remaining = Math.max(2000, Math.min(timeoutMs + 3000, deadline - Date.now()));
      const res = await fetcher(targetPageUrl, {
        method: 'GET',
        timeoutMs: remaining,
        referer: `${profile.mainUrl}/`,
      });
      const catalog = extractHydratedCatalogFromHtml(res.body, res.finalUrl || targetPageUrl);
      if (catalog.items.length === 0) return null;

      const browseAll = isBrowseAllCatalogQuery(query);
      const matched = filterHydratedCatalogItems(catalog.items, query, 100);
      const directMatchCount = browseAll ? matched.length : matched.length;
      const itemsToShow = matched.length > 0 ? matched : catalog.items.slice(0, 60);

      let tpl = targetPageUrl;
      try {
        const u = new URL(res.finalUrl || targetPageUrl);
        tpl = `${u.pathname || '/'}${u.search}`;
      } catch {
        // keep full URL
      }

      const countNote =
        catalog.totalCount && catalog.totalCount > catalog.items.length
          ? `（原目录共约 ${catalog.totalCount} 条，当前页索引前 ${catalog.items.length} 条）`
          : `（当前页共 ${catalog.items.length} 条）`;
      const previewNote = catalog.previewLimitSeconds
        ? `；原页标注未登录试看上限约 ${catalog.previewLimitSeconds} 秒`
        : '';

      trace.push(
        matched.length > 0
          ? `${reasonPrefix}：${browseAll ? '已展开当前页全部目录条目' : `关键词「${query}」本地筛选命中 ${matched.length} 条`}${countNote}${previewNote}`
          : `${reasonPrefix}：未在当前页匹配到「${query}」${countNote}，已展示当前页前 ${itemsToShow.length} 条供浏览${previewNote}`
      );

      return {
        query,
        items: itemsToShow,
        usedTemplate: tpl,
        usedMethod: 'GET',
        responseType: 'json',
        detailUrlPattern: samplePattern,
        directMatchCount,
        catalogMode: true,
        catalogTotalParsed: catalog.items.length,
        ...(catalog.totalCount ? { catalogTotalCount: catalog.totalCount } : {}),
        ...(catalog.previewLimitSeconds ? { previewLimitSeconds: catalog.previewLimitSeconds } : {}),
        discoveredConfig: {
          method: 'GET',
          responseType: 'json',
          verified: true,
          verifiedQuery: query,
          verifiedCount: directMatchCount,
          detailUrlPattern: samplePattern,
          slugDetailPattern,
          mode: 'page-catalog',
          fallbackTemplates: candidates.map((c) => c.template).slice(0, 6),
        },
        trace,
      };
    } catch {
      return null;
    }
  };

  // Priority path: sites already identified as SSR/SPA page-catalog directories skip dead /search probes
  if (
    profile.searchConfig?.mode === 'page-catalog' &&
    (!isLocked || !profile.searchUrlTemplate.includes('{query}'))
  ) {
    const catalogResult = await tryPageCatalogSearch('通用页面目录检索');
    if (catalogResult) return catalogResult;
  }

  // Priority path: if site is already configured for direct pinyin/slug detail search, run it immediately
  if (
    slugDetailPattern &&
    (!isLocked || profile.searchUrlTemplate.includes('{slug}')) &&
    (profile.searchConfig?.mode === 'slug-direct' || profile.searchUrlTemplate.includes('{slug}'))
  ) {
    const slugItems = await probeDirectSlugSearch(
      slugDetailPattern,
      query,
      profile.mainUrl,
      fetcher,
      Math.min(timeoutMs, Math.max(1500, deadline - Date.now()))
    );
    const rssRes =
      Date.now() < deadline
        ? await probeRssFeedSearch(query, profile.mainUrl, fetcher, Math.min(timeoutMs, 4500))
        : { items: [], feedPath: '/rss.xml' };
    const merged: SampleVideoItem[] = [];
    const seen = new Set<string>();
    for (const item of [...slugItems, ...rssRes.items]) {
      const k = item.url.replace(/\/+$/, '');
      if (!seen.has(k)) {
        seen.add(k);
        merged.push(item);
      }
    }
    if (merged.length > 0) {
      const directMatchCount = merged.filter(
        (i) => matchesSearchQuery(i.title, query) || urlMatchesDetailQuery(i.url, query)
      ).length;
      trace.push(
        `免验证码拼音/别名直达详情页 (${slugDetailPattern}) 命中 ${merged.length} 条结果`
      );
      return {
        query,
        items: merged,
        usedTemplate: slugDetailPattern,
        usedMethod: 'GET',
        responseType: 'html',
        detailUrlPattern: samplePattern,
        directMatchCount: Math.max(1, directMatchCount),
        discoveredConfig: {
          method: 'GET',
          responseType: 'html',
          verified: true,
          verifiedQuery: query,
          verifiedCount: Math.max(1, directMatchCount),
          detailUrlPattern: samplePattern,
          slugDetailPattern,
          mode: 'slug-direct',
          fallbackTemplates: candidates
            .map((c) => c.template)
            .filter((t) => t !== slugDetailPattern)
            .slice(0, 6),
        },
        trace,
      };
    }
  }

  let loginRequiredDetected = false;
  let detectedLoginUrl: string | undefined;

  let bestFallback: {
    candidate: SearchCandidate;
    parsed: ParsedSearchResult;
  } | null = null;

  for (const [candidateIdx, candidate] of candidates.entries()) {
    if (candidate.template.includes('{slug}')) continue;
    if (Date.now() >= deadline) {
      timedOut = true;
      trace.push('搜片已达到总体超时上限，已自动停止避免状态卡死');
      break;
    }
    const targetUrl =
      candidate.method === 'POST'
        ? buildEncodedSearchUrl(candidate.template, '', profile.mainUrl).split('?')[0]
        : buildEncodedSearchUrl(candidate.template, query, profile.mainUrl);

    try {
      const isPrimaryVerified =
        candidateIdx === 0 &&
        candidate.source === 'current' &&
        Boolean(profile.searchConfig?.verified);
      const baseBudget = isPrimaryVerified ? primaryTimeoutMs : timeoutMs;
      const reqTimeout = Math.max(1200, Math.min(baseBudget, deadline - Date.now()));
      const raceGraceMs = reqTimeout >= 2000 ? 3000 : 400;
      const rawRes = await Promise.race([
        fetcher(targetUrl, {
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
          timeoutMs: reqTimeout,
          acceptJson: candidate.kind === 'json',
          referer: `${profile.mainUrl}/`,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('请求超时')), reqTimeout + raceGraceMs)
        ),
      ]);
      const res = await retryProxySearchWithMathCaptcha(
        rawRes,
        targetUrl,
        profile.mainUrl,
        fetcher,
        reqTimeout
      );
      if (res.solvedCaptcha) {
        trace.push(`${candidate.label} 自动完成算术验证码并重试成功`);
      }

      const parsed = parseSearchResponse(
        res.body,
        res.finalUrl || targetUrl,
        profile.mainUrl,
        query,
        profile.selectors,
        samplePattern
      );

      if (parsed.items.length === 0 && isSearchCaptchaPage(res.body)) {
        const isCfChallenge =
          /checking (?:your )?browser|just a moment|performing security verification|verify you are human|__?cf_chl_opt|cf-turnstile|cf-browser-verification/i.test(
            res.body
          );
        if (candidate.kind !== 'json') {
          htmlCaptchaDetected = true;
          if (candidateIdx === 0 && candidate.source === 'current') {
            primaryCaptchaDetected = true;
          }
        } else if (candidateIdx === 0 && candidate.source === 'current') {
          primaryCaptchaDetected = true;
        }
        trace.push(
          isCfChallenge
            ? `${candidate.label} 检测到 Cloudflare 自动检测/验证（Checking Browser），可点下方按钮用内置浏览器直接查看并抓回结果`
            : `${candidate.label} 触发搜索验证码，跳过`
        );
        if (isPrimaryVerified && isCfChallenge) {
          break;
        }
        continue;
      }

      if (
        parsed.items.length === 0 &&
        isSearchLoginRequired(res.body, res.finalUrl || targetUrl, res.status)
      ) {
        loginRequiredDetected = true;
        detectedLoginUrl =
          detectedLoginUrl ||
          extractLoginUrlFromResponse(res.body, res.finalUrl || targetUrl, profile.mainUrl) ||
          targetUrl;
        trace.push(`${candidate.label} 需要登录账号后才能搜索，请使用内置浏览器登录或粘贴登录态 Cookie`);
        if (candidateIdx === 0 && candidate.source === 'current') {
          break;
        }
        continue;
      }

      if (candidate.kind !== 'json') {
        htmlRespondedOk = true;
      }

      const liveHomeUrls = new Set(
        profile.sampleItems.map((it) => it.url.replace(/\/+$/, '').toLowerCase()).filter(Boolean)
      );
      if (isHomepageEchoResponse(res.body, res.finalUrl || targetUrl, parsed, query, '', liveHomeUrls)) {
        trace.push(`${candidate.label} 忽略搜索参数并返回首页内容，已排除`);
        continue;
      }

      if (parsed.directMatchCount > 0) {
        trace.push(`命中 ${candidate.label} (${candidate.template})：精确匹配 ${parsed.directMatchCount} 条`);
        const resolvedDetailPattern = parsed.detailUrlPattern || samplePattern;
        const isProxyHit =
          /proxy\.php/i.test(candidate.template) || Boolean(resolvedDetailPattern?.includes('{source}'));
        const discoveredConfig: SearchRuleConfig = {
          method: candidate.method,
          paramName: candidate.paramName,
          listItemSelector: parsed.matchedSelector,
          responseType: parsed.responseType,
          verified: true,
          verifiedQuery: query,
          verifiedCount: parsed.directMatchCount,
          detailUrlPattern: resolvedDetailPattern,
          slugDetailPattern,
          mode: isProxyHit ? 'proxy-api' : 'standard',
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
          detailUrlPattern: resolvedDetailPattern,
          directMatchCount: parsed.directMatchCount,
          discoveredConfig,
          discoveredApiEndpoint:
            candidate.template.includes('api.php/provide/vod') || /proxy\.php/i.test(candidate.template)
              ? candidate.template.split('?')[0]
              : undefined,
          trace,
        };
      }

      const finalUrlForCheck = res.finalUrl || targetUrl;
      const isBareRoot = isRootOnlyUrl(finalUrlForCheck) && !hasExplicitSearchQueryParam(finalUrlForCheck);
      if (parsed.items.length > 0 && !isBareRoot) {
        trace.push(`${candidate.label} 返回 ${parsed.items.length} 条，但标题未直接包含「${query}」`);
        if (!bestFallback) bestFallback = { candidate, parsed };
      } else {
        trace.push(`${candidate.label} 无结果`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '请求失败';
      const isLoginErr = /\b401\b|unauthorized|需要登录|请先登录|login\s*required/i.test(msg);
      if (isLoginErr) {
        loginRequiredDetected = true;
        detectedLoginUrl = detectedLoginUrl || targetUrl;
      }
      const isAntiBotErr = /cloudflare|人机验证|反爬|cf_clearance|403|503|turnstile/i.test(msg);
      if (isAntiBotErr) {
        if (candidateIdx === 0 && candidate.source === 'current') {
          primaryCaptchaDetected = true;
        } else if (candidate.kind !== 'json') {
          htmlCaptchaDetected = true;
        }
      }
      trace.push(`${candidate.label} 跳过 (${msg.slice(0, 80)})`);
      if (
        (isAntiBotErr || isLoginErr) &&
        candidateIdx === 0 &&
        candidate.source === 'current' &&
        (Boolean(profile.searchConfig?.verified) || isLoginErr)
      ) {
        break;
      }
    }
  }

  // Only flag captchaDetected when the primary directory or an HTML directory hit anti-bot
  // and no HTML directory responded cleanly (avoids secondary REST JSON 403 false alarms).
  const captchaDetected = Boolean(
    primaryCaptchaDetected || (htmlCaptchaDetected && !htmlRespondedOk)
  );
  const primaryVerifiedCaptchaBlocked = Boolean(
    primaryCaptchaDetected &&
      candidates[0]?.source === 'current' &&
      profile.searchConfig?.verified &&
      trace.length === 1
  );

  // Zero-CAPTCHA fallback: Direct Pinyin / Slug Detail URL + RSS Feed (skipped when search directory is locked or requires login)
  const effectiveSlugPattern = slugDetailPattern || '/video/{slug}.html';
  const remainingForBypass = deadline - Date.now();
  const slugItems =
    !isLocked && !timedOut && !primaryVerifiedCaptchaBlocked && !loginRequiredDetected && remainingForBypass > 1500
      ? await Promise.race([
          probeDirectSlugSearch(
            effectiveSlugPattern,
            query,
            profile.mainUrl,
            fetcher,
            Math.min(timeoutMs, remainingForBypass)
          ),
          new Promise<SampleVideoItem[]>((resolve) =>
            setTimeout(() => resolve([]), Math.min(timeoutMs, remainingForBypass))
          ),
        ])
      : [];
  const remainingForRss = deadline - Date.now();
  const rssRes =
    !isLocked && !timedOut && !primaryVerifiedCaptchaBlocked && !loginRequiredDetected && remainingForRss > 1200
      ? await Promise.race([
          probeRssFeedSearch(query, profile.mainUrl, fetcher, Math.min(timeoutMs, 4500, remainingForRss)),
          new Promise<{ items: SampleVideoItem[]; feedPath: string }>((resolve) =>
            setTimeout(() => resolve({ items: [], feedPath: '/rss.xml' }), Math.min(timeoutMs, remainingForRss))
          ),
        ])
      : { items: [], feedPath: '/rss.xml' };
  const bypassMerged: SampleVideoItem[] = [];
  const bypassSeen = new Set<string>();
  for (const item of [...slugItems, ...rssRes.items]) {
    const k = item.url.replace(/\/+$/, '');
    if (!bypassSeen.has(k)) {
      bypassSeen.add(k);
      bypassMerged.push(item);
    }
  }
  if (bypassMerged.length > 0) {
    const usedSlug = slugItems.length > 0;
    const usedTemplate = usedSlug ? effectiveSlugPattern : rssRes.feedPath;
    const directMatchCount = bypassMerged.filter(
      (i) => matchesSearchQuery(i.title, query) || urlMatchesDetailQuery(i.url, query)
    ).length;
    trace.push(
      usedSlug
        ? `已绕过搜索验证码：通过拼音/别名直达详情页 (${effectiveSlugPattern}) 命中 ${bypassMerged.length} 条`
        : `已通过免验证码 RSS 订阅源 (${rssRes.feedPath}) 命中 ${bypassMerged.length} 条`
    );
    return {
      query,
      items: bypassMerged,
      usedTemplate,
      usedMethod: 'GET',
      responseType: 'html',
      detailUrlPattern: samplePattern,
      directMatchCount: Math.max(1, directMatchCount),
      discoveredConfig: {
        method: 'GET',
        responseType: 'html',
        verified: true,
        verifiedQuery: query,
        verifiedCount: Math.max(1, directMatchCount),
        detailUrlPattern: samplePattern,
        slugDetailPattern: usedSlug ? effectiveSlugPattern : slugDetailPattern,
        rssFeedPath: rssRes.items.length > 0 ? rssRes.feedPath : undefined,
        mode: usedSlug ? 'slug-direct' : 'rss',
        fallbackTemplates: candidates.map((c) => c.template).slice(0, 6),
      },
      trace,
    };
  }

  // Universal SSR/hydration page-catalog fallback for sub-path SPA / share-directory URLs
  // when normal site-wide search probes returned 0 direct hits and no login wall blocked us.
  if (
    !isLocked &&
    !loginRequiredDetected &&
    !timedOut &&
    shouldSearchPageCatalog(profile.homePageUrl, profile.mainUrl) &&
    deadline - Date.now() > 1500
  ) {
    const catalogFallback = await tryPageCatalogSearch('已自动回退到当前页面目录检索');
    if (catalogFallback) return catalogFallback;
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
    ...(captchaDetected ? { captchaDetected: true } : {}),
    ...(loginRequiredDetected
      ? { loginRequired: true, ...(detectedLoginUrl ? { loginUrl: detectedLoginUrl } : {}) }
      : {}),
    trace,
  };
}

/**
 * Deeply sniffs candidate search directories from the live site (homepage HTML forms,
 * navigation search links, inline & external theme scripts, plus CMS/universal presets)
 * and verifies them in concurrent batches against a real movie/TV title so the user can
 * inspect and switch to a working search directory in one click.
 */
export async function sniffAndVerifySearchDirectories(
  profile: ExtractedSiteProfile,
  rawQuery: string | undefined,
  fetcher: GenericSearchFetcher,
  options?: {
    html?: string;
    maxCandidates?: number;
    concurrency?: number;
    timeoutMs?: number;
    totalTimeoutMs?: number;
    stopAfterVerifiedCount?: number;
  }
): Promise<SniffSearchDirectoriesResult> {
  const trace: string[] = [];
  const trimmedInput = (rawQuery || '').trim();
  const autoKeywords = pickProbeKeywords(profile);
  const query = trimmedInput || autoKeywords[0] || (profile.language === 'en' ? 'Love' : '爱');
  const queryAutoPicked = !trimmedInput;

  const isProxySite =
    profile.searchConfig?.mode === 'proxy-api' ||
    /proxy\.php/i.test(profile.searchUrlTemplate || '') ||
    /proxy\.php/i.test(profile.apiEndpoint || '');
  const totalBudgetMs = options?.totalTimeoutMs ?? (isProxySite ? 22000 : 16000);
  const deadline = Date.now() + totalBudgetMs;

  if (queryAutoPicked) {
    trace.push(`未手动输入片名，已自动选取本站关键词「${query}」进行搜索目录验证`);
  }

  let liveHtml = options?.html || '';
  let autoCookie = profile.searchConfig?.autoCookie || '';
  const extraScriptCandidates: SearchCandidate[] = [];

  // Step 1: Fetch homepage HTML (if not provided) so we can sniff real <form>, <a>, and <script> search directories
  const hasKnownTemplate =
    Boolean(profile.searchUrlTemplate?.includes('{query}')) &&
    !profile.searchUrlTemplate.includes('{slug}');
  const homeFetchUrl =
    profile.homePageUrl && /^https?:\/\//i.test(profile.homePageUrl.trim())
      ? profile.homePageUrl.trim()
      : profile.mainUrl;
  if (!liveHtml && Date.now() < deadline) {
    try {
      const homeCap = hasKnownTemplate ? 3500 : 5500;
      const homeTimeout = Math.min(options?.timeoutMs ?? homeCap, homeCap, Math.max(1500, deadline - Date.now()));
      const homeRes = await Promise.race([
        fetcher(homeFetchUrl, {
          method: 'GET',
          timeoutMs: homeTimeout,
          referer: `${profile.mainUrl}/`,
          cookie: autoCookie || undefined,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('首页抓取超时')), homeTimeout + 400)
        ),
      ]);
      if (homeRes.body && homeRes.body.length > 100) {
        const discoveredCookie = extractJsCookieGate(homeRes.body);
        if (discoveredCookie) {
          autoCookie = discoveredCookie;
          trace.push(`检测到网页前端访问门禁，已自动获取免密 Cookie (${discoveredCookie}) 并重试`);
          const unlocked = await fetcher(homeFetchUrl, {
            method: 'GET',
            timeoutMs: Math.min(options?.timeoutMs ?? 5500, 5500),
            referer: `${profile.mainUrl}/`,
            cookie: autoCookie,
          });
          liveHtml = unlocked.body || homeRes.body;
        } else {
          liveHtml = homeRes.body;
        }
        trace.push(`已抓取首页源码 (${homeFetchUrl}) 用于嗅探搜索表单、链接和脚本目录`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '首页抓取失败';
      trace.push(`首页嗅探跳过（${msg.slice(0, 48)}），将直接使用已知搜索目录队列探测`);
    }
  } else if (liveHtml) {
    const discoveredCookie = extractJsCookieGate(liveHtml);
    if (discoveredCookie) autoCookie = discoveredCookie;
  }

  // Step 2: Inspect external same-origin theme/search JS bundles (up to 2) for hidden JS search routes
  if (liveHtml && Date.now() < deadline - 2000) {
    const htmlSniff = sniffSearchCandidatesFromHtml(liveHtml, profile.mainUrl);
    if (htmlSniff.candidates.length > 0) {
      trace.push(`从页面表单/链接/脚本中嗅探到 ${htmlSniff.candidates.length} 个候选搜索目录`);
    }
    if (htmlSniff.scriptUrls.length > 0) {
      const scriptTimeout = Math.min(3500, Math.max(1200, deadline - Date.now() - 1500));
      const scriptResults = await Promise.race([
        Promise.allSettled(
          htmlSniff.scriptUrls.map((scriptUrl) =>
            fetcher(scriptUrl, {
              method: 'GET',
              timeoutMs: scriptTimeout,
              referer: `${profile.mainUrl}/`,
              cookie: autoCookie || undefined,
            })
          )
        ),
        new Promise<PromiseSettledResult<Awaited<ReturnType<GenericSearchFetcher>>>[]>((resolve) =>
          setTimeout(() => resolve([]), scriptTimeout + 300)
        ),
      ]);
      for (const settled of scriptResults) {
        if (settled.status !== 'fulfilled' || !settled.value.body) continue;
        const jsDirectCandidates = extractJsSearchCandidates(settled.value.body);
        for (const cand of jsDirectCandidates) {
          extraScriptCandidates.push(cand);
        }
        const jsTemplates = extractInlineSearchTemplates(settled.value.body);
        for (const tpl of jsTemplates) {
          const isJsonTpl = /api\.php\/provide\/vod|ajax\/suggest|\/api\//i.test(tpl);
          extraScriptCandidates.push({
            template: tpl,
            method: 'GET',
            kind: isJsonTpl ? 'json' : 'html',
            label: '外链 JS 脚本嗅探目录',
            source: 'script',
          });
        }
      }
      if (extraScriptCandidates.length > 0) {
        trace.push(`从外链 JS 脚本中额外嗅探到 ${extraScriptCandidates.length} 个搜索目录`);
      }
    }
  }

  const maxCandidates = Math.max(4, Math.min(options?.maxCandidates ?? 15, 24));
  const concurrency = Math.max(1, Math.min(options?.concurrency ?? 3, 5));
  const timeoutMs = options?.timeoutMs ?? (isProxySite ? 9500 : 5000);
  const stopAfterVerifiedCount = Math.max(1, options?.stopAfterVerifiedCount ?? 3);

  const allCandidates = buildSearchCandidates(profile, liveHtml || undefined, extraScriptCandidates)
    .filter((c) => !c.template.includes('{slug}'));
  const queue = allCandidates.slice(0, maxCandidates);
  const samplePattern =
    profile.searchConfig?.detailUrlPattern ||
    inferDetailUrlPatternFromSamples(profile.sampleItems, profile.mainUrl);
  const slugDetailPattern =
    profile.searchConfig?.slugDetailPattern ||
    inferSlugDetailPatternFromSamples(profile.sampleItems, profile.mainUrl, liveHtml || undefined);

  const homeTitle = liveHtml ? extractHtmlTitle(liveHtml) : '';
  const homeItemUrls = new Set(
    profile.sampleItems.map((it) => it.url.replace(/\/+$/, '').toLowerCase()).filter(Boolean)
  );

  const attempts: SearchDirectoryProbeAttempt[] = [];
  let verifiedCount = 0;

  const probeOne = async (
    candidate: SearchCandidate,
    probeTimeoutMs: number
  ): Promise<SearchDirectoryProbeAttempt> => {
    const start = Date.now();
    const targetUrl =
      candidate.method === 'POST'
        ? buildEncodedSearchUrl(candidate.template, '', profile.mainUrl).split('?')[0]
        : buildEncodedSearchUrl(candidate.template, query, profile.mainUrl);

    try {
      const postBody =
        candidate.method === 'POST'
          ? candidate.kind === 'json'
            ? { [candidate.paramName || 'q']: query }
            : {
                [candidate.paramName || 'wd']: query,
                wd: query,
                searchword: query,
                keyword: query,
                q: query,
              }
          : undefined;
      const rawRes = await Promise.race([
        fetcher(targetUrl, {
          method: candidate.method,
          body: postBody,
          timeoutMs: probeTimeoutMs,
          acceptJson: candidate.kind === 'json',
          referer: `${profile.mainUrl}/`,
          cookie: autoCookie || undefined,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('探测请求超时')), probeTimeoutMs + 400)
        ),
      ]);
      const res = await retryProxySearchWithMathCaptcha(
        rawRes,
        targetUrl,
        profile.mainUrl,
        fetcher,
        probeTimeoutMs,
        autoCookie || undefined
      );

      const parsed = parseSearchResponse(
        res.body,
        res.finalUrl || targetUrl,
        profile.mainUrl,
        query,
        profile.selectors,
        samplePattern
      );
      const captchaBlocked = parsed.items.length === 0 && isSearchCaptchaPage(res.body);
      if (captchaBlocked) {
        const isCfChallenge =
          /checking (?:your )?browser|just a moment|please wait while we validate your connection|performing security verification|verify you are human|__?cf_chl_opt|cf-turnstile|cf-browser-verification/i.test(
            res.body
          );
        return {
          template: candidate.template,
          method: candidate.method,
          paramName: candidate.paramName,
          kind: candidate.kind,
          source: candidate.source || 'universal',
          label: candidate.label,
          status: 'failed',
          directMatchCount: 0,
          totalCount: 0,
          responseType: 'html',
          sampleItems: [],
          captchaBlocked: true,
          reason: isCfChallenge
            ? '检测到 Cloudflare 人机验证，请先在内置浏览器完成验证并同步 Cookie/UA（或导出插件后由 CloudStream 内置 CloudflareKiller 自动处理）'
            : '该网页目录触发搜索验证码，无法免验证直搜（已自动探测拼音直达与免验证方案）',
          durationMs: Date.now() - start,
        };
      }
      const durationMs = Date.now() - start;
      const homepageEcho = isHomepageEchoResponse(
        res.body,
        res.finalUrl || targetUrl,
        parsed,
        query,
        homeTitle,
        homeItemUrls
      );
      if (homepageEcho) {
        return {
          template: candidate.template,
          method: candidate.method,
          paramName: candidate.paramName,
          kind: candidate.kind,
          source: candidate.source || 'universal',
          label: candidate.label,
          status: 'empty',
          directMatchCount: 0,
          totalCount: 0,
          responseType: parsed.responseType,
          sampleItems: [],
          reason: '该目录忽略了搜索参数并返回首页内容，已自动排除',
          durationMs,
        };
      }
      const redirectedToRoot = isRootOnlyUrl(res.finalUrl || targetUrl) && !isRootOnlyUrl(targetUrl);
      const detailUrlPattern = parsed.detailUrlPattern || samplePattern;
      const isProxyHit =
        /proxy\.php/i.test(candidate.template) || Boolean(detailUrlPattern?.includes('{source}'));
      const discoveredApiEndpoint =
        candidate.template.includes('api.php/provide/vod') || /proxy\.php/i.test(candidate.template)
          ? candidate.template.split('?')[0]
          : undefined;

      if (parsed.directMatchCount > 0) {
        const discoveredConfig: SearchRuleConfig = {
          method: candidate.method,
          paramName: candidate.paramName,
          listItemSelector: parsed.matchedSelector,
          responseType: parsed.responseType,
          verified: true,
          verifiedQuery: query,
          verifiedCount: parsed.directMatchCount,
          detailUrlPattern,
          slugDetailPattern,
          autoCookie: autoCookie || undefined,
          mode: isProxyHit ? 'proxy-api' : 'standard',
          fallbackTemplates: queue
            .map((c) => c.template)
            .filter((t) => t !== candidate.template)
            .slice(0, 6),
        };
        return {
          template: candidate.template,
          method: candidate.method,
          paramName: candidate.paramName,
          kind: candidate.kind,
          source: candidate.source || 'universal',
          label: candidate.label,
          status: 'verified',
          directMatchCount: parsed.directMatchCount,
          totalCount: parsed.items.length,
          matchedSelector: parsed.matchedSelector,
          detailUrlPattern,
          responseType: parsed.responseType,
          sampleItems: parsed.items.slice(0, 5),
          discoveredConfig,
          discoveredApiEndpoint,
          durationMs,
        };
      }

      if (parsed.items.length > 0 && !redirectedToRoot && !isRootOnlyUrl(res.finalUrl || targetUrl)) {
        const discoveredConfig: SearchRuleConfig = {
          method: candidate.method,
          paramName: candidate.paramName,
          listItemSelector: parsed.matchedSelector,
          responseType: parsed.responseType,
          verified: false,
          verifiedQuery: query,
          verifiedCount: 0,
          detailUrlPattern,
          slugDetailPattern,
          autoCookie: autoCookie || undefined,
          fallbackTemplates: queue
            .map((c) => c.template)
            .filter((t) => t !== candidate.template)
            .slice(0, 6),
        };
        return {
          template: candidate.template,
          method: candidate.method,
          paramName: candidate.paramName,
          kind: candidate.kind,
          source: candidate.source || 'universal',
          label: candidate.label,
          status: 'partial',
          directMatchCount: 0,
          totalCount: parsed.items.length,
          matchedSelector: parsed.matchedSelector,
          detailUrlPattern,
          responseType: parsed.responseType,
          sampleItems: parsed.items.slice(0, 4),
          discoveredConfig,
          discoveredApiEndpoint,
          reason: `返回 ${parsed.items.length} 条影片但标题未直接命中「${query}」`,
          durationMs,
        };
      }

      return {
        template: candidate.template,
        method: candidate.method,
        paramName: candidate.paramName,
        kind: candidate.kind,
        source: candidate.source || 'universal',
        label: candidate.label,
        status: 'empty',
        directMatchCount: 0,
        totalCount: 0,
        responseType: parsed.responseType,
        sampleItems: [],
        reason: redirectedToRoot ? '被重定向回首页，目录无效' : '页面可访问但未解析到影片结果',
        durationMs,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : '请求失败';
      return {
        template: candidate.template,
        method: candidate.method,
        paramName: candidate.paramName,
        kind: candidate.kind,
        source: candidate.source || 'universal',
        label: candidate.label,
        status: 'failed',
        directMatchCount: 0,
        totalCount: 0,
        responseType: candidate.kind,
        sampleItems: [],
        reason: msg.slice(0, 60),
        durationMs: Date.now() - start,
      };
    }
  };

  let sniffTimedOut = false;
  const minRemainingGuard = Math.min(800, Math.round(totalBudgetMs * 0.15));
  for (let i = 0; i < queue.length; i += concurrency) {
    if (verifiedCount >= stopAfterVerifiedCount) break;
    const remaining = deadline - Date.now();
    if (remaining <= minRemainingGuard) {
      sniffTimedOut = true;
      trace.push(`搜索目录嗅探已达总超时限制 (${(totalBudgetMs / 1000).toFixed(0)}s)，已自动停止剩余目录探测`);
      break;
    }
    const batch = queue.slice(i, i + concurrency);
    const minBatchFloor = Math.min(1200, timeoutMs);
    const batchCap = Math.max(minBatchFloor, Math.min(timeoutMs, remaining));
    const batchResults = await Promise.race([
      Promise.all(batch.map((c) => probeOne(c, batchCap))),
      new Promise<SearchDirectoryProbeAttempt[]>((resolve) =>
        setTimeout(
          () =>
            resolve(
              batch.map((c) => ({
                template: c.template,
                method: c.method,
                paramName: c.paramName,
                kind: c.kind,
                source: c.source || 'universal',
                label: c.label,
                status: 'failed',
                directMatchCount: 0,
                totalCount: 0,
                responseType: c.kind,
                sampleItems: [],
                reason: '探测批次超时已自动停止',
                durationMs: batchCap,
              }))
            ),
          batchCap + 250
        )
      ),
    ]);
    for (const attempt of batchResults) {
      attempts.push(attempt);
      if (attempt.status === 'verified') {
        verifiedCount += 1;
        trace.push(
          `验证通过：${attempt.template} (${attempt.method}/${attempt.responseType.toUpperCase()}) 命中 ${attempt.directMatchCount}/${attempt.totalCount} 条`
        );
      } else if (attempt.captchaBlocked) {
        trace.push(`检测到搜索验证码：${attempt.template}，已跳过并继续探测免验证码方案`);
      }
    }
  }

  let slugBypassUsed = false;
  const captchaDetected = attempts.some((a) => a.captchaBlocked);

  // Zero-CAPTCHA Bypass Probes: Direct Pinyin/Slug Detail URL + RSS Feed (only while time budget remains)
  if (!sniffTimedOut && Date.now() < deadline - 1200 && (verifiedCount === 0 || (captchaDetected && verifiedCount < 2))) {
    const slugPatternsToTry = Array.from(
      new Set([slugDetailPattern, '/video/{slug}.html'].filter((p): p is string => Boolean(p)))
    );
    for (const pat of slugPatternsToTry) {
      const rem = deadline - Date.now();
      if (rem <= 1000) break;
      const start = Date.now();
      const slugCap = Math.min(timeoutMs, rem);
      const slugItems = await Promise.race([
        probeDirectSlugSearch(
          pat,
          query,
          profile.mainUrl,
          fetcher,
          slugCap,
          autoCookie || undefined
        ),
        new Promise<SampleVideoItem[]>((resolve) => setTimeout(() => resolve([]), slugCap + 300)),
      ]);
      const durationMs = Date.now() - start;
      if (slugItems.length > 0) {
        const directMatchCount = Math.max(
          1,
          slugItems.filter((it) => matchesSearchQuery(it.title, query)).length
        );
        const discoveredConfig: SearchRuleConfig = {
          method: 'GET',
          responseType: 'html',
          verified: true,
          verifiedQuery: query,
          verifiedCount: directMatchCount,
          detailUrlPattern: samplePattern,
          slugDetailPattern: pat,
          autoCookie: autoCookie || undefined,
          mode: 'slug-direct',
          fallbackTemplates: queue.map((c) => c.template).slice(0, 6),
        };
        attempts.push({
          template: pat,
          method: 'GET',
          kind: 'html',
          source: 'slug-direct',
          label: '免验证码 · 拼音/英文直达详情页',
          status: 'verified',
          directMatchCount,
          totalCount: slugItems.length,
          detailUrlPattern: samplePattern,
          responseType: 'html',
          sampleItems: slugItems.slice(0, 5),
          discoveredConfig,
          durationMs,
        });
        verifiedCount += 1;
        slugBypassUsed = true;
        trace.push(
          `绕过验证码成功：拼音/别名直达详情页 (${pat}) 实测「${query}」命中 ${slugItems.length} 条`
        );
        break;
      }
    }

    // Also probe RSS feed (/rss.xml) as zero-CAPTCHA search channel
    const rssRem = deadline - Date.now();
    if (rssRem > 1000) {
      const rssStart = Date.now();
      const rssCap = Math.min(timeoutMs, 4500, rssRem);
      const rssRes = await Promise.race([
        probeRssFeedSearch(
          query,
          profile.mainUrl,
          fetcher,
          rssCap,
          autoCookie || undefined
        ),
        new Promise<{ items: SampleVideoItem[]; feedPath: string }>((resolve) =>
          setTimeout(() => resolve({ items: [], feedPath: '/rss.xml' }), rssCap + 300)
        ),
      ]);
      if (rssRes.items.length > 0) {
        const discoveredConfig: SearchRuleConfig = {
          method: 'GET',
          responseType: 'html',
          verified: true,
          verifiedQuery: query,
          verifiedCount: rssRes.items.length,
          detailUrlPattern: samplePattern,
          slugDetailPattern: slugDetailPattern || undefined,
          rssFeedPath: rssRes.feedPath,
          autoCookie: autoCookie || undefined,
          mode: slugBypassUsed ? 'slug-direct' : 'rss',
          fallbackTemplates: queue.map((c) => c.template).slice(0, 6),
        };
        attempts.push({
          template: rssRes.feedPath,
          method: 'GET',
          kind: 'html',
          source: 'rss',
          label: '免验证码 · 站内 RSS 订阅源检索',
          status: 'verified',
          directMatchCount: rssRes.items.length,
          totalCount: rssRes.items.length,
          detailUrlPattern: samplePattern,
          responseType: 'html',
          sampleItems: rssRes.items.slice(0, 5),
          discoveredConfig,
          durationMs: Date.now() - rssStart,
        });
        verifiedCount += 1;
        trace.push(
          `免验证码 RSS 检索通过：${rssRes.feedPath} 命中「${query}」共 ${rssRes.items.length} 条`
        );
      }
    }
  }

  const statusRank: Record<SearchDirectoryProbeAttempt['status'], number> = {
    verified: 0,
    partial: 1,
    empty: 2,
    failed: 3,
  };

  const sourcePriority = (src: SearchDirectoryProbeAttempt['source']): number => {
    if (src === 'current' || src === 'html-form' || src === 'script' || src === 'cms-preset') return 2;
    if (src === 'html-link' || src === 'slug-direct') return 1;
    return 0;
  };

  attempts.sort((a, b) => {
    const rankDiff = statusRank[a.status] - statusRank[b.status];
    if (rankDiff !== 0) return rankDiff;
    // Prefer direct slug over RSS if both verified when CAPTCHA was hit
    if (a.source === 'slug-direct' && b.source === 'rss') return -1;
    if (b.source === 'slug-direct' && a.source === 'rss') return 1;

    if (a.status === 'verified' && b.status === 'verified') {
      const precA = a.directMatchCount / Math.max(1, a.totalCount);
      const precB = b.directMatchCount / Math.max(1, b.totalCount);
      const highPrecA = precA >= 0.75 ? 1 : 0;
      const highPrecB = precB >= 0.75 ? 1 : 0;
      if (highPrecB !== highPrecA) return highPrecB - highPrecA;

      const jsonA = a.responseType === 'json' ? 1 : 0;
      const jsonB = b.responseType === 'json' ? 1 : 0;
      if (jsonB !== jsonA) return jsonB - jsonA;

      const srcDiff = sourcePriority(b.source) - sourcePriority(a.source);
      if (srcDiff !== 0) return srcDiff;

      if (Math.abs(precB - precA) > 0.15) return precB - precA;
    }

    if (b.directMatchCount !== a.directMatchCount) return b.directMatchCount - a.directMatchCount;
    if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
    return a.durationMs - b.durationMs;
  });

  const bestAttempt = attempts.find((a) => a.status === 'verified') || attempts.find((a) => a.status === 'partial');
  if (!bestAttempt) {
    trace.push(
      captchaDetected
        ? '该站网页搜索已开启验证码且免验证接口未开放；生成的 CloudStream 插件已内置拼音直达详情页、RSS 订阅源与分类筛选兜底'
        : `已逐个验证 ${attempts.length} 个候选目录，暂未命中「${query}」，可换一部本站确定存在的片名再试`
    );
  }

  return {
    query,
    queryAutoPicked,
    sniffedCount: allCandidates.length + (slugDetailPattern ? 1 : 0),
    testedCount: attempts.length,
    verifiedCount,
    captchaDetected,
    slugBypassUsed,
    autoCookie: autoCookie || undefined,
    bestAttempt,
    attempts,
    trace,
  };
}

