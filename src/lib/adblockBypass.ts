export interface AdblockBypassSignals {
  /** Safe literal anti-adblock cookie flags discovered in site JS (`name=value`). */
  cookies: string[];
  /** Same-origin anti-adblock check/beacon endpoints discovered in site JS. */
  beaconEndpoints: Array<{ url: string; method: 'GET' | 'POST' }>;
}

export interface AdblockBypassParamStage {
  label: string;
  extra: Record<string, string>;
}

export const ADBLOCK_BYPASS_PARAM_STAGES: AdblockBypassParamStage[] = [
  { label: 'ab=0', extra: { ab: '0' } },
  {
    label: 'ab=0,adb=0,adblock=0,noad=1',
    extra: { ab: '0', adb: '0', adblock: '0', noad: '1' },
  },
];

// Tracks origins whose anti-adblock session check has already executed during this app session
const warmedAdblockOrigins = new Map<string, number>();

function normalizeOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function markAdblockWarmed(rawUrl: string): void {
  const origin = normalizeOrigin(rawUrl);
  if (origin) {
    warmedAdblockOrigins.set(origin, Date.now());
  }
}

export function isAdblockWarmed(rawUrl: string): boolean {
  const origin = normalizeOrigin(rawUrl);
  if (!origin) return false;
  return warmedAdblockOrigins.has(origin);
}

export function clearAdblockWarmed(rawUrl: string): void {
  const origin = normalizeOrigin(rawUrl);
  if (origin) {
    warmedAdblockOrigins.delete(origin);
  }
}

export function clearAllAdblockWarmed(): void {
  warmedAdblockOrigins.clear();
}

/**
 * Returns true when a dynamic player JSON/text response indicates an anti-adblock
 * rejection (e.g. `E_ADBLOCK`, `"adblock":true`, or explicit adblock error message).
 */
export function isAdblockErrorPayload(
  rawText: string,
  parsed?: { code?: unknown; msg?: unknown; message?: unknown; error?: unknown; adblock?: unknown }
): boolean {
  if (parsed) {
    if (parsed.adblock === true) return true;
    const codeStr =
      typeof parsed.code === 'string' || typeof parsed.code === 'number'
        ? String(parsed.code).trim()
        : '';
    const msgStr =
      typeof parsed.msg === 'string'
        ? parsed.msg
        : typeof parsed.message === 'string'
          ? parsed.message
          : typeof parsed.error === 'string'
            ? parsed.error
            : '';
    if (/e?_?adblock|\badblock\b/i.test(codeStr) || /e?_?adblock|\badblock\b/i.test(msgStr)) {
      return true;
    }
  }
  return /e?_?adblock|"adblock"\s*:\s*true/i.test(rawText || '');
}

const SAFE_ADBLOCK_COOKIE_NAME_RE =
  /^(?:ab|adb|adblock|ad_block|noad|no_ad|ads_ok|ad_ok|anti_?ad|ad_?check|player_?ok|ab_?pass|ab_?ok)$/i;

/**
 * Scans site JS/HTML for safe literal anti-adblock cookie flags and lightweight
 * same-origin anti-adblock beacon endpoints so pure-HTTP requests can satisfy
 * simple checks before escalating to silent WebView warm-up.
 */
export function extractAdblockBypassSignals(
  scriptSource: string,
  originUrl: string
): AdblockBypassSignals {
  const cookies: string[] = [];
  const seenCookies = new Set<string>();
  const beaconEndpoints: Array<{ url: string; method: 'GET' | 'POST' }> = [];
  const seenEndpoints = new Set<string>();

  if (!scriptSource) {
    return { cookies, beaconEndpoints };
  }

  // 1. Safe literal `document.cookie = "ab=0; ..."` flags
  const cookieAssignRe = /document\.cookie\s*=\s*["']([^"';]+)(?:;[^"']*)?["']/gi;
  let cm: RegExpExecArray | null;
  while ((cm = cookieAssignRe.exec(scriptSource)) !== null) {
    const pair = (cm[1] || '').trim();
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (!name || !val || val.length > 32) continue;
    if (!SAFE_ADBLOCK_COOKIE_NAME_RE.test(name)) continue;
    if (/[^\w.-]/.test(val)) continue;
    const normalized = `${name}=${val}`;
    if (!seenCookies.has(name.toLowerCase())) {
      seenCookies.add(name.toLowerCase());
      cookies.push(normalized);
    }
  }

  // 2. Same-origin lightweight anti-adblock beacon endpoints (e.g. /ajax/ab-check, /api/adblock)
  const origin = normalizeOrigin(originUrl);
  if (origin) {
    const endpointRe =
      /(?:fetch\s*\(\s*|\$\.(?:(post|get)|ajax)\s*\(\s*(?:\{[^}]{0,120}\burl\s*:\s*)?)['"](\/(?:ajax|api)\/[a-z0-9/_-]*(?:adblock|ad[_-]?check|ab[_-]?check|ab[_-]?pass|noad|anti[_-]?ad|\bab\b)[a-z0-9/_-]*)['"]/gi;
    let em: RegExpExecArray | null;
    while ((em = endpointRe.exec(scriptSource)) !== null && beaconEndpoints.length < 3) {
      const path = (em[2] || '').trim();
      if (!path || /player|search|login|logout|delete|remove/i.test(path)) continue;
      const fullUrl = `${origin}${path.startsWith('/') ? '' : '/'}${path}`;
      const ctx = scriptSource.slice(Math.max(0, em.index - 40), em.index + 240);
      const isPost =
        (em[1] || '').toLowerCase() === 'post' ||
        /\b(?:method|type)\s*:\s*['"]POST['"]/i.test(ctx);
      const method: 'GET' | 'POST' = isPost ? 'POST' : 'GET';
      const key = `${method}:${fullUrl}`;
      if (!seenEndpoints.has(key)) {
        seenEndpoints.add(key);
        beaconEndpoints.push({ url: fullUrl, method });
      }
    }
  }

  return { cookies, beaconEndpoints };
}
