import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import {
  formatBytes,
  type AppUpdateInfo,
  type AppVersionInfo,
} from '../lib/appUpdater';
import {
  addAppUpdateProgressListener,
  canNativeDownloadInstallApk,
  downloadAndInstallNativeApk,
  installDownloadedNativeApk,
  type NativeApkDownloadProgress,
} from '../lib/nativeBrowser';
import { AnimatedModalShell } from './AnimatedModalShell';

interface UpdatePromptModalProps {
  open: boolean;
  current: AppVersionInfo;
  latest: AppUpdateInfo;
  onClose: () => void;
  onSkipVersion: (tagName: string) => void;
}

export function UpdatePromptModal({
  open,
  current,
  latest,
  onClose,
  onSkipVersion,
}: UpdatePromptModalProps) {
  const canNativeInstall = canNativeDownloadInstallApk();
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState<NativeApkDownloadProgress | null>(null);
  const [needsPermission, setNeedsPermission] = useState(false);
  const [downloadedReady, setDownloadedReady] = useState(false);
  const [installOpened, setInstallOpened] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDownloadedReady(false);
    setNeedsPermission(false);
    setInstallOpened(false);
    setError(null);
    setProgress(null);
  }, [latest.tagName]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setInstallOpened(false);
    let detach: (() => void) | null = null;
    void addAppUpdateProgressListener((prog) => {
      setProgress(prog);
    }).then((fn) => {
      detach = fn;
    });
    return () => {
      if (detach) detach();
    };
  }, [open, latest.tagName]);

  const publishedDate = latest.publishedAt
    ? new Date(latest.publishedAt).toLocaleDateString('zh-CN')
    : '';

  async function handleDownloadAndInstall() {
    if (!latest.apkAsset) {
      setError('当前 Release 暂未附带 APK 安装包，请前往 Releases 页面查看。');
      return;
    }
    setError(null);
    setNeedsPermission(false);
    setInstallOpened(false);
    setDownloading(true);
    setProgress({ downloaded: 0, total: latest.apkAsset.size || -1, percent: 0 });
    try {
      const res = await downloadAndInstallNativeApk({
        url: latest.apkAsset.browserDownloadUrl,
        sha256: latest.expectedSha256,
      });
      if (res.downloaded) {
        setDownloadedReady(true);
      }
      if (res.needsPermission) {
        setNeedsPermission(true);
      } else if (res.installedPromptOpened) {
        setInstallOpened(true);
      } else if (res.error) {
        setError(res.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '下载更新失败，请稍后重试或改用浏览器下载。');
    } finally {
      setDownloading(false);
    }
  }

  async function handleRetryInstallOnly() {
    setError(null);
    setNeedsPermission(false);
    try {
      const res = await installDownloadedNativeApk();
      if (res.needsPermission) {
        setNeedsPermission(true);
      } else if (res.installedPromptOpened) {
        setInstallOpened(true);
      } else if (res.error) {
        setError(res.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法拉起系统安装器，请重新下载。');
    }
  }

  const progressPercent =
    progress && progress.percent >= 0 ? Math.min(100, Math.max(0, progress.percent)) : null;

  return (
    <AnimatedModalShell
      open={open}
      onClose={onClose}
      disableClose={downloading}
      ariaLabelledBy="update-modal-title"
      backdropClassName="bg-slate-900/50 backdrop-blur-[3px]"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-100 bg-slate-50/75">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-blue-600 text-white flex items-center justify-center shrink-0 shadow-sm shadow-blue-600/20">
            <Sparkles className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2
              id="update-modal-title"
              className="text-base font-bold text-slate-900 leading-tight"
            >
              发现新版本 {latest.tagName}
            </h2>
            <p className="mt-1 text-xs text-slate-600 flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
              <span>
                当前：{current.versionName}
                {current.versionCode > 0 ? ` (${current.versionCode})` : ''}
              </span>
              <span aria-hidden="true">→</span>
              <span className="font-semibold text-blue-700">
                最新：{latest.versionName}
                {latest.buildCode > 0 ? ` (${latest.buildCode})` : ''}
              </span>
              {latest.apkAsset && latest.apkAsset.size > 0 && (
                <span>· {formatBytes(latest.apkAsset.size)}</span>
              )}
              {publishedDate && <span>· {publishedDate}</span>}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          disabled={downloading}
          aria-label="关闭更新提示"
          className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-200/60 active:scale-95 disabled:opacity-40 transition-all shrink-0"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      {/* Scrollable body */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3.5 text-sm">
        {latest.notesLines.length > 0 ? (
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-1.5">
            <div className="text-xs font-semibold text-slate-700">本次更新内容</div>
            <ul className="space-y-1 text-xs text-slate-700 leading-relaxed">
              {latest.notesLines.map((line, idx) => (
                <li key={`${idx}-${line.slice(0, 12)}`} className="break-words">
                  {line}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-xs text-slate-600">
            GitHub 仓库已发布新版本 {latest.tagName}，点击下方即可获取最新安装包。
          </p>
        )}

        {latest.certSha256 && (
          <div className="text-[11px] text-slate-500 font-mono break-all leading-relaxed">
            签名证书 SHA-256：{latest.certSha256.slice(0, 24)}…{latest.certSha256.slice(-12)}
          </div>
        )}

        {downloading && (
          <div className="animate-sf-panel-reveal rounded-xl border border-blue-200 bg-blue-50/70 p-3.5 space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs font-medium text-blue-900">
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                <span>正在下载并校验 APK...</span>
              </span>
              <span className="tabular-nums font-mono">
                {progressPercent !== null ? `${progressPercent}%` : '下载中'}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label="APK 下载进度"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPercent ?? undefined}
              className="w-full h-2 rounded-full overflow-hidden bg-blue-100"
            >
              {progressPercent !== null ? (
                <div
                  className="h-full rounded-full bg-blue-600 transition-[width] duration-300 ease-out"
                  style={{ width: `${progressPercent}%` }}
                />
              ) : (
                <div className="h-full w-2/5 rounded-full bg-blue-600 animate-pulse" />
              )}
            </div>
            {progress && progress.downloaded > 0 && (
              <div className="text-[11px] text-blue-800 font-mono tabular-nums">
                {formatBytes(progress.downloaded)}
                {progress.total > 0 ? ` / ${formatBytes(progress.total)}` : ''}
              </div>
            )}
          </div>
        )}

        {needsPermission && (
          <div className="animate-sf-panel-reveal flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 leading-relaxed">
            <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              安装包已下载并校验完成。请在刚打开的系统设置中开启「允许来自此来源的应用」，返回后再点下方<strong>「立即安装」</strong>即可。
            </span>
          </div>
        )}

        {installOpened && (
          <div className="animate-sf-panel-reveal flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900 leading-relaxed">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" aria-hidden="true" />
            <span>已下载并校验完成，正在拉起系统安装界面。</span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="animate-sf-panel-reveal flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800 leading-relaxed"
          >
            <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}
      </div>

      {/* Footer actions */}
      <div className="px-5 py-3.5 border-t border-slate-100 bg-white flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="flex items-center justify-between sm:justify-start gap-3">
          <button
            type="button"
            onClick={() => onSkipVersion(latest.tagName)}
            disabled={downloading}
            className="text-xs font-medium text-slate-500 hover:text-slate-800 disabled:opacity-40 transition-colors py-1.5"
          >
            跳过此版本
          </button>
          <button
            type="button"
            onClick={onClose}
            disabled={downloading}
            className="text-xs font-medium text-slate-600 hover:text-slate-900 disabled:opacity-40 transition-colors py-1.5"
          >
            稍后提醒
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <a
            href={latest.releaseUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center justify-center gap-1 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 active:scale-[0.98] transition-all min-h-[40px]"
          >
            <span>更新页</span>
            <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
          </a>

          {canNativeInstall && latest.apkAsset ? (
            downloadedReady && !downloading && (needsPermission || installOpened) ? (
              <button
                type="button"
                onClick={handleRetryInstallOnly}
                className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 active:scale-[0.98] transition-all min-h-[40px] whitespace-nowrap"
              >
                <RefreshCw className="w-4 h-4" aria-hidden="true" />
                <span>立即安装</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleDownloadAndInstall}
                disabled={downloading}
                className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 active:scale-[0.98] disabled:bg-blue-400 transition-all min-h-[40px] whitespace-nowrap"
              >
                {downloading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>下载中...</span>
                  </>
                ) : (
                  <>
                    <Download className="w-4 h-4" aria-hidden="true" />
                    <span>立即下载并安装</span>
                  </>
                )}
              </button>
            )
          ) : (
            <a
              href={latest.apkAsset?.browserDownloadUrl || latest.releaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 active:scale-[0.98] transition-all min-h-[40px] whitespace-nowrap"
            >
              <Download className="w-4 h-4" aria-hidden="true" />
              <span>{latest.apkAsset ? '下载新版 APK' : '前往查看版本'}</span>
            </a>
          )}
        </div>
      </div>
    </AnimatedModalShell>
  );
}
