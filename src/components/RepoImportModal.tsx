import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  FolderPlus,
  Layers,
  PackageOpen,
  Replace,
  X,
} from 'lucide-react';
import type { ParsedRepoImport, RepoImportMode } from '../lib/repoImporter';
import { validateGitHubRepoName } from '../lib/githubSync';
import { suggestGithubRepoName } from '../lib/workspaces';
import type { RepoWorkspace } from '../types/cloudstream';
import { SiteCheckBadges } from './SiteCheckBadges';

interface RepoImportModalProps {
  open: boolean;
  parsed: ParsedRepoImport | null;
  fileName: string;
  workspaces: RepoWorkspace[];
  activeWorkspaceLabel: string;
  onClose: () => void;
  onConfirm: (opts: {
    mode: RepoImportMode;
    overrideLabel: string;
    overrideRepoName: string;
  }) => void;
}

const MODE_OPTIONS: {
  id: RepoImportMode;
  title: string;
  desc: string;
  icon: typeof FolderPlus;
}[] = [
  {
    id: 'new',
    title: '新建独立仓库',
    desc: '不改动现有库，导入后自动切换',
    icon: FolderPlus,
  },
  {
    id: 'merge',
    title: '合并到当前',
    desc: '按网址去重，保留现有站点',
    icon: Layers,
  },
  {
    id: 'replace',
    title: '覆盖当前仓库',
    desc: '替换当前库的站点与基础配置',
    icon: Replace,
  },
];

