export interface CapturedBrowserStream {
  url: string;
  referer?: string;
  origin?: string;
  streamType: 'hls' | 'mp4' | 'dash';
}

export interface NativeBrowserResult {
  url: string;
  title?: string;
  html: string;
  action: 'extract' | 'fill' | 'copy' | 'challenge_solved';
  cookies?: string;
  userAgent?: string;
  capturedStreams?: CapturedBrowserStream[];
}

export interface NativeChallengeSolveResult {
  solved: boolean;
  url?: string;
  cookies?: string;
  userAgent?: string;
  mode?: 'silent' | 'interactive' | 'cancelled';
  reason?: string;
}

export interface EphemeralHostSession {
  cookies: string;
  userAgent: string;
  solvedAt: number;
}

interface NativeBrowserPluginInterface {
  open(options: {
    url: string;
    ua?: 'mobile' | 'desktop';
    forceFresh?: boolean;
  }): Promise<NativeBrowserResult | null>;
  solveChallenge?: (options: {
    url: string;
    ua?: 'mobile' | 'desktop';
    timeoutMs?: number;
    forceFresh?: boolean;
  }) => Promise<NativeChallengeSolveResult | null>;
  clearHostCookies?: (options: { url: string }) => Promise<void>;
}

interface CapacitorWindow extends Window {
  Capacitor?: {
    isNativePlatform?: () => boolean;
    Plugins?: {
      NativeBrowser?: NativeBrowserPluginInterface;
    };
  };
}

// Ephemeral in-memory host cookie/UA cache (cleared on app exit; never persisted to disk/JSON/GitHub)
const ephemeralHostSessions = new Map<string, EphemeralHostSession>();
const inFlightChallengeSolves = new Map<string, Promise<NativeChallengeSolveResult>>();
const HOST_SESSION_TTL_MS = 25 * 60 * 1000;

const EPHEMERAL_ANTIBOT_COOKIE_PATTERNS: RegExp[] = [
  /^cf_clearance$/i,
  /^__cf_bm$/i,
  /^cf_chl_/i,
  /^_cfuvid$/i,
  /^cf_ob_info$/i,
  /^cf_use_ob$/i,
  /^__ddg(?:\d|_|$)/i,
  /^sucuri_cloudproxy_/i,
];

/**
 * Strips short-lived anti-bot/challenge cookies while preserving normal site
 * session/gate cookies (e.g. session_gate, login cookies, preferences).
 */
export function stripEphemeralAntiBotCookies(cookieHeader?: string): string {
  if (!cookieHeader) return '';
  const kept: string[] = [];
  for (const seg of cookieHeader.split(';')) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    if (!name) continue;
    if (EPHEMERAL_ANTIBOT_COOKIE_PATTERNS.some((re) => re.test(name))) {
      continue;
    }
    kept.push(trimmed);
  }
  return kept.join('; ');
}

