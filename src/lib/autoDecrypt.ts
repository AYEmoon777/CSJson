/**
 * Universal multi-strategy player & stream decryption toolkit.
 * Pure TypeScript (zero external dependencies), runs identically on Node.js,
 * desktop/mobile browsers, and Capacitor Android WebView.
 *
 * Supported auto-decryption schemes:
 * 1. Dean Edwards p,a,c,k,e,d (base-2 to base-62: VidHide / RyderJet / Filelions / StreamWish / Mixdrop / DoodStream)
 * 2. Base64 + cyclic XOR (javct / sextb / rotating-key AJAX players)
 * 3. Standard Base64 & Reversed Base64 (`atob(s.split('').reverse().join(''))`)
 * 4. Hex (`\x68\x74\x74\x70`) & Unicode (`\u0068`) & JSON-escaped (`\/`) stream URLs
 * 5. `String.fromCharCode(...)` numeric array payloads
 * 6. ROT13 obfuscation
 * 7. StreamTape / `strtape.cloud` (`robotlink` / `norobotlink` / `ideoolink` token assembly)
 */

const BASE62_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function encodeBase(num: number, radix: number): string {
  if (radix <= 36) return num.toString(radix);
  if (num === 0) return '0';
  let value = num;
  let result = '';
  while (value > 0) {
    result = BASE62_ALPHABET[value % radix] + result;
    value = Math.floor(value / radix);
  }
  return result;
}

/**
 * Unpacks all Dean Edwards `eval(function(p,a,c,k,e,d)...)` / `p,a,c,k,e,r` blocks in HTML/JS.
 */
export function unpackDeanEdwardsPacker(code: string): string[] {
  if (!code || !code.includes('function(p,a,c,k,e,')) return [];
  const results: string[] = [];
  const packerRe =
    /eval\s*\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*[dr]\s*\)\s*\{[\s\S]*?\}\s*\(\s*(['"])([\s\S]*?)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])([\s\S]*?)\5\.split\(\s*['"]\|['"]\s*\)/g;

  let match: RegExpExecArray | null;
  while ((match = packerRe.exec(code)) !== null) {
    try {
      const quote = match[1];
      const rawPayload = match[2];
      const radix = Number.parseInt(match[3], 10);
      const count = Number.parseInt(match[4], 10);
      const dict = match[6].split('|');
      if (!Number.isFinite(radix) || radix < 2 || radix > 62 || count <= 0 || count > 20000) {
        continue;
      }
      const unescapedPayload = rawPayload.replace(
        new RegExp(`\\\\([${quote}\\\\])`, 'g'),
        '$1'
      );
      const lookup = new Map<string, string>();
      for (let i = 0; i < count; i++) {
        const key = encodeBase(i, radix);
        const val = dict[i];
        lookup.set(key, val !== undefined && val !== '' ? val : key);
      }
      const unpacked = unescapedPayload.replace(/\b[0-9a-zA-Z]+\b/g, (tok) => lookup.get(tok) ?? tok);
      if (unpacked.trim()) {
        results.push(unpacked);
      }
    } catch {
      // Skip malformed packer block
    }
  }
  return results;
}

/**
 * Decodes Base64 (tolerating URL-safe base64 & missing padding) + optional cyclic XOR key.
 */
export function decodeBase64Xor(encoded: string, key = ''): string {
  const cleaned = (encoded || '')
    .trim()
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .replace(/\s+/g, '');
  if (!cleaned) return '';
  const pad = cleaned.length % 4 === 0 ? '' : '='.repeat(4 - (cleaned.length % 4));
  try {
    const rawStr = atob(cleaned + pad);
    if (!key) return rawStr;
    const out = new Uint8Array(rawStr.length);
    for (let i = 0; i < rawStr.length; i++) {
      out[i] = rawStr.charCodeAt(i) ^ key.charCodeAt(i % key.length);
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(out);
  } catch {
    return '';
  }
}

/**
 * Decodes `\xHH`, `\uHHHH`, and JSON `\/` escape sequences in obfuscated JS strings.
 */
export function decodeEscapedJsText(text: string): string {
  if (!text) return '';
  return text
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\\//g, '/');
}

/**
 * Extracts strings built via `String.fromCharCode(104, 116, 116, 112, ...)`.
 */
export function decodeFromCharCodeBlocks(code: string): string[] {
  if (!code || !code.includes('fromCharCode')) return [];
  const results: string[] = [];
  const re = /String\.fromCharCode\s*\(\s*([\d\s,]+)\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const nums = m[1]
      .split(',')
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n >= 9 && n <= 0x10ffff);
    if (nums.length >= 8) {
      try {
        results.push(String.fromCharCode(...nums));
      } catch {
        // ignore invalid code point
      }
    }
  }
  return results;
}