export function RepoImportModal({
  open,
  parsed,
  fileName,
  workspaces,
  activeWorkspaceLabel,
  onClose,
  onConfirm,
}: RepoImportModalProps) {
  const [mode, setMode] = useState<RepoImportMode>('new');
  const [labelInput, setLabelInput] = useState('');
  const [repoNameInput, setRepoNameInput] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !parsed) return;
    setMode('new');
    setLabelInput(parsed.label);
    const existingNames = workspaces.map((w) => w.githubRepoName);
    const candidate = parsed.githubRepoName;
    const isTaken =
      !candidate || existingNames.some((n) => n.toLowerCase() === candidate.toLowerCase());
    setRepoNameInput(
      isTaken ? suggestGithubRepoName(parsed.label, parsed.category, existingNames) : candidate
    );
    setFormError(null);
  }, [open, parsed, workspaces]);

  if (!open || !parsed) return null;

  const enabledCount = parsed.sites.filter((s) => s.enabled).length;
  const dualCheckedCount = parsed.sites.filter(
    (s) =>
      Boolean(s.searchConfig?.verified) && s.playbackVerification?.status === 'playable'
  ).length;
  const previewSites = parsed.sites.slice(0, 6);
  const remainingCount = Math.max(0, parsed.sites.length - previewSites.length);

  function handleSubmit() {
    if (!parsed) return;
    if (mode === 'new') {
      const cleanLabel = labelInput.trim();
      if (!cleanLabel) {
        setFormError('请填写新仓库显示名称');
        return;
      }
      const check = validateGitHubRepoName(repoNameInput);
      if (!check.ok || !check.repoName) {
        setFormError(check.error || 'GitHub 仓库名格式不正确');
        return;
      }
      const dup = workspaces.find(
        (w) => w.githubRepoName.toLowerCase() === check.repoName!.toLowerCase()
      );
      if (dup) {
        setFormError(`GitHub 仓库名已被「${dup.label}」使用，请换一个名称`);
        return;
      }
      onConfirm({ mode, overrideLabel: cleanLabel, overrideRepoName: check.repoName });
      return;
    }

    onConfirm({
      mode,
      overrideLabel: labelInput.trim() || parsed.label,
      overrideRepoName: repoNameInput.trim(),
    });
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="导入仓库包"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/55 backdrop-blur-[2px] p-0 sm:p-4"
    >
      <div className="w-full sm:max-w-lg bg-white rounded-t-2xl sm:rounded-2xl border border-slate-200 shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-slate-100 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
              <PackageOpen className="w-4 h-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-bold text-slate-900 truncate">
                确认导入仓库包
              </h2>
              <p className="text-[11px] text-slate-500 truncate font-mono">{fileName}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭导入弹窗"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="px-4 sm:px-5 py-4 space-y-4 overflow-y-auto">
          {/* Compact package summary strip */}
          <div className="rounded-xl bg-slate-50 border border-slate-200 px-3.5 py-3 space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-semibold text-slate-900 truncate">
                {parsed.config.name}
              </span>
              <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-white border border-slate-200 text-slate-700 shrink-0">
                {parsed.sourceFormat === 'backup' ? '无损备份包' : '规则还原包'}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 tabular-nums">
              <span>共 {parsed.sites.length} 站（启用 {enabledCount}）</span>
              <span>双✓全通 {dualCheckedCount}</span>
              <span>作者：{parsed.config.author}</span>
            </div>
          </div>

          {parsed.warnings.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 space-y-1">
              {parsed.warnings.map((w, idx) => (
                <div key={idx} className="flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* Site preview list */}
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-slate-500">包内站点预览</div>
            <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 bg-white overflow-hidden">
              {previewSites.map((site) => (
                <div
                  key={site.id}
                  className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-slate-900 truncate">{site.name}</div>
                    <div className="text-[11px] text-slate-500 font-mono truncate">
                      {site.mainUrl}
                    </div>
                  </div>
                  <div className="shrink-0">
                    <SiteCheckBadges
                      searchVerified={Boolean(site.searchConfig?.verified)}
                      playbackVerified={site.playbackVerification?.status === 'playable'}
                      size="sm"
                    />
                  </div>
                </div>
              ))}
              {remainingCount > 0 && (
                <div className="px-3 py-1.5 text-[11px] text-slate-500 bg-slate-50 text-center">
                  另有 {remainingCount} 个站点未展开
                </div>
              )}
            </div>
          </div>

          {/* Import mode selector */}
          <div className="space-y-2">
            <div className="text-xs font-medium text-slate-500">
              导入方式（当前库：{activeWorkspaceLabel}）
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {MODE_OPTIONS.map((opt) => {
                const Icon = opt.icon;
                const active = mode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setMode(opt.id);
                      setFormError(null);
                    }}
                    className={`p-2.5 rounded-xl border text-left transition-colors ${
                      active
                        ? 'bg-slate-900 border-slate-900 text-white'
                        : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 text-xs font-semibold">
                      <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span>{opt.title}</span>
                    </div>
                    <div
                      className={`mt-1 text-[11px] leading-snug ${
                        active ? 'text-slate-300' : 'text-slate-500'
                      }`}
                    >
                      {opt.desc}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Optional label / repo name when creating a new workspace */}
          {mode === 'new' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div>
                <label
                  htmlFor="import-ws-label"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  新仓库名称
                </label>
                <input
                  id="import-ws-label"
                  type="text"
                  value={labelInput}
                  onChange={(e) => setLabelInput(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:border-blue-600"
                />
              </div>
              <div>
                <label
                  htmlFor="import-ws-repo"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  GitHub 仓库名
                </label>
                <input
                  id="import-ws-repo"
                  type="text"
                  value={repoNameInput}
                  onChange={(e) => setRepoNameInput(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:border-blue-600"
                />
              </div>
            </div>
          )}

          {formError && (
            <p role="alert" className="text-xs text-red-600">
              {formError}
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 sm:px-5 py-3 border-t border-slate-100 bg-slate-50/60 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-2 text-xs sm:text-sm font-medium rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 transition-colors"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs sm:text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors"
          >
            <Check className="w-4 h-4" aria-hidden="true" />
            <span>
              {mode === 'new'
                ? '导入为新仓库'
                : mode === 'merge'
                ? '合并到当前仓库'
                : '覆盖当前仓库'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
