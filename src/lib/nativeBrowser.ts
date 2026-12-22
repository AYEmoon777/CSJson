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
  open(options: { url: string; ua?: 'mobile' | 'desktop' }): Promise<NativeBrowserResult | null>;
  solveChallenge?: (options: {
    url: string;
    ua?: 'mobile' | 'desktop';
    timeoutMs?: number;
  }) => Promise<NativeChallengeSolveResult | null>;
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
}): Promise<NativeBrowserResult | null> {
  const plugin = getNativeBrowserPlugin();
  if (!plugin) return null;
  const result = await plugin.open({
    url: options.url,
    ua: options.ua || 'mobile',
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
 */
export async function solveNativeChallenge(options: {
  url: string;
  ua?: 'mobile' | 'desktop';
  timeoutMs?: number;
  useExactUrl?: boolean;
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

  const existing = inFlightChallengeSolves.get(host);
  if (existing) return existing;

  const task = plugin
    .solveChallenge({
      url: challengeUrl,
      ua: options.ua || 'mobile',
      timeoutMs: options.timeoutMs ?? 14000,
    })
    .then((res) => {
      if (res?.solved) {
        saveEphemeralHostSession(res.url || challengeUrl, res.cookies, res.userAgent);
        return res;
      }
      return res || { solved: false, reason: 'empty_result' };
    })
    .catch(() => ({ solved: false, reason: 'plugin_error' }))
    .finally(() => {
      inFlightChallengeSolves.delete(host);
    });

  inFlightChallengeSolves.set(host, task);
  return task;
}
