import * as cheerio from 'cheerio';
import type { AnyNode } from 'domhandler';
import type {
  SeriesCatalog,
  SeriesEpisodeItem,
  SeriesSourceGroup,
} from '../types/cloudstream.ts';

const PREVIEW_RE = /预告|花絮|抢先|先导|pv|teaser|trailer|promo|preview|特辑/i;
const SPECIAL_RE = /\b(?:ova|oad|sp|special|extra|nced|ncop|menu)\b|番外|特别篇|彩蛋|特典/i;
const EPISODE_HINT_RE =
  /第\s*\d+\s*[集话話期回部]|(?:^|[\s_\-[（(])(?:ep?|s\d+e)\s*0*\d{1,4}(?:$|[\s_\-\]）)])|^\s*0*\d{1,4}\s*(?:集|话|話|期|回|完|全|end)?\s*$/i;
const SKIP_LINK_TEXT_RE =
  /^(?:首页|主页|返回|上一页|下一页|展开|收起|更多|全部|播放|立即播放|下载|分享|收藏|报错|留言|评论|登录|注册|排序|正序|倒序|切换)$/;
const SKIP_LINK_HREF_RE =
  /^(?:#|javascript:|mailto:|tel:|data:)|\/(?:login|register|signup|download|comment|share|user|search|tag|actor|director)(?:\/|\?|$)/i;

const MAX_SOURCES = 16;
const MAX_EPISODES_PER_SOURCE = 240;

function cleanText(raw: string): string {
  return (raw || '').replace(/\s+/g, ' ').trim();
}

function resolveHttpUrl(href: string, baseUrl: string): string | null {
  const trimmed = (href || '').trim();
  if (!trimmed || SKIP_LINK_HREF_RE.test(trimmed)) return null;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    resolved.hash = '';
    return resolved.toString();
  } catch {
    return null;
  }
}

export function isPreviewOrSpecialLabel(label: string): {
  isPreview: boolean;
  isSpecial: boolean;
} {
  const t = cleanText(label);
  return {
    isPreview: PREVIEW_RE.test(t),
    isSpecial: SPECIAL_RE.test(t),
  };
}

export function extractEpisodeNumber(label: string): number | undefined {
  const t = cleanText(label);
  if (!t) return undefined;
  const sxe = t.match(/\bs\d{1,2}\s*e0*(\d{1,4})\b/i);
  if (sxe) return Number.parseInt(sxe[1], 10);
  const zh = t.match(/第\s*0*(\d{1,4})\s*[集话話期回]/);
  if (zh) return Number.parseInt(zh[1], 10);
  const ep = t.match(/\bep?\.?\s*0*(\d{1,4})\b/i);
  if (ep) return Number.parseInt(ep[1], 10);
  const pure = t.match(/^0*(\d{1,4})(?:\s*(?:集|话|話|期|回|完|end))?$/i);
  if (pure) return Number.parseInt(pure[1], 10);
  return undefined;
}

export function normalizeEpisodeLabel(raw: string, fallbackIndex: number): string {
  const t = cleanText(raw)
    .replace(/\s*(?:更新至|已完结|新|热|VIP|HD|BD|4K)\s*$/i, '')
    .trim();
  if (!t) return String(fallbackIndex + 1).padStart(2, '0');

  const sxe = t.match(/s(\d{1,2})\s*e0*(\d{1,4})/i);
  if (sxe) {
    return `S${Number.parseInt(sxe[1], 10)}E${String(Number.parseInt(sxe[2], 10)).padStart(2, '0')}`;
  }
  const zh = t.match(/^第\s*0*(\d{1,4})\s*[集话話期回]$/);
  if (zh) {
    const n = Number.parseInt(zh[1], 10);
    return n < 10 ? `0${n}` : String(n);
  }
  const ep = t.match(/^ep?\.?\s*0*(\d{1,4})$/i);
  if (ep) {
    const n = Number.parseInt(ep[1], 10);
    return n < 10 ? `0${n}` : String(n);
  }
  const pure = t.match(/^0*(\d{1,4})$/);
  if (pure) {
    const n = Number.parseInt(pure[1], 10);
    return n < 10 ? `0${n}` : String(n);
  }
  return t.length > 14 ? `${t.slice(0, 12)}…` : t;
}

