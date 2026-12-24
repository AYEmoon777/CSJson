import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArchiveRestore,
  Check,
  Database,
  FolderGit2,
  FolderPlus,
  Layers,
  Replace,
  X,
} from 'lucide-react';
import type { ParsedUnifiedBackup, UnifiedRestoreMode } from '../lib/fullBackup';
import type { RepoImportMode } from '../lib/repoImporter';
import { validateGitHubRepoName } from '../lib/githubSync';
import { suggestGithubRepoName } from '../lib/workspaces';
import type { RepoWorkspace } from '../types/cloudstream';
import { AnimatedModalShell } from './AnimatedModalShell';
import { SiteCheckBadges } from './SiteCheckBadges';

interface BackupRestoreModalProps {
  open: boolean;
  parsed: ParsedUnifiedBackup | null;
  fileName: string;
  workspaces: RepoWorkspace[];
  activeWorkspaceLabel: string;
  onClose: () => void;
  onConfirm: (opts: {
    mode: UnifiedRestoreMode;
    selectedRepoKeys: string[];
    includeMemory: boolean;
    legacyRepoMode?: RepoImportMode;
    legacyOverrideLabel?: string;
    legacyOverrideRepoName?: string;
  }) => void;
}

const LEGACY_MODE_OPTIONS: {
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

function formatExportTime(iso?: string): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}`;
}

export function BackupRestoreModal({
  open,
  parsed,
  fileName,
  workspaces,
  activeWorkspaceLabel,
  onClose,
  onConfirm,
}: BackupRestoreModalProps) {
  const [restoreMode, setRestoreMode] = useState<UnifiedRestoreMode>('merge');
  const [selectedRepoKeys, setSelectedRepoKeys] = useState<string[]>([]);
  const [includeMemory, setIncludeMemory] = useState(true);

  // Legacy single-repo ZIP state
  const [legacyMode, setLegacyMode] = useState<RepoImportMode>('new');
  const [labelInput, setLabelInput] = useState('');
  const [repoNameInput, setRepoNameInput] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const lastSnapshotRef = useRef<{ parsed: ParsedUnifiedBackup; fileName: string } | null>(null);
  if (open && parsed) {
    lastSnapshotRef.current = { parsed, fileName };
  }
  const activeParsed = parsed || lastSnapshotRef.current?.parsed || null;
  const activeFileName = parsed ? fileName : lastSnapshotRef.current?.fileName || fileName;

  useEffect(() => {
    if (!open || !parsed) return;
    setRestoreMode('merge');
    setFormError(null);

    if (parsed.kind === 'full-backup') {
      setSelectedRepoKeys(parsed.workspaces.map((w) => w.githubRepoName));
      setIncludeMemory(parsed.memoryRecords.length > 0);
    } else if (parsed.kind === 'memory-only') {
      setSelectedRepoKeys([]);
      setIncludeMemory(true);
    } else {
      setLegacyMode('new');
      setLabelInput(parsed.repo.label);
      const existingNames = workspaces.map((w) => w.githubRepoName);
      const candidate = parsed.repo.githubRepoName;
      const isTaken =
        !candidate || existingNames.some((n) => n.toLowerCase() === candidate.toLowerCase());
      setRepoNameInput(
        isTaken
          ? suggestGithubRepoName(parsed.repo.label, parsed.repo.category, existingNames)
          : candidate
      );
    }
  }, [open, parsed, workspaces]);

  const existingRepoNames = useMemo(
    () => new Set(workspaces.map((w) => w.githubRepoName.toLowerCase())),
    [workspaces]
  );

  if (!activeParsed) return null;

  const warnings =
    activeParsed.kind === 'legacy-repo-zip' ? activeParsed.repo.warnings : activeParsed.warnings;
  const exportTimeLabel =
    activeParsed.kind === 'legacy-repo-zip'
      ? formatExportTime(activeParsed.repo.exportedAt)
      : formatExportTime(activeParsed.exportedAt);

  const selectedRepoSet = new Set(selectedRepoKeys);
  const fullTotalSites =
    activeParsed.kind === 'full-backup'
      ? activeParsed.workspaces
          .filter((w) => selectedRepoSet.has(w.githubRepoName))
          .reduce((acc, w) => acc + w.sites.length, 0)
      : 0;

  const canConfirmFull =
    activeParsed.kind !== 'full-backup' ||
    selectedRepoKeys.length > 0 ||
    (includeMemory && activeParsed.memoryRecords.length > 0);

  function toggleRepo(repoKey: string) {
    setSelectedRepoKeys((prev) =>
      prev.includes(repoKey) ? prev.filter((k) => k !== repoKey) : [...prev, repoKey]
    );
    setFormError(null);
  }

  function toggleAllRepos() {
    if (activeParsed?.kind !== 'full-backup') return;
    if (selectedRepoKeys.length === activeParsed.workspaces.length) {
      setSelectedRepoKeys([]);
    } else {
      setSelectedRepoKeys(activeParsed.workspaces.map((w) => w.githubRepoName));
    }
    setFormError(null);
  }

  function handleSubmit() {
    if (!activeParsed) return;

    if (activeParsed.kind === 'legacy-repo-zip') {
      if (legacyMode === 'new') {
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
        onConfirm({
          mode: 'merge',
          selectedRepoKeys: [],
          includeMemory: false,
          legacyRepoMode: 'new',
          legacyOverrideLabel: cleanLabel,
          legacyOverrideRepoName: check.repoName,
        });
        return;
      }

      onConfirm({
        mode: 'merge',
        selectedRepoKeys: [],
        includeMemory: false,
        legacyRepoMode: legacyMode,
        legacyOverrideLabel: labelInput.trim() || activeParsed.repo.label,
        legacyOverrideRepoName: repoNameInput.trim(),
      });
      return;
    }

    if (activeParsed.kind === 'full-backup' && !canConfirmFull) {
      setFormError('请至少勾选一个仓库或历史记忆库');
      return;
    }

    onConfirm({
      mode: restoreMode,
      selectedRepoKeys,
      includeMemory,
    });
  }

  const badgeLabel =
    activeParsed.kind === 'full-backup'
      ? activeParsed.memoryRecords.length > 0
        ? '全量一键备份'
        : '仓库备份文件'
      : activeParsed.kind === 'memory-only'
        ? '旧版记忆库备份'
        : activeParsed.repo.sourceFormat === 'backup'
          ? '旧版单库 ZIP（无损）'
          : '旧版单库 ZIP（规则还原）';

  const confirmText =
    activeParsed.kind === 'legacy-repo-zip'
      ? legacyMode === 'new'
        ? '导入为新仓库'
        : legacyMode === 'merge'
          ? '合并到当前仓库'
          : '覆盖当前仓库'
      : restoreMode === 'replace'
        ? '确认覆盖恢复'
        : '确认合并恢复';

  return (
    <AnimatedModalShell
      open={open && Boolean(parsed)}
      onClose={onClose}
      ariaLabel="恢复备份"
      backdropClassName="bg-slate-950/55 backdrop-blur-[3px]"
    >
      {/* Header */}
      <div className="px-4 sm:px-5 py-3.5 border-b border-slate-100 flex items-center justify-between gap-3 bg-slate-50/60">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
            <ArchiveRestore className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm sm:text-base font-bold text-slate-900 truncate">
              确认恢复备份
            </h2>
            <p className="text-[11px] text-slate-500 truncate font-mono">{activeFileName}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭恢复弹窗"
          className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 active:scale-95 transition-all shrink-0"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      {/* Body */}
      <div className="px-4 sm:px-5 py-4 space-y-4 overflow-y-auto">
        {/* Format & Timestamp header strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-medium px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 border border-blue-200">
            {badgeLabel}
          </span>
          {exportTimeLabel && (
            <span className="text-[11px] text-slate-500 tabular-nums">
              备份时间：{exportTimeLabel}
            </span>
          )}
        </div>

        {/* FULL BACKUP VIEW */}
        {activeParsed.kind === 'full-backup' && (
          <>
            <div className="grid grid-cols-3 gap-2">
              <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2.5 text-center">
                <div className="text-base sm:text-lg font-bold text-slate-900 tabular-nums">
                  {activeParsed.workspaces.length}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">非空仓库</div>
              </div>
              <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2.5 text-center">
                <div className="text-base sm:text-lg font-bold text-slate-900 tabular-nums">
                  {activeParsed.workspaces.reduce((sum, w) => sum + w.sites.length, 0)}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">站点总数</div>
              </div>
              <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2.5 text-center">
                <div className="text-base sm:text-lg font-bold text-slate-900 tabular-nums">
                  {activeParsed.memoryRecords.length}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">历史记忆</div>
              </div>
            </div>

            {activeParsed.workspaces.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-600 inline-flex items-center gap-1.5">
                    <FolderGit2 className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                    <span>选择要恢复的仓库</span>
                  </span>
                  <button
                    type="button"
                    onClick={toggleAllRepos}
                    className="text-blue-600 hover:text-blue-700 font-medium transition-colors"
                  >
                    {selectedRepoKeys.length === activeParsed.workspaces.length ? '取消全选' : '全选'}
                  </button>
                </div>
                <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 bg-white overflow-hidden">
                  {activeParsed.workspaces.map((ws) => {
                    const checked = selectedRepoSet.has(ws.githubRepoName);
                    const dualCount = ws.sites.filter(
                      (s) =>
                        Boolean(s.searchConfig?.verified) &&
                        s.playbackVerification?.status === 'playable'
                    ).length;
                    const willMerge = existingRepoNames.has(ws.githubRepoName.toLowerCase());
                    return (
                      <label
                        key={ws.githubRepoName}
                        className={`flex items-center justify-between gap-2.5 px-3 py-2.5 cursor-pointer transition-colors duration-150 ${
                          checked ? 'bg-blue-50/35 hover:bg-blue-50/55' : 'hover:bg-slate-50/80'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleRepo(ws.githubRepoName)}
                            className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 shrink-0"
                          />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 truncate">
                              <span className="truncate">{ws.label}</span>
                              <span className="text-[11px] font-normal text-slate-400 shrink-0">
                                {ws.category}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono truncate">
                              {ws.githubRepoName}
                            </div>
                          </div>
                        </div>
                        <div className="text-right shrink-0 space-y-0.5">
                          <div className="text-xs font-medium text-slate-700 tabular-nums">
                            {ws.sites.length} 站
                            {dualCount > 0 ? ` · 双✓${dualCount}` : ''}
                          </div>
                          <div className="text-[10px] text-slate-400">
                            {restoreMode === 'replace'
                              ? '覆盖写入'
                              : willMerge
                                ? '按站合并'
                                : '新建仓库'}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            {activeParsed.memoryRecords.length > 0 && (
              <label
                className={`flex items-center justify-between gap-3 rounded-xl border border-slate-200 px-3 py-2.5 cursor-pointer transition-colors duration-150 ${
                  includeMemory ? 'bg-blue-50/35 hover:bg-blue-50/55' : 'bg-white hover:bg-slate-50/80'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <input
                    type="checkbox"
                    checked={includeMemory}
                    onChange={(e) => {
                      setIncludeMemory(e.target.checked);
                      setFormError(null);
                    }}
                    className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 shrink-0"
                  />
                  <Database className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-900">
                      同时恢复历史记忆库
                    </div>
                    <div className="text-[11px] text-slate-500 truncate">
                      含 {activeParsed.memoryRecords.length} 个已验证站点的抓取与解密方案
                    </div>
                  </div>
                </div>
                <span className="text-xs font-mono text-slate-600 tabular-nums shrink-0">
                  {activeParsed.memoryRecords.length} 条
                </span>
              </label>
            )}

            <div className="space-y-2">
              <div className="text-xs font-medium text-slate-600">恢复方式</div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setRestoreMode('merge')}
                  className={`p-2.5 rounded-xl border text-left transition-all duration-150 active:scale-[0.99] ${
                    restoreMode === 'merge'
                      ? 'bg-slate-900 border-slate-900 text-white shadow-sm'
                      : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <Layers className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>合并恢复（推荐）</span>
                  </div>
                  <div
                    className={`mt-1 text-[11px] leading-snug ${
                      restoreMode === 'merge' ? 'text-slate-300' : 'text-slate-500'
                    }`}
                  >
                    保留本地现有数据，按仓库与域名去重合并
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setRestoreMode('replace')}
                  className={`p-2.5 rounded-xl border text-left transition-all duration-150 active:scale-[0.99] ${
                    restoreMode === 'replace'
                      ? 'bg-red-600 border-red-600 text-white shadow-sm'
                      : 'bg-white border-slate-200 text-slate-800 hover:bg-red-50/40'
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <Replace className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>覆盖恢复</span>
                  </div>
                  <div
                    className={`mt-1 text-[11px] leading-snug ${
                      restoreMode === 'replace' ? 'text-red-100' : 'text-slate-500'
                    }`}
                  >
                    用所选备份完整替换本地对应数据
                  </div>
                </button>
              </div>
            </div>

            {restoreMode === 'replace' && (
              <div className="animate-sf-panel-reveal rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  覆盖恢复将替换本地已选范围的仓库（恢复为 {selectedRepoKeys.length} 个库 /{' '}
                  {fullTotalSites} 站）
                  {includeMemory ? '及全部历史记忆记录' : ''}，未在备份中的本地条目将被移除。
                </span>
              </div>
            )}
          </>
        )}

        {/* MEMORY-ONLY LEGACY VIEW */}
        {activeParsed.kind === 'memory-only' && (
          <>
            <div className="rounded-xl bg-slate-50 border border-slate-200 px-3.5 py-3 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Database className="w-4 h-4 text-blue-600 shrink-0" aria-hidden="true" />
                <div className="text-xs text-slate-700">
                  共 <strong className="text-slate-900">{activeParsed.memoryRecords.length}</strong> 条历史站点方案（不影响现有仓库）
                </div>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 bg-white overflow-hidden">
              {activeParsed.memoryRecords.slice(0, 6).map((rec) => (
                <div
                  key={rec.domain}
                  className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-slate-900 truncate">{rec.name}</div>
                    <div className="text-[11px] text-slate-500 font-mono truncate">
                      {rec.domain}
                    </div>
                  </div>
                  <SiteCheckBadges
                    searchVerified={Boolean(rec.searchVerified || rec.searchConfig?.verified)}
                    playbackVerified={rec.playbackVerified !== false}
                    size="sm"
                  />
                </div>
              ))}
              {activeParsed.memoryRecords.length > 6 && (
                <div className="px-3 py-1.5 text-[11px] text-slate-500 bg-slate-50 text-center">
                  另有 {activeParsed.memoryRecords.length - 6} 条记忆未展开
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setRestoreMode('merge')}
                className={`p-2.5 rounded-xl border text-left transition-all duration-150 active:scale-[0.99] ${
                  restoreMode === 'merge'
                    ? 'bg-slate-900 border-slate-900 text-white shadow-sm'
                    : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-50'
                }`}
              >
                <div className="text-xs font-semibold">合并恢复（推荐）</div>
                <div
                  className={`mt-0.5 text-[11px] ${
                    restoreMode === 'merge' ? 'text-slate-300' : 'text-slate-500'
                  }`}
                >
                  按域名去重并保留较新记录
                </div>
              </button>
              <button
                type="button"
                onClick={() => setRestoreMode('replace')}
                className={`p-2.5 rounded-xl border text-left transition-all duration-150 active:scale-[0.99] ${
                  restoreMode === 'replace'
                    ? 'bg-red-600 border-red-600 text-white shadow-sm'
                    : 'bg-white border-slate-200 text-slate-800 hover:bg-red-50/40'
                }`}
              >
                <div className="text-xs font-semibold">覆盖现有记忆</div>
                <div
                  className={`mt-0.5 text-[11px] ${
                    restoreMode === 'replace' ? 'text-red-100' : 'text-slate-500'
                  }`}
                >
                  替换当前全部记忆条目
                </div>
              </button>
            </div>
          </>
        )}

        {/* LEGACY SINGLE-REPO ZIP VIEW */}
        {activeParsed.kind === 'legacy-repo-zip' && (
          <>
            <div className="rounded-xl bg-slate-50 border border-slate-200 px-3.5 py-3 space-y-1.5">
              <div className="text-sm font-semibold text-slate-900 truncate">
                {activeParsed.repo.config.name}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 tabular-nums">
                <span>
                  共 {activeParsed.repo.sites.length} 站（启用{' '}
                  {activeParsed.repo.sites.filter((s) => s.enabled).length}）
                </span>
                <span>
                  双✓全通{' '}
                  {
                    activeParsed.repo.sites.filter(
                      (s) =>
                        Boolean(s.searchConfig?.verified) &&
                        s.playbackVerification?.status === 'playable'
                    ).length
                  }
                </span>
                <span>作者：{activeParsed.repo.config.author}</span>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 bg-white overflow-hidden">
              {activeParsed.repo.sites.slice(0, 6).map((site) => (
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
              {activeParsed.repo.sites.length > 6 && (
                <div className="px-3 py-1.5 text-[11px] text-slate-500 bg-slate-50 text-center">
                  另有 {activeParsed.repo.sites.length - 6} 个站点未展开
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="text-xs font-medium text-slate-600">
                导入方式（当前库：{activeWorkspaceLabel}）
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {LEGACY_MODE_OPTIONS.map((opt) => {
                  const Icon = opt.icon;
                  const active = legacyMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setLegacyMode(opt.id);
                        setFormError(null);
                      }}
                      className={`p-2.5 rounded-xl border text-left transition-all duration-150 active:scale-[0.99] ${
                        active
                          ? 'bg-slate-900 border-slate-900 text-white shadow-sm'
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

            {legacyMode === 'new' && (
              <div className="animate-sf-panel-reveal grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div>
                  <label
                    htmlFor="restore-ws-label"
                    className="block text-xs font-medium text-slate-700 mb-1"
                  >
                    新仓库名称
                  </label>
                  <input
                    id="restore-ws-label"
                    type="text"
                    value={labelInput}
                    onChange={(e) => setLabelInput(e.target.value)}
                    className="w-full px-3 py-2 text-xs rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:border-blue-600 transition-colors"
                  />
                </div>
                <div>
                  <label
                    htmlFor="restore-ws-repo"
                    className="block text-xs font-medium text-slate-700 mb-1"
                  >
                    GitHub 仓库名
                  </label>
                  <input
                    id="restore-ws-repo"
                    type="text"
                    value={repoNameInput}
                    onChange={(e) => setRepoNameInput(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:border-blue-600 transition-colors"
                  />
                </div>
              </div>
            )}
          </>
        )}

        {warnings.length > 0 && (
          <div className="animate-sf-panel-reveal rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 space-y-1">
            {warnings.map((w, idx) => (
              <div key={idx} className="flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{w}</span>
              </div>
            ))}
          </div>
        )}

        {formError && (
          <p role="alert" className="animate-sf-panel-reveal text-xs text-red-600">
            {formError}
          </p>
        )}
      </div>

      {/* Footer */}
      <div className="px-4 sm:px-5 py-3 border-t border-slate-100 bg-slate-50/60 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="px-3.5 py-2 text-xs sm:text-sm font-medium rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 active:scale-[0.98] transition-all"
        >
          取消
        </button>
        <button
          type="button"
          onClick={handleSubmit}
          disabled={activeParsed.kind === 'full-backup' && !canConfirmFull}
          className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs sm:text-sm font-medium rounded-lg text-white active:scale-[0.98] transition-all disabled:bg-slate-200 disabled:text-slate-500 ${
            activeParsed.kind !== 'legacy-repo-zip' && restoreMode === 'replace'
              ? 'bg-red-600 hover:bg-red-700'
              : 'bg-blue-600 hover:bg-blue-700'
          }`}
        >
          <Check className="w-4 h-4" aria-hidden="true" />
          <span>{confirmText}</span>
        </button>
      </div>
    </AnimatedModalShell>
  );
}
