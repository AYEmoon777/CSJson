import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearPosterRecoveryCache,
  extractPosterCandidatesFromHtml,
  isPlaceholderPosterUrl,
  recoverPosterFromDetailPage,
} from './posterResolver.ts';

test('isPlaceholderPosterUrl filters lazy stubs, logos, icons, and data URIs while allowing real covers', () => {
  assert.equal(isPlaceholderPosterUrl(''), true);
  assert.equal(isPlaceholderPosterUrl('data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=='), true);
  assert.equal(isPlaceholderPosterUrl('https://javct.net/images/default-cover.jpg'), true);
  assert.equal(isPlaceholderPosterUrl('https://example.com/images/logo.png'), true);
  assert.equal(isPlaceholderPosterUrl('https://example.com/assets/icons/play.svg'), true);
  assert.equal(isPlaceholderPosterUrl('https://cdn001.imggle.net/webp/poster/11262026/a086eb6983.webp'), false);
});

test('extractPosterCandidatesFromHtml ranks live DOM covers ahead of stale og:image and preserves fallbacks', () => {
  const html = `
    <html>
      <head>
        <meta property="og:image" content="https://cdna.sextb.net/thumb/11262026/a086eb6983.jpg" />
      </head>
      <body>
        <img src="https://javct.net/images/logo.png" alt="logo" />
        <img class="cover" src="https://cdn001.imggle.net/thumb/11262026/a086eb6983.jpg" />
        <div class="card__cover">
          <img src="https://javct.net/images/default-cover.jpg" data-src="https://cdn001.imggle.net/webp/poster/11262026/a086eb6983.webp" />
        </div>
      </body>
    </html>
  `;
  const candidates = extractPosterCandidatesFromHtml(html, 'https://javct.net/v/crpd-357-rm');
  assert.deepEqual(candidates.slice(0, 3), [
    'https://cdn001.imggle.net/thumb/11262026/a086eb6983.jpg',
    'https://cdn001.imggle.net/webp/poster/11262026/a086eb6983.webp',
    'https://cdna.sextb.net/thumb/11262026/a086eb6983.jpg',
  ]);
});

test('recoverPosterFromDetailPage skips already-failed URLs and returns fresh live cover + fallback chain', async () => {
  clearPosterRecoveryCache();
  const res = await recoverPosterFromDetailPage({
    detailUrl: 'https://javct.net/v/crpd-357-rm',
    failedUrls: ['https://cdna.sextb.net/thumb/11262026/a086eb6983.jpg'],
    fetcher: async () => `
      <html>
        <head><meta property="og:image" content="https://cdna.sextb.net/thumb/11262026/a086eb6983.jpg" /></head>
        <body>
          <img class="cover" src="https://cdn001.imggle.net/thumb/11262026/a086eb6983.jpg" />
          <div class="card__cover"><img data-src="https://cdn001.imggle.net/webp/poster/11262026/a086eb6983.webp" /></div>
        </body>
      </html>
    `,
  });

  assert.ok(res);
  assert.equal(res.posterUrl, 'https://cdn001.imggle.net/thumb/11262026/a086eb6983.jpg');
  assert.deepEqual(res.fallbackUrls, [
    'https://cdn001.imggle.net/webp/poster/11262026/a086eb6983.webp',
  ]);
});
