import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWatchHistoryKey,
  cleanSeriesTitle,
  collectHistorySites,
  collectHistoryTags,
  computeProgressMetrics,
  dedupeSeriesHistoryItems,
  deriveSeriesKey,
  filterWatchHistory,
  formatHistoryTime,
  formatRelativeWatchTime,
  getResumeTargetPageUrl,
  getTagColorToken,
  removeWatchHistoryItem,
  resolveTagColorIndex,
  shouldAutoResumeViaSniff,
  updateWatchHistoryTags,
  updateWatchProgress,
  upsertWatchHistory,
  type WatchHistoryItem,
} from './watchHistory.ts';

test('buildWatchHistoryKey strips volatile tokens and collapses episodes of the same series into one entry', () => {
  const k1 = buildWatchHistoryKey({
    detailUrl: 'https://Example.com/vod/123/?token=aaa&expires=111#player',
  });
  const k2 = buildWatchHistoryKey({
    detailUrl: 'https://example.com/vod/123?token=bbb&expires=999',
  });
  assert.equal(k1, k2);

  const ep1 = buildWatchHistoryKey({
    detailUrl: 'https://example.com/drama/88',
    episodeLabel: '第01集',
    isSeries: true,
  });
  const ep2 = buildWatchHistoryKey({
    detailUrl: 'https://example.com/drama/88',
    episodeLabel: '第02集',
    isSeries: true,
  });
  assert.equal(ep1, ep2);

  const cmsDetail = deriveSeriesKey({
    detailUrl: 'https://www.kankanya.pro/detail/127730.html',
    isSeries: true,
  });
  const cmsPlay1 = deriveSeriesKey({
    detailUrl: 'https://www.kankanya.pro/play/127730-1-1.html',
    isSeries: true,
  });
  const cmsPlay12 = deriveSeriesKey({
    detailUrl: 'https://www.kankanya.pro/vodplay/127730-2-12.html',
    isSeries: true,
  });
  assert.equal(cmsDetail, cmsPlay1);
  assert.equal(cmsDetail, cmsPlay12);
  assert.equal(cleanSeriesTitle('学生会也有洞! 第12集 在线播放'), '学生会也有洞!');
  assert.equal(cleanSeriesTitle('示例番剧 EP03 HD'), '示例番剧');
});

test('upsertWatchHistory keeps a single record per series, resets progress on episode switch, and dedupes legacy rows', () => {
  const first = upsertWatchHistory([], {
    title: '学生会也有洞! 第01集 在线播放',
    siteName: 'Kankanya',
    detailUrl: 'https://www.kankanya.pro/detail/127730.html',
    pageUrl: 'https://www.kankanya.pro/play/127730-1-1.html',
    isSeries: true,
    episodeLabel: '第01集',
    currentTimeSeconds: 420,
    durationSeconds: 1440,
    nowIso: '2026-12-26T01:00:00.000Z',
  });
  assert.equal(first.items.length, 1);
  assert.equal(first.record.title, '学生会也有洞!');
  assert.equal(first.record.currentTimeSeconds, 420);

  const switched = upsertWatchHistory(first.items, {
    title: '学生会也有洞! 第02集',
    siteName: 'Kankanya',
    detailUrl: 'https://www.kankanya.pro/detail/127730.html',
    pageUrl: 'https://www.kankanya.pro/play/127730-1-2.html',
    isSeries: true,
    episodeLabel: '第02集',
    nowIso: '2026-12-26T02:00:00.000Z',
  });
  assert.equal(switched.items.length, 1);
  assert.equal(switched.record.title, '学生会也有洞!');
  assert.equal(switched.record.episodeLabel, '第02集');
  assert.equal(switched.record.currentTimeSeconds, 0);
  assert.equal(switched.record.durationSeconds, 0);

  const legacyRows: WatchHistoryItem[] = [
    {
      ...first.record,
      id: 'legacy-ep1',
      seriesKey: undefined,
      episodeLabel: '第01集',
      lastWatchedAt: '2026-12-26T01:00:00.000Z',
      tags: ['收藏'],
    },
    {
      ...switched.record,
      id: 'legacy-ep2',
      seriesKey: undefined,
      episodeLabel: '第02集',
      lastWatchedAt: '2026-12-26T03:00:00.000Z',
      tags: ['追番'],
    },
  ];
  const deduped = dedupeSeriesHistoryItems(legacyRows);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].episodeLabel, '第02集');
  assert.deepEqual(deduped[0].tags?.sort(), ['收藏', '追番']);
});

