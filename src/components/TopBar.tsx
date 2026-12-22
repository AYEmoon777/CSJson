import { Download } from 'lucide-react';

export type WorkspaceTab = 'extractor' | 'memory' | 'repo' | 'android';

interface TopBarProps {
  activeTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
  enabledSiteCount: number;
  memoryCount?: number;
  onExportZip: () => void;
  isExporting: boolean;
}

const NAV_ITEMS: { id: WorkspaceTab; label: string }[] = [
  { id: 'extractor', label: '提取工坊' },
  { id: 'memory', label: '历史记忆库' },
  { id: 'repo', label: 'JSON 仓库' },
  { id: 'android', label: 'GitHub 同步' },
];

export function TopBar({
  activeTab,
  onSelectTab,
  enabledSiteCount,
  memoryCount = 0,
  onExportZip,
  isExporting,
}: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 bg-white/95 backdrop-blur border-b border-slate-200">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-6">
        {/* Zone 1: Single-line brand wordmark */}
        <button
          type="button"
          onClick={() => onSelectTab('extractor')}
          className="flex items-center gap-2.5 text-left whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded-md"
        >
          <img
            src="/app-icon.png"
            alt="云流源工坊"
            width={28}
            height={28}
            referrerPolicy="no-referrer"
            className="w-7 h-7 rounded-md shrink-0 object-cover"
          />
          <span className="text-base font-bold tracking-tight text-slate-900">云流源工坊</span>
        </button>

        {/* Zone 2: Concise single-line navigation links */}
        <nav aria-label="主导航" className="hidden md:flex items-center gap-6">
          {NAV_ITEMS.map((item) => {
            const isActive = activeTab === item.id;
            const suffix = item.id === 'memory' && memoryCount > 0 ? ` (${memoryCount})` : '';
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`relative py-4 text-sm font-medium transition-colors whitespace-nowrap shrink-0 tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded-sm ${
                  isActive ? 'text-slate-900' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {item.label}
                {suffix}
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

        {/* Zone 3: Single primary action */}
        <div className="shrink-0">
          <button
            type="button"
            onClick={onExportZip}
            disabled={isExporting || enabledSiteCount === 0}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
          >
            <Download className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{isExporting ? '打包中...' : '导出仓库包'}</span>
          </button>
        </div>
      </div>

      {/* Compact mobile navigation row */}
      <nav
        aria-label="移动端导航"
        className="md:hidden border-t border-slate-100 px-2 flex items-center justify-around bg-white overflow-x-auto"
      >
        {NAV_ITEMS.map((item) => {
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`relative py-2.5 px-2 text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 min-h-[44px] ${
                isActive ? 'text-blue-600' : 'text-slate-600'
              }`}
            >
              {item.label}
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
