import * as cheerio from 'cheerio';
import type {
  CategoryEntry,
  ExtractedSelectors,
  ExtractedSiteProfile,
  SampleVideoItem,
  StreamHints,
  TvType,
} from '../types/cloudstream';
import { sanitizeInternalName } from './cloudstream';

interface CandidatePattern {
  cmsHint: string;
  listItem: string;
  title: string;
  link: string;
  poster: string;
  posterAttr: string;
  badge: string;
}

const KNOWN_CARD_PATTERNS: CandidatePattern[] = [
  {
    cmsHint: 'MacCMS / 苹果CMS',
    listItem: '.module-item',
    title: '.module-poster-item-title, .module-card-item-title, a[title]',
    link: 'a[href]',
    poster: 'img',
    posterAttr: 'data-original',
    badge: '.module-item-note',
  },
  {
    cmsHint: 'MacCMS / 苹果CMS',
    listItem: '.stui-vodlist__box, .myui-vodlist__box, .vodlist_item, .fed-list-item',
    title: '.title a, .stui-vodlist__title a, .myui-vodlist__title a, a[title]',
    link: 'a[href]',
    poster: '.lazyload, img',
    posterAttr: 'data-original',
    badge: '.pic-text, .pic-tag, .fed-list-remarks',
  },
  {
    cmsHint: 'WordPress / DooPlay',
    listItem: 'article.item, .items article, .ml-item, .film-item, .flw-item',
    title: '.data h3 a, .mli-info h2, .film-name a, h3 a, h2 a',
    link: 'a[href]',
    poster: 'img',
    posterAttr: 'data-src',
    badge: '.quality, .rating, .tick-item, .mli-eps',
  },
  {
    cmsHint: '动漫目录站',
    listItem: '.anime-card, .anime-item, .bangumi-item, .episode-card, .list-item',
    title: '.anime-title, .title, h3, h4, a[title]',
    link: 'a[href]',
    poster: 'img',
    posterAttr: 'data-src',
    badge: '.ep-badge, .status, .episode, .badge',
  },
  {
    cmsHint: '通用视频站',
    listItem: '.video-card, .movie-card, .video-item, .media-card, .card',
    title: 'h3, h4, .title, .name, a[title]',
    link: 'a[href]',
    poster: 'img',
    posterAttr: 'data-src',
    badge: '.duration, .quality, .badge, .meta, .tag',
  },
];

const SAFE_HTTP_RE = /^https?:\/\//i;
const VIDEO_PATH_RE = /\/(vod|video|movie|movies|film|watch|play|anime|bangumi|series|tv|drama|detail|show|v)\b/i;

export function normalizeSafeUrl(raw: string | undefined, baseUrl: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('javascript:') || trimmed.startsWith('data:')) {
    return '';
  }
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return '';
    }
    return resolved.toString();
  } catch {
    return '';
  }
}

export function parseUrlBatch(rawInput: string): {
  validUrls: string[];
  invalidLines: string[];
} {
  const lines = rawInput
    .split(/[\n,;]+/)
    .map((line) => line.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const validUrls: string[] = [];
  const invalidLines: string[] = [];

  for (const line of lines) {
    const candidate = /^https?:\/\//i.test(line) ? line : `https://${line}`;
    try {
      const parsed = new URL(candidate);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.hostname.includes('.')
      ) {
        const normalized = parsed.toString().replace(/\/+$/, '');
        if (!seen.has(normalized)) {
          seen.add(normalized);
          validUrls.push(normalized);
        }
      } else {
        invalidLines.push(line);
      }
    } catch {
      invalidLines.push(line);
    }
  }

  return { validUrls, invalidLines };
}

