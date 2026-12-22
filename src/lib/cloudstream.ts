import type {
  CloudStreamPluginEntry,
  CloudStreamRepoJson,
  CloudStreamSourcesJson,
  ExtractedSiteProfile,
  RepoConfig,
  ValidationIssue,
} from '../types/cloudstream';

/**
 * Converts any display name or domain slug into a valid ASCII PascalCase
 * identifier suitable for CloudStream `internalName` and Kotlin class names.
 */
export function sanitizeInternalName(name: string, fallbackSlug = 'CustomVideo'): string {
  const ascii = name
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

  if (ascii && /^[A-Za-z]/.test(ascii)) {
    return ascii.slice(0, 32);
  }

  const fb = fallbackSlug
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

  if (fb && /^[A-Za-z]/.test(fb)) {
    return fb.slice(0, 32);
  }

  return 'VideoSource';
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/**
 * Generates CloudStream's entry `repo.json` manifest imported via
 * Settings -> Extensions -> Add Repository.
 */
export function buildRepoJson(
  config: RepoConfig,
  overridePluginsJsonUrl?: string
): CloudStreamRepoJson {
  const base = normalizeBaseUrl(config.baseRawUrl);
  const pluginsUrl = overridePluginsJsonUrl || (base ? `${base}/plugins.json` : '');
  return {
    name: config.name.trim() || '自定义视频源仓库',
    description: config.description.trim() || '由云流源工坊自动提取生成的 CloudStream 扩展仓库',
    manifestVersion: config.manifestVersion || 1,
    pluginLists: pluginsUrl ? [pluginsUrl] : [],
  };
}

/**
 * Generates CloudStream's `plugins.json` extension index array matching
 * CloudStream 3's official `SitePlugin` schema.
 */
export function buildPluginsJson(
  config: RepoConfig,
  sites: ExtractedSiteProfile[],
  overrideBaseUrl?: string
): CloudStreamPluginEntry[] {
  const activeSites = sites.filter((s) => s.enabled);
  const base = normalizeBaseUrl(overrideBaseUrl || config.baseRawUrl);
  const usedInternalNames = new Set<string>();

  return activeSites.map((site, idx) => {
    let internal = sanitizeInternalName(site.internalName || site.name, `Site${idx + 1}`);
    if (usedInternalNames.has(internal)) {
      let suffix = 2;
      while (usedInternalNames.has(`${internal}${suffix}`)) suffix++;
      internal = `${internal}${suffix}`;
    }
    usedInternalNames.add(internal);

    const estimatedSize = 14800 + site.categories.length * 420 + site.sampleItems.length * 160;
    const cs3Url = base ? `${base}/${internal}.cs3` : `https://example.com/builds/${internal}.cs3`;

    return {
      iconUrl: site.iconUrl || `${site.mainUrl}/favicon.ico`,
      apiVersion: config.apiVersion || 1,
      repositoryUrl: config.repositoryUrl.trim() || site.mainUrl,
      fileSize: estimatedSize,
      status: site.status,
      language: site.language || 'zh',
      authors: [config.author.trim() || 'StreamForge'],
      tvTypes: site.tvTypes.length > 0 ? site.tvTypes : ['Movie', 'TvSeries'],
      version: Math.max(1, Math.floor(site.version || 1)),
      internalName: internal,
      description: site.description || `${site.name} 视频源扩展`,
      url: cs3Url,
      name: site.name,
    };
  });
}

/**
 * Generates a declarative `sources.json` rule bundle containing all extracted
 * CSS selectors, categories, search templates, and stream hints.
 */
export function buildSourcesJson(
  config: RepoConfig,
  sites: ExtractedSiteProfile[]
): CloudStreamSourcesJson {
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    repository: {
      name: config.name.trim() || '自定义视频源仓库',
      description: config.description.trim() || '自动提取生成的视频源规则集',
      author: config.author.trim() || 'StreamForge',
    },
    sources: sites
      .filter((s) => s.enabled)
      .map((site) => ({
        name: site.name,
        internalName: site.internalName,
        mainUrl: site.mainUrl,
        language: site.language,
        cmsType: site.cmsType,
        tvTypes: site.tvTypes,
        searchUrlTemplate: site.searchUrlTemplate,
        categories: site.categories,
        selectors: site.selectors,
        streamHints: site.streamHints,
        ...(site.apiEndpoint ? { apiEndpoint: site.apiEndpoint } : {}),
        ...(site.requiresWebView ? { requiresWebView: true } : {}),
        ...(site.extractionStrategy ? { extractionStrategy: site.extractionStrategy } : {}),
        ...(site.searchConfig ? { searchConfig: site.searchConfig } : {}),
        ...(site.dynamicPlayer ? { dynamicPlayer: site.dynamicPlayer } : {}),
        ...(site.playbackVerification
          ? {
              verifiedPlayable: site.playbackVerification.status === 'playable',
              playbackSummary: site.playbackVerification.summaryText,
            }
          : {}),
      })),
  };
}

function escapeKt(str: string): string {
  return str
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .trim();
}

/**
 * Generates an idiomatic Kotlin CloudStream 3 `MainAPI` provider file pre-wired
 * with the extracted CSS selectors, verified search rules, categories, and
 * 6-stage resilient stream playback resolution.
 */
