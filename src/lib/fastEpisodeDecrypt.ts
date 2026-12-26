import {
  decodeBase64Xor,
  decodeInlineAtobBlocks,
  extractJsonPlayerUrls,
  extractPlayerAaaaUrl,
  isLikelyAdOrPreviewStreamUrl,
  rankAndFilterExtractedStreams,
  resolveBestBrowserStreamHeaders,
} from './autoDecrypt.ts';
import { isAntiBotChallengeHtml } from './fallbackExtract.ts';
import type {
  PlaybackVerificationSummary,
  VerifiedStreamRoute,
} from '../types/cloudstream.ts';

export interface FastEpisodeExtractResult {
  blockedByChallenge: boolean;
  streams: string[];
  embeds: string[];
  methods: string[];
}

const STREAM_EXT_RE =
  /(?:\.m3u8|\.mp4|\.mpd|\/hls\d*\/|\/v\/eyJ|(?:playlist|master|index|chunklist)[^/?#]*\.txt)(?:[/?#]|$)/i;

const EMBED_SKIP_RE =
  /(?:google|doubleclick|facebook|twitter|disqus|analytics|recaptcha|challenges\.cloudflare|t\.me\/|telegram\.|discord\.|exoclick|tsyndicate|juicyads|trafficjunky|popads|adsterra|hilltopads|magsrv|realsrv)/i;

function safeResolveUrl(raw: string, baseUrl: string): string | null {
  const cleaned = raw.replace(/\\\//g, '/').replace(/&amp;/gi, '&').trim();
  if (!cleaned || /^about:|^javascript:|^data:|^blob:/i.test(cleaned)) return null;
  try {
    const abs = new URL(cleaned, baseUrl).href;
    return /^https?:\/\//i.test(abs) ? abs : null;
  } catch {
    return null;
  }
}

function scanQueryParamsForStreams(rawUrl: string, baseUrl: string): string[] {
  const found: string[] = [];
  try {
    const u = new URL(rawUrl, baseUrl);
    for (const key of ['url', 'v', 'src', 'm3u8', 'mp4', 'play', 'file', 'stream']) {
      const val = u.searchParams.get(key);
      if (!val) continue;
      let cur = val;
      for (let pass = 0; pass < 2; pass++) {
        if (/^https?:\/\//i.test(cur) && STREAM_EXT_RE.test(cur) && !isLikelyAdOrPreviewStreamUrl(cur)) {
          found.push(cur);
          break;
        }
        try {
          const dec = decodeURIComponent(cur);
          if (dec === cur) break;
          cur = dec;
        } catch {
          break;
        }
      }
    }
  } catch {
    // ignore malformed URL
  }
  return found;
}

function extractLoosePlayerAaaa(html: string): { url: string; encrypt: number } | null {
  const blockMatch = html.match(/(?:player_aaaa|player_data|MacPlayer)\s*=\s*(\{[\s\S]{0,4000}?\})\s*(?:;|<\/script>)/i);
  if (!blockMatch?.[1]) return null;
  const block = blockMatch[1];
  const urlMatch = block.match(/["']?(?:url|PlayUrl|Url)["']?\s*:\s*["']([^"']{8,2000})["']/i);
  if (!urlMatch?.[1]) return null;
  const encMatch = block.match(/["']?encrypt["']?\s*:\s*["']?(\d+)["']?/i);
  const encrypt = encMatch ? Number.parseInt(encMatch[1], 10) : 0;
  let decoded = urlMatch[1].replace(/\\\//g, '/').trim();
  if (encrypt === 1) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // keep raw
    }
  } else if (encrypt === 2) {
    const b64 = decodeBase64Xor(decoded, '');
    try {
      decoded = b64 ? decodeURIComponent(b64) : decoded;
    } catch {
      decoded = b64 || decoded;
    }
  }
  decoded = decoded.replace(/\\\//g, '/').trim();
  return /^https?:\/\//i.test(decoded) ? { url: decoded, encrypt } : null;
}

/**
 * Ultra-fast synchronous HTML stream extractor optimized for episode switches.
 * Extracts MacCMS player_aaaa (encrypt 0/1/2), MacPlayer, JSON player configs,
 * iframe query params, inline atob(), and raw script stream links in <5ms.
 */
export function extractFastEpisodeStreamFromHtml(
  html: string,
  pageUrl: string
): FastEpisodeExtractResult {
  if (!html || html.trim().length < 80) {
    return { blockedByChallenge: false, streams: [], embeds: [], methods: [] };
  }
  if (isAntiBotChallengeHtml(html)) {
    return { blockedByChallenge: true, streams: [], embeds: [], methods: [] };
  }

  const streamSet = new Set<string>();
  const embedSet = new Set<string>();
  const methods = new Set<string>();

  const pushStream = (raw: string, method?: string) => {
    const abs = safeResolveUrl(raw, pageUrl);
    if (!abs || isLikelyAdOrPreviewStreamUrl(abs)) return;
    if (!STREAM_EXT_RE.test(abs)) return;
    streamSet.add(abs);
    if (method) methods.add(method);
  };

  const pushEmbed = (raw: string) => {
    const abs = safeResolveUrl(raw, pageUrl);
    if (!abs || EMBED_SKIP_RE.test(abs) || abs === pageUrl) return;
    const qpStreams = scanQueryParamsForStreams(abs, pageUrl);
    for (const s of qpStreams) pushStream(s, 'iframe-param-fast');
    embedSet.add(abs);
  };

  // 0. Query params on the episode URL itself
  for (const s of scanQueryParamsForStreams(pageUrl, pageUrl)) {
    pushStream(s, 'url-param-fast');
  }

  // 1. Strict MacCMS player_aaaa (encrypt 0 / 1 / 2)
  const pAaaa = extractPlayerAaaaUrl(html);
  if (pAaaa?.url) {
    const methodLabel = pAaaa.encrypt > 0 ? `player_aaaa-enc${pAaaa.encrypt}-fast` : 'player_aaaa-fast';
    if (STREAM_EXT_RE.test(pAaaa.url)) {
      pushStream(pAaaa.url, methodLabel);
    } else {
      pushEmbed(pAaaa.url);
    }
  }

  // 2. Loose player_aaaa / player_data / MacPlayer object fallback
  const loosePlayer = extractLoosePlayerAaaa(html);
  if (loosePlayer?.url) {
    const methodLabel = loosePlayer.encrypt > 0 ? `player_aaaa-enc${loosePlayer.encrypt}-fast` : 'player_aaaa-fast';
    if (STREAM_EXT_RE.test(loosePlayer.url)) {
      pushStream(loosePlayer.url, methodLabel);
    } else {
      pushEmbed(loosePlayer.url);
    }
  }

  // 3. MacPlayer.PlayUrl / MacPlayer.Url JS assignment
  for (const m of html.matchAll(/MacPlayer\.(?:PlayUrl|Url)\s*=\s*["']([^"']{8,2000})["']/gi)) {
    if (!m[1]) continue;
    const val = m[1].replace(/\\\//g, '/').trim();
    if (STREAM_EXT_RE.test(val)) {
      pushStream(val, 'macplayer-fast');
    } else if (/^https?:\/\//i.test(val)) {
      pushEmbed(val);
    }
  }

  // 4. Built-in JSON player URLs + iframe src candidates
  const jsonExtracted = extractJsonPlayerUrls(html, pageUrl);
  for (const s of jsonExtracted.streamUrls) pushStream(s, 'json-player-fast');
  for (const e of jsonExtracted.embedUrls) pushEmbed(e);

  for (const m of html.matchAll(/<iframe[^>]+(?:src|data-src|data-lazy-src)=["']([^"']+)["']/gi)) {
    if (m[1]) pushEmbed(m[1]);
  }

  // 5. Inline atob() decoded blocks
  if (html.includes('atob')) {
    for (const block of decodeInlineAtobBlocks(html)) {
      const matches = block.match(/https?:\/\/[^"'\s<>\\]+?(?:\.m3u8|\.mp4|\.mpd)(?:[^"'\s<>\\]*)/gi);
      if (matches) {
        for (const u of matches) pushStream(u, 'inline-atob-fast');
      }
    }
  }

  // 6. Direct stream links inside inline <script>, <video>, <source>
  const directMatches = html.match(
    /https?:\\?\/\\?\/[^"'\s<>]+?(?:\.m3u8|\.mpd)(?:[^"'\s<>]*)/gi
  );
  if (directMatches) {
    for (const raw of directMatches.slice(0, 16)) {
      pushStream(raw, 'http-fast-direct');
    }
  }
  const mp4Matches = html.match(
    /https?:\\?\/\\?\/[^"'\s<>]+?\.mp4(?:\?[^"'\s<>]*)?/gi
  );
  if (mp4Matches) {
    for (const raw of mp4Matches.slice(0, 10)) {
      pushStream(raw, 'http-fast-direct');
    }
  }

  const orderedStreams = rankAndFilterExtractedStreams(Array.from(streamSet), pageUrl);
  return {
    blockedByChallenge: false,
    streams: orderedStreams,
    embeds: Array.from(embedSet).slice(0, 6),
    methods: Array.from(methods),
  };
}

export function detectFastStreamType(url: string): 'hls' | 'mp4' | 'dash' {
  const low = url.toLowerCase();
  if (low.includes('.mpd')) return 'dash';
  if (low.includes('.mp4') && !low.includes('.m3u8')) return 'mp4';
  return 'hls';
}

export function buildFastEpisodeVerification(params: {
  detailUrl: string;
  title: string;
  streams: string[];
  methods: string[];
  elapsedMs: number;
  embedUrl?: string;
  userAgent?: string;
  cookie?: string;
}): PlaybackVerificationSummary {
  const routes: VerifiedStreamRoute[] = params.streams.slice(0, 6).map((streamUrl, idx) => {
    const headers = resolveBestBrowserStreamHeaders(
      { url: streamUrl, referer: params.embedUrl || params.detailUrl },
      params.detailUrl,
      params.userAgent
    );
    return {
      serverLabel: `极速直解 ${idx + 1}`,
      ...(params.embedUrl ? { embedUrl: params.embedUrl } : {}),
      streamUrl,
      streamType: detectFastStreamType(streamUrl),
      decryptionChain: params.methods.length > 0 ? params.methods : ['http-fast-direct'],
      capturedHeaders: {
        ...headers,
        ...(params.cookie ? { cookie: params.cookie } : {}),
      },
      playable: true,
      decryptLatencyMs: Math.max(1, Math.round(params.elapsedMs)),
      statusText: `极速直解完成（${Math.max(1, Math.round(params.elapsedMs))}ms · 已跳过浏览器）`,
      source: 'http-decrypt' as const,
    };
  });

  const best = routes[0];
  return {
    verifiedAt: new Date().toISOString(),
    status: routes.length > 0 ? 'playable' : 'failed',
    testedTitle: params.title,
    testedDetailUrl: params.detailUrl,
    playableCount: routes.length,
    totalRoutesTested: routes.length,
    bestStreamUrl: best?.streamUrl,
    bestStreamType: best?.streamType,
    bestHeaders: best?.capturedHeaders,
    decryptionMethods: params.methods.length > 0 ? params.methods : ['http-fast-direct'],
    ...(params.cookie ? { capturedCookies: params.cookie } : {}),
    usedBrowserSniff: false,
    totalDecryptMs: Math.max(1, Math.round(params.elapsedMs)),
    summaryText:
      routes.length > 0
        ? `极速直解命中 ${routes.length} 条直链（${Math.max(1, Math.round(params.elapsedMs))}ms）`
        : '极速直解未命中',
    routes,
    suggestedSitePatch: {
      requiresWebView: false,
    },
  };
}