function detectLanguage($: cheerio.CheerioAPI, textSample: string): string {
  const htmlLang = ($('html').attr('lang') || '').trim().toLowerCase();
  if (htmlLang.startsWith('zh')) return 'zh';
  if (htmlLang.startsWith('ja')) return 'ja';
  if (htmlLang.startsWith('ko')) return 'ko';
  if (htmlLang.startsWith('en')) return 'en';

  const cjkCount = (textSample.match(/[\u4e00-\u9fff]/g) || []).length;
  const kanaCount = (textSample.match(/[\u3040-\u30ff]/g) || []).length;
  const hangulCount = (textSample.match(/[\uac00-\ud7af]/g) || []).length;

  if (kanaCount > 8) return 'ja';
  if (hangulCount > 8) return 'ko';
  if (cjkCount > 8) return 'zh';
  return 'en';
}

export function classifyTvType(label: string, href = ''): TvType {
  const combined = `${label} ${href}`.toLowerCase();
  if (
    /(anime|dongman|动漫|番剧|新番|国漫|日漫|美漫|欧美漫|二次元|里番|ova|剧场版|漫画)/.test(
      combined
    )
  ) {
    return 'Anime';
  }
  if (/(cartoon|动画|少儿|卡通|儿童|亲子|益智)/.test(combined)) return 'Cartoon';
  if (/(documentary|纪录片|记录片|纪实|探索|自然|历史纪实)/.test(combined)) {
    return 'Documentary';
  }
  if (
    /(asiandrama|c-?drama|k-?drama|j-?drama|thai-?drama|国产剧|国产|大陆剧|内地剧|陆剧|华语剧|韩剧|韩国剧|日剧|日本剧|泰剧|泰国剧|港剧|香港剧|港台剧|台剧|台湾剧|东南亚剧|短剧|微剧|爽剧|古装剧|仙侠剧|甜宠剧|言情剧|谍战剧|年代剧|家庭剧|悬疑剧|网剧)/.test(
      combined
    )
  ) {
    return 'AsianDrama';
  }
  if (
    /(tv\s*series|series|tv\s*show|variety|drama|美剧|欧美剧|英剧|海外剧|电视剧|剧集|连续剧|新剧|热剧|综艺|大陆综艺|日韩综艺|欧美综艺|港台综艺|真人秀|脱口秀|演唱会|晚会)/.test(
      combined
    )
  ) {
    return 'TvSeries';
  }
  if (/(live|iptv|直播|电视台|电视频道|频道|卫视|cctv|赛事直播)/.test(combined)) {
    return 'Live';
  }
  if (
    /(movie|film|电影|影片|影院|大片|院线|动作片|喜剧片|爱情片|科幻片|恐怖片|惊悚片|悬疑片|犯罪片|战争片|奇幻片|冒险片|剧情片|武侠片|古装片|灾难片|歌舞片|伦理片|动画片|微电影|高分电影|豆瓣高分|4k电影|蓝光电影|新片)/.test(
      combined
    )
  ) {
    return 'Movie';
  }
  return 'Others';
}

const MAX_AUTO_CATEGORIES = 30;

const CATEGORY_NOISE_TEXT_RE =
  /^(首页|主页|返回首页|尾页|上一页|下一页|全部|更多|展开|收起|筛选|排序|重置|home|index|all|more|login|sign\s*in|log\s*in|register|sign\s*up|登录|注册|退出|search|搜索|留言|求片|反馈|帮助|客服|about|关于|联系|版权|dmca|privacy|隐私|条款|terms|app|下载|客户端|投屏|历史|播放历史|观看记录|收藏|收藏本站|会员|vip充值|充值|赞助|广告|发布页|防迷路|网址|分享|专题首页|排行榜|热榜|最新更新?)$/i;

const CATEGORY_URL_PATTERN_RE =
  /\/(vodtype|vodshow|type|show|cat|category|categories|genre|genres|channel|channels|list|label|tag|tags|area|region|sort|class)(\/|$|\?|[-_]\d)/i;

const CATEGORY_QUERY_PATTERN_RE =
  /[?&](t|type|type_id|tid|cat|category|genre|channel|class|area|m=vod-type)=/i;

const DETAIL_OR_ASSET_URL_RE =
  /(\/(voddetail|vodplay|detail|play|watch|video|episode|ep)\/|\.(m3u8|mp4|mpd|jpg|jpeg|png|webp|gif|svg|css|js|ico)(\?|$))/i;

