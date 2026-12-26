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
    /getElementById\s*\(\s*['"](robotlink|norobotlink|botlink|ideoolink)['"]\s*\)\.innerHTML\s*=\s*['"]([^'"]+)['"](?:\s*\+\s*['"]{2})*\s*\+\s*\(\s*['"]([^'"]+)['"]\s*\)\.substring\(\s*(\d+)\s*\)(?:\.substring\(\s*(\d+)\s*\))?/gi;
  let m: RegExpExecArray | null;
  let bestUrl: string | null = null;
  let bestIsRobot = false;
  while ((m = lineRe.exec(html)) !== null) {
    const idName = m[1].toLowerCase();
    const prefix = m[2];
    const rawSuffix = m[3];
    const cut1 = Number.parseInt(m[4], 10);
    if (!Number.isFinite(cut1) || cut1 > rawSuffix.length) continue;
    let suffix = rawSuffix.substring(cut1);
    if (m[5]) {
      const cut2 = Number.parseInt(m[5], 10);
      if (Number.isFinite(cut2) && cut2 <= suffix.length) {
        suffix = suffix.substring(cut2);
      }
    }
    const combined = `${prefix}${suffix}`.trim();
    if (
      (combined.includes('get_video') || combined.includes('token=')) &&
      (combined.startsWith('//') || combined.startsWith('http'))
    ) {
      const normalized = combined.startsWith('//') ? `https:${combined}` : combined;
      const withStream = normalized.includes('stream=1')
        ? normalized
        : `${normalized}${normalized.includes('?') ? '&' : '?'}stream=1`;
      const isRobot = idName === 'robotlink' || idName === 'norobotlink';
      if (!bestUrl || isRobot || (!bestIsRobot && idName === 'botlink')) {
        bestUrl = withStream;
        bestIsRobot = isRobot;
      }
    }
  }
  return bestUrl;
}

/**
 * Extracts and auto-decodes MacCMS `player_aaaa = {...}` blocks (`encrypt: 0 | 1 | 2`).
 */
