import type { SeriesCatalog } from '../types/cloudstream.ts';
import { normalizeComparableEpisodeUrl } from './seriesTemplate.ts';

export const SERIES_CATALOG_CACHE_KEY = 'cloudstream_forge_series_catalogs_v1';
const MAX_CACHED_SERIES = 60;

interface CachedSeriesRecord {
  seriesKey: string;
  catalog: SeriesCatalog;
  urls: string[];
  updatedAt: number;
}

function safeReadEntries(): CachedSeriesRecord[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(SERIES_CATALOG_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is CachedSeriesRecord =>
        Boolean(
          item &&
            typeof item === 'object' &&
            typeof item.seriesKey === 'string' &&
            item.catalog &&
            Array.isArray(item.catalog.sources) &&
            item.catalog.sources.length > 0
        )
    );
  } catch {
    return [];
  }
}

function safeWriteEntries(entries: CachedSeriesRecord[]): void {
  if (typeof window === 'undefined') return;
  try {
    const trimmed = entries
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, MAX_CACHED_SERIES);
    window.localStorage.setItem(SERIES_CATALOG_CACHE_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore storage quota errors gracefully
  }
}

export function hydrateSeriesCatalogMaps(
  byUrl: Map<string, SeriesCatalog>,
  bySeriesKey: Map<string, SeriesCatalog>
): void {
  const entries = safeReadEntries();
  for (const entry of entries) {
    if (!entry.catalog.isSeries) continue;
    bySeriesKey.set(entry.seriesKey, entry.catalog);
    for (const u of entry.urls || []) {
      if (u) byUrl.set(normalizeComparableEpisodeUrl(u), entry.catalog);
    }
    for (const src of entry.catalog.sources) {
      for (const ep of src.episodes) {
        if (ep.url) byUrl.set(normalizeComparableEpisodeUrl(ep.url), entry.catalog);
      }
    }
  }
}

export function persistSeriesCatalogEntry(
  seriesKey: string,
  catalog: SeriesCatalog,
  extraUrls: string[] = []
): void {
  if (!seriesKey || !catalog || !catalog.isSeries || catalog.sources.length === 0) return;
  const urlSet = new Set<string>();
  for (const u of extraUrls) {
    if (u) urlSet.add(normalizeComparableEpisodeUrl(u));
  }
  for (const src of catalog.sources) {
    for (const ep of src.episodes) {
      if (ep.url) urlSet.add(normalizeComparableEpisodeUrl(ep.url));
    }
  }
  const existing = safeReadEntries().filter((e) => e.seriesKey !== seriesKey);
  const next: CachedSeriesRecord = {
    seriesKey,
    catalog,
    urls: Array.from(urlSet).slice(0, 600),
    updatedAt: Date.now(),
  };
  safeWriteEntries([next, ...existing]);
}