function isValidCategoryLabel(text: string): boolean {
  if (!text || text.length < 2 || text.length > 18) return false;
  if (/^\d+$/.test(text)) return false;
  if (/^(19|20)\d{2}s?$/.test(text)) return false;
  if (/^[a-zA-Z]$/.test(text)) return false;
  if (CATEGORY_NOISE_TEXT_RE.test(text)) return false;
  return true;
}

function extractCategories($: cheerio.CheerioAPI, baseUrl: string): CategoryEntry[] {
  const categories: CategoryEntry[] = [];
  const seenPaths = new Set<string>();
  const seenLabels = new Set<string>();
  const origin = new URL(baseUrl).origin;

  const tryAddCandidate = (el: cheerio.Cheerio<any>, requireUrlPattern: boolean) => {
    if (categories.length >= MAX_AUTO_CATEGORIES) return;
    // Use first concise text node or direct text without nested badge counters
    const cloned = el.clone();
    cloned.find('sup, small, .badge, .count, .num, .icon, svg').remove();
    const text = cloned.text().replace(/\s+/g, ' ').trim();
    const href = el.attr('href') || '';
    if (!isValidCategoryLabel(text)) return;

    const normalizedLabel = text.toLowerCase();
    if (seenLabels.has(normalizedLabel)) return;

    const fullUrl = normalizeSafeUrl(href, baseUrl);
    if (!fullUrl || !fullUrl.startsWith(origin)) return;

    const urlObj = new URL(fullUrl);
    const path = `${urlObj.pathname}${urlObj.search}`;
    if (path === '/' || seenPaths.has(path)) return;
    if (DETAIL_OR_ASSET_URL_RE.test(path)) return;

    const matchesUrlPattern =
      CATEGORY_URL_PATTERN_RE.test(path) || CATEGORY_QUERY_PATTERN_RE.test(path);
    const tvType = classifyTvType(text, path);

    if (requireUrlPattern) {
      if (!matchesUrlPattern) return;
    } else if (tvType === 'Others' && !matchesUrlPattern) {
      return;
    }

    seenPaths.add(path);
    seenLabels.add(normalizedLabel);
    categories.push({ name: text, path, tvType });
  };

  // Tier 1: Primary navigation & header menus (highest priority)
  const tier1 = $(
    'header nav a, nav a, .navbar a, .nav a, .menu a, .head-nav a, .nav-menu a, .nav-list a, .stui-header__menu a, .myui-header__menu a, .fed-navs-info a, [role="navigation"] a'
  );
  tier1.each((_, el) => tryAddCandidate($(el), false));

  // Tier 2: Secondary sub-nav, dropdowns, filter/sort/tag bars & section heading links
  const tier2 = $(
    '.sub-nav a, .dropdown-menu a, .category a, .cate a, .filter a, .filter-list a, .module-tab a, .module-heading a, .sort a, .type-list a, .vod-type a, .tag-list a, .channel a, .grid-items a, .box-head a, .stui-screen__list a, .myui-screen__list a'
  );
  tier2.each((_, el) => tryAddCandidate($(el), false));

  // Tier 3: Full-page scan for CMS category/genre/type URLs (handles non-standard class names)
  if (categories.length < MAX_AUTO_CATEGORIES) {
    $('a[href]').each((_, el) => tryAddCandidate($(el), true));
  }

  if (categories.length === 0) {
    categories.push({ name: '最新更新', path: '/', tvType: 'Movie' });
  }

  return categories;
}