export function extractPlayerAaaaUrl(html: string): {
  url: string;
  from?: string;
  encrypt: number;
} | null {
  if (!html || !html.includes('player_aaaa')) return null;
  const match =
    html.match(/player_aaaa\s*=\s*(\{[\s\S]*?\})\s*(?:;|<\/script>)/i) ||
    html.match(/player_aaaa\s*=\s*(\{[^\n]+\})/i);
  if (!match?.[1]) return null;
  try {
    const parsed = JSON.parse(match[1]) as {
      url?: unknown;
      encrypt?: unknown;
      from?: unknown;
    };
    const rawUrl = typeof parsed.url === 'string' ? parsed.url.trim() : '';
    if (!rawUrl) return null;
    const encrypt = Number(parsed.encrypt || 0);
    let decoded = rawUrl;
    if (encrypt === 1) {
      try {
        decoded = decodeURIComponent(rawUrl);
      } catch {
        decoded = rawUrl;
      }
    } else if (encrypt === 2) {
      const b64 = decodeBase64Xor(rawUrl, '');
      try {
        decoded = b64 ? decodeURIComponent(b64) : rawUrl;
      } catch {
        decoded = b64 || rawUrl;
      }
    }
    decoded = decoded.replace(/\\\//g, '/').trim();
    if (!/^https?:\/\//i.test(decoded)) return null;
    return {
      url: decoded,
      from: typeof parsed.from === 'string' ? parsed.from.trim() : undefined,
      encrypt: Number.isFinite(encrypt) ? encrypt : 0,
    };
  } catch {
    return null;
  }
}

/**
 * Extracts stream or embed URLs from common JS player config fields & legacy CMS variables.
 */
export function extractJsonPlayerUrls(
  html: string,
  baseUrl?: string
): { streamUrls: string[]; embedUrls: string[] } {
  const streams = new Set<string>();
  const embeds = new Set<string>();
  if (!html) return { streamUrls: [], embedUrls: [] };

  const pushCandidate = (raw: string) => {
    const resolved = resolveMaybeRelative(raw, baseUrl);
    if (!resolved || /preview|thumb|sprite|banner/i.test(resolved)) return;
    if (
      /\.(?:m3u8|mp4|mpd|flv)(?:[/?#]|$)/i.test(resolved) ||
      /\/(?:playlist|master|index|chunklist)[^/]*\.txt(?:\?|$)/i.test(resolved) ||
      /\/hls\d*\//i.test(resolved) ||
      /type=hls|format=hls|get_video\?/i.test(resolved)
    ) {
      streams.add(resolved);
    } else if (/^https?:\/\//i.test(resolved)) {
      embeds.add(resolved);
    }
  };

  for (const m of html.matchAll(/(?:var\s+now|var\s+vfed|mac_url)\s*=\s*["']([^"'\s<>]+)["']/gi)) {
    pushCandidate(m[1]);
  }
  for (const m of html.matchAll(
    /["'](?:playUrl|play_url|streamUrl|stream_url|hls|hls2|hls3|hls4|hlsUrl|m3u8|file|videoUrl|video_url|source)["']\s*:\s*["']((?:https?:|\/)[^"']+)["']/gi
  )) {
    pushCandidate(m[1]);
  }
  return {
    streamUrls: Array.from(streams),
    embedUrls: Array.from(embeds),
  };
}

function md5Bytes(input: Uint8Array): Uint8Array {
  const K = new Uint32Array([
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
  ]);
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];

  const bitLen = input.byteLength * 8;
  const paddedLen = (((input.byteLength + 8) >>> 6) + 1) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(input);
  buf[input.byteLength] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLen >>> 0, true);
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let offset = 0; offset < paddedLen; offset += 64) {
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const word = view.getUint32(offset + g * 4, true);
      const sum = (A + F + K[i] + word) >>> 0;
      const rot = (sum << S[i]) | (sum >>> (32 - S[i]));
      A = D;
      D = C;
      C = B;
      B = (B + rot) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(new ArrayBuffer(16));
  const ov = new DataView(out.buffer);
  ov.setUint32(0, a0, true);
  ov.setUint32(4, b0, true);
  ov.setUint32(8, c0, true);
  ov.setUint32(12, d0, true);
  return out;
}

function evpBytesToKeyMd5(
  passBytes: Uint8Array,
  salt: Uint8Array
): { key: Uint8Array<ArrayBuffer>; iv: Uint8Array<ArrayBuffer> } {
  const blocks: Uint8Array[] = [];
  let prev: Uint8Array = new Uint8Array(0);
  let total = 0;
  while (total < 48) {
    const combined = new Uint8Array(prev.byteLength + passBytes.byteLength + salt.byteLength);
    combined.set(prev, 0);
    combined.set(passBytes, prev.byteLength);
    combined.set(salt, prev.byteLength + passBytes.byteLength);
    prev = md5Bytes(combined);
    blocks.push(prev);
    total += prev.byteLength;
  }
  const key = new Uint8Array(new ArrayBuffer(32));
  key.set(blocks[0], 0);
  key.set(blocks[1], 16);
  const iv = new Uint8Array(new ArrayBuffer(16));
  iv.set(blocks[2].slice(0, 16));
  return { key, iv };
}

function toArrayBufferUint8(src: Uint8Array): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(src.byteLength);
  const out = new Uint8Array(buf);
  out.set(src);
  return out;
}

function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const rawBin = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(rawBin.length));
  for (let i = 0; i < rawBin.length; i++) {
    bytes[i] = rawBin.charCodeAt(i);
  }
  return bytes;
}

async function decryptAesCbc(
  cipherBytes: Uint8Array,
  keyBytes: Uint8Array,
  ivBytes: Uint8Array
): Promise<string | null> {
  try {
    const cryptoKey = await globalThis.crypto.subtle.importKey(
      'raw',
      toArrayBufferUint8(keyBytes),
      { name: 'AES-CBC' },
      false,
      ['decrypt']
    );
    const plainBuf = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-CBC', iv: toArrayBufferUint8(ivBytes) },
      cryptoKey,
      toArrayBufferUint8(cipherBytes)
    );
    return new TextDecoder('utf-8', { fatal: false }).decode(plainBuf).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Decrypts `CryptoJS.AES.decrypt(...)` blocks (both explicit key+IV and OpenSSL passphrase
 * `"Salted__..."` modes) via WebCrypto (`crypto.subtle`).
 */
export async function decryptCryptoJsAesBlocksAsync(html: string): Promise<string[]> {
  if (
    !html ||
    !html.includes('CryptoJS') ||
    !html.includes('AES') ||
    !globalThis.crypto?.subtle
  ) {
    return [];
  }
  const out: string[] = [];

  // 1) Explicit UTF-8 Key + optional IV
  const directRe =
    /CryptoJS\.AES\.decrypt\s*\(\s*['"]([A-Za-z0-9+/=]{16,8000})['"]\s*,\s*CryptoJS\.enc\.Utf8\.parse\s*\(\s*['"]([^'"]{16,32})['"]\s*\)(?:[\s\S]{0,160}?iv\s*:\s*CryptoJS\.enc\.Utf8\.parse\s*\(\s*['"]([^'"]{16})['"]\s*\))?/gi;
  for (const m of html.matchAll(directRe)) {
    const keyBytes = new TextEncoder().encode(m[2]);
    if (keyBytes.byteLength !== 16 && keyBytes.byteLength !== 24 && keyBytes.byteLength !== 32) {
      continue;
    }
    const ivBytes = m[3] ? new TextEncoder().encode(m[3]) : new Uint8Array(16);
    if (ivBytes.byteLength !== 16) continue;
    try {
      const text = await decryptAesCbc(base64ToUint8Array(m[1].trim()), keyBytes, ivBytes);
      if (text) out.push(text);
    } catch {
      // skip invalid cipher
    }
  }

  // 2) OpenSSL Salted__ passphrase mode: CryptoJS.AES.decrypt("U2FsdGVkX1...", "passphrase")
  const passRe =
    /CryptoJS\.AES\.decrypt\s*\(\s*['"]([A-Za-z0-9+/=]{24,8000})['"]\s*,\s*['"]([^'"]{1,128})['"]\s*\)/gi;
  for (const m of html.matchAll(passRe)) {
    try {
      const fullBytes = base64ToUint8Array(m[1].trim());
      if (
        fullBytes.byteLength > 16 &&
        String.fromCharCode(...fullBytes.slice(0, 8)) === 'Salted__'
      ) {
        const salt = fullBytes.slice(8, 16);
        const cipherBytes = fullBytes.slice(16);
        const passBytes = new TextEncoder().encode(m[2]);
        const { key, iv } = evpBytesToKeyMd5(passBytes, salt);
        const text = await decryptAesCbc(cipherBytes, key, iv);
        if (text) out.push(text);
      }
    } catch {
      // skip invalid cipher
    }
  }

  return out;
}

function hexToUint8Array(hex: string): Uint8Array<ArrayBuffer> | null {
  const clean = hex.trim();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) return null;
  const bytes = new Uint8Array(new ArrayBuffer(clean.length / 2));
  for (let i = 0; i < bytes.byteLength; i++) {
    bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Decodes WP Rocket lazy-loaded inline base64 `<script data-rocketlazyloadscript="data:text/javascript;base64,...">` blocks.
 */
export function decodeRocketLazyScripts(html: string): string[] {
  if (!html || !html.includes('rocketlazyloadscript')) return [];
  const results: string[] = [];
  const re =
    /data-rocketlazyloadscript\s*=\s*['"]data:(?:text|application)\/javascript(?:;[^'"]*)?;base64,([A-Za-z0-9+/=_\-\s]+)['"]/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const decoded = decodeBase64Xor(m[1], '');
    if (decoded && decoded.trim()) {
      results.push(decoded);
    }
  }
  return results;
}

const KNOWN_SERVER_LINK_XOR_KEYS = ['KmzWa8awaallakclnu', ''];

/**
 * Extracts multi-server embed URLs from reversed URL-safe Base64 (+ optional cyclic XOR)
 * attributes such as `<a datalink="...">` and `data-server-urls='[...]'` (WP-Script / RetroTube).
 */
export function extractEncodedServerLinks(html: string, baseUrl?: string): string[] {
  if (!html || (!html.includes('datalink') && !html.includes('data-server-urls'))) return [];
  const tokens: string[] = [];
  const seenTokens = new Set<string>();
  const addToken = (tok: string) => {
    const t = tok.trim();
    if (t.length < 16 || t.length > 512 || seenTokens.has(t)) return;
    if (!/^[A-Za-z0-9+/=_-]+$/.test(t)) return;
    seenTokens.add(t);
    tokens.push(t);
  };

  for (const m of html.matchAll(/\bdatalink\s*=\s*['"]([^'"]+)['"]/gi)) {
    addToken(m[1]);
  }
  for (const m of html.matchAll(/data-server-urls\s*=\s*['"]([^'"]+)['"]/gi)) {
    const unescaped = m[1].replace(/&quot;/gi, '"').replace(/&#34;/g, '"');
    try {
      const arr = JSON.parse(unescaped) as unknown;
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === 'string') addToken(item);
        }
      }
    } catch {
      // ignore malformed JSON
    }
  }
  if (tokens.length === 0) return [];

  const urls: string[] = [];
  const seenUrls = new Set<string>();
  const isCleanUrl = (u: string) =>
    /^https?:\/\/[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?:\/[\x21-\x7e]*)?$/.test(u) &&
    !/google|doubleclick|facebook|ads|analytics/i.test(u);

  for (const tok of tokens.slice(0, 12)) {
    const rev = tok.split('').reverse().join('');
    let decodedUrl = '';
    for (const key of KNOWN_SERVER_LINK_XOR_KEYS) {
      const candidate = decodeBase64Xor(rev, key).trim();
      if (isCleanUrl(candidate)) {
        decodedUrl = candidate;
        break;
      }
      const fwd = decodeBase64Xor(tok, key).trim();
      if (isCleanUrl(fwd)) {
        decodedUrl = fwd;
        break;
      }
    }
    if (decodedUrl) {
      const resolved = resolveMaybeRelative(decodedUrl, baseUrl);
      if (resolved && !seenUrls.has(resolved)) {
        seenUrls.add(resolved);
        urls.push(resolved);
      }
    }
  }
  return urls;
}

/**
 * Decrypts CryptoJS JSON envelope payloads (`{"ct":"...","iv":"...","s":"..."}`, optionally Base64-wrapped)
 * encrypted with a split/sliced passphrase variable (e.g. `let pox = 'a+b+c'; let dp = 'eyJjdCI6...';`).
 */
export async function decryptCryptoJsJsonEnvelopeAsync(html: string): Promise<string[]> {
  if (!html || !globalThis.crypto?.subtle) return [];
  // Quick exit: look for base64-encoded `{"ct":` (`eyJjdCI6`) or literal `"ct":` + `"iv":` + `"s":`
  if (!html.includes('eyJjdCI6') && !(html.includes('"ct"') && html.includes('"iv"') && html.includes('"s"'))) {
    return [];
  }

  interface Envelope {
    ct: string;
    iv: string;
    s: string;
  }
  const envelopes: Envelope[] = [];
  const pushEnvelope = (obj: unknown) => {
    if (!obj || typeof obj !== 'object') return;
    const rec = obj as Record<string, unknown>;
    if (typeof rec.ct === 'string' && typeof rec.iv === 'string' && typeof rec.s === 'string') {
      if (rec.ct.length >= 16 && rec.iv.length === 32 && rec.s.length === 16) {
        envelopes.push({ ct: rec.ct, iv: rec.iv, s: rec.s });
      }
    }
  };

  for (const m of html.matchAll(/['"](eyJjdCI6[A-Za-z0-9+/=]{24,8000})['"]/g)) {
    const jsonStr = decodeBase64Xor(m[1], '');
    if (jsonStr && jsonStr.includes('"ct"')) {
      try {
        pushEnvelope(JSON.parse(jsonStr));
      } catch {
        // ignore invalid JSON
      }
    }
  }
  for (const m of html.matchAll(/\{\s*"ct"\s*:\s*"[A-Za-z0-9+/=\\]{16,8000}"\s*,\s*"iv"\s*:\s*"[0-9a-fA-F]{32}"\s*,\s*"s"\s*:\s*"[0-9a-fA-F]{16}"\s*\}/g)) {
    try {
      pushEnvelope(JSON.parse(m[0]));
    } catch {
      // ignore invalid JSON
    }
  }
  if (envelopes.length === 0) return [];

  // Gather candidate passphrases from split-plus tokens (e.g. `let pox = 'a+b+c';`)
  const passCandidates = new Set<string>();
  const rawTokens = new Set<string>();
  for (const m of html.matchAll(/(?:let|const|var)\s+[A-Za-z0-9_$]{1,16}\s*=\s*['"]([A-Za-z0-9+/=_-]{12,128})['"]/g)) {
    const val = m[1];
    if (val.startsWith('eyJjdCI6')) continue;
    rawTokens.add(val);
    if (val.includes('+')) {
      const parts = val.split('+');
      // Most common videplay.us pattern first: parts[1].slice(1)
      if (parts[1] && parts[1].length > 1) passCandidates.add(parts[1].slice(1));
      for (const p of parts) {
        if (p.length > 1) passCandidates.add(p.slice(1));
        if (p.length > 0) passCandidates.add(p);
      }
    }
    passCandidates.add(val);
  }
  if (passCandidates.size === 0) return [];

  const out: string[] = [];
  const encoder = new TextEncoder();
  for (const env of envelopes.slice(0, 4)) {
    const salt = hexToUint8Array(env.s);
    const iv = hexToUint8Array(env.iv);
    if (!salt || !iv) continue;
    let cipherBytes: Uint8Array<ArrayBuffer>;
    try {
      cipherBytes = base64ToUint8Array(env.ct.replace(/\\\//g, '/').trim());
    } catch {
      continue;
    }
    for (const pass of Array.from(passCandidates).slice(0, 20)) {
      const { key } = evpBytesToKeyMd5(encoder.encode(pass), salt);
      const plain = await decryptAesCbc(cipherBytes, key, iv);
      if (!plain) continue;
      let unwrapped = plain;
      if ((plain.startsWith('"') && plain.endsWith('"')) || plain.startsWith('{') || plain.startsWith('[')) {
        try {
          const parsed = JSON.parse(plain) as unknown;
          if (typeof parsed === 'string') unwrapped = parsed;
        } catch {
          // keep raw plain text
        }
      }
      unwrapped = unwrapped.replace(/\\\//g, '/').trim();
      if (/https?:\/\/|\.m3u8|\.mp4|<iframe/i.test(unwrapped)) {
        out.push(unwrapped);
        break;
      }
    }
  }
  return out;
}

const AD_OR_PREVIEW_STREAM_RE =
  /(?:https?:\/\/(?:sample|preview|trailer|ads?)\.|(?:^|[./])(?:(?:tencc|cc|awscc)\d*\.(?:dmm\.co\.jp|r18\.com)|dmm\.co\.jp\/(?:pv|litevideo|freepv)\/|sample\.mgstage\.com|prestige-av\.com\/sample)|(?:^|[./])(?:saawsedge|stripcdn|doppiocdn|chaturbate|mmcdn|bongacams|livejasmin|camwhores|myfreecams|streamate|camsoda|flirt4free|imlive|xlovecam|xhamsterlive|exoclick|tsyndicate|juicyads|trafficjunky|popads|popcash|clickadu|adsterra|hilltopads|magsrv|realsrv|smartpop)\.|\/hls\/\d{6,}\/master\/|preroll|pre-roll|midroll|postroll|vast|vpaid|adbreak|adserver|ad[-_]?video|video[-_]?ad|popunder|pop[-_]?video|commercial|bumper|teaser|banner[-_]?video|gif[-_]?video|floating[-_]?ad|autoplay[-_]?ad|promo[-_]?video|sample[-_]?(?:video|clip|mhb)|preview[-_]?video|short[-_]?clip|litevideo|freepv|\/(?:ads?|promo|sponsors?|creatives?|campaigns?|samples?|previews?|trailers?|litevideo|freepv|pv|dmc|short|teaser|demo|clips?|banners?|floating)\/|_(?:sm|dm|mhb|dmb)_(?:w|s)\.(?:mp4|m3u8)(?:[?#]|$)|[_-](?:preview|trailer|sample|teaser|demo|ad\d*|promo|banner)\.(?:mp4|m3u8|webm|ts)(?:[?#]|$)|[?&](?:ad|preroll|preview|trailer|sample)=1)/i;

/**
 * Returns true if a media URL strongly resembles an ad, pre-roll, bumper, teaser, sample, live-cam banner,
 * short preview clip, or matches a site-specific learned ignored host.
 */
export function isLikelyAdOrPreviewStreamUrl(
  url: string,
  extraIgnoredHosts?: readonly string[]
): boolean {
  if (!url) return false;
  if (AD_OR_PREVIEW_STREAM_RE.test(url)) return true;
  if (extraIgnoredHosts && extraIgnoredHosts.length > 0) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      for (const raw of extraIgnoredHosts) {
        const ignored = (raw || '').trim().toLowerCase();
        if (!ignored) continue;
        if (host === ignored || host.endsWith(`.${ignored}`)) {
          return true;
        }
      }
    } catch {
      // ignore invalid URL
    }
  }
  return false;
}

/**
 * Extracts site-specific bad/preview stream hostnames that are NOT already covered by the
 * universal built-in preview filter and do NOT overlap with verified playable feature hosts.
 */
export function extractNonUniversalIgnoredStreamHosts(
  badUrls: readonly string[],
  goodUrls: readonly string[],
  maxHosts = 6
): string[] {
  const safeHost = (u: string): string => {
    try {
      return new URL(u).hostname.toLowerCase();
    } catch {
      return '';
    }
  };
  const goodHosts = new Set(goodUrls.map(safeHost).filter(Boolean));
  const out = new Set<string>();
  for (const url of badUrls) {
    if (!url || AD_OR_PREVIEW_STREAM_RE.test(url)) continue;
    const host = safeHost(url);
    if (!host || goodHosts.has(host)) continue;
    out.add(host);
    if (out.size >= maxHosts) break;
  }
  return Array.from(out);
}

/**
 * Resolves safe cross-origin playback headers for browser-captured media URLs.
 * Prevents a CDN's own URL (e.g. `https://c.surrit.com/...`) from masquerading as the Referer
 * when the video actually played inside a different site origin (e.g. `https://missav.ws/`).
 */
export function resolveBestBrowserStreamHeaders(
  stream: { url: string; referer?: string; origin?: string },
  pageUrl: string,
  userAgent?: string
): { referer?: string; origin?: string; userAgent?: string } {
  const safeHost = (u?: string): string => {
    if (!u) return '';
    try {
      return new URL(u).hostname.toLowerCase();
    } catch {
      return '';
    }
  };
  const safeOrigin = (u?: string): string => {
    if (!u) return '';
    try {
      return new URL(u).origin;
    } catch {
      return '';
    }
  };

  const streamHost = safeHost(stream.url);
  const pageOrigin = safeOrigin(pageUrl);
  const pageHost = safeHost(pageUrl);
  const refHost = safeHost(stream.referer);
  const originHost = safeHost(stream.origin);

  const isSelfRef = Boolean(stream.referer && streamHost && refHost === streamHost && pageHost && pageHost !== streamHost);
  const isSelfOrigin = Boolean(stream.origin && streamHost && originHost === streamHost && pageHost && pageHost !== streamHost);

  const referer = isSelfRef
    ? (pageOrigin ? `${pageOrigin}/` : pageUrl)
    : stream.referer || (pageOrigin ? `${pageOrigin}/` : pageUrl || undefined);
  const origin = isSelfOrigin
    ? (pageOrigin || undefined)
    : stream.origin || (pageOrigin && streamHost !== pageHost ? pageOrigin : undefined);

  return {
    ...(referer ? { referer } : {}),
    ...(origin ? { origin } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

/**
 * Ranks and filters extracted candidate stream URLs identically to the generated CloudStream Kotlin logic:
 * - Excludes obvious ad/pre-roll/VAST/preview streams when non-ad media exists
 * - Excludes same-host `/stream/` proxies (often BMP-wrapped) when an external CDN `.m3u8` exists
 * - Excludes `.txt` HLS aliases when standard `.m3u8`/`.mp4` exists
 * - Sorts non-ad external CDN `.m3u8` -> `.m3u8` -> `.mp4` -> `.mpd` -> `.txt` -> ad/preview fallbacks
 */
export function rankAndFilterExtractedStreams(
  urls: string[],
  baseUrl?: string,
  dropRedundant = true
): string[] {
  const unique = Array.from(new Set(urls.filter((u) => /^https?:\/\//i.test(u))));
  if (unique.length <= 1) return unique;

  const nonAdUrls = unique.filter((u) => !isLikelyAdOrPreviewStreamUrl(u));
  const pool = nonAdUrls.length > 0 ? nonAdUrls : unique;

  let embedHost = '';
  if (baseUrl) {
    try {
      embedHost = new URL(baseUrl).hostname.toLowerCase();
    } catch {
      embedHost = '';
    }
  }
  const hostOf = (u: string): string => {
    try {
      return new URL(u).hostname.toLowerCase();
    } catch {
      return '';
    }
  };
  const hasStandardMedia = pool.some((u) => /\.(?:m3u8|mp4|mpd)(?:[/?#]|$)/i.test(u));
  const hasExternalM3u8 = pool.some((u) => {
    const h = hostOf(u);
    return /\.m3u8(?:[/?#]|$)/i.test(u) && h && (!embedHost || h !== embedHost);
  });

  const filtered = dropRedundant
    ? pool.filter((u) => {
        const low = u.toLowerCase();
        const h = hostOf(u);
        const isTxt = low.split('?')[0].endsWith('.txt');
        const isSameHostProxy =
          hasExternalM3u8 &&
          low.includes('.m3u8') &&
          ((embedHost && h === embedHost) || low.includes('/stream/'));
        return (!hasStandardMedia || !isTxt) && !isSameHostProxy;
      })
    : pool;

  const targetList = filtered.length > 0 ? filtered : pool;
  return [...targetList].sort((a, b) => {
    const score = (u: string): number => {
      const adPenalty = isLikelyAdOrPreviewStreamUrl(u) ? 100 : 0;
      const low = u.toLowerCase();
      const h = hostOf(u);
      if (low.includes('.m3u8') && h && (!embedHost || h !== embedHost) && !low.includes('/stream/')) {
        return adPenalty + 0;
      }
      if (low.includes('.m3u8')) return adPenalty + 1;
      if (low.includes('.mp4')) return adPenalty + 2;
      if (low.includes('.mpd')) return adPenalty + 3;
      return adPenalty + 4;
    };
    return score(a) - score(b);
  });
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
  const skipStaticAssetRe = /\.(?:jpe?g|png|gif|webp|svg|ico|css|js|woff2?|ttf)(?:[?#]|$)/i;
  const socialSkipRe = /(?:t\.me\/|telegram\.(?:me|dog)|discord\.(?:gg|com)|google|doubleclick|facebook|ads|analytics)/i;

  // Absolute .m3u8 / .mp4 / .mpd (including tokenized paths like `/vod-master.m3u8/<token>`), `/hls\d*/` and obfuscated .txt HLS playlists
  for (const m of normalized.matchAll(/https?:\/\/[^"'\s<>\\]+(?:\.(?:m3u8|mp4|mpd)(?:\/[A-Za-z0-9._~%+=-]{8,})?|\/hls\d*\/[^"'\s<>\\]*|\/(?:playlist|master|index|chunklist)[^"'\s<>\\/]*\.txt)(?:\?[^"'\s<>\\]*)?/gi)) {
    const u = m[0].trim();
    if (!skipStaticAssetRe.test(u) && !/preview|thumb|sprite|banner/i.test(u) && !isLikelyAdOrPreviewStreamUrl(u)) {
      streams.add(u);
    }
  }

  // Relative .m3u8 / .mp4 / .txt HLS paths inside JS objects (e.g. `"hls4":"/stream/.../master.m3u8"`)
  if (baseUrl) {
    for (const m of normalized.matchAll(/['"](\/[^"'\s<>\\]+(?:\.(?:m3u8|mp4|mpd)(?:\/[A-Za-z0-9._~%+=-]{8,})?|\/hls\d*\/[^"'\s<>\\]*|\/(?:playlist|master|index|chunklist)[^"'\s<>\\/]*\.txt)(?:\?[^"'\s<>\\]*)?)['"]/gi)) {
      const resolved = resolveMaybeRelative(m[1], baseUrl);
      if (resolved && !skipStaticAssetRe.test(resolved) && !/preview|thumb|sprite|banner/i.test(resolved) && !isLikelyAdOrPreviewStreamUrl(resolved)) {
        streams.add(resolved);
      }
    }
  }

  // HTML5 <video> / <source> tags (accepts extensionless CDN streams unless image/css/js/ad)
  for (const m of normalized.matchAll(/<(?:video|source)\b[^>]+(?:src|data-src|data-file|data-url)\s*=\s*['"]([^'"]+)['"]/gi)) {
    const rawSrc = m[1].trim();
    if (!rawSrc || /^(?:blob:|data:|about:|javascript:)/i.test(rawSrc)) continue;
    const resolved = resolveMaybeRelative(rawSrc, baseUrl);
    if (resolved && !skipStaticAssetRe.test(resolved) && !/preview|thumb|sprite|banner/i.test(resolved) && !isLikelyAdOrPreviewStreamUrl(resolved)) {
      streams.add(resolved);
    }
  }

  // Video.js data-setup='{"sources":[{"src":"..."}]}' attributes
  for (const m of normalized.matchAll(/data-setup\s*=\s*(?:"([^"]*\{[^"]*)"|'([^']*\{[^']*)')/gi)) {
    const rawJson = (m[1] ?? m[2] ?? '')
      .replace(/&quot;/gi, '"')
      .replace(/&#039;|&#39;/gi, "'")
      .replace(/&amp;/gi, '&')
      .trim();
    if (!rawJson.startsWith('{')) continue;
    try {
      const obj = JSON.parse(rawJson) as {
        src?: unknown;
        sources?: Array<{ src?: unknown }>;
      };
      const urlsToCheck: unknown[] = [
        obj.src,
        ...(Array.isArray(obj.sources) ? obj.sources.map((s) => s?.src) : []),
      ];
      for (const candidate of urlsToCheck) {
        if (typeof candidate !== 'string' || /^(?:blob:|data:)/i.test(candidate.trim())) continue;
        const resolved = resolveMaybeRelative(candidate, baseUrl);
        if (resolved && !skipStaticAssetRe.test(resolved) && !/preview|thumb|sprite|banner/i.test(resolved) && !isLikelyAdOrPreviewStreamUrl(resolved)) {
          streams.add(resolved);
        }
      }
    } catch {
      // ignore malformed data-setup JSON
    }
  }

  // Player selector data attributes (data-embed, data-player, data-video, data-file, data-hls)
  for (const m of normalized.matchAll(/data-(embed|player|player-url|video|file|hls)\s*=\s*['"]((?:https?:|\/\/|\/)[^'"]+)['"]/gi)) {
    const attrName = m[1].toLowerCase();
    const resolved = resolveMaybeRelative(m[2], baseUrl);
    if (!resolved || skipStaticAssetRe.test(resolved) || socialSkipRe.test(resolved)) continue;
    if (
      /\.(?:m3u8|mp4|mpd)(?:[/?#]|$)|\/hls\d*\//i.test(resolved) ||
      attrName === 'hls' ||
      attrName === 'file'
    ) {
      if (!isLikelyAdOrPreviewStreamUrl(resolved)) streams.add(resolved);
    } else {
      iframes.add(resolved);
    }
  }

  // Explicit embed mirror variables (`var MIRROR = 'https://...'`)
  for (const m of normalized.matchAll(/(?:window\.)?(?:MIRROR|mirror_url|backup_embed)\s*=\s*['"]((?:https?:|\/\/)[^'"]+)['"]/gi)) {
    const resolved = resolveMaybeRelative(m[1], baseUrl);
    if (resolved && !socialSkipRe.test(resolved) && !skipStaticAssetRe.test(resolved)) {
      iframes.add(resolved);
    }
  }

  // Nested iframe embeds (including WordPress lazy-loaded iframes)
  for (const m of normalized.matchAll(/<iframe[^>]+(?:src|data-src|data-lazy-src|data-litespeed-src|data-url)\s*=\s*['"]([^'"]+)['"]/gi)) {
    const resolved = resolveMaybeRelative(m[1], baseUrl);
    if (resolved && !/^(?:about:|javascript:)/i.test(resolved) && !socialSkipRe.test(resolved)) {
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

  // 0. MacCMS player_aaaa & JSON config fields
  const playerAaaa = extractPlayerAaaaUrl(rawText);
  if (playerAaaa) {
    if (/\.(?:m3u8|mp4|mpd)(?:\?|$)/i.test(playerAaaa.url)) {
      if (!isLikelyAdOrPreviewStreamUrl(playerAaaa.url)) {
        streams.add(playerAaaa.url);
      }
    } else {
      iframes.add(playerAaaa.url);
    }
    methods.add(playerAaaa.encrypt > 0 ? `player_aaaa-enc${playerAaaa.encrypt}` : 'player_aaaa');
  }

  const jsonPlayer = extractJsonPlayerUrls(rawText, opts?.baseUrl);
  if (jsonPlayer.streamUrls.length > 0 || jsonPlayer.embedUrls.length > 0) {
    let addedJson = false;
    for (const s of jsonPlayer.streamUrls) {
      if (!isLikelyAdOrPreviewStreamUrl(s)) {
        streams.add(s);
        addedJson = true;
      }
    }
    for (const e of jsonPlayer.embedUrls) {
      iframes.add(e);
      addedJson = true;
    }
    if (addedJson) methods.add('json-player-config');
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

  // 7. WP Rocket lazy-loaded base64 inline scripts (`data-rocketlazyloadscript="data:text/javascript;base64,..."`)
  const rocketScripts = decodeRocketLazyScripts(rawText);
  if (rocketScripts.length > 0) {
    const beforeRocket = streams.size + iframes.size;
    for (const scriptBody of rocketScripts) {
      collectMediaUrlsFromText(scriptBody, opts?.baseUrl, streams, iframes);
      for (const m of scriptBody.matchAll(
        /(?:var|let|const)\s+(?:defaultUrl|playerUrl|embedUrl|iframeUrl|videoSrc|streamUrl)\s*=\s*['"]([^'"\s<>]+)['"]/gi
      )) {
        const resolved = resolveMaybeRelative(m[1], opts?.baseUrl);
        if (!resolved || /google|doubleclick|facebook|ads|analytics/i.test(resolved)) continue;
        if (/\.(?:m3u8|mp4|mpd)(?:[/?#]|$)/i.test(resolved)) {
          if (!isLikelyAdOrPreviewStreamUrl(resolved)) streams.add(resolved);
        } else if (/^https?:\/\//i.test(resolved)) {
          iframes.add(resolved);
        }
      }
    }
    if (streams.size + iframes.size > beforeRocket) {
      methods.add('rocket-lazyload-b64');
    }
  }

  // 8. Reversed Base64 + XOR server buttons (`<a datalink="...">` / `data-server-urls`)
  const encodedServerLinks = extractEncodedServerLinks(rawText, opts?.baseUrl);
  if (encodedServerLinks.length > 0) {
    const beforeSrv = streams.size + iframes.size;
    for (const link of encodedServerLinks) {
      if (/\.(?:m3u8|mp4|mpd)(?:[/?#]|$)/i.test(link)) {
        if (!isLikelyAdOrPreviewStreamUrl(link)) streams.add(link);
      } else {
        iframes.add(link);
      }
    }
    if (streams.size + iframes.size > beforeSrv) {
      methods.add('reversed-b64-xor-servers');
    }
  }

  return {
    streamUrls: rankAndFilterExtractedStreams(Array.from(streams), opts?.baseUrl, false),
    iframeUrls: Array.from(iframes),
    methodsUsed: Array.from(methods),
  };
}

/**
 * Async wrapper around `autoDecryptPlayerPayload` that also executes `CryptoJS.AES.decrypt`
 * blocks and CryptoJS JSON `{ct, iv, s}` envelopes via `crypto.subtle`.
 */
export async function autoDecryptPlayerPayloadAsync(
  rawText: string,
  opts?: { key?: string; baseUrl?: string }
): Promise<AutoDecryptResult> {
  const base = autoDecryptPlayerPayload(rawText, opts);
  const streams = new Set(base.streamUrls);
  const iframes = new Set(base.iframeUrls);
  const methods = new Set(base.methodsUsed);

  const aesBlocks = await decryptCryptoJsAesBlocksAsync(rawText);
  if (aesBlocks.length > 0) {
    const beforeAes = streams.size + iframes.size;
    for (const block of aesBlocks) {
      collectMediaUrlsFromText(block, opts?.baseUrl, streams, iframes);
    }
    if (streams.size + iframes.size > beforeAes) {
      methods.add('cryptojs-aes');
    }
  }

  const jsonEnvBlocks = await decryptCryptoJsJsonEnvelopeAsync(rawText);
  if (jsonEnvBlocks.length > 0) {
    const beforeEnv = streams.size + iframes.size;
    for (const block of jsonEnvBlocks) {
      collectMediaUrlsFromText(block, opts?.baseUrl, streams, iframes);
    }
    if (streams.size + iframes.size > beforeEnv) {
      methods.add('cryptojs-json-aes');
    }
  }

  return {
    streamUrls: rankAndFilterExtractedStreams(Array.from(streams), opts?.baseUrl, false),
    iframeUrls: Array.from(iframes),
    methodsUsed: Array.from(methods),
  };
}
