import test from 'node:test';
import assert from 'node:assert/strict';
import { extractHtmlLocally, extractUrlsLocally, validateClientHttpUrl } from './clientExtract';
import { SAMPLE_SITE_FIXTURES } from './sampleFixtures';

test('validateClientHttpUrl normalizes bare domains and rejects invalid protocols', () => {
  const ok = validateClientHttpUrl('example.org/videos');
  assert.equal(ok.ok, true);
  assert.equal(ok.url?.toString(), 'https://example.org/videos');

  assert.equal(validateClientHttpUrl('javascript:alert(1)').ok, false);
  assert.equal(validateClientHttpUrl('').ok, false);
});

test('extractHtmlLocally parses HTML standalone without any backend server', () => {
  const site = extractHtmlLocally(SAMPLE_SITE_FIXTURES[0].url, SAMPLE_SITE_FIXTURES[0].html);
  assert.equal(site.name, '星辰影院');
  assert.equal(site.sourceMode, 'html');
  assert.equal(site.matchedCardCount, 4);
  assert.ok(site.tvTypes.includes('TvSeries'));
});

test('extractUrlsLocally parses built-in sample URLs offline without backend', async () => {
  const res = await extractUrlsLocally(
    SAMPLE_SITE_FIXTURES.map((f) => f.url),
    true
  );
  assert.equal(res.errors.length, 0);
  assert.equal(res.sites.length, 3);
  assert.equal(res.sites[0].selectors.episodeItem, '.module-play-list-link');
});
