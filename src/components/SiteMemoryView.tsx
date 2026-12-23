import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  ArrowUpRight,
  Database,
  Download,
  Play,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { SiteMemoryRecord } from '../types/cloudstream';
import {
  exportSiteMemoryBundle,
  parseAndValidateMemoryImport,
  searchSiteMemoryRecords,
} from '../lib/siteMemory';
import { downloadTextFile } from '../lib/exporter';
import { SiteCheckBadges } from './SiteCheckBadges';

interface SiteMemoryViewProps {
  records: SiteMemoryRecord[];
  onApplyToWorkspace: (record: SiteMemoryRecord) => void;
  onRunAutoVerify: (record: SiteMemoryRecord) => void;
  onDeleteRecord: (id: string) => void;
  onImportRecords: (incoming: SiteMemoryRecord[], mode: 'merge' | 'replace') => void;
  onGoToExtractor: () => void;
  onNotify: (message: string) => void;
}

function formatShortTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '-';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}`;
}

export function SiteMemoryView({
  records,
  onApplyToWorkspace,
  onRunAutoVerify,
  onDeleteRecord,
  onImportRecords,
  onGoToExtractor,
  onNotify,
}: SiteMemoryViewProps) {
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'both' | 'playback_only'>('all');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge');
  const [isExporting, setIsExporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const dualVerifiedCount = useMemo(
    () => records.filter((r) => Boolean(r.searchVerified || r.searchConfig?.verified) && r.playbackVerified !== false).length,
    [records]
  );

  const filteredRecords = useMemo(() => {
    const byQuery = searchSiteMemoryRecords(records, query);
    if (statusFilter === 'both') {
      return byQuery.filter(
        (r) => Boolean(r.searchVerified || r.searchConfig?.verified) && r.playbackVerified !== false
      );
    }
    if (statusFilter === 'playback_only') {
      return byQuery.filter((r) => !Boolean(r.searchVerified || r.searchConfig?.verified));
    }
    return byQuery;
  }, [records, query, statusFilter]);

  async function handleExportJson() {
    if (records.length === 0) {
      onNotify('当前历史记忆库为空，暂无可导出的站点方案');
      return;
    }
    setIsExporting(true);
    try {
      const jsonText = exportSiteMemoryBundle(records);
      const stamp = new Date().toISOString().slice(0, 10);
      const res = await downloadTextFile(
        `cloudstream-site-memory-${stamp}.json`,
        jsonText,
        'application/json'
      );
      onNotify(res.message);
    } catch (err) {
      onNotify(err instanceof Error ? `导出记忆库失败：${err.message}` : '导出记忆库失败');
    } finally {
      setIsExporting(false);
    }
  }

  async function handleImportFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseAndValidateMemoryImport(text);
      if (!parsed.ok) {
        onNotify(`导入失败：${parsed.error || '文件格式无效'}`);
        return;
      }
      if (parsed.records.length === 0) {
        onNotify('导入文件中没有找到有效的站点记忆记录');
        return;
      }
      onImportRecords(parsed.records, importMode);
      const skippedHint = parsed.skippedCount > 0 ? `（跳过 ${parsed.skippedCount} 条无效条目）` : '';
      onNotify(
        `已${importMode === 'replace' ? '覆盖' : '合并'}导入 ${parsed.records.length} 个历史站点方案${skippedHint}`
      );
    } catch (err) {
      onNotify(err instanceof Error ? `读取文件失败：${err.message}` : '读取导入文件失败');
    }
  }

  return (
    <section aria-label="历史网站记忆库" className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-lg sm:text-xl font-bold text-slate-900 tracking-tight">
              历史网站记忆库
            </h1>
            <p className="mt-1 text-xs sm:text-sm text-slate-600 leading-relaxed">
              凡是成功解密出可用播放链接的网站，均会自动记录其抓取策略、搜索目录、动态播放器与解密方案组合，永久保留除非手动删除。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select
              aria-label="导入方式"
              value={importMode}
              onChange={(e) => setImportMode(e.target.value === 'replace' ? 'replace' : 'merge')}
              className="h-9 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 focus:border-blue-600 focus:outline-none"
            >
              <option value="merge">导入模式：合并去重</option>
              <option value="replace">导入模式：覆盖现有</option>
            </select>

            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              onChange={(e) => void handleImportFileChange(e)}
              className="hidden"
            />

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 h-9 px-3 text-xs sm:text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>导入 JSON</span>
            </button>

            <button
              type="button"
              onClick={() => void handleExportJson()}
              disabled={isExporting || records.length === 0}
              className="inline-flex items-center gap-1.5 h-9 px-3.5 text-xs sm:text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{isExporting ? '导出中...' : '导出记忆库'}</span>
            </button>
          </div>
        </div>

        {/* Search input, verification filter & concise metadata line */}
        <div className="mt-4 flex flex-col gap-3">
          <div className="flex flex-col sm:flex-row sm:items-center gap-3">
            <div className="relative flex-1">
              <Search
                className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="输入站名、域名、CMS、搜索目录或解密方式查询..."
                className="w-full h-10 rounded-lg border border-slate-300 bg-white pl-9 pr-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="清空查询"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 rounded"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
            <div className="text-xs text-slate-500 tabular-nums whitespace-nowrap shrink-0">
              已记忆 <span className="font-semibold text-slate-800">{records.length}</span> 个站点 ·
              双✓全通 <span className="font-semibold text-emerald-700">{dualVerifiedCount}</span> ·
              当前匹配 <span className="font-semibold text-slate-800">{filteredRecords.length}</span> 条
            </div>
          </div>

          {records.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-slate-400 mr-1">状态筛选：</span>
              <button
                type="button"
                onClick={() => setStatusFilter('all')}
                className={`px-2.5 py-1 rounded-md border font-medium transition-colors tabular-nums ${
                  statusFilter === 'all'
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                }`}
              >
                全部 ({records.length})
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter('both')}
                className={`px-2.5 py-1 rounded-md border font-medium transition-colors tabular-nums ${
                  statusFilter === 'both'
                    ? 'bg-emerald-700 text-white border-emerald-700'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-emerald-50/60 hover:text-emerald-800'
                }`}
              >
                目录✓ + 播放✓ ({dualVerifiedCount})
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter('playback_only')}
                className={`px-2.5 py-1 rounded-md border font-medium transition-colors tabular-nums ${
                  statusFilter === 'playback_only'
                    ? 'bg-sky-700 text-white border-sky-700'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-sky-50/60 hover:text-sky-800'
                }`}
              >
                仅播放✓ / 待补目录 ({Math.max(0, records.length - dualVerifiedCount)})
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Empty state or populated table */}
      {records.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl px-6 py-12 text-center">
          <Database className="w-10 h-10 text-slate-300 mx-auto" aria-hidden="true" />
          <h2 className="mt-3 text-base font-semibold text-slate-900">暂无已记忆的可播网站</h2>
          <p className="mt-1.5 text-sm text-slate-600 max-w-md mx-auto leading-relaxed">
            在提取工坊中使用“一键全自动解析”或手动“搜片并验证可播性”，只要成功解密出可播放视频流，系统会自动把站点与对应解决方案组合记入这里。
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={onGoToExtractor}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors"
            >
              <Play className="w-4 h-4" aria-hidden="true" />
              <span>去提取工坊全自动解析</span>
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-colors"
            >
              <Upload className="w-4 h-4" aria-hidden="true" />
              <span>导入已有记忆库文件</span>
            </button>
          </div>
        </div>
      ) : filteredRecords.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl px-6 py-10 text-center">
          <p className="text-sm text-slate-600">未找到与「{query}」匹配的历史站点方案</p>
          <button
            type="button"
            onClick={() => setQuery('')}
            className="mt-3 px-3 py-1.5 text-xs font-medium text-blue-600 hover:text-blue-700"
          >
            清除筛选条件
          </button>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-200">
          {filteredRecords.map((rec) => {
            const isConfirming = confirmDeleteId === rec.id;
            return (
              <article
                key={rec.id}
                className="p-4 sm:p-5 hover:bg-slate-50/70 transition-colors"
              >
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                      <h2 className="text-base font-semibold text-slate-900 break-words">
                        {rec.name}
                      </h2>
                      <SiteCheckBadges
                        searchVerified={Boolean(rec.searchVerified || rec.searchConfig?.verified)}
                        playbackVerified={rec.playbackVerified !== false}
                        size="md"
                        searchHint={rec.searchUrlTemplate || undefined}
                        playbackHint={
                          rec.bestStreamType
                            ? `${rec.bestStreamType.toUpperCase()} · ${rec.playableCount}/${rec.totalRoutesTested} 条可播`
                            : undefined
                        }
                      />
                    </div>
                    <div className="font-mono text-xs text-slate-500 break-all">
                      {rec.mainUrl}
                    </div>

                    <p className="text-xs text-slate-500 tabular-nums">
                      {rec.cmsType} · 可播 {rec.playableCount}/{rec.totalRoutesTested} 条 · 累计成功{' '}
                      {rec.successCount} 次 · 最近验证 {formatShortTime(rec.lastVerifiedAt)}
                    </p>

                    <div className="text-xs sm:text-sm text-slate-800 leading-relaxed">
                      <span className="font-medium text-slate-600">方案组合：</span>
                      <span>{rec.solutionSummary}</span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-xs text-slate-600 pt-0.5">
                      {rec.searchUrlTemplate && (
                        <div className="truncate">
                          <span className="text-slate-400">搜索目录：</span>
                          <span className="font-mono text-slate-700">
                            {rec.searchConfig?.method || 'GET'} {rec.searchUrlTemplate}
                          </span>
                        </div>
                      )}
                      {rec.dynamicPlayer?.endpoint && (
                        <div className="truncate">
                          <span className="text-slate-400">动态接口：</span>
                          <span className="font-mono text-slate-700">
                            {rec.dynamicPlayer.method} {rec.dynamicPlayer.endpoint} ({rec.dynamicPlayer.encryption})
                          </span>
                        </div>
                      )}
                      {rec.decryptionMethods.length > 0 && (
                        <div className="truncate">
                          <span className="text-slate-400">解密链路：</span>
                          <span className="text-slate-700">{rec.decryptionMethods.join(' → ')}</span>
                        </div>
                      )}
                      {rec.testedTitle && (
                        <div className="truncate">
                          <span className="text-slate-400">最近实测：</span>
                          <span className="text-slate-700">{rec.testedTitle}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0 pt-1 lg:pt-0">
                    <button
                      type="button"
                      onClick={() => onApplyToWorkspace(rec)}
                      className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0"
                    >
                      <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span>一键调用</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => onRunAutoVerify(rec)}
                      className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
                    >
                      <RotateCcw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span>一键复测</span>
                    </button>

                    {isConfirming ? (
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            onDeleteRecord(rec.id);
                            setConfirmDeleteId(null);
                          }}
                          className="h-8 px-2.5 text-xs font-medium rounded-lg bg-red-600 text-white hover:bg-red-700 transition-colors whitespace-nowrap"
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="h-8 px-2 text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(rec.id)}
                        aria-label={`删除 ${rec.name}`}
                        className="inline-flex items-center gap-1 h-8 px-2.5 text-xs font-medium rounded-lg border border-slate-200 text-slate-500 hover:text-red-600 hover:border-red-200 hover:bg-red-50/50 transition-colors whitespace-nowrap shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        <span>删除</span>
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