function detectSearchUrlTemplate($: cheerio.CheerioAPI, baseUrl: string): string {
  const forms = $('form');
  for (let i = 0; i < forms.length; i++) {
    const form = forms.eq(i);
    const input = form
      .find(
        'input[type="search"], input[name="wd"], input[name="s"], input[name="q"], input[name="keyword"], input[name="search"], input[placeholder*="搜索"], input[placeholder*="Search" i]'
      )
      .first();

    if (input.length > 0) {
      const paramName = (input.attr('name') || 'q').trim();
      const actionRaw = (form.attr('action') || '/').trim();
      const resolved = normalizeSafeUrl(actionRaw, baseUrl);
      if (resolved) {
        const parsed = new URL(resolved);
        const sep = parsed.search ? '&' : '?';
        return `${parsed.pathname}${parsed.search}${sep}${paramName}={query}`;
      }
      return `/?${paramName}={query}`;
    }
  }

  // Fallback heuristics for common CMS search patterns in links
  const html = $.html();
  if (/\/vod\/search|vodsearch|index\.php\/vod/i.test(html)) {
    return '/index.php/vod/search.html?wd={query}';
  }
  if (/wp-content|dooplay/i.test(html)) {
    return '/?s={query}';
  }
  return '/search?q={query}';
}

function extractImageFromNode($: cheerio.CheerioAPI, imgEl: cheerio.Cheerio<any>, baseUrl: string): {
  url: string;
  attr: string;
} {
  const attrs = ['data-original', 'data-src', 'data-lazy-src', 'src'];
  for (const attr of attrs) {
    const val = imgEl.attr(attr);
    const safe = normalizeSafeUrl(val, baseUrl);
    if (safe) {
      return { url: safe, attr };
    }
  }
  const style = imgEl.attr('style') || '';
  const bgMatch = style.match(/url\(['"]?([^'")]+)['"]?\)/i);
  if (bgMatch?.[1]) {
    const safe = normalizeSafeUrl(bgMatch[1], baseUrl);
    if (safe) return { url: safe, attr: 'style' };
  }
  return { url: '', attr: 'src' };
}

