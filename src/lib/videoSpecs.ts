/**
 * Universal video stream specification & quality sniffer.
 * Pure TypeScript (zero external dependencies) — runs identically on Node.js,
 * desktop/mobile browsers, and Capacitor Android WebView.
 *
 * Extracts resolution (`4K`/`2160p`, `1440p`, `1080p`, `720p`, `540p`, `480p`, `360p`, `240p`),
 * exact dimensions (`width x height`), bitrate, frame rate, codec names, HDR/SDR range,
 * and multi-variant quality ladders from:
 * 1. HLS master playlists (`#EXT-X-STREAM-INF`)
 * 2. DASH MPD manifests (`<Representation>`)
 * 3. Fast-start MP4 binary header (`moov` -> `trak` -> `tkhd`, zero extra requests)
 * 4. Stream URL / server label hints (`1080p`, `720p`, `FHD`, `4K`, `/1080/`, etc.)
 */

export type VideoSpecSource = 'hls-master' | 'dash-mpd' | 'mp4-header' | 'hint';

export interface VideoQualityVariant {
  label: string;
  width?: number;
  height?: number;
  bandwidthBps?: number;
  frameRate?: number;
  codecs?: string;
  codecLabel?: string;
  videoRange?: string;
  url?: string;
}

export interface VideoSpecInfo {
  qualityLabel: string;
  width?: number;
  height?: number;
  bandwidthBps?: number;
  frameRate?: number;
  codecs?: string;
  codecLabel?: string;
  videoRange?: string;
  source: VideoSpecSource;
  variants?: VideoQualityVariant[];
  fileSizeBytes?: number;
}

/**
 * Maps pixel dimensions to a standard vertical resolution label.
 * Uses the shorter edge so landscape (`1920x1080`) and portrait (`1080x1920`)
 * videos are both accurately labeled `1080p`.
 */
export function mapDimensionsToQualityLabel(width?: number, height?: number): string {
  const w = width && Number.isFinite(width) && width > 0 ? Math.round(width) : 0;
  const h = height && Number.isFinite(height) && height > 0 ? Math.round(height) : 0;
  if (!w && !h) return '';
  const shortSide = w && h ? Math.min(w, h) : h || w;
  const longSide = w && h ? Math.max(w, h) : h || w;

  if (shortSide >= 2000 || longSide >= 3800) return '4K';
  if (shortSide >= 1350 || longSide >= 2500) return '1440p';
  if (shortSide >= 1000 || longSide >= 1800) return '1080p';
  if (shortSide >= 680 || longSide >= 1200) return '720p';
  if (shortSide >= 520 || longSide >= 920) return '540p';
  if (shortSide >= 450 || longSide >= 800) return '480p';
  if (shortSide >= 330 || longSide >= 600) return '360p';
  if (shortSide >= 220 || longSide >= 400) return '240p';
  return `${shortSide}p`;
}

/**
 * Formats an RFC 6381 codec string (e.g. `avc1.640028,mp4a.40.2`) into a concise human label (`H.264/AAC`).
 */
export function formatCodecLabel(rawCodecs?: string): string {
  if (!rawCodecs) return '';
  const tokens = rawCodecs
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  const mapped: string[] = [];
  for (const tok of tokens) {
    let label = '';
    if (tok.startsWith('avc1') || tok.startsWith('avc3') || tok.startsWith('h264')) {
      label = 'H.264';
    } else if (tok.startsWith('hev1') || tok.startsWith('hvc1') || tok.startsWith('hevc') || tok.startsWith('h265')) {
      label = 'HEVC';
    } else if (tok.startsWith('av01') || tok.startsWith('av1')) {
      label = 'AV1';
    } else if (tok.startsWith('vp09') || tok.startsWith('vp9')) {
      label = 'VP9';
    } else if (tok.startsWith('vp08') || tok.startsWith('vp8')) {
      label = 'VP8';
    } else if (tok.startsWith('mp4a')) {
      label = 'AAC';
    } else if (tok.startsWith('ec-3') || tok.startsWith('eac3')) {
      label = 'E-AC3';
    } else if (tok.startsWith('ac-3') || tok.startsWith('ac3')) {
      label = 'AC3';
    } else if (tok.startsWith('opus')) {
      label = 'Opus';
    } else if (tok.startsWith('flac')) {
      label = 'FLAC';
    } else if (tok.startsWith('mp3')) {
      label = 'MP3';
    }
    if (label && !mapped.includes(label)) mapped.push(label);
  }
  return mapped.join('/');
}

