import * as cheerio from 'cheerio';
import { analyzeHtmlDocument, normalizeSafeUrl, proofreadCategories } from './extractor.ts';
import {
  extractEmbeddedStructuredData,
  extractItemsFromGenericJson,
  extractItemsFromXmlFeed,
  isAntiBotChallengeHtml,
  isSpaShellHtml,
} from './fallbackExtract.ts';
import {
  extractJsCookieGate,
  probeWorkingSearchRule,
  type GenericSearchFetcher,
  type SearchFetchOptions,
} from './searchEngine.ts';
import type { ExtractedSiteProfile } from '../types/cloudstream.ts';

export interface PipelineFetchOptions extends SearchFetchOptions {
  profile?: 'mobile' | 'desktop';
  acceptJsonOrXml?: boolean;
}

export type PipelineFetcher = (
  url: string,
  options?: PipelineFetchOptions
) => Promise<{ finalUrl: string; body: string; status?: number }>;

function mergeCookieHeader(existing?: string, extra?: string): string | undefined {
  const parts = [existing, extra]
    .map((s) => (s || '').trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  return Array.from(new Set(parts.flatMap((p) => p.split(';').map((x) => x.trim()).filter(Boolean)))).join('; ');
}

/**
 * Wraps a fetcher so lightweight client-side JS cookie gates (e.g. `ddys.run` `setCookie("pageLogin","ok")`)
 * are automatically detected, cached per origin, and retried transparently on both Web & Android APK.
 */
export function wrapFetcherWithCookieGate<
  T extends (url: string, options?: any) => Promise<{ finalUrl: string; body: string; status?: number }>
>(
  baseFetcher: T,
  initialCookies?: Record<string, string>
): { fetcher: T; discoveredCookies: Map<string, string> } {
  const discoveredCookies = new Map<string, string>(Object.entries(initialCookies || {}));

  const wrapped = (async (url: string, options?: PipelineFetchOptions) => {
    let origin = '';
    try {
      origin = new URL(url).origin;
    } catch {
      origin = '';
    }
    const cachedCookie = origin ? discoveredCookies.get(origin) : undefined;
    const effectiveCookie = mergeCookieHeader(options?.cookie, cachedCookie);
    const res = await baseFetcher(url, {
      ...options,
      ...(effectiveCookie ? { cookie: effectiveCookie } : {}),
    });

    const gateCookie = extractJsCookieGate(res.body);
    if (gateCookie && (!effectiveCookie || !effectiveCookie.includes(gateCookie))) {
      if (origin) discoveredCookies.set(origin, gateCookie);
      const retryCookie = mergeCookieHeader(effectiveCookie, gateCookie);
      return baseFetcher(url, {
        ...options,
        cookie: retryCookie,
      });
    }
    return res;
  }) as T;

  return { fetcher: wrapped, discoveredCookies };
}

/**
 * Enriches a parsed HTML profile with embedded structured data (JSON-LD, __NEXT_DATA__,
 * inline MacCMS API paths) and runs a final category proofread pass.
 * Works 100% offline for both pasted HTML and live-fetched documents.
 */
export function enrichHtmlProfile(
  html: string,
  sourceUrl: string,
  options?: {
    sourceMode?: 'live' | 'html' | 'sample';
    detailHtml?: string;
    playHtml?: string;
  }
): ExtractedSiteProfile {
  const combinedDetail = [options?.detailHtml, options?.playHtml].filter(Boolean).join('\n');
  let profile = analyzeHtmlDocument(html, sourceUrl, {
    sourceMode: options?.sourceMode || 'html',
    detailHtml: combinedDetail || undefined,
  });

  if (profile.matchedCardCount === 0 || !profile.streamHints.hasM3u8 || !profile.apiEndpoint) {
    const embedded = extractEmbeddedStructuredData(
      combinedDetail ? `${html}\n${combinedDetail}` : html,
      sourceUrl
    );
    if (embedded) {
      profile = {
        ...profile,
        cmsType: embedded.cmsHint || profile.cmsType,
        apiEndpoint: embedded.apiEndpoint || profile.apiEndpoint,
        extractionStrategy: embedded.strategy,
        sampleItems:
          profile.sampleItems.length > 0 ? profile.sampleItems : embedded.sampleItems,
        matchedCardCount: Math.max(profile.matchedCardCount, embedded.sampleItems.length),
        categories:
          profile.categories.length <= 1 && embedded.categories.length > 0
            ? embedded.categories
            : profile.categories,
        streamHints: {
          ...profile.streamHints,
          hasM3u8: profile.streamHints.hasM3u8 || Boolean(embedded.hasM3u8),
          hasMp4: profile.streamHints.hasMp4 || Boolean(embedded.hasMp4),
        },
      };
    }
  }

  // Final category proofreading pass so zero junk / slug-polluted items leak through
  const proofed = proofreadCategories(profile.categories, {
    name: profile.name,
    mainUrl: profile.mainUrl,
  });
  if (proofed.categories.length > 0) {
    profile = {
      ...profile,
      categories: proofed.categories,
    };
  }

  return profile;
}

/**
 * Probes same-origin public CMS JSON APIs (`api.php/provide/vod`, WordPress REST)
 * and XML feeds (`rss.xml`, `sitemap.xml`) when homepage HTML yields 0 cards or anti-bot block.
 */
export async function runCmsFallbackProbes(
  origin: string,
  profile: ExtractedSiteProfile,
  trace: string[],
  fetcher: PipelineFetcher
): Promise<ExtractedSiteProfile> {
  const probes: { path: string; kind: 'json' | 'xml'; label: string }[] = [
    {
      path: '/api.php/provide/vod/?ac=detail&pg=1',
      kind: 'json',
      label: 'MacCMS 公开详情 JSON 接口 (/api.php/provide/vod/?ac=detail)',
    },
    {
      path: '/api.php/provide/vod/?ac=videolist&pg=1',
      kind: 'json',
      label: 'MacCMS 公开列表 JSON 接口 (/api.php/provide/vod/?ac=videolist)',
    },
    {
      path: '/wp-json/wp/v2/posts?per_page=10',
      kind: 'json',
      label: 'WordPress REST 接口 (/wp-json/wp/v2/posts)',
    },
    { path: '/rss.xml', kind: 'xml', label: 'RSS 订阅源 (/rss.xml)' },
    { path: '/sitemap.xml', kind: 'xml', label: 'XML 站点地图 (/sitemap.xml)' },
  ];

  for (const probe of probes) {
    try {
      const target = `${origin}${probe.path}`;
      const res = await fetcher(target, {
        timeoutMs: 4500,
        profile: 'desktop',
        acceptJson: probe.kind === 'json',
        acceptJsonOrXml: true,
        referer: `${origin}/`,
      });

      if (probe.kind === 'json') {
        const trimmed = res.body.trim();
        if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue;
        const parsed = JSON.parse(trimmed);
        const extracted = extractItemsFromGenericJson(parsed, origin);
        if (extracted.sampleItems.length > 0) {
          trace.push(`已通过降级探测成功恢复：${probe.label}（${extracted.sampleItems.length} 条）`);
          const isMacApi = probe.path.includes('/api.php/provide/vod');
          const cleanCategories =
            extracted.categories.length > 0
              ? proofreadCategories(extracted.categories, {
                  name: profile.name,
                  mainUrl: origin,
                }).categories
              : profile.categories;

          return {
            ...profile,
            cmsType: extracted.cmsHint || profile.cmsType,
            apiEndpoint: isMacApi ? '/api.php/provide/vod/' : probe.path,
            extractionStrategy: extracted.strategy,
            categories: cleanCategories.length > 0 ? cleanCategories : profile.categories,
            sampleItems: extracted.sampleItems,
            matchedCardCount: Math.max(profile.matchedCardCount, extracted.sampleItems.length),
            streamHints: {
              ...profile.streamHints,
              hasM3u8: profile.streamHints.hasM3u8 || Boolean(extracted.hasM3u8),
              hasMp4: profile.streamHints.hasMp4 || Boolean(extracted.hasMp4),
              playerPattern: extracted.hasM3u8
                ? 'JSON API 直连 HLS (.m3u8) 提取'
                : profile.streamHints.playerPattern,
            },
            searchUrlTemplate: isMacApi
              ? '/api.php/provide/vod/?ac=detail&wd={query}'
              : profile.searchUrlTemplate,
            searchConfig: isMacApi
              ? {
                  method: 'GET',
                  paramName: 'wd',
                  responseType: 'json',
                  verified: true,
                  detailUrlPattern: profile.searchConfig?.detailUrlPattern,
                }
              : profile.searchConfig,
            status: 1,
            requiresWebView: !extracted.hasM3u8 && !extracted.hasMp4,
            fallbackTrace: trace,
          };
        }
      } else {
        const xmlItems = extractItemsFromXmlFeed(res.body, origin);
        if (xmlItems.length > 0) {
          trace.push(`已通过降级探测成功恢复：${probe.label}（${xmlItems.length} 条详情链接）`);
          return {
            ...profile,
            extractionStrategy: `${probe.label} 降级提取`,
            sampleItems: xmlItems,
            matchedCardCount: Math.max(profile.matchedCardCount, xmlItems.length),
            requiresWebView: true,
            fallbackTrace: trace,
            status: 3,
          };
        }
      }
    } catch {
      // Silently try next fallback probe
    }
  }

  trace.push('常规接口与站点地图均未返回公开列表，已自动开启 WebViewResolver 嗅探模式作为播放兜底');
  return {
    ...profile,
    requiresWebView: true,
    fallbackTrace: trace,
  };
}

/**
 * Finds the first likely play-page link (e.g. `/vodplay/123-1-1.html`) inside a detail page
 * so the detail probe can also inspect the actual video player markup (`player_aaaa` / iframe / m3u8).
 */
function findPlayLinkInDetailHtml(detailHtml: string, detailUrl: string): string | null {
  const $ = cheerio.load(detailHtml);
  const origin = new URL(detailUrl).origin;
  const selectors = [
    '.module-play-list-link',
    '.hl-plays-list a',
    '.anthology-list-play a',
    '.stui-content__playlist a',
    '.myui-content__list a',
    '.fed-play-item a',
    '.episodios a',
    'a[href*="/vodplay/"]',
    'a[href*="/vod/play/"]',
    'a[href*="/player/"]',
    'a[href*="/play/"]',
  ];
  for (const sel of selectors) {
    const href = $(sel).first().attr('href')?.trim();
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue;
    const resolved = normalizeSafeUrl(href, detailUrl);
    if (resolved && resolved.startsWith(origin) && resolved !== detailUrl) {
      return resolved;
    }
  }
  return null;
}

/**
 * Unified 5-Stage Site Extraction Pipeline used identically by:
 * - Backend Express `/api/extract`
 * - Standalone Android APK `clientExtract.ts` (via `CapacitorHttp`)
 *
 * Stages:
 * 1. Mobile + Desktop UA HTML fetch
 * 2. DOM + embedded JSON-LD/__NEXT_DATA__ analysis
 * 3. Public CMS JSON API / RSS / Sitemap fallback probes (if needed)
 * 4. Detail + Play page probe (episodes, player_aaaa, iframe, .m3u8)
 * 5. Live Search Endpoint Verification using real titles from `sampleItems`
 */
export async function runUnifiedSiteExtraction(
  targetUrl: string,
  rawFetcher: PipelineFetcher,
  options?: {
    includeDetailProbe?: boolean;
    includeSearchProbe?: boolean;
  }
): Promise<ExtractedSiteProfile> {
  const includeDetailProbe = options?.includeDetailProbe !== false;
  const includeSearchProbe = options?.includeSearchProbe !== false;
  const trace: string[] = [];
  const { fetcher, discoveredCookies } = wrapFetcherWithCookieGate(rawFetcher);

  // Stage 1: Mobile UA fetch
  let fetched = await fetcher(targetUrl, {
    timeoutMs: 10000,
    profile: 'mobile',
  });
  trace.push('Stage 1 移动端请求已获取 HTML');

  let initialProfile = enrichHtmlProfile(fetched.body, fetched.finalUrl, {
    sourceMode: 'live',
  });

  // Stage 2: Retry with Desktop Chrome UA if 0 cards / anti-bot / SPA shell
  if (
    initialProfile.matchedCardCount === 0 ||
    isAntiBotChallengeHtml(fetched.body) ||
    isSpaShellHtml(fetched.body)
  ) {
    try {
      const desktopFetched = await fetcher(targetUrl, {
        timeoutMs: 10000,
        profile: 'desktop',
      });
      const desktopProfile = enrichHtmlProfile(desktopFetched.body, desktopFetched.finalUrl, {
        sourceMode: 'live',
      });
      if (desktopProfile.matchedCardCount > initialProfile.matchedCardCount) {
        fetched = desktopFetched;
        initialProfile = desktopProfile;
        trace.push('Stage 2 切换桌面端浏览器请求头后命中更多视频卡片');
      } else {
        trace.push('Stage 2 桌面端请求头重试未获得更多卡片，继续执行结构化降级');
      }
    } catch {
      trace.push('Stage 2 桌面端重试失败，继续执行结构化降级');
    }
  }

  // Stage 3: Detail & Play page probe (inspects episode list + player_aaaa / .m3u8 / iframe)
  let detailHtml: string | undefined;
  let playHtml: string | undefined;
  const origin = new URL(fetched.finalUrl).origin;
  const autoCookie = discoveredCookies.get(origin);
  if (autoCookie) {
    trace.push(`已自动识别并解锁前端 Cookie 访问门禁 (${autoCookie})`);
  }

  if (includeDetailProbe && initialProfile.sampleItems.length > 0) {
    const firstItemUrl = initialProfile.sampleItems[0].url;
    try {
      if (new URL(firstItemUrl).origin === origin) {
        const detailRes = await fetcher(firstItemUrl, {
          timeoutMs: 5500,
          profile: 'desktop',
          referer: fetched.finalUrl,
        });
        detailHtml = detailRes.body;
        trace.push('Stage 3 详情页探测完成（已提取选集与播放器结构）');

        const playUrl = findPlayLinkInDetailHtml(detailHtml, detailRes.finalUrl || firstItemUrl);
        if (playUrl && !/player_aaaa|\.m3u8/i.test(detailHtml)) {
          try {
            const playRes = await fetcher(playUrl, {
              timeoutMs: 4500,
              profile: 'desktop',
              referer: detailRes.finalUrl || firstItemUrl,
            });
            playHtml = playRes.body;
            trace.push('Stage 3b 播放页探测完成（已检测视频流与嵌入播放器）');
          } catch {
            // Play page probe is best-effort
          }
        }
      }
    } catch {
      // Detail probe is best-effort
    }
  }

  let finalProfile: ExtractedSiteProfile =
    detailHtml || playHtml
      ? enrichHtmlProfile(fetched.body, fetched.finalUrl, {
          sourceMode: 'live',
          detailHtml,
          playHtml,
        })
      : initialProfile;

  // Stage 4: Fallback CMS JSON API / RSS / Sitemap probe if still 0 cards or anti-bot/SPA
  if (
    finalProfile.matchedCardCount === 0 ||
    isAntiBotChallengeHtml(fetched.body) ||
    isSpaShellHtml(fetched.body)
  ) {
    finalProfile = await runCmsFallbackProbes(origin, finalProfile, trace, fetcher);
  } else {
    finalProfile = {
      ...finalProfile,
      extractionStrategy: finalProfile.extractionStrategy || 'HTML DOM 自动解析',
      requiresWebView: !finalProfile.streamHints.hasM3u8 && !finalProfile.streamHints.hasMp4,
    };
  }

  // Stage 5: Live Search Endpoint Verification using real titles from `sampleItems`
  if (includeSearchProbe) {
    const searchFetcher: GenericSearchFetcher = async (url, opts) => {
      const res = await fetcher(url, {
        method: opts?.method || 'GET',
        body: opts?.body,
        timeoutMs: opts?.timeoutMs ?? 4000,
        profile: 'desktop',
        acceptJson: opts?.acceptJson,
        acceptJsonOrXml: opts?.acceptJson,
        referer: opts?.referer || `${origin}/`,
        cookie: opts?.cookie,
      });
      return { finalUrl: res.finalUrl, body: res.body, status: res.status };
    };

    const searchResult = await probeWorkingSearchRule(finalProfile, searchFetcher, {
      html: fetched.body,
      maxCandidates: 6,
      timeoutMs: 4000,
    });
    trace.push(...searchResult.trace);
    finalProfile = {
      ...finalProfile,
      searchUrlTemplate: searchResult.searchUrlTemplate,
      apiEndpoint: searchResult.apiEndpoint || finalProfile.apiEndpoint,
      searchConfig: {
        ...searchResult.searchConfig,
        ...(autoCookie ? { autoCookie } : {}),
      },
    };
  } else if (autoCookie) {
    finalProfile = {
      ...finalProfile,
      searchConfig: {
        method: finalProfile.searchConfig?.method || 'GET',
        responseType: finalProfile.searchConfig?.responseType || 'html',
        verified: Boolean(finalProfile.searchConfig?.verified),
        ...finalProfile.searchConfig,
        autoCookie,
      },
    };
  }

  return {
    ...finalProfile,
    fallbackTrace: trace,
  };
}