function detectCardsAndSelectors(
  $: cheerio.CheerioAPI,
  baseUrl: string
): {
  cmsType: string;
  selectors: ExtractedSelectors;
  sampleItems: SampleVideoItem[];
  matchedCardCount: number;
} {
  const htmlRaw = $.html();
  let bestScore = -1;
  let bestCms = '通用视频站';
  let bestSelectors: ExtractedSelectors = {
    listItem: 'article, .video-item, .movie-card',
    title: 'h3, h2, .title, a[title]',
    link: 'a[href]',
    poster: 'img',
    posterAttr: 'src',
    badge: '.badge, .quality, .note',
    episodeItem: '.episode-list a, .module-play-list a, ul.episodes li a',
    playerIframe: 'iframe[src*="player"], iframe[src*="embed"], video source',
  };
  let bestSamples: SampleVideoItem[] = [];
  let bestCount = 0;

  for (const pattern of KNOWN_CARD_PATTERNS) {
    const nodes = $(pattern.listItem);
    if (nodes.length < 2) continue;

    let withTitle = 0;
    let withLink = 0;
    let withPoster = 0;
    let videoHrefHits = 0;
    let detectedAttr = pattern.posterAttr;
    const samples: SampleVideoItem[] = [];

    nodes.each((idx, node) => {
      const item = $(node);
      const linkEl = item.is('a') ? item : item.find(pattern.link).first();
      const href = normalizeSafeUrl(linkEl.attr('href'), baseUrl);
      const titleEl = item.find(pattern.title).first();
      const rawTitle =
        (titleEl.attr('title') || titleEl.text() || linkEl.attr('title') || linkEl.text() || '')
          .replace(/\s+/g, ' ')
          .trim();
      const imgEl = item.find(pattern.poster).first();
      const imgInfo = extractImageFromNode($, imgEl, baseUrl);
      const badgeText = item.find(pattern.badge).first().text().replace(/\s+/g, ' ').trim();

      if (rawTitle) withTitle++;
      if (href) {
        withLink++;
        if (VIDEO_PATH_RE.test(href)) videoHrefHits++;
      }
      if (imgInfo.url) {
        withPoster++;
        detectedAttr = imgInfo.attr;
      }

      if (idx < 8 && rawTitle && href) {
        samples.push({
          title: rawTitle.slice(0, 80),
          url: href,
          posterUrl: imgInfo.url,
          badge: badgeText.slice(0, 28),
        });
      }
    });

    const score =
      Math.min(nodes.length, 30) * 2 +
      withTitle * 3 +
      withLink * 3 +
      withPoster * 4 +
      videoHrefHits * 2;

    if (score > bestScore && samples.length > 0) {
      bestScore = score;
      bestCms = pattern.cmsHint;
      bestCount = nodes.length;
      bestSamples = samples;
      bestSelectors = {
        listItem: pattern.listItem,
        title: pattern.title,
        link: pattern.link,
        poster: pattern.poster,
        posterAttr: detectedAttr,
        badge: pattern.badge,
        episodeItem:
          pattern.cmsHint === 'MacCMS / 苹果CMS'
            ? '.module-play-list-link, .stui-content__playlist a, .myui-content__list a'
            : '.episodios a, .episode-list a, .ep-list a',
        playerIframe: 'iframe[src], video source[src]',
      };
    }
  }

  // Generic structural fallback: scan repeating <li> or <article> or <div> elements containing both <a> and <img>
  if (bestSamples.length === 0) {
    const EXCLUDED_CLASS_RE = /(banner|slider|swiper|carousel|hero|slick|owl|nav|menu|header|footer|sidebar|breadcrumb|logo|avatar|icon|share|social|comment|ad-|ads|promo|sponsor|modal|popup|dialog|tab-)/i;
    const classCounts = new Map<string, number>();
    $('li, article, div').each((_, el) => {
      const node = $(el);
      if (node.closest('header, nav, footer').length > 0) return;
      if (node.find('a[href]').length === 0 || node.find('img').length === 0) return;
      if (node.find('img').length > 3) return;
      const rawClass = node.attr('class') || '';
      if (EXCLUDED_CLASS_RE.test(rawClass)) return;
      const cls = rawClass
        .trim()
        .split(/\s+/)
        .filter((c) => c && !/^(col-|grid|flex|w-|h-|p-|m-|bg-|text-|row|container)/.test(c))[0];
      const key = cls ? `${el.tagName.toLowerCase()}.${cls}` : el.tagName.toLowerCase();
      classCounts.set(key, (classCounts.get(key) || 0) + 1);
    });

    let topSelector = '';
    let topCount = 0;
    for (const [sel, count] of classCounts.entries()) {
      if (count > topCount && count >= 2) {
        topSelector = sel;
        topCount = count;
      }
    }

    if (topSelector) {
      const samples: SampleVideoItem[] = [];
      let detectedAttr = 'src';
      $(topSelector).each((idx, el) => {
        if (samples.length >= 8) return;
        const item = $(el);
        const linkEl = item.find('a[href]').first();
        const href = normalizeSafeUrl(linkEl.attr('href'), baseUrl);
        const title = (
          item.find('h1, h2, h3, h4, .title').first().text() ||
          linkEl.attr('title') ||
          item.find('img').first().attr('alt') ||
          linkEl.text() ||
          ''
        )
          .replace(/\s+/g, ' ')
          .trim();
        const imgInfo = extractImageFromNode($, item.find('img').first(), baseUrl);
        if (imgInfo.url) detectedAttr = imgInfo.attr;

        if (title && href) {
          samples.push({
            title: title.slice(0, 80),
            url: href,
            posterUrl: imgInfo.url,
            badge: '',
          });
        }
      });

      if (samples.length > 0) {
        bestCount = topCount;
        bestSamples = samples;
        bestSelectors = {
          ...bestSelectors,
          listItem: topSelector,
          posterAttr: detectedAttr,
        };
      }
    }
  }

  // Enhance CMS fingerprint detection from raw HTML signatures
  if (/maccms|player_aaaa|mac_url|stui-vodlist|module-item/i.test(htmlRaw)) {
    bestCms = 'MacCMS / 苹果CMS';
  } else if (/dooplay|wp-content\/themes\/dooplay/i.test(htmlRaw)) {
    bestCms = 'WordPress / DooPlay';
  } else if (/__NEXT_DATA__|next\/static/i.test(htmlRaw)) {
    bestCms = 'Next.js 动态站点';
  }

  return {
    cmsType: bestCms,
    selectors: bestSelectors,
    sampleItems: bestSamples,
    matchedCardCount: bestCount,
  };
}

