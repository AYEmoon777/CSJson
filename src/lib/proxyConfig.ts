export interface Socks5ProxyConfig {
  enabled: boolean;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface ProxyTestResult {
  ok: boolean;
  latencyMs?: number;
  message: string;
  authMethod?: 'none' | 'userpass';
}

export interface ProxyPortPreset {
  label: string;
  port: number;
  hint: string;
}

export const PROXY_STORAGE_KEY = 'cloudstream_forge_socks5_proxy_v1';
export const PROXY_REQUEST_HEADER = 'X-StreamForge-Proxy';

export const DEFAULT_PROXY_CONFIG: Socks5ProxyConfig = {
  enabled: false,
  host: '127.0.0.1',
  port: 10808,
  username: '',
  password: '',
};

export const PROXY_PORT_PRESETS: ProxyPortPreset[] = [
  { label: '10808', port: 10808, hint: 'v2rayNG / v2rayN' },
  { label: '7890', port: 7890, hint: 'Clash / Mihomo' },
  { label: '1080', port: 1080, hint: 'SOCKS5 标准' },
  { label: '2080', port: 2080, hint: 'NekoBox / sing-box' },
];

const BLOCKED_PROXY_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
]);

// Strict safe host pattern: IPv4, hostname, or IPv6 literal (no scheme, path, query, whitespace, or control chars)
const SAFE_PROXY_HOST_RE = /^[a-zA-Z0-9.-]{1,253}$/;
const SAFE_IPV6_HOST_RE = /^[0-9a-fA-F:]{2,45}$/;

export function validateProxyHostPort(
  rawHost: string,
  rawPort: number | string
): { ok: true; host: string; port: number } | { ok: false; error: string } {
  const trimmed = String(rawHost || '')
    .trim()
    .replace(/^\[|\]$/g, '');
  if (!trimmed) {
    return { ok: false, error: '请输入 SOCKS5 代理地址（例如 127.0.0.1）' };
  }
  if (trimmed.length > 253) {
    return { ok: false, error: '代理地址长度过长' };
  }
  if (/[\s/@\\?#]/.test(trimmed) || trimmed.includes('://')) {
    return { ok: false, error: '代理地址只需填写主机名或 IP，不要包含协议头或路径' };
  }
  const lower = trimmed.toLowerCase();
  if (BLOCKED_PROXY_HOSTS.has(lower) || lower.startsWith('169.254.')) {
    return { ok: false, error: '该地址为系统保留元数据网段，禁止作为代理主机' };
  }
  const isIpv6 = trimmed.includes(':');
  if (isIpv6) {
    if (!SAFE_IPV6_HOST_RE.test(trimmed)) {
      return { ok: false, error: 'IPv6 代理地址格式无效' };
    }
  } else {
    if (!SAFE_PROXY_HOST_RE.test(trimmed) || trimmed.startsWith('.') || trimmed.endsWith('.')) {
      return { ok: false, error: '代理主机名或 IP 格式无效' };
    }
  }

  const portNum = typeof rawPort === 'number' ? rawPort : Number.parseInt(String(rawPort).trim(), 10);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return { ok: false, error: 'SOCKS5 端口必须在 1 到 65535 之间' };
  }

  return { ok: true, host: trimmed, port: portNum };
}

export function normalizeProxyConfig(raw: unknown): Socks5ProxyConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_PROXY_CONFIG };
  }
  const obj = raw as Record<string, unknown>;
  const rawHost = typeof obj.host === 'string' && obj.host.trim() ? obj.host.trim() : DEFAULT_PROXY_CONFIG.host;
  const parsedPort =
    typeof obj.port === 'number'
      ? obj.port
      : typeof obj.port === 'string'
        ? Number.parseInt(obj.port, 10)
        : DEFAULT_PROXY_CONFIG.port;
  const validated = validateProxyHostPort(rawHost, parsedPort);
  const host = validated.ok ? validated.host : DEFAULT_PROXY_CONFIG.host;
  const port = validated.ok ? validated.port : DEFAULT_PROXY_CONFIG.port;
  const username =
    typeof obj.username === 'string' ? obj.username.trim().slice(0, 128) : '';
  const password =
    typeof obj.password === 'string' ? obj.password.slice(0, 128) : '';

  return {
    enabled: Boolean(obj.enabled) && validated.ok,
    host,
    port,
    username,
    password,
  };
}

let activeProxyConfigCache: Socks5ProxyConfig = { ...DEFAULT_PROXY_CONFIG };
const proxyListeners = new Set<(cfg: Socks5ProxyConfig) => void>();