export function generateKotlinProvider(site: ExtractedSiteProfile, config: RepoConfig): string {
  const className = sanitizeInternalName(site.internalName || site.name, 'CustomProvider');
  const pkgSlug = className.toLowerCase();

  // Always include Movie & TvSeries in supportedTypes (unless strictly Live-only)
  // so CloudStream's default Search type filters never hide results.
  const baseTypes = site.tvTypes.length > 0 ? [...site.tvTypes] : ['Movie', 'TvSeries'];
  const isLiveOnly = baseTypes.length === 1 && baseTypes[0] === 'Live';
  if (!isLiveOnly) {
    if (!baseTypes.includes('Movie')) baseTypes.unshift('Movie');
    if (!baseTypes.includes('TvSeries')) baseTypes.push('TvSeries');
  }
  const tvTypeSet = Array.from(new Set(baseTypes))
    .map((t) => `TvType.${t}`)
    .join(', ');

  const nonVideoIndexPathRe =
    /^\/(?:categories|models|actress|actresses|actors|studios|labels|directors|tags|genres|stars|pornstars|cast|channels)\/?$/i;
  const filteredCats = site.categories.filter((cat) => {
    const p = (cat.path || '').split('?')[0].trim();
    return p && !nonVideoIndexPathRe.test(p);
  });
  const effectiveCategories = [...filteredCats];
  if (
    !effectiveCategories.some((c) => c.path.trim() === '/' || c.path.trim() === '') &&
    (site.sampleItems.length >= 4 || effectiveCategories.length === 0)
  ) {
    effectiveCategories.unshift({
      name: effectiveCategories.length > 0 ? '最新更新' : '最新推荐',
      path: '/',
      tvType: 'Movie' as const,
    });
  }
  const mainPageEntries = effectiveCategories
    .slice(0, 8)
    .map((cat) => `        "${escapeKt(cat.path)}" to "${escapeKt(cat.name)}"`)
    .join(',\n');

  const posterExtractExpr =
    site.selectors.posterAttr && site.selectors.posterAttr !== 'src'
      ? `posterEl?.attr("${escapeKt(site.selectors.posterAttr)}")?.ifBlank { posterEl.attr("data-src") }?.ifBlank { posterEl.attr("data-lazy-src") }?.ifBlank { posterEl.attr("src") }`
      : `posterEl?.attr("src")?.ifBlank { posterEl.attr("data-original") }?.ifBlank { posterEl.attr("data-src") }`;

  const apiEndpointKt = escapeKt(site.apiEndpoint || '');
  const isMacCms =
    /maccms|苹果/i.test(site.cmsType) ||
    apiEndpointKt.includes('api.php/provide/vod') ||
    /\/(?:vod(?:search|detail|type)|search\/[^?]*-{5,}\.html|index\.php\/vod)/i.test(
      site.searchUrlTemplate || ''
    );
  const isWordPress = /wordpress|dooplay/i.test(site.cmsType);
  const escapedSearchTemplate = escapeKt(site.searchUrlTemplate || '/search?q={query}');
  const searchMethodKt = site.searchConfig?.method === 'POST' ? 'POST' : 'GET';
  const searchParamKt = escapeKt(site.searchConfig?.paramName || 'wd');
  const searchIdFieldKt = escapeKt(site.searchConfig?.idField || '');
  const verifiedSearchSelectorKt = escapeKt(site.searchConfig?.listItemSelector || '');
  const searchVerified = Boolean(site.searchConfig?.verified);
  const linkSelectorKt = escapeKt(site.selectors.link?.trim() || 'a[href]');
  const titleSelectorKt = escapeKt(site.selectors.title?.trim() || 'a[title], h3, h2, .title');
  const posterSelectorKt = escapeKt(site.selectors.poster?.trim() || 'img');
  const playerIframeSelectorKt = escapeKt(
    site.selectors.playerIframe?.trim()
      ? `${site.selectors.playerIframe.trim()}, iframe[src], iframe[data-src]`
      : 'iframe[src], iframe[data-src]'
  );

  const prefersShortVodDetail = site.sampleItems.some((item) => /\/voddetail\/\d+/i.test(item.url));
  const detailPatternKt = escapeKt(
    site.searchConfig?.detailUrlPattern ||
      (prefersShortVodDetail ? '/voddetail/{id}.html' : '/index.php/vod/detail/id/{id}.html')
  );

  // Infer alphabetical/pinyin slug detail pattern (e.g. `/video/{slug}.html`) from sample items or config
  const inferredSlugPattern = (() => {
    if (site.searchConfig?.slugDetailPattern) return site.searchConfig.slugDetailPattern;
    if (site.searchUrlTemplate?.includes('{slug}')) return site.searchUrlTemplate;
    for (const item of site.sampleItems) {
      try {
        const p = new URL(item.url).pathname;
        const m = p.match(/^(\/(?:video|voddetail|detail|movie|movies|film|drama|tv|series|anime|bangumi|vod)\/)([a-z][a-z0-9_-]{2,64})(\.html?)?$/i);
        if (m && /[a-z]{2,}/i.test(m[2])) {
          return `${m[1]}{slug}${m[3] || ''}`;
        }
      } catch {
        // ignore invalid sample URL
      }
    }
    return '';
  })();
  const isProxyApi =
    site.searchConfig?.mode === 'proxy-api' ||
    apiEndpointKt.includes('proxy.php') ||
    (site.searchUrlTemplate || '').includes('proxy.php');
  const proxyApiPathKt = escapeKt(
    site.apiEndpoint && /proxy\.php/i.test(site.apiEndpoint)
      ? site.apiEndpoint.split('?')[0]
      : site.searchUrlTemplate && /proxy\.php/i.test(site.searchUrlTemplate)
        ? site.searchUrlTemplate.split('?')[0]
        : '/api/proxy.php'
  );
  const slugDetailPatternKt = escapeKt(inferredSlugPattern);
  const searchModeKt = escapeKt(
    site.searchConfig?.mode ||
      (isProxyApi
        ? 'proxy-api'
        : site.searchUrlTemplate?.includes('{slug}')
          ? 'slug-direct'
          : 'standard')
  );
  const autoCookieKt = escapeKt(site.searchConfig?.autoCookie || '');
  const dynPlayer = site.dynamicPlayer;
  const dynEndpointKt = escapeKt(dynPlayer?.endpoint || '/ajax/player');
  const dynMethodKt = dynPlayer?.method === 'GET' ? 'GET' : 'POST';
  const dynTokenVarKt = escapeKt(dynPlayer?.tokenVar || '__pt');
  const dynTokenParamKt = escapeKt(dynPlayer?.tokenParam || 'pt');
  const dynKeyVarKt = escapeKt(dynPlayer?.keyVar || '__pk');
  const dynFilmIdParamKt = escapeKt(dynPlayer?.filmIdParam || 'filmId');
  const dynEpisodeParamKt = escapeKt(dynPlayer?.episodeParam || 'episode');
  const dynFilmIdAttrKt = escapeKt(dynPlayer?.filmIdAttr || 'data-source');
  const dynEpisodeAttrKt = escapeKt(dynPlayer?.episodeAttr || 'data-id');
  const dynEncFieldKt = escapeKt(dynPlayer?.encField || 'player_enc');
  const dynNextTokenFieldKt = escapeKt(dynPlayer?.nextTokenField || 'next_pt');
  const dynNextKeyFieldKt = escapeKt(dynPlayer?.nextKeyField || 'next_pk');
  const dynEncryptionKt = escapeKt(dynPlayer?.encryption || 'base64-xor');
  const dynServerBtnSelKt = escapeKt(dynPlayer?.serverButtonSelector || '.switch-source[data-source]');
  const dynEnabledKt = dynPlayer ? 'true' : 'false';
  const dynEmbedNeedsAbZeroKt = dynPlayer?.embedNeedsAbZero ? 'true' : 'false';

  // Default fallback type for unclassified items: prefer Movie or TvSeries, never AsianDrama-only
  const defaultTvType =
    isLiveOnly
      ? 'Live'
      : baseTypes.includes('Movie')
        ? 'Movie'
        : baseTypes.includes('TvSeries')
          ? 'TvSeries'
          : baseTypes[0] || 'Movie';

  // Build compact, CMS-prioritized GET search template list (max 7) so CloudStream search stays fast
  const rawTemplates: string[] = [
    site.searchUrlTemplate || '/search?q={query}',
    ...(site.searchConfig?.fallbackTemplates || []),
  ];
  const dashMatch = (site.searchUrlTemplate || '').match(
    /^(\/(?:vodsearch|vsearch|search|so)\/)(-{5,}\.html)(?:\?.*)?$/i
  );
  if (dashMatch) {
    rawTemplates.splice(1, 0, `${dashMatch[1]}{query}${dashMatch[2]}`);
  }
  if (isMacCms) {
    rawTemplates.push(
      '/vodsearch/{query}-------------.html',
      '/search/{query}-------------.html',
      '/index.php/vod/search.html?wd={query}',
      '/index.php/vod/search/wd/{query}.html',
      '/vodsearch/-------------.html?wd={query}',
      '/search?wd={query}'
    );
  } else if (isWordPress) {
    rawTemplates.push('/?s={query}', '/search?q={query}', '/search/{query}');
  } else {
    rawTemplates.push(
      '/search?q={query}',
      '/search?keyword={query}',
      '/search/{query}',
      '/?s={query}',
      '/index.php/vod/search.html?wd={query}',
      '/vodsearch/{query}-------------.html',
      '/search/{query}-------------.html',
      '/search.php?searchword={query}'
    );
  }
  const dedupedGetTemplates = Array.from(
    new Set(
      rawTemplates
        .map((t) => t.trim())
        .filter(
          (t) =>
            t &&
            !t.includes('{slug}') &&
            !t.includes('api.php/provide/vod') &&
            !t.includes('ajax/suggest')
        )
    )
  ).slice(0, 7);

  const getTemplatesKt = dedupedGetTemplates
    .map((t) => `            "${escapeKt(t)}"`)
    .join(',\n');

  return `package com.cloudstream.custom.${pkgSlug}

import android.annotation.SuppressLint
import android.icu.text.Transliterator
import android.os.Build
import android.util.Base64
import com.lagradost.cloudstream3.*
import com.lagradost.cloudstream3.network.CloudflareKiller
import com.lagradost.cloudstream3.network.WebViewResolver
import com.lagradost.cloudstream3.utils.*
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Response
import okhttp3.ResponseBody.Companion.asResponseBody
import org.json.JSONArray
import org.json.JSONObject
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Auto-generated CloudStream 3 MainAPI Provider (Zero-CAPTCHA Search + 7-Stage Playback Resolver)
 * Target: ${escapeKt(site.mainUrl)}
 * CMS Fingerprint: ${escapeKt(site.cmsType)}
 * Strategy: ${escapeKt(site.extractionStrategy || 'HTML DOM + Multi-Tier Fallback')}
 * Author: ${escapeKt(config.author || 'StreamForge')}
 */
class ${className} : MainAPI() {
    override var mainUrl = "${escapeKt(normalizeBaseUrl(site.mainUrl))}"
    override var name = "${escapeKt(site.name)}"
    override var lang = "${escapeKt(site.language || 'zh')}"
    override val hasMainPage = true
    override val hasQuickSearch = true
    override val supportedTypes = setOf(${tvTypeSet})

    private data class PageResult(
        val url: String,
        val text: String,
        val document: Document
    )

    @Volatile
    private var gateCookie: String = "${autoCookieKt}"

    @Volatile
    private var cachedPlayerList: JSONObject? = null

    @Volatile
    private var cachedProxyHomeJson: String? = null

    @Volatile
    private var cachedProxyOfficialSources: Set<String>? = null

    @Volatile
    private var cachedProxyDirectSources: List<String>? = null

    @Volatile
    private var proxyHumanGateAtMs: Long = 0L

    private val cfKiller by lazy { CloudflareKiller() }

    private val defaultHeaders = mapOf(
        "User-Agent" to "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
        "Accept-Language" to "zh-CN,zh;q=0.9,en;q=0.8",
        "Referer" to "\$mainUrl/"
    )

    private val ajaxHeaders = defaultHeaders + mapOf(
        "X-Requested-With" to "XMLHttpRequest",
        "Accept" to "application/json, text/javascript, */*; q=0.01"
    )

    private fun mergeCookiePairs(existing: String, incoming: Iterable<String>): String {
        val map = LinkedHashMap<String, String>()
        fun addPart(raw: String) {
            for (seg in raw.split(";")) {
                val trimmed = seg.trim()
                val eq = trimmed.indexOf('=')
                if (eq > 0) {
                    val k = trimmed.substring(0, eq).trim()
                    val v = trimmed.substring(eq + 1).trim()
                    if (k.isNotBlank() && !k.equals("path", true) && !k.equals("expires", true) &&
                        !k.equals("max-age", true) && !k.equals("domain", true) && !k.equals("samesite", true)
                    ) {
                        map[k] = v
                    }
                }
            }
        }
        if (existing.isNotBlank()) addPart(existing)
        for (item in incoming) {
            val firstSeg = item.substringBefore(";").trim()
            if (firstSeg.contains("=")) addPart(firstSeg)
        }
        return map.entries.joinToString("; ") { "\${it.key}=\${it.value}" }
    }

    private fun buildRequestHeaders(extra: Map<String, String> = emptyMap()): Map<String, String> {
        val merged = LinkedHashMap<String, String>(defaultHeaders)
        merged.putAll(extra)
        val cookie = gateCookie.trim()
        if (cookie.isNotBlank()) {
            merged["Cookie"] = if (merged["Cookie"].isNullOrBlank()) cookie else mergeCookiePairs(merged["Cookie"] ?: "", listOf(cookie))
        }
        return merged
    }

    private fun extractJsCookieGate(rawHtml: String): String? {
        val html = rawHtml.trim()
        if (html.isEmpty() || html.length > 25000 || html.startsWith("{") || html.startsWith("[")) return null
        if (!Regex("""(?:请输入密码访问|password-container|checkPassword|访问密码|密码验证|accessPassword)""", RegexOption.IGNORE_CASE).containsMatchIn(html)) {
            return null
        }
        Regex("""setCookie\\s*\\(\\s*["']([A-Za-z0-9_.-]{1,40})["']\\s*,\\s*["']([A-Za-z0-9_.-]{1,80})["']""", RegexOption.IGNORE_CASE)
            .find(html)?.let { m ->
                return "\${m.groupValues[1]}=\${m.groupValues[2]}"
            }
        Regex("""document\\.cookie\\s*=\\s*["']([A-Za-z0-9_.-]{1,40}=[A-Za-z0-9_.-]{1,80})(?:[;\\s"']|$)""", RegexOption.IGNORE_CASE)
            .find(html)?.let { m ->
                return m.groupValues[1]
            }
        return null
    }

    private fun isCloudflareChallenge(code: Int, body: String): Boolean {
        if (code != 403 && code != 503) return false
        return Regex(
            """(?:__cf_chl_opt|cf-turnstile|cf-browser-verification|just a moment|checking your browser|enable javascript and cookies to continue)""",
            RegexOption.IGNORE_CASE
        ).containsMatchIn(body)
    }

    private suspend fun safeGetText(
        url: String,
        extraHeaders: Map<String, String> = emptyMap(),
        timeout: Long = 10L
    ): String {
        var resp = app.get(url, headers = buildRequestHeaders(extraHeaders), timeout = timeout)
        if (resp.cookies.isNotEmpty()) {
            gateCookie = mergeCookiePairs(gateCookie, resp.cookies.entries.map { "\${it.key}=\${it.value}" })
        }
        var txt = resp.text
        if (isCloudflareChallenge(resp.code, txt)) {
            resp = app.get(url, headers = buildRequestHeaders(extraHeaders), timeout = timeout.coerceAtLeast(15L), interceptor = cfKiller)
            if (resp.cookies.isNotEmpty()) {
                gateCookie = mergeCookiePairs(gateCookie, resp.cookies.entries.map { "\${it.key}=\${it.value}" })
            }
            txt = resp.text
        }
        val discovered = extractJsCookieGate(txt)
        if (discovered != null && !gateCookie.contains(discovered)) {
            gateCookie = mergeCookiePairs(gateCookie, listOf(discovered))
            resp = app.get(url, headers = buildRequestHeaders(extraHeaders), timeout = timeout)
            txt = resp.text
        }
        return txt
    }

    private suspend fun safeGet(
        url: String,
        extraHeaders: Map<String, String> = emptyMap(),
        timeout: Long = 10L
    ): PageResult {
        var resp = app.get(url, headers = buildRequestHeaders(extraHeaders), timeout = timeout)
        if (resp.cookies.isNotEmpty()) {
            gateCookie = mergeCookiePairs(gateCookie, resp.cookies.entries.map { "\${it.key}=\${it.value}" })
        }
        var txt = resp.text
        if (isCloudflareChallenge(resp.code, txt)) {
            resp = app.get(url, headers = buildRequestHeaders(extraHeaders), timeout = timeout.coerceAtLeast(15L), interceptor = cfKiller)
            if (resp.cookies.isNotEmpty()) {
                gateCookie = mergeCookiePairs(gateCookie, resp.cookies.entries.map { "\${it.key}=\${it.value}" })
            }
            txt = resp.text
        }
        val discovered = extractJsCookieGate(txt)
        if (discovered != null && !gateCookie.contains(discovered)) {
            gateCookie = mergeCookiePairs(gateCookie, listOf(discovered))
            resp = app.get(url, headers = buildRequestHeaders(extraHeaders), timeout = timeout)
            txt = resp.text
        }
        return PageResult(resp.url, txt, resp.document)
    }

    private fun solveSimpleMathCaptcha(question: String): Int? {
        val clean = question.replace("（", "(").replace("）", ")").trim()
        val m = Regex("""(-?\\d+)\\s*([+\\-×xX*÷/])\\s*(-?\\d+)""").find(clean) ?: return null
        val a = m.groupValues[1].toIntOrNull() ?: return null
        val op = m.groupValues[2]
        val b = m.groupValues[3].toIntOrNull() ?: return null
        return when (op) {
            "+" -> a + b
            "-" -> a - b
            "*", "×", "x", "X" -> a * b
            "/", "÷" -> if (b != 0) a / b else null
            else -> null
        }
    }

    /**
     * Solves LocalHumanGate v2 SHA-256 PoW at /turnstile_gate.php (used by tv.lxyy.club and similar
     * SPA aggregator sites) to acquire mv_res_human & mv_search_pass cookies in <100ms.
     */
    private fun extractSetCookieHeaders(conn: HttpURLConnection): List<String> {
        val out = ArrayList<String>()
        val fields = conn.headerFields ?: return out
        for ((hk, hv) in fields) {
            if (hk != null && hk.equals("set-cookie", ignoreCase = true) && hv != null) {
                for (cookieVal in hv) {
                    if (!cookieVal.isNullOrBlank()) out.add(cookieVal)
                }
            }
        }
        return out
    }

    private fun ensureProxyHumanGateCookie(force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && proxyHumanGateAtMs > 0L && (now - proxyHumanGateAtMs) < 240_000L && gateCookie.contains("mv_search_pass=")) {
            return
        }
        try {
            val gateUrl = fixUrl("/turnstile_gate.php")
            val getConn = (URL(gateUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 6000
                readTimeout = 6000
                for ((k, v) in buildRequestHeaders(mapOf("Accept" to "application/json", "Accept-Encoding" to "identity"))) {
                    setRequestProperty(k, v)
                }
            }
            val getCode = getConn.responseCode
            val getCookies = extractSetCookieHeaders(getConn)
            if (getCookies.isNotEmpty()) {
                gateCookie = mergeCookiePairs(gateCookie, getCookies)
            }
            val body = (if (getCode in 200..299) getConn.inputStream else getConn.errorStream)
                ?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }?.trim().orEmpty()
            getConn.disconnect()
            if (!body.startsWith("{")) return
            val root = JSONObject(body)
            if (root.optBoolean("verified", false)) {
                proxyHumanGateAtMs = System.currentTimeMillis()
                return
            }
            if (root.optString("mode", "") != "pow") return
            val ch = root.optJSONObject("challenge") ?: return
            val salt = ch.optString("salt", "").trim()
            val chId = ch.optString("id", "").trim()
            val sig = ch.optString("sig", "").trim()
            if (salt.isBlank() || chId.isBlank() || sig.isBlank()) return
            val bits = ch.optInt("bits", 14).coerceIn(12, 22)
            val shift = 32 - bits
            val digest = MessageDigest.getInstance("SHA-256")
            val started = System.currentTimeMillis()
            var nonce = 0
            var solved = false
            while (nonce < 350_000) {
                val hash = digest.digest("\$salt:\$nonce".toByteArray(Charsets.UTF_8))
                val w0 = ((hash[0].toInt() and 0xFF) shl 24) or
                    ((hash[1].toInt() and 0xFF) shl 16) or
                    ((hash[2].toInt() and 0xFF) shl 8) or
                    (hash[3].toInt() and 0xFF)
                if ((w0 ushr shift) == 0) {
                    solved = true
                    break
                }
                nonce++
            }
            if (!solved) return
            val elapsed = (System.currentTimeMillis() - started).coerceAtLeast(1L)
            val payload = JSONObject()
                .put("mode", "pow")
                .put("id", chId)
                .put("sig", sig)
                .put("nonce", nonce)
                .put("elapsed_ms", elapsed)
                .toString()
                .toByteArray(Charsets.UTF_8)

            val postConn = (URL(gateUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                doOutput = true
                connectTimeout = 6000
                readTimeout = 6000
                for ((k, v) in buildRequestHeaders(
                    mapOf(
                        "Accept" to "application/json",
                        "Accept-Encoding" to "identity",
                        "Content-Type" to "application/json"
                    )
                )) {
                    setRequestProperty(k, v)
                }
                outputStream.use { it.write(payload) }
            }
            val postCode = postConn.responseCode
            val postCookies = extractSetCookieHeaders(postConn)
            if (postCookies.isNotEmpty()) {
                gateCookie = mergeCookiePairs(gateCookie, postCookies)
            }
            val postBody = (if (postCode in 200..299) postConn.inputStream else postConn.errorStream)
                ?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }?.trim().orEmpty()
            postConn.disconnect()
            if (postBody.startsWith("{") && JSONObject(postBody).optBoolean("verified", false)) {
                proxyHumanGateAtMs = System.currentTimeMillis()
            }
        } catch (_: Throwable) {
            // Site may not use LocalHumanGate; continue normally
        }
    }

    private val cardFallbackSelectors = listOf(
        "${escapeKt(site.selectors.listItem)}",
        ".card",
        ".module-item",
        ".module-card-item",
        ".hl-list-item",
        ".public-list-box",
        ".pack-ykpack",
        ".stui-vodlist__box",
        ".stui-vodlist__media li",
        ".myui-vodlist__box",
        ".myui-vodlist__media li",
        ".vodlist_item",
        ".fed-list-item",
        "article.item",
        ".TPost",
        ".TPostMv",
        ".ml-item",
        ".flw-item",
        ".video-item",
        ".movie-card"
    ).filter { it.isNotBlank() }.distinct()

    private val searchCardSelectors = listOf(
        "${verifiedSearchSelectorKt}",
        "${escapeKt(site.selectors.listItem)}",
        ".card",
        ".module-search-item",
        ".module-card-item",
        ".search-item",
        ".result-item",
        ".search-page .result-item",
        ".searchlist_item",
        ".search-list li",
        ".search-result",
        ".search-result-item",
        ".hl-list-item",
        ".public-list-box",
        ".fed-deta-info",
        ".fed-list-deta",
        ".fed-list-item",
        ".stui-vodlist__media li",
        ".myui-vodlist__media li",
        ".pack-ykpack",
        ".vodlist_item",
        ".pic-text-list li",
        ".list-vod li",
        "article.item",
        ".TPost",
        ".TPostMv",
        ".ml-item",
        ".flw-item",
        ".module-item",
        ".stui-vodlist__box",
        ".myui-vodlist__box",
        ".video-item",
        ".movie-card"
    ).filter { it.isNotBlank() }.distinct()

    private val playlistContainerSelectors = listOf(
        ".module-play-list-content",
        ".hl-plays-list",
        ".anthology-list-play",
        ".stui-content__playlist",
        ".myui-content__list",
        ".fed-play-item",
        ".episodios",
        ".episode-list",
        ".ep-list",
        ".play-list"
    )

    private val episodeFallbackSelectors = listOf(
        "${escapeKt(site.selectors.episodeItem)}",
        ".module-play-list-link",
        ".hl-plays-list a",
        ".anthology-list-play a",
        ".stui-content__playlist a",
        ".myui-content__list a",
        ".fed-play-item a",
        ".episodios a",
        ".episode-list a",
        ".ep-list a",
        ".play-list a",
        "a[href*=\\"/vodplay/\\"]",
        "a[href*=\\"/vod/play/\\"]",
        "a[href*=\\"/player/\\"]",
        "a[href*=\\"/play/\\"]",
        "a[href*=\\"/watch/\\"]"
    ).filter { it.isNotBlank() }.distinct()

    private val actionTitleNoiseRegex = Regex(
        """^(?:立即播放|在线播放|马上观看|开始播放|播放|正片|详情|查看详情|影片详情|更多|下载|收藏|watch\\s*now|play\\s*now|play|watch|details?|more)$""",
        RegexOption.IGNORE_CASE
    )

    private val adNoiseTitleRegex = Regex(
        """(?:\\badvertise\\s+on\\b|\\byour\\s+banner\\s+here\\b|\\bbanner\\s+ad\\b|\\bplace\\s+your\\s+ad\\b|\\bbuy\\s+ads?\\b|\\badvertising\\b|\\bsponsored\\b|\\bsponsorship\\b|\\bcontact\\s+us\\b|\\bdmca\\b|\\bprivacy\\s+policy\\b|\\bterms\\s+of\\s+(?:service|use)\\b|广告投放|联系广告|商务合作|广告位|赞助商)""",
        RegexOption.IGNORE_CASE
    )

    private val nonDetailLinkRegex = Regex(
        """/(?:vodtype|vodshow|vodsearch|type|show|cat|category|categories|genre|genres|tag|tags|actor|actors|actress|actresses|model|models|studio|studios|label|labels|star|stars|pornstar|pornstars|cast|channel|channels|maker|makers|director|directors|area|region|year|lang|login|signin|signup|register|logout|user|member|account|history|download|app|about|contact|privacy|terms|feedback|gbook|comment|search|advertise|advertising|banner|sponsor|promo|dmca|faq|support|donate|pricing|vip|upgrade|cdn-cgi)(?:/|\\?|[-_.]|$)""",
        RegexOption.IGNORE_CASE
    )

    private val adOrPreviewStreamRegex = Regex(
        """(?:https?://(?:sample|preview|trailer|ads?)\\.|preroll|pre-roll|midroll|postroll|vast|vpaid|adbreak|adserver|popunder|commercial|bumper|teaser|sample[-_]?(?:video|clip|mhb)|preview[-_]?video|short[-_]?clip|litevideo|freepv|/(?:ads?|promo|samples?|previews?|trailers?|litevideo|freepv|dmc|short|teaser|clips?)/|[_-](?:preview|trailer|sample|ad|promo)\\.(?:mp4|m3u8|webm|ts)(?:[?#]|$)|[?&](?:ad|preroll|preview|trailer|sample)=1)""",
        RegexOption.IGNORE_CASE
    )

    override val mainPage = mainPageOf(
${mainPageEntries}
    )

    private fun extractCardsFromDocument(
        document: Document,
        preferSearchSelectors: Boolean = false,
        queryHint: String? = null
    ): List<SearchResponse> {
        val selectors = if (preferSearchSelectors) searchCardSelectors else cardFallbackSelectors
        var bestItems: List<SearchResponse> = emptyList()
        var bestMatches = -1

        for (selector in selectors) {
            if (selector.isBlank()) continue
            val elements = try {
                document.select(selector)
            } catch (_: Throwable) {
                continue
            }
            if (elements.isEmpty()) continue
            val mapped = elements
                .filter { it.closest("header, nav, footer") == null }
                .mapNotNull { it.toSearchResult() }
                .distinctBy { it.url.trimEnd('/') }
            if (mapped.isEmpty()) continue

            if (queryHint.isNullOrBlank()) {
                return mapped
            }

            val hits = mapped.count {
                matchesQuery(it.name, queryHint) ||
                    (!nonDetailLinkRegex.containsMatchIn(it.url) && matchesQuery(it.url, queryHint))
            }
            if (hits > bestMatches) {
                bestMatches = hits
                bestItems = mapped
                if (hits > 0 && selectors.indexOf(selector) < 30) {
                    return mapped
                }
            }
        }
        return bestItems
    }

    private fun extractVideoLinksFallback(document: Document): List<SearchResponse> {
        val detailPathRegex = Regex("""/(?:v|voddetail|vod/detail|detail|vodplay|play|watch|movie|film|tv|series|drama|anime|bangumi|video)/""", RegexOption.IGNORE_CASE)
        val results = mutableListOf<SearchResponse>()
        val seen = mutableSetOf<String>()

        for (el in document.select("a[href]")) {
            if (results.size >= 30) break
            if (el.closest("header, nav, footer") != null) continue
            val rawHref = el.attr("href").trim()
            if (rawHref.isBlank() || rawHref.startsWith("#") || rawHref.startsWith("javascript:", ignoreCase = true)) continue
            if (!detailPathRegex.containsMatchIn(rawHref) || nonDetailLinkRegex.containsMatchIn(rawHref)) continue
            val fullUrl = fixUrl(rawHref)
            val normKey = fullUrl.trimEnd('/')
            if (normKey in seen) continue
            val imgEl = el.selectFirst("img") ?: el.parent()?.selectFirst("img")
            val title = sequenceOf(
                el.attr("title"),
                imgEl?.attr("alt"),
                el.selectFirst("h1, h2, h3, h4, .title, .name")?.text(),
                el.text()
            )
                .mapNotNull { it?.replace(Regex("""\\s+"""), " ")?.trim() }
                .firstOrNull { it.length in 2..120 && !actionTitleNoiseRegex.matches(it) && !adNoiseTitleRegex.containsMatchIn(it) }
                ?: continue
            seen.add(normKey)
            val posterUrl = fixUrlNull(
                imgEl?.attr("data-original")
                    ?.ifBlank { imgEl.attr("data-src") }
                    ?.ifBlank { imgEl.attr("data-lazy-src") }
                    ?.ifBlank { imgEl.attr("src") }
            )
            val tvType = inferTvTypeFromHint(title)
            results.add(
                newMovieSearchResponse(title, fullUrl, tvType) {
                    this.posterUrl = posterUrl
                }
            )
        }
        return results
    }

    private fun buildSearchUrl(template: String, rawQuery: String): String {
        val normTpl = template.trim().lowercase()
        val isSlugSearchPath =
            normTpl == "/search/{query}" ||
                normTpl == "/vodsearch/{query}" ||
                normTpl == "/vsearch/{query}" ||
                normTpl == "/so/{query}"
        val effectiveQuery = if (isSlugSearchPath) {
            rawQuery.trim().lowercase()
                .replace(Regex("""[\\s.:;=+]+"""), "-")
                .replace(Regex("""-+"""), "-")
                .trim('-')
        } else {
            rawQuery
        }
        val encodedQuery = URLEncoder.encode(effectiveQuery, "UTF-8")
        val encodedPath = encodedQuery.replace("+", "%20")
        val qIdx = template.indexOf('?')
        val replaced = if (qIdx >= 0) {
            val pathPart = template.substring(0, qIdx).replace("{query}", encodedPath)
            val queryPart = template.substring(qIdx).replace("{query}", encodedQuery)
            pathPart + queryPart
        } else {
            template.replace("{query}", encodedPath)
        }
        return when {
            replaced.startsWith("http") -> replaced
            replaced.startsWith("/") -> "\$mainUrl\$replaced"
            else -> "\$mainUrl/\$replaced"
        }
    }

    private fun isRootOnlyUrl(url: String): Boolean {
        val withoutScheme = url.substringAfter("://", url)
        val pathOnly = withoutScheme.substringAfter("/", "").substringBefore("?").trim('/')
        return pathOnly.isEmpty() || pathOnly.equals("index.php", ignoreCase = true) || pathOnly.equals("index.html", ignoreCase = true)
    }

    private fun normalizeSearchText(text: String): String {
        return try {
            text.lowercase().replace(Regex("""[^a-z0-9\\u4e00-\\u9fff\\u3040-\\u30ff\\uac00-\\ud7af]+"""), "")
        } catch (_: Throwable) {
            text.lowercase().filter { it.isLetterOrDigit() }
        }
    }

    private fun matchesQuery(title: String, rawQuery: String): Boolean {
        val tLower = title.lowercase()
        val qLower = rawQuery.lowercase().trim()
        if (qLower.isEmpty()) return false
        if (tLower.contains(qLower)) return true
        val tNorm = normalizeSearchText(title)
        val qNorm = normalizeSearchText(rawQuery)
        if (qNorm.isNotEmpty() && tNorm.contains(qNorm)) return true
        val tokens = qLower.split(Regex("""\\s+""")).filter { it.length >= 2 }
        if (tokens.size >= 2 && tokens.all { tok -> tLower.contains(tok) || tNorm.contains(normalizeSearchText(tok)) }) return true
        val cjk = qNorm.filter { it in '\\u4e00'..'\\u9fff' }
        if (cjk.length >= 4 && tNorm.contains(cjk.substring(0, 3))) return true
        return false
    }

    private fun rankSearchResults(items: List<SearchResponse>, rawQuery: String): List<SearchResponse> {
        val deduped = items.distinctBy { it.url.trimEnd('/') }
        val (matched, others) = deduped.partition { matchesQuery(it.name, rawQuery) || matchesQuery(it.url, rawQuery) }
        return matched + others
    }

    private fun buildDetailUrlFromPattern(vodId: String, patternOverride: String? = null): String {
        val pattern = patternOverride?.takeIf { it.isNotBlank() } ?: "${detailPatternKt}"
        val replaced = when {
            pattern.contains("{id}") -> pattern.replace("{id}", vodId)
            pattern.contains("{code}") -> pattern.replace("{code}", vodId)
            pattern.contains("{slug}") -> pattern.replace("{slug}", vodId)
            Regex("""/id(?:\\.html?)?$""", RegexOption.IGNORE_CASE).containsMatchIn(pattern) ->
                Regex("""/id(\\.html?)?$""", RegexOption.IGNORE_CASE).replace(pattern) { m -> "/\$vodId\${m.groupValues[1]}" }
            else -> "/index.php/vod/detail/id/\$vodId.html"
        }
        return fixUrl(replaced)
    }

    private fun inferTvTypeFromHint(hint: String): TvType {
        val lower = hint.lowercase()
        return when {
            lower.contains("动漫") || lower.contains("番剧") || lower.contains("国漫") || lower.contains("日漫") || lower.contains("anime") -> TvType.Anime
            lower.contains("纪录") || lower.contains("documentary") -> TvType.Documentary
            lower.contains("少儿") || lower.contains("卡通") || lower.contains("cartoon") -> TvType.Cartoon
            Regex("""(第\\d+[集期季]|更新至|全\\d+集|完结|连载|电视剧|连续剧|国产剧|美剧|韩剧|日剧|泰剧|短剧|综艺|s\\d{1,2}e\\d{1,2}|season\\s*\\d+|series|tv\\s*show)""").containsMatchIn(lower) -> TvType.TvSeries
            else -> TvType.${defaultTvType}
        }
    }

    private fun parseJsonObjectToSearchResponse(
        obj: JSONObject,
        rootUrlPattern: String? = null
    ): SearchResponse? {
        val vodId = obj.optString("vod_id", "")
            .ifBlank { obj.optString("id", "") }
            .ifBlank { obj.optString("code", "") }
            .ifBlank { obj.optString("slug", "") }
            .trim()
        val titleObj = obj.optJSONObject("title")
        val rawTitle = sequenceOf(
            obj.optString("vod_name", ""),
            titleObj?.optString("rendered", ""),
            obj.optString("title", ""),
            obj.optString("name", ""),
            obj.optString("videoName", "")
        )
            .mapNotNull {
                it?.replace(Regex("<[^>]+>"), "")
                    ?.replace(Regex("&#39;|&#x27;|&apos;", RegexOption.IGNORE_CASE), "'")
                    ?.replace("&quot;", "\\"")
                    ?.replace("&amp;", "&")
                    ?.replace("&lt;", "<")
                    ?.replace("&gt;", ">")
                    ?.replace(Regex("""\\s+"""), " ")
                    ?.trim()
            }
            .firstOrNull { it.isNotEmpty() && !adNoiseTitleRegex.containsMatchIn(it) }
            ?.take(160)
            ?: return null

        val rawUrl = sequenceOf(
            obj.optString("url", ""),
            obj.optString("link", ""),
            obj.optString("href", ""),
            obj.optString("detailUrl", ""),
            obj.optString("detail_url", "")
        )
            .map { it.trim() }
            .firstOrNull { it.isNotEmpty() && !it.startsWith("javascript:", ignoreCase = true) }

        val codeField = obj.optString("code", "").ifBlank { obj.optString("slug", "") }.trim()
        val displayTitle = if (codeField.isNotBlank() && !rawTitle.contains(codeField, ignoreCase = true)) {
            "[\${codeField.uppercase()}] \$rawTitle".take(160)
        } else {
            rawTitle
        }
        val hasCustomDetailPattern = !"${detailPatternKt}".equals("/index.php/vod/detail/id/{id}.html", ignoreCase = true)
        val preferCodeAsId = codeField.isNotBlank() && (
            "${detailPatternKt}".startsWith("/v/", ignoreCase = true) ||
                "${detailPatternKt}".contains("{code}", ignoreCase = true) ||
                "${detailPatternKt}".contains("{slug}", ignoreCase = true) ||
                "${searchIdFieldKt}".equals("code", ignoreCase = true) ||
                "${searchIdFieldKt}".equals("slug", ignoreCase = true)
            )
        val effectiveId = if (preferCodeAsId) codeField else vodId
        val finalUrl = when {
            !rawUrl.isNullOrBlank() -> fixUrl(rawUrl)
            preferCodeAsId -> buildDetailUrlFromPattern(codeField, rootUrlPattern)
            codeField.isNotBlank() && !hasCustomDetailPattern -> fixUrl("/v/\$codeField")
            effectiveId.isNotBlank() && (
                "${detailPatternKt}".contains("{id}") ||
                    "${detailPatternKt}".contains("{code}") ||
                    "${detailPatternKt}".contains("{slug}")
                ) -> buildDetailUrlFromPattern(effectiveId, rootUrlPattern)
            codeField.isNotBlank() -> fixUrl("/v/\$codeField")
            vodId.isNotBlank() -> buildDetailUrlFromPattern(vodId, rootUrlPattern)
            else -> return null
        }

        val embeddedPic = obj.optJSONObject("_embedded")
            ?.optJSONArray("wp:featuredmedia")
            ?.optJSONObject(0)
            ?.optString("source_url", "")
        val posterField = obj.optString("poster", "").trim()
        val thumbField = obj.optString("thumb", "").trim()
        val preferThumb = thumbField.isNotBlank() && (
            posterField.isBlank() ||
                posterField.contains("sextb.net", ignoreCase = true) ||
                thumbField.contains("/poster/", ignoreCase = true)
            )
        val posterRaw = sequenceOf(
            obj.optString("vod_pic", ""),
            obj.optString("pic", ""),
            if (preferThumb) thumbField else posterField,
            if (preferThumb) posterField else thumbField,
            obj.optString("cover", ""),
            obj.optString("image", ""),
            embeddedPic ?: ""
        ).firstOrNull { it.isNotBlank() }

        val typeHint = listOf(
            obj.optString("type_name", ""),
            obj.optString("vod_remarks", ""),
            obj.optString("@type", ""),
            displayTitle
        ).joinToString(" ")
        val tvType = inferTvTypeFromHint(typeHint)
        return newMovieSearchResponse(displayTitle, finalUrl, tvType) {
            this.posterUrl = fixUrlNull(posterRaw)
        }
    }

    private fun parseJsonSearchResults(rawText: String): List<SearchResponse> {
        val trimmed = rawText.trim()
        if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return emptyList()
        val results = mutableListOf<SearchResponse>()
        var rootUrlPattern: String? = null
        fun collectFromArray(arr: JSONArray?) {
            if (arr == null) return
            for (i in 0 until arr.length().coerceAtMost(40)) {
                val obj = arr.optJSONObject(i) ?: continue
                parseJsonObjectToSearchResponse(obj, rootUrlPattern)?.let { results.add(it) }
            }
        }
        return try {
            if (trimmed.startsWith("[")) {
                collectFromArray(JSONArray(trimmed))
            } else {
                val root = JSONObject(trimmed)
                val rawRootUrl = root.optString("url", "").trim()
                if (rawRootUrl.isNotBlank() && rawRootUrl.contains("id", ignoreCase = true)) {
                    rootUrlPattern = rawRootUrl
                }
                collectFromArray(root.optJSONArray("hits"))
                for (arrKey in listOf("list", "data", "results", "items", "records", "videos", "movies", "posts")) {
                    collectFromArray(root.optJSONArray(arrKey))
                }
                root.optJSONObject("data")?.let { nested ->
                    for (arrKey in listOf("hits", "list", "items", "results", "records", "videos", "movies", "posts")) {
                        collectFromArray(nested.optJSONArray(arrKey))
                    }
                }
            }
            results.distinctBy { it.url.trimEnd('/') }
        } catch (_: Throwable) {
            emptyList()
        }
    }

    private fun extractEmbeddedJsonSearchResults(document: Document): List<SearchResponse> {
        val found = mutableListOf<SearchResponse>()
        for (script in document.select("script[type=\\"application/ld+json\\"]")) {
            val txt = script.data().trim()
            if (txt.isEmpty()) continue
            try {
                val root = if (txt.startsWith("{")) JSONObject(txt) else null
                val list = root?.optJSONArray("itemListElement")
                if (list != null) {
                    for (i in 0 until list.length().coerceAtMost(40)) {
                        val entry = list.optJSONObject(i) ?: continue
                        val obj = entry.optJSONObject("item") ?: entry
                        parseJsonObjectToSearchResponse(obj)?.let { found.add(it) }
                    }
                }
            } catch (_: Throwable) {
                // ignore malformed JSON-LD
            }
        }
        val nextData = document.selectFirst("script#__NEXT_DATA__")?.data()?.trim().orEmpty()
        if (nextData.startsWith("{")) {
            found.addAll(collectSearchItemsRecursively(nextData))
        }
        return found.distinctBy { it.url.trimEnd('/') }
    }

    private fun collectSearchItemsRecursively(jsonText: String): List<SearchResponse> {
        val results = mutableListOf<SearchResponse>()
        var visited = 0
        fun walk(node: Any?) {
            if (node == null || visited > 250 || results.size >= 30) return
            visited++
            when (node) {
                is JSONObject -> {
                    val hasTitle = node.has("vod_name") || node.has("videoName") || (node.has("title") && (node.has("url") || node.has("href") || node.has("id") || node.has("vod_id")))
                    if (hasTitle) {
                        parseJsonObjectToSearchResponse(node)?.let { results.add(it) }
                    }
                    val keys = node.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val child = node.opt(k)
                        if (child is JSONObject || child is JSONArray) walk(child)
                    }
                }
                is JSONArray -> {
                    for (i in 0 until node.length().coerceAtMost(35)) {
                        val child = node.opt(i)
                        if (child is JSONObject || child is JSONArray) walk(child)
                    }
                }
            }
        }
        return try {
            walk(JSONObject(jsonText))
            results.distinctBy { it.url.trimEnd('/') }
        } catch (_: Throwable) {
            emptyList()
        }
    }

    private fun extractQueryParam(url: String, key: String): String? {
        val raw = Regex("""[?&]\$key=([^&#]+)""").find(url)?.groupValues?.getOrNull(1) ?: return null
        return try {
            URLDecoder.decode(raw, "UTF-8").trim()
        } catch (_: Throwable) {
            raw.trim()
        }
    }

    private suspend fun ensureProxyConfigLoaded() {
        if (cachedProxyOfficialSources != null && cachedProxyDirectSources != null) return
        val official = mutableSetOf("qilin", "fy", "official")
        val directPairs = mutableListOf<Pair<Int, String>>()
        try {
            val cfgUrl = fixUrl("${proxyApiPathKt}?action=config")
            val text = safeGetText(cfgUrl, extraHeaders = ajaxHeaders, timeout = 8L).trim()
            if (text.startsWith("{")) {
                val root = JSONObject(text)
                root.optString("official_source", "").trim().takeIf { it.isNotBlank() }?.let { official.add(it) }
                val sourcesObj = root.optJSONObject("sources")
                if (sourcesObj != null) {
                    val keys = sourcesObj.keys()
                    while (keys.hasNext()) {
                        val srcKey = keys.next()
                        val item = sourcesObj.optJSONObject(srcKey) ?: continue
                        val srcName = item.optString("name", "")
                        val fmt = item.optString("format", "").lowercase()
                        val order = item.optInt("order", 99)
                        val isOff = srcKey in official || srcName.contains("官采") || srcName.contains("官方源")
                        if (isOff && fmt != "xml") {
                            official.add(srcKey)
                        } else {
                            // Prefer 4k/360/dytt/ik/md before jl which can return 403 on some networks
                            val penalty = if (srcKey.equals("jl", ignoreCase = true)) 50 else 0
                            directPairs.add((order + penalty) to srcKey)
                        }
                    }
                }
            }
        } catch (_: Throwable) {
            // Fall back to default source classification
        }
        cachedProxyOfficialSources = official
        cachedProxyDirectSources = directPairs.sortedBy { it.first }.map { it.second }.distinct()
            .ifEmpty { listOf("mj", "360zy", "dytt", "ik", "md", "jl") }
    }

    private fun parseProxyHomeCategory(
        rawJson: String,
        categoryName: String,
        homeSource: String
    ): List<SearchResponse> {
        val trimmed = rawJson.trim()
        if (!trimmed.startsWith("{")) return emptyList()
        return try {
            val root = JSONObject(trimmed)
            val categories = root.optJSONObject("categories") ?: return emptyList()
            var arr = if (categoryName.isNotBlank()) categories.optJSONArray(categoryName) else null
            if (arr == null && categoryName.isNotBlank()) {
                val keys = categories.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    if (k.equals(categoryName, ignoreCase = true) || k.contains(categoryName)) {
                        arr = categories.optJSONArray(k)
                        break
                    }
                }
            }
            val list = mutableListOf<SearchResponse>()
            fun collect(itemsArr: JSONArray?) {
                if (itemsArr == null) return
                for (i in 0 until itemsArr.length().coerceAtMost(40)) {
                    val obj = itemsArr.optJSONObject(i) ?: continue
                    val id = obj.optString("id", "").ifBlank { obj.optString("vod_id", "") }.trim()
                    val title = obj.optString("name", "").ifBlank { obj.optString("vod_name", "") }.trim()
                    if (id.isBlank() || title.isBlank()) continue
                    val src = obj.optString("source", "").trim().ifBlank { homeSource }
                    val detailUrl = fixUrl(
                        "${proxyApiPathKt}?action=detail&source=\${URLEncoder.encode(src, "UTF-8")}&id=\${URLEncoder.encode(id, "UTF-8")}&title=\${URLEncoder.encode(title, "UTF-8")}"
                    )
                    val pic = obj.optString("pic", "").ifBlank { obj.optString("vod_pic", "") }.trim()
                    val hint = listOf(categoryName, obj.optString("type", ""), obj.optString("remarks", ""), title).joinToString(" ")
                    list.add(
                        newMovieSearchResponse(title, detailUrl, inferTvTypeFromHint(hint)) {
                            this.posterUrl = fixUrlNull(pic.ifBlank { null })
                        }
                    )
                }
            }
            if (arr != null) {
                collect(arr)
            } else {
                val maxItems = if (categoryName.isBlank()) 120 else 30
                val keys = categories.keys()
                while (keys.hasNext() && list.size < maxItems) {
                    collect(categories.optJSONArray(keys.next()))
                }
            }
            list.distinctBy { it.url }
        } catch (_: Throwable) {
            emptyList()
        }
    }

    override suspend fun getMainPage(page: Int, request: MainPageRequest): HomePageResponse {
        val baseUrl = when {
            request.data.startsWith("http") -> request.data
            request.data.startsWith("/") -> "\$mainUrl\${request.data}"
            else -> "\$mainUrl/\${request.data}"
        }
        if (baseUrl.contains("proxy.php", ignoreCase = true) && baseUrl.contains("action=home", ignoreCase = true)) {
            if (page > 1) return newHomePageResponse(request.name, emptyList(), hasNext = false)
            val homeSource = extractQueryParam(baseUrl, "source")?.ifBlank { "qilin" } ?: "qilin"
            val catName = extractQueryParam(baseUrl, "cat")?.ifBlank { request.name } ?: request.name
            val rawJson = cachedProxyHomeJson ?: try {
                val fetched = safeGetText(baseUrl, extraHeaders = ajaxHeaders, timeout = 15L).trim()
                if (fetched.startsWith("{")) {
                    cachedProxyHomeJson = fetched
                }
                fetched
            } catch (_: Throwable) {
                ""
            }
            val items = parseProxyHomeCategory(rawJson, catName, homeSource)
            return newHomePageResponse(request.name, items, hasNext = false)
        }
        val url = if (page <= 1) {
            baseUrl
        } else {
            val sep = if (baseUrl.contains("?")) "&" else "?"
            "\$baseUrl\${sep}page=\$page"
        }
        val items = try {
            val response = safeGet(url, timeout = 12L)
            val rawText = response.text.trim()
            if (rawText.startsWith("{") || rawText.startsWith("[")) {
                parseJsonSearchResults(rawText)
            } else {
                extractCardsFromDocument(response.document, false)
                    .ifEmpty { extractEmbeddedJsonSearchResults(response.document) }
            }
        } catch (_: Throwable) {
            emptyList()
        }
        return newHomePageResponse(request.name, items)
    }

    private fun Element.toSearchResult(): SearchResponse? {
        val anchors = if (tagName().equals("a", ignoreCase = true) && hasAttr("href")) {
            listOf(this)
        } else {
            select("a[href]")
        }

        val linkEl = anchors
            .filter { a ->
                val h = a.attr("href").trim()
                h.isNotBlank() &&
                    !h.startsWith("#") &&
                    !h.startsWith("javascript:", ignoreCase = true) &&
                    !nonDetailLinkRegex.containsMatchIn(h)
            }
            .maxByOrNull { a ->
                val h = a.attr("href")
                var s = 1
                if (Regex("""/(?:v|voddetail|vod/detail|detail)/""", RegexOption.IGNORE_CASE).containsMatchIn(h)) s += 6
                else if (Regex("""/(?:vodplay|player|play|watch|movie|video|tv|series|anime)/""", RegexOption.IGNORE_CASE).containsMatchIn(h)) s += 3
                val t = a.attr("title").trim()
                if (t.isNotBlank() && !actionTitleNoiseRegex.matches(t)) s += 2
                if (a.selectFirst("img") != null || a.hasAttr("data-original")) s += 1
                s
            }
            ?: selectFirst("${linkSelectorKt}")
            ?: return null

        val rawHref = linkEl.attr("href").trim()
        if (rawHref.isBlank() || rawHref.startsWith("#") || rawHref.startsWith("javascript:", ignoreCase = true)) {
            return null
        }
        val href = fixUrl(rawHref)

        val title = sequenceOf(
            selectFirst(".card__title, .module-card-item-title, .module-poster-item-title, .hl-item-title, .public-list-subtitle, .Title")?.text(),
            selectFirst(".module-card-item-title, .module-poster-item-title, .hl-item-title, .public-list-subtitle, .Title")?.attr("title"),
            selectFirst("h1, h2, h3, h4, .title, .name")?.text(),
            selectFirst("${titleSelectorKt}")?.text(),
            selectFirst("${titleSelectorKt}")?.attr("title"),
            linkEl.attr("title"),
            selectFirst("img")?.attr("alt"),
            linkEl.text()
        )
            .mapNotNull { it?.replace(Regex("""\\s+"""), " ")?.trim() }
            .firstOrNull {
                it.isNotEmpty() &&
                    !actionTitleNoiseRegex.matches(it) &&
                    !adNoiseTitleRegex.containsMatchIn(it) &&
                    !Regex("""^(trailer|watch the trailer|preview|预告|预告片)$""", RegexOption.IGNORE_CASE).matches(it)
            }
            ?.take(160)
            ?: return null

        val posterEl = selectFirst("${posterSelectorKt}")
            ?: selectFirst(".stui-vodlist__thumb, a.lazyload, img, [data-original]")
        val placeholderImgRe = Regex("""(?:default[-_]?(?:cover|poster|thumb|image|img)|no[-_]?(?:image|cover|poster)|placeholder|blank\\.(?:gif|png))""", RegexOption.IGNORE_CASE)
        val rawPosterCandidates = listOfNotNull(
            posterEl?.attr("data-original"),
            posterEl?.attr("data-src"),
            posterEl?.attr("data-lazy-src"),
            ${posterExtractExpr},
            posterEl?.attr("src"),
            selectFirst(".stui-vodlist__thumb, a.lazyload, [data-original]")?.attr("data-original"),
            linkEl.attr("data-original")
        ).map { it.trim() }.filter { it.isNotBlank() }
        val posterRaw = rawPosterCandidates.firstOrNull { !placeholderImgRe.containsMatchIn(it) }
            ?: rawPosterCandidates.firstOrNull()
        val posterUrl = fixUrlNull(posterRaw)
        val badgeText = selectFirst(".module-item-note, .pic-text, .pic-tag, .quality, .badge, .remarks")?.text().orEmpty()
        val tvType = inferTvTypeFromHint("\$title \$badgeText")

        return newMovieSearchResponse(title, href, tvType) {
            this.posterUrl = posterUrl
        }
    }

    private suspend fun trySearchMacCmsSuggest(encodedQuery: String): List<SearchResponse> {
        val url = "\$mainUrl/index.php/ajax/suggest?mid=1&wd=\$encodedQuery&limit=20"
        return try {
            val text = safeGet(url, extraHeaders = ajaxHeaders, timeout = 7L).text.trim()
            parseJsonSearchResults(text)
        } catch (_: Throwable) {
            emptyList()
        }
    }

    private suspend fun trySearchMacCmsJson(encodedQuery: String): List<SearchResponse> {
        val configuredApi = "${apiEndpointKt}"
        val apiBase = if (configuredApi.contains("api.php/provide/vod")) {
            configuredApi.substringBefore("?")
        } else {
            "/api.php/provide/vod/"
        }
        val baseFull = when {
            apiBase.startsWith("http") -> apiBase
            apiBase.startsWith("/") -> "\$mainUrl\$apiBase"
            else -> "\$mainUrl/\$apiBase"
        }
        val variants = listOf(
            "\$baseFull?ac=detail&wd=\$encodedQuery",
            "\$baseFull?ac=videolist&wd=\$encodedQuery"
        )
        for (apiUrl in variants) {
            try {
                val text = safeGet(apiUrl, extraHeaders = ajaxHeaders, timeout = 7L).text.trim()
                val hits = parseJsonSearchResults(text)
                if (hits.isNotEmpty()) return hits
            } catch (_: Throwable) {
                // try next MacCMS JSON variant
            }
        }
        return emptyList()
    }

    private suspend fun trySearchWordPressJson(encodedQuery: String): List<SearchResponse> {
        val urls = listOf(
            "\$mainUrl/wp-json/wp/v2/posts?search=\$encodedQuery&per_page=20&_embed=1",
            "\$mainUrl/wp-json/wp/v2/search?search=\$encodedQuery&per_page=20"
        )
        for (apiUrl in urls) {
            try {
                val text = safeGet(apiUrl, extraHeaders = ajaxHeaders, timeout = 7L).text.trim()
                val hits = parseJsonSearchResults(text)
                if (hits.isNotEmpty()) return hits
            } catch (_: Throwable) {
                // continue
            }
        }
        return emptyList()
    }

    private fun isSearchCaptchaHtml(rawText: String): Boolean {
        if (rawText.startsWith("{") || rawText.startsWith("[")) return false
        val stripped = rawText.replace("cf-turnstile-lazy", "", ignoreCase = true)
        return Regex(
            """(?:/(?:index\\.php/)?verify/index\\.html|mac_verify|verify_img|search_verify|请输入验证码|搜索验证码|输入验证码|图形验证码|安全验证|系统安全验证|人机验证|滑块验证|(?<![a-zA-Z0-9_-])(?:cf-turnstile|g-recaptcha|h-captcha)(?![a-zA-Z0-9_-])|challenges\\.cloudflare\\.com/turnstile|js\\.hcaptcha\\.com|geetest|__cf_chl_opt|cf-browser-verification|<title>[^<]*(?:checking your browser|just a moment)|enable javascript and cookies to continue)""",
            RegexOption.IGNORE_CASE
        ).containsMatchIn(stripped)
    }

    @SuppressLint("NewApi")
    private fun toPinyinSlugs(rawQuery: String): List<String> {
        val trimmed = rawQuery.trim()
        if (trimmed.isBlank()) return emptyList()
        val slugs = mutableListOf<String>()
        fun push(s: String) {
            val clean = s.lowercase()
                .replace(Regex("""^[-_]+|[-_]+$"""), "")
                .replace(Regex("""-{2,}"""), "-")
            if (clean.length in 2..64 && Regex("""^[a-z0-9][a-z0-9_-]+$""").matches(clean) && clean !in slugs) {
                slugs.add(clean)
            }
        }
        val cnMap = mapOf(
            '一' to "1", '二' to "2", '三' to "3", '四' to "4", '五' to "5",
            '六' to "6", '七' to "7", '八' to "8", '九' to "9", '十' to "10"
        )
        val hasCjk = trimmed.any { it in '\\u4e00'..'\\u9fff' }
        if (hasCjk) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return emptyList()
            val transliterator = try {
                Transliterator.getInstance("Han-Latin; NFD; [:Nonspacing Mark:] Remove; NFC")
            } catch (_: Throwable) {
                return emptyList()
            }
            fun hanToSlug(input: String): String {
                return transliterator.transliterate(input)
                    .lowercase()
                    .replace(Regex("""[^a-z0-9]+"""), "")
            }
            val normSeason = Regex("""第([一二三四五六七八九十])[季部辑]""").replace(trimmed) { m ->
                cnMap[m.groupValues[1].firstOrNull()] ?: m.groupValues[1]
            }.let { s ->
                Regex("""第(\\d+)[季部辑]""").replace(s) { m -> m.groupValues[1] }
            }
            val primary = hanToSlug(normSeason)
            push(primary)
            if (normSeason != trimmed) {
                push(hanToSlug(trimmed))
            }
            val lastChar = trimmed.lastOrNull()
            if (trimmed.length >= 2 && lastChar != null && cnMap.containsKey(lastChar)) {
                push(hanToSlug(trimmed.dropLast(1)) + cnMap[lastChar])
            }
            if (primary.isNotBlank() && !primary.last().isDigit()) {
                push("\${primary}2")
                push("\${primary}1")
            }
        } else {
            val lower = trimmed.lowercase()
            val joined = lower.replace(Regex("""[^a-z0-9]+"""), "")
            val hyphen = lower.replace(Regex("""[^a-z0-9]+"""), "-").trim('-')
            push(joined)
            push(hyphen)
            if (joined.isNotBlank() && !joined.last().isDigit()) {
                push("\${joined}2")
            }
        }
        return slugs.take(4)
    }

    private fun parseDetailPageAsSearchResponse(page: PageResult, fallbackUrl: String): SearchResponse? {
        val raw = page.text.trim()
        if (raw.length < 400 || isSearchCaptchaHtml(raw)) return null
        val doc = page.document
        val htmlTitle = doc.selectFirst("title")?.text()?.replace(Regex("""\\s+"""), " ")?.trim().orEmpty()
        if (Regex("""^(?:404|error|not found|页面不存在|找不到页面|系统发生错误|出错了)""", RegexOption.IGNORE_CASE).containsMatchIn(htmlTitle)) {
            return null
        }
        val hasDetailSignals =
            doc.selectFirst("a[href*=\\"/player/\\"], a[href*=\\"/vodplay/\\"], a[href*=\\"/play/\\"], .stui-content__playlist, .module-play-list, .stui-content__detail, .module-info-heading") != null ||
                Regex("""(?:详情介绍|主演|导演|立即播放|选集|player_aaaa)""").containsMatchIn(raw)
        if (!hasDetailSignals) return null

        fun cleanTitle(s: String): String = s
            .replace(Regex("""\\s+"""), " ")
            .replace(Regex("""(?:详情介绍|剧情介绍|在线观看|免费观看|高清完整版|全集|迅雷下载|百度云|完整版).*$"""), "")
            .replace(Regex("""\\s*[-_|｜—–]\\s*[^-_|｜—–]{1,30}$"""), "")
            .trim()

        val title = sequenceOf(
            doc.selectFirst(".stui-content__detail h1, .module-info-heading h1, .hl-dc-title, .detail-info h1, h1.title")?.text(),
            doc.selectFirst("meta[property=\\"og:title\\"]")?.attr("content"),
            doc.selectFirst("main h1, article h1, h1")?.text(),
            htmlTitle
        )
            .mapNotNull { it?.let(::cleanTitle) }
            .firstOrNull { it.length in 1..100 && !actionTitleNoiseRegex.matches(it) }
            ?: return null

        val posterEl = doc.selectFirst(".stui-content__thumb img, .stui-content__thumb a[data-original], .module-info-poster img, .hl-item-thumb, .detail-pic img, img.lazyload, [data-original]")
        val posterRaw = doc.selectFirst("meta[property=\\"og:image\\"]")?.attr("content")
            ?.ifBlank { posterEl?.attr("data-original") }
            ?.ifBlank { posterEl?.attr("data-src") }
            ?.ifBlank { posterEl?.attr("data-lazy-src") }
            ?.ifBlank { posterEl?.attr("src") }
        val finalUrl = page.url.ifBlank { fallbackUrl }
        val tvType = inferTvTypeFromHint(title)
        return newMovieSearchResponse(title, finalUrl, tvType) {
            this.posterUrl = fixUrlNull(posterRaw)
        }
    }

    private suspend fun tryDirectSlugSearch(rawQuery: String): List<SearchResponse> {
        val slugs = toPinyinSlugs(rawQuery)
        if (slugs.isEmpty()) return emptyList()
        val configuredPattern = "${slugDetailPatternKt}"
        val pattern = if (configuredPattern.contains("{slug}")) configuredPattern else "/video/{slug}.html"
        val results = mutableListOf<SearchResponse>()
        val seen = mutableSetOf<String>()
        for (slug in slugs) {
            val targetUrl = fixUrl(pattern.replace("{slug}", slug))
            try {
                val page = safeGet(targetUrl, timeout = 6L)
                val item = parseDetailPageAsSearchResponse(page, targetUrl)
                if (item != null) {
                    val key = item.url.trimEnd('/')
                    if (key !in seen) {
                        seen.add(key)
                        results.add(item)
                    }
                }
            } catch (_: Throwable) {
                // slug does not exist on this site, try next variant
            }
        }
        return rankSearchResults(results, rawQuery)
    }

    private suspend fun tryRssSearch(rawQuery: String): List<SearchResponse> {
        val feeds = listOf("\$mainUrl/rss.xml", "\$mainUrl/index.php/rss/index/page/2.xml")
        val results = mutableListOf<SearchResponse>()
        val seen = mutableSetOf<String>()
        val itemRegex = Regex("""<item\\b[^>]*>([\\s\\S]*?)</item>""", RegexOption.IGNORE_CASE)
        fun extractTag(block: String, tag: String): String {
            val raw = Regex("""<\$tag[^>]*>([\\s\\S]*?)</\$tag>""", RegexOption.IGNORE_CASE)
                .find(block)?.groupValues?.getOrNull(1).orEmpty()
            return raw
                .replace(Regex("""^<!\\[CDATA\\["""), "")
                .replace(Regex("""\\]\\]>$"""), "")
                .replace(Regex("<[^>]+>"), "")
                .replace("&amp;", "&")
                .replace("&quot;", "\\"")
                .replace(Regex("""\\s+"""), " ")
                .trim()
        }
        for (feedUrl in feeds) {
            try {
                val page = safeGet(feedUrl, timeout = 6L)
                val xml = page.text.trim()
                if (xml.isEmpty() || isSearchCaptchaHtml(xml) || !xml.contains("<item", ignoreCase = true)) continue
                for (m in itemRegex.findAll(xml)) {
                    val block = m.groupValues[1]
                    val rawTitle = extractTag(block, "title")
                    val rawLink = extractTag(block, "link")
                    val rawAuthor = extractTag(block, "author")
                    if (rawTitle.isBlank() || rawLink.isBlank()) continue
                    if (!matchesQuery(rawTitle, rawQuery) && !matchesQuery(rawAuthor, rawQuery)) continue
                    // Rewrite foreign mirror host (e.g. www.ddys.vip) to active mainUrl origin
                    val pathOnly = Regex("""^https?://[^/]+""", RegexOption.IGNORE_CASE).replace(rawLink, "")
                    val fullUrl = fixUrl(pathOnly.ifBlank { rawLink })
                    val key = fullUrl.trimEnd('/')
                    if (key in seen) continue
                    seen.add(key)
                    val cleanTitle = rawTitle.replace(Regex("""\\s+(?:更新至.*|全\\d+集|完结|HD.*|TC.*|蓝光.*)$"""), "").trim().ifBlank { rawTitle }
                    results.add(
                        newMovieSearchResponse(cleanTitle, fullUrl, inferTvTypeFromHint(rawTitle))
                    )
                    if (results.size >= 20) break
                }
                if (results.size >= 8) break
            } catch (_: Throwable) {
                // continue to next RSS page
            }
        }
        return rankSearchResults(results, rawQuery)
    }

    private suspend fun tryPostSearch(rawQuery: String, customEndpoint: String? = null): List<SearchResponse> {
        val normalizedCustom = customEndpoint
            ?.takeIf { it.isNotBlank() && !it.contains("{slug}") }
            ?.let { fixUrl(it.substringBefore("?")) }
        val postEndpoints = listOfNotNull(
            normalizedCustom,
            "\$mainUrl/ajax/search",
            "\$mainUrl/api/search",
            "\$mainUrl/search/-------------.html",
            "\$mainUrl/index.php/vod/search.html",
            "\$mainUrl/search.php",
            "\$mainUrl/search"
        ).distinct()
        for (endpoint in postEndpoints) {
            try {
                val isJsonEndpoint = endpoint.contains("/ajax/", ignoreCase = true) || endpoint.contains("/api/", ignoreCase = true)
                val reqHeaders = if (isJsonEndpoint) {
                    buildRequestHeaders(ajaxHeaders + mapOf("Origin" to mainUrl))
                } else {
                    buildRequestHeaders()
                }
                if (isJsonEndpoint) {
                    val isCustom = normalizedCustom != null && endpoint == normalizedCustom
                    val primaryParam = if (isCustom && "${searchParamKt}".isNotBlank()) "${searchParamKt}" else "q"
                    val paramCandidates = linkedSetOf(primaryParam, "q", "keyword", "wd").take(2)
                    var gotValidJson = false
                    for (paramKey in paramCandidates) {
                        var response = app.post(
                            endpoint,
                            headers = reqHeaders,
                            referer = "\$mainUrl/",
                            timeout = 8L,
                            data = mapOf(paramKey to rawQuery)
                        )
                        var rawText = response.text.trim()
                        if (isCloudflareChallenge(response.code, rawText)) {
                            safeGet("\$mainUrl/", timeout = 12L)
                            response = app.post(
                                endpoint,
                                headers = buildRequestHeaders(ajaxHeaders + mapOf("Origin" to mainUrl)),
                                referer = "\$mainUrl/",
                                timeout = 10L,
                                data = mapOf(paramKey to rawQuery),
                                interceptor = cfKiller
                            )
                            rawText = response.text.trim()
                        }
                        if (isSearchCaptchaHtml(rawText)) break
                        if (rawText.startsWith("{") || rawText.startsWith("[")) {
                            gotValidJson = true
                            val items = parseJsonSearchResults(rawText)
                            if (items.isNotEmpty()) return rankSearchResults(items, rawQuery)
                            if (paramKey == "q") break
                        }
                    }
                    // If the dedicated AJAX/API JSON endpoint responded cleanly with 0 hits, continue to HTML fallback in search()
                    if (isCustom && gotValidJson) {
                        return emptyList()
                    }
                    continue
                }
                val reqData = linkedMapOf(
                    "wd" to rawQuery,
                    "searchword" to rawQuery,
                    "keyword" to rawQuery,
                    "q" to rawQuery,
                    "${searchParamKt}" to rawQuery
                )
                var response = app.post(
                    endpoint,
                    headers = reqHeaders,
                    referer = "\$mainUrl/",
                    timeout = 8L,
                    data = reqData
                )
                var rawText = response.text.trim()
                if (isCloudflareChallenge(response.code, rawText)) {
                    safeGet("\$mainUrl/", timeout = 12L)
                    response = app.post(
                        endpoint,
                        headers = buildRequestHeaders(),
                        referer = "\$mainUrl/",
                        timeout = 10L,
                        data = reqData,
                        interceptor = cfKiller
                    )
                    rawText = response.text.trim()
                }
                if (isSearchCaptchaHtml(rawText)) continue
                val items = if (rawText.startsWith("{") || rawText.startsWith("[")) {
                    parseJsonSearchResults(rawText)
                } else {
                    extractCardsFromDocument(response.document, true, rawQuery)
                        .ifEmpty { extractEmbeddedJsonSearchResults(response.document) }
                        .ifEmpty { extractVideoLinksFallback(response.document) }
                }
                if (items.isNotEmpty()) return rankSearchResults(items, rawQuery)
            } catch (_: Throwable) {
                // continue
            }
        }
        return emptyList()
    }

    private suspend fun tryCatalogFilterSearch(rawQuery: String): List<SearchResponse> {
        val matched = mutableListOf<SearchResponse>()
        val seen = mutableSetOf<String>()
        val scanUrls = (listOf("\$mainUrl/") + mainPage.take(4).map { entry ->
            if (entry.data.startsWith("http")) entry.data else "\$mainUrl\${entry.data}"
        }).distinct()
        for (url in scanUrls) {
            try {
                if (url.contains("proxy.php", ignoreCase = true) && url.contains("action=home", ignoreCase = true)) {
                    val rawJson = cachedProxyHomeJson ?: safeGetText(url, extraHeaders = ajaxHeaders, timeout = 12L).trim()
                    if (rawJson.startsWith("{")) {
                        cachedProxyHomeJson = rawJson
                        val homeSource = extractQueryParam(url, "source")?.ifBlank { "qilin" } ?: "qilin"
                        val allHomeItems = parseProxyHomeCategory(rawJson, "", homeSource)
                        for (item in allHomeItems) {
                            val key = item.url.trimEnd('/')
                            if (key !in seen && (matchesQuery(item.name, rawQuery) || matchesQuery(item.url, rawQuery))) {
                                seen.add(key)
                                matched.add(item)
                            }
                        }
                    }
                    continue
                }
                val page = safeGet(url, timeout = 6L)
                if (isSearchCaptchaHtml(page.text)) continue
                val cards = extractCardsFromDocument(page.document, false)
                    .ifEmpty { extractEmbeddedJsonSearchResults(page.document) }
                for (item in cards) {
                    val key = item.url.trimEnd('/')
                    if (key !in seen && (matchesQuery(item.name, rawQuery) || matchesQuery(item.url, rawQuery))) {
                        seen.add(key)
                        matched.add(item)
                    }
                }
            } catch (_: Throwable) {
                // continue scanning next category
            }
        }
        return matched
    }

    private suspend fun fetchProxySearchJson(encodedQuery: String, cachedOnly: Boolean = false): JSONObject? {
        val basePath = "${proxyApiPathKt}?action=search&wd=\$encodedQuery&page=1" + if (cachedOnly) "&cached_only=1" else ""
        val searchUrl = fixUrl(basePath)
        val timeoutSec = if (cachedOnly) 10L else 22L
        var text = try {
            safeGetText(searchUrl, extraHeaders = ajaxHeaders, timeout = timeoutSec).trim()
        } catch (_: Throwable) {
            ""
        }
        if (!text.startsWith("{")) {
            // Re-run LocalHumanGate PoW once if non-JSON / challenge HTML returned
            ensureProxyHumanGateCookie(force = true)
            text = try {
                safeGetText(searchUrl, extraHeaders = ajaxHeaders, timeout = timeoutSec).trim()
            } catch (_: Throwable) {
                ""
            }
        }
        if (!text.startsWith("{")) return null
        val root = try {
            JSONObject(text)
        } catch (_: Throwable) {
            return null
        }
        if (root.optBoolean("need_captcha", false)) {
            try {
                val capUrl = fixUrl("${proxyApiPathKt}?action=captcha")
                val capText = safeGetText(capUrl, extraHeaders = ajaxHeaders, timeout = 8L).trim()
                if (capText.startsWith("{")) {
                    val capObj = JSONObject(capText)
                    val token = capObj.optString("token", "").trim()
                    val question = capObj.optString("question", "").trim()
                    val answer = solveSimpleMathCaptcha(question)
                    if (token.isNotBlank() && answer != null) {
                        val retryUrl = fixUrl(
                            "\$basePath&captcha=\${URLEncoder.encode(token, "UTF-8")}&captcha_answer=\$answer"
                        )
                        val retryText = safeGetText(retryUrl, extraHeaders = ajaxHeaders, timeout = timeoutSec).trim()
                        if (retryText.startsWith("{")) {
                            return JSONObject(retryText)
                        }
                    }
                }
            } catch (_: Throwable) {
                // Return original JSON if captcha retry failed
            }
        }
        return root
    }

    private suspend fun trySearchProxyApi(rawQuery: String, encodedQuery: String): List<SearchResponse> {
        ensureProxyHumanGateCookie(force = false)
        val officialSet = cachedProxyOfficialSources ?: setOf("qilin", "fy", "official")
        return try {
            var root = fetchProxySearchJson(encodedQuery, cachedOnly = false)
            var arr = root?.optJSONArray("results")
            if (arr == null || arr.length() == 0) {
                root = fetchProxySearchJson(encodedQuery, cachedOnly = true)
                arr = root?.optJSONArray("results")
            }
            if (arr == null || arr.length() == 0) return emptyList()
            val scored = mutableListOf<Pair<Int, SearchResponse>>()
            val seen = mutableSetOf<String>()
            for (i in 0 until arr.length().coerceAtMost(80)) {
                val obj = arr.optJSONObject(i) ?: continue
                val id = obj.optString("id", "").trim()
                val rawName = obj.optString("name", "").replace(Regex("""\\s+"""), " ").trim()
                val src = obj.optString("source", "").trim().ifBlank { "qilin" }
                if (id.isBlank() || rawName.isBlank()) continue
                val dedupKey = "\$src:\$id"
                if (dedupKey in seen) continue
                seen.add(dedupKey)

                val srcName = obj.optString("source_name", "").trim()
                val picRaw = if (obj.isNull("pic")) "" else obj.optString("pic", "").trim()
                val pic = if (picRaw.equals("null", ignoreCase = true)) "" else picRaw
                val typeStr = obj.optString("type", "").trim()
                val remarks = obj.optString("remarks", "").trim()
                val displayName = if (srcName.isNotBlank() && !rawName.contains(srcName)) {
                    "\$rawName [\$srcName]"
                } else {
                    rawName
                }
                val detailUrl = fixUrl(
                    "${proxyApiPathKt}?action=detail&source=\${URLEncoder.encode(src, "UTF-8")}&id=\${URLEncoder.encode(id, "UTF-8")}&title=\${URLEncoder.encode(rawName, "UTF-8")}"
                )
                val tvType = inferTvTypeFromHint("\$typeStr \$remarks \$rawName")
                val resp = newMovieSearchResponse(displayName, detailUrl, tvType) {
                    this.posterUrl = fixUrlNull(pic.ifBlank { null })
                }
                val isOfficial = src in officialSet || srcName.contains("官采") || srcName.contains("官方源")
                var score = 0
                if (matchesQuery(rawName, rawQuery)) score += 1000
                if (!isOfficial) {
                    score += if (src.equals("jl", ignoreCase = true)) 160 else 220
                }
                if (pic.isNotBlank()) score += 20
                scored.add(score to resp)
            }
            scored.sortedByDescending { it.first }.map { it.second }.take(35)
        } catch (_: Throwable) {
            emptyList()
        }
    }

    override suspend fun quickSearch(query: String): List<SearchResponse> = search(query)

    override suspend fun search(query: String): List<SearchResponse> {
        val trimmed = query.trim()
        if (trimmed.isBlank()) return emptyList()
        val encoded = URLEncoder.encode(trimmed, "UTF-8")
        var fallbackResults: List<SearchResponse> = emptyList()
        var captchaHit = false

        val primarySearchMode = "${searchModeKt}"

        // Stage 0p: Multi-source Proxy Aggregator JSON API (e.g. /api/proxy.php?action=search&wd=...)
        if (primarySearchMode == "proxy-api" || "${apiEndpointKt}".contains("proxy.php", ignoreCase = true)) {
            val proxyHits = trySearchProxyApi(trimmed, encoded)
            if (proxyHits.isNotEmpty()) return proxyHits
        }

        // Stage 0a: If extraction verified zero-CAPTCHA direct pinyin/slug detail resolution, run it first!
        if (primarySearchMode == "slug-direct") {
            val slugHits = tryDirectSlugSearch(trimmed)
            val rssHits = tryRssSearch(trimmed)
            val combined = rankSearchResults(slugHits + rssHits, trimmed)
            if (combined.isNotEmpty()) return combined
        }

        // Stage 0b: Fast CAPTCHA-free JSON APIs first for MacCMS / GET JSON-verified sites
        ${
          isMacCms || (searchVerified && site.searchConfig?.responseType === 'json' && searchMethodKt !== 'POST')
            ? `val primarySuggestHits = trySearchMacCmsSuggest(encoded)
        if (primarySuggestHits.isNotEmpty()) {
            val ranked = rankSearchResults(primarySuggestHits, trimmed)
            if (ranked.any { matchesQuery(it.name, trimmed) || matchesQuery(it.url, trimmed) }) return ranked
            fallbackResults = ranked
        }
        val primaryJsonHits = trySearchMacCmsJson(encoded)
        if (primaryJsonHits.isNotEmpty()) {
            val ranked = rankSearchResults(primaryJsonHits, trimmed)
            if (ranked.any { matchesQuery(it.name, trimmed) || matchesQuery(it.url, trimmed) }) return ranked
            if (fallbackResults.isEmpty()) fallbackResults = ranked
        }`
            : `// HTML/POST-first site; MacCMS JSON APIs run as fallback below.`
        }

        ${
          searchMethodKt === 'POST'
            ? `// Priority 0c: Extraction detected a POST search form or JS AJAX live-search endpoint
        val primaryPostHits = tryPostSearch(trimmed, "${escapedSearchTemplate}")
        if (primaryPostHits.isNotEmpty()) {
            // Dedicated verified JSON search endpoints (e.g. Meilisearch /ajax/search) match multi-language titles, actors & tags server-side
            if (${searchVerified && site.searchConfig?.responseType === 'json' ? 'true' : 'false'} || primaryPostHits.any { matchesQuery(it.name, trimmed) || matchesQuery(it.url, trimmed) }) {
                return primaryPostHits
            }
            if (fallbackResults.isEmpty()) fallbackResults = primaryPostHits
        }`
            : ''
        }

        // Stage 1: Compact, CMS-prioritized GET HTML/JSON search endpoints (strict 8s timeout)
        val candidateTemplates = listOf(
${getTemplatesKt}
        ).distinct()

        for (template in candidateTemplates) {
            if ("${searchMethodKt}" == "POST" && template == "${escapedSearchTemplate}") continue
            try {
                val searchUrl = buildSearchUrl(template, trimmed)
                val page = safeGet(searchUrl, timeout = 8L)
                val rawText = page.text.trim()
                val items = if (rawText.startsWith("{") || rawText.startsWith("[")) {
                    parseJsonSearchResults(rawText)
                } else {
                    val doc = page.document
                    extractCardsFromDocument(doc, true, trimmed)
                        .ifEmpty { extractEmbeddedJsonSearchResults(doc) }
                        .ifEmpty { extractVideoLinksFallback(doc) }
                }
                if (items.isEmpty() && isSearchCaptchaHtml(rawText)) {
                    captchaHit = true
                    continue
                }
                if (items.isNotEmpty()) {
                    val ranked = rankSearchResults(items, trimmed)
                    val hasDirectMatch = ranked.any { matchesQuery(it.name, trimmed) || matchesQuery(it.url, trimmed) }
                    if (hasDirectMatch) {
                        return ranked
                    }
                    // Ignore root homepage responses when a site ignores ?s= / ?q= params
                    if (!isRootOnlyUrl(searchUrl) && fallbackResults.isEmpty()) {
                        fallbackResults = ranked
                    }
                }
            } catch (_: Throwable) {
                // Continue trying fallback search endpoints
            }
        }

        // Stage 2: MacCMS Suggest + JSON API fallback (if not already probed in Stage 0)
        ${
          isMacCms || (searchVerified && site.searchConfig?.responseType === 'json')
            ? `// MacCMS JSON APIs already checked in Stage 0.`
            : `val suggestHits = trySearchMacCmsSuggest(encoded)
        if (suggestHits.isNotEmpty()) {
            val ranked = rankSearchResults(suggestHits, trimmed)
            if (ranked.any { matchesQuery(it.name, trimmed) || matchesQuery(it.url, trimmed) }) return ranked
            if (fallbackResults.isEmpty()) fallbackResults = ranked
        }
        val jsonHits = trySearchMacCmsJson(encoded)
        if (jsonHits.isNotEmpty()) {
            val ranked = rankSearchResults(jsonHits, trimmed)
            if (ranked.any { matchesQuery(it.name, trimmed) || matchesQuery(it.url, trimmed) }) return ranked
            if (fallbackResults.isEmpty()) fallbackResults = ranked
        }`
        }

        // Stage 3: WordPress REST API search fallback
        val wpHits = trySearchWordPressJson(encoded)
        if (wpHits.isNotEmpty()) {
            val ranked = rankSearchResults(wpHits, trimmed)
            if (ranked.any { matchesQuery(it.name, trimmed) || matchesQuery(it.url, trimmed) }) return ranked
            if (fallbackResults.isEmpty()) fallbackResults = ranked
        }

        // Stage 4: POST form search fallback
        ${
          searchMethodKt === 'POST'
            ? `// POST search already attempted in Priority 0c.`
            : `val postHits = tryPostSearch(trimmed)
        if (postHits.isNotEmpty()) {
            if (postHits.any { matchesQuery(it.name, trimmed) || matchesQuery(it.url, trimmed) }) return postHits
            if (fallbackResults.isEmpty()) fallbackResults = postHits
        }`
        }

        // Stage 5: Zero-CAPTCHA Direct Pinyin/Slug Detail Resolution + RSS Feed Search
        if (primarySearchMode != "slug-direct" && (fallbackResults.isEmpty() || captchaHit)) {
            val slugHits = tryDirectSlugSearch(trimmed)
            val rssHits = tryRssSearch(trimmed)
            val bypassCombined = rankSearchResults(slugHits + rssHits, trimmed)
            if (bypassCombined.isNotEmpty()) return bypassCombined
        }

        // Stage 6: Non-CAPTCHA homepage & category catalog scan fallback
        if (fallbackResults.isEmpty()) {
            val catalogHits = tryCatalogFilterSearch(trimmed)
            if (catalogHits.isNotEmpty()) return catalogHits
        }

        return fallbackResults
    }

    private fun extractNumericVodId(url: String): String? {
        return Regex("""/(?:vod/detail/id|voddetail|vodplay|vod/play/id|detail|video|movie)/(\\d+)""", RegexOption.IGNORE_CASE)
            .find(url)?.groupValues?.getOrNull(1)
            ?: Regex("""[?&]id=(\\d+)""").find(url)?.groupValues?.getOrNull(1)
    }

    private suspend fun fetchMacCmsDirectStreams(vodId: String): List<Pair<String, String>> {
        val configuredApi = "${apiEndpointKt}"
        val apiBase = if (configuredApi.contains("api.php/provide/vod")) {
            configuredApi.substringBefore("?")
        } else {
            "/api.php/provide/vod/"
        }
        val apiUrl = when {
            apiBase.startsWith("http") -> "\$apiBase?ac=detail&ids=\$vodId"
            apiBase.startsWith("/") -> "\$mainUrl\$apiBase?ac=detail&ids=\$vodId"
            else -> "\$mainUrl/\$apiBase?ac=detail&ids=\$vodId"
        }
        return try {
            val text = app.get(apiUrl, headers = ajaxHeaders, timeout = 8L).text.trim()
            if (!text.startsWith("{")) return emptyList()
            val item = JSONObject(text).optJSONArray("list")?.optJSONObject(0) ?: return emptyList()
            val playUrlRaw = item.optString("vod_play_url", "")
            val groups = playUrlRaw.split("\\u0024\\u0024\\u0024").map { group ->
                group.split("#").mapIndexedNotNull { idx, part ->
                    val seg = part.split('$')
                    val epName = (if (seg.size >= 2) seg[0] else "第 \${idx + 1} 集").trim().ifBlank { "第 \${idx + 1} 集" }
                    val epUrl = (if (seg.size >= 2) seg[1] else seg[0]).trim()
                    if (epUrl.startsWith("http")) epName to epUrl else null
                }
            }.filter { it.isNotEmpty() }
            // Prefer groups containing direct .m3u8 / .mp4 streams
            groups.firstOrNull { g -> g.any { isDirectMediaUrl(it.second) } }
                ?: groups.firstOrNull()
                ?: emptyList()
        } catch (_: Throwable) {
            emptyList()
        }
    }

    private suspend fun tryLoadFromMacCmsApi(url: String): LoadResponse? {
        val vodId = extractNumericVodId(url) ?: return null
        val configuredApi = "${apiEndpointKt}"
        val apiBase = if (configuredApi.contains("api.php/provide/vod")) {
            configuredApi.substringBefore("?")
        } else {
            "/api.php/provide/vod/"
        }
        val apiUrl = when {
            apiBase.startsWith("http") -> "\$apiBase?ac=detail&ids=\$vodId"
            apiBase.startsWith("/") -> "\$mainUrl\$apiBase?ac=detail&ids=\$vodId"
            else -> "\$mainUrl/\$apiBase?ac=detail&ids=\$vodId"
        }
        return try {
            val text = app.get(apiUrl, headers = ajaxHeaders, timeout = 8L).text.trim()
            if (!text.startsWith("{")) return null
            val item = JSONObject(text).optJSONArray("list")?.optJSONObject(0) ?: return null
            val title = item.optString("vod_name", "").trim().ifBlank { return null }
            val poster = fixUrlNull(item.optString("vod_pic", "").trim().ifBlank { null })
            val plot = item.optString("vod_content", "").replace(Regex("<[^>]+>"), "").trim().ifBlank { null }
            val playUrlRaw = item.optString("vod_play_url", "")
            val groups = playUrlRaw.split("\\u0024\\u0024\\u0024").map { group ->
                group.split("#").mapIndexedNotNull { idx, part ->
                    val seg = part.split('$')
                    val epName = (if (seg.size >= 2) seg[0] else "第 \${idx + 1} 集").trim().ifBlank { "第 \${idx + 1} 集" }
                    val epUrl = (if (seg.size >= 2) seg[1] else seg[0]).trim()
                    if (epUrl.startsWith("http")) epName to epUrl else null
                }
            }.filter { it.isNotEmpty() }
            val chosen = groups.firstOrNull { g -> g.any { isDirectMediaUrl(it.second) } }
                ?: groups.firstOrNull()
                ?: return null
            if (chosen.size > 1) {
                val episodes = chosen.mapIndexed { index, (epName, epUrl) ->
                    newEpisode(epUrl) {
                        this.name = epName
                        this.episode = index + 1
                    }
                }
                newTvSeriesLoadResponse(title, url, TvType.TvSeries, episodes) {
                    this.posterUrl = poster
                    this.plot = plot
                }
            } else {
                newMovieLoadResponse(title, url, TvType.Movie, chosen[0].second) {
                    this.posterUrl = poster
                    this.plot = plot
                }
            }
        } catch (_: Throwable) {
            null
        }
    }

    private suspend fun fetchProxyDetailInfo(
        source: String,
        id: String
    ): Triple<JSONObject?, List<Pair<String, String>>, Boolean> {
        val detailApi = fixUrl(
            "${proxyApiPathKt}?action=detail&source=\${URLEncoder.encode(source, "UTF-8")}&id=\${URLEncoder.encode(id, "UTF-8")}"
        )
        return try {
            val text = safeGetText(detailApi, extraHeaders = ajaxHeaders, timeout = 15L).trim()
            if (!text.startsWith("{")) return Triple(null, emptyList(), false)
            val details = JSONObject(text).optJSONArray("details") ?: return Triple(null, emptyList(), false)
            val item = details.optJSONObject(0) ?: return Triple(null, emptyList(), false)
            val groupsArr = item.optJSONArray("episodes")
            val parsedGroups = mutableListOf<List<Pair<String, String>>>()
            if (groupsArr != null) {
                for (g in 0 until groupsArr.length()) {
                    val gObj = groupsArr.optJSONObject(g) ?: continue
                    val epsArr = gObj.optJSONArray("episodes") ?: continue
                    val eps = mutableListOf<Pair<String, String>>()
                    for (e in 0 until epsArr.length()) {
                        val epObj = epsArr.optJSONObject(e) ?: continue
                        val epName = epObj.optString("name", "").trim().ifBlank { "第 \${e + 1} 集" }
                        val epUrl = epObj.optString("url", "").trim()
                        if (epUrl.startsWith("http")) {
                            eps.add(epName to epUrl)
                        }
                    }
                    if (eps.isNotEmpty()) parsedGroups.add(eps)
                }
            }
            val directGroup = parsedGroups.firstOrNull { g -> g.any { isDirectMediaUrl(it.second) } }
            val chosen = directGroup ?: parsedGroups.firstOrNull() ?: emptyList()
            Triple(item, chosen, directGroup != null)
        } catch (_: Throwable) {
            Triple(null, emptyList(), false)
        }
    }

    private suspend fun tryLoadFromProxyApi(url: String): LoadResponse? {
        val src = extractQueryParam(url, "source")?.ifBlank { "qilin" } ?: "qilin"
        val id = extractQueryParam(url, "id")?.takeIf { it.isNotBlank() } ?: return null
        val hintTitle = extractQueryParam(url, "title").orEmpty()
            .replace(Regex("""\\s*\\[[^\\]]+\\]$"""), "")
            .trim()
        ensureProxyConfigLoaded()
        val officialSet = cachedProxyOfficialSources ?: setOf("qilin", "fy", "official")

        val (primaryObj, primaryEps, primaryHasDirect) = fetchProxyDetailInfo(src, id)
        val title = primaryObj?.optString("name", "")?.trim()?.ifBlank { hintTitle } ?: hintTitle
        if (title.isBlank()) return null
        var poster = primaryObj?.optString("pic", "")?.trim().orEmpty()
        var plot = primaryObj?.optString("content", "")?.replace(Regex("<[^>]+>"), "")?.trim().orEmpty()

        // Collect playable direct-m3u8 line(s): (sourceLabel, episodes)
        val directLinePacks = mutableListOf<Pair<String, List<Pair<String, String>>>>()
        if (primaryHasDirect && primaryEps.isNotEmpty()) {
            directLinePacks.add(src to primaryEps)
        }

        // If user clicked an official-link item (e.g. from Homepage qilin) or jl (which can 403),
        // automatically cross-search matching direct .m3u8 lines so playback succeeds immediately!
        if (!primaryHasDirect || src.equals("jl", ignoreCase = true)) {
            try {
                val encodedTitle = URLEncoder.encode(title, "UTF-8")
                val searchRoot = fetchProxySearchJson(encodedTitle, cachedOnly = false)
                    ?: fetchProxySearchJson(encodedTitle, cachedOnly = true)
                if (searchRoot != null) {
                    val arr = searchRoot.optJSONArray("results")
                    val altCandidates = mutableListOf<Triple<Int, String, Pair<String, String>>>()
                    val seenSrc = mutableSetOf(src)
                    if (arr != null) {
                        for (i in 0 until arr.length().coerceAtMost(50)) {
                            val cand = arr.optJSONObject(i) ?: continue
                            val cSrc = cand.optString("source", "").trim()
                            val cId = cand.optString("id", "").trim()
                            val cName = cand.optString("name", "").trim()
                            val cSrcName = cand.optString("source_name", "").trim().ifBlank { cSrc }
                            if (cSrc.isBlank() || cId.isBlank() || cSrc in seenSrc) continue
                            if (cSrc in officialSet || cSrcName.contains("官采") || cSrcName.contains("官方源")) continue
                            if (!matchesQuery(cName, title)) continue
                            seenSrc.add(cSrc)
                            val exactBonus = if (normalizeSearchText(cName) == normalizeSearchText(title)) 100 else 0
                            val lineBonus = if (cSrc.equals("jl", ignoreCase = true)) 10 else 50
                            altCandidates.add(Triple(exactBonus + lineBonus, cSrcName, cSrc to cId))
                        }
                    }
                    for ((_, label, pair) in altCandidates.sortedByDescending { it.first }.take(3)) {
                        val (altObj, altEps, altDirect) = fetchProxyDetailInfo(pair.first, pair.second)
                        if (altDirect && altEps.isNotEmpty()) {
                            // Prefer reliable direct lines (mj/360zy/dytt/ik/md) ahead of jl
                            if (src.equals("jl", ignoreCase = true) && !pair.first.equals("jl", ignoreCase = true)) {
                                directLinePacks.add(0, label to altEps)
                            } else {
                                directLinePacks.add(label to altEps)
                            }
                            if (poster.isBlank()) poster = altObj?.optString("pic", "")?.trim().orEmpty()
                            if (plot.isBlank()) plot = altObj?.optString("content", "")?.replace(Regex("<[^>]+>"), "")?.trim().orEmpty()
                            if (directLinePacks.size >= 3) break
                        }
                    }
                }
            } catch (_: Throwable) {
                // Keep whatever episodes we already fetched
            }
        }

        val finalPoster = fixUrlNull(poster.ifBlank { null })
        val finalPlot = plot.ifBlank { null }

        if (directLinePacks.isNotEmpty()) {
            val basePack = directLinePacks.first().second
            val packedEpisodes = basePack.mapIndexed { idx, (epName, epUrl) ->
                val sourcesArr = JSONArray()
                val seenEpUrls = mutableSetOf<String>()
                for ((lineLabel, lineEps) in directLinePacks) {
                    val matchEp = lineEps.getOrNull(idx) ?: if (basePack.size == 1) lineEps.firstOrNull() else null
                    val u = matchEp?.second ?: continue
                    if (u in seenEpUrls) continue
                    seenEpUrls.add(u)
                    sourcesArr.put(JSONObject().put("label", lineLabel).put("url", u))
                }
                val epData = if (sourcesArr.length() > 1) {
                    "proxyplay::" + sourcesArr.toString()
                } else {
                    epUrl
                }
                epName to epData
            }
            return if (packedEpisodes.size > 1) {
                val episodes = packedEpisodes.mapIndexed { index, (epName, epData) ->
                    newEpisode(epData) {
                        this.name = epName
                        this.episode = index + 1
                    }
                }
                newTvSeriesLoadResponse(title, url, TvType.TvSeries, episodes) {
                    this.posterUrl = finalPoster
                    this.plot = finalPlot
                }
            } else {
                newMovieLoadResponse(title, url, TvType.Movie, packedEpisodes[0].second) {
                    this.posterUrl = finalPoster
                    this.plot = finalPlot
                }
            }
        }

        if (primaryEps.isNotEmpty()) {
            return if (primaryEps.size > 1) {
                val episodes = primaryEps.mapIndexed { index, (epName, epUrl) ->
                    newEpisode(epUrl) {
                        this.name = epName
                        this.episode = index + 1
                    }
                }
                newTvSeriesLoadResponse(title, url, TvType.TvSeries, episodes) {
                    this.posterUrl = finalPoster
                    this.plot = finalPlot
                }
            } else {
                newMovieLoadResponse(title, url, TvType.Movie, primaryEps[0].second) {
                    this.posterUrl = finalPoster
                    this.plot = finalPlot
                }
            }
        }

        return null
    }

    override suspend fun load(url: String): LoadResponse? {
        if (isDirectMediaUrl(url)) {
            return newMovieLoadResponse(name, url, TvType.Movie, url)
        }
        if (url.contains("proxy.php", ignoreCase = true) && url.contains("action=detail", ignoreCase = true)) {
            tryLoadFromProxyApi(url)?.let { return it }
        }
        val document = try {
            safeGet(url, timeout = 12L).document
        } catch (_: Throwable) {
            return tryLoadFromMacCmsApi(url)
        }
        val title = sequenceOf(
            document.selectFirst(".module-info-heading h1, .stui-content__detail h1, .hl-dc-title, .detail-info h1, .vod-title, h1.title")?.text(),
            document.selectFirst("meta[property=\\"og:title\\"]")?.attr("content"),
            document.selectFirst("main h1, article h1, h1")?.text(),
            document.selectFirst("title")?.text()?.substringBefore(" - ")?.substringBefore("_")
        )
            .mapNotNull { it?.replace(Regex("""\\s+"""), " ")?.trim() }
            .firstOrNull { it.isNotBlank() }
            ?: return tryLoadFromMacCmsApi(url)

        val thumbEl = document.selectFirst(".module-info-poster img, .stui-content__thumb img, .stui-content__thumb a[data-original], .hl-item-thumb, .detail-pic img, img.lazyload, [data-original]")
        val poster = fixUrlNull(
            document.selectFirst("meta[property=\\"og:image\\"]")?.attr("content")
                ?.ifBlank { thumbEl?.attr("data-original") }
                ?.ifBlank { thumbEl?.attr("data-src") }
                ?.ifBlank { thumbEl?.attr("data-lazy-src") }
                ?.ifBlank { thumbEl?.attr("src") }
        )
        val plot = document.selectFirst("meta[name=\\"description\\"]")?.attr("content")?.trim()

        // First try structured single-line playlist containers to avoid concatenating 5 duplicate mirror lines
        var episodeElements: List<Element> = emptyList()
        for (containerSel in playlistContainerSelectors) {
            val containers = try {
                document.select(containerSel)
            } catch (_: Throwable) {
                continue
            }
            val bestContainerLinks = containers
                .map { container ->
                    container.select("a[href]").filter { el ->
                        val href = el.attr("href").trim()
                        href.isNotBlank() &&
                            !href.startsWith("#") &&
                            !href.startsWith("javascript:", ignoreCase = true) &&
                            !nonDetailLinkRegex.containsMatchIn(href)
                    }
                }
                .firstOrNull { it.isNotEmpty() }
            if (!bestContainerLinks.isNullOrEmpty()) {
                episodeElements = bestContainerLinks
                break
            }
        }

        // Fallback to flat episode link selectors
        if (episodeElements.isEmpty()) {
            for (sel in episodeFallbackSelectors) {
                if (sel.isBlank()) continue
                val found = try {
                    document.select(sel).filter { el ->
                        val href = el.attr("href").trim()
                        href.isNotBlank() &&
                            !href.startsWith("#") &&
                            !href.startsWith("javascript:", ignoreCase = true) &&
                            !nonDetailLinkRegex.containsMatchIn(href)
                    }
                } catch (_: Throwable) {
                    emptyList()
                }
                if (found.isNotEmpty()) {
                    episodeElements = found
                    break
                }
            }
        }

        val uniqueEpisodes = episodeElements.distinctBy { it.attr("href").trim() }
        if (uniqueEpisodes.size > 1) {
            val episodes = uniqueEpisodes.mapIndexed { index, el ->
                newEpisode(fixUrl(el.attr("href").trim())) {
                    this.name = el.text().trim().ifBlank { "第 \${index + 1} 集" }
                    this.episode = index + 1
                }
            }
            return newTvSeriesLoadResponse(title, url, TvType.TvSeries, episodes) {
                this.posterUrl = poster
                this.plot = plot
            }
        } else if (uniqueEpisodes.size == 1) {
            val playUrl = fixUrl(uniqueEpisodes[0].attr("href").trim())
            return newMovieLoadResponse(title, url, TvType.Movie, playUrl) {
                this.posterUrl = poster
                this.plot = plot
            }
        }

        // Dynamic AJAX player server buttons (e.g. .switch-source[data-source][data-id]) — always auto-detected at runtime
        val serverButtons = try {
            val rawButtons = document.select("${dynServerBtnSelKt}").filter { btn ->
                val filmId = btn.attr("${dynFilmIdAttrKt}").trim()
                val epId = btn.attr("${dynEpisodeAttrKt}").ifBlank { btn.attr("data-episode") }.ifBlank { "0" }.trim()
                filmId.isNotBlank() && !epId.startsWith("-") && !btn.hasClass("btn-player-vip")
            }
            // Prefer clean standard HLS/MP4 server mirrors (FL, ST, etc.) before disguised .txt/.png hosts (F4)
            if (rawButtons.size > 1 && rawButtons.any { !it.text().trim().equals("F4", ignoreCase = true) }) {
                rawButtons.sortedBy { btn ->
                    val lbl = btn.text().replace(Regex("""\\s+"""), " ").trim().lowercase()
                    when (lbl) {
                        "fl" -> 0
                        "st" -> 1
                        "f4" -> 3
                        else -> 2
                    }
                }
            } else {
                rawButtons
            }
        } catch (_: Throwable) {
            emptyList()
        }
        if (serverButtons.isNotEmpty()) {
            val episodes = serverButtons.mapIndexed { idx, btn ->
                val filmId = btn.attr("${dynFilmIdAttrKt}").trim()
                val epId = btn.attr("${dynEpisodeAttrKt}").ifBlank { btn.attr("data-episode") }.ifBlank { "0" }.trim()
                val epLabel = btn.text().replace(Regex("""\\s+"""), " ").trim().ifBlank { "线路 \${idx + 1}" }
                val payload = JSONObject().apply {
                    put("pageUrl", url)
                    put("filmId", filmId)
                    put("episodeId", epId)
                    put("label", epLabel)
                }.toString()
                newEpisode("dynplay::\$payload") {
                    this.name = epLabel
                    this.episode = idx + 1
                }
            }
            return if (episodes.size > 1) {
                newTvSeriesLoadResponse(title, url, TvType.TvSeries, episodes) {
                    this.posterUrl = poster
                    this.plot = plot
                }
            } else {
                newMovieLoadResponse(title, url, TvType.Movie, episodes[0].data) {
                    this.posterUrl = poster
                    this.plot = plot
                }
            }
        }

        // Fallback to MacCMS JSON detail API if HTML page had no episode links
        tryLoadFromMacCmsApi(url)?.let { return it }

        return newMovieLoadResponse(title, url, TvType.Movie, url) {
            this.posterUrl = poster
            this.plot = plot
        }
    }

    private fun isHlsLikeUrl(url: String): Boolean {
        val lower = url.lowercase()
        if (lower.contains(".m3u8") || lower.contains("type=hls") || lower.contains("format=hls")) return true
        if (Regex("""/hls\\d*/""", RegexOption.IGNORE_CASE).containsMatchIn(lower)) return true
        if (Regex("""/(?:playlist|master|index|chunklist)[^/?#]*\\.txt(?:\\?|$)""", RegexOption.IGNORE_CASE).containsMatchIn(lower)) return true
        if (lower.contains("f4splay.") || url.contains("/v/eyJ")) return true
        return false
    }

    private fun isDirectMediaUrl(url: String): Boolean {
        val lower = url.lowercase()
        return isHlsLikeUrl(url) ||
            lower.contains(".mp4") ||
            lower.contains(".mpd") ||
            lower.contains(".flv") ||
            lower.contains("get_video?")
    }

    private fun inferStreamQualityValue(label: String, url: String): Int {
        val text = "\$label \$url".lowercase()
        return when {
            Regex("""(?:^|[^a-z0-9])(?:2160p|4k|uhd)(?:[^a-z0-9]|$)""").containsMatchIn(text) -> Qualities.P2160.value
            Regex("""(?:^|[^a-z0-9])(?:1440p|2k|qhd)(?:[^a-z0-9]|$)""").containsMatchIn(text) -> Qualities.P1440.value
            Regex("""(?:^|[^a-z0-9])(?:1080p|fhd|full[-_]?hd)(?:[^a-z0-9]|$)|/1080(?:/|_|-|\\.|\\?|$)""").containsMatchIn(text) -> Qualities.P1080.value
            Regex("""(?:^|[^a-z0-9])(?:720p|hd720)(?:[^a-z0-9]|$)|/720(?:/|_|-|\\.|\\?|$)""").containsMatchIn(text) -> Qualities.P720.value
            Regex("""(?:^|[^a-z0-9])(?:480p|sd480)(?:[^a-z0-9]|$)|/480(?:/|_|-|\\.|\\?|$)""").containsMatchIn(text) -> Qualities.P480.value
            Regex("""(?:^|[^a-z0-9])360p(?:[^a-z0-9]|$)|/360(?:/|_|-|\\.|\\?|$)""").containsMatchIn(text) -> Qualities.P360.value
            else -> Qualities.Unknown.value
        }
    }

    private suspend fun emitStream(
        streamUrl: String,
        refererUrl: String,
        label: String,
        callback: (ExtractorLink) -> Unit,
        forceType: ExtractorLinkType? = null,
        extraHeaders: Map<String, String> = emptyMap()
    ) {
        val cleaned = streamUrl
            .replace("\\\\/", "/")
            .replace("\\\\u002F", "/")
            .replace("\\\\u002f", "/")
            .trim()
        if (!cleaned.startsWith("http")) return
        val type = forceType ?: when {
            isHlsLikeUrl(cleaned) -> ExtractorLinkType.M3U8
            cleaned.contains(".mpd", ignoreCase = true) -> ExtractorLinkType.DASH
            else -> ExtractorLinkType.VIDEO
        }
        val cleanLabel = label.replace(Regex("""\\s+"""), " ").trim()
        val inferredQuality = inferStreamQualityValue(cleanLabel, cleaned)
        callback.invoke(
            newExtractorLink(
                source = name,
                name = if (cleanLabel.isNotBlank()) "\$name \$cleanLabel" else name,
                url = cleaned,
                type = type
            ) {
                this.quality = inferredQuality
                val hdrs = LinkedHashMap<String, String>()
                hdrs["User-Agent"] = defaultHeaders["User-Agent"] ?: ""
                hdrs["Accept"] = "*/*"
                if (refererUrl.isNotBlank()) {
                    // CS3IPlayer automatically injects lowercase "referer" from this.referer;
                    // do NOT also add capitalized "Referer" to hdrs to avoid duplicate HTTP/2 headers.
                    this.referer = refererUrl
                    try {
                        val refParsed = URL(refererUrl)
                        hdrs["Origin"] = "\${refParsed.protocol}://\${refParsed.host}"
                    } catch (_: Throwable) {
                        // ignore invalid referer URL
                    }
                }
                for ((k, v) in extraHeaders) {
                    if (v.isBlank()) continue
                    if (k.equals("referer", ignoreCase = true) && refererUrl.isNotBlank()) continue
                    hdrs[k] = v
                }
                this.headers = hdrs
            }
        )
    }

    /**
     * OkHttp video interceptor for CloudStream 3 ExoPlayer/Media3:
     * 1. Forces OkHttpDataSource for HLS streams and guarantees clean single Referer/Origin headers.
     * 2. Rewrites disguised MIME types (playlist.txt -> application/vnd.apple.mpegurl,
     *    seg_00000.png / .jpg / .webp / .woff2 / image MIME -> video/mp2t) so Media3 TsExtractor
     *    never rejects obfuscated HLS segments with ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED (3003).
     * 3. Automatically retries cross-host CDN segments (e.g. tiktokcdn) without Referer/Origin on 403/400.
     */
    override fun getVideoInterceptor(extractorLink: ExtractorLink): Interceptor? {
        if (extractorLink.type != ExtractorLinkType.M3U8) return null
        val linkReferer = extractorLink.referer.trim()
        val linkOrigin = extractorLink.headers.entries
            .firstOrNull { it.key.equals("Origin", ignoreCase = true) }?.value?.trim()
            ?: try {
                if (linkReferer.startsWith("http")) {
                    val u = URL(linkReferer)
                    "\${u.protocol}://\${u.host}"
                } else ""
            } catch (_: Throwable) {
                ""
            }
        val disguisedSegRe = Regex("""\\.(?:png|jpe?g|webp|gif|ico|bmp|svg|woff2?|css|js|html?)$""", RegexOption.IGNORE_CASE)
        val disguisedPlaylistRe = Regex("""/(?:playlist|master|index|chunklist)[^/]*\\.txt$""", RegexOption.IGNORE_CASE)
        val linkHost = try { URL(extractorLink.url).host.lowercase() } catch (_: Throwable) { "" }

        return object : Interceptor {
            override fun intercept(chain: Interceptor.Chain): Response {
                val orig = chain.request()
                val reqBuilder = orig.newBuilder()
                if (linkReferer.isNotBlank()) {
                    reqBuilder.removeHeader("Referer").removeHeader("referer")
                    reqBuilder.header("Referer", linkReferer)
                }
                if (linkOrigin.isNotBlank()) {
                    reqBuilder.removeHeader("Origin").removeHeader("origin")
                    reqBuilder.header("Origin", linkOrigin)
                }
                val cleanReq = reqBuilder.build()
                var resp = chain.proceed(cleanReq)

                // Cross-host CDN segments (e.g. tiktokcdn) sometimes reject embed Referer/Origin with 403/400
                val reqHost = cleanReq.url.host.lowercase()
                if ((resp.code == 403 || resp.code == 400) &&
                    (linkReferer.isNotBlank() || linkOrigin.isNotBlank()) &&
                    reqHost.isNotBlank() && reqHost != linkHost
                ) {
                    resp.close()
                    val strippedReq = cleanReq.newBuilder()
                        .removeHeader("Referer").removeHeader("referer")
                        .removeHeader("Origin").removeHeader("origin")
                        .build()
                    resp = chain.proceed(strippedReq)
                }

                if (resp.isSuccessful) {
                    val path = resp.request.url.encodedPath.ifBlank { cleanReq.url.encodedPath }
                    val ct = (resp.header("Content-Type") ?: "").lowercase()
                    val isHtmlBody = ct.contains("text/html") || ct.contains("xhtml")
                    val isDisguisedPlaylist = !isHtmlBody && (disguisedPlaylistRe.containsMatchIn(path) || path.contains("/v/eyJ"))
                    val isDisguisedSegment = !isHtmlBody && !isDisguisedPlaylist && (
                        disguisedSegRe.containsMatchIn(path) ||
                            ct.startsWith("image/") ||
                            ct.startsWith("font/")
                        )
                    if (isDisguisedPlaylist && !ct.contains("mpegurl")) {
                        val origBody = resp.body
                        val wrappedBody = origBody.source()
                            .asResponseBody("application/vnd.apple.mpegurl".toMediaTypeOrNull(), origBody.contentLength())
                        return resp.newBuilder()
                            .removeHeader("Content-Type")
                            .addHeader("Content-Type", "application/vnd.apple.mpegurl")
                            .body(wrappedBody)
                            .build()
                    }
                    if (isDisguisedSegment) {
                        val origBody = resp.body
                        val wrappedBody = origBody.source()
                            .asResponseBody("video/mp2t".toMediaTypeOrNull(), origBody.contentLength())
                        return resp.newBuilder()
                            .removeHeader("Content-Type")
                            .addHeader("Content-Type", "video/mp2t")
                            .body(wrappedBody)
                            .build()
                    }
                }
                return resp
            }
        }
    }

    private fun extractPlayerAaaaJson(html: String): JSONObject? {
        val match = Regex("""player_aaaa\\s*=\\s*(\\{[\\s\\S]*?\\})\\s*(?:;|</script>)""")
            .find(html)
            ?: Regex("""player_aaaa\\s*=\\s*(\\{[^\\n]+\\})""").find(html)
            ?: return null
        return try {
            JSONObject(match.groupValues[1])
        } catch (_: Throwable) {
            null
        }
    }

    private fun tryDecodePlayerAaaa(html: String): String? {
        val json = extractPlayerAaaaJson(html) ?: return null
        return try {
            val rawUrl = json.optString("url", "").trim()
            if (rawUrl.isBlank()) return null
            val encrypt = json.optInt("encrypt", 0)
            val decoded = when (encrypt) {
                1 -> URLDecoder.decode(rawUrl, "UTF-8")
                2 -> {
                    val b64 = String(Base64.decode(rawUrl, Base64.DEFAULT), Charsets.UTF_8)
                    try {
                        URLDecoder.decode(b64, "UTF-8")
                    } catch (_: Throwable) {
                        b64
                    }
                }
                else -> rawUrl
            }.replace("\\\\/", "/").trim()
            decoded.takeIf { it.startsWith("http") }
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Resolves MacCMS playerconfig.js custom parser URLs (e.g. ffm3u8 / zy1080_01
     * mapping to /ddcloud/index.php?url=...) so tokenized player_aaaa.url
     * streams resolve directly to .m3u8 without waiting for WebView.
     */
    private suspend fun resolveMacCmsPlayerConfigUrl(html: String, pageUrl: String): String? {
        val json = extractPlayerAaaaJson(html) ?: return null
        val rawUrl = json.optString("url", "").trim()
        val fromKey = json.optString("from", "").trim()
        if (rawUrl.isBlank() || fromKey.isBlank()) return null
        try {
            var playerList = cachedPlayerList
            if (playerList == null) {
                val cfgSrc = Regex("""<script[^>]+src=["']([^"']*playerconfig\\.js[^"']*)["']""", RegexOption.IGNORE_CASE)
                    .find(html)?.groupValues?.getOrNull(1)
                    ?: "/static/js/playerconfig.js"
                val cfgResp = safeGet(fixUrl(cfgSrc), extraHeaders = mapOf("Referer" to pageUrl), timeout = 8L)
                val listMatch = Regex("""player_list\\s*=\\s*(\\{[\\s\\S]*?\\})\\s*;""").find(cfgResp.text)
                    ?: Regex("""player_list\\s*=\\s*(\\{[^\\n]+\\})""").find(cfgResp.text)
                if (listMatch != null) {
                    playerList = JSONObject(listMatch.groupValues[1])
                    cachedPlayerList = playerList
                }
            }
            val parsePrefix = playerList?.optJSONObject(fromKey)?.optString("parse", "").orEmpty().trim()
                .replace("\\\\/", "/")
            if (parsePrefix.isNotBlank()) {
                val combined = parsePrefix + rawUrl
                return fixUrl(combined)
            }
        } catch (_: Throwable) {
            // Fall through to iframe / WebView resolver
        }
        return null
    }

    private fun resolveAgainstBase(rawUrl: String, baseUrl: String): String {
        val clean = rawUrl
            .replace("\\\\/", "/")
            .replace("\\\\u002F", "/")
            .replace("\\\\u002f", "/")
            .trim()
        if (clean.isBlank()) return ""
        if (clean.startsWith("http://", ignoreCase = true) || clean.startsWith("https://", ignoreCase = true)) {
            return clean
        }
        if (clean.startsWith("//")) return "https:\$clean"
        return try {
            URL(URL(baseUrl), clean).toString()
        } catch (_: Throwable) {
            fixUrl(clean)
        }
    }

    private fun encodeBaseRadix(num: Int, radix: Int): String {
        val alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
        if (radix <= 36) return num.toString(radix)
        if (num == 0) return "0"
        var value = num
        val sb = StringBuilder()
        while (value > 0) {
            sb.append(alphabet[value % radix])
            value /= radix
        }
        return sb.reverse().toString()
    }

    /**
     * Pure-Kotlin Dean Edwards p,a,c,k,e,d unpacker (base 2..62).
     * Automatically decrypts RyderJet, VidHide, StreamWish, FileLions, MixDrop, DoodStream embeds.
     */
    private fun unpackDeanEdwardsPacker(html: String): List<String> {
        if (!html.contains("function(p,a,c,k,e,")) return emptyList()
        val results = mutableListOf<String>()
        val packerRegex = Regex(
            """eval\\s*\\(\\s*function\\s*\\(\\s*p\\s*,\\s*a\\s*,\\s*c\\s*,\\s*k\\s*,\\s*e\\s*,\\s*[dr]\\s*\\)\\s*\\{[\\s\\S]*?\\}\\s*\\(\\s*(['"])([\\s\\S]*?)\\1\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(['"])([\\s\\S]*?)\\5\\.split\\(\\s*['"]\\|['"]\\s*\\)""",
            RegexOption.IGNORE_CASE
        )
        val wordRegex = Regex("""\\b[0-9a-zA-Z]+\\b""")
        for (m in packerRegex.findAll(html)) {
            try {
                val quote = m.groupValues[1]
                val rawPayload = m.groupValues[2]
                val radix = m.groupValues[3].toIntOrNull() ?: continue
                val count = m.groupValues[4].toIntOrNull() ?: continue
                val dict = m.groupValues[6].split("|")
                if (radix !in 2..62 || count <= 0 || count > 20000) continue
                val unescaped = rawPayload
                    .replace("\\\\\$quote", quote)
                    .replace("\\\\\\\\", "\\\\")
                val lookup = HashMap<String, String>(count)
                for (i in 0 until count) {
                    val key = encodeBaseRadix(i, radix)
                    val value = dict.getOrNull(i).orEmpty()
                    lookup[key] = value.ifEmpty { key }
                }
                val unpacked = wordRegex.replace(unescaped) { tok -> lookup[tok.value] ?: tok.value }
                if (unpacked.isNotBlank()) results.add(unpacked)
            } catch (_: Throwable) {
                // Skip malformed packer block
            }
        }
        return results
    }

    private fun decodeEscapedJsText(text: String): String {
        if (text.isBlank()) return ""
        var out = text.replace("\\\\/", "/")
        if (out.contains("\\\\x")) {
            out = Regex("""\\\\x([0-9a-fA-F]{2})""").replace(out) { m ->
                val code = m.groupValues[1].toIntOrNull(16)
                if (code != null) code.toChar().toString() else m.value
            }
        }
        if (out.contains("\\\\u")) {
            out = Regex("""\\\\u([0-9a-fA-F]{4})""").replace(out) { m ->
                val code = m.groupValues[1].toIntOrNull(16)
                if (code != null) code.toChar().toString() else m.value
            }
        }
        return out
    }

    private fun decodeFromCharCodeBlocks(html: String): List<String> {
        if (!html.contains("fromCharCode", ignoreCase = true)) return emptyList()
        val out = mutableListOf<String>()
        val re = Regex("""String\\.fromCharCode\\s*\\(\\s*([\\d\\s,]+)\\s*\\)""", RegexOption.IGNORE_CASE)
        for (m in re.findAll(html)) {
            try {
                val nums = m.groupValues[1].split(",").mapNotNull { it.trim().toIntOrNull() }.filter { it in 9..65535 }
                if (nums.size >= 8) {
                    val sb = StringBuilder(nums.size)
                    for (n in nums) sb.append(n.toChar())
                    out.add(sb.toString())
                }
            } catch (_: Throwable) {
                // ignore
            }
        }
        return out
    }

    private fun decodeInlineAtobBlocks(html: String): List<String> {
        if (!html.contains("atob")) return emptyList()
        val out = mutableListOf<String>()
        val re = Regex("""atob\\s*\\(\\s*['"]([A-Za-z0-9+/=_-]{12,4000})['"]\\s*\\)""")
        val mediaHint = Regex("""https?://|\\.m3u8|\\.mp4|<iframe""", RegexOption.IGNORE_CASE)
        for (m in re.findAll(html)) {
            val raw = m.groupValues[1]
            val normal = xorDecryptBase64(raw, "")
            if (normal.isNotBlank() && mediaHint.containsMatchIn(normal)) out.add(normal)
            val rev = xorDecryptBase64(raw.reversed(), "")
            if (rev.isNotBlank() && mediaHint.containsMatchIn(rev)) out.add(rev)
        }
        return out
    }

    private fun tryDecryptAesCbcBase64(cipherB64: String, keyStr: String, ivStr: String): String? {
        if (cipherB64.isBlank() || keyStr.isBlank()) return null
        return try {
            val keyBytes = keyStr.toByteArray(Charsets.UTF_8)
            if (keyBytes.size != 16 && keyBytes.size != 24 && keyBytes.size != 32) return null
            val ivBytes = if (ivStr.isNotBlank()) ivStr.toByteArray(Charsets.UTF_8) else ByteArray(16)
            if (ivBytes.size != 16) return null
            val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(keyBytes, "AES"), IvParameterSpec(ivBytes))
            val plain = cipher.doFinal(Base64.decode(cipherB64.trim(), Base64.DEFAULT))
            String(plain, Charsets.UTF_8).trim().takeIf { it.isNotBlank() }
        } catch (_: Throwable) {
            null
        }
    }

    private fun extractCryptoJsAesBlocks(html: String): List<String> {
        if (!html.contains("CryptoJS", ignoreCase = true) || !html.contains("AES", ignoreCase = true)) return emptyList()
        val out = mutableListOf<String>()
        try {
            val directRe = Regex(
                """CryptoJS\\.AES\\.decrypt\\s*\\(\\s*['"]([A-Za-z0-9+/=]{16,4000})['"]\\s*,\\s*CryptoJS\\.enc\\.Utf8\\.parse\\s*\\(\\s*['"]([^'"]{16,32})['"]\\s*\\)(?:[\\s\\S]{0,120}?iv\\s*:\\s*CryptoJS\\.enc\\.Utf8\\.parse\\s*\\(\\s*['"]([^'"]{16})['"]\\s*\\))?""",
                RegexOption.IGNORE_CASE
            )
            for (m in directRe.findAll(html)) {
                tryDecryptAesCbcBase64(m.groupValues[1], m.groupValues[2], m.groupValues[3])?.let { out.add(it) }
            }
        } catch (_: Throwable) {
            // ignore
        }
        return out
    }

    private fun decodeRocketLazyScripts(html: String): List<String> {
        if (!html.contains("rocketlazyloadscript", ignoreCase = true)) return emptyList()
        val out = mutableListOf<String>()
        val re = Regex(
            """data-rocketlazyloadscript\\s*=\\s*['"]data:(?:text|application)/javascript(?:;[^'"]*)?;base64,([A-Za-z0-9+/=_\\-\\s]+)['"]""",
            RegexOption.IGNORE_CASE
        )
        for (m in re.findAll(html)) {
            val cleaned = m.groupValues[1].replace(Regex("""\\s+"""), "").replace("-", "+").replace("_", "/")
            val padded = if (cleaned.length % 4 == 0) cleaned else cleaned + "=".repeat(4 - (cleaned.length % 4))
            try {
                val decoded = String(Base64.decode(padded, Base64.DEFAULT), Charsets.UTF_8).trim()
                if (decoded.isNotBlank()) out.add(decoded)
            } catch (_: Throwable) {
                // ignore malformed base64
            }
        }
        return out
    }

    private fun extractEncodedServerLinks(html: String, baseUrl: String): List<String> {
        if (!html.contains("datalink", ignoreCase = true) && !html.contains("data-server-urls", ignoreCase = true)) {
            return emptyList()
        }
        val tokens = linkedSetOf<String>()
        val attrRe = Regex("""\\bdatalink\\s*=\\s*['"]([A-Za-z0-9+/=_-]{16,512})['"]""", RegexOption.IGNORE_CASE)
        for (m in attrRe.findAll(html)) {
            tokens.add(m.groupValues[1].trim())
        }
        val arrRe = Regex("""data-server-urls\\s*=\\s*['"]([^'"]+)['"]""", RegexOption.IGNORE_CASE)
        val itemRe = Regex("""['"]([A-Za-z0-9+/=_-]{16,512})['"]""")
        for (m in arrRe.findAll(html)) {
            val raw = m.groupValues[1].replace("&quot;", "\\"").replace("&#34;", "\\"")
            for (im in itemRe.findAll(raw)) {
                tokens.add(im.groupValues[1].trim())
            }
        }
        if (tokens.isEmpty()) return emptyList()
        val keys = listOf("KmzWa8awaallakclnu", "")
        val urls = linkedSetOf<String>()
        val urlRe = Regex("""^https?://[A-Za-z0-9.-]+\\.[A-Za-z]{2,}(?:/[\\x21-\\x7e]*)?$""")
        val skipRe = Regex("""google|doubleclick|facebook|ads|analytics""", RegexOption.IGNORE_CASE)
        for (tok in tokens.take(12)) {
            val variants = listOf(tok.reversed(), tok)
            outer@ for (v in variants) {
                val b64 = v.replace("-", "+").replace("_", "/")
                val padded = if (b64.length % 4 == 0) b64 else b64 + "=".repeat(4 - (b64.length % 4))
                val rawBytes = try { Base64.decode(padded, Base64.DEFAULT) } catch (_: Throwable) { continue }
                for (key in keys) {
                    val outBytes = if (key.isEmpty()) rawBytes else {
                        val kb = key.toByteArray(Charsets.UTF_8)
                        ByteArray(rawBytes.size) { idx -> (rawBytes[idx].toInt() xor kb[idx % kb.size].toInt()).toByte() }
                    }
                    val decoded = try { String(outBytes, Charsets.UTF_8).trim() } catch (_: Throwable) { "" }
                    if (urlRe.matches(decoded) && !skipRe.containsMatchIn(decoded)) {
                        urls.add(resolveAgainstBase(decoded, baseUrl))
                        break@outer
                    }
                }
            }
        }
        return urls.toList()
    }

    private fun hexToBytes(hex: String): ByteArray? {
        val clean = hex.trim()
        if (clean.isEmpty() || clean.length % 2 != 0) return null
        return try {
            ByteArray(clean.length / 2) { i -> clean.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
        } catch (_: Throwable) {
            null
        }
    }

    private fun evpBytesToKeyMd5(passBytes: ByteArray, salt: ByteArray): ByteArray {
        val md5 = MessageDigest.getInstance("MD5")
        val derived = ByteArray(32)
        var prev = ByteArray(0)
        var filled = 0
        while (filled < 32) {
            md5.reset()
            if (prev.isNotEmpty()) md5.update(prev)
            md5.update(passBytes)
            md5.update(salt)
            prev = md5.digest()
            val copy = minOf(prev.size, 32 - filled)
            System.arraycopy(prev, 0, derived, filled, copy)
            filled += copy
        }
        return derived
    }

    private fun extractCryptoJsJsonEnvelopes(html: String): List<String> {
        if (!html.contains("eyJjdCI6") && !(html.contains("\\"ct\\"") && html.contains("\\"iv\\"") && html.contains("\\"s\\""))) {
            return emptyList()
        }
        val envelopes = mutableListOf<Triple<String, String, String>>()
        val b64EnvRe = Regex("""['"](eyJjdCI6[A-Za-z0-9+/=]{24,8000})['"]""")
        for (m in b64EnvRe.findAll(html)) {
            try {
                val jsonStr = String(Base64.decode(m.groupValues[1], Base64.DEFAULT), Charsets.UTF_8)
                val obj = JSONObject(jsonStr)
                val ct = obj.optString("ct")
                val iv = obj.optString("iv")
                val s = obj.optString("s")
                if (ct.length >= 16 && iv.length == 32 && s.length == 16) {
                    envelopes.add(Triple(ct, iv, s))
                }
            } catch (_: Throwable) {
                // ignore malformed envelope
            }
        }
        if (envelopes.isEmpty()) return emptyList()
        val passCandidates = linkedSetOf<String>()
        val varRe = Regex("""(?:let|const|var)\\s+[A-Za-z0-9_\$]{1,16}\\s*=\\s*['"]([A-Za-z0-9+/=_-]{12,128})['"]""")
        for (m in varRe.findAll(html)) {
            val v = m.groupValues[1]
            if (v.startsWith("eyJjdCI6")) continue
            if (v.contains("+")) {
                val parts = v.split("+")
                if (parts.size > 1 && parts[1].length > 1) passCandidates.add(parts[1].substring(1))
                for (p in parts) {
                    if (p.length > 1) passCandidates.add(p.substring(1))
                    if (p.isNotEmpty()) passCandidates.add(p)
                }
            }
            passCandidates.add(v)
        }
        if (passCandidates.isEmpty()) return emptyList()
        val out = mutableListOf<String>()
        val mediaHint = Regex("""https?://|\\.m3u8|\\.mp4|<iframe""", RegexOption.IGNORE_CASE)
        for ((ctB64, ivHex, saltHex) in envelopes.take(4)) {
            val salt = hexToBytes(saltHex) ?: continue
            val iv = hexToBytes(ivHex) ?: continue
            val ctBytes = try { Base64.decode(ctB64.replace("\\\\/", "/").trim(), Base64.DEFAULT) } catch (_: Throwable) { continue }
            for (pass in passCandidates.take(20)) {
                try {
                    val keyBytes = evpBytesToKeyMd5(pass.toByteArray(Charsets.UTF_8), salt)
                    val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
                    cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(keyBytes, "AES"), IvParameterSpec(iv))
                    val rawPlain = String(cipher.doFinal(ctBytes), Charsets.UTF_8).trim()
                    val clean = rawPlain.trim('"').replace("\\\\/", "/")
                    if (mediaHint.containsMatchIn(clean)) {
                        out.add(clean)
                        break
                    }
                } catch (_: Throwable) {
                    // try next candidate passphrase
                }
            }
        }
        return out
    }

    /**
     * Resolves StreamTape / strtape.cloud obfuscated robotlink / norobotlink / botlink / ideoolink token assembly.
     */
    private fun extractStreamTapeDirectUrl(html: String): String? {
        if (!html.contains("robotlink", ignoreCase = true) &&
            !html.contains("botlink", ignoreCase = true) &&
            !html.contains("ideoolink", ignoreCase = true)
        ) return null
        val re = Regex(
            """getElementById\\s*\\(\\s*['"](robotlink|norobotlink|botlink|ideoolink)['"]\\s*\\)\\.innerHTML\\s*=\\s*['"]([^'"]+)['"](?:\\s*\\+\\s*['"]{2})*\\s*\\+\\s*\\(\\s*['"]([^'"]+)['"]\\s*\\)\\.substring\\(\\s*(\\d+)\\s*\\)(?:\\.substring\\(\\s*(\\d+)\\s*\\))?""",
            RegexOption.IGNORE_CASE
        )
        var best: String? = null
        var bestIsRobot = false
        for (m in re.findAll(html)) {
            val idName = m.groupValues[1].lowercase()
            val prefix = m.groupValues[2]
            val rawSuffix = m.groupValues[3]
            val cut1 = m.groupValues[4].toIntOrNull() ?: continue
            if (cut1 > rawSuffix.length) continue
            var suffix = rawSuffix.substring(cut1)
            val cut2 = m.groupValues[5].toIntOrNull()
            if (cut2 != null && cut2 <= suffix.length) {
                suffix = suffix.substring(cut2)
            }
            val combined = (prefix + suffix).trim()
            if ((combined.contains("get_video") || combined.contains("token=")) &&
                (combined.startsWith("//") || combined.startsWith("http"))
            ) {
                val normalized = if (combined.startsWith("//")) "https:\$combined" else combined
                val withStream = if (normalized.contains("stream=1")) normalized
                else normalized + (if (normalized.contains("?")) "&stream=1" else "?stream=1")
                val isRobot = idName == "robotlink" || idName == "norobotlink"
                if (best == null || isRobot || (!bestIsRobot && idName == "botlink")) {
                    best = withStream
                    bestIsRobot = isRobot
                }
            }
        }
        return best
    }

    private suspend fun extractStreamsFromHtml(
        html: String,
        document: Document,
        pageUrl: String,
        labelPrefix: String,
        callback: (ExtractorLink) -> Unit
    ): Pair<Boolean, String?> {
        var found = false
        var embedCandidate: String? = null

        // Stage 1: MacCMS player_aaaa JSON (auto URL-decode & Base64-decode)
        tryDecodePlayerAaaa(html)?.let { decoded ->
            if (isDirectMediaUrl(decoded)) {
                emitStream(decoded, pageUrl, "\$labelPrefix Auto", callback)
                found = true
            } else {
                embedCandidate = decoded
            }
        }

        // Stage 1b: Legacy CMS vars (var now="...", mac_url="...")
        if (!found) {
            val legacyRegex = Regex("""(?:var\\s+now|var\\s+vfed|mac_url)\\s*=\\s*["'](https?:[^"'\\s<>]+)["']""")
            legacyRegex.find(html)?.groupValues?.getOrNull(1)?.let { u ->
                if (isDirectMediaUrl(u)) {
                    emitStream(u, pageUrl, "\$labelPrefix CMS", callback)
                    found = true
                } else if (embedCandidate == null) {
                    embedCandidate = u
                }
            }
        }

        // Stage 2: HTML5 <video> / <source> tags
        if (!found) {
            val videoSrc = document.selectFirst("video source[src], video[src]")?.attr("src")?.trim()
            if (!videoSrc.isNullOrBlank()) {
                val resolvedVideo = resolveAgainstBase(videoSrc, pageUrl)
                if (resolvedVideo.isNotBlank() && !adOrPreviewStreamRegex.containsMatchIn(resolvedVideo)) {
                    emitStream(resolvedVideo, pageUrl, "\$labelPrefix Video", callback)
                    found = true
                }
            }
        }

        // Stage 2b: Direct HLS (.m3u8) / MP4 / MPD URL regex scan
        if (!found) {
            val mediaRegex = Regex("""https?:(?:\\\\/|/|\\\\u002[fF]){2}[^"'\\s<>]+\\.(?:m3u8|mp4|mpd)(?:\\?[^"'\\s<>]*)?""")
            val emitted = mutableSetOf<String>()
            mediaRegex.findAll(html).forEach { m ->
                if (emitted.size >= 3) return@forEach
                val clean = m.value.replace("\\\\/", "/").replace("\\\\u002F", "/").replace("\\\\u002f", "/")
                if (clean !in emitted && !clean.contains("preview", ignoreCase = true) && !adOrPreviewStreamRegex.containsMatchIn(clean)) {
                    emitted.add(clean)
                    emitStream(clean, pageUrl, "\$labelPrefix Direct", callback)
                    found = true
                }
            }
        }

        // Stage 3: Common JSON player config fields (playUrl / streamUrl / hls / hls2 / hls4 / file / url)
        if (!found) {
            val keyRegex = Regex("""["'](?:playUrl|play_url|streamUrl|stream_url|hls|hls2|hls3|hls4|hlsUrl|m3u8|file|videoUrl|video_url|source)["']\\s*:\\s*["']((?:https?:|/)[^"']+)["']""")
            keyRegex.find(html)?.groupValues?.getOrNull(1)?.let { jsonUrl ->
                val resolved = resolveAgainstBase(jsonUrl, pageUrl)
                if (isDirectMediaUrl(resolved) && !adOrPreviewStreamRegex.containsMatchIn(resolved)) {
                    emitStream(resolved, pageUrl, "\$labelPrefix Config", callback)
                    found = true
                } else if (embedCandidate == null && resolved.startsWith("http") && !adOrPreviewStreamRegex.containsMatchIn(resolved)) {
                    embedCandidate = resolved
                }
            }
        }

        // Stage 3b: Automated Multi-Scheme Decryption (StreamTape + Dean Edwards Packer + atob + fromCharCode + AES-CBC + Hex/Unicode)
        if (!found) {
            extractStreamTapeDirectUrl(html)?.let { stUrl ->
                emitStream(stUrl, pageUrl, "\$labelPrefix StreamTape", callback)
                found = true
            }
        }
        if (!found) {
            val decodedBlocks = mutableListOf<String>()
            decodedBlocks.addAll(unpackDeanEdwardsPacker(html))
            decodedBlocks.addAll(decodeInlineAtobBlocks(html))
            decodedBlocks.addAll(decodeFromCharCodeBlocks(html))
            decodedBlocks.addAll(extractCryptoJsAesBlocks(html))
            decodedBlocks.addAll(decodeRocketLazyScripts(html))
            decodedBlocks.addAll(extractCryptoJsJsonEnvelopes(html))
            if (html.contains("\\\\x") || html.contains("\\\\u00")) {
                decodedBlocks.add(decodeEscapedJsText(html))
            }
            if (decodedBlocks.isNotEmpty()) {
                val absMediaRegex = Regex("""https?://[^"'\\s<>\\\\]+(?:\\.(?:m3u8|mp4|mpd)(?:/[A-Za-z0-9._~%+=-]{8,})?|/(?:playlist|master|index|chunklist)[^"'\\s<>\\\\/]*\\.txt)(?:\\?[^"'\\s<>\\\\]*)?""", RegexOption.IGNORE_CASE)
                val relMediaRegex = Regex("""['"](/[^"'\\s<>\\\\]+(?:\\.(?:m3u8|mp4|mpd)(?:/[A-Za-z0-9._~%+=-]{8,})?|/(?:playlist|master|index|chunklist)[^"'\\s<>\\\\/]*\\.txt)(?:\\?[^"'\\s<>\\\\]*)?)['"]""", RegexOption.IGNORE_CASE)
                val iframeRegex = Regex("""<iframe[^>]+src=['"]([^'"]+)['"]""", RegexOption.IGNORE_CASE)
                val candidates = linkedSetOf<String>()
                for (rawBlock in decodedBlocks) {
                    val block = decodeEscapedJsText(rawBlock)
                    for (m in absMediaRegex.findAll(block)) {
                        val u = m.value.trim()
                        if (!u.contains("preview", ignoreCase = true) && !u.contains("thumb", ignoreCase = true) && !adOrPreviewStreamRegex.containsMatchIn(u)) {
                            candidates.add(u)
                        }
                    }
                    for (m in relMediaRegex.findAll(block)) {
                        val resolved = resolveAgainstBase(m.groupValues[1], pageUrl)
                        if (resolved.startsWith("http") && !resolved.contains("preview", ignoreCase = true) && !resolved.contains("thumb", ignoreCase = true) && !adOrPreviewStreamRegex.containsMatchIn(resolved)) {
                            candidates.add(resolved)
                        }
                    }
                    if (candidates.isEmpty() && embedCandidate == null) {
                        iframeRegex.find(block)?.groupValues?.getOrNull(1)?.let { src ->
                            val resolved = resolveAgainstBase(src, pageUrl)
                            if (resolved.startsWith("http")) embedCandidate = resolved
                        }
                    }
                }
                // Prefer external-CDN standard .m3u8; exclude same-host /stream/ proxies (often BMP-wrapped) when external CDN exists
                val embedHost = try { URL(pageUrl).host.lowercase() } catch (_: Throwable) { "" }
                val hasStandardMedia = candidates.any { u ->
                    val low = u.lowercase()
                    low.contains(".m3u8") || low.contains(".mp4") || low.contains(".mpd")
                }
                val hasExternalM3u8 = candidates.any { u ->
                    val low = u.lowercase()
                    val uHost = try { URL(u).host.lowercase() } catch (_: Throwable) { "" }
                    low.contains(".m3u8") && uHost.isNotBlank() && uHost != embedHost
                }
                val filtered = candidates.filter { u ->
                    val low = u.lowercase()
                    val uHost = try { URL(u).host.lowercase() } catch (_: Throwable) { "" }
                    val isTxt = low.substringBefore("?").endsWith(".txt")
                    val isSameHostProxy = hasExternalM3u8 && low.contains(".m3u8") && (uHost == embedHost || low.contains("/stream/"))
                    (!hasStandardMedia || !isTxt) && !isSameHostProxy
                }
                val ordered = filtered.sortedBy { u ->
                    val low = u.lowercase()
                    val uHost = try { URL(u).host.lowercase() } catch (_: Throwable) { "" }
                    when {
                        low.contains(".m3u8") && uHost.isNotBlank() && uHost != embedHost -> 0
                        low.contains(".m3u8") -> 1
                        low.contains(".mp4") -> 2
                        low.contains(".mpd") -> 3
                        else -> 4
                    }
                }
                for (u in ordered.take(3)) {
                    emitStream(u, pageUrl, "\$labelPrefix Unpacked", callback)
                    found = true
                }
            }
        }

        return found to embedCandidate
    }

    private fun xorDecryptBase64(encoded: String, key: String): String {
        val cleaned = encoded
            .trim()
            .replace("-", "+")
            .replace("_", "/")
            .replace(Regex("""\\s+"""), "")
        if (cleaned.isBlank()) return ""
        return try {
            val decodedBytes = Base64.decode(cleaned, Base64.DEFAULT)
            if (key.isBlank()) {
                String(decodedBytes, Charsets.UTF_8)
            } else {
                val keyBytes = key.toByteArray(Charsets.ISO_8859_1)
                val out = ByteArray(decodedBytes.size)
                for (i in decodedBytes.indices) {
                    out[i] = (decodedBytes[i].toInt() xor keyBytes[i % keyBytes.size].toInt()).toByte()
                }
                String(out, Charsets.UTF_8)
            }
        } catch (_: Throwable) {
            ""
        }
    }

    private suspend fun tryResolveDynamicPlayerEmbed(
        pageUrl: String,
        detailHtml: String,
        filmIdOverride: String? = null,
        episodeIdOverride: String? = null
    ): String? {
        if (!${dynEnabledKt} && !detailHtml.contains("${dynEndpointKt}") && !detailHtml.contains("window.${dynTokenVarKt}")) {
            return null
        }
        return try {
            val filmId = filmIdOverride?.takeIf { it.isNotBlank() }
                ?: Regex("""${dynFilmIdAttrKt}=["'](\\d+)["']""", RegexOption.IGNORE_CASE)
                    .find(detailHtml)?.groupValues?.getOrNull(1)
                ?: return null
            val epId = episodeIdOverride?.takeIf { it.isNotBlank() } ?: "0"
            val token = Regex("""window\\.${dynTokenVarKt}\\s*=\\s*["']([^"']+)["']""")
                .find(detailHtml)?.groupValues?.getOrNull(1).orEmpty()
            val key = Regex("""window\\.${dynKeyVarKt}\\s*=\\s*["']([^"']+)["']""")
                .find(detailHtml)?.groupValues?.getOrNull(1).orEmpty()

            val apiUrl = fixUrl("${dynEndpointKt}")
            val formData = linkedMapOf(
                "${dynEpisodeParamKt}" to epId,
                "${dynFilmIdParamKt}" to filmId
            )
            if (token.isNotBlank()) {
                formData["${dynTokenParamKt}"] = token
            }
            val respText = if ("${dynMethodKt}" == "GET") {
                val qs = formData.entries.joinToString("&") {
                    "\${URLEncoder.encode(it.key, "UTF-8")}=\${URLEncoder.encode(it.value, "UTF-8")}"
                }
                safeGetText("\$apiUrl?\$qs", extraHeaders = ajaxHeaders + mapOf("Referer" to pageUrl), timeout = 10L).trim()
            } else {
                // NiceHttp FormBody.Builder uses addEncoded; pre-encode values so tokens with + or = are preserved
                val encodedData = formData.mapValues { URLEncoder.encode(it.value, "UTF-8") }
                val postResp = app.post(
                    apiUrl,
                    headers = buildRequestHeaders(ajaxHeaders + mapOf("Referer" to pageUrl, "Origin" to mainUrl)),
                    referer = pageUrl,
                    data = encodedData,
                    timeout = 10L
                )
                if (postResp.cookies.isNotEmpty()) {
                    gateCookie = mergeCookiePairs(gateCookie, postResp.cookies.entries.map { "\${it.key}=\${it.value}" })
                }
                postResp.text.trim()
            }
            if (!respText.startsWith("{")) return null
            val json = JSONObject(respText)
            val encRaw = sequenceOf(
                json.optString("${dynEncFieldKt}", ""),
                json.optString("player_enc", ""),
                json.optString("embed_enc", ""),
                json.optString("player", ""),
                json.optString("embed", ""),
                json.optString("iframe", ""),
                json.optString("html", ""),
                json.optString("url", ""),
                json.optString("src", "")
            ).map { it.trim() }.firstOrNull { it.isNotBlank() } ?: return null
            val activeKey = key
                .ifBlank { json.optString("${dynNextKeyFieldKt}", "").trim() }
                .ifBlank { json.optString("key", "").trim() }
            val candidates = mutableListOf<String>()
            when ("${dynEncryptionKt}") {
                "base64-xor" -> {
                    if (activeKey.isNotBlank()) candidates.add(xorDecryptBase64(encRaw, activeKey))
                    candidates.add(xorDecryptBase64(encRaw, ""))
                    candidates.add(encRaw)
                }
                "base64" -> {
                    candidates.add(xorDecryptBase64(encRaw, ""))
                    candidates.add(xorDecryptBase64(encRaw.reversed(), ""))
                    candidates.add(encRaw)
                }
                else -> {
                    candidates.add(encRaw)
                    if (activeKey.isNotBlank()) candidates.add(xorDecryptBase64(encRaw, activeKey))
                    candidates.add(xorDecryptBase64(encRaw, ""))
                }
            }
            val iframeRe = Regex("""<iframe[^>]+src=["']([^"']+)["']""", RegexOption.IGNORE_CASE)
            val directUrlRe = Regex("""https?://[^"'\\s<>]+""")
            for (decrypted in candidates) {
                if (decrypted.isBlank()) continue
                val clean = decodeEscapedJsText(decrypted)
                iframeRe.find(clean)?.groupValues?.getOrNull(1)?.let { return resolveAgainstBase(it, pageUrl) }
                if (clean.trim().startsWith("http") || clean.trim().startsWith("//")) {
                    return resolveAgainstBase(clean.trim(), pageUrl)
                }
                directUrlRe.find(clean)?.value?.let { u ->
                    if (isDirectMediaUrl(u) || u.contains("/e/") || u.contains("/v/") || u.contains("embed")) {
                        return u
                    }
                }
            }
            null
        } catch (_: Throwable) {
            null
        }
    }

    private suspend fun tryResolveEmbedDataApi(
        embedUrl: String,
        embedHtml: String,
        refererUrl: String,
        callback: (ExtractorLink) -> Unit,
        sourceLabel: String = ""
    ): Boolean {
        val dataApi = Regex("""data-api=["'](/api/[^"']+)["']""", RegexOption.IGNORE_CASE)
            .find(embedHtml)?.groupValues?.getOrNull(1)
            ?: return false
        return try {
            val parsed = URL(embedUrl)
            val embedOrigin = "\${parsed.protocol}://\${parsed.host}"
            val sep = if (dataApi.contains("?")) "&" else "?"
            val encRef = URLEncoder.encode(refererUrl, "UTF-8")
            val headers = buildRequestHeaders(
                mapOf(
                    "Referer" to embedUrl,
                    "Origin" to embedOrigin,
                    "Accept" to "application/json"
                )
            )
            val sendAbFirst = ${dynEmbedNeedsAbZeroKt} || dataApi.contains("/api/play/", ignoreCase = true)
            val firstQs = if (sendAbFirst) "r=\$encRef&ab=0" else "r=\$encRef"
            var resp = app.get("\$embedOrigin\$dataApi\$sep\$firstQs", headers = headers, timeout = 10L)
            var text = resp.text.trim()
            if (!sendAbFirst && (resp.code == 403 || text.contains("\\"adblock\\":true"))) {
                resp = app.get("\$embedOrigin\$dataApi\${sep}r=\$encRef&ab=0", headers = headers, timeout = 10L)
                text = resp.text.trim()
            }
            if (!text.startsWith("{")) return false
            val json = JSONObject(text)
            val declaredType = json.optString("type", "").trim().lowercase()
            val forcedType = when {
                declaredType == "hls" || declaredType == "m3u8" -> ExtractorLinkType.M3U8
                declaredType == "dash" || declaredType == "mpd" -> ExtractorLinkType.DASH
                declaredType == "mp4" || declaredType == "video" -> ExtractorLinkType.VIDEO
                else -> null
            }
            val directSrc = json.optString("src", "").trim()
            val relUrl = json.optString("url", "").trim()
            val proxyUrl = when {
                relUrl.startsWith("http") -> relUrl
                relUrl.startsWith("/") -> "\$embedOrigin\$relUrl"
                else -> ""
            }
            val streamHeaders = mapOf("Origin" to embedOrigin)
            val prefix = if (sourceLabel.isNotBlank()) "\$sourceLabel " else ""
            var emitted = false
            if (directSrc.startsWith("http")) {
                val effectiveType = forcedType ?: if (isHlsLikeUrl(directSrc)) ExtractorLinkType.M3U8 else null
                emitStream(directSrc, embedUrl, "\${prefix}HLS-API", callback, forceType = effectiveType, extraHeaders = streamHeaders)
                emitted = true
            }
            // Only fall back to same-host HLS-Proxy when directSrc is absent (f4scdn /v/eyJ... relative 720p/index.txt returns 404 HTML)
            if (!emitted && proxyUrl.startsWith("http") && proxyUrl != directSrc) {
                val effectiveType = forcedType ?: ExtractorLinkType.M3U8
                emitStream(proxyUrl, embedUrl, "\${prefix}HLS-Proxy", callback, forceType = effectiveType, extraHeaders = streamHeaders)
                emitted = true
            }
            emitted
        } catch (_: Throwable) {
            false
        }
    }

    private suspend fun inspectEmbedUrl(
        embedUrl: String,
        refererUrl: String,
        subtitleCallback: (SubtitleFile) -> Unit,
        callback: (ExtractorLink) -> Unit,
        sourceLabel: String = ""
    ): Boolean {
        val labelBase = sourceLabel.trim().ifBlank { "Iframe" }
        if (isDirectMediaUrl(embedUrl)) {
            emitStream(embedUrl, refererUrl, "\$labelBase Direct", callback)
            return true
        }
        // Fetch embed iframe HTML first to run data-api HLS resolver + multi-scheme auto-decryption (Packer/StreamTape/atob/AES)
        val iframeResp = try {
            safeGet(
                embedUrl,
                extraHeaders = mapOf("Referer" to refererUrl),
                timeout = 10L
            )
        } catch (_: Throwable) {
            null
        }
        if (iframeResp != null) {
            if (tryResolveEmbedDataApi(embedUrl, iframeResp.text, refererUrl, callback, sourceLabel)) {
                return true
            }
            val (ok, nestedEmbed) = extractStreamsFromHtml(iframeResp.text, iframeResp.document, embedUrl, labelBase, callback)
            if (ok) return true
            if (!nestedEmbed.isNullOrBlank() && nestedEmbed != embedUrl) {
                val nestedBuiltIn = try {
                    loadExtractor(nestedEmbed, embedUrl, subtitleCallback, callback)
                } catch (_: Throwable) {
                    false
                }
                if (nestedBuiltIn) return true
            }
        }
        val builtInOk = try {
            loadExtractor(embedUrl, refererUrl, subtitleCallback, callback)
        } catch (_: Throwable) {
            false
        }
        return builtInOk
    }

    override suspend fun loadLinks(
        data: String,
        isCasting: Boolean,
        subtitleCallback: (SubtitleFile) -> Unit,
        callback: (ExtractorLink) -> Unit
    ): Boolean {
        // Stage 0p: Multi-line Proxy Aggregator packed episode payload
        if (data.startsWith("proxyplay::")) {
            var emittedAny = false
            try {
                val arr = JSONArray(data.removePrefix("proxyplay::"))
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val epUrl = obj.optString("url", "").trim()
                    val label = obj.optString("label", "线路\${i + 1}").trim().ifBlank { "线路\${i + 1}" }
                    if (epUrl.startsWith("http") && isDirectMediaUrl(epUrl)) {
                        emitStream(epUrl, "", label, callback)
                        emittedAny = true
                    }
                }
                if (!emittedAny) {
                    for (i in 0 until arr.length().coerceAtMost(3)) {
                        val obj = arr.optJSONObject(i) ?: continue
                        val epUrl = obj.optString("url", "").trim()
                        if (epUrl.startsWith("http") && inspectEmbedUrl(epUrl, "\$mainUrl/", subtitleCallback, callback)) {
                            emittedAny = true
                            break
                        }
                    }
                }
            } catch (_: Throwable) {
                // Fall through if payload malformed
            }
            if (emittedAny) return true
        }

        // Stage 0d: Dynamic AJAX player XOR-decryption payload from load() with multi-server link collection
        if (data.startsWith("dynplay::")) {
            var emittedAny = false
            try {
                val payload = JSONObject(data.removePrefix("dynplay::"))
                val pageUrl = payload.optString("pageUrl", "").trim()
                val filmId = payload.optString("filmId", "").trim()
                val epId = payload.optString("episodeId", "0").trim()
                val primaryLabel = payload.optString("label", "").trim()
                if (pageUrl.startsWith("http")) {
                    val pageResp = safeGet(pageUrl, timeout = 12L)
                    var embed = tryResolveDynamicPlayerEmbed(pageUrl, pageResp.text, filmId, epId)
                    if (embed.isNullOrBlank()) {
                        val freshPage = try { safeGet(pageUrl, timeout = 8L) } catch (_: Throwable) { pageResp }
                        embed = tryResolveDynamicPlayerEmbed(pageUrl, freshPage.text, filmId, epId)
                    }
                    if (!embed.isNullOrBlank() && inspectEmbedUrl(embed, pageUrl, subtitleCallback, callback, primaryLabel)) {
                        emittedAny = true
                    }
                    // Also resolve up to 2 backup non-VIP servers on the same page, preferring clean FL/ST ahead of F4
                    val altButtons = try {
                        pageResp.document.select("${dynServerBtnSelKt}").filter { btn ->
                            val f = btn.attr("${dynFilmIdAttrKt}").trim()
                            val e = btn.attr("${dynEpisodeAttrKt}").ifBlank { btn.attr("data-episode") }.ifBlank { "0" }.trim()
                            f.isNotBlank() && !e.startsWith("-") && !btn.hasClass("btn-player-vip") && e != epId
                        }.sortedBy { btn ->
                            when (btn.text().replace(Regex("""\\s+"""), " ").trim().lowercase()) {
                                "fl" -> 0
                                "st" -> 1
                                "f4" -> 3
                                else -> 2
                            }
                        }
                    } catch (_: Throwable) {
                        emptyList()
                    }
                    for (altBtn in altButtons.take(2)) {
                        try {
                            val altFilm = altBtn.attr("${dynFilmIdAttrKt}").trim()
                            val altEp = altBtn.attr("${dynEpisodeAttrKt}").ifBlank { altBtn.attr("data-episode") }.ifBlank { "0" }.trim()
                            val altLabel = altBtn.text().replace(Regex("""\\s+"""), " ").trim()
                            // Try reusing page token first; only refetch page if site rotates one-time tokens
                            var altEmbed = tryResolveDynamicPlayerEmbed(pageUrl, pageResp.text, altFilm, altEp)
                            if (altEmbed.isNullOrBlank()) {
                                val freshPage = try { safeGet(pageUrl, timeout = 8L) } catch (_: Throwable) { pageResp }
                                altEmbed = tryResolveDynamicPlayerEmbed(pageUrl, freshPage.text, altFilm, altEp)
                            }
                            if (!altEmbed.isNullOrBlank() && inspectEmbedUrl(altEmbed, pageUrl, subtitleCallback, callback, altLabel)) {
                                emittedAny = true
                            }
                        } catch (_: Throwable) {
                            // Continue collecting remaining backup servers
                        }
                    }
                }
            } catch (_: Throwable) {
                // Fall through if payload malformed
            }
            if (emittedAny) return true
        }

        // Stage 0: Short-circuit if data is already a direct .m3u8 / .mp4 / .mpd stream URL
        if (isDirectMediaUrl(data)) {
            val isProxySite = "${searchModeKt}" == "proxy-api"
            emitStream(data, if (isProxySite) "" else "\$mainUrl/", "Direct", callback)
            return true
        }

        var found = false
        val embedUrls = mutableListOf<String>()

        try {
            val response = safeGet(data, timeout = 12L)
            val html = response.text
            val doc = response.document

            // Stage 0e: Auto-detect & decrypt dynamic AJAX player (including multi-server buttons) before falling back to trailer iframes
            val pageDynButtons = try {
                doc.select("${dynServerBtnSelKt}").filter { btn ->
                    val f = btn.attr("${dynFilmIdAttrKt}").trim()
                    val e = btn.attr("${dynEpisodeAttrKt}").ifBlank { btn.attr("data-episode") }.ifBlank { "0" }.trim()
                    f.isNotBlank() && !e.startsWith("-") && !btn.hasClass("btn-player-vip")
                }.sortedBy { btn ->
                    when (btn.text().replace(Regex("""\\s+"""), " ").trim().lowercase()) {
                        "fl" -> 0
                        "st" -> 1
                        "f4" -> 3
                        else -> 2
                    }
                }
            } catch (_: Throwable) {
                emptyList()
            }
            if (pageDynButtons.isNotEmpty()) {
                for (btn in pageDynButtons.take(3)) {
                    try {
                        val f = btn.attr("${dynFilmIdAttrKt}").trim()
                        val e = btn.attr("${dynEpisodeAttrKt}").ifBlank { btn.attr("data-episode") }.ifBlank { "0" }.trim()
                        val lbl = btn.text().replace(Regex("""\\s+"""), " ").trim()
                        val btnEmbed = tryResolveDynamicPlayerEmbed(data, html, f, e)
                        if (!btnEmbed.isNullOrBlank() && inspectEmbedUrl(btnEmbed, data, subtitleCallback, callback, lbl)) {
                            found = true
                        }
                    } catch (_: Throwable) {
                        // Continue resolving remaining dynamic servers
                    }
                }
                if (found) return true
            } else {
                val decryptedEmbed = tryResolveDynamicPlayerEmbed(data, html)
                if (!decryptedEmbed.isNullOrBlank()) {
                    embedUrls.add(0, decryptedEmbed)
                }
            }

            // Stages 1-3: player_aaaa, legacy vars, <video>, direct regex, JSON config
            val (pageFound, playerEmbed) = extractStreamsFromHtml(html, doc, data, "", callback)
            found = pageFound
            if (!playerEmbed.isNullOrBlank()) {
                embedUrls.add(fixUrl(playerEmbed))
            }

            // Stage 3b: MacCMS playerconfig.js parser proxy (e.g. /ddcloud/index.php?url=...)
            if (!found) {
                resolveMacCmsPlayerConfigUrl(html, data)?.let { parseUrl ->
                    if (parseUrl != data && parseUrl !in embedUrls) {
                        embedUrls.add(0, parseUrl)
                    }
                }
            }

            // Collect candidate player iframes (skipping ad/comment/analytics/trailer iframes when better exist)
            val iframeSkip = Regex("""(google|doubleclick|facebook|twitter|disqus|ads|analytics|beacon|recaptcha)""", RegexOption.IGNORE_CASE)
            val iframeEls = doc.select("${playerIframeSelectorKt}")
            for (iframe in iframeEls) {
                val src = iframe.attr("src").ifBlank { iframe.attr("data-src") }.trim()
                if (src.isBlank() || src.startsWith("about:") || src.startsWith("javascript:")) continue
                if (iframeSkip.containsMatchIn(src)) continue
                val fixed = fixUrl(src)
                if (fixed != data && fixed !in embedUrls) {
                    embedUrls.add(fixed)
                }
            }

            // Stage 3c: WP Rocket base64 lazy scripts (defaultUrl) & reversed-Base64+XOR backup server buttons
            val rocketUrlRe = Regex("""(?:var|let|const)\\s+(?:defaultUrl|playerUrl|embedUrl|iframeUrl|videoSrc|streamUrl)\\s*=\\s*['"]([^'"\\s<>]+)['"]""", RegexOption.IGNORE_CASE)
            for (rs in decodeRocketLazyScripts(html)) {
                for (rm in rocketUrlRe.findAll(rs)) {
                    val fixed = resolveAgainstBase(rm.groupValues[1], data)
                    if (fixed.startsWith("http") && fixed != data && fixed !in embedUrls && !iframeSkip.containsMatchIn(fixed)) {
                        embedUrls.add(fixed)
                    }
                }
            }
            for (srvUrl in extractEncodedServerLinks(html, data)) {
                if (srvUrl != data && srvUrl !in embedUrls && !iframeSkip.containsMatchIn(srvUrl)) {
                    embedUrls.add(srvUrl)
                }
            }
        } catch (_: Throwable) {
            // Continue to API & WebView fallbacks
        }

        // Stage 4: Recursive iframe & embed URL inspection (built-in extractors + HTML stream scan)
        if (!found && embedUrls.isNotEmpty()) {
            for (embedUrl in embedUrls.take(3)) {
                if (inspectEmbedUrl(embedUrl, data, subtitleCallback, callback)) {
                    found = true
                    break
                }
            }
        }

        // Stage 5: MacCMS Detail API direct stream fallback
        if (!found) {
            val vodId = extractNumericVodId(data)
            if (vodId != null) {
                val streams = fetchMacCmsDirectStreams(vodId)
                val direct = streams.firstOrNull { isDirectMediaUrl(it.second) } ?: streams.firstOrNull()
                if (direct != null && isDirectMediaUrl(direct.second)) {
                    emitStream(direct.second, data, "API", callback)
                    found = true
                }
            }
        }

        // Stage 6: Headless Android WebView sniffer (handles JS encryption, dynamic tokens & SPA players)
        if (!found) {
            val sniffTargets = (embedUrls.take(1) + listOf(data)).distinct()
            val webViewResolver = WebViewResolver(
                interceptUrl = Regex("""https?://.*(?:\\.(?:m3u8|mp4|mpd)(?:\\?.*)?|/hls\\d*/.*|/(?:playlist|master|index|chunklist)[^/?#]*\\.txt(?:\\?.*)?|playlist\\.m3u8.*)""", RegexOption.IGNORE_CASE),
                additionalUrls = listOf(
                    Regex("""https?://.*(?:playlist|index|master|chunklist).*(?:\\.m3u8|\\.txt).*""", RegexOption.IGNORE_CASE)
                )
            )
            for (target in sniffTargets) {
                try {
                    val resolved = app.get(
                        target,
                        headers = buildRequestHeaders(mapOf("Referer" to data)),
                        interceptor = webViewResolver,
                        timeout = 15L
                    ).url
                    if (resolved != target && resolved != data && resolved.startsWith("http")) {
                        emitStream(resolved, target, "WebView", callback)
                        found = true
                        break
                    }
                } catch (_: Throwable) {
                    // Try next sniff target
                }
            }
        }

        return found
    }
}
`;
}

/**
 * Generates the mandatory `@CloudstreamPlugin` entrypoint class required for
 * CloudStream 3 to discover and register the `MainAPI` provider inside `.cs3`.
 */
export function generateKotlinPluginEntry(site: ExtractedSiteProfile): string {
  const className = sanitizeInternalName(site.internalName || site.name, 'CustomProvider');
  const pkgSlug = className.toLowerCase();

  return `package com.cloudstream.custom.${pkgSlug}

