import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractSeriesCatalogFromHtml,
  extractSeriesCatalogFromProxyDetails,
  matchEpisodeLocation,
  mergeSeriesCatalogs,
  normalizeEpisodeLabel,
} from './seriesTemplate';

test('normalizeEpisodeLabel formats common Chinese, English, and SxE episode labels compactly', () => {
  assert.equal(normalizeEpisodeLabel('第1集', 0), '01');
  assert.equal(normalizeEpisodeLabel('第12集', 0), '12');
  assert.equal(normalizeEpisodeLabel('EP3', 0), '03');
  assert.equal(normalizeEpisodeLabel('S1E5', 0), 'S1E05');
  assert.equal(normalizeEpisodeLabel('7', 0), '07');
  assert.equal(normalizeEpisodeLabel('预告', 0), '预告');
});

test('extractSeriesCatalogFromHtml parses MacCMS multi-source tabs and episodes separately', () => {
  const html = `
    <div class="module-tab-items-box">
      <div class="module-tab-item"><span>量子线路</span><small>3</small></div>
      <div class="module-tab-item"><span>索尼高清</span><small>2</small></div>
    </div>
    <div class="module-list">
      <div class="module-play-list-content">
        <a class="module-play-list-link" href="/vodplay/100-1-1.html">第1集</a>
        <a class="module-play-list-link" href="/vodplay/100-1-2.html">第2集</a>
        <a class="module-play-list-link" href="/vodplay/100-1-3.html">预告</a>
      </div>
      <div class="module-play-list-content">
        <a class="module-play-list-link" href="/vodplay/100-2-1.html">第1集</a>
        <a class="module-play-list-link" href="/vodplay/100-2-2.html">第2集</a>
      </div>
    </div>
  `;
  const catalog = extractSeriesCatalogFromHtml(html, 'https://drama.example/vodplay/100-2-2.html');
  assert.ok(catalog);
  assert.equal(catalog.template, 'maccms');
  assert.equal(catalog.sourceCount, 2);
  assert.equal(catalog.totalEpisodes, 3);
  assert.equal(catalog.sources[0].label, '量子线路');
  assert.equal(catalog.sources[0].episodes.length, 3);
  assert.equal(catalog.sources[0].episodes[2].isPreview, true);
  assert.equal(catalog.sources[1].label, '索尼高清');
  assert.equal(catalog.activeSourceId, catalog.sources[1].id);
  assert.equal(catalog.activeEpisodeUrl, 'https://drama.example/vodplay/100-2-2.html');
});

test('extractSeriesCatalogFromHtml parses DooPlay multi-season episodes', () => {
  const html = `
    <div id="seasons">
      <div class="se-c">
        <div class="se-q"><span class="se-t">1</span><span class="title">第1季</span></div>
        <ul class="episodios">
          <li><a href="/episodes/show-1x1/">S1E1</a></li>
          <li><a href="/episodes/show-1x2/">S1E2</a></li>
        </ul>
      </div>
      <div class="se-c">
        <div class="se-q"><span class="se-t">2</span><span class="title">第2季</span></div>
        <ul class="episodios">
          <li><a href="/episodes/show-2x1/">S2E1</a></li>
          <li><a href="/episodes/show-2x2/">S2E2</a></li>
        </ul>
      </div>
    </div>
  `;
  const catalog = extractSeriesCatalogFromHtml(html, 'https://series.example/episodes/show-2x1/');
  assert.ok(catalog);
  assert.equal(catalog.template, 'dooplay');
  assert.equal(catalog.sourceCount, 2);
  assert.equal(catalog.sources[0].label, '第1季');
  assert.equal(catalog.sources[1].label, '第2季');
  const loc = matchEpisodeLocation(catalog, 'https://series.example/episodes/show-2x1/');
  assert.deepEqual(loc, { sourceIdx: 1, episodeIdx: 0 });
});

test('extractSeriesCatalogFromHtml splits generic MacCMS vodplay URLs and merges catalogs safely', () => {
  const html = `
    <div>
      <h3>播放列表</h3>
      <ul>
        <li><a href="/vodplay/99-1-1.html">第1集</a></li>
        <li><a href="/vodplay/99-1-2.html">第2集</a></li>
        <li><a href="/vodplay/99-2-1.html">第1集</a></li>
        <li><a href="/vodplay/99-2-2.html">第2集</a></li>
      </ul>
    </div>
  `;
  const catalog = extractSeriesCatalogFromHtml(html, 'https://site.example/vodplay/99-1-1.html');
  assert.ok(catalog);
  assert.equal(catalog.sourceCount, 2);
  assert.equal(catalog.totalEpisodes, 2);

  const merged = mergeSeriesCatalogs(catalog, undefined, 'https://site.example/vodplay/99-2-2.html');
  assert.equal(merged?.activeSourceId, catalog.sources[1].id);
  assert.equal(merged?.activeEpisodeUrl, 'https://site.example/vodplay/99-2-2.html');
});

test('extractSeriesCatalogFromProxyDetails handles multi-source JSON API responses', () => {
  const catalog = extractSeriesCatalogFromProxyDetails(
    [
      {
        name: '线路A',
        episodes: [
          { name: '第1集', url: 'https://cdn.example/a1.m3u8' },
          { name: '第2集', url: 'https://cdn.example/a2.m3u8' },
        ],
      },
      {
        name: '线路B',
        episodes: [
          { name: '第1集', url: 'https://cdn.example/b1.m3u8' },
          { name: '第2集', url: 'https://cdn.example/b2.m3u8' },
        ],
      },
    ],
    'https://api.example/proxy.php?action=detail&id=1'
  );
  assert.ok(catalog);
  assert.equal(catalog.template, 'json-api');
  assert.equal(catalog.sourceCount, 2);
  assert.equal(catalog.totalEpisodes, 2);
});
