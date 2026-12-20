import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRetryHeaders,
  formatHttpBlockError,
  getHeaderProfileOrder,
  isWafOrBotBlock,
} from './fetchProfiles.ts';

test('getHeaderProfileOrder rotates through 4 distinct realistic browser header strategies', () => {
  const mobileOrder = getHeaderProfileOrder('mobile');
  assert.equal(mobileOrder.length, 4);
  assert.equal(mobileOrder[0], 'mobile-nav');
  assert.equal(new Set(mobileOrder).size, 4);

  const desktopOrder = getHeaderProfileOrder('desktop');
  assert.equal(desktopOrder[0], 'chrome-nav');
  assert.ok(desktopOrder.includes('minimal-compat'));
});

test('buildRetryHeaders avoids contradicting Sec-Fetch-Site: same-origin without Referer on cold load', () => {
  const url = new URL('https://video-example.org/');
  const navHeaders = buildRetryHeaders(url, 'chrome-nav');
  assert.equal(navHeaders['Sec-Fetch-Site'], 'none');
  assert.equal(navHeaders['Referer'], undefined);
  assert.ok(navHeaders['sec-ch-ua']);
  assert.equal(navHeaders['Upgrade-Insecure-Requests'], '1');

  const withRef = buildRetryHeaders(url, 'chrome-nav', {
    customReferer: 'https://video-example.org/',
    customCookie: 'sid=abc',
  });
  assert.equal(withRef['Sec-Fetch-Site'], 'same-origin');
  assert.equal(withRef['Referer'], 'https://video-example.org/');
  assert.equal(withRef['Cookie'], 'sid=abc');

  const minimal = buildRetryHeaders(url, 'minimal-compat');
  assert.equal(minimal['Sec-Fetch-Site'], undefined);
  assert.equal(minimal['sec-ch-ua'], undefined);
  assert.ok(minimal['User-Agent'].includes('iPhone'));
});

test('isWafOrBotBlock detects Cloudflare/WAF 403 challenges and formats clear Chinese error messages', () => {
  const cfHeaders = new Headers({ server: 'cloudflare', 'cf-mitigated': 'challenge' });
  assert.equal(isWafOrBotBlock(403, '<html>Just a moment...</html>', cfHeaders), true);
  assert.equal(isWafOrBotBlock(403, '<html>Forbidden</html>', new Headers()), false);
  assert.equal(isWafOrBotBlock(404, '<html>Not found</html>', cfHeaders), false);

  const wafMsg = formatHttpBlockError(403, true);
  assert.ok(wafMsg.includes('HTTP 403'));
  assert.ok(wafMsg.includes('Cloudflare'));
  const plainMsg = formatHttpBlockError(403, false);
  assert.ok(plainMsg.includes('HTTP 403'));
  assert.ok(plainMsg.includes('Cookie'));
});