import android.content.Context
import com.lagradost.cloudstream3.plugins.CloudstreamPlugin
import com.lagradost.cloudstream3.plugins.Plugin

@CloudstreamPlugin
class ${className}Plugin : Plugin() {
    override fun load(context: Context) {
        registerMainAPI(${className}())
    }
}
`;
}

/**
 * Generates the minimal AndroidManifest.xml required inside each CloudStream plugin module.
 */
export function generateProviderManifest(): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<manifest />
`;
}

/**
 * Generates the official CloudStream `settings.gradle.kts` that auto-discovers
 * all root-level provider directories containing `build.gradle.kts`.
 */
export function generateRootSettingsGradle(activeModules?: string[]): string {
  const cleanModules = Array.from(
    new Set((activeModules || []).map((m) => m.trim()).filter((m) => /^[A-Za-z][A-Za-z0-9_]*$/.test(m)))
  );
  if (cleanModules.length > 0) {
    const allowedList = cleanModules.map((m) => `"${m}"`).join(', ');
    return `rootProject.name = "CloudstreamPlugins"

val activeModules = setOf(${allowedList})
val onlyModules = providers.gradleProperty("onlyModules").orNull
    ?.split(",")
    ?.map { it.trim() }
    ?.filter { it.isNotEmpty() }
    ?.toSet()
    ?.takeIf { it.isNotEmpty() }

File(rootDir, ".").eachDir { dir ->
    val isActive = activeModules.contains(dir.name)
    val isSelected = onlyModules == null || onlyModules.contains(dir.name)
    if (isActive && isSelected && File(dir, "build.gradle.kts").exists()) {
        include(dir.name)
    }
}

fun File.eachDir(block: (File) -> Unit) {
    listFiles()?.filter { it.isDirectory }?.forEach { block(it) }
}
`;
  }
  return `rootProject.name = "CloudstreamPlugins"

val disabled = listOf<String>()
val onlyModules = providers.gradleProperty("onlyModules").orNull
    ?.split(",")
    ?.map { it.trim() }
    ?.filter { it.isNotEmpty() }
    ?.toSet()
    ?.takeIf { it.isNotEmpty() }

File(rootDir, ".").eachDir { dir ->
    val isSelected = onlyModules == null || onlyModules.contains(dir.name)
    if (!disabled.contains(dir.name) && isSelected && File(dir, "build.gradle.kts").exists()) {
        include(dir.name)
    }
}

fun File.eachDir(block: (File) -> Unit) {
    listFiles()?.filter { it.isDirectory }?.forEach { block(it) }
}
`;
}

