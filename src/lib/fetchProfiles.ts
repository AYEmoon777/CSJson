export type HeaderProfileId =
  | 'chrome-nav'
  | 'desktop-clean'
  | 'mobile-nav'
  | 'minimal-compat';

export interface HeaderBuildOptions {
  profile?: 'mobile' | 'desktop';
  customCookie?: string;
  customReferer?: string;
  customUserAgent?: string;
  acceptJsonOrXml?: boolean;
}

const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_CHROME_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const SAFARI_MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

/**
 * Ordered retry strategies for HTTP 403 / 406 / 412 responses caused by
 * contradicting Sec-Fetch/Referer headers or overly strict UA filters.
 */
export function getHeaderProfileOrder(preferred: 'mobile' | 'desktop' = 'desktop'): HeaderProfileId[] {
  return preferred === 'mobile'
    ? ['mobile-nav', 'chrome-nav', 'desktop-clean', 'minimal-compat']
    : ['chrome-nav', 'mobile-nav', 'desktop-clean', 'minimal-compat'];
}

export function buildRetryHeaders(
  url: URL,
  strategy: HeaderProfileId,
  options?: HeaderBuildOptions
): Record<string, string> {
  const htmlAccept =
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7';
  const accept = options?.acceptJsonOrXml
    ? 'application/json, application/xml, text/xml, text/html;q=0.8, */*;q=0.5'
    : htmlAccept;

  const customUa = options?.customUserAgent?.trim();
  const customRef = options?.customReferer?.trim();
  const customCookie = options?.customCookie?.trim();

  let headers: Record<string, string>;

  switch (strategy) {
    case 'chrome-nav':
      headers = {
        'User-Agent': (customUa || DESKTOP_CHROME_UA).slice(0, 300),
        Accept: accept,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Cache-Control': 'max-age=0',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': customRef ? 'same-origin' : 'none',
        'Sec-Fetch-User': '?1',
        'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
      };
      if (customRef) headers['Referer'] = customRef;
      break;

    case 'mobile-nav':
      headers = {
        'User-Agent': (customUa || MOBILE_CHROME_UA).slice(0, 300),
        Accept: accept,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': customRef ? 'same-origin' : 'none',
        'Sec-Fetch-User': '?1',
        'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
        'sec-ch-ua-mobile': '?1',
        'sec-ch-ua-platform': '"Android"',
      };
      if (customRef) headers['Referer'] = customRef;
      break;

    case 'desktop-clean':
      // Some legacy WAFs reject modern Sec-Fetch-* or sec-ch-ua headers from proxies
      headers = {
        'User-Agent': (customUa || DESKTOP_CHROME_UA).slice(0, 300),
        Accept: options?.acceptJsonOrXml
          ? 'application/json, text/plain, */*'
          : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: customRef || `${url.origin}/`,
      };
      break;

    case 'minimal-compat':
      // Safari iOS mobile UA without Chromium client hints — bypasses basic Chrome-bot signatures
      headers = {
        'User-Agent': (customUa || SAFARI_MOBILE_UA).slice(0, 300),
        Accept: options?.acceptJsonOrXml
          ? 'application/json, */*'
          : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh-Hans;q=0.9,en;q=0.7',
      };
      if (customRef) headers['Referer'] = customRef;
      break;
  }

  if (customCookie) {
    headers['Cookie'] = customCookie.slice(0, 4096);
  }
  return headers;
}

export function isWafOrBotBlock(status: number, bodySnippet: string, headers: Headers): boolean {
  if (status !== 403 && status !== 503 && status !== 429) return false;
  const server = (headers.get('server') || '').toLowerCase();
  const cfMitigated = (headers.get('cf-mitigated') || '').toLowerCase();
  if (cfMitigated.includes('challenge')) return true;
  if (server.includes('cloudflare') || server.includes('ddos-guard') || server.includes('imperva')) {
    return true;
  }
  const lower = bodySnippet.toLowerCase();
  return (
    lower.includes('just a moment') ||
    lower.includes('cf-browser-verification') ||
    lower.includes('attention required') ||
    lower.includes('access denied') ||
    lower.includes('verify you are human') ||
    lower.includes('enable javascript and cookies') ||
    lower.includes('tspd') ||
    lower.includes('captcha')
  );
}

export function formatHttpBlockError(status: number, isWaf: boolean): string {
  if (status === 403) {
    if (isWaf) {
      return '目标网站返回 HTTP 403（已拦截服务端 IP / 触发 Cloudflare 等防护验证）。请改用“外部浏览器打开”通过验证后用“一键取源码脚本”复制源码，或切换内置浏览器“直接嵌入”，或在手机新版 APK 中使用原生浏览器打开。';
    }
    return '目标网站返回 HTTP 403（拒绝服务端直接访问，可能开启了防盗链、地区限制或登录校验）。请尝试填写“高级请求头”中的 Cookie/Referer，或改用外部浏览器复制源码 / 粘贴 Copy as cURL。';
  }
  return `目标网站返回状态码 HTTP ${status}`;
}
