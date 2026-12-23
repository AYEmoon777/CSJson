import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import {
  normalizeUpdateRepo,
  type AppUpdateCheckResult,
  type AppVersionInfo,
} from '../lib/appUpdater';

interface AppUpdateCardProps {
  currentVersion: AppVersionInfo;
  updateRepo: string;
  onChangeUpdateRepo: (repo: string) => void;
  autoCheckEnabled: boolean;
  onToggleAutoCheck: (enabled: boolean) => void;
  checkResult: AppUpdateCheckResult | null;
  checking: boolean;
  onCheckNow: (repoOverride?: string) => void;
  onOpenUpdateModal: () => void;
}

export function AppUpdateCard({
  currentVersion,
  updateRepo,
  onChangeUpdateRepo,
  autoCheckEnabled,
  onToggleAutoCheck,
  checkResult,
  checking,
  onCheckNow,
  onOpenUpdateModal,
}: AppUpdateCardProps) {
  const [repoDraft, setRepoDraft] = useState(updateRepo);
  const [inputError, setInputError] = useState<string | null>(null);

  useEffect(() => {
    setRepoDraft(updateRepo);
  }, [updateRepo]);

  function handleSaveAndCheck() {
    setInputError(null);
    const trimmed = repoDraft.trim();
    if (!trimmed) {
      onChangeUpdateRepo('');
      return;
    }
    const normalized = normalizeUpdateRepo(trimmed);
    if (!normalized) {
      setInputError('请输入正确的 GitHub 仓库地址（如 owner/repo 或 https://github.com/owner/repo）');
      return;
    }
    setRepoDraft(normalized);
    onChangeUpdateRepo(normalized);
    onCheckNow(normalized);
  }

  const hasUpdate = checkResult?.status === 'update_available' && Boolean(checkResult.latest);
  const lastCheckedText = checkResult?.checkedAt
    ? new Date(checkResult.checkedAt).toLocaleTimeString('zh-CN', { hour12: false })
    : '';

  return (
    <section
      aria-label="应用版本与自动检测更新"
      data-testid="app-update-card"
      className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1 min-w-0">
          <h2 className="text-base font-semibold text-slate-900 flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-blue-600 shrink-0" aria-hidden="true" />
            <span>应用版本与自动更新</span>
          </h2>
          <p className="text-xs text-slate-600 leading-relaxed">
            当前版本：
            <span className="font-mono font-semibold text-slate-900">
              v{currentVersion.versionName}
            </span>
            {currentVersion.versionCode > 0 && (
              <span className="font-mono text-slate-500"> (build {currentVersion.versionCode})</span>
            )}
            {!currentVersion.isNative && (
              <span className="text-slate-500"> · 网页预览环境</span>
            )}
            {lastCheckedText && (
              <span className="text-slate-500"> · 上次检查 {lastCheckedText}</span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {updateRepo && (
            <a
              href={`https://github.com/${updateRepo}/releases`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 whitespace-nowrap"
            >
              <span>Releases</span>
              <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
            </a>
          )}
          <button
            type="button"
            onClick={() => onCheckNow()}
            disabled={checking || !updateRepo}
            data-testid="check-app-update-btn"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap min-h-[34px]"
          >
            {checking ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                <span>检测中...</span>
              </>
            ) : (
              <>
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>立即检查更新</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Repo config */}
      <div className="space-y-1.5">
        <label htmlFor="app-update-repo-input" className="block text-xs font-medium text-slate-700">
          软件自身所在的 GitHub 仓库（打包 APK 时会自动填入，也可手动修改）
        </label>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            id="app-update-repo-input"
            type="text"
            value={repoDraft}
            onChange={(e) => setRepoDraft(e.target.value)}
            placeholder="例如：username/cloudstream-forge"
            className="flex-1 min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
          />
          <button
            type="button"
            onClick={handleSaveAndCheck}
            disabled={checking}
            className="px-3.5 py-2 text-xs font-medium rounded-lg border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:opacity-50 whitespace-nowrap shrink-0 min-h-[38px]"
          >
            保存并检测
          </button>
        </div>
        {inputError && <p className="text-xs text-red-700">{inputError}</p>}
      </div>

      <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={autoCheckEnabled}
          onChange={(e) => onToggleAutoCheck(e.target.checked)}
          className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
        />
        <span>启动软件时自动检测 GitHub 最新版本并提示更新</span>
      </label>

      {/* Status feedback */}
      {hasUpdate && checkResult?.latest && (
        <div className="rounded-lg border border-blue-200 bg-blue-50/80 p-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5 min-w-0">
            <div className="text-xs font-semibold text-blue-900">
              发现新版本 {checkResult.latest.tagName}
              {checkResult.latest.buildCode > 0 ? ` (build ${checkResult.latest.buildCode})` : ''}
            </div>
            <p className="text-[11px] text-blue-800">
              点击右侧即可查看更新内容并自动下载、校验 SHA-256 后拉起系统安装。
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenUpdateModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 min-h-[36px]"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span>查看并更新</span>
          </button>
        </div>
      )}

      {checkResult?.status === 'up_to_date' && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-800">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
          <span>
            当前已是最新版本
            {checkResult.latest?.tagName ? `（${checkResult.latest.tagName}）` : ''}。
          </span>
        </div>
      )}

      {checkResult?.status === 'error' && checkResult.error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
        >
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{checkResult.error}</span>
        </div>
      )}
    </section>
  );
}
