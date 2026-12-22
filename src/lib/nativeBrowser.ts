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
  action: 'extract' | 'fill' | 'copy';
  cookies?: string;
  userAgent?: string;
  capturedStreams?: CapturedBrowserStream[];
}

interface NativeBrowserPluginInterface {
  open(options: { url: string; ua?: 'mobile' | 'desktop' }): Promise<NativeBrowserResult | null>;
}

interface CapacitorWindow extends Window {
  Capacitor?: {
    isNativePlatform?: () => boolean;
    Plugins?: {
      NativeBrowser?: NativeBrowserPluginInterface;
    };
  };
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
  return result;
}