test('upsertWatchHistory merges metadata, increments watchCount on new session, and keeps newest first', () => {
  const first = upsertWatchHistory([], {
    title: '测试影片 A',
    siteName: 'SiteA',
    detailUrl: 'https://a.example.com/v/1',
    posterUrl: 'https://img.example.com/a.jpg',
    streamUrl: 'https://cdn.example.com/a.m3u8',
    streamType: 'hls',
    currentTimeSeconds: 120,
    durationSeconds: 600,
    nowIso: '2026-12-25T01:00:00.000Z',
  });
  assert.equal(first.items.length, 1);
  assert.equal(first.record.progressRatio, 0.2);
  assert.equal(first.record.completed, false);
  assert.equal(first.record.watchCount, 1);

  const second = upsertWatchHistory(first.items, {
    title: '测试影片 B',
    detailUrl: 'https://b.example.com/v/2',
    isSeries: true,
    episodeLabel: '第03集',
    currentTimeSeconds: 980,
    durationSeconds: 1000,
    nowIso: '2026-12-25T02:00:00.000Z',
  });
  assert.equal(second.items.length, 2);
  assert.equal(second.items[0].title, '测试影片 B');
  assert.equal(second.items[0].completed, true);

  const revisitA = upsertWatchHistory(second.items, {
    title: '测试影片 A',
    detailUrl: 'https://a.example.com/v/1',
    incrementWatchCount: true,
    nowIso: '2026-12-25T03:00:00.000Z',
  });
  assert.equal(revisitA.items.length, 2);
  assert.equal(revisitA.items[0].title, '测试影片 A');
  assert.equal(revisitA.items[0].posterUrl, 'https://img.example.com/a.jpg');
  assert.equal(revisitA.items[0].currentTimeSeconds, 120);
  assert.equal(revisitA.items[0].watchCount, 2);
  assert.equal(revisitA.items[0].firstWatchedAt, '2026-12-25T01:00:00.000Z');
});

test('updateWatchProgress protects saved timestamp from transient 0s reset and moves updated item to top', () => {
  const { items } = upsertWatchHistory([], {
    title: '长片',
    detailUrl: 'https://a.example.com/long',
    currentTimeSeconds: 45,
    durationSeconds: 1800,
    nowIso: '2026-12-25T01:00:00.000Z',
  });
  const id = items[0].id;

  const afterZero = updateWatchProgress(items, id, 0, 1800);
  assert.equal(afterZero[0].currentTimeSeconds, 45);

  const afterSeek = updateWatchProgress(afterZero, id, 600, 1800, {
    resolutionLabel: '1920×1080',
    nowIso: '2026-12-25T04:00:00.000Z',
  });
  assert.equal(afterSeek[0].currentTimeSeconds, 600);
  assert.equal(afterSeek[0].resolutionLabel, '1920×1080');
  assert.equal(Number((afterSeek[0].progressRatio * 100).toFixed(1)), 33.3);
});