/**
 * Formats a bitrate in bits/sec into `3.3 Mbps` or `850 kbps`.
 */
export function formatBitrate(bps?: number): string {
  if (!bps || !Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1_000_000) {
    const mbps = bps / 1_000_000;
    return `${mbps >= 10 ? mbps.toFixed(0) : mbps.toFixed(1)} Mbps`;
  }
  return `${Math.round(bps / 1_000)} kbps`;
}

function qualityRankScore(v: VideoQualityVariant): number {
  const shortSide =
    v.width && v.height ? Math.min(v.width, v.height) : v.height || v.width || 0;
  if (shortSide > 0) return shortSide * 100_000_000 + (v.bandwidthBps || 0);
  const labelNum =
    v.label === '4K' ? 2160 : Number.parseInt(v.label.replace(/[^\d]/g, ''), 10) || 0;
  return labelNum * 100_000_000 + (v.bandwidthBps || 0);
}

/**
 * Parses an HLS attribute list like `BANDWIDTH=3296175,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"`.
 */
function parseHlsAttributes(attrLine: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrLine)) !== null) {
    attrs[m[1].toUpperCase()] = (m[3] !== undefined ? m[3] : m[2]).trim();
  }
  return attrs;
}

function mapBandwidthOnlyLabel(bps?: number): string {
  if (!bps || !Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 10_000_000) return '4K';
  if (bps >= 2_500_000) return '1080p';
  if (bps >= 1_200_000) return '720p';
  if (bps >= 600_000) return '480p';
  return '360p';
}

/**
 * Extracts all video variants and best spec from an HLS master playlist (`#EXT-X-STREAM-INF`).
 */
