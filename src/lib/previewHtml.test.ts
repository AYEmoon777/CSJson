import test from 'node:test';
import assert from 'node:assert/strict';
import { rewritePreviewHtml } from './previewHtml.ts';

test('rewritePreviewHtml injects adaptive viewport, removes target=_blank, strips frame-blocking meta, and adds bridge script', () => {
  const raw = `<!doctype html><html><head>
    <meta http-equiv="X-Frame-Options" content="DENY">
    <meta http-equiv="Content-Security-Policy" content="frame-ancestors 'none'">
    <base href="https://video-demo.example/" target="_blank">
    <title>测试影视</title>
  </head><body><a href="/detail/1">影片一</a></body></html>`;

  const mobileOut = rewritePreviewHtml(raw, 'https://video-demo.example/home', {
    profile: 'mobile',
    antiBotBanner: true,
  });

  assert.equal(mobileOut.includes('X-Frame-Options'), false);
  assert.equal(mobileOut.includes('frame-ancestors'), false);
  assert.equal(mobileOut.includes('target="_blank"'), false);
  assert.ok(mobileOut.includes('name="viewport"'));
  assert.ok(mobileOut.includes('data-cs-preview-mobile="1"'));
  assert.ok(mobileOut.includes('data-cs-preview-banner="1"'));
  assert.ok(mobileOut.includes('INAPP_BROWSER_NAVIGATE'));
  assert.ok(mobileOut.includes('INAPP_BROWSER_REQUEST_HTML'));
  assert.ok(mobileOut.includes('INAPP_BROWSER_HTML_RESPONSE'));
  assert.ok(mobileOut.includes('INAPP_BROWSER_READY'));

  const desktopOut = rewritePreviewHtml('<html><head></head><body><p>OK</p></body></html>', 'https://video-demo.example/', {
    profile: 'desktop',
  });
  assert.equal(desktopOut.includes('data-cs-preview-mobile="1"'), false);
  assert.ok(desktopOut.includes('base href="https://video-demo.example/"'));
  assert.ok(desktopOut.includes('data-cs-preview-bridge="1"'));
});