/**
 * Formats an episode label consistently for compact UI badges (title bar, drawer header, history cards).
 * Pure numeric labels like "1" / "01" become "EP01" so users never confuse them with badges or dates.
 */
export function formatEpisodeBadgeLabel(label?: string): string {
  const t = cleanText(label || '');
  if (!t) return '';
  const sxe = t.match(/^s(\d{1,2})\s*e0*(\d{1,4})$/i);
  if (sxe) {
    return `S${Number.parseInt(sxe[1], 10)}E${String(Number.parseInt(sxe[2], 10)).padStart(2, '0')}`;
  }
  const zh = t.match(/^第\s*0*(\d{1,4})\s*[集话話期回]$/);
  if (zh) {
    const n = Number.parseInt(zh[1], 10);
    return `EP${n < 10 ? `0${n}` : n}`;
  }
  const ep = t.match(/^ep?\.?\s*0*(\d{1,4})$/i);
  if (ep) {
    const n = Number.parseInt(ep[1], 10);
    return `EP${n < 10 ? `0${n}` : n}`;
  }
  const pure = t.match(/^0*(\d{1,4})$/);
  if (pure) {
    const n = Number.parseInt(pure[1], 10);
    return `EP${n < 10 ? `0${n}` : n}`;
  }
  return t;
}

function cleanSourceLabel(raw: string, fallbackIdx: number): string {
  const t = cleanText(raw)
    .replace(/[\s(（]*\d+\s*[)）]*\s*$/, '')
    .replace(/^[•·\-–—|]+\s*/, '')
    .replace(/\s*(?:正序|倒序|切换|展开|全部).*$/, '')
    .trim();
  if (!t || t.length > 26) return `线路 ${fallbackIdx + 1}`;
  return t;
}

function makeSourceId(label: string, idx: number): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return `src-${idx + 1}${slug ? `-${slug}` : ''}`;
}

function dedupeEpisodes(raw: SeriesEpisodeItem[]): SeriesEpisodeItem[] {
  const seen = new Set<string>();
  const out: SeriesEpisodeItem[] = [];
  for (const ep of raw) {
    if (!ep.url || seen.has(ep.url)) continue;
    seen.add(ep.url);
    out.push(ep);
    if (out.length >= MAX_EPISODES_PER_SOURCE) break;
  }
  return out;
}

function collectAnchorsFromContainer(
  $: cheerio.CheerioAPI,
  container: AnyNode,
  detailUrl: string,
  origin: string,
  requireSameOrigin = true
): SeriesEpisodeItem[] {
  const items: SeriesEpisodeItem[] = [];
  $(container)
    .find('a[href]')
    .each((_, a) => {
      if (items.length >= MAX_EPISODES_PER_SOURCE) return;
      const href = ($(a).attr('href') || '').trim();
      const resolved = resolveHttpUrl(href, detailUrl);
      if (!resolved) return;
      if (requireSameOrigin && !resolved.startsWith(origin)) return;

      const rawLabel = cleanText(
        $(a).attr('title') && $(a).text().trim().length === 0
          ? $(a).attr('title') || ''
          : $(a).text()
      );
      if (!rawLabel || SKIP_LINK_TEXT_RE.test(rawLabel)) return;
      if (rawLabel.length > 36 && !EPISODE_HINT_RE.test(rawLabel)) return;

      const flags = isPreviewOrSpecialLabel(rawLabel);
      items.push({
        label: normalizeEpisodeLabel(rawLabel, items.length),
        rawLabel: rawLabel !== normalizeEpisodeLabel(rawLabel, items.length) ? rawLabel : undefined,
        url: resolved,
        episodeNumber: extractEpisodeNumber(rawLabel),
        ...(flags.isSpecial ? { isSpecial: true } : {}),
        ...(flags.isPreview ? { isPreview: true } : {}),
      });
    });
  return dedupeEpisodes(items);
}

