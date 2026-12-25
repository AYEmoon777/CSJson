import { Download, Loader2, Network, Upload } from 'lucide-react';
import { formatProxyEndpointLabel, type Socks5ProxyConfig } from '../lib/proxyConfig';

export type WorkspaceTab = 'extractor' | 'history' | 'memory' | 'repo' | 'android';

interface TopBarProps {
  activeTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
  nonEmptyRepoCount: number;
  totalSiteCount: number;
  historyCount?: number;
  memoryCount?: number;
  hasAppUpdate?: boolean;
  proxyConfig: Socks5ProxyConfig;
  onOpenProxySettings: () => void;
  onExportBackup: () => void;
  onOpenRestore: () => void;
  isExporting: boolean;
  isRestoring?: boolean;
}

const NAV_ITEMS: { id: WorkspaceTab; label: string; mobileLabel?: string }[] = [
  { id: 'extractor', label: '提取工坊' },
  { id: 'history', label: '观看历史', mobileLabel: '历史' },
  { id: 'memory', label: '历史记忆库', mobileLabel: '记忆库' },
  { id: 'repo', label: 'JSON 仓库', mobileLabel: '仓库' },
  { id: 'android', label: 'GitHub 同步', mobileLabel: 'GitHub' },
];

export function TopBar({
  activeTab,
  onSelectTab,
  nonEmptyRepoCount,
  totalSiteCount,
  historyCount = 0,
  memoryCount = 0,
  hasAppUpdate = false,
  proxyConfig,
  onOpenProxySettings,
  onExportBackup,
  onOpenRestore,
  isExporting,
  isRestoring = false,
}: TopBarProps) {
  const canBackup = nonEmptyRepoCount > 0 || memoryCount > 0;
  const backupTitle = canBackup
    ? `一键备份：${nonEmptyRepoCount} 个非空仓库（共 ${totalSiteCount} 站）及 ${memoryCount} 条记忆`
    : '暂无非空仓库或历史记忆可备份';
  const proxyEnabled = Boolean(proxyConfig.enabled);
  const proxyTitle = proxyEnabled
    ? `SOCKS5 代理已开启（${formatProxyEndpointLabel(proxyConfig)}），点击管理代理与分流设置`
    : 'SOCKS5 代理已关闭，点击配置代理端口与分流';

  return (
    <header data-app-topbar="true" className="sticky top-0 z-30 bg-white/95 backdrop-blur border-b border-slate-200">
      <div className="max-w-7xl mx-auto px-2.5 sm:px-6 h-14 flex items-center justify-between gap-1.5 sm:gap-5">
        {/* Zone 1: Single-line brand wordmark */}
        <button
          type="button"
          onClick={() => onSelectTab('extractor')}
          className="flex items-center gap-2 sm:gap-2.5 text-left whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded-md"
        >
          <img
            src="/app-icon.png"
            alt="云流源工坊"
            width={28}
            height={28}
            referrerPolicy="no-referrer"
            className="w-7 h-7 rounded-md shrink-0 object-cover"
          />
          <span className="text-[15px] sm:text-base font-bold tracking-tight text-slate-900">
            云流源工坊
          </span>
        </button>

        {/* Zone 2: Concise single-line navigation links */}
        <nav aria-label="主导航" className="hidden md:flex items-center gap-5 lg:gap-6">
          {NAV_ITEMS.map((item) => {
            const isActive = activeTab === item.id;
            const suffix =
              item.id === 'memory' && memoryCount > 0
                ? ` (${memoryCount})`
                : item.id === 'history' && historyCount > 0
                  ? ` (${historyCount})`
                  : '';
            const showDot = item.id === 'android' && hasAppUpdate;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`relative py-4 text-sm font-medium transition-colors whitespace-nowrap shrink-0 tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded-sm inline-flex items-center gap-1.5 ${
                  isActive ? 'text-slate-900' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <span>
                  {item.label}
                  {suffix}
                </span>
                {proxyEnabled && (
                  <span
                    data-testid={`tab-proxy-badge-${item.id}`}
                    title={`该板块默认走 SOCKS5 代理（${formatProxyEndpointLabel(proxyConfig)}）`}
                    className="inline-flex items-center rounded px-1 py-0.5 text-[10px] font-semibold leading-none bg-violet-100 text-violet-800 border border-violet-300 shrink-0"
                  >
                    代理
                  </span>
                )}
                {showDot && (
                  <span
                    aria-label="发现新版本"
                    className="w-2 h-2 rounded-full bg-blue-600 shrink-0"
                  />
                )}
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-0.5 bg-blue-600"
                  />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: SOCKS5 Proxy + unified one-click backup & restore */}
        <div className="flex items-center gap-1 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={onOpenProxySettings}
            title={proxyTitle}
            data-testid="topbar-proxy-btn"
            className={`inline-flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1.5 sm:py-2 text-xs sm:text-sm font-medium rounded-lg border active:scale-[0.98] transition-all whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-600 focus-visible:ring-offset-1 ${
              proxyEnabled
                ? 'border-violet-300 bg-violet-50 text-violet-800 hover:bg-violet-100'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {proxyEnabled ? (
              <span
                className="w-2 h-2 rounded-full bg-violet-600 shrink-0"
                aria-hidden="true"
              />
            ) : (
              <Network className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0 text-slate-500" aria-hidden="true" />
            )}
            <span className="tabular-nums">
              {proxyEnabled ? (
                <>
                  <span>代理</span>
                  <span className="hidden sm:inline font-mono text-[11px] text-violet-700 ml-1">
                    :{proxyConfig.port}
                  </span>
                </>
              ) : (
                <span>代理</span>
              )}
            </span>
          </button>

          <button
            type="button"
            onClick={onOpenRestore}
            disabled={isRestoring}
            title="从统一备份恢复仓库与记忆库（支持 .json 与旧版 .zip）"
            className="inline-flex items-center gap-1 sm:gap-1.5 px-2 sm:px-3 py-1.5 sm:py-2 text-xs sm:text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 active:scale-[0.98] disabled:opacity-50 transition-all whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1"
          >
            {isRestoring ? (
              <Loader2 className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0 animate-spin" aria-hidden="true" />
            ) : (
              <Upload className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" aria-hidden="true" />
            )}
            <span>{isRestoring ? '读取中' : '恢复'}</span>
          </button>

          <button
            type="button"
            onClick={onExportBackup}
            disabled={isExporting || !canBackup}
            title={backupTitle}
            className="inline-flex items-center gap-1 sm:gap-1.5 px-2 sm:px-3.5 py-1.5 sm:py-2 text-xs sm:text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 active:scale-[0.98] disabled:bg-slate-200 disabled:text-slate-500 transition-all whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
          >
            {isExporting ? (
              <Loader2 className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0 animate-spin" aria-hidden="true" />
            ) : (
              <Download className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" aria-hidden="true" />
            )}
            <span className="hidden sm:inline">{isExporting ? '备份中...' : '一键备份'}</span>
            <span className="sm:hidden">{isExporting ? '备份中' : '备份'}</span>
          </button>
        </div>
      </div>

      {/* Compact mobile navigation row */}
      <nav
        aria-label="移动端导航"
        className="md:hidden border-t border-slate-100 px-1 flex items-center justify-around bg-white overflow-x-auto"
      >
        {NAV_ITEMS.map((item) => {
          const isActive = activeTab === item.id;
          const showDot = item.id === 'android' && hasAppUpdate;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`relative py-2.5 px-1.5 text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 min-h-[44px] inline-flex items-center gap-1 ${
                isActive ? 'text-blue-600' : 'text-slate-600'
              }`}
            >
              <span>{item.mobileLabel || item.label}</span>
              {item.id === 'history' && historyCount > 0 && (
                <span className="font-mono tabular-nums text-[10px] text-slate-400">
                  {historyCount > 99 ? '99+' : historyCount}
                </span>
              )}
              {proxyEnabled && (
                <span
                  data-testid={`mobile-tab-proxy-badge-${item.id}`}
                  aria-label="走代理"
                  className="inline-flex items-center rounded px-1 py-[2px] text-[9px] font-semibold leading-none bg-violet-100 text-violet-800 border border-violet-300 shrink-0"
                >
                  代
                </span>
              )}
              {showDot && (
                <span
                  aria-label="发现新版本"
                  className="w-1.5 h-1.5 rounded-full bg-blue-600 shrink-0"
                />
              )}
              {isActive && (
                <span aria-hidden="true" className="absolute inset-x-1.5 bottom-0 h-0.5 bg-blue-600" />
              )}
            </button>
          );
        })}
      </nav>
    </header>
  );
}