/**
 * Generates the official CloudStream root `build.gradle.kts` template based on
 * `recloudstream/TestPlugins` to compile real `.cs3` plugin binaries and `plugins.json`.
 */
export function generateRootBuildGradle(): string {
  return `import com.android.build.gradle.BaseExtension
import com.lagradost.cloudstream3.gradle.CloudstreamExtension
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.tasks.KotlinJvmCompile

buildscript {
    repositories {
        google()
        mavenCentral()
        maven("https://jitpack.io")
    }

    dependencies {
        classpath("com.android.tools.build:gradle:8.7.3")
        classpath("com.github.recloudstream:gradle:-SNAPSHOT")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.4.0")
    }
}

allprojects {
    repositories {
        google()
        mavenCentral()
        maven("https://jitpack.io")
    }
}

fun Project.cloudstream(configuration: CloudstreamExtension.() -> Unit) =
    extensions.getByName<CloudstreamExtension>("cloudstream").configuration()

fun Project.android(configuration: BaseExtension.() -> Unit) =
    extensions.getByName<BaseExtension>("android").configuration()

subprojects {
    apply(plugin = "com.android.library")
    apply(plugin = "kotlin-android")
    apply(plugin = "com.lagradost.cloudstream3.gradle")

    cloudstream {
        setRepo(System.getenv("GITHUB_REPOSITORY") ?: "user/repo")
    }

    android {
        namespace = "com.cloudstream.custom.\${project.name.lowercase()}"

        defaultConfig {
            minSdk = 23
            compileSdkVersion(35)
            targetSdk = 35
        }

        compileOptions {
            sourceCompatibility = JavaVersion.VERSION_11
            targetCompatibility = JavaVersion.VERSION_11
        }

        tasks.withType<KotlinJvmCompile> {
            compilerOptions {
                jvmTarget.set(JvmTarget.JVM_11)
                freeCompilerArgs.addAll(
                    "-Xno-call-assertions",
                    "-Xno-param-assertions",
                    "-Xno-receiver-assertions"
                )
            }
        }
    }

    dependencies {
        val cloudstream by configurations
        val implementation by configurations

        cloudstream("com.lagradost:cloudstream3:pre-release")

        implementation(kotlin("stdlib"))
        implementation("com.github.Blatzar:NiceHttp:0.4.18")
        implementation("org.jsoup:jsoup:1.22.1")
        implementation("com.fasterxml.jackson.module:jackson-module-kotlin:2.13.1")
    }
}

tasks.register<Delete>("clean") {
    delete(rootProject.layout.buildDirectory)
}
`;
}

