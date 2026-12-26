import * as cheerio from 'cheerio';
import {
  classifyTvType,
  cleanCategoryLabel,
  isExternalSocialOrPromoUrl,
  isNoiseCategoryLabel,
  normalizeSafeUrl,
} from './extractor.ts';
import type {
  CategoryEntry,
  ExtractedSiteProfile,
  SampleVideoItem,
} from '../types/cloudstream.ts';
import { sanitizeInternalName } from './cloudstream.ts';

export interface StructuredFallbackData {
  strategy: string;
  apiEndpoint?: string;
  sampleItems: SampleVideoItem[];
  categories: CategoryEntry[];
  cmsHint?: string;
  hasM3u8?: boolean;
  hasMp4?: boolean;
}

export function isAutoPassableJsWafHtml(html: string): boolean {
  if (!html) return false;
  // Never classify pages containing explicit interactive captcha widgets as auto-passable
  const cleaned = html.replace(/cf-turnstile-lazy/gi, '');
  if (
    /(?:(?<![a-z0-9_-])(?:cf-turnstile|h-captcha|g-recaptcha)(?![a-z0-9_-])|challenges\.cloudflare\.com\/turnstile|js\.hcaptcha\.com|google\.com\/recaptcha)/i.test(
      cleaned
    )
  ) {
    return false;
  }
  const hasBaotaCheck =
    /防火墙正在检查您的访问|正在进行人机识别|id=["']bt-info["']|action=["'][^"']*\/robot\.php|fetch\(\s*['"][^'"]*\/robot\.php/i.test(
      html
    ) ||
    (/<title>[^<]*人机验证[^<]*<\/title>/i.test(html) && /\/robot\.php/i.test(html));
  if (!hasBaotaCheck) return false;
  const visibleTextLen = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, '').length;
  return visibleTextLen < 1200;
}