function buildCatalog(
  rawSources: Array<{ label: string; episodes: SeriesEpisodeItem[] }>,
  template: SeriesCatalog['template'],
  detailUrl: string
): SeriesCatalog | undefined {
  const seenSourceKey = new Set<string>();
  const sources: SeriesSourceGroup[] = [];

  for (const s of rawSources) {
    const episodes = dedupeEpisodes(s.episodes);
    if (episodes.length === 0) continue;
    const epSig = `${episodes[0].url}|${episodes[episodes.length - 1].url}|${episodes.length}`;
    if (seenSourceKey.has(epSig)) continue;
    seenSourceKey.add(epSig);

    const label = cleanSourceLabel(s.label, sources.length);
    sources.push({
      id: makeSourceId(label, sources.length),
      label,
      episodes,
    });
    if (sources.length >= MAX_SOURCES) break;
  }

  if (sources.length === 0) return undefined;
  const maxEpInOneSource = Math.max(...sources.map((s) => s.episodes.length));
  const uniqueUrls = new Set(sources.flatMap((s) => s.episodes.map((e) => e.url)));
  const totalEpisodes = maxEpInOneSource;
  const isSeries = maxEpInOneSource >= 2 || (sources.length >= 2 && uniqueUrls.size >= 2);
  if (!isSeries) return undefined;

  let activeSourceId = sources[0].id;
  let activeEpisodeUrl = sources[0].episodes[0].url;
  const normalizedTarget = normalizeComparableUrl(detailUrl);
  for (const src of sources) {
    const found = src.episodes.find((ep) => normalizeComparableUrl(ep.url) === normalizedTarget);
    if (found) {
      activeSourceId = src.id;
      activeEpisodeUrl = found.url;
      break;
    }
  }

  return {
    sourceCount: sources.length,
    totalEpisodes,
    isSeries,
    template,
    sources,
    activeSourceId,
    activeEpisodeUrl,
  };
}

export function normalizeComparableEpisodeUrl(raw: string): string {
  return normalizeComparableUrl(raw);
}

function normalizeComparableUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return (raw || '').trim().replace(/\/+$/, '');
  }
}

function extractMacCmsPaired(
  $: cheerio.CheerioAPI,
  detailUrl: string,
  origin: string
): Array<{ label: string; episodes: SeriesEpisodeItem[] }> {
  const presets: Array<{ tabSel: string; listSel: string }> = [
    {
      tabSel: '.module-tab-items-box .module-tab-item, .module-tab-item',
      listSel: '.module-list .module-play-list-content, .module-play-list-content',
    },
    {
      tabSel: '.hl-tabs-box a, .hl-tabs a',
      listSel: '.hl-plays-list',
    },
    {
      tabSel: '.anthology-tab a, .anthology-tab .swiper-slide',
      listSel: '.anthology-list-play',
    },
    {
      tabSel: '.stui-pannel__head .nav-tabs li, .stui-pannel__head h3',
      listSel: '.stui-content__playlist',
    },
    {
      tabSel: '.myui-panel__head .nav-tabs li, .myui-panel__head h3',
      listSel: '.myui-content__list',
    },
    {
      tabSel: '.fed-tabs-info .fed-tabs-btn, .fed-tabs-btn',
      listSel: '.fed-play-item',
    },
    {
      tabSel: '.playlist-tab li, .play-tab li, .source-tabs a, .source-tabs button',
      listSel: '.playlist-content ul, .playlist-list, .play-list',
    },
  ];

  for (const preset of presets) {
    const lists = $(preset.listSel).toArray();
    if (lists.length === 0) continue;

    const tabLabels = $(preset.tabSel)
      .toArray()
      .map((el) => {
        const spanTxt = $(el).find('span').first().text().trim();
        const fullTxt = $(el).attr('data-dropdown-value') || $(el).text();
        return cleanText(fullTxt.length > 0 ? fullTxt : spanTxt);
      })
      .filter(Boolean);

    const out: Array<{ label: string; episodes: SeriesEpisodeItem[] }> = [];
    for (let i = 0; i < lists.length; i++) {
      const listEl = lists[i];
      const eps = collectAnchorsFromContainer($, listEl, detailUrl, origin, true);
      if (eps.length === 0) continue;

      let label = tabLabels[i] || '';
      if (!label) {
        const heading = $(listEl)
          .closest('.stui-pannel, .myui-panel, .module-play-list, .panel, section, div')
          .find('h2, h3, h4, .title, .module-heading-title')
          .first()
          .text();
        label = cleanText(heading);
      }
      out.push({ label: label || `线路 ${i + 1}`, episodes: eps });
    }
    if (out.length > 0) return out;
  }
  return [];
}