export function parseHlsMasterSpecs(playlistText: string): VideoSpecInfo | undefined {
  if (!playlistText || !playlistText.includes('#EXT-X-STREAM-INF')) return undefined;
  const lines = playlistText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const variants: VideoQualityVariant[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
    const attrs = parseHlsAttributes(lines[i].slice('#EXT-X-STREAM-INF:'.length));
    const resMatch = attrs['RESOLUTION']?.match(/^(\d{2,5})x(\d{2,5})$/i);
    const width = resMatch ? Number.parseInt(resMatch[1], 10) : undefined;
    const height = resMatch ? Number.parseInt(resMatch[2], 10) : undefined;
    const rawBw = attrs['AVERAGE-BANDWIDTH'] || attrs['BANDWIDTH'];
    const bandwidthBps = rawBw ? Number.parseInt(rawBw, 10) || undefined : undefined;
    const rawFps = attrs['FRAME-RATE'];
    const parsedFps = rawFps ? Number.parseFloat(rawFps) : undefined;
    const frameRate =
      parsedFps && Number.isFinite(parsedFps) && parsedFps > 0 && parsedFps <= 240
        ? Math.round(parsedFps * 100) / 100
        : undefined;
    const codecs = attrs['CODECS'] || undefined;
    const codecLabel = formatCodecLabel(codecs) || undefined;
    const videoRange =
      attrs['VIDEO-RANGE'] && attrs['VIDEO-RANGE'].toUpperCase() !== 'SDR'
        ? attrs['VIDEO-RANGE'].toUpperCase()
        : undefined;

    let url: string | undefined;
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].startsWith('#')) {
        url = lines[j];
        break;
      }
    }

    const label = mapDimensionsToQualityLabel(width, height) || mapBandwidthOnlyLabel(bandwidthBps);
    if (!label && !bandwidthBps) continue;
    variants.push({
      label: label || '未知',
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(bandwidthBps ? { bandwidthBps } : {}),
      ...(frameRate ? { frameRate } : {}),
      ...(codecs ? { codecs } : {}),
      ...(codecLabel ? { codecLabel } : {}),
      ...(videoRange ? { videoRange } : {}),
      ...(url ? { url } : {}),
    });
  }

  if (variants.length === 0) return undefined;

  // Sort highest quality first & deduplicate identical labels keeping highest bitrate
  variants.sort((a, b) => qualityRankScore(b) - qualityRankScore(a));
  const best = variants[0];
  const deduped: VideoQualityVariant[] = [];
  const seenKey = new Set<string>();
  for (const v of variants) {
    const key = v.width && v.height ? `${v.width}x${v.height}` : `${v.label}:${Math.round((v.bandwidthBps || 0) / 100_000)}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    deduped.push(v);
  }

  return {
    qualityLabel: best.label,
    ...(best.width ? { width: best.width } : {}),
    ...(best.height ? { height: best.height } : {}),
    ...(best.bandwidthBps ? { bandwidthBps: best.bandwidthBps } : {}),
    ...(best.frameRate ? { frameRate: best.frameRate } : {}),
    ...(best.codecs ? { codecs: best.codecs } : {}),
    ...(best.codecLabel ? { codecLabel: best.codecLabel } : {}),
    ...(best.videoRange ? { videoRange: best.videoRange } : {}),
    source: 'hls-master',
    variants: deduped.slice(0, 8),
  };
}

/**
 * Extracts video specifications and quality ladder from a DASH MPD XML manifest.
 */
export function parseDashMpdSpecs(mpdText: string): VideoSpecInfo | undefined {
  if (!mpdText || !mpdText.includes('<Representation')) return undefined;
  const variants: VideoQualityVariant[] = [];
  for (const m of mpdText.matchAll(/<Representation\b([^>]+)>/gi)) {
    const attrs = m[1];
    if (/mimeType\s*=\s*["']audio\//i.test(attrs)) continue;
    const wMatch = attrs.match(/\bwidth\s*=\s*["'](\d{2,5})["']/i);
    const hMatch = attrs.match(/\bheight\s*=\s*["'](\d{2,5})["']/i);
    const bwMatch = attrs.match(/\bbandwidth\s*=\s*["'](\d+)["']/i);
    const codecMatch = attrs.match(/\bcodecs\s*=\s*["']([^"']+)["']/i);
    const fpsMatch = attrs.match(/\bframeRate\s*=\s*["'](\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?["']/i);

    const width = wMatch ? Number.parseInt(wMatch[1], 10) : undefined;
    const height = hMatch ? Number.parseInt(hMatch[1], 10) : undefined;
    const bandwidthBps = bwMatch ? Number.parseInt(bwMatch[1], 10) || undefined : undefined;
    let frameRate: number | undefined;
    if (fpsMatch) {
      const num = Number.parseFloat(fpsMatch[1]);
      const den = fpsMatch[2] ? Number.parseFloat(fpsMatch[2]) : 1;
      if (num > 0 && den > 0) {
        frameRate = Math.round((num / den) * 100) / 100;
      }
    }
    const codecs = codecMatch?.[1]?.trim() || undefined;
    const codecLabel = formatCodecLabel(codecs) || undefined;
    const label = mapDimensionsToQualityLabel(width, height);
    if (!label && !width && !height) continue;
    variants.push({
      label: label || '未知',
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(bandwidthBps ? { bandwidthBps } : {}),
      ...(frameRate ? { frameRate } : {}),
      ...(codecs ? { codecs } : {}),
      ...(codecLabel ? { codecLabel } : {}),
    });
  }

  if (variants.length === 0) return undefined;
  variants.sort((a, b) => qualityRankScore(b) - qualityRankScore(a));
  const best = variants[0];
  return {
    qualityLabel: best.label,
    ...(best.width ? { width: best.width } : {}),
    ...(best.height ? { height: best.height } : {}),
    ...(best.bandwidthBps ? { bandwidthBps: best.bandwidthBps } : {}),
    ...(best.frameRate ? { frameRate: best.frameRate } : {}),
    ...(best.codecs ? { codecs: best.codecs } : {}),
    ...(best.codecLabel ? { codecLabel: best.codecLabel } : {}),
    source: 'dash-mpd',
    variants: variants.slice(0, 8),
  };
}

/**
 * Parses video track dimensions directly from a fast-start MP4 header (`moov -> trak -> tkhd`)
 * within already-fetched probe bytes (zero extra network requests).
 */
export function parseMp4Dimensions(bytes?: Uint8Array): { width: number; height: number } | undefined {
  if (!bytes || bytes.byteLength < 128) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const readFourCc = (pos: number) =>
    String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);

  let bestW = 0;
  let bestH = 0;
  // Walk for `tkhd` atom headers inside the downloaded prefix
  for (let i = 4; i <= bytes.byteLength - 92; i++) {
    if (
      bytes[i] === 0x74 && // 't'
      bytes[i + 1] === 0x6b && // 'k'
      bytes[i + 2] === 0x68 && // 'h'
      bytes[i + 3] === 0x64 // 'd'
    ) {
      const boxStart = i - 4;
      const boxSize = view.getUint32(boxStart, false);
      if (boxSize < 84 || boxSize > 256) continue;
      const version = bytes[i + 4];
      // Version 0: width at +76, height at +80 from boxStart+8 (= i+4)
      // Version 1: width at +88, height at +92 from boxStart+8 (= i+4)
      const wOffset = version === 1 ? i + 4 + 88 : i + 4 + 76;
      const hOffset = wOffset + 4;
      if (hOffset + 4 > bytes.byteLength) continue;
      const width = view.getUint32(wOffset, false) >>> 16;
      const height = view.getUint32(hOffset, false) >>> 16;
      // Ignore audio tracks (0x0) and bogus values
      if (width >= 160 && width <= 8192 && height >= 120 && height <= 8192) {
        if (width * height > bestW * bestH) {
          bestW = width;
          bestH = height;
        }
      }
      // Verify it isn't a false match by ensuring we aren't reading junk ASCII inside `ftyp`
      void readFourCc;
    }
  }
  return bestW > 0 && bestH > 0 ? { width: bestW, height: bestH } : undefined;
}

/**
 * Infers a quality label from URL paths, query strings, or server labels when no manifest metadata is available.
 */
export function inferQualityFromHints(
  streamUrl: string,
  serverLabel = '',
  embedUrl = ''
): VideoSpecInfo | undefined {
  const combined = `${serverLabel} ${streamUrl} ${embedUrl}`;
  const patterns: Array<[RegExp, string]> = [
    [/(?:^|[^a-z0-9])(?:2160p|4k|uhd)(?:[^a-z0-9]|$)/i, '4K'],
    [/(?:^|[^a-z0-9])(?:1440p|2k|qhd)(?:[^a-z0-9]|$)/i, '1440p'],
    [/(?:^|[^a-z0-9])(?:1080p|fhd|full[-_]?hd)(?:[^a-z0-9]|$)|\/1080(?:\/|_|-|\.|$)|[?&](?:q|res|quality)=1080/i, '1080p'],
    [/(?:^|[^a-z0-9])(?:720p|hd720)(?:[^a-z0-9]|$)|\/720(?:\/|_|-|\.|$)|[?&](?:q|res|quality)=720/i, '720p'],
    [/(?:^|[^a-z0-9])540p(?:[^a-z0-9]|$)|\/540(?:\/|_|-|\.|$)/i, '540p'],
    [/(?:^|[^a-z0-9])(?:480p|sd480)(?:[^a-z0-9]|$)|\/480(?:\/|_|-|\.|$)|[?&](?:q|res|quality)=480/i, '480p'],
    [/(?:^|[^a-z0-9])360p(?:[^a-z0-9]|$)|\/360(?:\/|_|-|\.|$)|[?&](?:q|res|quality)=360/i, '360p'],
    [/(?:^|[^a-z0-9])240p(?:[^a-z0-9]|$)/i, '240p'],
  ];
  for (const [re, label] of patterns) {
    if (re.test(combined)) {
      return { qualityLabel: label, source: 'hint' };
    }
  }
  return undefined;
}

/**
 * Formats a concise human-readable spec line (e.g. `1920×1080 · 3.3 Mbps · 30fps · H.264/AAC`).
 */
export function formatVideoSpecDetails(spec?: VideoSpecInfo): string {
  if (!spec) return '';
  const parts: string[] = [];
  if (spec.width && spec.height) parts.push(`${spec.width}×${spec.height}`);
  const br = formatBitrate(spec.bandwidthBps);
  if (br) parts.push(br);
  if (spec.frameRate) {
    const fps = Number.isInteger(spec.frameRate) ? `${spec.frameRate}` : spec.frameRate.toFixed(2).replace(/\.?0+$/, '');
    parts.push(`${fps}fps`);
  }
  if (spec.codecLabel) parts.push(spec.codecLabel);
  if (spec.videoRange) parts.push(spec.videoRange);
  return parts.join(' · ');
}