export function loadProxyConfig(): Socks5ProxyConfig {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { ...activeProxyConfigCache };
  }
  try {
    const raw = window.localStorage.getItem(PROXY_STORAGE_KEY);
    if (!raw) {
      activeProxyConfigCache = { ...DEFAULT_PROXY_CONFIG };
      return { ...activeProxyConfigCache };
    }
    const parsed = JSON.parse(raw) as unknown;
    const normalized = normalizeProxyConfig(parsed);
    activeProxyConfigCache = normalized;
    return { ...normalized };
  } catch {
    activeProxyConfigCache = { ...DEFAULT_PROXY_CONFIG };
    return { ...activeProxyConfigCache };
  }
}

export function getActiveProxyConfig(): Socks5ProxyConfig {
  return { ...activeProxyConfigCache };
}

export function setActiveProxyConfig(cfg: Socks5ProxyConfig, persist = true): Socks5ProxyConfig {
  const normalized = normalizeProxyConfig(cfg);
  activeProxyConfigCache = normalized;
  if (persist && typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(PROXY_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Ignore storage quota errors
    }
  }
  for (const listener of proxyListeners) {
    try {
      listener({ ...normalized });
    } catch {
      // Ignore listener errors
    }
  }
  return { ...normalized };
}

export function subscribeProxyConfig(listener: (cfg: Socks5ProxyConfig) => void): () => void {
  proxyListeners.add(listener);
  return () => {
    proxyListeners.delete(listener);
  };
}

/**
 * By default, all sites route through SOCKS5 proxy unless explicitly opted out (`useProxy === false`).
 */
export function isSiteProxyEnabled(site?: { useProxy?: boolean } | null): boolean {
  return site?.useProxy !== false;
}

export function shouldUseProxyForRequest(
  useProxy: boolean = true,
  proxyConfig?: Socks5ProxyConfig
): boolean {
  const cfg = proxyConfig ?? activeProxyConfigCache;
  if (!cfg.enabled || useProxy === false) return false;
  return validateProxyHostPort(cfg.host, cfg.port).ok;
}

export function shouldUseProxyForSite(
  site?: { useProxy?: boolean } | null,
  proxyConfig?: Socks5ProxyConfig
): boolean {
  return shouldUseProxyForRequest(isSiteProxyEnabled(site), proxyConfig);
}

function utf8ToBase64(text: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(text, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function encodeProxyHeaderValue(cfg: Socks5ProxyConfig): string {
  const payload: Record<string, unknown> = {
    host: cfg.host,
    port: cfg.port,
  };
  if (cfg.username) {
    payload.username = cfg.username;
    if (cfg.password) {
      payload.password = cfg.password;
    }
  }
  return utf8ToBase64(JSON.stringify(payload));
}

export function buildProxyRequestHeaders(
  useProxy: boolean = true,
  proxyConfig?: Socks5ProxyConfig
): Record<string, string> {
  const cfg = proxyConfig ?? activeProxyConfigCache;
  if (!shouldUseProxyForRequest(useProxy, cfg)) {
    return {};
  }
  return {
    [PROXY_REQUEST_HEADER]: encodeProxyHeaderValue(cfg),
  };
}

/**
 * Collects unique hostnames of all sites configured for direct routing (`useProxy === false`)
 * so Android WebView ProxyController can bypass SOCKS5 for those domains automatically.
 */
export function collectDirectHostList(
  workspaces: Array<{
    sites: Array<{
      mainUrl?: string;
      homePageUrl?: string;
      useProxy?: boolean;
      streamHints?: { iframeHosts?: string[] };
    }>;
  }>
): string[] {
  const hosts = new Set<string>();
  const addUrlHost = (raw?: string) => {
    if (!raw || typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
      const parsed = new URL(candidate);
      const hostname = parsed.hostname.toLowerCase();
      if (!hostname || hostname === 'localhost' || hostname === '127.0.0.1') return;
      hosts.add(hostname);
      if (hostname.startsWith('www.')) {
        hosts.add(hostname.slice(4));
      }
    } catch {
      // Ignore malformed URLs
    }
  };

  for (const ws of workspaces) {
    for (const site of ws.sites || []) {
      if (site.useProxy !== false) continue;
      addUrlHost(site.mainUrl);
      addUrlHost(site.homePageUrl);
      for (const iframeHost of site.streamHints?.iframeHosts || []) {
        addUrlHost(iframeHost);
      }
    }
  }

  return Array.from(hosts).sort();
}

export function formatProxyEndpointLabel(cfg: Socks5ProxyConfig): string {
  if (!cfg.enabled) return '未启用';
  const host = cfg.host.includes(':') ? `[${cfg.host}]` : cfg.host;
  return `${host}:${cfg.port}`;
}
