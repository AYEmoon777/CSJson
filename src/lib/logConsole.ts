export type LogLevel = 'info' | 'warn' | 'error';
export type LogFilterLevel = 'all' | LogLevel;

export interface ParsedLogEntry {
  /** 1-based line number in the original full log list */
  index: number;
  raw: string;
  level: LogLevel;
}

export interface LogLevelCounts {
  all: number;
  info: number;
  warn: number;
  error: number;
}

export type LogTokenKind =
  | 'text'
  | 'search'
  | 'tag'
  | 'url'
  | 'http'
  | 'keyword'
  | 'ok'
  | 'warn'
  | 'error';

export interface LogToken {
  text: string;
  kind: LogTokenKind;
}

export interface DebugLogExportMeta {
  title?: string;
  siteName?: string;
  siteUrl?: string;
  extraNotes?: string[];
  exportedAt?: Date;
}

const EXPLICIT_ERROR_PREFIX_RE = /^\s*\[(?:ERROR|ERR|FATAL)\]/i;
const EXPLICIT_WARN_PREFIX_RE = /^\s*\[(?:WARN|WARNING)\]/i;
const EXPLICIT_INFO_PREFIX_RE = /^\s*\[(?:INFO|DEBUG)\]/i;

const RECOVERED_HINT_RE =
  /(?:已自动修正|已自动完成|重试成功|已成功通过|已自动同步|已自动获取|绕过成功|恢复正常|已通过)/i;

const ERROR_CONTENT_RE =
  /(?:请求失败|解析失败|抓取失败|验证失败|探测失败|提取失败|连接失败|同步失败|构建失败|失败[：:(（\s]|错误|异常|崩溃|无法播放|无法解析|无法连接|无法获取|未通过|未能从响应中解析|返回空内容|SyntaxError|TypeError|ReferenceError|NetworkError|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|\bFAILED\b|\bFATAL\b|HTTP\s*5\d\d|HTTP\s*4(?:0[01456789]|29))/i;

const WARN_CONTENT_RE =
  /(?:跳过|警告|超时|达限时|总超时|验证码|captcha|cloudflare|turnstile|反爬|反广告|E_ADBLOCK|人机验证|门禁|拦截|未直接包含|无结果|降级|回退|重试|缺少播放器字段|非\s*JSON|已排除|HTTP\s*403|HTTP\s*3\d\d|未能完成|疑似|仅捕获到|未找到|未命中|自动修正)/i;

/**
 * Classifies a raw extraction / playback / pipeline log line into info, warn, or error.
 */
export function classifyLogLevel(line: string): LogLevel {
  const text = (line || '').trim();
  if (!text) return 'info';

  if (EXPLICIT_ERROR_PREFIX_RE.test(text)) return 'error';
  if (EXPLICIT_WARN_PREFIX_RE.test(text)) return 'warn';
  if (EXPLICIT_INFO_PREFIX_RE.test(text)) {
    if (ERROR_CONTENT_RE.test(text) && !RECOVERED_HINT_RE.test(text)) return 'error';
    if (WARN_CONTENT_RE.test(text)) return 'warn';
    return 'info';
  }

  // Recovered actions (e.g. "原详情页返回 HTTP 404，已自动修正路径 → ...") should be warn rather than fatal error.
  if (RECOVERED_HINT_RE.test(text)) {
    if (WARN_CONTENT_RE.test(text) || /HTTP\s*[45]\d\d/i.test(text)) return 'warn';
    return 'info';
  }

  if (ERROR_CONTENT_RE.test(text)) return 'error';
  if (WARN_CONTENT_RE.test(text)) return 'warn';
  return 'info';
}

export function parseLogEntries(lines: string[]): ParsedLogEntry[] {
  return lines.map((raw, i) => ({
    index: i + 1,
    raw,
    level: classifyLogLevel(raw),
  }));
}

export function countLogLevels(entries: ParsedLogEntry[]): LogLevelCounts {
  let info = 0;
  let warn = 0;
  let error = 0;
  for (const entry of entries) {
    if (entry.level === 'error') error += 1;
    else if (entry.level === 'warn') warn += 1;
    else info += 1;
  }
  return {
    all: entries.length,
    info,
    warn,
    error,
  };
}

export function filterLogEntries(
  entries: ParsedLogEntry[],
  options: { level?: LogFilterLevel; query?: string }
): ParsedLogEntry[] {
  const level = options.level || 'all';
  const q = (options.query || '').trim().toLowerCase();
  return entries.filter((entry) => {
    if (level !== 'all' && entry.level !== level) return false;
    if (q && !entry.raw.toLowerCase().includes(q)) return false;
    return true;
  });
}

// Ordered from highest specificity (URLs, tags, HTTP status) to status words and technical keywords.
const SEMANTIC_TOKEN_RE =
  /(https?:\/\/[^\s,;)）"'<>]+)|(\[(?:大脑决策|ERROR|ERR|WARN|WARNING|INFO|DEBUG|线路[^\]]*|[^\]\n]{1,18})\])|(HTTP\s+[1-5]\d\d)|(\b(?:E_ADBLOCK|CAPTCHA|Cloudflare|Turnstile|WebView|Playwright|CSRF|Cookie|Referer|m3u8|mp4|hls|JSON|HTML|RSS|POST|GET|ajax\/suggest|api\/proxy\.php)\b)|(请求失败|解析失败|抓取失败|验证失败|未能从响应中解析|返回空内容|无法播放|无法解析|失败|错误|异常|未通过|SyntaxError|TypeError|NetworkError)|(验证码|反爬|反广告|人机验证|门禁|拦截|超时|跳过|降级|回退|重试|无结果|疑似)|(精确匹配|重试成功|已自动修正|已成功通过|已自动同步|已自动获取|命中|通过|成功|已获取|已解析|已验证)/gi;

function classifySemanticMatch(match: RegExpExecArray): LogTokenKind {
  if (match[1]) return 'url';
  if (match[2]) return 'tag';
  if (match[3]) return 'http';
  if (match[4]) return 'keyword';
  if (match[5]) return 'error';
  if (match[6]) return 'warn';
  if (match[7]) return 'ok';
  return 'text';
}

function splitBySearchQuery(
  tokens: LogToken[],
  query: string
): LogToken[] {
  const needle = query.trim();
  if (!needle) return tokens;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const searchRe = new RegExp(`(${escaped})`, 'gi');
  const result: LogToken[] = [];

  for (const token of tokens) {
    let last = 0;
    searchRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = searchRe.exec(token.text)) !== null) {
      if (m.index > last) {
        result.push({ text: token.text.slice(last, m.index), kind: token.kind });
      }
      result.push({ text: m[0], kind: 'search' });
      last = m.index + m[0].length;
    }
    if (last === 0) {
      result.push(token);
    } else if (last < token.text.length) {
      result.push({ text: token.text.slice(last), kind: token.kind });
    }
  }
  return result;
}