export function isAntiBotChallengeHtml(html: string): boolean {
  if (!html) return false;
  if (isAutoPassableJsWafHtml(html)) {
    return true;
  }
  // Strong real challenge signatures (active interstitials, F5 TSPD, Akamai/Incapsula blocks)
  if (
    /cf-browser-verification|<title>[^<]*(?:just a moment|checking (?:your )?browser)|attention required!\s*\|\s*cloudflare|checking (?:your )?browser before accessing|please wait while we validate your connection|performing security verification|verify you are human|\/TSPD\/|bobcmn|__?cf_chl_opt|__cf_chl_tk|__cf_chl_rt_tk|_abck|incapsula|cf-error-details|enable javascript and cookies to continue/i.test(
      html
    )
  ) {
    return true;
  }
  // Ignore passive /cdn-cgi/challenge-platform/scripts/jsd/ beacons and login-modal cf-turnstile-lazy widgets
  // that are embedded on normal HTTP 200 content pages.
  const stripped = html
    .replace(/\/cdn-cgi\/challenge-platform\/scripts\/jsd\/[^\s'"<>]*/gi, '')
    .replace(/cf-turnstile-lazy/gi, '');
  if (/\/cdn-cgi\/challenge-platform\/|class=["'][^"']*cf-turnstile[^"']*["']/i.test(stripped)) {
    const visibleTextLen = stripped
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, '').length;
    if (visibleTextLen < 1800) {
      return true;
    }
  }
  return false;
}

export function isSpaShellHtml(html: string): boolean {
  const $ = cheerio.load(html);
  const textLen = $('body').text().replace(/\s+/g, '').length;
  const hasRootMount =
    $('#root, #app, #__next, #__nuxt, app-root').length > 0 ||
    /window\.__INITIAL_STATE__|__NEXT_DATA__|__NUXT__/i.test(html);
  return hasRootMount && textLen < 220;
}

/**
 * Extracts structured video entries from JSON-LD (`application/ld+json`) and
 * Next.js `__NEXT_DATA__` payloads embedded directly inside HTML documents.
 */
export function extractEmbeddedStructuredData(
  html: string,
  baseUrl: string
): StructuredFallbackData | null {
  const $ = cheerio.load(html);
  const items: SampleVideoItem[] = [];
  const categories: CategoryEntry[] = [];
  const seenUrls = new Set<string>();
  let hasM3u8 = false;
  let hasMp4 = false;

  const pushItem = (title: unknown, rawUrl: unknown, rawPoster: unknown, badge?: unknown) => {
    if (items.length >= 10) return;
    if (typeof title !== 'string' || !title.trim()) return;
    const url = typeof rawUrl === 'string' ? normalizeSafeUrl(rawUrl, baseUrl) : '';
    if (!url || seenUrls.has(url) || isExternalSocialOrPromoUrl(url, title)) return;
    seenUrls.add(url);
    const posterUrl =
      typeof rawPoster === 'string' ? normalizeSafeUrl(rawPoster, baseUrl) : '';
    items.push({
      title: title.trim().slice(0, 80),
      url,
      posterUrl,
      badge: typeof badge === 'string' ? badge.trim().slice(0, 24) : '',
    });
  };

  // 1. Scan JSON-LD blocks
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).text().trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      const walk = (node: unknown) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach(walk);
          return;
        }
        const rec = node as Record<string, unknown>;
        const type = String(rec['@type'] || '');
        if (/VideoObject|Movie|TVSeries|TVEpisode/i.test(type)) {
          const contentUrl = rec['contentUrl'];
          if (typeof contentUrl === 'string') {
            if (/\.m3u8/i.test(contentUrl)) hasM3u8 = true;
            if (/\.mp4/i.test(contentUrl)) hasMp4 = true;
          }
          const img = Array.isArray(rec['thumbnailUrl'])
            ? rec['thumbnailUrl'][0]
            : rec['thumbnailUrl'] || rec['image'];
          pushItem(rec['name'], rec['url'] || rec['@id'] || baseUrl, img, type);
        }
        if (rec['itemListElement'] && Array.isArray(rec['itemListElement'])) {
          for (const elem of rec['itemListElement']) {
            if (elem && typeof elem === 'object') {
              const e = elem as Record<string, unknown>;
              const nested = (e['item'] as Record<string, unknown>) || e;
              pushItem(nested['name'], nested['url'] || e['url'], nested['image']);
            }
          }
        }
      };
      walk(parsed);
    } catch {
      // Ignore invalid JSON-LD
    }
  });

  if (items.length > 0) {
    return {
      strategy: 'JSON-LD 结构化数据提取',
      sampleItems: items,
      categories,
      hasM3u8,
      hasMp4,
    };
  }

  // 2. Scan __NEXT_DATA__ script payload
  const nextDataRaw = $('#__NEXT_DATA__').text().trim();
  if (nextDataRaw) {
    try {
      const parsed = JSON.parse(nextDataRaw);
      const found = extractItemsFromGenericJson(parsed, baseUrl);
      if (found.sampleItems.length > 0) {
        return {
          ...found,
          strategy: 'Next.js __NEXT_DATA__ 内嵌 JSON 提取',
          cmsHint: 'Next.js 动态站点',
        };
      }
    } catch {
      // ignore invalid JSON
    }
  }

  // 3. Detect hidden m3u8 / mp4 URLs in inline JS strings
  if (/\.m3u8\b/i.test(html)) hasM3u8 = true;
  if (/\.mp4\b/i.test(html)) hasMp4 = true;

  // 4. Detect MacCMS API path references inside inline scripts
  const apiMatch = html.match(/(\/api\.php\/provide\/vod\/?[^\s"'<>]*)/i);
  if (apiMatch?.[1]) {
    return {
      strategy: '脚本内置 MacCMS API 接口嗅探',
      apiEndpoint: apiMatch[1],
      sampleItems: [],
      categories: [],
      cmsHint: 'MacCMS / 苹果CMS',
      hasM3u8,
      hasMp4,
    };
  }

  // 5. Detect SPA Proxy Aggregator API references (e.g. /api/proxy.php, CESHI_WEBHOME_SETTINGS)
  const proxyApiMatch = html.match(/(\/(?:api\/)?proxy\.php)\b/i);
  if (proxyApiMatch?.[1] || /CESHI_WEBHOME_SETTINGS/i.test(html)) {
    return {
      strategy: '脚本内置聚合代理 API 嗅探',
      apiEndpoint: proxyApiMatch?.[1] || '/api/proxy.php',
      sampleItems: [],
      categories: [],
      cmsHint: '聚合代理 API (Proxy JSON)',
      hasM3u8: true,
      hasMp4,
    };
  }

  return null;
}

export interface ProxyAggregatorExtractedData extends StructuredFallbackData {
  homeSource: string;
  directSourceNames: string[];
  siteTitle?: string;
  detailUrlPattern: string;
  searchUrlTemplate: string;
}

/**
 * Parses multi-source Proxy Aggregator JSON payloads (`/api/proxy.php?action=config`
 * + `/api/proxy.php?action=home`) used by modern SPA aggregator sites like 洛雪TV / Ceshi WebHome.
 */
export function extractProxyAggregatorPayload(
  homePayload: unknown,
  origin: string,
  apiPath = '/api/proxy.php',
  configPayload?: unknown
): ProxyAggregatorExtractedData | null {
  if (!homePayload || typeof homePayload !== 'object' || Array.isArray(homePayload)) {
    return null;
  }
  const homeRec = homePayload as Record<string, unknown>;
  const rawCategories = homeRec['categories'];
  if (!rawCategories || typeof rawCategories !== 'object' || Array.isArray(rawCategories)) {
    return null;
  }

  const cfgRec =
    configPayload && typeof configPayload === 'object' && !Array.isArray(configPayload)
      ? (configPayload as Record<string, unknown>)
      : {};
  const homeSource =
    typeof cfgRec['home_source'] === 'string' && cfgRec['home_source'].trim()
      ? cfgRec['home_source'].trim()
      : 'qilin';
  const officialSource =
    typeof cfgRec['official_source'] === 'string' ? cfgRec['official_source'].trim() : '';

  const directSourceNames: string[] = [];
  const rawSources = cfgRec['sources'];
  if (rawSources && typeof rawSources === 'object' && !Array.isArray(rawSources)) {
    for (const [srcKey, srcVal] of Object.entries(rawSources as Record<string, unknown>)) {
      if (!srcVal || typeof srcVal !== 'object' || Array.isArray(srcVal)) continue;
      const sObj = srcVal as Record<string, unknown>;
      const fmt = String(sObj['format'] || '').toLowerCase();
      const sName = String(sObj['name'] || srcKey).trim();
      const isOfficial =
        srcKey === officialSource ||
        /^(qilin|fy|official)$/i.test(srcKey) ||
        /官采|官方源/.test(sName);
      if (!isOfficial || fmt === 'xml') {
        directSourceNames.push(sName || srcKey);
      }
    }
  }

  const cleanApiPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  const cleanOrigin = origin.replace(/\/+$/, '');
  const categories: CategoryEntry[] = [];
  const sampleItems: SampleVideoItem[] = [];
  const seenCat = new Set<string>();
  const seenUrl = new Set<string>();
  let hasM3u8 = directSourceNames.length > 0;
  let hasMp4 = false;

  const catEntries = Object.entries(rawCategories as Record<string, unknown>);
  for (const [rawCatName, rawList] of catEntries) {
    if (!Array.isArray(rawList) || rawList.length === 0) continue;
    const cleanedCat = cleanCategoryLabel(rawCatName) || rawCatName.trim();
    if (!cleanedCat || isNoiseCategoryLabel(cleanedCat)) continue;
    const catKey = cleanedCat.toLowerCase();
    if (!seenCat.has(catKey) && categories.length < 30) {
      seenCat.add(catKey);
      categories.push({
        name: cleanedCat.slice(0, 18),
        path: `${cleanApiPath}?action=home&source=${encodeURIComponent(homeSource)}&cat=${encodeURIComponent(rawCatName.trim())}`,
        tvType: classifyTvType(cleanedCat, rawCatName),
      });
    }

    let pickedForCat = 0;
    for (const entry of rawList) {
      if (sampleItems.length >= 16 || pickedForCat >= 4) break;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      const rawId = item['id'] ?? item['vod_id'];
      const rawName = item['name'] ?? item['vod_name'] ?? item['title'];
      if (rawId === undefined || rawId === null || typeof rawName !== 'string') continue;
      const title = rawName.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      const idStr = String(rawId).trim();
      if (!title || !idStr) continue;

      const itemSource =
        typeof item['source'] === 'string' && item['source'].trim()
          ? item['source'].trim()
          : homeSource;
      const detailUrl = `${cleanOrigin}${cleanApiPath}?action=detail&source=${encodeURIComponent(itemSource)}&id=${encodeURIComponent(idStr)}`;
      if (seenUrl.has(detailUrl)) continue;
      seenUrl.add(detailUrl);

      const playRaw = String(item['play_url'] ?? item['vod_play_url'] ?? '');
      if (/\.m3u8/i.test(playRaw)) hasM3u8 = true;
      if (/\.mp4/i.test(playRaw)) hasMp4 = true;

      const posterRaw = item['pic'] ?? item['vod_pic'] ?? item['poster'] ?? item['cover'];
      const posterUrl = typeof posterRaw === 'string' ? normalizeSafeUrl(posterRaw, cleanOrigin) : '';
      const badgeRaw = item['remarks'] ?? item['vod_remarks'] ?? item['type'] ?? cleanedCat;
      const badge = typeof badgeRaw === 'string' ? badgeRaw.trim().slice(0, 28) : cleanedCat;

      sampleItems.push({
        title: title.slice(0, 80),
        url: detailUrl,
        posterUrl,
        badge,
      });
      pickedForCat++;
    }
  }

  if (sampleItems.length === 0 && categories.length === 0) return null;

  const siteTitle =
    (typeof cfgRec['home_title'] === 'string' && cfgRec['home_title'].trim()) ||
    (typeof cfgRec['site_name'] === 'string' && cfgRec['site_name'].trim()) ||
    undefined;

  return {
    strategy: `聚合代理 JSON 接口提取 (${cleanApiPath})`,
    apiEndpoint: cleanApiPath,
    sampleItems,
    categories,
    cmsHint: '聚合代理 API (Proxy JSON)',
    hasM3u8,
    hasMp4,
    homeSource,
    directSourceNames,
    siteTitle,
    detailUrlPattern: `${cleanApiPath}?action=detail&source={source}&id={id}`,
    searchUrlTemplate: `${cleanApiPath}?action=search&wd={query}`,
  };
}

/**
 * Parses arbitrary JSON API responses (e.g. MacCMS `/api.php/provide/vod`,
 * WordPress `/wp-json/wp/v2/posts`, or custom REST API responses copied from DevTools).
 */
export function extractItemsFromGenericJson(
  payload: unknown,
  baseUrl: string
): StructuredFallbackData {
  const sampleItems: SampleVideoItem[] = [];
  const categories: CategoryEntry[] = [];
  const seenUrls = new Set<string>();
  const seenCats = new Set<string>();
  let hasM3u8 = false;
  let hasMp4 = false;
  let cmsHint: string | undefined;

  const tryAddRecord = (obj: Record<string, unknown>) => {
    if (sampleItems.length >= 12) return;
    // MacCMS standard fields
    const titleVal =
      obj['vod_name'] ??
      obj['title'] ??
      obj['name'] ??
      obj['videoName'] ??
      (obj['title'] && typeof obj['title'] === 'object'
        ? (obj['title'] as Record<string, unknown>)['rendered']
        : undefined);
    const title =
      typeof titleVal === 'string'
        ? titleVal.replace(/<[^>]+>/g, '').trim()
        : typeof titleVal === 'object' && titleVal && 'rendered' in titleVal
          ? String((titleVal as Record<string, unknown>)['rendered']).replace(/<[^>]+>/g, '').trim()
          : '';
    if (!title || title.length > 100) return;

    const urlRaw =
      obj['vod_play_url'] ??
      obj['play_url'] ??
      obj['playUrl'] ??
      obj['url'] ??
      obj['link'] ??
      obj['slug'] ??
      obj['href'] ??
      obj['detailUrl'];
    let resolvedUrl = '';
    if (typeof urlRaw === 'string') {
      if (/\.m3u8/i.test(urlRaw)) hasM3u8 = true;
      if (/\.mp4/i.test(urlRaw)) hasMp4 = true;
      const firstUrlMatch = urlRaw.match(/https?:\/\/[^#$"'\\\s]+/i);
      if (firstUrlMatch) {
        resolvedUrl = normalizeSafeUrl(firstUrlMatch[0], baseUrl);
      } else if (urlRaw.startsWith('/')) {
        resolvedUrl = normalizeSafeUrl(urlRaw, baseUrl);
      }
    }
    if (!resolvedUrl && (typeof obj['vod_id'] === 'number' || typeof obj['vod_id'] === 'string')) {
      cmsHint = 'MacCMS / 苹果CMS (JSON API)';
      resolvedUrl = `${baseUrl.replace(/\/+$/, '')}/index.php/vod/detail/id/${encodeURIComponent(
        String(obj['vod_id'])
      )}.html`;
    }
    if (!resolvedUrl || seenUrls.has(resolvedUrl)) return;
    seenUrls.add(resolvedUrl);

    const posterRaw =
      obj['vod_pic'] ?? obj['poster'] ?? obj['cover'] ?? obj['pic'] ?? obj['image'] ?? obj['thumb'];
    const posterUrl =
      typeof posterRaw === 'string' ? normalizeSafeUrl(posterRaw, baseUrl) : '';
    const badgeRaw = obj['vod_remarks'] ?? obj['remarks'] ?? obj['badge'] ?? obj['quality'];

    sampleItems.push({
      title: title.slice(0, 80),
      url: resolvedUrl,
      posterUrl,
      badge: typeof badgeRaw === 'string' ? badgeRaw.trim().slice(0, 28) : '',
    });

    const catRaw = obj['type_name'] ?? obj['category'] ?? obj['cat'];
    if (typeof catRaw === 'string') {
      const cleanedCat = cleanCategoryLabel(catRaw);
      if (cleanedCat && !isNoiseCategoryLabel(cleanedCat) && !seenCats.has(cleanedCat.toLowerCase())) {
        seenCats.add(cleanedCat.toLowerCase());
        if (categories.length < 40) {
          categories.push({
            name: cleanedCat.slice(0, 18),
            path: obj['type_id'] ? `/?t=${encodeURIComponent(String(obj['type_id']))}` : '/',
            tvType: classifyTvType(cleanedCat, String(obj['type_id'] || '')),
          });
        }
      }
    }
  };

  let visited = 0;
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object' || visited > 1500) return;
    visited++;
    if (Array.isArray(node)) {
      for (const el of node.slice(0, 40)) {
        if (el && typeof el === 'object' && !Array.isArray(el)) {
          tryAddRecord(el as Record<string, unknown>);
        }
        walk(el);
      }
      return;
    }
    const rec = node as Record<string, unknown>;
    if (Array.isArray(rec['class'])) {
      for (const c of rec['class'].slice(0, 40)) {
        if (c && typeof c === 'object') {
          const catObj = c as Record<string, unknown>;
          const cname = cleanCategoryLabel(String(catObj['type_name'] || ''));
          const cid = catObj['type_id'];
          if (cname && !isNoiseCategoryLabel(cname) && !seenCats.has(cname.toLowerCase()) && categories.length < 40) {
            seenCats.add(cname.toLowerCase());
            categories.push({
              name: cname.slice(0, 18),
              path: cid ? `/api.php/provide/vod/?ac=videolist&t=${encodeURIComponent(String(cid))}` : '/',
              tvType: classifyTvType(cname, String(cid || '')),
            });
          }
        }
      }
    }
    tryAddRecord(rec);
    for (const val of Object.values(rec)) {
      if (val && typeof val === 'object') walk(val);
    }
  };

  walk(payload);

  return {
    strategy: cmsHint ? 'JSON API 自动提取 (MacCMS 接口)' : 'JSON 响应结构自动提取',
    sampleItems,
    categories,
    cmsHint,
    hasM3u8,
    hasMp4,
  };
}

/**
 * Parses a pasted `curl '...'` command (from browser DevTools → Network → Copy as cURL)
 * to extract target URL, Referer, User-Agent, and optional Cookie header without shell execution.
 */
export function parseCurlCommand(raw: string): {
  url: string;
  referer?: string;
  userAgent?: string;
  cookie?: string;
} | null {
  const trimmed = raw.trim();
  if (!/^curl\s+/i.test(trimmed)) return null;

  const urlMatch = trimmed.match(/['"](https?:\/\/[^'"]+)['"]/i) ||
    trimmed.match(/\s(https?:\/\/\S+)/i);
  if (!urlMatch?.[1]) return null;

  const findHeader = (headerName: string): string | undefined => {
    const re = new RegExp(`(?:-H|--header)\\s+['"]${headerName}\\s*:\\s*([^'"]+)['"]`, 'i');
    return trimmed.match(re)?.[1]?.trim();
  };

  return {
    url: urlMatch[1],
    referer: findHeader('referer'),
    userAgent: findHeader('user-agent'),
    cookie: findHeader('cookie'),
  };
}

/**
 * Parses XML sitemap / RSS feeds as a last-resort fallback to recover video
 * detail URLs and titles when HTML pages are protected or client-rendered.
 */
export function extractItemsFromXmlFeed(xml: string, baseUrl: string): SampleVideoItem[] {
  const $ = cheerio.load(xml, { xmlMode: true });
  const items: SampleVideoItem[] = [];
  const seen = new Set<string>();

  $('item').each((_, el) => {
    if (items.length >= 10) return;
    const node = $(el);
    const title = node.find('title').first().text().trim();
    const link = normalizeSafeUrl(node.find('link').first().text().trim(), baseUrl);
    if (title && link && !seen.has(link)) {
      seen.add(link);
      items.push({ title: title.slice(0, 80), url: link, posterUrl: '', badge: 'RSS' });
    }
  });

  if (items.length > 0) return items;

  $('url > loc').each((_, el) => {
    if (items.length >= 10) return;
    const loc = normalizeSafeUrl($(el).text().trim(), baseUrl);
    if (!loc || seen.has(loc)) return;
    if (/\/(vod|video|movie|watch|play|detail|anime|series|tv|drama)\b/i.test(loc)) {
      seen.add(loc);
      const slug = decodeURIComponent(
        new URL(loc).pathname.split('/').filter(Boolean).pop() || loc
      );
      items.push({ title: slug.slice(0, 60), url: loc, posterUrl: '', badge: 'Sitemap' });
    }
  });

  return items;
}

/**
 * Builds a complete `ExtractedSiteProfile` from pasted JSON API response text
 * when a site is encrypted/SPA/login-gated and HTML scraping cannot see video cards.
 */
export function buildProfileFromJsonPayload(
  sourceUrl: string,
  jsonText: string
): ExtractedSiteProfile {
  const safeBase = /^https?:\/\//i.test(sourceUrl) ? sourceUrl : `https://${sourceUrl}`;
  const parsedUrl = new URL(safeBase);
  const mainUrl = parsedUrl.origin;
  const domainHost = parsedUrl.hostname.replace(/^www\./, '');
  const domainSlug = domainHost.split('.')[0] || 'CustomApi';
  const parsed = JSON.parse(jsonText);
  const extracted = extractItemsFromGenericJson(parsed, mainUrl);

  const internalBase = sanitizeInternalName(domainSlug, 'CustomApi');
  const apiPath = `${parsedUrl.pathname}${parsedUrl.search}`;

  return {
    id: `site_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    enabled: true,
    sourceMode: 'html',
    name: domainHost,
    internalName: internalBase.endsWith('Provider') ? internalBase : `${internalBase}Provider`,
    mainUrl,
    description: `${domainHost} API JSON 自动解析视频源`,
    language: 'zh',
    iconUrl: `${mainUrl}/favicon.ico`,
    tvTypes: Array.from(
      new Set(
        extracted.categories
          .map((c) => c.tvType)
          .filter((t) => t !== 'Others')
      )
    ).length
      ? Array.from(
          new Set(extracted.categories.map((c) => c.tvType).filter((t) => t !== 'Others'))
        )
      : ['Movie', 'TvSeries'],
    cmsType: extracted.cmsHint || 'JSON API 接口源',
    searchUrlTemplate: apiPath.includes('/api.php/provide/vod')
      ? '/api.php/provide/vod/?ac=videolist&wd={query}'
      : '/search?q={query}',
    selectors: {
      listItem: 'json:list',
      title: 'vod_name, title, name',
      link: 'vod_id, url, link',
      poster: 'vod_pic, poster, cover',
      posterAttr: 'json',
      badge: 'vod_remarks, badge',
      episodeItem: 'vod_play_url',
      playerIframe: 'json:m3u8',
    },
    categories:
      extracted.categories.length > 0
        ? extracted.categories
        : [{ name: 'API 推荐', path: apiPath || '/', tvType: 'Movie' }],
    streamHints: {
      hasM3u8: Boolean(extracted.hasM3u8),
      hasMp4: Boolean(extracted.hasMp4),
      iframeHosts: [],
      playerPattern: extracted.hasM3u8
        ? 'JSON API 直连 HLS (.m3u8) 提取'
        : 'WebViewResolver 嗅探 + API 备用解析',
    },
    sampleItems: extracted.sampleItems,
    matchedCardCount: extracted.sampleItems.length,
    version: 1,
    status: extracted.sampleItems.length > 0 ? 1 : 3,
    warnings: [
      '已通过 JSON API 结构解析生成规则。编译 .cs3 时会自动内置多级播放解析链（含 player_aaaa 解密与 WebViewResolver 嗅探）。',
    ],
    extractedAt: new Date().toISOString(),
    apiEndpoint: apiPath || undefined,
    extractionStrategy: extracted.strategy,
    requiresWebView: !extracted.hasM3u8 && !extracted.hasMp4,
  };
}
