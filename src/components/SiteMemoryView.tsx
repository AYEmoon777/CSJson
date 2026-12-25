import { useMemo, useState } from 'react';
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
import { searchSiteMemoryRecords } from '../lib/siteMemory';
import { SiteCheckBadges } from './SiteCheckBadges';

interface SiteMemoryViewProps {
  records: SiteMemoryRecord[];
  nonEmptyRepoCount: number;
  totalSiteCount: number;
  isExportingBackup: boolean;
  isRestoringBackup?: boolean;
  onExportBackup: () => void;
  onOpenRestore: () => void;
  onApplyToWorkspace: (record: SiteMemoryRecord) => void;
  onRunAutoVerify: (record: SiteMemoryRecord) => void;
  onDeleteRecord: (id: string) => void;
  onGoToExtractor: () => void;
  globalProxyEnabled?: boolean;
  unsyncedVerifiedCount?: number;
  onSyncVerifiedSites?: () => void;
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
  nonEmptyRepoCount,
  totalSiteCount,
  isExportingBackup,
  isRestoringBackup = false,
  onExportBackup,
  onOpenRestore,
  onApplyToWorkspace,
  onRunAutoVerify,
  onDeleteRecord,
  onGoToExtractor,
  globalProxyEnabled = false,
  unsyncedVerifiedCount = 0,
  onSyncVerifiedSites,
}: SiteMemoryViewProps) {
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'both' | 'playback_only'>('all');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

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

  const canBackup = nonEmptyRepoCount > 0 || records.length > 0;

  return (
    <section aria-label="历史网站记忆库" className="space-y-3.5">
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-lg sm:text-xl font-bold text-slate-900 tracking-tight">
                历史记忆库
              </h1>
              <span className="px-2 py-0.5 text-[11px] font-mono tabular-nums rounded-md bg-slate-100 text-slate-700 border border-slate-200">
                {records.length} 站 · 双✓ {dualVerifiedCount}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              自动保存成功解密的抓取策略与播放方案；一键备份将包含全部 {nonEmptyRepoCount} 个非空仓库（{totalSiteCount} 站）与记忆库。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {unsyncedVerifiedCount > 0 && onSyncVerifiedSites && (
              <button
                type="button"
                onClick={onSyncVerifiedSites}
                title={`发现 ${unsyncedVerifiedCount} 个仓库中已验证可播但尚未加入记忆库的站点`}
                className="inline-flex items-center gap-1.5 h-9 px-3 text-xs font-medium rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 transition-colors whitespace-nowrap shrink-0"
              >
                <RotateCcw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>同步已验 ({unsyncedVerifiedCount})</span>
              </button>
            )}
            <button
              type="button"
              onClick={onOpenRestore}
              disabled={isRestoringBackup}
              title="从统一备份恢复仓库与记忆库（支持 .json 与旧版 .zip）"
              className="inline-flex items-center gap-1.5 h-9 px-3 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{isRestoringBackup ? '读取中...' : '恢复备份'}</span>
            </button>

            <button
              type="button"
              onClick={onExportBackup}
              disabled={isExportingBackup || !canBackup}
              title={`一键备份：${nonEmptyRepoCount} 个非空仓库（共 ${totalSiteCount} 站）及 ${records.length} 条记忆`}
              className="inline-flex items-center gap-1.5 h-9 px-3 text-xs font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{isExportingBackup ? '备份中...' : '一键备份'}</span>
            </button>
          </div>
        </div>

        <div className="mt-3.5 flex flex-col gap-2.5">
          <div className="relative">
            <Search
              className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜站名、域名、CMS 或解密方式..."
              className="w-full h-9 rounded-lg border border-slate-300 bg-white pl-9 pr-9 text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="清空查询"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 rounded"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {records.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setStatusFilter('all')}
                  className={`px-2.5 py-1 rounded-md border font-medium transition-colors tabular-nums ${
                    statusFilter === 'all'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  全部 {records.length}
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
                  双✓ {dualVerifiedCount}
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
                  待补目录 {Math.max(0, records.length - dualVerifiedCount)}
                </button>
              </div>
              <span className="text-[11px] text-slate-500 tabular-nums">
                显示 {filteredRecords.length} 条
              </span>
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
              onClick={onOpenRestore}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-colors"
            >
              <Upload className="w-4 h-4" aria-hidden="true" />
              <span>从备份文件恢复</span>
            </button>
            {unsyncedVerifiedCount > 0 && onSyncVerifiedSites && (
              <button
                type="button"
                onClick={onSyncVerifiedSites}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 transition-colors"
              >
                <RotateCcw className="w-4 h-4" aria-hidden="true" />
                <span>同步已验站点 ({unsyncedVerifiedCount})</span>
              </button>
            )}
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
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
          {filteredRecords.map((rec) => {
            const isConfirming = confirmDeleteId === rec.id;
            const isDualOk =
              Boolean(rec.searchVerified || rec.searchConfig?.verified) &&
              rec.playbackVerified !== false;
            return (
              <article
                key={rec.id}
                className={`p-3.5 sm:p-5 border-l-2 hover:bg-slate-50/70 transition-colors ${
                  isDualOk ? 'border-l-emerald-500' : 'border-l-sky-400'
                }`}
              >
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                      <h2 className="text-[15px] sm:text-base font-semibold text-slate-900 break-words">
                        {rec.name}
                      </h2>
                      <SiteCheckBadges
                        searchVerified={Boolean(rec.searchVerified || rec.searchConfig?.verified)}
                        playbackVerified={rec.playbackVerified !== false}
                        size="md"
                        globalProxyEnabled={globalProxyEnabled}
                        useProxy={rec.useProxy !== false}
                        searchHint={rec.searchUrlTemplate || undefined}
                        playbackHint={
                          rec.bestStreamType
                            ? `${rec.bestStreamType.toUpperCase()} · ${rec.playableCount}/${rec.totalRoutesTested} 条可播`
                            : undefined
                        }
                      />
                    </div>
                    <div className="font-mono text-[11px] sm:text-xs text-slate-500 break-all">
                      {rec.mainUrl}
                    </div>

                    <p className="text-[11px] sm:text-xs text-slate-500 tabular-nums">
                      {rec.cmsType} · 可播 {rec.playableCount}/{rec.totalRoutesTested} 条 · 成功{' '}
                      {rec.successCount} 次 · {formatShortTime(rec.lastVerifiedAt)}
                    </p>

                    <div className="text-xs sm:text-sm text-slate-800 leading-relaxed">
                      <span className="font-medium text-slate-600">方案组合：</span>
                      <span>{rec.solutionSummary}</span>
                    </div>

                    {(rec.searchUrlTemplate ||
                      rec.dynamicPlayer?.endpoint ||
                      rec.decryptionMethods.length > 0 ||
                      rec.testedTitle) && (
                      <div className="rounded-lg bg-slate-50/90 border border-slate-100 p-2.5 sm:p-3 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5 text-[11px] sm:text-xs text-slate-600 min-w-0">
                        {rec.searchUrlTemplate && (
                          <div className="flex items-center min-w-0">
                            <span className="text-slate-400 shrink-0">搜索目录：</span>
                            <div className="flex-1 min-w-0 overflow-x-auto whitespace-nowrap touch-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                              <span className="font-mono text-slate-700 pr-2">
                                {rec.searchConfig?.method || 'GET'} {rec.searchUrlTemplate}
                              </span>
                            </div>
                          </div>
                        )}
                        {rec.dynamicPlayer?.endpoint && (
                          <div className="flex items-center min-w-0">
                            <span className="text-slate-400 shrink-0">动态接口：</span>
                            <div className="flex-1 min-w-0 overflow-x-auto whitespace-nowrap touch-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                              <span className="font-mono text-slate-700 pr-2">
                                {rec.dynamicPlayer.method} {rec.dynamicPlayer.endpoint} ({rec.dynamicPlayer.encryption})
                              </span>
                            </div>
                          </div>
                        )}
                        {rec.decryptionMethods.length > 0 && (
                          <div className="flex items-center min-w-0 sm:col-span-2">
                            <span className="text-slate-400 shrink-0">解密链路：</span>
                            <div
                              aria-label="左右滑动查看完整解密链路"
                              className="flex-1 min-w-0 overflow-x-auto whitespace-nowrap touch-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                            >
                              <span className="text-slate-700 pr-3">
                                {rec.decryptionMethods.join(' → ')}
                              </span>
                            </div>
                          </div>
                        )}
                        {rec.testedTitle && (
                          <div className="flex items-center min-w-0 sm:col-span-2">
                            <span className="text-slate-400 shrink-0">最近实测：</span>
                            <div className="flex-1 min-w-0 overflow-x-auto whitespace-nowrap touch-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                              <span className="text-slate-700 pr-3">{rec.testedTitle}</span>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0 pt-1 lg:pt-0">
                    <button
                      type="button"
                      onClick={() => onApplyToWorkspace(rec)}
                      className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 h-9 sm:h-8 px-3 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0"
                    >
                      <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span>一键调用</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => onRunAutoVerify(rec)}
                      className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 h-9 sm:h-8 px-3 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
                    >
                      <RotateCcw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span>一键复测</span>
                    </button>

                    {isConfirming ? (
                      <div className="inline-flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            onDeleteRecord(rec.id);
                            setConfirmDeleteId(null);
                          }}
                          className="h-9 sm:h-8 px-2.5 text-xs font-medium rounded-lg bg-red-600 text-white hover:bg-red-700 transition-colors whitespace-nowrap"
                        >
                          确认
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="h-9 sm:h-8 px-2 text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(rec.id)}
                        aria-label={`删除 ${rec.name}`}
                        className="inline-flex items-center justify-center gap-1 h-9 sm:h-8 px-2.5 text-xs font-medium rounded-lg border border-slate-200 text-slate-500 hover:text-red-600 hover:border-red-200 hover:bg-red-50/50 transition-colors whitespace-nowrap shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        <span className="hidden sm:inline">删除</span>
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