function extractHostname(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function saveEphemeralHostSession(
  rawUrl: string,
  cookies?: string,
  userAgent?: string
): void {
  const host = extractHostname(rawUrl);
  const cleanCookies = (cookies || '').replace(/[\r\n]+/g, ' ').trim();
  const cleanUa = (userAgent || '').replace(/[\r\n]+/g, ' ').trim();
  if (!host || (!cleanCookies && !cleanUa)) return;

  const existing = ephemeralHostSessions.get(host);
  ephemeralHostSessions.set(host, {
    cookies: cleanCookies || existing?.cookies || '',
    userAgent: cleanUa || existing?.userAgent || '',
    solvedAt: Date.now(),
  });
}

export function getEphemeralHostSession(rawUrl: string): EphemeralHostSession | null {
  const host = extractHostname(rawUrl);
  if (!host) return null;
  const entry = ephemeralHostSessions.get(host);
  if (!entry) return null;
  if (Date.now() - entry.solvedAt > HOST_SESSION_TTL_MS) {
    ephemeralHostSessions.delete(host);
    return null;
  }
  return entry;
}

/**
 * Clears cached in-memory session AND native Android WebView cookies strictly
 * for the given site hostname (never touches unrelated websites).
 */
export async function clearEphemeralHostSession(rawUrl: string): Promise<void> {
  const host = extractHostname(rawUrl);
  if (host) {
    ephemeralHostSessions.delete(host);
  }
  const plugin = getNativeBrowserPlugin();
  if (plugin && typeof plugin.clearHostCookies === 'function') {
    try {
      await plugin.clearHostCookies({ url: rawUrl });
    } catch {
      // ignore native cookie clear failures
    }
  }
}

export function clearEphemeralHostSessions(): void {
  ephemeralHostSessions.clear();
}

function getNativeBrowserPlugin(): NativeBrowserPluginInterface | null {
  if (typeof window === 'undefined') return null;
  const cap = (window as CapacitorWindow).Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  const plugin = cap.Plugins?.NativeBrowser;
  return plugin && typeof plugin.open === 'function' ? plugin : null;
}

/**
 * Returns true when running inside the Android Capacitor APK with our native
 * full-featured Chromium WebView browser plugin registered.
 */
export function isNativeBrowserAvailable(): boolean {
  return getNativeBrowserPlugin() !== null;
}

/**
 * Returns true when the native APK supports automatic silent-first anti-bot
 * challenge solving (falling back to auto-closing interactive WebView if needed).
 */
export function isNativeAutoChallengeAvailable(): boolean {
  const plugin = getNativeBrowserPlugin();
  return Boolean(plugin && typeof plugin.solveChallenge === 'function');
}

/**
 * Opens the target website inside the real native Android WebView browser
 * (direct phone network, full cookies, JS, Cloudflare challenge support,
 * adaptive layout, back/forward/reload, UA switch, and 1-tap DOM extraction).
 */
export async function openNativeBrowser(options: {
  url: string;
  ua?: 'mobile' | 'desktop';
  forceFresh?: boolean;
}): Promise<NativeBrowserResult | null> {
  const plugin = getNativeBrowserPlugin();
  if (!plugin) return null;
  if (options.forceFresh) {
    await clearEphemeralHostSession(options.url);
  }
  const result = await plugin.open({
    url: options.url,
    ua: options.ua || 'mobile',
    ...(options.forceFresh ? { forceFresh: true } : {}),
  });
  if (!result || !result.url) return null;
  if (result.cookies || result.userAgent) {
    saveEphemeralHostSession(result.url, result.cookies, result.userAgent);
  }
  return result;
}

/**
 * Automatically clears an anti-bot JS challenge on Android APK using a hidden
 * WebView first (escalating to auto-closing InAppBrowserActivity only if manual
 * interaction is required). Concurrent calls for the same host share one solve.
 * When `forceFresh` is true, clears ONLY that host's stale cookies before solving.
 */
export async function solveNativeChallenge(options: {
  url: string;
  ua?: 'mobile' | 'desktop';
  timeoutMs?: number;
  useExactUrl?: boolean;
  forceFresh?: boolean;
}): Promise<NativeChallengeSolveResult> {
  const plugin = getNativeBrowserPlugin();
  if (!plugin || typeof plugin.solveChallenge !== 'function') {
    return { solved: false, reason: 'unavailable' };
  }
  const host = extractHostname(options.url);
  if (!host) {
    return { solved: false, reason: 'invalid_url' };
  }

  let challengeUrl = options.url;
  if (!options.useExactUrl) {
    try {
      challengeUrl = `${new URL(options.url).origin}/`;
    } catch {
      challengeUrl = options.url;
    }
  }

  const solveKey = options.forceFresh ? `${host}:fresh` : host;
  const existing = inFlightChallengeSolves.get(solveKey);
  if (existing) return existing;

  const task = (async () => {
    if (options.forceFresh) {
      await clearEphemeralHostSession(challengeUrl);
    }
    const res = await plugin.solveChallenge!({
      url: challengeUrl,
      ua: options.ua || 'mobile',
      timeoutMs: options.timeoutMs ?? 14000,
      ...(options.forceFresh ? { forceFresh: true } : {}),
    });
    if (res?.solved) {
      saveEphemeralHostSession(res.url || challengeUrl, res.cookies, res.userAgent);
      return res;
    }
    return res || { solved: false, reason: 'empty_result' };
  })()
    .catch(() => ({ solved: false, reason: 'plugin_error' as const }))
    .finally(() => {
      inFlightChallengeSolves.delete(solveKey);
    });

  inFlightChallengeSolves.set(solveKey, task);
  return task;
}