/**
 * Splits a log line into semantic highlight tokens (URLs, tags, HTTP status codes,
 * key streaming/anti-bot keywords, and status terms), overlaying an optional search highlight.
 */
export function tokenizeLogLine(line: string, searchQuery?: string): LogToken[] {
  if (!line) return [];
  const tokens: LogToken[] = [];
  let lastIndex = 0;
  SEMANTIC_TOKEN_RE.lastIndex = 0;

  let m: RegExpExecArray | null;
  while ((m = SEMANTIC_TOKEN_RE.exec(line)) !== null) {
    if (m.index > lastIndex) {
      tokens.push({ text: line.slice(lastIndex, m.index), kind: 'text' });
    }
    tokens.push({ text: m[0], kind: classifySemanticMatch(m) });
    lastIndex = m.index + m[0].length;
  }

  if (lastIndex < line.length) {
    tokens.push({ text: line.slice(lastIndex), kind: 'text' });
  }

  return searchQuery && searchQuery.trim()
    ? splitBySearchQuery(tokens, searchQuery)
    : tokens;
}

function levelLabel(level: LogLevel): string {
  if (level === 'error') return 'ERROR';
  if (level === 'warn') return 'WARN';
  return 'INFO';
}

/**
 * Formats the complete debug log into a structured, shareable plain-text report.
 */
export function formatDebugLogExport(
  entries: ParsedLogEntry[],
  meta?: DebugLogExportMeta
): string {
  const counts = countLogLevels(entries);
  const ts = (meta?.exportedAt || new Date()).toISOString();
  const title = meta?.title || '实时抓取调试日志';
  const lines: string[] = [
    `=== ${title} ===`,
    `导出时间: ${ts}`,
  ];
  if (meta?.siteName) lines.push(`站点名称: ${meta.siteName}`);
  if (meta?.siteUrl) lines.push(`站点地址: ${meta.siteUrl}`);
  if (meta?.extraNotes && meta.extraNotes.length > 0) {
    for (const note of meta.extraNotes) {
      if (note.trim()) lines.push(note.trim());
    }
  }
  lines.push(
    `统计汇总: 共 ${counts.all} 条 (INFO: ${counts.info} | WARN: ${counts.warn} | ERROR: ${counts.error})`,
    '------------------------------------------------------------'
  );

  const padWidth = Math.max(2, String(counts.all).length);
  for (const entry of entries) {
    const idx = String(entry.index).padStart(padWidth, '0');
    lines.push(`${idx} [${levelLabel(entry.level)}] ${entry.raw}`);
  }
  lines.push('============================================================');
  return lines.join('\n');
}