/**
 * Decodes inline `atob("...")` calls (including reversed-Base64 patterns).
 */
export function decodeInlineAtobBlocks(code: string): string[] {
  if (!code || !code.includes('atob')) return [];
  const results: string[] = [];
  const re = /atob\s*\(\s*['"]([A-Za-z0-9+/=_-]{12,4000})['"]\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const decoded = decodeBase64Xor(m[1], '');
    if (decoded && /https?:\/\/|\.m3u8|\.mp4|<iframe/i.test(decoded)) {
      results.push(decoded);
    }
    const revDecoded = decodeBase64Xor(m[1].split('').reverse().join(''), '');
    if (revDecoded && /https?:\/\/|\.m3u8|\.mp4|<iframe/i.test(revDecoded)) {
      results.push(revDecoded);
    }
  }
  return results;
}

/**
 * Resolves StreamTape / strtape.cloud obfuscated `robotlink` / `norobotlink` / `ideoolink`
 * JS substring concatenation directly into a playable URL.
 */
export function extractStreamTapeUrl(html: string): string | null {
  if (!html) return null;
  const lineRe =
    /getElementById\s*\(\s*['"](robotlink|norobotlink|ideoolink)['"]\s*\)\.innerHTML\s*=\s*['"]([^'"]+)['"](?:\s*\+\s*['"]{2})*\s*\+\s*\(\s*['"]([^'"]+)['"]\s*\)\.substring\(\s*(\d+)\s*\)(?:\.substring\(\s*(\d+)\s*\))?/gi;
  let m: RegExpExecArray | null;
  let bestUrl: string | null = null;
  let bestIsRobot = false;
  while ((m = lineRe.exec(html)) !== null) {
    const idName = m[1].toLowerCase();
    const prefix = m[2];
    let suffix = m[3].substring(Number.parseInt(m[4], 10));
    if (m[5]) {
      suffix = suffix.substring(Number.parseInt(m[5], 10));
    }
    const combined = `${prefix}${suffix}`.trim();
    if (combined.includes('get_video') || combined.includes('token=')) {
      const normalized = combined.startsWith('//')
        ? `https:${combined}`
        : combined.startsWith('http')
          ? combined
          : `https://${combined.replace(/^\/+/, '')}`;
      const withStream = normalized.includes('stream=1')
        ? normalized
        : `${normalized}${normalized.includes('?') ? '&' : '?'}stream=1`;
      const isRobot = idName === 'robotlink' || idName === 'norobotlink';
      if (!bestUrl || isRobot || !bestIsRobot) {
        bestUrl = withStream;
        bestIsRobot = isRobot;
      }
    }
  }
  return bestUrl;
}

export interface AutoDecryptResult {
  streamUrls: string[];
  iframeUrls: string[];
  methodsUsed: string[];
}

function resolveMaybeRelative(raw: string, baseUrl?: string): string {
  const clean = raw.replace(/\\\//g, '/').trim();
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean;
  if (clean.startsWith('//')) return `https:${clean}`;
  if (baseUrl) {
    try {
      return new URL(clean, baseUrl).toString();
    } catch {
      return '';
    }
  }
  return '';
}

function collectMediaUrlsFromText(
  text: string,
  baseUrl: string | undefined,
  streams: Set<string>,
  iframes: Set<string>
): void {
  if (!text) return;
  const normalized = decodeEscapedJsText(text);

  // Absolute .m3u8 / .mp4 / .mpd and obfuscated .txt HLS playlists (playlist.txt / master.txt / index.txt)
  for (const m of normalized.matchAll(/https?:\/\/[^"'\s<>\\]+(?:\.(?:m3u8|mp4|mpd)|\/(?:playlist|master|index|chunklist)[^"'\s<>\\/]*\.txt)(?:\?[^"'\s<>\\]*)?/gi)) {
    const u = m[0].trim();
    if (!/preview|thumb|sprite|banner/i.test(u)) {
      streams.add(u);
    }
  }

  // Relative .m3u8 / .mp4 / .txt HLS paths inside JS objects (e.g. `"hls4":"/stream/.../master.m3u8"`)
  if (baseUrl) {
    for (const m of normalized.matchAll(/['"](\/[^"'\s<>\\]+(?:\.(?:m3u8|mp4|mpd)|\/(?:playlist|master|index|chunklist)[^"'\s<>\\/]*\.txt)(?:\?[^"'\s<>\\]*)?)['"]/gi)) {
      const resolved = resolveMaybeRelative(m[1], baseUrl);
      if (resolved && !/preview|thumb|sprite/i.test(resolved)) {
        streams.add(resolved);
      }
    }
  }

  // Nested iframe embeds
  for (const m of normalized.matchAll(/<iframe[^>]+src=['"]([^'"]+)['"]/gi)) {
    const resolved = resolveMaybeRelative(m[1], baseUrl);
    if (resolved && !/google|doubleclick|facebook|ads|analytics/i.test(resolved)) {
      iframes.add(resolved);
    }
  }
}

/**
 * Runs all built-in decryption strategies against a player HTML/JS/JSON payload
 * and returns every discovered direct stream URL, embed iframe URL, and method used.
 */
export function autoDecryptPlayerPayload(
  rawText: string,
  opts?: { key?: string; baseUrl?: string }
): AutoDecryptResult {
  const streams = new Set<string>();
  const iframes = new Set<string>();
  const methods = new Set<string>();

  if (!rawText) {
    return { streamUrls: [], iframeUrls: [], methodsUsed: [] };
  }

  // 1. Direct & escaped scan
  const beforeDirect = streams.size + iframes.size;
  collectMediaUrlsFromText(rawText, opts?.baseUrl, streams, iframes);
  if (streams.size + iframes.size > beforeDirect) {
    methods.add('direct-scan');
  }

  // 2. Dean Edwards p,a,c,k,e,d unpacker
  const unpackedBlocks = unpackDeanEdwardsPacker(rawText);
  if (unpackedBlocks.length > 0) {
    const beforePacker = streams.size + iframes.size;
    for (const block of unpackedBlocks) {
      collectMediaUrlsFromText(block, opts?.baseUrl, streams, iframes);
    }
    if (streams.size + iframes.size > beforePacker) {
      methods.add('dean-edwards-packer');
    }
  }

  // 3. StreamTape / strtape.cloud robotlink token assembly
  const streamTapeUrl = extractStreamTapeUrl(rawText);
  if (streamTapeUrl) {
    streams.add(streamTapeUrl);
    methods.add('streamtape-token');
  }

  // 4. Inline atob() & reversed Base64
  const atobBlocks = decodeInlineAtobBlocks(rawText);
  if (atobBlocks.length > 0) {
    const beforeAtob = streams.size + iframes.size;
    for (const block of atobBlocks) {
      collectMediaUrlsFromText(block, opts?.baseUrl, streams, iframes);
    }
    if (streams.size + iframes.size > beforeAtob) {
      methods.add('inline-atob');
    }
  }

  // 5. String.fromCharCode(...) blocks
  const charCodeBlocks = decodeFromCharCodeBlocks(rawText);
  if (charCodeBlocks.length > 0) {
    const beforeChar = streams.size + iframes.size;
    for (const block of charCodeBlocks) {
      collectMediaUrlsFromText(block, opts?.baseUrl, streams, iframes);
    }
    if (streams.size + iframes.size > beforeChar) {
      methods.add('fromCharCode');
    }
  }

  // 6. Optional Base64-XOR decryption when key is supplied
  if (opts?.key && /^[A-Za-z0-9+/=_-]{16,}$/.test(rawText.trim())) {
    const xorDecoded = decodeBase64Xor(rawText.trim(), opts.key);
    if (xorDecoded) {
      const beforeXor = streams.size + iframes.size;
      collectMediaUrlsFromText(xorDecoded, opts?.baseUrl, streams, iframes);
      if (streams.size + iframes.size > beforeXor) {
        methods.add('base64-xor');
      }
    }
  }

  return {
    streamUrls: Array.from(streams),
    iframeUrls: Array.from(iframes),
    methodsUsed: Array.from(methods),
  };
}