/**
 * Generates the root `gradle.properties` matching CloudStream's Android plugin template.
 */
export function generateGradleProperties(): string {
  return `org.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8
android.useAndroidX=true
android.enableJetifier=true
android.suppressUnsupportedCompileSdk=35
`;
}

/**
 * Generates a CloudStream Gradle plugin `build.gradle.kts` snippet for the provider.
 */
export function generateBuildGradle(site: ExtractedSiteProfile, config: RepoConfig): string {
  const tvList = (site.tvTypes.length > 0 ? site.tvTypes : ['Movie', 'TvSeries'])
    .map((t) => `"${t}"`)
    .join(', ');

  return `version = ${Math.max(1, Math.floor(site.version || 1))}

cloudstream {
    language = "${escapeKt(site.language || 'zh')}"
    description = "${escapeKt(site.description || site.name)}"
    authors = listOf("${escapeKt(config.author || 'StreamForge')}")
    status = ${site.status}
    tvTypes = listOf(${tvList})
    requiresResources = false
    iconUrl = "${escapeKt(site.iconUrl || `${site.mainUrl}/favicon.ico`)}"
}
`;
}

/**
 * Generates a GitHub Actions workflow YAML that compiles all Kotlin providers
 * into real `.cs3` binaries and publishes `plugins.json` + `.cs3` to the `builds` branch.
 */
