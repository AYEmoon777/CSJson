import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bindCachedPosterFromUrlSync,
  clearAllCachedPosters,
  detectImageMimeFromBase64,
  getCachedPosterByUrlSync,
  getCachedPosterSync,
  isValidImageDataUrl,
  setCachedPoster,
  setCachedPosterByUrl,
  subscribePosterCache,
} from './posterCache';

const VALID_JPEG_DATA_URL = `data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==`;
const VALID_WEBP_DATA_URL = `data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=`;
const FAKE_HTML_DATA_URL = `data:image/jpeg;base64,PCFET0NUWVBFIGh0bWw+PGh0bWw+PGJvZHk+Q2xvdWRmbGFyZTwvYm9keT48L2h0bWw+`;

test('isValidImageDataUrl accepts genuine image payloads and rejects HTML challenges', () => {
  assert.equal(isValidImageDataUrl(VALID_JPEG_DATA_URL), true);
  assert.equal(isValidImageDataUrl(VALID_WEBP_DATA_URL), true);
  assert.equal(isValidImageDataUrl(FAKE_HTML_DATA_URL), false);
  assert.equal(isValidImageDataUrl('data:image/jpeg;base64,short'), false);
  assert.equal(isValidImageDataUrl('https://example.com/a.jpg'), false);
});

test('detectImageMimeFromBase64 resolves octet-stream payloads from magic bytes', () => {
  assert.equal(detectImageMimeFromBase64('iVBORw0KGgoAAAANSUhEUg==', 'application/octet-stream'), 'image/png');
  assert.equal(detectImageMimeFromBase64('UklGRh4AAABXRUJQ', ''), 'image/webp');
  assert.equal(detectImageMimeFromBase64('/9j/4AAQSkZJRg==', 'application/octet-stream'), 'image/jpeg');
  assert.equal(detectImageMimeFromBase64('/9j/4AAQSkZJRg==', 'image/png; charset=utf-8'), 'image/png');
});

test('bindCachedPosterFromUrlSync transfers URL-cached cover to history item ID and notifies subscribers', async () => {
  await clearAllCachedPosters();
  const remoteUrl = 'https://javct.net/media/cover-357.jpg';
  const itemId = 'https://javct.net/v/crpd-357';

  const events: Array<{ id: string; dataUrl: string }> = [];
  const unsubscribe = subscribePosterCache((id, dataUrl) => {
    events.push({ id, dataUrl });
  });

  setCachedPosterByUrl(remoteUrl, VALID_JPEG_DATA_URL);
  assert.equal(getCachedPosterByUrlSync(remoteUrl), VALID_JPEG_DATA_URL);
  assert.equal(getCachedPosterSync(itemId), undefined);

  const bound = bindCachedPosterFromUrlSync(itemId, remoteUrl);
  assert.equal(bound, VALID_JPEG_DATA_URL);
  assert.equal(getCachedPosterSync(itemId), VALID_JPEG_DATA_URL);

  // Explicit setCachedPoster with a new cover notifies active subscribers
  await setCachedPoster(itemId, VALID_WEBP_DATA_URL, 'https://javct.net/media/cover-357-hd.webp');
  assert.equal(getCachedPosterSync(itemId), VALID_WEBP_DATA_URL);
  assert.equal(events.some((e) => e.id === itemId && e.dataUrl === VALID_WEBP_DATA_URL), true);

  unsubscribe();
  await clearAllCachedPosters();
});
