import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Maximize2,
  Minimize2,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import {
  countLogLevels,
  filterLogEntries,
  formatDebugLogExport,
  parseLogEntries,
  tokenizeLogLine,
  type DebugLogExportMeta,
  type LogFilterLevel,
  type LogLevel,
  type LogToken,
} from '../lib/logConsole';

export interface DebugLogConsoleProps {
  logs: string[];
  title?: string;
  exportMeta?: DebugLogExportMeta;
  /** Default viewport max-height class when collapsed (e.g. 'max-h-56') */
  compactMaxHeightClass?: string;
  /** Auto-scroll to newest log line as new lines arrive */
  autoScroll?: boolean;
  /** Optional className applied to the outer container */
  className?: string;
}

async function copyTextSafely(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below for restricted WebView / iframe contexts.
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.className = 'fixed -top-full -left-full opacity-0 pointer-events-none';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

function getHttpTokenClass(text: string): string {
  const m = text.match(/([1-5]\d\d)/);
  const code = m ? Number(m[1]) : 0;
  if (code >= 500) {
    return 'px-1 rounded bg-rose-50 text-rose-700 border border-rose-200/70 font-semibold';
  }
  if (code >= 400) {
    return 'px-1 rounded bg-amber-50 text-amber-700 border border-amber-200/70 font-semibold';
  }
  if (code >= 200 && code < 300) {
    return 'px-1 rounded bg-emerald-50 text-emerald-700 border border-emerald-200/70 font-semibold';
  }
  return 'px-1 rounded bg-sky-50 text-sky-700 border border-sky-200/70 font-semibold';
}

function renderToken(token: LogToken, key: number) {
  switch (token.kind) {
    case 'search':
      return (
        <mark
          key={key}
          className="bg-amber-200 text-amber-950 rounded-sm px-0.5 font-semibold"
        >
          {token.text}
        </mark>
      );
    case 'tag':
      return (
        <span
          key={key}
          className="text-indigo-700 bg-indigo-50 border border-indigo-200/60 rounded-sm px-1 font-medium"
        >
          {token.text}
        </span>
      );
    case 'url':
      return (
        <span
          key={key}
          className="text-blue-600 underline decoration-blue-300/80 underline-offset-2"
        >
          {token.text}
        </span>
      );
    case 'http':
      return (
        <span key={key} className={getHttpTokenClass(token.text)}>
          {token.text}
        </span>
      );
    case 'keyword':
      return (
        <span key={key} className="text-teal-700 font-medium">
          {token.text}
        </span>
      );
    case 'ok':
      return (
        <span key={key} className="text-emerald-700 font-medium">
          {token.text}
        </span>
      );
    case 'warn':
      return (
        <span key={key} className="text-amber-700 font-medium">
          {token.text}
        </span>
      );
    case 'error':
      return (
        <span key={key} className="text-rose-700 font-semibold">
          {token.text}
        </span>
      );
    default:
      return <span key={key}>{token.text}</span>;
  }
}

function getLevelRowStyle(level: LogLevel): string {
  if (level === 'error') {
    return 'border-l-2 border-l-rose-400 bg-rose-50/45 hover:bg-rose-50/75';
  }
  if (level === 'warn') {
    return 'border-l-2 border-l-amber-400 bg-amber-50/40 hover:bg-amber-50/70';
  }
  return 'border-l-2 border-l-transparent bg-white hover:bg-slate-50/90';
}

function getLevelBadge(level: LogLevel): { label: string; className: string } {
  if (level === 'error') {
    return {
      label: 'ERR',
      className: 'bg-rose-50 text-rose-700 border border-rose-200/80',
    };
  }
  if (level === 'warn') {
    return {
      label: 'WRN',
      className: 'bg-amber-50 text-amber-700 border border-amber-200/80',
    };
  }
  return {
    label: 'INF',
    className: 'bg-sky-50 text-sky-700 border border-sky-200/70',
  };
}

export function DebugLogConsole({
  logs,
  title = '实时抓取日志',
  exportMeta,
  compactMaxHeightClass = 'max-h-56',
  autoScroll = false,
  className = '',
}: DebugLogConsoleProps) {
  const [levelFilter, setLevelFilter] = useState<LogFilterLevel>('all');
  const [query, setQuery] = useState('');
  const [isExpanded, setIsExpanded] = useState(false);
  const [copiedFull, setCopiedFull] = useState(false);
  const [copiedLineIdx, setCopiedLineIdx] = useState<number | null>(null);
  const [followTail, setFollowTail] = useState(autoScroll);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const entries = useMemo(() => parseLogEntries(logs), [logs]);
  const counts = useMemo(() => countLogLevels(entries), [entries]);
  const filteredEntries = useMemo(
    () => filterLogEntries(entries, { level: levelFilter, query }),
    [entries, levelFilter, query]
  );

  const padWidth = Math.max(2, String(counts.all).length);
  const isFiltered = levelFilter !== 'all' || query.trim().length > 0;

  useEffect(() => {
    if (!followTail || !scrollRef.current) return;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [logs.length, followTail]);

  const handleCopyFull = async () => {
    const payload = formatDebugLogExport(entries, {
      title,
      ...exportMeta,
    });
    const ok = await copyTextSafely(payload);
    if (ok) {
      setCopiedFull(true);
      window.setTimeout(() => setCopiedFull(false), 1800);
    }
  };

  const handleCopySingleLine = async (index: number, raw: string) => {
    const ok = await copyTextSafely(raw);
    if (ok) {
      setCopiedLineIdx(index);
      window.setTimeout(
        () => setCopiedLineIdx((prev) => (prev === index ? null : prev)),
        1500
      );
    }
  };

  const levelTabs: Array<{
    key: LogFilterLevel;
    label: string;
    count: number;
    activeTextClass: string;
    countClass: string;
  }> = [
    {
      key: 'all',
      label: '全部',
      count: counts.all,
      activeTextClass: 'text-slate-900',
      countClass: 'text-slate-500',
    },
    {
      key: 'info',
      label: 'Info',
      count: counts.info,
      activeTextClass: 'text-sky-700',
      countClass: counts.info > 0 ? 'text-sky-600' : 'text-slate-400',
    },
    {
      key: 'warn',
      label: 'Warn',
      count: counts.warn,
      activeTextClass: 'text-amber-700',
      countClass: counts.warn > 0 ? 'text-amber-600' : 'text-slate-400',
    },
    {
      key: 'error',
      label: 'Error',
      count: counts.error,
      activeTextClass: 'text-rose-700',
      countClass: counts.error > 0 ? 'text-rose-600' : 'text-slate-400',
    },
  ];

  return (
    <div
      className={`rounded-xl border border-slate-200 bg-white overflow-hidden ${className}`}
    >
      {/* Light airy header toolbar */}
      <div className="border-b border-slate-200/80 bg-slate-50/75 px-3 py-2 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Terminal className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
            <span className="text-xs font-semibold text-slate-800 truncate">
              {title}
            </span>
            <span className="text-[11px] font-mono text-slate-400 tabular-nums shrink-0">
              {counts.all} 条
            </span>
            {counts.error > 0 && (
              <span className="px-1.5 py-0.5 rounded-md bg-rose-50 text-rose-600 border border-rose-200/80 text-[10px] font-mono font-semibold tabular-nums shrink-0">
                {counts.error} 错误
              </span>
            )}
            {counts.warn > 0 && counts.error === 0 && (
              <span className="px-1.5 py-0.5 rounded-md bg-amber-50 text-amber-700 border border-amber-200/80 text-[10px] font-mono font-semibold tabular-nums shrink-0">
                {counts.warn} 警告
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {autoScroll && (
              <button
                type="button"
                onClick={() => setFollowTail((prev) => !prev)}
                className={`inline-flex items-center h-6 px-2 rounded-md text-[11px] font-medium border transition-colors whitespace-nowrap ${
                  followTail
                    ? 'border-blue-200 bg-blue-50 text-blue-700'
                    : 'border-slate-200 bg-white text-slate-500 hover:text-slate-800 hover:bg-slate-50'
                }`}
                title="自动滚动到最新日志"
              >
                {followTail ? '跟随底部' : '手动浏览'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setIsExpanded((prev) => !prev)}
              className="inline-flex items-center justify-center w-6 h-6 rounded-md border border-slate-200 bg-white text-slate-500 hover:text-slate-800 hover:bg-slate-100/70 transition-colors"
              title={isExpanded ? '收起高度' : '展开更高视图'}
              aria-label={isExpanded ? '收起高度' : '展开更高视图'}
            >
              {isExpanded ? (
                <Minimize2 className="w-3 h-3" aria-hidden="true" />
              ) : (
                <Maximize2 className="w-3 h-3" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              onClick={() => void handleCopyFull()}
              disabled={counts.all === 0}
              className={`inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11px] font-medium border transition-colors whitespace-nowrap disabled:opacity-40 ${
                copiedFull
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100/80 hover:text-slate-900'
              }`}
              title="一键复制包含统计信息、等级标记与全部行的完整调试日志"
            >
              {copiedFull ? (
                <Check className="w-3 h-3 text-emerald-600" aria-hidden="true" />
              ) : (
                <Copy className="w-3 h-3 text-slate-400" aria-hidden="true" />
              )}
              <span>{copiedFull ? '已复制' : '复制完整日志'}</span>
            </button>
          </div>
        </div>

        {/* Soft segmented level filter & keyword search */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <div
            className="inline-flex items-center gap-0.5 rounded-lg bg-slate-200/55 p-0.5 self-start flex-wrap"
            role="group"
            aria-label="日志等级过滤"
          >
            {levelTabs.map((tab) => {
              const active = levelFilter === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setLevelFilter(tab.key)}
                  className={`inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11px] font-medium transition-all whitespace-nowrap ${
                    active
                      ? `bg-white shadow-2xs ring-1 ring-slate-200/80 ${tab.activeTextClass}`
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span
                    className={`font-mono text-[10px] tabular-nums ${
                      active ? 'opacity-80' : tab.countClass
                    }`}
                  >
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="relative flex-1 min-w-0">
            <Search
              className="w-3 h-3 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="筛选并高亮关键字..."
              aria-label="筛选并高亮日志关键字"
              className="w-full h-7 pl-7 pr-7 rounded-lg border border-slate-200 bg-white text-[11px] text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                aria-label="清除日志关键字"
              >
                <X className="w-3 h-3" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Crisp light log stream */}
      <div
        ref={scrollRef}
        className={`overflow-y-auto overflow-x-hidden bg-white font-mono text-[11px] leading-relaxed divide-y divide-slate-100 ${
          isExpanded ? 'max-h-[28rem]' : compactMaxHeightClass
        }`}
      >
        {filteredEntries.length === 0 ? (
          <div className="px-3 py-6 text-center text-[11px] text-slate-500 space-y-2">
            <p>
              {counts.all === 0
                ? '暂无抓取日志'
                : '当前等级或关键字筛选下没有匹配的日志'}
            </p>
            {isFiltered && (
              <button
                type="button"
                onClick={() => {
                  setLevelFilter('all');
                  setQuery('');
                }}
                className="inline-flex items-center h-6 px-2.5 rounded-md border border-slate-200 bg-white text-[11px] font-medium text-slate-700 hover:bg-slate-50 transition-colors"
              >
                显示全部日志
              </button>
            )}
          </div>
        ) : (
          filteredEntries.map((entry) => {
            const badge = getLevelBadge(entry.level);
            const tokens = tokenizeLogLine(entry.raw, query);
            const lineCopied = copiedLineIdx === entry.index;
            return (
              <div
                key={`${entry.index}-${entry.raw.slice(0, 24)}`}
                className={`group flex items-start gap-2 px-2.5 py-1.5 transition-colors ${getLevelRowStyle(entry.level)}`}
              >
                <span className="text-[10px] text-slate-300 tabular-nums shrink-0 select-none pt-0.5">
                  {String(entry.index).padStart(padWidth, '0')}
                </span>
                <span
                  className={`text-[9px] font-bold tracking-wide px-1 py-0 rounded shrink-0 select-none mt-0.5 ${badge.className}`}
                >
                  {badge.label}
                </span>
                <span className="flex-1 min-w-0 break-all text-slate-700">
                  {tokens.map((tok, i) => renderToken(tok, i))}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopySingleLine(entry.index, entry.raw)}
                  className={`shrink-0 inline-flex items-center justify-center w-5 h-5 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-opacity ${
                    lineCopied
                      ? 'opacity-100 text-emerald-600'
                      : 'opacity-70 sm:opacity-0 sm:group-hover:opacity-100'
                  }`}
                  title="复制此行"
                  aria-label="复制此行"
                >
                  {lineCopied ? (
                    <Check className="w-3 h-3" aria-hidden="true" />
                  ) : (
                    <Copy className="w-3 h-3" aria-hidden="true" />
                  )}
                </button>
              </div>
            );
          })
        )}
      </div>

      {/* Subtle footer legend & summary */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/70 px-3 py-1.5 text-[10px] text-slate-500">
        <div className="flex items-center gap-2.5 flex-wrap">
          <span className="inline-flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-blue-500" aria-hidden="true" />
            URL
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-teal-500" aria-hidden="true" />
            协议
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
            成功
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-500" aria-hidden="true" />
            警告
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-rose-500" aria-hidden="true" />
            错误
          </span>
        </div>
        <span className="font-mono tabular-nums text-slate-400">
          {isFiltered
            ? `显示 ${filteredEntries.length} / ${counts.all} 条 · 复制始终导出全部`
            : `共 ${counts.all} 条`}
        </span>
      </div>
    </div>
  );
}