export function generateGitHubWorkflow(): string {
  return `name: Build CloudStream Extensions

concurrency:
  group: "build-cs3"
  cancel-in-progress: true

on:
  push:
    branches: [ main, master ]
    paths-ignore:
      - '*.md'
  workflow_dispatch:
    inputs:
      force_rebuild:
        description: '强制全量重新编译所有站点（忽略增量缓存）'
        required: false
        default: false
        type: boolean

permissions:
  contents: write

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v5

      - name: Compute incremental build plan
        id: plan
        env:
          FORCE_REBUILD: \${{ inputs.force_rebuild == true }}
        run: |
          set -euo pipefail
          mkdir -p ./prev-builds ./builds
          if git fetch --depth=1 origin builds:refs/remotes/origin/builds 2>/dev/null; then
            git archive refs/remotes/origin/builds | tar -x -C ./prev-builds 2>/dev/null || true
          fi

          node - <<'NODE'
          const fs = require('fs');
          const path = require('path');

          const forceRebuild = process.env.FORCE_REBUILD === 'true';
          const outFile = process.env.GITHUB_OUTPUT;
          const setOut = (k, v) => {
            if (outFile) fs.appendFileSync(outFile, k + '=' + v + '\\n');
          };

          const readJson = (p) => {
            try {
              return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
            } catch {
              return null;
            }
          };

          const currHashes = readJson('module-hashes.json');
          const prevHashes = readJson(path.join('prev-builds', 'module-hashes.json'));
          const prevPlugins = readJson(path.join('prev-builds', 'plugins.json'));

          if (!currHashes || !currHashes.modules || typeof currHashes.modules !== 'object') {
            console.log('No module-hashes.json found -> running full build.');
            setOut('mode', 'full');
            setOut('has_changes', 'true');
            setOut('changed_csv', '');
            setOut('reused_csv', '');
            process.exit(0);
          }

          const prevPluginMap = new Map();
          if (Array.isArray(prevPlugins)) {
            for (const item of prevPlugins) {
              if (item && typeof item.internalName === 'string') {
                prevPluginMap.set(item.internalName, item);
              }
            }
          }

          const rootSame = Boolean(
            !forceRebuild &&
            prevHashes &&
            prevHashes.rootHash &&
            prevHashes.rootHash === currHashes.rootHash
          );

          const changed = [];
          const reused = [];

          for (const [mod, hash] of Object.entries(currHashes.modules)) {
            const prevCs3 = path.join('prev-builds', mod + '.cs3');
            const canReuse =
              rootSame &&
              prevHashes.modules &&
              prevHashes.modules[mod] === hash &&
              fs.existsSync(prevCs3) &&
              prevPluginMap.has(mod);

            if (canReuse) {
              reused.push(mod);
              fs.copyFileSync(prevCs3, path.join('builds', mod + '.cs3'));
            } else {
              changed.push(mod);
            }
          }

          console.log('Incremental plan -> changed:', changed.join(',') || '(none)', '| reused:', reused.join(',') || '(none)');
          setOut('mode', 'incremental');
          setOut('has_changes', changed.length > 0 ? 'true' : 'false');
          setOut('changed_csv', changed.join(','));
          setOut('reused_csv', reused.join(','));
          NODE

      - name: Setup Java 17 (Temurin)
        if: steps.plan.outputs.has_changes == 'true'
        uses: actions/setup-java@v5
        with:
          distribution: 'temurin'
          java-version: '17'

      - name: Setup Android SDK
        if: steps.plan.outputs.has_changes == 'true'
        uses: android-actions/setup-android@v4
        with:
          accept-android-sdk-licenses: true
          packages: ''

      - name: Install Android SDK 35 & Build Tools
        if: steps.plan.outputs.has_changes == 'true'
        run: sdkmanager "platform-tools" "platforms;android-35" "build-tools;35.0.0"

      - name: Setup Gradle 8.12
        if: steps.plan.outputs.has_changes == 'true'
        uses: gradle/actions/setup-gradle@v4
        with:
          gradle-version: '8.12'

      - name: Build changed .cs3 plugins and merge plugins.json
        env:
          BUILD_MODE: \${{ steps.plan.outputs.mode }}
          HAS_CHANGES: \${{ steps.plan.outputs.has_changes }}
          CHANGED_CSV: \${{ steps.plan.outputs.changed_csv }}
          REUSED_CSV: \${{ steps.plan.outputs.reused_csv }}
        run: |
          set -euo pipefail
          mkdir -p ./builds

          if [ "\$HAS_CHANGES" = "true" ]; then
            if [ -n "\$CHANGED_CSV" ]; then
              echo "Compiling only changed module(s): \$CHANGED_CSV"
              gradle make makePluginsJson -PonlyModules="\$CHANGED_CSV" --no-daemon --stacktrace
            else
              echo "Compiling all active modules"
              gradle make makePluginsJson --no-daemon --stacktrace
            fi
            find . -path "*/build/*.cs3" -exec cp -f {} ./builds/ \\;
          else
            echo "No module source changed — reusing all prebuilt .cs3 plugins from builds branch!"
          fi

          node - <<'NODE'
          const fs = require('fs');
          const path = require('path');

          const readJson = (p) => {
            try {
              return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
            } catch {
              return null;
            }
          };

          const currHashes = readJson('module-hashes.json');
          const prevPlugins = readJson(path.join('prev-builds', 'plugins.json'));
          const freshPlugins = readJson(path.join('build', 'plugins.json'));

          const prevMap = new Map();
          if (Array.isArray(prevPlugins)) {
            for (const item of prevPlugins) {
              if (item && typeof item.internalName === 'string') {
                prevMap.set(item.internalName, item);
              }
            }
          }

          const freshMap = new Map();
          if (Array.isArray(freshPlugins)) {
            for (const item of freshPlugins) {
              if (item && typeof item.internalName === 'string') {
                freshMap.set(item.internalName, item);
              }
            }
          }

          let merged = [];
          if (currHashes && currHashes.modules && typeof currHashes.modules === 'object') {
            for (const mod of Object.keys(currHashes.modules)) {
              if (freshMap.has(mod)) {
                merged.push(freshMap.get(mod));
              } else if (prevMap.has(mod)) {
                merged.push(prevMap.get(mod));
              }
            }
          } else if (Array.isArray(freshPlugins)) {
            merged = freshPlugins;
          }

          if (merged.length > 0) {
            fs.writeFileSync(path.join('builds', 'plugins.json'), JSON.stringify(merged, null, 2) + '\\n');
          } else if (fs.existsSync('plugins.json')) {
            fs.copyFileSync('plugins.json', path.join('builds', 'plugins.json'));
          }
          NODE

          cp -f module-hashes.json ./builds/module-hashes.json 2>/dev/null || true
          cp -f repo.json ./builds/repo.json 2>/dev/null || true
          echo "Generated build artifacts:"
          ls -la ./builds
          CS3_COUNT=\$(find ./builds -maxdepth 1 -name "*.cs3" | wc -l)
          if [ "\$CS3_COUNT" -eq 0 ]; then
            echo "ERROR: No .cs3 plugin binaries were generated."
            exit 1
          fi
          if [ ! -f "./builds/plugins.json" ]; then
            echo "ERROR: plugins.json was not generated."
            exit 1
          fi

      - name: Publish .cs3 & plugins.json to builds branch
        uses: peaceiris/actions-gh-pages@v4
        with:
          github_token: \${{ secrets.GITHUB_TOKEN }}
          publish_branch: builds
          publish_dir: ./builds
          force_orphan: true
`;
}

/**
 * Generates a GitHub Actions workflow YAML that packages this web app into
 * an installable Android APK via Capacitor + Android Gradle.
 */