function detectStreamHints($: cheerio.CheerioAPI, rawHtml: string, baseUrl: string): StreamHints {
  const hasM3u8 = /\.m3u8\b|application\/x-mpegurl|hls\.js/i.test(rawHtml);
  const hasMp4 = /\.mp4\b|<video\b/i.test(rawHtml);
  const iframeHosts = new Set<string>();

  $('iframe[src], iframe[data-src]').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src') || '';
    const resolved = normalizeSafeUrl(src, baseUrl);
    if (resolved) {
      try {
        iframeHosts.add(new URL(resolved).hostname);
      } catch {
        // ignore invalid iframe host
      }
    }
  });

  let playerPattern = '播放页五级自动解析（player_aaaa / <video> / .m3u8 / iframe / WebView）';
  if (/player_aaaa\s*=/.test(rawHtml)) {
    playerPattern = 'MacCMS player_aaaa JSON 变量解析';
  } else if (hasM3u8) {
    playerPattern = 'HLS (.m3u8) 直链正则提取';
  } else if (iframeHosts.size > 0) {
    playerPattern = `Iframe 嵌套播放器 (${Array.from(iframeHosts).slice(0, 2).join(', ')})`;
  } else if (hasMp4) {
    playerPattern = 'HTML5 <video> MP4 源标签提取';
  }

  return {
    hasM3u8,
    hasMp4,
    iframeHosts: Array.from(iframeHosts).slice(0, 5),
    playerPattern,
  };
}

function detectEpisodeSelector($: cheerio.CheerioAPI): string | null {
  const candidates = [
    '.module-play-list-link',
    '.stui-content__playlist a',
    '.myui-content__list a',
    '.episodios a',
    '.episode-list a',
    '.ep-list a',
    '.play-list a',
  ];
  for (const sel of candidates) {
    if ($(sel).length >= 1) {
      return sel;
    }
  }
  return null;
}

/**
 * Pure automated DOM extraction engine.
 * Parses HTML from a video website (and optional detail page HTML) to infer
 * CloudStream provider metadata, CSS selectors, categories, search URL, and sample items.
 */