function extractDooPlaySeries(
  $: cheerio.CheerioAPI,
  detailUrl: string,
  origin: string
): Array<{ label: string; episodes: SeriesEpisodeItem[] }> {
  const seasons = $('#seasons .se-c').toArray();
  if (seasons.length > 0) {
    const out: Array<{ label: string; episodes: SeriesEpisodeItem[] }> = [];
    seasons.forEach((sec, idx) => {
      const num = cleanText($(sec).find('.se-t').first().text());
      const title = cleanText($(sec).find('.title').first().text());
      const label = title || (num ? `第${num}季` : `季 ${idx + 1}`);
      const list = $(sec).find('ul.episodios, .episodios').first();
      const target = list.length > 0 ? list.get(0)! : sec;
      const eps = collectAnchorsFromContainer($, target, detailUrl, origin, true);
      if (eps.length > 0) out.push({ label, episodes: eps });
    });
    if (out.length > 0) return out;
  }

  const standaloneLists = $('ul.episodios, .episodios').toArray();
  if (standaloneLists.length > 0) {
    return standaloneLists
      .map((el, idx) => ({
        label: `剧集列表 ${idx + 1}`,
        episodes: collectAnchorsFromContainer($, el, detailUrl, origin, true),
      }))
      .filter((s) => s.episodes.length > 0);
  }
  return [];
}