export function generateApkGitHubWorkflow(): string {
  return `name: Build Android APK

on:
  push:
    branches: [ main, master ]
    tags: [ 'v*' ]
  workflow_dispatch:
    inputs:
      build_type:
        description: 'APK 构建类型 (默认 release；未配置 Secrets 时自动用持久化签名证书签名)'
        required: true
        default: 'release'
        type: choice
        options:
          - release
          - debug
      publish_release:
        description: '构建完成后自动发布 GitHub Release（含更新日志与 Commit）'
        required: false
        default: true
        type: boolean
      release_notes:
        description: '可选：附加在自动更新日志顶部的说明'
        required: false
        default: ''
        type: string

permissions:
  contents: write

jobs:
  build-apk:
    name: Build Android APK
    runs-on: ubuntu-latest

    steps:
      - name: Checkout repository
        uses: actions/checkout@v5
        with:
          fetch-depth: 0

      - name: Setup Node.js 22
        uses: actions/setup-node@v5
        with:
          node-version: '22'

      - name: Setup Java 17 (Temurin)
        uses: actions/setup-java@v5
        with:
          distribution: 'temurin'
          java-version: '17'

      - name: Setup Android SDK
        uses: android-actions/setup-android@v4
        with:
          accept-android-sdk-licenses: true
          packages: ''

      - name: Install Android SDK 34 & Build Tools
        run: sdkmanager "platform-tools" "platforms;android-34" "build-tools;34.0.0"

      - name: Install project dependencies
        run: npm install --legacy-peer-deps --no-audit --no-fund

      - name: Build web assets (Vite)
        env:
          VITE_API_BASE_URL: \${{ vars.API_BASE_URL }}
          VITE_GITHUB_CLIENT_ID: \${{ vars.GITHUB_CLIENT_ID }}
        run: npm run build

      - name: Install Capacitor Android toolchain & plugins
        run: npm install --legacy-peer-deps --no-audit --no-fund @capacitor/core@6 @capacitor/cli@6 @capacitor/android@6 @capacitor/filesystem@6 @capacitor/share@6

      - name: Generate and sync Android Gradle project
        env:
          CI: 'true'
          GITHUB_RUN_NUMBER: \${{ github.run_number }}
          GITHUB_REF_NAME: \${{ github.ref_name }}
        run: |
          if [ ! -d "android" ]; then
            npx cap add android
          fi
          npx cap sync android
          if [ -d "android-assets/res" ]; then
            cp -rf android-assets/res/* android/app/src/main/res/
            if [ -f "android-assets/res/drawable/splash.png" ]; then
              rm -f android/app/src/main/res/drawable*/splash.xml
            fi
            mkdir -p android/app/src/main/res/values-v31
            printf '%s\\n' \\
              '<?xml version="1.0" encoding="utf-8"?>' \\
              '<resources>' \\
              '    <style name="AppTheme.NoActionBarLaunch" parent="Theme.SplashScreen">' \\
              '        <item name="android:windowSplashScreenBackground">#F8FAFC</item>' \\
              '        <item name="android:windowSplashScreenAnimatedIcon">@mipmap/ic_launcher_foreground</item>' \\
              '        <item name="android:windowSplashScreenIconBackgroundColor">#0B2F7D</item>' \\
              '        <item name="postSplashScreenTheme">@style/AppTheme.NoActionBar</item>' \\
              '    </style>' \\
              '</resources>' > android/app/src/main/res/values-v31/styles.xml
          fi
          if [ -d "android-assets/java" ]; then
            cp -r android-assets/java/* android/app/src/main/java/
          fi
          node -e '
            const fs = require("fs");
            const manifestPath = "android/app/src/main/AndroidManifest.xml";
            let xml = fs.readFileSync(manifestPath, "utf8");
            if (!xml.includes("android:usesCleartextTraffic")) {
              xml = xml.replace("<application", "<application\\n        android:usesCleartextTraffic=\\"true\\"");
            }
            if (!xml.includes("android:requestLegacyExternalStorage")) {
              xml = xml.replace("<application", "<application\\n        android:requestLegacyExternalStorage=\\"true\\"");
            }
            if (!xml.includes("android:extractNativeLibs")) {
              xml = xml.replace("<application", "<application\\n        android:extractNativeLibs=\\"true\\"");
            }
            if (!xml.includes(".InAppBrowserActivity")) {
              const activityTag = "        <activity android:name=\\".InAppBrowserActivity\\" android:configChanges=\\"orientation|screenSize|keyboardHidden\\" android:exported=\\"false\\" android:theme=\\"@android:style/Theme.Material.Light.NoActionBar\\" />\\n";
              xml = xml.replace("</application>", \`\${activityTag}    </application>\`);
            }
            const perms = [
              "    <uses-permission android:name=\\"android.permission.WRITE_EXTERNAL_STORAGE\\" />",
              "    <uses-permission android:name=\\"android.permission.READ_EXTERNAL_STORAGE\\" />"
            ];
            for (const p of perms) {
              const permName = p.match(/android:name="([^"]+)"/)[1];
              if (!xml.includes(permName)) {
                xml = xml.replace("</manifest>", \`\${p}\\n</manifest>\`);
              }
            }
            if (!xml.includes("<queries>")) {
              const queriesXml = [
                "    <queries>",
                "        <intent>",
                "            <action android:name=\\"android.intent.action.VIEW\\" />",
                "            <data android:scheme=\\"https\\" android:mimeType=\\"video/*\\" />",
                "        </intent>",
                "        <intent>",
                "            <action android:name=\\"android.intent.action.VIEW\\" />",
                "            <data android:scheme=\\"http\\" android:mimeType=\\"video/*\\" />",
                "        </intent>",
                "        <package android:name=\\"com.mxtech.videoplayer.ad\\" />",
                "        <package android:name=\\"com.mxtech.videoplayer.pro\\" />",
                "        <package android:name=\\"com.mxtech.videoplayer.beta\\" />",
                "        <package android:name=\\"org.videolan.vlc\\" />",
                "        <package android:name=\\"is.xyz.mpv\\" />",
                "        <package android:name=\\"com.brouken.player\\" />",
                "        <package android:name=\\"dev.anilbeesetti.nextplayer\\" />",
                "        <package android:name=\\"com.newin.nplayer.pro\\" />",
                "        <package android:name=\\"com.newin.nplayer.free\\" />",
                "        <package android:name=\\"org.xbmc.kodi\\" />",
                "        <package android:name=\\"com.kmplayer\\" />",
                "        <package android:name=\\"com.video.player.videoplayer\\" />",
                "    </queries>"
              ].join("\\n");
              xml = xml.replace("</manifest>", \`\${queriesXml}\\n</manifest>\`);
            }
            fs.writeFileSync(manifestPath, xml, "utf8");

            const gradlePath = "android/app/build.gradle";
            if (fs.existsSync(gradlePath)) {
              let gradle = fs.readFileSync(gradlePath, "utf8");
              const runNumber = Number.parseInt(process.env.GITHUB_RUN_NUMBER || "1", 10) || 1;
              const versionCode = 1000 + runNumber;
              const refName = process.env.GITHUB_REF_NAME || "";
              const versionName = /^v\\d/.test(refName) ? refName.slice(1) : \`1.0.\${runNumber}\`;
              gradle = gradle.replace(/versionCode\\s+\\d+/, \`versionCode \${versionCode}\`);
              gradle = gradle.replace(/versionName\\s+"[^"]*"/, \`versionName "\${versionName}"\`);
              fs.writeFileSync(gradlePath, gradle, "utf8");
              console.log(\`Updated Android versionCode=\${versionCode}, versionName=\${versionName}\`);
            }

            const mainActivityPath = "android/app/src/main/java/com/streamforge/cloudstream/MainActivity.java";
            if (fs.existsSync(mainActivityPath)) {
              const ma = fs.readFileSync(mainActivityPath, "utf8");
              if (!ma.includes("NativeBrowserPlugin.class")) {
                const updatedMa = [
                  "package com.streamforge.cloudstream;",
                  "",
                  "import android.os.Bundle;",
                  "import com.getcapacitor.BridgeActivity;",
                  "",
                  "public class MainActivity extends BridgeActivity {",
                  "    @Override",
                  "    public void onCreate(Bundle savedInstanceState) {",
                  "        registerPlugin(NativeBrowserPlugin.class);",
                  "        super.onCreate(savedInstanceState);",
                  "    }",
                  "}",
                  ""
                ].join("\\n");
                fs.writeFileSync(mainActivityPath, updatedMa, "utf8");
              }
            }

            const pluginsPath = "android/app/src/main/assets/capacitor.plugins.json";
            const pluginsRaw = fs.readFileSync(pluginsPath, "utf8");
            console.log("Registered Capacitor plugins:\\n" + pluginsRaw);
            if (!pluginsRaw.includes("Filesystem") || !pluginsRaw.includes("Share")) {
              console.error("Missing Filesystem or Share plugin in capacitor.plugins.json");
              process.exit(1);
            }
          '
          chmod +x android/gradlew

      - name: Restore cached debug keystore
        uses: actions/cache@v4
        with:
          path: ~/.android/debug.keystore
          key: android-debug-keystore-v1
          restore-keys: |
            android-debug-keystore-

      - name: Prepare persistent debug keystore
        run: |
          mkdir -p "$HOME/.android"
          if [ -f "android-assets/debug.keystore" ]; then
            cp "android-assets/debug.keystore" "$HOME/.android/debug.keystore"
            echo "Using repository persistent debug keystore: android-assets/debug.keystore"
          elif [ ! -f "$HOME/.android/debug.keystore" ]; then
            keytool -genkeypair -v \\
              -keystore "$HOME/.android/debug.keystore" \\
              -storepass android \\
              -alias androiddebugkey \\
              -keypass android \\
              -keyalg RSA \\
              -keysize 2048 \\
              -validity 10000 \\
              -dname "CN=Android Debug,O=Android,C=US"
            echo "Generated new persistent debug keystore (cached for future runs)."
          else
            echo "Reusing cached persistent debug keystore."
          fi
          keytool -list -v -keystore "$HOME/.android/debug.keystore" -storepass android -alias androiddebugkey | grep -E "SHA256:|Valid from:" || true

      - name: Resolve version metadata
        run: |
          RUN_NUM="\${GITHUB_RUN_NUMBER:-1}"
          VERSION_CODE=$((1000 + RUN_NUM))
          if echo "\${GITHUB_REF_NAME}" | grep -Eq '^v[0-9]'; then
            RELEASE_TAG="\${GITHUB_REF_NAME}"
            VERSION_NAME="\${GITHUB_REF_NAME#v}"
          else
            RELEASE_TAG="v1.0.\${RUN_NUM}"
            VERSION_NAME="1.0.\${RUN_NUM}"
          fi
          {
            echo "VERSION_CODE=\${VERSION_CODE}"
            echo "VERSION_NAME=\${VERSION_NAME}"
            echo "RELEASE_TAG=\${RELEASE_TAG}"
          } >> "$GITHUB_ENV"
          echo "Resolved release tag=\${RELEASE_TAG}, versionName=\${VERSION_NAME}, versionCode=\${VERSION_CODE}"

      - name: Build Debug APK
        if: \${{ inputs.build_type == 'debug' }}
        env:
          ANDROID_KEYSTORE_BASE64: \${{ secrets.ANDROID_KEYSTORE_BASE64 }}
          ANDROID_KEYSTORE_PASSWORD: \${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
          ANDROID_KEY_ALIAS: \${{ secrets.ANDROID_KEY_ALIAS }}
          ANDROID_KEY_PASSWORD: \${{ secrets.ANDROID_KEY_PASSWORD }}
        working-directory: android
        run: |
          set -euo pipefail
          ./gradlew assembleDebug --no-daemon --stacktrace
          BUILD_TOOLS_DIR=$(ls -d "$ANDROID_HOME/build-tools"/* | sort -V | tail -n 1)
          DEBUG_APK="app/build/outputs/apk/debug/app-debug.apk"
          SIGNED_APK="app/build/outputs/apk/debug/cloudstream-forge-\${RELEASE_TAG}-debug.apk"
          if [ -n "$ANDROID_KEYSTORE_BASE64" ]; then
            echo "Detected ANDROID_KEYSTORE_BASE64 secret — signing debug APK with your permanent keystore."
            export ANDROID_KEY_PASSWORD="\${ANDROID_KEY_PASSWORD:-$ANDROID_KEYSTORE_PASSWORD}"
            printf '%s' "$ANDROID_KEYSTORE_BASE64" | tr -d '[:space:]' | base64 --decode > raw-keystore.p12
            KS_FILE="raw-keystore.p12"
            if ! keytool -list -keystore "$KS_FILE" -storepass "$ANDROID_KEYSTORE_PASSWORD" -alias "$ANDROID_KEY_ALIAS" >/dev/null 2>&1; then
              echo "Keystore not directly readable by Java 17 keytool; normalizing via OpenSSL PKCS#12..."
              openssl pkcs12 -in "$KS_FILE" -passin env:ANDROID_KEYSTORE_PASSWORD -nodes -out temp-ks.pem
              openssl pkcs12 -export -in temp-ks.pem -inkey temp-ks.pem -name "$ANDROID_KEY_ALIAS" -passout env:ANDROID_KEYSTORE_PASSWORD -out normalized-keystore.p12
              rm -f temp-ks.pem
              KS_FILE="normalized-keystore.p12"
            fi
            ALIGNED_APK="app/build/outputs/apk/debug/app-debug-aligned.apk"
            "$BUILD_TOOLS_DIR/zipalign" -f -p 4 "$DEBUG_APK" "$ALIGNED_APK"
            "$BUILD_TOOLS_DIR/apksigner" sign \\
              --v1-signing-enabled true \\
              --v2-signing-enabled true \\
              --v3-signing-enabled true \\
              --v4-signing-enabled false \\
              --ks "$KS_FILE" \\
              --ks-pass env:ANDROID_KEYSTORE_PASSWORD \\
              --ks-key-alias "$ANDROID_KEY_ALIAS" \\
              --key-pass env:ANDROID_KEY_PASSWORD \\
              --out "$SIGNED_APK" \\
              "$ALIGNED_APK"
            CERT_OUT=$("$BUILD_TOOLS_DIR/apksigner" verify --verbose --print-certs "$SIGNED_APK")
            echo "$CERT_OUT"
            CERT_SHA256=$(echo "$CERT_OUT" | awk '/certificate SHA-256 digest:/ {print $NF; exit}')
            echo "CERT_SHA256=\${CERT_SHA256:-未知}" >> "$GITHUB_ENV"
            rm -f raw-keystore.p12 normalized-keystore.p12 temp-ks.pem "\${SIGNED_APK}.idsig" "$ALIGNED_APK" "$DEBUG_APK"
            echo "SIGN_MODE=Secret 正式签名 (Debug 构建)" >> "$GITHUB_ENV"
            echo "USED_PERSISTENT_SECRET=true" >> "$GITHUB_ENV"
          else
            CERT_OUT=$("$BUILD_TOOLS_DIR/apksigner" verify --verbose --print-certs "$DEBUG_APK")
            echo "$CERT_OUT"
            CERT_SHA256=$(echo "$CERT_OUT" | awk '/certificate SHA-256 digest:/ {print $NF; exit}')
            echo "CERT_SHA256=\${CERT_SHA256:-未知}" >> "$GITHUB_ENV"
            mv "$DEBUG_APK" "$SIGNED_APK"
            echo "SIGN_MODE=持久化 Debug 证书签名" >> "$GITHUB_ENV"
            echo "USED_PERSISTENT_SECRET=false" >> "$GITHUB_ENV"
          fi
          if [ -x "$BUILD_TOOLS_DIR/aapt" ]; then
            "$BUILD_TOOLS_DIR/aapt" dump badging "$SIGNED_APK" | head -n 5 || true
          fi

      - name: Build & Sign Release APK
        if: \${{ inputs.build_type != 'debug' }}
        env:
          ANDROID_KEYSTORE_BASE64: \${{ secrets.ANDROID_KEYSTORE_BASE64 }}
          ANDROID_KEYSTORE_PASSWORD: \${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
          ANDROID_KEY_ALIAS: \${{ secrets.ANDROID_KEY_ALIAS }}
          ANDROID_KEY_PASSWORD: \${{ secrets.ANDROID_KEY_PASSWORD }}
        working-directory: android
        run: |
          set -euo pipefail
          BUILD_TOOLS_DIR=$(ls -d "$ANDROID_HOME/build-tools"/* | sort -V | tail -n 1)

          ./gradlew assembleRelease --no-daemon --stacktrace

          UNSIGNED_APK="app/build/outputs/apk/release/app-release-unsigned.apk"
          ALIGNED_APK="app/build/outputs/apk/release/app-release-aligned.apk"
          SIGNED_APK="app/build/outputs/apk/release/cloudstream-forge-\${RELEASE_TAG}.apk"

          "$BUILD_TOOLS_DIR/zipalign" -f -p 4 "$UNSIGNED_APK" "$ALIGNED_APK"

          if [ -n "$ANDROID_KEYSTORE_BASE64" ]; then
            export ANDROID_KEY_PASSWORD="\${ANDROID_KEY_PASSWORD:-$ANDROID_KEYSTORE_PASSWORD}"
            printf '%s' "$ANDROID_KEYSTORE_BASE64" | tr -d '[:space:]' | base64 --decode > raw-keystore.p12
            KS_FILE="raw-keystore.p12"
            if ! keytool -list -keystore "$KS_FILE" -storepass "$ANDROID_KEYSTORE_PASSWORD" -alias "$ANDROID_KEY_ALIAS" >/dev/null 2>&1; then
              echo "Keystore not directly readable by Java 17 keytool; normalizing via OpenSSL PKCS#12..."
              openssl pkcs12 -in "$KS_FILE" -passin env:ANDROID_KEYSTORE_PASSWORD -nodes -out temp-ks.pem
              openssl pkcs12 -export -in temp-ks.pem -inkey temp-ks.pem -name "$ANDROID_KEY_ALIAS" -passout env:ANDROID_KEYSTORE_PASSWORD -out normalized-keystore.p12
              rm -f temp-ks.pem
              KS_FILE="normalized-keystore.p12"
            fi
            "$BUILD_TOOLS_DIR/apksigner" sign \\
              --v1-signing-enabled true \\
              --v2-signing-enabled true \\
              --v3-signing-enabled true \\
              --v4-signing-enabled false \\
              --ks "$KS_FILE" \\
              --ks-pass env:ANDROID_KEYSTORE_PASSWORD \\
              --ks-key-alias "$ANDROID_KEY_ALIAS" \\
              --key-pass env:ANDROID_KEY_PASSWORD \\
              --out "$SIGNED_APK" \\
              "$ALIGNED_APK"
            echo "SIGN_MODE=Secret 正式签名 (Release)" >> "$GITHUB_ENV"
            echo "USED_PERSISTENT_SECRET=true" >> "$GITHUB_ENV"
          else
            echo "未配置 ANDROID_KEYSTORE_BASE64 Secret，使用持久化 Debug 证书签署 Release APK（注意：无 Secret 时缓存可能失效）"
            "$BUILD_TOOLS_DIR/apksigner" sign \\
              --v1-signing-enabled true \\
              --v2-signing-enabled true \\
              --v3-signing-enabled true \\
              --v4-signing-enabled false \\
              --ks "$HOME/.android/debug.keystore" \\
              --ks-pass pass:android \\
              --ks-key-alias androiddebugkey \\
              --key-pass pass:android \\
              --out "$SIGNED_APK" \\
              "$ALIGNED_APK"
            echo "SIGN_MODE=持久化 Debug 证书签名 (Release 优化包)" >> "$GITHUB_ENV"
            echo "USED_PERSISTENT_SECRET=false" >> "$GITHUB_ENV"
          fi

          CERT_OUT=$("$BUILD_TOOLS_DIR/apksigner" verify --verbose --print-certs "$SIGNED_APK")
          echo "$CERT_OUT"
          CERT_SHA256=$(echo "$CERT_OUT" | awk '/certificate SHA-256 digest:/ {print $NF; exit}')
          echo "CERT_SHA256=\${CERT_SHA256:-未知}" >> "$GITHUB_ENV"
          if [ -x "$BUILD_TOOLS_DIR/aapt" ]; then
            "$BUILD_TOOLS_DIR/aapt" dump badging "$SIGNED_APK" | head -n 5 || true
          fi

          rm -f release-keystore.jks raw-keystore.p12 normalized-keystore.p12 temp-ks.pem "\${SIGNED_APK}.idsig" "$ALIGNED_APK" "$UNSIGNED_APK"

      - name: Generate Changelog & Release Notes
        id: changelog
        env:
          CUSTOM_NOTES: \${{ inputs.release_notes }}
          BEFORE_SHA: \${{ github.event.before }}
          GEMINI_API_KEY: \${{ secrets.GEMINI_API_KEY }}
        run: |
          set -euo pipefail
          BUILD_TIME_UTC=$(date -u +"%Y-%m-%d %H:%M UTC")
          export BUILD_TIME_UTC
          mapfile -t APK_ARRAY < <(find android/app/build/outputs/apk -name "*.apk" -type f | sort)

          rm -f SHA256SUMS.txt
          touch SHA256SUMS.txt
          for f in "\${APK_ARRAY[@]}"; do
            NAME=$(basename "$f")
            SHA=$(sha256sum "$f" | awk '{print $1}')
            echo "\${SHA}  \${NAME}" >> SHA256SUMS.txt
          done

          node <<'NODE_CHANGELOG'
          const { execFileSync } = require('node:child_process');
          const fs = require('node:fs');
          const path = require('node:path');

          const runGit = (args) => {
            try {
              return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 24 * 1024 * 1024 }).trim();
            } catch {
              return '';
            }
          };

          const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
          const repo = process.env.GITHUB_REPOSITORY || '';
          const repoUrl = repo ? \`\${serverUrl}/\${repo}\` : serverUrl;
          const headSha = process.env.GITHUB_SHA || 'HEAD';
          const releaseTag = process.env.RELEASE_TAG || 'v1.0.0';
          const versionName = process.env.VERSION_NAME || '1.0.0';
          const versionCode = process.env.VERSION_CODE || '1001';
          const signMode = process.env.SIGN_MODE || '自动签名';
          const certSha = process.env.CERT_SHA256 || '未知';
          const usedSecret = process.env.USED_PERSISTENT_SECRET === 'true';
          const refName = process.env.GITHUB_REF_NAME || '';
          const eventName = process.env.GITHUB_EVENT_NAME || 'push';
          const buildTimeUtc = process.env.BUILD_TIME_UTC || new Date().toISOString();
          const customNotes = (process.env.CUSTOM_NOTES || '').trim();
          const beforeSha = (process.env.BEFORE_SHA || '').trim();
          const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim();

          const shortSha = runGit(['rev-parse', '--short', headSha]) || headSha.slice(0, 7);
          const isValidRef = (ref) => Boolean(ref && !/^0+$/.test(ref) && runGit(['cat-file', '-t', ref]) === 'commit');

          const prevTag = runGit(['describe', '--tags', '--abbrev=0', \`\${headSha}^\`]);
          let baseRef = '';
          let rangeLabel = '';
          let compareLine = '';
          if (isValidRef(prevTag)) {
            baseRef = prevTag;
            rangeLabel = \`\${prevTag}...\${releaseTag}\`;
            compareLine = \`完整代码对比：[\${prevTag}...\${releaseTag}](\${repoUrl}/compare/\${encodeURIComponent(prevTag)}...\${headSha})\`;
          } else if (isValidRef(beforeSha) && beforeSha !== headSha) {
            baseRef = beforeSha;
            const shortBefore = runGit(['rev-parse', '--short', beforeSha]) || beforeSha.slice(0, 7);
            rangeLabel = \`\${shortBefore}...\${shortSha}\`;
            compareLine = \`完整代码对比：[\${shortBefore}...\${shortSha}](\${repoUrl}/compare/\${beforeSha}...\${headSha})\`;
          } else {
            rangeLabel = '最近提交汇总';
            compareLine = \`提交历史：[查看最近提交](\${repoUrl}/commits/\${encodeURIComponent(refName)})\`;
          }

          const SEP_REC = '\\x1e';
          const SEP_FLD = '\\x1f';
          const logArgs = baseRef
            ? ['log', \`\${baseRef}..\${headSha}\`, '--no-merges', \`--pretty=format:\${SEP_REC}%H\${SEP_FLD}%h\${SEP_FLD}%an\${SEP_FLD}%s\${SEP_FLD}%b\`]
            : ['log', '-n', '20', '--no-merges', \`--pretty=format:\${SEP_REC}%H\${SEP_FLD}%h\${SEP_FLD}%an\${SEP_FLD}%s\${SEP_FLD}%b\`];
          let rawLog = runGit(logArgs);
          if (!rawLog) {
            rawLog = runGit(['log', '-n', '1', \`--pretty=format:\${SEP_REC}%H\${SEP_FLD}%h\${SEP_FLD}%an\${SEP_FLD}%s\${SEP_FLD}%b\`]);
          }

          const commits = rawLog
            .split(SEP_REC)
            .map((chunk) => chunk.trim())
            .filter(Boolean)
            .map((chunk) => {
              const [hash = '', sh = '', author = '', subject = '', body = ''] = chunk.split(SEP_FLD);
              const filesRaw = hash ? runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', hash]) : '';
              const files = filesRaw ? filesRaw.split(/\\r?\\n/).filter(Boolean) : [];
              const bodyLines = body
                .split(/\\r?\\n/)
                .map((l) => l.trim().replace(/^[-*•\\d.)]+\\s*/, ''))
                .filter((l) => l && !/^(?:signed-off-by|co-authored-by|reviewed-by|change-id):/i.test(l));
              return { hash, shortHash: sh, author, subject: subject.trim(), bodyLines, files };
            })
            .filter((c) => c.subject);

          const categories = [
            { key: 'feat', title: '✨ 新增功能', items: [] },
            { key: 'perf', title: '⚡ 性能与体验优化', items: [] },
            { key: 'fix', title: '🐛 Bug 修复', items: [] },
            { key: 'ui', title: '🎨 界面与交互改进', items: [] },
            { key: 'security', title: '🔒 安全与风控兼容', items: [] },
            { key: 'android', title: '🤖 Android 原生与构建打包', items: [] },
            { key: 'refactor', title: '♻️ 重构与架构整理', items: [] },
            { key: 'test', title: '🧪 自动化测试', items: [] },
            { key: 'docs', title: '📝 文档与工程配置', items: [] },
          ];
          const catMap = Object.fromEntries(categories.map((c) => [c.key, c]));

          const classifyText = (text, files = []) => {
            const s = (text || '').toLowerCase();
            if (/^fix(?:\\([^)]*\\))?!?:/.test(s) || /(?:修复|解决|修正|补丁|异常|闪退|失效|报错|截断|误判|丢失|空指针|无法播放|bug|hotfix|\\bfix(?:ed)?\\b|\\bresolve\\b|\\btruncat)/.test(s)) return 'fix';
            if (/^feat(?:\\([^)]*\\))?!?:/.test(s) || /(?:新增|添加|支持|引入|实现|加入|上线|绕过|静默预热|\\badd(?:ed)?\\b|\\bfeature\\b|\\bbypass\\b)/.test(s)) return 'feat';
            if (/^(?:perf)(?:\\([^)]*\\))?!?:/.test(s) || /(?:优化|提速|加速|缓存|记忆|倒计时|并发|预加载|精简|性能|\\bperf\\b|\\boptimi[sz]e\\b|\\bspeed\\b|\\bcache\\b)/.test(s)) return 'perf';
            if (/^(?:style|ui)(?:\\([^)]*\\))?!?:/.test(s) || /(?:界面|交互|布局|样式|卡片|封面|平移|滑动|弹窗|提示框|按钮|gridview|toast|modal|ui\\b)/.test(s)) return 'ui';
            if (/(?:cookie|csrf|token|403|鉴权|风控|签名校验|安全|ssrf|权限|校验)/.test(s)) return 'security';
            if (/^(?:build|ci)(?:\\([^)]*\\))?!?:/.test(s) || /(?:apk|gradle|workflow|github\\s*actions|打包|构建|原生|webview|plugin|release|changelog)/.test(s)) return 'android';
            if (/^test(?:\\([^)]*\\))?!?:/.test(s) || /(?:测试|单测|回归|\\btests?\\b)/.test(s)) return 'test';
            if (/^refactor(?:\\([^)]*\\))?!?:/.test(s) || /(?:重构|拆分|提取|清理|模块|类型|整理|\\brefactor\\b|\\bcleanup\\b)/.test(s)) return 'refactor';
            if (/^(?:docs|chore)(?:\\([^)]*\\))?!?:/.test(s) || /(?:文档|说明|注释|readme)/.test(s)) return 'docs';
            if (files.length > 0) {
              if (files.every((f) => /\\.test\\.[cm]?[jt]sx?$/i.test(f))) return 'test';
              if (files.every((f) => /\\.(?:md|txt)$/i.test(f))) return 'docs';
              if (files.some((f) => /^android-assets\\/|^\\.github\\/workflows\\//.test(f))) return 'android';
              if (files.some((f) => /^src\\/components\\/|^src\\/App\\.tsx$/.test(f))) return 'ui';
              if (files.some((f) => /^src\\/types\\//.test(f))) return 'refactor';
              if (files.some((f) => /^src\\/|^server\\.|^api\\//.test(f))) return 'refactor';
            }
            return 'docs';
          };

          const describeModule = (filePath) => {
            const p = filePath.replace(/\\\\/g, '/');
            if (/adblockBypass/.test(p)) return '反广告拦截绕过模块';
            if (/playbackVerifier/.test(p)) return '播放线路探测与流媒体验证引擎';
            if (/clientExtract/.test(p)) return '客户端网页抓取与站点规则提取';
            if (/nativeBrowser/.test(p)) return 'Android 原生内置浏览器桥接';
            if (/extractor\\.ts$/.test(p)) return '站点结构解析与搜索规则识别';
            if (/cloudstream\\.ts$/.test(p)) return 'CloudStream 源码与工作流模板生成器';
            if (/workspaces/.test(p)) return '多仓库工作区管理';
            if (/streamSpecs/.test(p)) return '音视频流画质与编码解析';
            if (/ExtractorWorkbench\\.tsx$/.test(p)) return '提取工作台交互界面';
            if (/AndroidImportGuide\\.tsx$/.test(p)) return 'Android 导入与 GitHub 同步界面';
            if (/RepoStudio\\.tsx$/.test(p)) return '仓库打包与工作流导出界面';
            if (/^src\\/types\\//.test(p)) return '核心数据结构与类型定义';
            if (/NativeBrowserPlugin\\.java$/.test(p)) return 'Android 原生 WebView 插件';
            if (/InAppBrowserActivity\\.java$/.test(p)) return 'Android 应用内浏览器页面';
            if (/MainActivity\\.java$/.test(p)) return 'Android 主入口 Activity';
            if (/\\.github\\/workflows\\/build-apk\\.yml$/.test(p)) return 'APK 自动构建与 Release 发布流程';
            if (/^server\\./.test(p)) return '服务端请求代理与接口';
            const base = path.basename(p).replace(/\\.[^.]+$/, '');
            if (/^src\\/lib\\//.test(p)) return \`核心逻辑模块（\${base}）\`;
            if (/^src\\/components\\//.test(p) || p === 'src/App.tsx') return \`界面交互组件（\${base}）\`;
            if (/^android-assets\\//.test(p)) return \`Android 原生资源（\${base}）\`;
            if (/\\.test\\./.test(p)) return \`自动化测试（\${base}）\`;
            return p;
          };

          // Collect diff file summary & per-file hunks
          const fileStats = [];
          const diffBase = baseRef || runGit(['rev-parse', \`\${headSha}^\`]);
          let totalAdd = 0;
          let totalDel = 0;
          const fileHunks = new Map();

          if (isValidRef(diffBase)) {
            const statusMap = new Map();
            const nsRaw = runGit(['diff', '--name-status', diffBase, headSha]);
            for (const line of nsRaw.split(/\\r?\\n/)) {
              if (!line.trim()) continue;
              const parts = line.split('\\t');
              const code = (parts[0] || '').trim();
              const filePath = parts.length >= 3 ? parts[2] : parts[1];
              if (!filePath) continue;
              let label = '修改';
              if (code.startsWith('A')) label = '新增';
              else if (code.startsWith('D')) label = '删除';
              else if (code.startsWith('R')) label = '重命名';
              statusMap.set(filePath, { label, from: parts.length >= 3 ? parts[1] : undefined });
            }
            const numRaw = runGit(['diff', '--numstat', diffBase, headSha]);
            for (const line of numRaw.split(/\\r?\\n/)) {
              if (!line.trim()) continue;
              const parts = line.split('\\t');
              const add = parts[0] === '-' ? null : Number.parseInt(parts[0], 10);
              const del = parts[1] === '-' ? null : Number.parseInt(parts[1], 10);
              let filePath = parts[2] || '';
              if (filePath.includes('=>')) {
                const arrowRight = filePath.split('=>').pop();
                filePath = (arrowRight || filePath).replace(/[{}]/g, '').trim();
              }
              if (!filePath) continue;
              if (Number.isFinite(add)) totalAdd += add;
              if (Number.isFinite(del)) totalDel += del;
              const st = statusMap.get(filePath) || { label: '修改' };
              fileStats.push({ path: filePath, label: st.label, from: st.from, add, del });
            }

            const rawUnified = runGit([
              'diff',
              '-U2',
              diffBase,
              headSha,
              '--',
              'src/',
              'android-assets/',
              'server.ts',
              '.github/',
              'package.json',
            ]);
            let curFile = '';
            let curHunk = null;
            for (const line of rawUnified.split(/\\r?\\n/)) {
              if (line.startsWith('diff --git ')) {
                const m = line.match(/^diff --git a\\/.+ b\\/(.+)$/);
                curFile = m ? m[1] : '';
                if (curFile && !fileHunks.has(curFile)) {
                  fileHunks.set(curFile, { added: [], removed: [], hunks: [] });
                }
                curHunk = null;
                continue;
              }
              if (!curFile || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) continue;
              const entry = fileHunks.get(curFile);
              if (!entry) continue;
              if (line.startsWith('@@')) {
                curHunk = { header: line, added: [], removed: [] };
                entry.hunks.push(curHunk);
                continue;
              }
              if (line.startsWith('+')) {
                const code = line.slice(1);
                entry.added.push(code);
                if (curHunk) curHunk.added.push(code);
              } else if (line.startsWith('-')) {
                const code = line.slice(1);
                entry.removed.push(code);
                if (curHunk) curHunk.removed.push(code);
              }
            }
          }

          const addEntry = (catKey, title, description, dedupeKey) => {
            const bucket = catMap[catKey] || catMap.refactor;
            const norm = (dedupeKey || title).toLowerCase().replace(/[\\s\`'"()（），。、：:;；\\-_.]+/g, '');
            const existing = bucket.items.find(
              (it) => it.norm === norm || (norm.length >= 6 && (it.norm.includes(norm) || norm.includes(it.norm)))
            );
            if (existing) {
              if (description && !existing.description.includes(description.slice(0, 12))) {
                existing.description = \`\${existing.description} \${description}\`.trim();
              }
              return;
            }
            bucket.items.push({ title: title.trim(), description: description.trim(), norm });
          };

          const isGenericCommitSubject = (subject) => {
            const s = subject.trim().toLowerCase();
            if (s.length <= 3) return true;
            return /^(?:update|sync|wip|commit|save|auto\\s*commit|update\\s+from\\s+ai\\s*studio|chore:\\s*sync|更新|更新代码|提交|同步|修复|修改|优化)$/i.test(s);
          };

          const cleanCommitPrefix = (subject) =>
            subject
              .replace(/^(?:feat|fix|perf|ui|style|refactor|build|ci|test|docs|chore)(?:\\([^)]*\\))?!?:\\s*/i, '')
              .trim();

          // 1. Extract descriptive commit items (supporting multi-bullet / multi-clause commits)
          for (const c of commits) {
            if (isGenericCommitSubject(c.subject) && c.bodyLines.length === 0) continue;

            if (c.bodyLines.length >= 2) {
              for (const line of c.bodyLines) {
                const colonIdx = line.search(/[：:—-]{1,2}\\s*/);
                let itemTitle = line;
                let itemDesc = '';
                if (colonIdx > 2 && colonIdx < 36) {
                  itemTitle = line.slice(0, colonIdx).trim();
                  itemDesc = line.slice(colonIdx).replace(/^[：:—\\s-]+/, '').trim();
                } else if (line.length > 44) {
                  const cut = line.search(/[，,。；;]/);
                  if (cut > 4 && cut < 36) {
                    itemTitle = line.slice(0, cut).trim();
                    itemDesc = line.slice(cut + 1).trim();
                  }
                }
                const catKey = classifyText(line, c.files);
                const fallbackDesc =
                  itemDesc ||
                  \`归属提交 \\\`\${c.shortHash}\\\`（\${cleanCommitPrefix(c.subject)}），涉及 \${c.files.slice(0, 3).map((f) => describeModule(f)).join('、') || '核心代码调整'}。\`;
                addEntry(catKey, cleanCommitPrefix(itemTitle), fallbackDesc);
              }
              continue;
            }

            if (!isGenericCommitSubject(c.subject)) {
              const title = cleanCommitPrefix(c.subject);
              const catKey = classifyText(c.subject, c.files);
              const modules = [...new Set(c.files.filter((f) => !/\\.test\\./.test(f)).map(describeModule))].slice(0, 3);
              const desc =
                c.bodyLines.length > 0
                  ? \`\${c.bodyLines.join('；')}（提交 \\\`\${c.shortHash}\\\`）。\`
                  : modules.length > 0
                    ? \`主要涉及「\${modules.join('」「')}」的逻辑更新与调整（提交 \\\`\${c.shortHash}\\\` · \${c.author}）。\`
                    : \`包含于提交 \\\`\${c.shortHash}\\\`（\${c.author}）。\`;
              addEntry(catKey, title, desc);
            }
          }

          // 2. Semantic diff-hunk analyzer: extract concrete features, fixes, optimizations, UI & native updates
          const extractComments = (lines) => {
            const out = [];
            for (const raw of lines) {
              const t = raw.trim();
              const m = t.match(/^(?:\\/\\/|\\/\\*\\*?|\\*)\\s*(.+?)(?:\\*\\/)?$/);
              if (!m) continue;
              const txt = m[1].replace(/\\*\\/$/, '').trim();
              if (
                txt.length >= 6 &&
                txt.length <= 120 &&
                !/^(?:eslint|@ts-|TODO|NOTE|FIXME|Copyright|http)/i.test(txt) &&
                !/^[{}()[\\];.,]+$/.test(txt)
              ) {
                out.push(txt);
              }
            }
            return [...new Set(out)];
          };

          const extractExports = (lines) => {
            const out = [];
            for (const raw of lines) {
              const t = raw.trim();
              const m = t.match(
                /^(?:export\\s+(?:async\\s+)?(?:function|const|class|interface|type)\\s+([A-Za-z0-9_]+)|(?:public|private|protected)\\s+(?:static\\s+)?[A-Za-z0-9_<>[\\]]+\\s+([A-Za-z0-9_]+)\\s*\\()/
              );
              const name = m?.[1] || m?.[2];
              if (name && !/^(?:test|if|for|while|switch|catch)$/.test(name) && !out.includes(name)) {
                out.push(name);
              }
            }
            return out;
          };

          const extractChineseUiLabels = (lines) => {
            const out = [];
            for (const raw of lines) {
              for (const m of raw.matchAll(/['"\`]([^'"\`\\n]{2,40}[\\u4e00-\\u9fa5][^'"\`\\n]{0,40})['"\`]/g)) {
                const label = m[1].trim();
                if (!/[{};$<>]/.test(label) && !out.includes(label)) {
                  out.push(label);
                }
              }
            }
            return out.slice(0, 6);
          };

          const signalDetectors = [
            {
              key: 'adblock_http_silent_warmup',
              cat: 'feat',
              test: (text) => /E_ADBLOCK|adblockBypass|warmNativeAdblockSession|silentOnly/i.test(text),
              title: '纯 HTTP 优先绕过与后台静默预热机制',
              description:
                '当遇到反广告拦截（\`E_ADBLOCK\`）线路时，优先按阶段尝试纯 HTTP 参数与特征头绕过；若仍受阻则自动在后台 \`1×1\` 隐形 WebView 中静默预热页面会话，无需弹窗打断即可恢复后续解密。',
            },
            {
              key: 'cookie_multi_split_fix',
              cat: 'fix',
              test: (text, file) =>
                (/playbackVerifier|clientExtract|nativeBrowser/i.test(file) || /createCookieSession|mergeCookie/i.test(text)) &&
                (/split\\s*\\(\\s*['"];['"]\\s*\\)/i.test(text) && /cookie/i.test(text)),
              title: '修复多段 Cookie 拼接截断问题',
              description:
                '修正传入分号分隔的多段 Cookie 字符串时仅解析首段、导致其余会话 Cookie 丢失的缺陷，确保完整登录态与风控凭证在后续动态请求中准确透传。',
            },
            {
              key: 'http_403_token_refresh',
              cat: 'fix',
              test: (text) => /403/.test(text) && /(?:challengeRefreshed|__ptok|csrf|token|refresh)/i.test(text),
              title: '修复 HTTP 403 误判并支持详情页令牌自动刷新',
              description:
                '遇到 403 响应时自动回源重新拉取详情页动态令牌与 CSRF 参数并重试，同时修正误报日志与 JSON 报错体的误分类问题，减少无效重试并提升排障准确性。',
            },
            {
              key: 'session_ttl_countdown',
              cat: 'perf',
              test: (text) => /(?:countdown|expiresAt|validFor|ttlMs|有效期|倒计时|过期时间)/i.test(text),
              title: '补充验证会话有效期追踪与失效提示',
              description:
                '记录人机校验或 Cookie 会话的签发与有效时长信息，帮助提前感知会话过期状态并在失效前触发刷新或提示。',
            },
            {
              key: 'script_memory_cache_speedup',
              cat: 'perf',
              test: (text) => /(?:rememberedScript|记忆脚本|宽扫|warmedAdblockOrigins|Promise\\.all|concurrency)/i.test(text),
              title: '优化站点脚本记忆命中与并发探测速度',
              description:
                '对已成功解密的站点脚本与已预热源站进行记忆复用，配合并发探测机制跳过冗余扫描步骤，大幅缩短二次解析等待时间。',
            },
            {
              key: 'gridview_card_pan',
              cat: 'ui',
              test: (text) => /(?:translateX|onTouchStart|onPointerDown|平移|左右滑动|边界锁定)/i.test(text) && /(?:poster|cover|封面|grid)/i.test(text),
              title: '支持双列宽图封面卡片左右触摸平移预览',
              description:
                '保持每行双列网格展示的同时，为宽幅封面图加入水平触摸拖拽平移与左右边界锁定控制，滑动即可查看完整封面构图。',
            },
            {
              key: 'adblock_ui_notice_card',
              cat: 'ui',
              test: (text, file) => /ExtractorWorkbench\\.tsx$/.test(file) && /adblockBlocked|内置浏览器打开播测/i.test(text),
              title: '新增反广告拦截专线引导提示与一键播测入口',
              description:
                '在工作台检测结果区针对 \`E_ADBLOCK\` 受阻线路展示醒目的橙色提示卡片，并提供一键「内置浏览器打开播测」快捷按钮。',
            },
            {
              key: 'native_webview_silent',
              cat: 'android',
              test: (text, file) => /NativeBrowserPlugin\\.java$/.test(file) && /silentOnly|minDwellMs|solveChallenge/.test(text),
              title: '增强 Android 原生 WebView 静默挑战与驻留控制',
              description:
                '为原生 \`NativeBrowserPlugin.solveChallenge\` 新增 \`silentOnly\` 无弹窗静默模式与 \`minDwellMs\` 最短页面驻留时间参数，支持后台脚本执行与 Cookie 自动回写。',
            },
            {
              key: 'changelog_workflow_upgrade',
              cat: 'android',
              test: (text, file) => /build-apk\\.yml$|cloudstream\\.ts$/.test(file) && /NODE_CHANGELOG|两次推送变更摘要|分类/.test(text),
              title: '升级 Release 更新日志自动分类与详情生成',
              description:
                '改进 GitHub Actions 打包发布工作流的 Changelog 生成器，自动对比两次推送间的代码差异并按类别编号输出结构化中文功能说明与变更明细。',
            },
          ];

          const allAddedTestNames = [];
          const touchedTestFiles = [];

          for (const f of fileStats) {
            const hunkData = fileHunks.get(f.path);
            const addedLines = hunkData ? hunkData.added : [];
            const removedLines = hunkData ? hunkData.removed : [];
            const addedText = addedLines.join('\\n');

            if (/\\.test\\.[cm]?[jt]sx?$/i.test(f.path)) {
              touchedTestFiles.push(f);
              for (const line of addedLines) {
                const tm = line.trim().match(/^(?:test|it)\\s*\\(\\s*['"\`]([^'"\`]+)['"\`]/);
                if (tm) allAddedTestNames.push(tm[1]);
              }
              continue;
            }

            if (f.label === '新增') {
              const exportsList = extractExports(addedLines).slice(0, 5);
              const comments = extractComments(addedLines).slice(0, 2);
              const modDesc = describeModule(f.path);
              const cat = /^android-assets\\//.test(f.path)
                ? 'android'
                : /^src\\/components\\//.test(f.path)
                  ? 'ui'
                  : /\\.(?:md|txt)$/i.test(f.path)
                    ? 'docs'
                    : 'feat';
              const descParts = [];
              if (comments.length > 0) descParts.push(comments.join('；'));
              if (exportsList.length > 0) descParts.push(\`提供 \${exportsList.map((s) => \`\\\`\${s}\\\`\`).join('、')} 等核心能力\`);
              descParts.push(\`文件位于 \\\`\${f.path}\\\`（新增 \${f.add ?? addedLines.length} 行）\`);
              addEntry(cat, \`新增\${modDesc}\`, \`\${descParts.join('，')}。\`, \`new_\${f.path}\`);
              // Still run high-precision detectors on new file content in case it introduces named feature
            }

            if (f.label === '删除') {
              addEntry('refactor', \`移除冗余文件 \\\`\${path.basename(f.path)}\\\`\`, \`清理不再使用的文件 \\\`\${f.path}\\\`，精简代码结构。\`, \`del_\${f.path}\`);
              continue;
            }

            let matchedAnySignal = false;
            for (const det of signalDetectors) {
              if (det.test(addedText, f.path)) {
                matchedAnySignal = true;
                addEntry(det.cat, det.title, det.description, det.key);
              }
            }

            // Fallback per-file summary when no high-level signal matched and edit is meaningful
            const changeLines = (f.add || 0) + (f.del || 0);
            if (!matchedAnySignal && f.label === '修改' && changeLines >= 6) {
              const modDesc = describeModule(f.path);
              const exportsList = extractExports(addedLines).slice(0, 4);
              const comments = extractComments(addedLines).slice(0, 2);
              const uiLabels = /^src\\/(?:components|App\\.tsx)/.test(f.path) ? extractChineseUiLabels(addedLines) : [];
              const cat = classifyText(\`\${comments.join(' ')} \${addedText.slice(0, 600)}\`, [f.path]);
              const detailBits = [];
              if (comments.length > 0) detailBits.push(comments[0]);
              if (exportsList.length > 0) detailBits.push(\`新增/调整接口 \${exportsList.map((s) => \`\\\`\${s}\\\`\`).join('、')}\`);
              if (uiLabels.length > 0) detailBits.push(\`界面文案包含「\${uiLabels.slice(0, 3).join('」「')}」\`);
              const desc =
                detailBits.length > 0
                  ? \`\${detailBits.join('；')}（改动 \\\`\${f.path}\\\`，+\${f.add ?? 0}/-\${f.del ?? 0} 行）。\`
                  : \`调整「\${modDesc}」内部逻辑与处理流程（改动 \\\`\${f.path}\\\`，+\${f.add ?? 0}/-\${f.del ?? 0} 行）。\`;
              const actionWord = cat === 'fix' ? '修复与调整' : cat === 'perf' ? '优化' : cat === 'ui' ? '界面交互更新' : '逻辑完善';
              addEntry(cat, \`\${modDesc}\${actionWord}\`, desc, \`mod_\${f.path}\`);
            }
          }

          if (allAddedTestNames.length > 0 || touchedTestFiles.length > 0) {
            const testCountText = allAddedTestNames.length > 0 ? \`新增 \${allAddedTestNames.length} 项测试用例\` : \`更新 \${touchedTestFiles.length} 个测试文件\`;
            const sampleTests = allAddedTestNames.slice(0, 4).map((t) => \`\\\`\${t}\\\`\`).join('、');
            const desc = sampleTests
              ? \`覆盖 \${sampleTests}\${allAddedTestNames.length > 4 ? \` 等 \${allAddedTestNames.length} 个场景\` : ''}，验证核心提取、绕过与边界条件正确性。\`
              : \`同步完善 \${touchedTestFiles.map((t) => \`\\\`\${t.path}\\\`\`).join('、')} 中的断言与回归用例。\`;
            addEntry('test', \`补充自动化回归测试（\${testCountText}）\`, desc, 'auto_tests');
          }

          // Optional Gemini AI polish when GEMINI_API_KEY secret is provided in GitHub repo settings
          async function maybePolishWithGemini() {
            if (!geminiApiKey || typeof fetch !== 'function') return null;
            if (commits.length === 0 && fileStats.length === 0) return null;
            const digest = {
              range: rangeLabel,
              commits: commits.slice(0, 15).map((c) => ({
                sha: c.shortHash,
                subject: c.subject,
                body: c.bodyLines.slice(0, 5),
                files: c.files.slice(0, 8),
              })),
              files: fileStats.slice(0, 25).map((f) => ({
                path: f.path,
                status: f.label,
                add: f.add,
                del: f.del,
                snippets: (fileHunks.get(f.path)?.added || []).slice(0, 25).join('\\n').slice(0, 700),
              })),
              baselineCategories: categories
                .filter((c) => c.items.length > 0)
                .map((c) => ({
                  key: c.key,
                  title: c.title,
                  items: c.items.map((it) => ({ title: it.title, description: it.description })),
                })),
            };
            const prompt = [
              '你是资深软件发布工程师。请根据以下两次 Git 推送间的代码差异与提交信息，整理一份清晰、准确、简洁的中文 Release Changelog。',
              '要求：',
              '1. 严格按以下准确类别分组（只保留有实际改动的类别）：feat(✨ 新增功能)、perf(⚡ 性能与体验优化)、fix(🐛 Bug 修复)、ui(🎨 界面与交互改进)、security(🔒 安全与风控兼容)、android(🤖 Android 原生与构建打包)、refactor(♻️ 重构与架构整理)、test(🧪 自动化测试)、docs(📝 文档与工程配置)。',
              '2. 每个类别下的条目必须有简明准确的中文标题（如“纯 HTTP 优先绕过与后台静默预热”“修复多段 Cookie 拼接截断问题”），并附 1~2 句简练清晰的描述说明改动内容与效果。',
              '3. 不要遗漏重要改动，也不要编造输入数据中没有的改动。',
              '4. 仅返回合法 JSON：{"overview":"一句话版本核心总结","categories":[{"key":"feat","items":[{"title":"...","description":"..."}]}]}',
              '',
              JSON.stringify(digest),
            ].join('\\n');

            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 15000);
            try {
              const resp = await fetch(
                \`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=\${encodeURIComponent(geminiApiKey)}\`,
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  signal: ac.signal,
                  body: JSON.stringify({
                    contents: [{ role: 'user', parts: [{ text: prompt }] }],
                    generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
                  }),
                }
              );
              if (!resp.ok) return null;
              const data = await resp.json();
              const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
              const parsed = JSON.parse(rawText);
              if (!parsed || !Array.isArray(parsed.categories) || parsed.categories.length === 0) return null;
              return parsed;
            } catch {
              return null;
            } finally {
              clearTimeout(timer);
            }
          }

          (async () => {
            const moduleBuckets = [
              { title: '核心逻辑与解密', match: (p) => /^src\\/lib\\//.test(p) && !/\\.test\\./.test(p), items: [] },
              { title: '界面与交互', match: (p) => /^src\\/components\\//.test(p) || p === 'src/App.tsx', items: [] },
              { title: '类型定义', match: (p) => /^src\\/types\\//.test(p), items: [] },
              { title: '后端与接口', match: (p) => /^server\\.|^api\\//.test(p), items: [] },
              { title: 'Android 原生与资源', match: (p) => /^android-assets\\//.test(p), items: [] },
              { title: '构建与工作流', match: (p) => /^\\.github\\/|package\\.json|vite\\.config|capacitor\\.config/.test(p), items: [] },
              { title: '测试文件', match: (p) => /\\.test\\.[cm]?[jt]sx?$/.test(p), items: [] },
              { title: '其它文件', match: () => true, items: [] },
            ];
            for (const f of fileStats) {
              const bucket = moduleBuckets.find((b) => b.match(f.path));
              if (bucket) bucket.items.push(f);
            }

            const polished = await maybePolishWithGemini();
            let finalCategories = categories.filter((c) => c.items.length > 0);
            let overviewLine = '';
            if (polished) {
              const mapped = [];
              for (const pc of polished.categories) {
                const def = catMap[pc.key];
                if (!def || !Array.isArray(pc.items) || pc.items.length === 0) continue;
                const cleanItems = pc.items
                  .filter((it) => it && typeof it.title === 'string' && it.title.trim())
                  .map((it) => ({
                    title: it.title.trim(),
                    description: typeof it.description === 'string' ? it.description.trim() : '',
                  }));
                if (cleanItems.length > 0) mapped.push({ key: def.key, title: def.title, items: cleanItems });
              }
              if (mapped.length > 0) {
                finalCategories = mapped;
                if (typeof polished.overview === 'string' && polished.overview.trim()) {
                  overviewLine = polished.overview.trim();
                }
              }
            }

            // Collect APK file hashes
            const apkDir = 'android/app/build/outputs/apk';
            const apkFiles = [];
            const walkApks = (dir) => {
              if (!fs.existsSync(dir)) return;
              for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) walkApks(full);
                else if (entry.isFile() && entry.name.endsWith('.apk')) apkFiles.push(full);
              }
            };
            walkApks(apkDir);
            apkFiles.sort();

            const shaMap = new Map();
            if (fs.existsSync('SHA256SUMS.txt')) {
              for (const line of fs.readFileSync('SHA256SUMS.txt', 'utf8').split(/\\r?\\n/)) {
                const m = line.match(/^([a-f0-9]+)\\s+(.+)$/i);
                if (m) shaMap.set(m[2].trim(), m[1].trim());
              }
            }

            const lines = [];
            lines.push(\`## 云流源工坊 \${releaseTag}\`);
            lines.push('');
            if (customNotes) {
              lines.push('### 发布说明');
              lines.push(customNotes);
              lines.push('');
            }
            lines.push('### 构建信息');
            lines.push('| 项目 | 内容 |');
            lines.push('| --- | --- |');
            lines.push(\`| 版本号 | \\\`\${versionName}\\\` (versionCode: \\\`\${versionCode}\\\`) |\`);
            lines.push(\`| 签名方式 | \${signMode} |\`);
            lines.push(\`| 签名证书 SHA-256 | \\\`\${certSha}\\\` |\`);
            lines.push(\`| 提交 Commit | [\\\`\${shortSha}\\\`](\${repoUrl}/commit/\${headSha}) |\`);
            lines.push(\`| 触发分支 / 标签 | \\\`\${refName}\\\` (\${eventName}) |\`);
            lines.push(\`| 构建时间 | \${buildTimeUtc} |\`);
            lines.push('');
            if (!usedSecret) {
              lines.push('> **提示**：当前未配置 \`ANDROID_KEYSTORE_BASE64\` 等 4 项签名 Secrets。不同标签或超过 7 天缓存失效后证书会变化，导致覆盖安装提示「应用未安装」。建议在应用内用手机本地生成 4 项 Secrets 后填入仓库设置。');
              lines.push('');
            }

            lines.push(\`### 更新日志 (\${rangeLabel})\`);
            lines.push(compareLine);
            lines.push(\`本次共 **\${commits.length} 个提交**，涉及 **\${fileStats.length} 个文件**（\\\`+\${totalAdd} / -\${totalDel}\\\` 行）\`);
            if (overviewLine) {
              lines.push('');
              lines.push(\`> \${overviewLine}\`);
            }
            lines.push('');

            if (finalCategories.length === 0) {
              lines.push('1. **例行构建与同步** —— 与上一版本相比主要为工程同步或触发构建验证。');
              lines.push('');
            } else {
              for (const cat of finalCategories) {
                lines.push(\`#### \${cat.title}\`);
                cat.items.forEach((item, idx) => {
                  if (item.description) {
                    lines.push(\`\${idx + 1}. **\${item.title}**\`);
                    lines.push(\`   \${item.description}\`);
                  } else {
                    lines.push(\`\${idx + 1}. **\${item.title}**\`);
                  }
                });
                lines.push('');
              }
            }

            if (fileStats.length > 0 || commits.length > 0) {
              lines.push('<details>');
              lines.push(\`<summary>查看涉及文件与原始提交明细（\${fileStats.length} 个文件 / \${commits.length} 个提交）</summary>\`);
              lines.push('');
              if (fileStats.length > 0) {
                lines.push('**变更文件（按模块）**');
                for (const b of moduleBuckets) {
                  if (b.items.length === 0) continue;
                  const shown = b.items.slice(0, 20).map((f) => {
                    const stat = f.add !== null && f.del !== null ? \`+\${f.add}/-\${f.del}\` : '二进制';
                    const tag = f.label !== '修改' ? \`\${f.label}, \` : '';
                    return \`\\\`\${f.path}\\\` (\${tag}\${stat})\`;
                  });
                  const rest = b.items.length > 20 ? \` 等其余 \${b.items.length - 20} 个文件\` : '';
                  lines.push(\`- **\${b.title}**（\${b.items.length} 个）：\${shown.join('、')}\${rest}\`);
                }
                lines.push('');
              }
              if (commits.length > 0) {
                lines.push('**原始提交记录**');
                for (const c of commits) {
                  lines.push(\`- \${c.subject} ([\\\`\${c.shortHash}\\\`](\${repoUrl}/commit/\${c.hash}) · \${c.author})\`);
                }
                lines.push('');
              }
              lines.push('</details>');
              lines.push('');
            }

            lines.push('### APK 文件与校验 (SHA-256)');
            for (const f of apkFiles) {
              const name = path.basename(f);
              const sizeMb = (fs.statSync(f).size / 1048576).toFixed(2);
              const sha = shaMap.get(name) || '未知';
              lines.push(\`- **\${name}** (\${sizeMb} MB)\`);
              lines.push(\`  - SHA-256: \\\`\${sha}\\\`\`);
            }
            lines.push('');
            lines.push('### 安装说明');
            lines.push('- 所有成品（APK、\`CHANGELOG.md\`、\`SHA256SUMS.txt\`）均直接发布在仓库 **Releases** 区域，可直接下载安装。');
            lines.push('- 对比两次 Release 的「签名证书 SHA-256」一致且 \`versionCode\` 更大时，即可直接覆盖安装保留数据；若提示「应用未安装」，通常是签名不一致或分身/旧版本残留，先备份并卸载旧版再安装即可。');
            lines.push('- 所有 APK 均已通过 v1/v2/v3 签名、4KB/页对齐与 \`apksigner verify\` 校验。');

            const content = lines.join('\\n') + '\\n';
            fs.writeFileSync('release-notes.md', content, 'utf8');
            fs.writeFileSync('CHANGELOG.md', content, 'utf8');
            if (process.env.GITHUB_STEP_SUMMARY) {
              fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, content, 'utf8');
            }
            console.log(\`Generated detailed categorized CHANGELOG.md (\${finalCategories.length} categories, \${commits.length} commits, \${fileStats.length} files).\`);
          })().catch((err) => {
            console.error(err);
            process.exit(1);
          });
          NODE_CHANGELOG

      - name: Publish GitHub Release
        if: \${{ github.event_name != 'workflow_dispatch' || inputs.publish_release != false }}
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
          set -euo pipefail
          TAG="\${RELEASE_TAG}"
          RELEASE_URL="\${GITHUB_SERVER_URL}/\${GITHUB_REPOSITORY}/releases/tag/\${TAG}"
          mapfile -t RELEASE_ASSETS < <(find android/app/build/outputs/apk -name "*.apk" -type f | sort)
          if [ \${#RELEASE_ASSETS[@]} -eq 0 ]; then
            echo "Error: No APK files found to publish."
            exit 1
          fi
          RELEASE_ASSETS+=("CHANGELOG.md" "SHA256SUMS.txt")
          if gh release view "$TAG" >/dev/null 2>&1; then
            echo "Release \${TAG} 已存在，更新说明并覆盖上传 APK 与 CHANGELOG..."
            if ! (gh release upload "$TAG" "\${RELEASE_ASSETS[@]}" --clobber && gh release edit "$TAG" --title "云流源工坊 \${TAG}" --notes-file release-notes.md --latest); then
              echo "::error::发布 GitHub Release 失败，请检查仓库 Settings → Actions → General → Workflow permissions 是否选为 Read and write permissions。"
              exit 1
            fi
          else
            echo "创建并发布新 Release \${TAG}..."
            if ! gh release create "$TAG" "\${RELEASE_ASSETS[@]}" \\
              --target "$GITHUB_SHA" \\
              --title "云流源工坊 \${TAG}" \\
              --notes-file release-notes.md \\
              --latest; then
              echo "::error::创建 GitHub Release 失败，请检查仓库 Settings → Actions → General → Workflow permissions 是否选为 Read and write permissions。"
              exit 1
            fi
          fi
          echo "已发布到 Releases 区域: \${RELEASE_URL}"
          echo "" >> "$GITHUB_STEP_SUMMARY"
          echo "### Release 下载地址" >> "$GITHUB_STEP_SUMMARY"
          echo "- [云流源工坊 \${TAG}](\${RELEASE_URL})" >> "$GITHUB_STEP_SUMMARY"
`;
}