test('filterWatchHistory supports progress, site source, multi-tag AND/OR, keyword, and removal', () => {
  let items: WatchHistoryItem[] = [];
  items = upsertWatchHistory(items, {
    title: '电影一',
    siteName: 'SiteA',
    siteUrl: 'https://www.alpha.example.com',
    detailUrl: 'https://www.alpha.example.com/m/1',
    currentTimeSeconds: 30,
    durationSeconds: 1000,
    tags: ['日漫', '收藏'],
  }).items;
  items = upsertWatchHistory(items, {
    title: '剧集二',
    siteName: 'SiteB',
    siteUrl: 'https://beta.example.com',
    detailUrl: 'https://beta.example.com/d/2',
    isSeries: true,
    episodeLabel: '第05集',
    currentTimeSeconds: 990,
    durationSeconds: 1000,
    tags: ['日漫', '高清'],
  }).items;

  assert.equal(filterWatchHistory(items, '', 'in_progress').length, 1);
  assert.equal(filterWatchHistory(items, '', 'completed').length, 1);
  assert.equal(filterWatchHistory(items, '', 'all', { siteKey: 'alpha.example.com' }).length, 1);
  assert.equal(filterWatchHistory(items, '', 'all', { siteKey: 'beta.example.com' }).length, 1);
  assert.equal(filterWatchHistory(items, '', 'all', { selectedTags: ['日漫'] }).length, 2);
  assert.equal(filterWatchHistory(items, '', 'all', { selectedTags: ['日漫', '收藏'], tagMatchMode: 'all' }).length, 1);
  assert.equal(filterWatchHistory(items, '', 'all', { selectedTags: ['收藏', '高清'], tagMatchMode: 'any' }).length, 2);
  assert.equal(filterWatchHistory(items, '高清', 'all').length, 1);
  assert.equal(filterWatchHistory(items, '第05', 'all').length, 1);

  const sites = collectHistorySites(items);
  assert.equal(sites.length, 2);
  const tagCounts = collectHistoryTags(items);
  assert.equal(tagCounts.find((t) => t.tag === '日漫')?.count, 2);

  const updated = updateWatchHistoryTags(items, items[0].id, ['自定义', '自定义', ' 4K ']);
  assert.deepEqual(updated[0].tags, ['自定义', '4K']);

  const removed = removeWatchHistoryItem(items, items[0].id);
  assert.equal(removed.length, 1);
  assert.equal(removed[0].title, '电影一');
});

test('resolveTagColorIndex keeps same tag name identical and assigns distinct colors to different tags', () => {
  let colorMap: Record<string, number> = {};
  const first = resolveTagColorIndex('Anime', colorMap);
  colorMap = first.updatedMap;
  const sameLower = resolveTagColorIndex('anime', colorMap);
  assert.equal(sameLower.index, first.index);
  assert.equal(sameLower.changed, false);

  const seen = new Set<number>([first.index]);
  for (const name of ['电影', '纪录片', '收藏', '待补', '高清', '4K', '经典']) {
    const res = resolveTagColorIndex(name, colorMap);
    colorMap = res.updatedMap;
    assert.equal(seen.has(res.index), false, `expected distinct color for tag ${name}`);
    seen.add(res.index);
  }
  assert.equal(getTagColorToken('Anime', colorMap).id, getTagColorToken('ANIME', colorMap).id);
});

test('formatting helpers and smart resume detection behave as expected', () => {
  assert.equal(formatHistoryTime(75), '01:15');
  assert.equal(formatHistoryTime(3725), '1:02:05');
  assert.equal(computeProgressMetrics(999, 1000).completed, true);

  const baseNow = Date.parse('2026-12-25T10:00:00.000Z');
  assert.equal(formatRelativeWatchTime('2026-12-25T09:59:30.000Z', baseNow), '刚刚');
  assert.equal(formatRelativeWatchTime('2026-12-25T09:45:00.000Z', baseNow), '15 分钟前');

  const noStream: WatchHistoryItem = upsertWatchHistory([], {
    title: '无直链影片',
    detailUrl: 'https://x.example.com/v/1',
  }).record;
  assert.equal(shouldAutoResumeViaSniff(noStream), true);
  assert.equal(getResumeTargetPageUrl(noStream), 'https://x.example.com/v/1');

  const staleSniff: WatchHistoryItem = upsertWatchHistory([], {
    title: '过期抓流',
    detailUrl: 'https://x.example.com/v/2',
    streamUrl: 'https://cdn.example.com/v2.m3u8',
    captureMethod: 'browser-network-sniff',
    nowIso: '2026-12-20T00:00:00.000Z',
  }).record;
  assert.equal(shouldAutoResumeViaSniff(staleSniff), true);

  const freshDirect: WatchHistoryItem = upsertWatchHistory([], {
    title: '新鲜直链',
    detailUrl: 'https://x.example.com/v/3',
    streamUrl: 'https://cdn.example.com/v3.m3u8',
    captureMethod: 'static',
  }).record;
  assert.equal(shouldAutoResumeViaSniff(freshDirect), false);
});

