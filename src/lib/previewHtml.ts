import * as cheerio from 'cheerio';

export type PreviewUaProfile = 'mobile' | 'desktop';

function escapeHtmlAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildBridgeScript(baseUrl: string): string {
  const safeBaseJson = JSON.stringify(baseUrl).replace(/</g, '\\u003c');
  return `(function(){
  var BASE_URL = ${safeBaseJson};
  function resolveHttpUrl(raw){
    try {
      var u = new URL(raw, BASE_URL);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
    } catch (_) {}
    return null;
  }
  function postReady(){
    try {
      window.parent.postMessage({
        type: 'INAPP_BROWSER_READY',
        url: BASE_URL,
        title: document.title || ''
      }, '*');
    } catch (_) {}
  }
  document.addEventListener('click', function(ev){
    var target = ev.target;
    if (!target || !target.closest) return;
    var anchor = target.closest('a[href]');
    if (!anchor) return;
    var rawHref = anchor.getAttribute('href') || '';
    if (!rawHref || rawHref.charAt(0) === '#' || /^javascript:/i.test(rawHref)) return;
    var resolved = resolveHttpUrl(rawHref);
    if (!resolved) return;
    ev.preventDefault();
    ev.stopPropagation();
    window.parent.postMessage({ type: 'INAPP_BROWSER_NAVIGATE', url: resolved }, '*');
  }, true);
  document.addEventListener('submit', function(ev){
    var form = ev.target;
    if (!form || !form.getAttribute) return;
    var method = (form.getAttribute('method') || 'get').toLowerCase();
    if (method !== 'get') return;
    var action = form.getAttribute('action') || BASE_URL;
    var resolved = resolveHttpUrl(action);
    if (!resolved) return;
    try {
      var u = new URL(resolved);
      var fd = new FormData(form);
      fd.forEach(function(val, key){
        if (typeof val === 'string') u.searchParams.set(key, val);
      });
      ev.preventDefault();
      window.parent.postMessage({ type: 'INAPP_BROWSER_NAVIGATE', url: u.toString() }, '*');
    } catch (_) {}
  }, true);
  window.addEventListener('message', function(ev){
    var data = ev && ev.data;
    if (!data || data.type !== 'INAPP_BROWSER_REQUEST_HTML') return;
    try {
      var html = '<!doctype html>\\n' + document.documentElement.outerHTML;
      window.parent.postMessage({
        type: 'INAPP_BROWSER_HTML_RESPONSE',
        reqId: data.reqId,
        url: BASE_URL,
        title: document.title || '',
        html: html
      }, '*');
    } catch (err) {
      window.parent.postMessage({
        type: 'INAPP_BROWSER_HTML_RESPONSE',
        reqId: data.reqId,
        url: BASE_URL,
        error: String(err && err.message || '读取 DOM 失败')
      }, '*');
    }
  });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', postReady);
  } else {
    postReady();
  }
  window.addEventListener('load', postReady);
})();`;
}

/**
 * Rewrites fetched HTML so it renders adaptively inside our isolated preview
 * iframe (`sandbox="allow-scripts allow-forms"`, NO `allow-same-origin`):
 * - Strips frame-blocking meta tags (`X-Frame-Options`, `Content-Security-Policy`)
 * - Removes `target="_blank"` from `<base>` so clicks stay inside the browser
 * - Ensures a responsive `<meta name="viewport">` exists for mobile layouts
 * - Injects a lightweight `postMessage` bridge for in-app navigation, search
 *   forms, and one-tap extraction of live JS-rendered DOM HTML
 */
export function rewritePreviewHtml(
  html: string,
  baseUrl: string,
  options?: { profile?: PreviewUaProfile; antiBotBanner?: boolean }
): string {
  const profile: PreviewUaProfile = options?.profile === 'desktop' ? 'desktop' : 'mobile';
  const $ = cheerio.load(html);

  // Remove meta tags that block preview framing inside the sandboxed iframe
  $('meta[http-equiv]').each((_, el) => {
    const eq = ($(el).attr('http-equiv') || '').toLowerCase();
    if (eq === 'x-frame-options' || eq === 'content-security-policy') {
      $(el).remove();
    }
  });

  if ($('head').length === 0) {
    $.root().prepend('<head></head>');
  }
  const head = $('head').first();

  // Ensure relative assets resolve against the real target site WITHOUT target="_blank"
  const safeOriginBase = escapeHtmlAttr(baseUrl);
  const existingBase = $('base').first();
  if (existingBase.length === 0) {
    head.prepend(`<base href="${safeOriginBase}" />`);
  } else {
    existingBase.removeAttr('target');
    if (!existingBase.attr('href')) {
      existingBase.attr('href', baseUrl);
    }
  }

  // Ensure adaptive mobile viewport exists so sites scale properly on phones
  if ($('meta[name="viewport"]').length === 0) {
    head.prepend(
      '<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0" />'
    );
  }

  // Prevent wide fixed images/embeds from causing extreme horizontal scroll in mobile view
  if (profile === 'mobile') {
    head.append(
      '<style data-cs-preview-mobile="1">html,body{max-width:100%!important;overflow-x:hidden!important;}img,video,iframe{max-width:100%!important;height:auto;}</style>'
    );
  }

  // Inject anti-bot warning banner inside <body> when detected
  if (options?.antiBotBanner) {
    const banner =
      '<div data-cs-preview-banner="1" style="position:sticky;top:0;z-index:99999;background:#fef3c7;color:#92400e;border-bottom:1px solid #fcd34d;padding:10px 14px;font-family:system-ui,-apple-system,sans-serif;font-size:13px;line-height:1.5;">检测到目标站返回了人机验证页（Cloudflare / F5 TSPD）。代理无法替你过验证，请点击右上角“外部打开”通过后，使用“一键取源码脚本”复制源码；或安装新版 APK 使用内置原生浏览器。</div>';
    if ($('body').length > 0) {
      $('body').first().prepend(banner);
    }
  }

  // Inject sandbox-safe navigation & DOM extraction bridge script
  const bridge = `<script data-cs-preview-bridge="1">${buildBridgeScript(baseUrl)}</script>`;
  if ($('body').length > 0) {
    $('body').first().append(bridge);
  } else {
    head.append(bridge);
  }

  return $.html();
}