/**
 * Validates generated CloudStream `repo.json` and `plugins.json` against
 * CloudStream 3 repository specifications.
 */
export function validateCloudStreamRepo(
  config: RepoConfig,
  sites: ExtractedSiteProfile[],
  repoJson: CloudStreamRepoJson,
  pluginsJson: CloudStreamPluginEntry[]
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (!repoJson.name.trim()) {
    issues.push({ severity: 'error', field: 'repo.name', message: '仓库名称不能为空' });
  }
  if (repoJson.manifestVersion !== 1) {
    issues.push({
      severity: 'error',
      field: 'repo.manifestVersion',
      message: 'CloudStream 要求 manifestVersion 必须为 1',
    });
  }
  if (repoJson.pluginLists.length === 0) {
    issues.push({
      severity: 'error',
      field: 'repo.pluginLists',
      message: 'pluginLists 必须包含至少一个指向 plugins.json 的 HTTPS 链接',
    });
  } else {
    for (const listUrl of repoJson.pluginLists) {
      if (!/^https?:\/\//i.test(listUrl)) {
        issues.push({
          severity: 'error',
          field: 'repo.pluginLists',
          message: `无效的 plugins.json 地址：${listUrl}`,
        });
      }
    }
  }

  const enabledSites = sites.filter((s) => s.enabled);
  if (enabledSites.length === 0) {
    issues.push({
      severity: 'error',
      field: 'plugins',
      message: '当前没有已启用的视频站点，请至少提取并启用一个站点',
    });
  }

  const seenNames = new Set<string>();
  for (const plugin of pluginsJson) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(plugin.internalName)) {
      issues.push({
        severity: 'error',
        field: `plugins.${plugin.name}.internalName`,
        message: `internalName "${plugin.internalName}" 必须为英文字母开头的标识符`,
      });
    }
    if (seenNames.has(plugin.internalName)) {
      issues.push({
        severity: 'error',
        field: `plugins.${plugin.name}.internalName`,
        message: `存在重复的 internalName：${plugin.internalName}`,
      });
    }
    seenNames.add(plugin.internalName);

    if (plugin.tvTypes.length === 0) {
      issues.push({
        severity: 'warning',
        field: `plugins.${plugin.name}.tvTypes`,
        message: `${plugin.name} 未选择影视分类 (tvTypes)`,
      });
    }
    if (!plugin.url.endsWith('.cs3')) {
      issues.push({
        severity: 'warning',
        field: `plugins.${plugin.name}.url`,
        message: `${plugin.name} 的插件包地址未以 .cs3 结尾`,
      });
    }
  }

  if (
    !config.baseRawUrl.trim() ||
    config.baseRawUrl.includes('example.com') ||
    config.baseRawUrl.includes('your-username')
  ) {
    issues.push({
      severity: 'error',
      field: 'config.baseRawUrl',
      message:
        '当前 repo.json / plugins.json 仍是示例占位地址 (your-username)，直接导入 CloudStream 必然失效。请先前往“GitHub 同步”一键创建公开库并同步，或手动填入真实的 HTTPS 目录地址。',
    });
  }

  if (pluginsJson.length > 0) {
    issues.push({
      severity: 'warning',
      field: 'plugins.cs3',
      message:
        'CloudStream 安卓版只能执行已编译的 .cs3 插件包（不能直接解析 sources.json 或 .kt 源码）。同步 repo.json 与 plugins.json 后，还需在基于 CloudStream Gradle 模板的仓库中编译产出对应 .cs3 文件才能在客户端点击安装播放。',
    });
  }

  return issues;
}

/**
 * Generates CloudStream's Android 1-click deep link URI (`cloudstreamrepo://`).
 */
export function buildCloudStreamDeepLink(repoJsonUrl: string): string {
  const cleaned = repoJsonUrl.trim();
  if (!cleaned) return '';
  return `cloudstreamrepo://${cleaned}`;
}