test('export excludes cover images and video streams; import + merge restores cleanly', async () => {
  const {
    buildWatchHistoryExportPayload,
    serializeWatchHistoryExport,
    parseWatchHistoryImportText,
    mergeWatchHistoryItems,
    extractPosterUrlFromHtml,
  } = await import('./watchHistory.ts');

  const source = upsertWatchHistory([], {
    title: '轻量化导出测试',
    siteName: 'DemoSite',
    siteUrl: 'https://demo.example.com',
    detailUrl: 'https://demo.example.com/vod/42',
    posterUrl: 'data:image/jpeg;base64,FAKEIMAGE',
    streamUrl: 'https://cdn.example.com/secret/video.m3u8?token=xyz',
    streamType: 'hls',
    currentTimeSeconds: 320,
    durationSeconds: 1200,
    tags: ['科幻', '高分'],
    nowIso: '2026-12-25T05:00:00.000Z',
  }).items;

  const payload = buildWatchHistoryExportPayload(source, '2026-12-25T06:00:00.000Z');
  assert.equal(payload.includesCovers, false);
  assert.equal(payload.includesMedia, false);
  assert.equal(payload.count, 1);

  const json = serializeWatchHistoryExport(source);
  assert.equal(json.includes('FAKEIMAGE'), false);
  assert.equal(json.includes('video.m3u8'), false);
  assert.equal(json.includes('posterUrl'), false);
  assert.equal(json.includes('streamUrl'), false);

  const parsed = parseWatchHistoryImportText(json);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].currentTimeSeconds, 320);
  assert.equal(parsed.items[0].posterUrl, undefined);
  assert.deepEqual(parsed.items[0].tags, ['科幻', '高分']);

  const existingWithPoster = upsertWatchHistory([], {
    title: '轻量化导出测试',
    detailUrl: 'https://demo.example.com/vod/42',
    posterUrl: 'https://img.example.com/poster42.jpg',
    currentTimeSeconds: 100,
    durationSeconds: 1200,
    tags: ['收藏'],
    nowIso: '2026-12-25T04:00:00.000Z',
  }).items;

  const merged = mergeWatchHistoryItems(existingWithPoster, parsed.items, 'merge');
  assert.equal(merged.length, 1);
  assert.equal(merged[0].currentTimeSeconds, 320);
  assert.equal(merged[0].posterUrl, 'https://img.example.com/poster42.jpg');
  assert.deepEqual(merged[0].tags, ['收藏', '科幻', '高分']);

  const html = `
    <html><head>
      <meta property="og:image" content="/uploads/cover-42.jpg?v=1" />
    </head><body></body></html>
  `;
  assert.equal(
    extractPosterUrlFromHtml(html, 'https://demo.example.com/vod/42'),
    'https://demo.example.com/uploads/cover-42.jpg?v=1'
  );

  const staleOgHtml = `
    <html><head>
      <meta property="og:image" content="https://cdna.sextb.net/thumb/11262026/a086eb6983.jpg" />
    </head><body>
      <img class="cover" src="https://cdn001.imggle.net/thumb/11262026/a086eb6983.jpg" />
      <div class="card__cover">
        <img src="https://cdn001.imggle.net/webp/poster/11262026/a086eb6983.webp" />
      </div>
    </body></html>
  `;
  assert.equal(
    extractPosterUrlFromHtml(staleOgHtml, 'https://javct.net/v/crpd-357-rm'),
    'https://cdn001.imggle.net/thumb/11262026/a086eb6983.jpg'
  );
});

