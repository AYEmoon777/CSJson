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
    return 'px-1 rounded bg-rose-500/20 text-rose-300 font-semibold';
  }
  if (code >= 400) {
    return 'px-1 rounded bg-amber-500/20 text-amber-300 font-semibold';
  }
  if (code >= 200 && code < 300) {
    return 'px-1 rounded bg-emerald-500/20 text-emerald-300 font-semibold';
  }
  return 'px-1 rounded bg-sky-500/20 text-sky-300 font-semibold';
}

function renderToken(token: LogToken, key: number) {
  switch (token.kind) {
    case 'search':
      return (
        <mark
          key={key}
          className="bg-amber-300 text-slate-950 rounded-xs px-0.5 font-semibold"
        >
          {token.text}
        </mark>
      );
    case 'tag':
      return (
        <span
          key={key}
          className="text-indigo-300 bg-indigo-500/15 rounded-xs px-1 font-medium"
        >
          {token.text}
        </span>
      );
    case 'url':
      return (
        <span key={key} className="text-sky-300 underline decoration-sky-500/40 underline-offset-2">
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
        <span key={key} className="text-cyan-300 font-medium">
          {token.text}
        </span>
      );
    case 'ok':
      return (
        <span key={key} className="text-emerald-300 font-medium">
          {token.text}
        </span>
      );
    case 'warn':
      return (
        <span key={key} className="text-amber-300 font-medium">
          {token.text}
        </span>
      );
    case 'error':
      return (
        <span key={key} className="text-rose-300 font-semibold">
          {token.text}
        </span>
      );
    default:
      return <span key={key}>{token.text}</span>;
  }
}

function getLevelRowStyle(level: LogLevel): string {
  if (level === 'error') {
    return 'border-l-2 border-l-rose-500 bg-rose-500/[0.07] hover:bg-rose-500/[0.12]';
  }
  if (level === 'warn') {
    return 'border-l-2 border-l-amber-400 bg-amber-500/[0.05] hover:bg-amber-500/[0.10]';
  }
  return 'border-l-2 border-l-transparent hover:bg-slate-900/80';
}

