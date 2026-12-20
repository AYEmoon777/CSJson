const STORAGE_API_BASE_KEY = 'cloudstream_forge_api_base_url_v1';
const RAW_ENV_API_BASE = (import.meta.env?.VITE_API_BASE_URL || '').trim().replace(/\/+$/, '');

export function normalizeApiBaseUrl(raw: string): { ok: boolean; url: string; error?: string } {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { ok: true, url: '' };
  }
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, url: '', error: '后端地址仅支持 http:// 或 https:// 协议' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, url: '', error: '后端地址不能包含账号密码信息' };
    }
    return { ok: true, url: parsed.origin };
  } catch {
    return { ok: false, url: '', error: '后端地址格式不正确，请输入完整域名（如 https://example.run.app）' };
  }
}

function getSafeEnvApiBase(): string {
  if (!/^https?:\/\//i.test(RAW_ENV_API_BASE)) {
    return '';
  }
  const normalized = normalizeApiBaseUrl(RAW_ENV_API_BASE);
  return normalized.ok ? normalized.url : '';
}

export function getApiBaseUrl(): string {
  try {
    const saved = localStorage.getItem(STORAGE_API_BASE_KEY)?.trim();
    if (saved) {
      const normalized = normalizeApiBaseUrl(saved);
      if (normalized.ok && normalized.url) return normalized.url;
    }
  } catch {
    // ignore storage errors
  }
  return getSafeEnvApiBase();
}

export function setApiBaseUrl(raw: string): { ok: boolean; url: string; error?: string } {
  const normalized = normalizeApiBaseUrl(raw);
  if (!normalized.ok) return normalized;
  try {
    if (normalized.url) {
      localStorage.setItem(STORAGE_API_BASE_KEY, normalized.url);
    } else {
      localStorage.removeItem(STORAGE_API_BASE_KEY);
    }
  } catch {
    // ignore storage errors
  }
  return normalized;
}

export function clearApiBaseUrl(): void {
  try {
    localStorage.removeItem(STORAGE_API_BASE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function apiUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBaseUrl();
  return base ? `${base}${normalizedPath}` : normalizedPath;
}