function extractRawMacCmsPlayFields(
  html: string,
  detailUrl: string
): Array<{ label: string; episodes: SeriesEpisodeItem[] }> {
  const fromMatch = html.match(/["']?vod_play_from["']?\s*[:=]\s*["']([^"']{1,400})["']/i);
  const urlMatch = html.match(/["']?vod_play_url["']?\s*[:=]\s*["']([^"']{8,20000})["']/i);
  if (!urlMatch) return [];

  const fromNames = (fromMatch?.[1] || '')
    .split('$$$')
    .map((s) => cleanText(s))
    .filter(Boolean);
  const urlGroups = urlMatch[1].split('$$$');
  const out: Array<{ label: string; episodes: SeriesEpisodeItem[] }> = [];

  for (let i = 0; i < urlGroups.length; i++) {
    const rawGroup = urlGroups[i];
    const eps: SeriesEpisodeItem[] = [];
    for (const seg of rawGroup.split('#')) {
      const parts = seg.split('$');
      const rawLabel = parts.length >= 2 ? parts[0] : `第${eps.length + 1}集`;
      const rawLink = (parts.length >= 2 ? parts.slice(1).join('$') : parts[0]).trim();
      const resolved = resolveHttpUrl(rawLink, detailUrl);
      if (!resolved) continue;
      const flags = isPreviewOrSpecialLabel(rawLabel);
      const norm = normalizeEpisodeLabel(rawLabel, eps.length);
      eps.push({
        label: norm,
        rawLabel: rawLabel !== norm ? cleanText(rawLabel) : undefined,
        url: resolved,
        episodeNumber: extractEpisodeNumber(rawLabel),
        ...(flags.isSpecial ? { isSpecial: true } : {}),
        ...(flags.isPreview ? { isPreview: true } : {}),
      });
    }
    if (eps.length > 0) {
      out.push({ label: fromNames[i] || `线路 ${i + 1}`, episodes: eps });
    }
  }
  return out;
}

function isLikelyEpisodeUrlPattern(url: string): boolean {
  return /\/(?:vodplay|vod\/play|player|play|episode|ep|watch)\/|\?(?:.*&)?(?:ep|episode|e|p|num)=\d+/i.test(
    url
  );
}

const PAGINATION_URL_RE = /(?:[?&](?:page|paged|pg)=\d+|\/page\/\d+(?:\/|$))/i;
const PAGINATION_TEXT_RE = /^(?:上一页|下一页|首页|末页|尾页|prev|previous|next|first|last|\.{2,}|…)$/i;

function hasStrictlySequentialEpisodeNumbers(eps: SeriesEpisodeItem[]): boolean {
  if (eps.length < 2) return false;
  if (eps.some((e) => PAGINATION_URL_RE.test(e.url))) return false;
  if (eps.some((e) => PAGINATION_TEXT_RE.test(cleanText(e.rawLabel || e.label)))) return false;
  const nums: number[] = [];
  for (const ep of eps) {
    if (typeof ep.episodeNumber !== 'number' || !Number.isInteger(ep.episodeNumber)) return false;
    nums.push(ep.episodeNumber);
  }
  let consecutiveSteps = 0;
  for (let i = 1; i < nums.length; i++) {
    if (Math.abs(nums[i] - nums[i - 1]) === 1) consecutiveSteps++;
  }
  return consecutiveSteps >= Math.max(1, Math.floor((nums.length - 1) * 0.8));
}

function extractGenericEpisodeGroups(
  $: cheerio.CheerioAPI,
  detailUrl: string,
  origin: string
): Array<{ label: string; episodes: SeriesEpisodeItem[] }> {
  const candidates: Array<{ label: string; episodes: SeriesEpisodeItem[]; score: number }> = [];
  const containers = $(
    'ul, ol, [class*="episode"], [class*="episodes"], [class*="playlist"], [class*="play-list"], [class*="ep-list"], [class*="ep-grid"], [class*="play-btn"], [class*="anthology"], [id*="episode"], [id*="playlist"]'
  ).toArray();

  for (let ci = 0; ci < containers.length && ci < 160; ci++) {
    const el = containers[ci];
    // Skip nav/header/footer/pagination/comment/rating containers to prevent false positives on numeric links
    if (
      $(el).closest(
        'nav, header, footer, .header, .footer, .navbar, .breadcrumb, .pagination, .pager, .page, .pages, .page-nav, .comment, .comments, .rating, .stars'
      ).length > 0
    ) {
      continue;
    }
    const directAnchors = $(el).find('a[href]').toArray();
    if (directAnchors.length < 2 || directAnchors.length > 300) continue;

    // Avoid huge outer wrappers containing multiple sub-lists
    if ($(el).find('ul, ol').length > 1) continue;

    const eps = collectAnchorsFromContainer($, el, detailUrl, origin, true);
    if (eps.length < 2) continue;

    const isSequentialRun = hasStrictlySequentialEpisodeNumbers(eps);
    const epHintHits = eps.filter(
      (e) =>
        EPISODE_HINT_RE.test(e.rawLabel || e.label) ||
        typeof e.episodeNumber === 'number' ||
        isLikelyEpisodeUrlPattern(e.url)
    ).length;
    const playPathHits = eps.filter((e) => isLikelyEpisodeUrlPattern(e.url)).length;
    const ratio = epHintHits / eps.length;

    if (!isSequentialRun && ratio < 0.6 && playPathHits < 2) continue;
    // If pure numeric links look like pagination URLs without play path hints, reject
    if (
      playPathHits === 0 &&
      eps.every((e) => /^\d{1,4}$/.test(cleanText(e.rawLabel || e.label))) &&
      !isSequentialRun
    ) {
      continue;
    }
    if (eps.some((e) => PAGINATION_URL_RE.test(e.url)) && playPathHits === 0) continue;

    // Check if URLs share a MacCMS-style line index pattern: /vodplay/{id}-{line}-{ep}.html
    const lineBuckets = new Map<string, SeriesEpisodeItem[]>();
    let matchedMacPattern = true;
    for (const ep of eps) {
      const m = ep.url.match(/\/vodplay\/[^/?#]+-(\d+)-(\d+)(?:\.html?)?(?:[?#]|$)/i);
      if (!m) {
        matchedMacPattern = false;
        break;
      }
      const key = m[1];
      if (!lineBuckets.has(key)) lineBuckets.set(key, []);
      lineBuckets.get(key)!.push(ep);
    }
    if (matchedMacPattern && lineBuckets.size >= 2) {
      let idx = 0;
      for (const [, list] of lineBuckets.entries()) {
        idx++;
        candidates.push({ label: `线路 ${idx}`, episodes: list, score: list.length + 10 });
      }
      continue;
    }

    const heading =
      cleanText($(el).prevAll('h2, h3, h4, .title, .heading, [class*="tab"]').first().text()) ||
      cleanText($(el).parent().prevAll('h2, h3, h4, .title, .heading').first().text()) ||
      cleanText($(el).attr('data-name') || $(el).attr('aria-label') || '');

    candidates.push({
      label: heading || `线路 ${candidates.length + 1}`,
      episodes: eps,
      score: Math.round(eps.length * (1 + ratio)),
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, MAX_SOURCES).map(({ label, episodes }) => ({ label, episodes }));
}

export function extractSeriesCatalogFromHtml(
  html: string,
  detailUrl: string
): SeriesCatalog | undefined {
  if (!html || !detailUrl) return undefined;
  let origin = '';
  try {
    origin = new URL(detailUrl).origin;
  } catch {
    return undefined;
  }

  const $ = cheerio.load(html);

  const maccms = extractMacCmsPaired($, detailUrl, origin);
  if (maccms.length > 0) {
    const built = buildCatalog(maccms, 'maccms', detailUrl);
    if (built) return built;
  }

  const dooplay = extractDooPlaySeries($, detailUrl, origin);
  if (dooplay.length > 0) {
    const built = buildCatalog(dooplay, 'dooplay', detailUrl);
    if (built) return built;
  }

  const rawMac = extractRawMacCmsPlayFields(html, detailUrl);
  if (rawMac.length > 0) {
    const built = buildCatalog(rawMac, 'maccms', detailUrl);
    if (built) return built;
  }

  const generic = extractGenericEpisodeGroups($, detailUrl, origin);
  if (generic.length > 0) {
    return buildCatalog(generic, 'generic', detailUrl);
  }

  return undefined;
}

export function extractSeriesCatalogFromProxyDetails(
  groups:
    | Array<{ name?: string; episodes?: Array<{ name?: string; url?: string }> }>
    | undefined,
  detailUrl: string
): SeriesCatalog | undefined {
  if (!Array.isArray(groups) || groups.length === 0) return undefined;
  const rawSources: Array<{ label: string; episodes: SeriesEpisodeItem[] }> = [];
  groups.forEach((grp, gIdx) => {
    const eps: SeriesEpisodeItem[] = [];
    for (const ep of grp.episodes || []) {
      const resolved = resolveHttpUrl(ep.url || '', detailUrl);
      if (!resolved) continue;
      const rawLabel = cleanText(ep.name || `第${eps.length + 1}集`);
      const flags = isPreviewOrSpecialLabel(rawLabel);
      const norm = normalizeEpisodeLabel(rawLabel, eps.length);
      eps.push({
        label: norm,
        rawLabel: rawLabel !== norm ? rawLabel : undefined,
        url: resolved,
        episodeNumber: extractEpisodeNumber(rawLabel),
        ...(flags.isSpecial ? { isSpecial: true } : {}),
        ...(flags.isPreview ? { isPreview: true } : {}),
      });
    }
    if (eps.length > 0) {
      rawSources.push({ label: grp.name || `线路 ${gIdx + 1}`, episodes: eps });
    }
  });
  return buildCatalog(rawSources, 'json-api', detailUrl);
}

export function matchEpisodeLocation(
  catalog: SeriesCatalog | undefined,
  episodeUrl: string | undefined
): { sourceIdx: number; episodeIdx: number } | null {
  if (!catalog || !episodeUrl) return null;
  const target = normalizeComparableUrl(episodeUrl);
  for (let sIdx = 0; sIdx < catalog.sources.length; sIdx++) {
    const eps = catalog.sources[sIdx].episodes;
    const eIdx = eps.findIndex((e) => normalizeComparableUrl(e.url) === target);
    if (eIdx >= 0) return { sourceIdx: sIdx, episodeIdx: eIdx };
  }
  return null;
}

export function mergeSeriesCatalogs(
  existing: SeriesCatalog | undefined,
  incoming: SeriesCatalog | undefined,
  activeUrl?: string
): SeriesCatalog | undefined {
  if (!incoming) {
    if (!existing) return undefined;
    const hit = matchEpisodeLocation(existing, activeUrl);
    return hit
      ? {
          ...existing,
          activeSourceId: existing.sources[hit.sourceIdx].id,
          activeEpisodeUrl: existing.sources[hit.sourceIdx].episodes[hit.episodeIdx].url,
        }
      : existing;
  }
  if (!existing) return incoming;

  const existingTotal = existing.sources.reduce((sum, s) => sum + s.episodes.length, 0);
  const incomingTotal = incoming.sources.reduce((sum, s) => sum + s.episodes.length, 0);
  const chosen = incomingTotal >= existingTotal ? incoming : existing;
  const hit = matchEpisodeLocation(chosen, activeUrl || incoming.activeEpisodeUrl);
  if (!hit) return chosen;
  return {
    ...chosen,
    activeSourceId: chosen.sources[hit.sourceIdx].id,
    activeEpisodeUrl: chosen.sources[hit.sourceIdx].episodes[hit.episodeIdx].url,
  };
}