function getLevelBadge(level: LogLevel): { label: string; className: string } {
  if (level === 'error') {
    return {
      label: 'ERR',
      className: 'bg-rose-500/20 text-rose-300 border border-rose-500/30',
    };
  }
  if (level === 'warn') {
    return {
      label: 'WRN',
      className: 'bg-amber-500/15 text-amber-300 border border-amber-500/25',
    };
  }
  return {
    label: 'INF',
    className: 'bg-sky-500/15 text-sky-300 border border-sky-500/20',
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
    activeClass: string;
    countClass: string;
  }> = [
    {
      key: 'all',
      label: '全部',
      count: counts.all,
      activeClass: 'bg-slate-700 text-white border-slate-500',
      countClass: 'text-slate-300',
    },
    {
      key: 'info',
      label: 'Info',
      count: counts.info,
      activeClass: 'bg-sky-500/25 text-sky-200 border-sky-400/60',
      countClass: counts.info > 0 ? 'text-sky-300' : 'text-slate-500',
    },
    {
      key: 'warn',
      label: 'Warn',
      count: counts.warn,
      activeClass: 'bg-amber-500/25 text-amber-200 border-amber-400/60',
      countClass: counts.warn > 0 ? 'text-amber-300' : 'text-slate-500',
    },
    {
      key: 'error',
      label: 'Error',
      count: counts.error,
      activeClass: 'bg-rose-500/25 text-rose-200 border-rose-400/60',
      countClass: counts.error > 0 ? 'text-rose-300' : 'text-slate-500',
    },
  ];

  return (
    <div
      className={`rounded-lg border border-slate-800 bg-slate-950 text-slate-200 overflow-hidden shadow-xs ${className}`}
    >
      {/* Top toolbar */}
      <div className="border-b border-slate-800/90 bg-slate-900/90 px-2.5 sm:px-3 py-2 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Terminal className="w-3.5 h-3.5 text-cyan-400 shrink-0" aria-hidden="true" />
            <span className="text-[11px] font-semibold text-slate-100 truncate">
              {title}
            </span>
            <span className="text-[10px] font-mono text-slate-400 tabular-nums shrink-0">
              {counts.all} 条
            </span>
            {counts.error > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[10px] font-mono font-semibold tabular-nums shrink-0">
                {counts.error} ERR
              </span>
            )}
            {counts.warn > 0 && counts.error === 0 && (
              <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 text-[10px] font-mono font-semibold tabular-nums shrink-0">
                {counts.warn} WRN
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {autoScroll && (
              <button
                type="button"
                onClick={() => setFollowTail((prev) => !prev)}
                className={`inline-flex items-center h-6 px-2 rounded text-[10px] font-medium border transition-colors whitespace-nowrap ${
                  followTail
                    ? 'border-cyan-500/50 bg-cyan-500/15 text-cyan-200'
                    : 'border-slate-700 bg-slate-800/70 text-slate-400 hover:text-slate-200'
                }`}
                title="自动滚动到最新日志"
              >
                {followTail ? '跟随底部' : '手动浏览'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setIsExpanded((prev) => !prev)}
              className="inline-flex items-center justify-center w-6 h-6 rounded border border-slate-700 bg-slate-800/70 text-slate-300 hover:text-white hover:bg-slate-700 transition-colors"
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
              className={`inline-flex items-center gap-1 h-6 px-2 rounded text-[11px] font-medium border transition-colors whitespace-nowrap disabled:opacity-40 ${
                copiedFull
                  ? 'border-emerald-500/60 bg-emerald-500/20 text-emerald-200'
                  : 'border-slate-600 bg-slate-800 text-slate-100 hover:bg-slate-700'
              }`}
              title="一键复制包含统计信息、等级标记与全部行的完整调试日志"
            >
              {copiedFull ? (
                <Check className="w-3 h-3 text-emerald-300" aria-hidden="true" />
              ) : (
                <Copy className="w-3 h-3" aria-hidden="true" />
              )}
              <span>{copiedFull ? '已复制' : '复制完整日志'}</span>
            </button>
          </div>
        </div>

        {/* Filter & keyword highlight bar */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <div className="flex items-center gap-1 flex-wrap" role="group" aria-label="日志等级过滤">
            {levelTabs.map((tab) => {
              const active = levelFilter === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setLevelFilter(tab.key)}
                  className={`inline-flex items-center gap-1 h-6 px-2 rounded border text-[11px] font-medium transition-colors whitespace-nowrap ${
                    active
                      ? tab.activeClass
                      : 'border-slate-800 bg-slate-950/60 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span
                    className={`font-mono text-[10px] tabular-nums ${
                      active ? 'text-current opacity-90' : tab.countClass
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
              className="w-3 h-3 text-slate-500 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="筛选并高亮关键字..."
              aria-label="筛选并高亮日志关键字"
              className="w-full h-6 pl-6 pr-6 rounded border border-slate-700/90 bg-slate-950 text-[11px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500/70"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
                aria-label="清除日志关键字"
              >
                <X className="w-3 h-3" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Log viewport */}
      <div
        ref={scrollRef}
        className={`overflow-y-auto overflow-x-hidden font-mono text-[11px] leading-relaxed divide-y divide-slate-900/80 ${
          isExpanded ? 'max-h-[28rem]' : compactMaxHeightClass
        }`}
      >
        {filteredEntries.length === 0 ? (
          <div className="px-3 py-5 text-center text-[11px] text-slate-400 space-y-2">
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
                className="inline-flex items-center h-6 px-2.5 rounded border border-slate-700 bg-slate-800 text-[11px] text-slate-200 hover:bg-slate-700 transition-colors"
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
                className={`group flex items-start gap-2 px-2 sm:px-2.5 py-1 transition-colors ${getLevelRowStyle(entry.level)}`}
              >
                <span className="text-[10px] text-slate-500 tabular-nums shrink-0 select-none pt-0.5">
                  {String(entry.index).padStart(padWidth, '0')}
                </span>
                <span
                  className={`text-[9px] font-bold tracking-wide px-1 py-0 rounded shrink-0 select-none mt-0.5 ${badge.className}`}
                >
                  {badge.label}
                </span>
                <span className="flex-1 min-w-0 break-all text-slate-200">
                  {tokens.map((tok, i) => renderToken(tok, i))}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopySingleLine(entry.index, entry.raw)}
                  className={`shrink-0 inline-flex items-center justify-center w-5 h-5 rounded text-slate-500 hover:text-white hover:bg-slate-800 transition-opacity ${
                    lineCopied
                      ? 'opacity-100 text-emerald-300'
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

      {/* Subtle footer legend & filtered summary */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 bg-slate-900/60 px-2.5 sm:px-3 py-1 text-[10px] text-slate-400">
        <div className="flex items-center gap-2.5 flex-wrap">
          <span className="inline-flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-sky-400" aria-hidden="true" />
            URL/HTTP
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
            成功
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-400" aria-hidden="true" />
            警告
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-rose-400" aria-hidden="true" />
            错误
          </span>
        </div>
        <span className="font-mono tabular-nums">
          {isFiltered
            ? `显示 ${filteredEntries.length} / ${counts.all} 条（复制按钮始终导出全部）`
            : `共 ${counts.all} 条`}
        </span>
      </div>
    </div>
  );
}
