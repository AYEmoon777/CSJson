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
 * with the extracted CSS selectors, categories, and stream parsing logic.
 */
export function generateKotlinProvider(site: ExtractedSiteProfile, config: RepoConfig): string {
  const className = sanitizeInternalName(site.internalName || site.name, 'CustomProvider');
  const pkgSlug = className.toLowerCase();
  const tvTypeSet = (site.tvTypes.length > 0 ? site.tvTypes : ['Movie', 'TvSeries'])
    .map((t) => `TvType.${t}`)
    .join(', ');

  const mainPageEntries = (
    site.categories.length > 0
      ? site.categories
      : [{ name: '最新推荐', path: '/', tvType: 'Movie' as const }]
  )
    .map((cat) => `        "${escapeKt(cat.path)}" to "${escapeKt(cat.name)}"`)
    .join(',\n');

  const posterExtractExpr =
    site.selectors.posterAttr && site.selectors.posterAttr !== 'src'
      ? `posterEl?.attr("${escapeKt(site.selectors.posterAttr)}")?.ifBlank { posterEl.attr("data-src") }?.ifBlank { posterEl.attr("data-lazy-src") }?.ifBlank { posterEl.attr("src") }`
      : `posterEl?.attr("src")?.ifBlank { posterEl.attr("data-original") }?.ifBlank { posterEl.attr("data-src") }`;

  const apiEndpointKt = escapeKt(site.apiEndpoint || '');
  const isMacCms = /maccms|苹果/i.test(site.cmsType) || apiEndpointKt.includes('api.php/provide/vod');
  const escapedSearchTemplate = escapeKt(site.searchUrlTemplate || '/search?q={query}');
  const prefersShortVodDetail = site.sampleItems.some((item) => /\/voddetail\/\d+/i.test(item.url));
  const detailPathTemplateKt = prefersShortVodDetail
    ? '/voddetail/$vodId.html'
    : '/index.php/vod/detail/id/$vodId.html';
  const defaultTvType = site.tvTypes[0] || 'Movie';

  return `package com.cloudstream.custom.${pkgSlug}

import android.util.Base64
import com.lagradost.cloudstream3.*
import com.lagradost.cloudstream3.network.WebViewResolver
import com.lagradost.cloudstream3.utils.*
import org.json.JSONArray
import org.json.JSONObject
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element
import java.net.URLDecoder
import java.net.URLEncoder

/**
 * Auto-generated CloudStream 3 MainAPI Provider (Multi-Stage Resilient Resolver)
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
    override val hasQuickSearch = false
    override val supportedTypes = setOf(${tvTypeSet})

    private val defaultHeaders = mapOf(
        "User-Agent" to "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
        "Accept-Language" to "zh-CN,zh;q=0.9,en;q=0.8",
        "Referer" to "\$mainUrl/"
    )

    private val ajaxHeaders = defaultHeaders + mapOf(
        "X-Requested-With" to "XMLHttpRequest",
        "Accept" to "application/json, text/javascript, */*; q=0.01"
    )

    private val cardFallbackSelectors = listOf(
        "${escapeKt(site.selectors.listItem)}",
        ".module-card-item",
        ".module-item",
        ".stui-vodlist__media li",
        ".stui-vodlist__box",
        ".myui-vodlist__media li",
        ".myui-vodlist__box",
        ".vodlist_item",
        ".fed-list-item",
        ".search-item",
        ".result-item",
        ".search-list li",
        "article.item",
        ".ml-item",
        ".flw-item",
        ".video-item",
        ".movie-card"
    ).distinct()

    private val searchCardSelectors = listOf(
        ".module-card-item",
        ".search-item",
        ".result-item",
        ".search-list li",
        ".search-result",
        ".stui-vodlist__media li",
        ".myui-vodlist__media li",
        ".fed-list-item",
        ".vodlist_item",
        "article.item",
        ".ml-item",
        ".flw-item",
        "${escapeKt(site.selectors.listItem)}",
        ".module-item",
        ".stui-vodlist__box",
        ".myui-vodlist__box",
        ".video-item",
        ".movie-card"
    ).distinct()

    private val episodeFallbackSelectors = listOf(
        "${escapeKt(site.selectors.episodeItem)}",
        ".module-play-list-link",
        ".stui-content__playlist a",
        ".myui-content__list a",
        ".episodios a",
        ".episode-list a",
        ".ep-list a",
        ".play-list a",
        "a[href*=\\"/play/\\"]",
        "a[href*=\\"/watch/\\"]"
    ).distinct()

    override val mainPage = mainPageOf(
${mainPageEntries}
    )

    private fun extractCardsFromDocument(
        document: Document,
        preferSearchSelectors: Boolean = false
    ): List<SearchResponse> {
        val selectors = if (preferSearchSelectors) searchCardSelectors else cardFallbackSelectors
        for (selector in selectors) {
            if (selector.isBlank()) continue
            val elements = try {
                document.select(selector)
            } catch (_: Throwable) {
                continue
            }
            if (elements.isEmpty()) continue
            val mapped = elements.mapNotNull { it.toSearchResult() }
            if (mapped.isNotEmpty()) {
                return mapped.distinctBy { it.url.trimEnd('/') }
            }
        }
        return emptyList()
    }

    private fun extractVideoLinksFallback(document: Document): List<SearchResponse> {
        val detailPathRegex = Regex("""/(?:voddetail|vod/detail|detail|vodplay|play|watch|movie|film|tv|series|drama|anime|bangumi|video)/""", RegexOption.IGNORE_CASE)
        val noisePathRegex = Regex("""/(?:login|signin|signup|register|logout|history|download|app|search|vodsearch|vodtype|vodshow|category|cat|genre|tag|user|member|about|contact|privacy|terms)(?:/|\\?|\\.|$)""", RegexOption.IGNORE_CASE)
        val results = mutableListOf<SearchResponse>()
        val seen = mutableSetOf<String>()

        for (el in document.select("a[href]")) {
            if (results.size >= 30) break
            if (el.closest("header, nav, footer") != null) continue
            val rawHref = el.attr("href").trim()
            if (rawHref.isBlank() || rawHref.startsWith("#") || rawHref.startsWith("javascript:", ignoreCase = true)) continue
            if (!detailPathRegex.containsMatchIn(rawHref) || noisePathRegex.containsMatchIn(rawHref)) continue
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
                .firstOrNull { it.length in 2..120 }
                ?: continue
            seen.add(normKey)
            val posterUrl = fixUrlNull(
                imgEl?.attr("data-original")
                    ?.ifBlank { imgEl.attr("data-src") }
                    ?.ifBlank { imgEl.attr("data-lazy-src") }
                    ?.ifBlank { imgEl.attr("src") }
            )
            results.add(
                newMovieSearchResponse(title, fullUrl, TvType.${defaultTvType}) {
                    this.posterUrl = posterUrl
                }
            )
        }
        return results
    }

    private fun buildSearchUrl(template: String, rawQuery: String): String {
        val encodedQuery = URLEncoder.encode(rawQuery, "UTF-8")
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
        return text.lowercase().replace(Regex("""[\\s\\p{Punct}：:，,。！!？?·•—–_\\-()（）【】\\[\\]'"]+"""), "")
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
        if (tokens.size >= 2 && tokens.all { tLower.contains(it) }) return true
        return false
    }

    private fun rankSearchResults(items: List<SearchResponse>, rawQuery: String): List<SearchResponse> {
        val deduped = items.distinctBy { it.url.trimEnd('/') }
        val (matched, others) = deduped.partition { matchesQuery(it.name, rawQuery) }
        return matched + others
    }

    private fun buildMacCmsDetailUrl(vodId: String): String {
        return "\$mainUrl${detailPathTemplateKt}"
    }

    private fun inferTvTypeFromHint(hint: String): TvType {
        val lower = hint.lowercase()
        return when {
            lower.contains("动漫") || lower.contains("番") || lower.contains("anime") -> TvType.Anime
            lower.contains("纪录") || lower.contains("documentary") -> TvType.Documentary
            lower.contains("少儿") || lower.contains("卡通") || lower.contains("cartoon") -> TvType.Cartoon
            lower.contains("剧") || lower.contains("综艺") || lower.contains("series") || lower.contains("tv") -> TvType.TvSeries
            else -> TvType.${defaultTvType}
        }
    }

    private fun parseJsonObjectToSearchResponse(obj: JSONObject): SearchResponse? {
        val vodId = obj.optString("vod_id", "").ifBlank { obj.optString("id", "") }.trim()
        val titleObj = obj.optJSONObject("title")
        val rawTitle = sequenceOf(
            obj.optString("vod_name", ""),
            titleObj?.optString("rendered", ""),
            obj.optString("title", ""),
            obj.optString("name", ""),
            obj.optString("videoName", "")
        )
            .mapNotNull { it?.replace(Regex("<[^>]+>"), "")?.replace(Regex("""\\s+"""), " ")?.trim() }
            .firstOrNull { it.isNotEmpty() && it.length <= 120 }
            ?: return null

        val rawUrl = sequenceOf(
            obj.optString("url", ""),
            obj.optString("link", ""),
            obj.optString("href", ""),
            obj.optString("detailUrl", "")
        )
            .map { it.trim() }
            .firstOrNull { it.isNotEmpty() && !it.startsWith("javascript:", ignoreCase = true) }

        val finalUrl = when {
            !rawUrl.isNullOrBlank() -> fixUrl(rawUrl)
            vodId.isNotBlank() -> buildMacCmsDetailUrl(vodId)
            else -> return null
        }

        val embeddedPic = obj.optJSONObject("_embedded")
            ?.optJSONArray("wp:featuredmedia")
            ?.optJSONObject(0)
            ?.optString("source_url", "")
        val posterRaw = sequenceOf(
            obj.optString("vod_pic", ""),
            obj.optString("pic", ""),
            obj.optString("poster", ""),
            obj.optString("cover", ""),
            obj.optString("image", ""),
            obj.optString("thumb", ""),
            embeddedPic ?: ""
        ).firstOrNull { it.isNotBlank() }

        val typeHint = obj.optString("type_name", "").ifBlank { obj.optString("@type", "") }
        val tvType = inferTvTypeFromHint(typeHint)
        return newMovieSearchResponse(rawTitle, finalUrl, tvType) {
            this.posterUrl = fixUrlNull(posterRaw)
        }
    }

    private fun parseJsonSearchResults(rawText: String): List<SearchResponse> {
        val trimmed = rawText.trim()
        if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return emptyList()
        val results = mutableListOf<SearchResponse>()
        fun collectFromArray(arr: JSONArray?) {
            if (arr == null) return
            for (i in 0 until arr.length().coerceAtMost(40)) {
                val obj = arr.optJSONObject(i) ?: continue
                parseJsonObjectToSearchResponse(obj)?.let { results.add(it) }
            }
        }
        return try {
            if (trimmed.startsWith("[")) {
                collectFromArray(JSONArray(trimmed))
            } else {
                val root = JSONObject(trimmed)
                collectFromArray(root.optJSONArray("list"))
                collectFromArray(root.optJSONArray("data"))
                collectFromArray(root.optJSONArray("results"))
                collectFromArray(root.optJSONArray("items"))
                root.optJSONObject("data")?.let { nested ->
                    collectFromArray(nested.optJSONArray("list"))
                    collectFromArray(nested.optJSONArray("items"))
                    collectFromArray(nested.optJSONArray("results"))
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

    override suspend fun getMainPage(page: Int, request: MainPageRequest): HomePageResponse {
        val baseUrl = when {
            request.data.startsWith("http") -> request.data
            request.data.startsWith("/") -> "\$mainUrl\${request.data}"
            else -> "\$mainUrl/\${request.data}"
        }
        val url = if (page <= 1) {
            baseUrl
        } else {
            val sep = if (baseUrl.contains("?")) "&" else "?"
            "\$baseUrl\${sep}page=\$page"
        }
        val items = try {
            val response = app.get(url, headers = defaultHeaders)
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
        val linkEl = selectFirst("a[href*=\\"/voddetail/\\"], a[href*=\\"/vod/detail/\\"], a[href*=\\"/detail/\\"], a[href*=\\"/vodplay/\\"], a[href*=\\"/play/\\"], a[href*=\\"/watch/\\"], a[href*=\\"/movie/\\"], a[href*=\\"/video/\\"]")
            ?: if (tagName().equals("a", ignoreCase = true) && hasAttr("href")) {
                this
            } else {
                selectFirst("${escapeKt(site.selectors.link)}") ?: selectFirst("a[href]")
            }
            ?: return null

        val rawHref = linkEl.attr("href").trim()
        if (rawHref.isBlank() || rawHref.startsWith("#") || rawHref.startsWith("javascript:", ignoreCase = true)) {
            return null
        }
        val href = fixUrl(rawHref)

        val title = sequenceOf(
            selectFirst("${escapeKt(site.selectors.title)}")?.attr("title"),
            selectFirst("${escapeKt(site.selectors.title)}")?.text(),
            linkEl.attr("title"),
            selectFirst("img")?.attr("alt"),
            selectFirst("h1, h2, h3, h4, .title, .name, .module-card-item-title")?.text(),
            linkEl.text()
        )
            .mapNotNull { it?.replace(Regex("""\\s+"""), " ")?.trim() }
            .firstOrNull { it.isNotEmpty() && it.length <= 120 }
            ?: return null

        val posterEl = selectFirst("${escapeKt(site.selectors.poster)}") ?: selectFirst("img")
        val posterUrl = fixUrlNull(${posterExtractExpr})

        return newMovieSearchResponse(title, href, TvType.${defaultTvType}) {
            this.posterUrl = posterUrl
        }
    }

    private suspend fun trySearchMacCmsSuggest(encodedQuery: String): List<SearchResponse> {
        val url = "\$mainUrl/index.php/ajax/suggest?mid=1&wd=\$encodedQuery&limit=20"
        return try {
            val text = app.get(url, headers = ajaxHeaders).text.trim()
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
        val apiUrl = when {
            apiBase.startsWith("http") -> "\$apiBase?ac=videolist&wd=\$encodedQuery"
            apiBase.startsWith("/") -> "\$mainUrl\$apiBase?ac=videolist&wd=\$encodedQuery"
            else -> "\$mainUrl/\$apiBase?ac=videolist&wd=\$encodedQuery"
        }
        return try {
            val text = app.get(apiUrl, headers = ajaxHeaders).text.trim()
            parseJsonSearchResults(text)
        } catch (_: Throwable) {
            emptyList()
        }
    }

    private suspend fun trySearchWordPressJson(encodedQuery: String): List<SearchResponse> {
        val urls = listOf(
            "\$mainUrl/wp-json/wp/v2/posts?search=\$encodedQuery&per_page=20&_embed=1",
            "\$mainUrl/wp-json/wp/v2/search?search=\$encodedQuery&per_page=20"
        )
        for (apiUrl in urls) {
            try {
                val text = app.get(apiUrl, headers = ajaxHeaders).text.trim()
                val hits = parseJsonSearchResults(text)
                if (hits.isNotEmpty()) return hits
            } catch (_: Throwable) {
                // continue
            }
        }
        return emptyList()
    }

    private suspend fun tryPostSearch(rawQuery: String): List<SearchResponse> {
        val postEndpoints = listOf(
            "\$mainUrl/index.php/vod/search.html",
            "\$mainUrl/search.php",
            "\$mainUrl/search"
        )
        for (endpoint in postEndpoints) {
            try {
                val response = app.post(
                    endpoint,
                    headers = defaultHeaders,
                    data = mapOf(
                        "wd" to rawQuery,
                        "searchword" to rawQuery,
                        "keyword" to rawQuery,
                        "q" to rawQuery
                    )
                )
                val rawText = response.text.trim()
                val items = if (rawText.startsWith("{") || rawText.startsWith("[")) {
                    parseJsonSearchResults(rawText)
                } else {
                    extractCardsFromDocument(response.document, true)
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

    override suspend fun search(query: String): List<SearchResponse> {
        val trimmed = query.trim()
        if (trimmed.isBlank()) return emptyList()
        val encoded = URLEncoder.encode(trimmed, "UTF-8")
        var fallbackResults: List<SearchResponse> = emptyList()

        // Stage 0: For MacCMS / JSON API sources, prefer fast structured JSON search first
        ${
          isMacCms
            ? `val primaryJsonHits = trySearchMacCmsJson(encoded)
        if (primaryJsonHits.isNotEmpty()) {
            val ranked = rankSearchResults(primaryJsonHits, trimmed)
            if (ranked.any { matchesQuery(it.name, trimmed) }) return ranked
            fallbackResults = ranked
        }
        val primarySuggestHits = trySearchMacCmsSuggest(encoded)
        if (primarySuggestHits.isNotEmpty()) {
            val ranked = rankSearchResults(primarySuggestHits, trimmed)
            if (ranked.any { matchesQuery(it.name, trimmed) }) return ranked
            if (fallbackResults.isEmpty()) fallbackResults = ranked
        }`
            : `// HTML-first site; JSON APIs run as resilient fallback below.`
        }

        // Stage 1: Try primary extracted search URL template + common Chinese/English CMS search endpoints
        val candidateTemplates = listOf(
            "${escapedSearchTemplate}",
            "/index.php/vod/search.html?wd={query}",
            "/vodsearch/{query}-------------.html",
            "/vodsearch/-------------.html?wd={query}",
            "/index.php/vod/search/wd/{query}.html",
            "/search.php?searchword={query}",
            "/search?q={query}",
            "/search?keyword={query}",
            "/search?wd={query}",
            "/search/{query}",
            "/?s={query}"
        )
            .filterNot { it.contains("api.php/provide/vod") }
            .distinct()

        for (template in candidateTemplates) {
            val searchUrl = buildSearchUrl(template, trimmed)
            try {
                val response = app.get(searchUrl, headers = defaultHeaders)
                val rawText = response.text.trim()
                val items = if (rawText.startsWith("{") || rawText.startsWith("[")) {
                    parseJsonSearchResults(rawText)
                } else {
                    val doc = response.document
                    extractCardsFromDocument(doc, true)
                        .ifEmpty { extractEmbeddedJsonSearchResults(doc) }
                        .ifEmpty { extractVideoLinksFallback(doc) }
                }
                if (items.isNotEmpty()) {
                    val ranked = rankSearchResults(items, trimmed)
                    val hasDirectMatch = ranked.any { matchesQuery(it.name, trimmed) }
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

        // Stage 2: MacCMS Suggest + JSON API fallback (catches sites where HTML search is blocked or JS-only)
        ${
          isMacCms
            ? `// Already probed MacCMS JSON/Suggest in Stage 0.`
            : `val suggestHits = trySearchMacCmsSuggest(encoded)
        if (suggestHits.isNotEmpty()) {
            val ranked = rankSearchResults(suggestHits, trimmed)
            if (ranked.any { matchesQuery(it.name, trimmed) }) return ranked
            if (fallbackResults.isEmpty()) fallbackResults = ranked
        }
        val jsonHits = trySearchMacCmsJson(encoded)
        if (jsonHits.isNotEmpty()) {
            val ranked = rankSearchResults(jsonHits, trimmed)
            if (ranked.any { matchesQuery(it.name, trimmed) }) return ranked
            if (fallbackResults.isEmpty()) fallbackResults = ranked
        }`
        }

        // Stage 3: WordPress REST API search fallback
        val wpHits = trySearchWordPressJson(encoded)
        if (wpHits.isNotEmpty()) {
            val ranked = rankSearchResults(wpHits, trimmed)
            if (ranked.any { matchesQuery(it.name, trimmed) }) return ranked
            if (fallbackResults.isEmpty()) fallbackResults = ranked
        }

        // Stage 4: POST form search fallback
        val postHits = tryPostSearch(trimmed)
        if (postHits.isNotEmpty()) {
            if (postHits.any { matchesQuery(it.name, trimmed) }) return postHits
            if (fallbackResults.isEmpty()) fallbackResults = postHits
        }

        return fallbackResults
    }

    private suspend fun tryLoadFromMacCmsApi(url: String): LoadResponse? {
        val vodId = Regex("""/(?:vod/detail/id|voddetail)/(\\d+)""").find(url)?.groupValues?.getOrNull(1)
            ?: return null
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
            val text = app.get(apiUrl, headers = ajaxHeaders).text.trim()
            if (!text.startsWith("{")) return null
            val item = JSONObject(text).optJSONArray("list")?.optJSONObject(0) ?: return null
            val title = item.optString("vod_name", "").trim().ifBlank { return null }
            val poster = fixUrlNull(item.optString("vod_pic", "").trim().ifBlank { null })
            val plot = item.optString("vod_content", "").replace(Regex("<[^>]+>"), "").trim().ifBlank { null }
            val playUrlRaw = item.optString("vod_play_url", "")
            val episodes = mutableListOf<Episode>()
            playUrlRaw.split("\\u0024\\u0024\\u0024").forEach { group ->
                if (episodes.isNotEmpty()) return@forEach
                group.split("#").forEachIndexed { idx, part ->
                    val seg = part.split('$')
                    val epName = if (seg.size >= 2) seg[0].trim() else "第 \${idx + 1} 集"
                    val epUrl = (if (seg.size >= 2) seg[1] else seg[0]).trim()
                    if (epUrl.startsWith("http")) {
                        episodes.add(
                            newEpisode(epUrl) {
                                this.name = epName.ifBlank { "第 \${idx + 1} 集" }
                                this.episode = idx + 1
                            }
                        )
                    }
                }
            }
            if (episodes.size > 1) {
                newTvSeriesLoadResponse(title, url, TvType.TvSeries, episodes) {
                    this.posterUrl = poster
                    this.plot = plot
                }
            } else if (episodes.size == 1) {
                newMovieLoadResponse(title, url, TvType.Movie, episodes[0].data) {
                    this.posterUrl = poster
                    this.plot = plot
                }
            } else {
                null
            }
        } catch (_: Throwable) {
            null
        }
    }

    override suspend fun load(url: String): LoadResponse? {
        if (url.contains(".m3u8", ignoreCase = true) || url.contains(".mp4", ignoreCase = true)) {
            return newMovieLoadResponse(name, url, TvType.Movie, url)
        }
        val document = try {
            app.get(url, headers = defaultHeaders).document
        } catch (_: Throwable) {
            return tryLoadFromMacCmsApi(url)
        }
        val title = document.selectFirst("h1, .module-info-heading h1, .stui-content__detail h1, title")
            ?.text()?.trim()?.ifBlank { null }
            ?: return tryLoadFromMacCmsApi(url)
        val poster = fixUrlNull(
            document.selectFirst("meta[property=og:image]")?.attr("content")
                ?.ifBlank { document.selectFirst(".module-info-poster img, .stui-content__thumb img")?.attr("data-original") }
                ?.ifBlank { document.selectFirst(".module-info-poster img, .stui-content__thumb img")?.attr("src") }
        )
        val plot = document.selectFirst("meta[name=description]")?.attr("content")?.trim()

        var episodeElements = emptyList<Element>()
        for (sel in episodeFallbackSelectors) {
            if (sel.isBlank()) continue
            val found = try {
                document.select(sel).filter { el ->
                    val href = el.attr("href").trim()
                    href.isNotBlank() && !href.startsWith("#") && !href.startsWith("javascript:", ignoreCase = true)
                }
            } catch (_: Throwable) {
                emptyList()
            }
            if (found.isNotEmpty()) {
                episodeElements = found
                break
            }
        }

        if (episodeElements.isNotEmpty()) {
            val episodes = episodeElements.distinctBy { it.attr("href").trim() }.mapIndexed { index, el ->
                newEpisode(fixUrl(el.attr("href").trim())) {
                    this.name = el.text().trim().ifBlank { "第 \${index + 1} 集" }
                    this.episode = index + 1
                }
            }
            return newTvSeriesLoadResponse(title, url, TvType.TvSeries, episodes) {
                this.posterUrl = poster
                this.plot = plot
            }
        }

        // Fallback to MacCMS JSON detail API if HTML page had no episode links
        tryLoadFromMacCmsApi(url)?.let { return it }

        return newMovieLoadResponse(title, url, TvType.Movie, url) {
            this.posterUrl = poster
            this.plot = plot
        }
    }

    private suspend fun emitStream(
        streamUrl: String,
        refererUrl: String,
        label: String,
        callback: (ExtractorLink) -> Unit
    ) {
        val cleaned = streamUrl.replace("\\\\/", "/").trim()
        if (!cleaned.startsWith("http")) return
        val type = when {
            cleaned.contains(".m3u8", ignoreCase = true) -> ExtractorLinkType.M3U8
            cleaned.contains(".mpd", ignoreCase = true) -> ExtractorLinkType.DASH
            else -> ExtractorLinkType.VIDEO
        }
        callback.invoke(
            newExtractorLink(
                source = name,
                name = "\$name \$label",
                url = cleaned,
                type = type
            ) {
                this.referer = refererUrl
                this.headers = defaultHeaders
            }
        )
    }

    private fun tryDecodePlayerAaaa(html: String): String? {
        val match = Regex("""player_aaaa\\s*=\\s*(\\{[^;]+\\})""").find(html) ?: return null
        return try {
            val json = JSONObject(match.groupValues[1])
            val rawUrl = json.optString("url", "")
            val encrypt = json.optInt("encrypt", 0)
            when (encrypt) {
                1 -> URLDecoder.decode(rawUrl, "UTF-8")
                2 -> String(Base64.decode(rawUrl, Base64.DEFAULT), Charsets.UTF_8)
                        .let { URLDecoder.decode(it, "UTF-8") }
                else -> rawUrl
            }.takeIf { it.startsWith("http") }
        } catch (_: Throwable) {
            null
        }
    }

    override suspend fun loadLinks(
        data: String,
        isCasting: Boolean,
        subtitleCallback: (SubtitleFile) -> Unit,
        callback: (ExtractorLink) -> Unit
    ): Boolean {
        var found = false
        val response = app.get(data, headers = defaultHeaders)
        val html = response.text

        // Stage 1: MacCMS player_aaaa JSON (auto URL-decode & Base64-decode)
        tryDecodePlayerAaaa(html)?.let { decoded ->
            emitStream(decoded, data, "Auto", callback)
            found = true
        }

        // Stage 2: Direct HLS (.m3u8) / MP4 URL regex scan & HTML5 <video> tags
        if (!found) {
            val videoSrc = response.document.selectFirst("video source[src], video[src]")?.attr("src")
            if (!videoSrc.isNullOrBlank()) {
                emitStream(fixUrl(videoSrc), data, "Video", callback)
                found = true
            }
        }
        if (!found) {
            val mediaRegex = Regex("""https?:(?:\\/|/){2}[^"'\\s<>]+\\.(?:m3u8|mp4|mpd)(?:\\?[^"'\\s<>]*)?""")
            mediaRegex.findAll(html).take(3).forEach { m ->
                emitStream(m.value, data, "Direct", callback)
                found = true
            }
        }

        // Stage 3: Common JSON player config fields (playUrl / streamUrl / hls / file)
        if (!found) {
            val keyRegex = Regex("""["'](?:playUrl|streamUrl|hls|file|videoUrl)["']\\s*:\\s*["'](https?:[^"']+)["']""")
            keyRegex.find(html)?.groupValues?.getOrNull(1)?.let { jsonUrl ->
                emitStream(jsonUrl, data, "Config", callback)
                found = true
            }
        }

        // Stage 4: Nested iframe + built-in CloudStream extractors
        if (!found) {
            val iframeUrl = response.document
                .selectFirst("${escapeKt(site.selectors.playerIframe)}")
                ?.attr("src")
                ?.takeIf { it.isNotBlank() }
            if (iframeUrl != null) {
                found = loadExtractor(fixUrl(iframeUrl), data, subtitleCallback, callback) || found
            }
        }

        // Stage 5: Headless Android WebView sniffer (handles JS encryption, tokens & SPA players)
        if (!found) {
            val webViewResolver = WebViewResolver(
                interceptUrl = Regex("""https?://.*\\.(?:m3u8|mp4|mpd)(?:\\?.*)?"""),
                additionalUrls = listOf(Regex("""https?://.*playlist.*"""))
            )
            val resolved = app.get(data, headers = defaultHeaders, interceptor = webViewResolver).url
            if (resolved != data && resolved.startsWith("http")) {
                emitStream(resolved, data, "WebView", callback)
                found = true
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
export function generateRootSettingsGradle(): string {
  return `rootProject.name = "CloudstreamPlugins"

val disabled = listOf<String>()

File(rootDir, ".").eachDir { dir ->
    if (!disabled.contains(dir.name) && File(dir, "build.gradle.kts").exists()) {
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

permissions:
  contents: write

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v5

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

      - name: Install Android SDK 35 & Build Tools
        run: sdkmanager "platform-tools" "platforms;android-35" "build-tools;35.0.0"

      - name: Setup Gradle 8.12
        uses: gradle/actions/setup-gradle@v4
        with:
          gradle-version: '8.12'

      - name: Build .cs3 plugins and plugins.json
        run: |
          set -euo pipefail
          gradle make makePluginsJson --no-daemon --stacktrace
          mkdir -p ./builds
          find . -path "*/build/*.cs3" -exec cp -f {} ./builds/ \\;
          if [ -f "build/plugins.json" ]; then
            cp -f build/plugins.json ./builds/plugins.json
          elif [ -f "plugins.json" ]; then
            cp -f plugins.json ./builds/plugins.json
          fi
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
            cp -r android-assets/res/* android/app/src/main/res/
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
        run: |
          set -euo pipefail
          REPO_URL="\${GITHUB_SERVER_URL}/\${GITHUB_REPOSITORY}"
          PREV_TAG=$(git describe --tags --abbrev=0 "\${GITHUB_SHA}^" 2>/dev/null || true)
          if [ -n "$PREV_TAG" ]; then
            RANGE_LABEL="\${PREV_TAG}...\${RELEASE_TAG}"
            COMPARE_LINE="完整代码对比：[\${PREV_TAG}...\${RELEASE_TAG}](\${REPO_URL}/compare/\${PREV_TAG}...\${GITHUB_SHA})"
            COMMIT_LOG=$(git log "\${PREV_TAG}..\${GITHUB_SHA}" --no-merges --pretty=format:"- %s ([\\\`%h\\\`](\${REPO_URL}/commit/%H) · %an)" || true)
          else
            RANGE_LABEL="最近 20 条提交"
            COMPARE_LINE="提交历史：[查看最近提交](\${REPO_URL}/commits/\${GITHUB_REF_NAME})"
            COMMIT_LOG=$(git log -n 20 --no-merges --pretty=format:"- %s ([\\\`%h\\\`](\${REPO_URL}/commit/%H) · %an)" || true)
          fi
          if [ -z "$COMMIT_LOG" ]; then
            COMMIT_LOG=$(git log -n 1 --pretty=format:"- %s ([\\\`%h\\\`](\${REPO_URL}/commit/%H) · %an)")
          fi

          BUILD_TIME_UTC=$(date -u +"%Y-%m-%d %H:%M UTC")
          SHORT_SHA=$(git rev-parse --short "\${GITHUB_SHA}")
          mapfile -t APK_ARRAY < <(find android/app/build/outputs/apk -name "*.apk" -type f | sort)

          rm -f SHA256SUMS.txt
          touch SHA256SUMS.txt
          for f in "\${APK_ARRAY[@]}"; do
            NAME=$(basename "$f")
            SHA=$(sha256sum "$f" | awk '{print $1}')
            echo "\${SHA}  \${NAME}" >> SHA256SUMS.txt
          done

          {
            echo "## 云流源工坊 \${RELEASE_TAG}"
            echo ""
            if [ -n "\${CUSTOM_NOTES}" ]; then
              echo "### 发布说明"
              echo "\${CUSTOM_NOTES}"
              echo ""
            fi
            echo "### 构建信息"
            echo "| 项目 | 内容 |"
            echo "| --- | --- |"
            echo "| 版本号 | \\\`\${VERSION_NAME}\\\` (versionCode: \\\`\${VERSION_CODE}\\\`) |"
            echo "| 签名方式 | \${SIGN_MODE:-自动签名} |"
            echo "| 签名证书 SHA-256 | \\\`\${CERT_SHA256:-未知}\\\` |"
            echo "| 提交 Commit | [\\\`\${SHORT_SHA}\\\`](\${REPO_URL}/commit/\${GITHUB_SHA}) |"
            echo "| 触发分支 / 标签 | \\\`\${GITHUB_REF_NAME}\\\` (\${GITHUB_EVENT_NAME}) |"
            echo "| 构建时间 | \${BUILD_TIME_UTC} |"
            echo ""
            if [ "\${USED_PERSISTENT_SECRET:-false}" != "true" ]; then
              echo "> **提示**：当前未配置 \\\`ANDROID_KEYSTORE_BASE64\\\` 等 4 项签名 Secrets。不同标签或超过 7 天缓存失效后证书会变化，导致覆盖安装提示「应用未安装」。建议在应用内用手机本地生成 4 项 Secrets 后填入仓库设置。"
              echo ""
            fi
            echo "### 更新日志 (\${RANGE_LABEL})"
            echo "\${COMPARE_LINE}"
            echo ""
            echo "\${COMMIT_LOG}"
            echo ""
            echo "### APK 文件与校验 (SHA-256)"
            for f in "\${APK_ARRAY[@]}"; do
              NAME=$(basename "$f")
              SIZE_MB=$(awk -v s="$(stat -c%s "$f")" 'BEGIN { printf "%.2f", s/1048576 }')
              SHA=$(sha256sum "$f" | awk '{print $1}')
              echo "- **\${NAME}** (\${SIZE_MB} MB)"
              echo "  - SHA-256: \\\`\${SHA}\\\`"
            done
            echo ""
            echo "### 安装说明"
            echo "- 所有成品（APK、\\\`CHANGELOG.md\\\`、\\\`SHA256SUMS.txt\\\`）均直接发布在仓库 **Releases** 区域，可直接下载安装。"
            echo "- 对比两次 Release 的「签名证书 SHA-256」一致且 \\\`versionCode\\\` 更大时，即可直接覆盖安装保留数据；若提示「应用未安装」，通常是签名不一致或分身/旧版本残留，先备份并卸载旧版再安装即可。"
            echo "- 所有 APK 均已通过 v1/v2/v3 签名、4KB/页对齐与 \\\`apksigner verify\\\` 校验。"
          } > release-notes.md

          cp release-notes.md CHANGELOG.md
          cat release-notes.md >> "$GITHUB_STEP_SUMMARY"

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