export function analyzeHtmlDocument(
  html: string,
  sourceUrl: string,
  options?: {
    sourceMode?: 'live' | 'html' | 'sample';
    detailHtml?: string;
    id?: string;
  }
): ExtractedSiteProfile {
  const safeBase = SAFE_HTTP_RE.test(sourceUrl) ? sourceUrl : `https://${sourceUrl}`;
  const parsedUrl = new URL(safeBase);
  const mainUrl = parsedUrl.origin;

  const $ = cheerio.load(html);

  const ogSiteName = $('meta[property="og:site_name"]').attr('content')?.trim() || '';
  const pageTitle = $('title').first().text().replace(/\s+/g, ' ').trim();
  const cleanTitle = pageTitle.split(/[-_|｜—–·•:：]/)[0]?.trim() || '';
  const domainHost = parsedUrl.hostname.replace(/^www\./, '');
  const domainSlug = domainHost.split('.')[0] || 'CustomSite';
  const displayName = (ogSiteName || cleanTitle || domainHost).slice(0, 40);

  const description = (
    $('meta[name="description"]').attr('content') ||
    $('meta[property="og:description"]').attr('content') ||
    `${displayName} 自动提取影视源配置`
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);

  const iconHref =
    $('link[rel="apple-touch-icon"]').attr('href') ||
    $('link[rel="icon"]').attr('href') ||
    $('link[rel="shortcut icon"]').attr('href') ||
    '/favicon.ico';
  const iconUrl = normalizeSafeUrl(iconHref, mainUrl) || `${mainUrl}/favicon.ico`;

  const bodyTextSample = $('body').text().slice(0, 1200);
  const language = detectLanguage($, `${pageTitle} ${description} ${bodyTextSample}`);
  const categories = extractCategories($, mainUrl);
  const searchUrlTemplate = detectSearchUrlTemplate($, mainUrl);
  const cardResult = detectCardsAndSelectors($, mainUrl);
  const combinedHtml = options?.detailHtml ? `${html}\n${options.detailHtml}` : html;
  const streamHints = detectStreamHints(
    options?.detailHtml ? cheerio.load(combinedHtml) : $,
    combinedHtml,
    mainUrl
  );

  if (options?.detailHtml) {
    const $detail = cheerio.load(options.detailHtml);
    const epSel = detectEpisodeSelector($detail);
    if (epSel) {
      cardResult.selectors.episodeItem = epSel;
    }
  }

  const inferredTvTypes = new Set<TvType>(
    categories.map((c) => c.tvType).filter((t) => t !== 'Others')
  );
  // If nav extraction returned only the fallback root category, infer types from title & description
  if (categories.length === 1 && categories[0].path === '/') {
    const metaText = `${pageTitle} ${description}`.toLowerCase();
    inferredTvTypes.clear();
    if (/(电视剧|剧集|连续剧|韩剧|美剧|短剧|综艺|series|tv\s*show)/.test(metaText)) {
      inferredTvTypes.add('TvSeries');
    }
    if (/(电影|影片|院线|大片|movie|film)/.test(metaText)) {
      inferredTvTypes.add('Movie');
    }
    if (/(动漫|番剧|anime|二次元)/.test(metaText)) {
      inferredTvTypes.add('Anime');
    }
    if (/(动画|少儿|卡通|cartoon)/.test(metaText)) {
      inferredTvTypes.add('Cartoon');
    }
    if (/(纪录片|纪实|documentary)/.test(metaText)) {
      inferredTvTypes.add('Documentary');
    }
    if (/(直播|电视台|电视频道|live\s*tv|iptv)/.test(metaText)) {
      inferredTvTypes.add('Live');
    }
  }
  const tvTypes: TvType[] =
    inferredTvTypes.size > 0 ? Array.from(inferredTvTypes) : ['Movie', 'TvSeries'];

  const warnings: string[] = [];
  const isAntiBotChallenge =
    /cf-browser-verification|just a moment|cloudflare|\/TSPD\/|bobcmn|__cf_chl_|akamai|_abck|incapsula/i.test(
      html
    );
  if (isAntiBotChallenge) {
    warnings.push(
      '检测到目标站点启用了反爬虫人机验证（如 Cloudflare / F5 TSPD），直接抓取无法拿到真实影视列表。请在浏览器打开该网站后复制渲染后的完整 HTML，改用“源码提取”模式粘贴提取。'
    );
  }
  if (cardResult.matchedCardCount === 0) {
    warnings.push('未能自动匹配到重复视频卡片，该站点可能依赖前端 JS 动态渲染，请手动微调 CSS 选择器。');
  }

  // Prefer domain slug when displayName is mostly CJK/non-ASCII so we don't produce random fragments like "AppProvider"
  const cjkChars = (displayName.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const asciiLetters = (displayName.match(/[a-zA-Z]/g) || []).length;
  const internalSource =
    cjkChars > 0 && asciiLetters <= 4 ? domainSlug : displayName;
  const internalBase = sanitizeInternalName(internalSource, domainSlug);

  return {
    id: options?.id || `site_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    enabled: true,
    sourceMode: options?.sourceMode || 'live',
    name: displayName,
    internalName: internalBase.endsWith('Provider') ? internalBase : `${internalBase}Provider`,
    mainUrl,
    description,
    language,
    iconUrl,
    tvTypes,
    cmsType: cardResult.cmsType,
    searchUrlTemplate,
    selectors: cardResult.selectors,
    categories,
    streamHints,
    sampleItems: cardResult.sampleItems,
    matchedCardCount: cardResult.matchedCardCount,
    version: 1,
    status: cardResult.matchedCardCount > 0 ? 1 : 3,
    warnings,
    extractedAt: new Date().toISOString(),
  };
}
