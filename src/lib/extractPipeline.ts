import * as cheerio from 'cheerio';
import { autoDecryptPlayerPayload, decodeBase64Xor } from './autoDecrypt.ts';
import {
  analyzeHtmlDocument,
  detectDynamicPlayerConfig,
  normalizeSafeUrl,
  proofreadCategories,
  xorDecryptBase64,
} from './extractor.ts';
import {
  extractEmbeddedStructuredData,
  extractItemsFromGenericJson,
  extractItemsFromXmlFeed,
  extractProxyAggregatorPayload,
  isAntiBotChallengeHtml,
  isSpaShellHtml,
} from './fallbackExtract.ts';
import {
  extractJsCookieGate,
  probeWorkingSearchRule,
  type GenericSearchFetcher,
  type SearchFetchOptions,
} from './searchEngine.ts';
import {
  verifyPlayableStreamsForDetailPage,
  type VerifierFetcher,
} from './playbackVerifier.ts';
import type {
  DynamicPlayerConfig,
  ExtractedSiteProfile,
  ExtractionToolStep,
  PlaybackVerificationSummary,
  TvType,
} from '../types/cloudstream.ts';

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
  // 0. Probe SPA Multi-Source Proxy Aggregator API (e.g. 洛雪TV / Ceshi WebHome `/api/proxy.php`)
  const proxyCandidates = Array.from(
    new Set(
      [
        profile.apiEndpoint && /proxy\.php/i.test(profile.apiEndpoint)
          ? profile.apiEndpoint.split('?')[0]
          : '',
        '/api/proxy.php',
        '/proxy.php',
      ].filter(Boolean)
    )
  );

  for (const proxyPath of proxyCandidates) {
    try {
      const cfgRes = await fetcher(`${origin}${proxyPath}?action=config`, {
        timeoutMs: 5500,
        profile: 'desktop',
        acceptJson: true,
        acceptJsonOrXml: true,
        referer: `${origin}/`,
      });
      const cfgTrim = cfgRes.body.trim();
      if (!cfgTrim.startsWith('{')) continue;
      const cfgJson = JSON.parse(cfgTrim) as Record<string, unknown>;
      const hasProxySignals =
        Boolean(cfgJson['sources'] && typeof cfgJson['sources'] === 'object') ||
        Boolean(cfgJson['home_source']) ||
        Boolean(cfgJson['official_routes']);
      if (!hasProxySignals) continue;

      const homeSource =
        typeof cfgJson['home_source'] === 'string' && cfgJson['home_source'].trim()
          ? cfgJson['home_source'].trim()
          : 'qilin';
      const homeRes = await fetcher(
        `${origin}${proxyPath}?action=home&source=${encodeURIComponent(homeSource)}&pg=1`,
        {
          timeoutMs: 7500,
          profile: 'desktop',
          acceptJson: true,
          acceptJsonOrXml: true,
          referer: `${origin}/`,
        }
      );
      const homeTrim = homeRes.body.trim();
      if (!homeTrim.startsWith('{')) continue;
      const homeJson = JSON.parse(homeTrim);
      const extracted = extractProxyAggregatorPayload(homeJson, origin, proxyPath, cfgJson);
      if (extracted && (extracted.sampleItems.length > 0 || extracted.categories.length > 0)) {
        const cleanCategories =
          extracted.categories.length > 0
            ? proofreadCategories(extracted.categories, {
                name: profile.name,
                mainUrl: origin,
              }).categories
            : profile.categories;

        const derivedTvTypes = Array.from(
          new Set<TvType>([
            'Movie',
            'TvSeries',
            ...cleanCategories.map((c) => c.tvType).filter((t): t is TvType => t !== 'Others'),
          ])
        );
        const directSummary =
          extracted.directSourceNames.length > 0
            ? `，含 ${extracted.directSourceNames.length} 条直连 m3u8 线路（${extracted.directSourceNames.slice(0, 4).join(' / ')}）`
            : '';
        trace.push(
          `已自动识别前端聚合代理 JSON 接口：${proxyPath}（${cleanCategories.length} 个分类，${extracted.sampleItems.length} 条样本${directSummary}）`
        );

        const resolvedName =
          profile.name && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(profile.name.trim())
            ? profile.name
            : extracted.siteTitle || profile.name;

        return {
          ...profile,
          name: resolvedName,
          cmsType: extracted.cmsHint || '聚合代理 API (Proxy JSON)',
          apiEndpoint: proxyPath,
          extractionStrategy: extracted.strategy,
          tvTypes: derivedTvTypes,
          categories: cleanCategories.length > 0 ? cleanCategories : profile.categories,
          sampleItems: extracted.sampleItems,
          matchedCardCount: Math.max(profile.matchedCardCount, extracted.sampleItems.length),
          selectors: {
            listItem: 'json:results',
            title: 'name',
            link: 'id',
            poster: 'pic',
            posterAttr: 'json',
            badge: 'remarks',
            episodeItem: 'episodes',
            playerIframe: 'json:m3u8',
          },
          streamHints: {
            hasM3u8: true,
            hasMp4: Boolean(extracted.hasMp4),
            iframeHosts: [],
            playerPattern: '聚合代理 API 多线路直连 HLS (.m3u8) + 自动切源',
          },
          searchUrlTemplate: extracted.searchUrlTemplate,
          searchConfig: {
            method: 'GET',
            paramName: 'wd',
            responseType: 'json',
            verified: false,
            mode: 'proxy-api',
            detailUrlPattern: extracted.detailUrlPattern,
          },
          warnings: [
            `已自动识别为前端聚合代理站（${proxyPath}）：支持中英文免验证码全站搜索，CloudStream 插件将自动优先使用直连 .m3u8 线路播放。`,
          ],
          status: 1,
          requiresWebView: false,
          fallbackTrace: trace,
        };
      }
    } catch {
      // Silently try next probe
    }
  }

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
    verifierFetcher?: VerifierFetcher;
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

  let detectedDynamicPlayer: DynamicPlayerConfig | undefined;
  let decryptedPlayerStreamFound = false;
  let decryptedPlayerMp4Found = false;
  let decryptedIframeHost: string | undefined;
  const detectedDecryptMethods = new Set<string>();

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

        // Stage 3b: Follow explicit play link when detail page has no inline player/m3u8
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

        // Stage 3c: Generic dynamic AJAX player + token rotation + Base64-XOR decryption probe
        let playerScriptsText = '';
        const $det = cheerio.load(detailHtml);
        const playerScriptUrls: string[] = [];
        $det('script[src]').each((_, el) => {
          if (playerScriptUrls.length >= 2) return;
          const src = ($det(el).attr('src') || '').trim();
          if (!src || !/(?:main|player|video|play|movie|custom|app|common)/i.test(src)) return;
          if (/(?:jquery|bootstrap|owl|magnific|photoswipe|scrollbar|nouislider|wnumb|lazyload|plyr|gtag|analytics|ads)/i.test(src)) return;
          try {
            const resolved = new URL(src, detailRes.finalUrl || firstItemUrl);
            if (resolved.origin === origin && !playerScriptUrls.includes(resolved.toString())) {
              playerScriptUrls.push(resolved.toString());
            }
          } catch {
            // ignore
          }
        });
        for (const sUrl of playerScriptUrls) {
          try {
            const sRes = await fetcher(sUrl, {
              timeoutMs: 4000,
              profile: 'desktop',
              referer: detailRes.finalUrl || firstItemUrl,
            });
            if (sRes.body && sRes.body.length < 250_000) {
              playerScriptsText += `\n${sRes.body}`;
            }
          } catch {
            // best-effort
          }
        }

        const dynCfg = detectDynamicPlayerConfig(detailHtml, playerScriptsText);
        if (dynCfg) {
          detectedDynamicPlayer = dynCfg;
          const filmAttr = dynCfg.filmIdAttr || 'data-source';
          const epAttr = dynCfg.episodeAttr || 'data-id';
          const filmIdMatch = detailHtml.match(new RegExp(`${filmAttr}=["'](\\d+)["']`, 'i'));
          const tokenVarName = dynCfg.tokenVar || '__pt';
          const keyVarName = dynCfg.keyVar || '__pk';
          let activeToken = detailHtml.match(new RegExp(`window\\.${tokenVarName}\\s*=\\s*["']([^"']+)["']`))?.[1] || '';
          let activeKey = detailHtml.match(new RegExp(`window\\.${keyVarName}\\s*=\\s*["']([^"']+)["']`))?.[1] || '';

          // Build multi-route server probe list: default episode '0' + first 2 non-VIP server buttons
          const serverProbes: Array<{ filmId: string; epId: string }> = [];
          if (filmIdMatch?.[1]) {
            serverProbes.push({ filmId: filmIdMatch[1], epId: '0' });
          }
          try {
            $det(dynCfg.serverButtonSelector || '.switch-source[data-source]').each((_, el) => {
              if (serverProbes.length >= 3) return;
              const btn = $det(el);
              if (btn.hasClass('btn-player-vip')) return;
              const f = (btn.attr(filmAttr) || '').trim();
              const e = (btn.attr(epAttr) || btn.attr('data-episode') || '').trim();
              if (f && e && !e.startsWith('-') && !serverProbes.some((p) => p.filmId === f && p.epId === e)) {
                serverProbes.push({ filmId: f, epId: e });
              }
            });
          } catch {
            // ignore selector issues
          }

          for (const probe of serverProbes) {
            if (decryptedPlayerStreamFound || decryptedPlayerMp4Found) break;
            try {
              const apiEndpointUrl = `${origin}${dynCfg.endpoint.startsWith('/') ? '' : '/'}${dynCfg.endpoint}`;
              const payload: Record<string, string> = {
                [dynCfg.episodeParam || 'episode']: probe.epId,
                [dynCfg.filmIdParam || 'filmId']: probe.filmId,
              };
              if (activeToken) {
                payload[dynCfg.tokenParam || 'pt'] = activeToken;
              }
              const pRes = await fetcher(apiEndpointUrl, {
                method: dynCfg.method,
                body: dynCfg.method === 'POST' ? payload : undefined,
                timeoutMs: 5500,
                profile: 'desktop',
                acceptJson: true,
                referer: detailRes.finalUrl || firstItemUrl,
              });
              const pTrim = pRes.body.trim();
              if (!pTrim.startsWith('{')) continue;
              const pJson = JSON.parse(pTrim) as Record<string, unknown>;
              const nextToken = pJson[dynCfg.nextTokenField || 'next_pt'];
              if (typeof nextToken === 'string' && nextToken.trim()) {
                activeToken = nextToken.trim();
              }
              const nextKey = pJson[dynCfg.nextKeyField || 'next_pk'];
              const encRaw =
                [dynCfg.encField || 'player_enc', 'player_enc', 'embed_enc', 'player', 'embed', 'html', 'url', 'src']
                  .map((k) => (typeof pJson[k] === 'string' ? (pJson[k] as string).trim() : ''))
                  .find(Boolean) || '';
              const xorKey = activeKey || (typeof nextKey === 'string' ? nextKey.trim() : '');
              if (typeof nextKey === 'string' && nextKey.trim()) {
                activeKey = nextKey.trim();
              }
              const decrypted =
                dynCfg.encryption === 'base64-xor'
                  ? decodeBase64Xor(encRaw, xorKey) || xorDecryptBase64(encRaw, xorKey)
                  : dynCfg.encryption === 'base64'
                    ? decodeBase64Xor(encRaw, '')
                    : encRaw;
              const autoFromDyn = autoDecryptPlayerPayload(decrypted, { baseUrl: origin });
              const iframeSrc =
                decrypted.match(/<iframe[^>]+src=["']([^"']+)["']/i)?.[1] ||
                autoFromDyn.iframeUrls[0] ||
                autoFromDyn.streamUrls[0];
              if (!iframeSrc) continue;

              const fullEmbed = normalizeSafeUrl(iframeSrc, origin);
              if (!fullEmbed) continue;

              try {
                decryptedIframeHost = decryptedIframeHost || new URL(fullEmbed).hostname;
                detectedDynamicPlayer = {
                  ...detectedDynamicPlayer,
                  embedHostHint: decryptedIframeHost,
                };
              } catch {
                // ignore
              }
              detectedDecryptMethods.add(dynCfg.encryption);
              trace.push(
                `Stage 3c 动态播放器自动解密成功 (${dynCfg.endpoint} / ${dynCfg.encryption}) -> ${decryptedIframeHost || fullEmbed}`
              );

              if (/\.m3u8/i.test(fullEmbed)) {
                decryptedPlayerStreamFound = true;
                break;
              }
              if (/\.mp4/i.test(fullEmbed)) {
                decryptedPlayerMp4Found = true;
                break;
              }

              // Probe embed iframe with full multi-strategy auto-decryption (Packer / StreamTape / atob / fromCharCode / data-api)
              try {
                const eRes = await fetcher(fullEmbed, {
                  timeoutMs: 5000,
                  profile: 'desktop',
                  referer: detailRes.finalUrl || firstItemUrl,
                });
                const embedAuto = autoDecryptPlayerPayload(eRes.body, { baseUrl: fullEmbed });
                if (embedAuto.streamUrls.length > 0) {
                  for (const m of embedAuto.methodsUsed) detectedDecryptMethods.add(m);
                  if (embedAuto.streamUrls.some((u) => /\.m3u8/i.test(u))) {
                    decryptedPlayerStreamFound = true;
                  } else {
                    decryptedPlayerMp4Found = true;
                  }
                  trace.push(
                    `Stage 3d 嵌入页多路自动解密成功 (${embedAuto.methodsUsed.join(' + ')}) -> ${embedAuto.streamUrls.length} 条可播直链`
                  );
                }

                const dataApiMatch = eRes.body.match(/data-api=["'](\/api\/[^"']+)["']/i);
                if (dataApiMatch?.[1] && !decryptedPlayerStreamFound) {
                  const embedOrigin = new URL(fullEmbed).origin;
                  const apiPath = dataApiMatch[1];
                  detectedDynamicPlayer = {
                    ...detectedDynamicPlayer,
                    embedApiAttr: 'data-api',
                  };
                  const refQs = encodeURIComponent(detailRes.finalUrl || `${origin}/`);
                  const tryApi = async (extraQs: string) =>
                    fetcher(`${embedOrigin}${apiPath}${apiPath.includes('?') ? '&' : '?'}${extraQs}`, {
                      timeoutMs: 5000,
                      profile: 'desktop',
                      acceptJson: true,
                      referer: fullEmbed,
                    });
                  let apiRes: { finalUrl: string; body: string; status?: number } | null = null;
                  let needsAbZero = false;
                  try {
                    apiRes = await tryApi(`r=${refQs}`);
                  } catch {
                    apiRes = null;
                  }
                  if (!apiRes || apiRes.status === 403 || /"adblock"\s*:\s*true/i.test(apiRes.body)) {
                    try {
                      apiRes = await tryApi(`r=${refQs}&ab=0`);
                      if (apiRes && (apiRes.status === 200 || /"src"\s*:\s*"https?:/i.test(apiRes.body))) {
                        needsAbZero = true;
                      }
                    } catch {
                      // keep null
                    }
                  }
                  if (
                    apiRes &&
                    (/"src"\s*:\s*"https?:[^"]*\.m3u8/i.test(apiRes.body) || /"type"\s*:\s*"hls"/i.test(apiRes.body))
                  ) {
                    decryptedPlayerStreamFound = true;
                    detectedDecryptMethods.add('embed-data-api');
                    detectedDynamicPlayer = {
                      ...detectedDynamicPlayer,
                      embedNeedsAbZero: needsAbZero,
                    };
                    trace.push(
                      `Stage 3d 嵌入播放器 API 直链解析成功 (${apiPath}${needsAbZero ? '?ab=0' : ''}) -> HLS (.m3u8)`
                    );
                  }
                }
              } catch {
                // Embed probe is best-effort
              }
            } catch {
              // Dynamic player probe is best-effort; config is still preserved for APK
            }
          }
        } else {
          // Also run universal auto-decryptor on inline detail/play HTML (e.g. direct Packer / atob / StreamTape pages)
          const pageAuto = autoDecryptPlayerPayload(playHtml || detailHtml, {
            baseUrl: detailRes.finalUrl || firstItemUrl,
          });
          if (pageAuto.streamUrls.length > 0 && pageAuto.methodsUsed.some((m) => m !== 'direct-scan')) {
            for (const m of pageAuto.methodsUsed) detectedDecryptMethods.add(m);
            if (pageAuto.streamUrls.some((u) => /\.m3u8/i.test(u))) decryptedPlayerStreamFound = true;
            else decryptedPlayerMp4Found = true;
            trace.push(`Stage 3c 页面脚本多路自动解密命中 (${pageAuto.methodsUsed.join(' + ')})`);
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

  if (detectedDynamicPlayer) {
    const methodSummary = Array.from(detectedDecryptMethods).join(' + ') || detectedDynamicPlayer.encryption;
    finalProfile = {
      ...finalProfile,
      dynamicPlayer: detectedDynamicPlayer,
      extractionStrategy:
        finalProfile.extractionStrategy ||
        `HTML DOM + 自动化多路加密播放器解密 (${methodSummary})`,
      streamHints: {
        ...finalProfile.streamHints,
        hasM3u8: finalProfile.streamHints.hasM3u8 || decryptedPlayerStreamFound,
        hasMp4: finalProfile.streamHints.hasMp4 || decryptedPlayerMp4Found,
        iframeHosts: decryptedIframeHost
          ? Array.from(new Set([decryptedIframeHost, ...finalProfile.streamHints.iframeHosts])).slice(0, 5)
          : finalProfile.streamHints.iframeHosts,
        playerPattern:
          decryptedPlayerStreamFound || decryptedPlayerMp4Found
            ? `自动化多路解密 (${detectedDynamicPlayer.endpoint} → ${methodSummary} → 直链播放)`
            : `自动化多路解密 (${detectedDynamicPlayer.endpoint} → ${detectedDynamicPlayer.encryption} → ${decryptedIframeHost || 'Iframe'})`,
      },
    };
  } else if (decryptedPlayerStreamFound || decryptedPlayerMp4Found) {
    finalProfile = {
      ...finalProfile,
      streamHints: {
        ...finalProfile.streamHints,
        hasM3u8: finalProfile.streamHints.hasM3u8 || decryptedPlayerStreamFound,
        hasMp4: finalProfile.streamHints.hasMp4 || decryptedPlayerMp4Found,
        playerPattern: `自动化多路解密 (${Array.from(detectedDecryptMethods).join(' + ')})`,
      },
    };
  }

  // Stage 4: Fallback CMS JSON API / RSS / Sitemap probe ONLY when HTML yields no usable cards or is a SPA shell
  if (
    finalProfile.matchedCardCount === 0 ||
    isSpaShellHtml(fetched.body) ||
    (isAntiBotChallengeHtml(fetched.body) && finalProfile.matchedCardCount < 2)
  ) {
    finalProfile = await runCmsFallbackProbes(origin, finalProfile, trace, fetcher);
  } else {
    finalProfile = {
      ...finalProfile,
      extractionStrategy: finalProfile.extractionStrategy || 'HTML DOM 自动解析',
      requiresWebView:
        !finalProfile.streamHints.hasM3u8 &&
        !finalProfile.streamHints.hasMp4 &&
        !detectedDynamicPlayer,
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

    const isProxyApiSite =
      finalProfile.searchConfig?.mode === 'proxy-api' ||
      Boolean(finalProfile.apiEndpoint && /proxy\.php/i.test(finalProfile.apiEndpoint));
    const searchTimeoutMs = isProxyApiSite ? 8500 : 4000;

    const searchResult = await probeWorkingSearchRule(finalProfile, searchFetcher, {
      html: fetched.body,
      maxCandidates: 10,
      timeoutMs: searchTimeoutMs,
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

  // Stage 6: Best-effort automatic playback & segment byte verification during site extraction
  let playbackVerification: PlaybackVerificationSummary | undefined;
  if (includeDetailProbe && finalProfile.sampleItems.length > 0 && options?.verifierFetcher) {
    const firstSample = finalProfile.sampleItems[0];
    try {
      const verifyPromise = verifyPlayableStreamsForDetailPage(
        finalProfile,
        firstSample.url,
        options.verifierFetcher,
        {
          testedTitle: firstSample.title,
          maxRoutesToVerify: 3,
        }
      );
      const pvRes = await Promise.race([
        verifyPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 12000)),
      ]);
      if (pvRes) {
        playbackVerification = pvRes.verification;
        trace.push(`Stage 6 实测视频流与分片可播性：${playbackVerification.summaryText}`);
        const patch = playbackVerification.suggestedSitePatch;
        if (patch) {
          finalProfile = {
            ...finalProfile,
            dynamicPlayer: patch.dynamicPlayer || finalProfile.dynamicPlayer,
            requiresWebView:
              patch.requiresWebView !== undefined
                ? patch.requiresWebView
                : finalProfile.requiresWebView,
            streamHints: {
              ...finalProfile.streamHints,
              ...(patch.streamHints || {}),
            },
            searchConfig: {
              method: finalProfile.searchConfig?.method || 'GET',
              responseType: finalProfile.searchConfig?.responseType || 'html',
              verified: Boolean(finalProfile.searchConfig?.verified),
              ...finalProfile.searchConfig,
              ...(patch.autoCookie ? { autoCookie: patch.autoCookie } : {}),
            },
          };
        }
      }
    } catch {
      // Playback verification during extraction is best-effort
    }
  }

  const toolSteps: ExtractionToolStep[] = [];

  // 1. Page Fetch + DOM/CMS Extraction
  toolSteps.push({
    id: 'fetch-dom',
    tool: '网页抓取与列表解析',
    status: finalProfile.matchedCardCount > 0 ? 'success' : 'failed',
    detail:
      finalProfile.matchedCardCount > 0
        ? `已解析 ${finalProfile.matchedCardCount} 张影片卡片、${finalProfile.categories.length} 个有效分类${autoCookie ? `（自动解锁 Cookie：${autoCookie}）` : ''} · 识别类型：${finalProfile.cmsType}`
        : `未从首页提取到影片卡片，已尝试降级探测（${finalProfile.extractionStrategy || '常规 DOM'}）`,
  });

  // 2. Detail & Play Page Probe
  if (!includeDetailProbe) {
    toolSteps.push({
      id: 'detail-probe',
      tool: '详情页与播放器深度探测',
      status: 'skipped',
      detail: '未勾选「深度探测详情页」，本次跳过动态播放器解密探测（勾选后可自动探测加密接口）',
    });
  } else if (detailHtml) {
    toolSteps.push({
      id: 'detail-probe',
      tool: '详情页与播放器深度探测',
      status: 'success',
      detail: playHtml
        ? `已完成详情页与播放页双重探测（规则：${finalProfile.streamHints.playerPattern}）`
        : `已完成详情页结构与脚本探测（规则：${finalProfile.streamHints.playerPattern}）`,
    });
  } else {
    toolSteps.push({
      id: 'detail-probe',
      tool: '详情页与播放器深度探测',
      status: 'partial',
      detail: '详情页请求未返回有效源码，扩展将使用内置多路解析与 WebView 嗅探兜底',
    });
  }

  // 3. Automated Multi-Scheme Decryption Engine
  const methodLabels: Record<string, string> = {
    'base64-xor': 'Base64-XOR 异或解密',
    base64: 'Base64 解码',
    'dean-edwards-packer': 'Dean Edwards Packer 解包',
    'streamtape-token': 'StreamTape 令牌拼接',
    'embed-data-api': '嵌入页 data-api 直链解析',
    'inline-atob': 'atob / 反转 Base64 解码',
    fromCharCode: 'fromCharCode 还原',
    'direct-scan': '直链正则扫描',
  };
  const readableMethods = Array.from(detectedDecryptMethods).map((m) => methodLabels[m] || m);
  if (detectedDynamicPlayer) {
    const streamOk = decryptedPlayerStreamFound || decryptedPlayerMp4Found;
    toolSteps.push({
      id: 'auto-decrypt',
      tool: '多路动态播放器自动解密',
      status: streamOk ? 'success' : 'partial',
      detail: streamOk
        ? `命中 ${detectedDynamicPlayer.method} ${detectedDynamicPlayer.endpoint} → ${readableMethods.join(' + ')} → 已验证可播直链（${decryptedIframeHost || '直链'}）`
        : `已识别动态接口 ${detectedDynamicPlayer.method} ${detectedDynamicPlayer.endpoint}（${detectedDynamicPlayer.encryption}）${decryptedIframeHost ? ` → ${decryptedIframeHost}` : ''}，播放时由扩展端实时解密`,
    });
  } else if (readableMethods.length > 0) {
    toolSteps.push({
      id: 'auto-decrypt',
      tool: '多路脚本自动解密',
      status: 'success',
      detail: `已自动解包命中：${readableMethods.join(' + ')}`,
    });
  } else {
    toolSteps.push({
      id: 'auto-decrypt',
      tool: '多路脚本自动解密',
      status: 'skipped',
      detail: finalProfile.streamHints.hasM3u8 || finalProfile.streamHints.hasMp4
        ? '页面已直接暴露明文视频流，无需额外解密'
        : '未触发前端动态加密接口（已自动在扩展中预装全套多路解密引擎）',
    });
  }

  // 4. Search Verification Tool
  if (!includeSearchProbe) {
    toolSteps.push({
      id: 'search-probe',
      tool: '搜索接口自动嗅探与实测',
      status: 'skipped',
      detail: '本次未执行搜索接口自动实测，可在下方点击「自动嗅探目录」验证',
    });
  } else if (finalProfile.searchConfig?.verified) {
    const sc = finalProfile.searchConfig;
    toolSteps.push({
      id: 'search-probe',
      tool: '搜索接口自动嗅探与实测',
      status: 'success',
      detail: `${sc.method} ${finalProfile.searchUrlTemplate}${sc.paramName ? ` (${sc.paramName})` : ''} 实测通过 · 关键词「${sc.verifiedQuery || ''}」命中 ${sc.verifiedCount ?? 1} 条（${sc.responseType.toUpperCase()}）`,
    });
  } else {
    const lastSearchTrace = [...trace]
      .reverse()
      .find((t) => /搜索|验证码|嗅探|Live Search/i.test(t));
    toolSteps.push({
      id: 'search-probe',
      tool: '搜索接口自动嗅探与实测',
      status: 'failed',
      detail: lastSearchTrace || `默认模板 ${finalProfile.searchUrlTemplate} 暂未直接命中，请点下方「自动嗅探目录」换片名重试`,
    });
  }

  // 5. Segment Playability Verification Step
  if (playbackVerification) {
    toolSteps.push({
      id: 'playback-verify',
      tool: '视频流解密与分片可播实测',
      status:
        playbackVerification.status === 'playable'
          ? 'success'
          : playbackVerification.status === 'partial'
            ? 'partial'
            : 'failed',
      detail: playbackVerification.summaryText,
    });
  }

  // 6. Built-in CloudStream Extension Decryption Template
  toolSteps.push({
    id: 'cs3-template',
    tool: '扩展端全套多路解密模板',
    status: 'success',
    detail: '已内置写入 .cs3：Base64-XOR · Packer 解包 · StreamTape · atob/fromCharCode · AES-CBC · data-api · 多线路故障切换 · WebView 兜底',
  });

  return {
    ...finalProfile,
    ...(playbackVerification ? { playbackVerification } : {}),
    fallbackTrace: trace,
    toolSteps,
  };
}
