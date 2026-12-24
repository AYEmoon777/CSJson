import { useRef, useState, type ChangeEvent } from 'react';
import {
  Check,
  FolderGit2,
  Pencil,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { validateGitHubRepoName } from '../lib/githubSync';
import {
  WORKSPACE_CATEGORY_PRESETS,
  suggestGithubRepoName,
} from '../lib/workspaces';
import type { RepoWorkspace } from '../types/cloudstream';

interface RepoSwitcherBarProps {
  workspaces: RepoWorkspace[];
  activeWorkspaceId: string;
  onSelectWorkspace: (id: string) => void;
  onCreateWorkspace: (input: {
    label: string;
    category: string;
    githubRepoName: string;
  }) => void;
  onUpdateWorkspace: (
    id: string,
    updates: { label: string; category: string; githubRepoName: string }
  ) => void;
  onDeleteWorkspace: (id: string) => void;
  onImportRepoFile?: (file: File) => void;
  isImportingRepo?: boolean;
}

export function RepoSwitcherBar({
  workspaces,
  activeWorkspaceId,
  onSelectWorkspace,
  onCreateWorkspace,
  onUpdateWorkspace,
  onDeleteWorkspace,
  onImportRepoFile,
  isImportingRepo = false,
}: RepoSwitcherBarProps) {
  const activeWs = workspaces.find((w) => w.id === activeWorkspaceId) || workspaces[0];
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const [panelMode, setPanelMode] = useState<'none' | 'create' | 'edit'>('none');
  const [labelInput, setLabelInput] = useState('');
  const [categoryInput, setCategoryInput] = useState('动漫番剧');
  const [repoNameInput, setRepoNameInput] = useState('');
  const [repoNameTouched, setRepoNameTouched] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  function openCreatePanel() {
    const defaultCategory = '动漫番剧';
    const defaultLabel = '动漫番剧库';
    const existingNames = workspaces.map((w) => w.githubRepoName);
    setPanelMode('create');
    setCategoryInput(defaultCategory);
    setLabelInput(defaultLabel);
    setRepoNameInput(suggestGithubRepoName(defaultLabel, defaultCategory, existingNames));
    setRepoNameTouched(false);
    setFormError(null);
    setConfirmDeleteId(null);
  }

  function openEditPanel() {
    if (!activeWs) return;
    setPanelMode('edit');
    setLabelInput(activeWs.label);
    setCategoryInput(activeWs.category || '综合影视');
    setRepoNameInput(activeWs.githubRepoName);
    setRepoNameTouched(true);
    setFormError(null);
    setConfirmDeleteId(null);
  }

  function closePanel() {
    setPanelMode('none');
    setFormError(null);
  }

  function handleSelectCategoryPreset(presetLabel: string) {
    setCategoryInput(presetLabel);
    if (panelMode === 'create' && !repoNameTouched) {
      const suggestedLabel =
        presetLabel === '自定义' ? labelInput || '自定义影视库' : `${presetLabel}库`;
      if (
        !labelInput.trim() ||
        WORKSPACE_CATEGORY_PRESETS.some((p) => `${p.label}库` === labelInput.trim())
      ) {
        setLabelInput(suggestedLabel);
      }
      setRepoNameInput(
        suggestGithubRepoName(
          suggestedLabel,
          presetLabel,
          workspaces.map((w) => w.githubRepoName)
        )
      );
    }
  }

  function handleLabelChange(val: string) {
    setLabelInput(val);
    if (panelMode === 'create' && !repoNameTouched) {
      setRepoNameInput(
        suggestGithubRepoName(
          val,
          categoryInput,
          workspaces.map((w) => w.githubRepoName)
        )
      );
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cleanLabel = labelInput.trim();
    if (!cleanLabel) {
      setFormError('请输入仓库显示名称（例如：动漫专库、欧美电影库）');
      return;
    }
    const repoCheck = validateGitHubRepoName(repoNameInput);
    if (!repoCheck.ok || !repoCheck.repoName) {
      setFormError(repoCheck.error || 'GitHub 公开仓库名称格式不正确');
      return;
    }

    const duplicateRepo = workspaces.find(
      (w) =>
        w.githubRepoName.toLowerCase() === repoCheck.repoName!.toLowerCase() &&
        (panelMode === 'create' || w.id !== activeWs?.id)
    );
    if (duplicateRepo) {
      setFormError(
        `GitHub 仓库名 "${repoCheck.repoName}" 已被「${duplicateRepo.label}」占用，请换一个名称以免同步覆盖`
      );
      return;
    }

    if (panelMode === 'create') {
      onCreateWorkspace({
        label: cleanLabel,
        category: categoryInput.trim() || '自定义',
        githubRepoName: repoCheck.repoName,
      });
    } else if (panelMode === 'edit' && activeWs) {
      onUpdateWorkspace(activeWs.id, {
        label: cleanLabel,
        category: categoryInput.trim() || '自定义',
        githubRepoName: repoCheck.repoName,
      });
    }
    closePanel();
  }

  function handleImportInputChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file && onImportRepoFile) {
      onImportRepoFile(file);
    }
  }

  return (
    <section
      aria-label="多仓库分类管理"
      className="mb-4 bg-white border border-slate-200 rounded-xl px-3 py-2 sm:px-4 sm:py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 shrink-0">
            <FolderGit2 className="w-3.5 h-3.5 text-blue-600" aria-hidden="true" />
            <span className="hidden sm:inline">仓库</span>
          </div>

          <div
            role="tablist"
            aria-label="切换站点仓库"
            className="flex items-center gap-1.5 overflow-x-auto py-0.5 min-w-0"
          >
            {workspaces.map((ws) => {
              const isActive = ws.id === activeWs?.id;
              const enabledCount = ws.sites.filter((s) => s.enabled).length;
              return (
                <button
                  key={ws.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => {
                    onSelectWorkspace(ws.id);
                    setConfirmDeleteId(null);
                    if (panelMode === 'edit') setPanelMode('none');
                  }}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap shrink-0 ${
                    isActive
                      ? 'bg-slate-900 border-slate-900 text-white'
                      : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <span className="max-w-[132px] truncate">{ws.label}</span>
                  <span
                    className={`text-[11px] font-mono tabular-nums ${
                      isActive ? 'text-blue-300' : 'text-slate-400'
                    }`}
                  >
                    {enabledCount}/{ws.sites.length}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {onImportRepoFile && (
            <>
              <input
                ref={importInputRef}
                type="file"
                accept=".json,.zip,application/json,application/zip"
                onChange={handleImportInputChange}
                className="hidden"
                aria-label="选择统一备份或旧版仓库包"
              />
              <button
                type="button"
                onClick={() => importInputRef.current?.click()}
                disabled={isImportingRepo}
                title="从统一备份恢复仓库与记忆库（支持 .json 与旧版 .zip）"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{isImportingRepo ? '读取中...' : '恢复'}</span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={panelMode === 'create' ? closePanel : openCreatePanel}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 transition-colors whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>新建</span>
          </button>

          {activeWs && (
            <button
              type="button"
              onClick={panelMode === 'edit' ? closePanel : openEditPanel}
              aria-label="编辑当前仓库"
              title="编辑当前仓库名称与 GitHub 库名"
              className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg border border-slate-200 transition-colors"
            >
              <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}

          {activeWs && workspaces.length > 1 && (
            confirmDeleteId === activeWs.id ? (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    onDeleteWorkspace(activeWs.id);
                    setConfirmDeleteId(null);
                    setPanelMode('none');
                  }}
                  className="px-2 py-1.5 text-xs font-medium rounded-lg bg-red-600 text-white hover:bg-red-700 transition-colors whitespace-nowrap"
                >
                  确认删除
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(null)}
                  className="p-1.5 text-slate-500 hover:text-slate-800 rounded-lg border border-slate-200"
                  aria-label="取消删除"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDeleteId(activeWs.id)}
                aria-label="删除当前仓库"
                title="删除当前分类仓库"
                className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg border border-slate-200 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )
          )}
        </div>
      </div>

      {activeWs && panelMode === 'none' && (
        <div className="mt-1.5 pt-1.5 border-t border-slate-100 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-slate-500">
          <span>
            <strong className="font-medium text-slate-700">{activeWs.category}</strong>
          </span>
          <span aria-hidden="true" className="text-slate-300">·</span>
          <span className="truncate font-mono text-slate-600">{activeWs.githubRepoName}</span>
          <span aria-hidden="true" className="text-slate-300">·</span>
          <span className="tabular-nums">{workspaces.length} 个独立库</span>
        </div>
      )}

      {panelMode !== 'none' && (
        <form
          onSubmit={handleSubmit}
          className="mt-3 pt-3 border-t border-slate-200 space-y-3"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-slate-800">
              {panelMode === 'create' ? '新建分类仓库' : `编辑仓库「${activeWs?.label}」`}
            </h3>
            <button
              type="button"
              onClick={closePanel}
              aria-label="关闭表单"
              className="text-slate-400 hover:text-slate-700 p-1 rounded"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-slate-500 mr-1">分类预设：</span>
            {WORKSPACE_CATEGORY_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => handleSelectCategoryPreset(preset.label)}
                className={`px-2.5 py-1 text-xs rounded-md border transition-colors ${
                  categoryInput === preset.label
                    ? 'bg-slate-900 border-slate-900 text-white'
                    : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
            <div className="sm:col-span-5">
              <label
                htmlFor="ws-label-input"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                仓库显示名称
              </label>
              <input
                id="ws-label-input"
                type="text"
                value={labelInput}
                onChange={(e) => handleLabelChange(e.target.value)}
                placeholder="例如：动漫番剧库"
                className="w-full px-3 py-2 text-xs rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:border-blue-600"
              />
            </div>

            <div className="sm:col-span-5">
              <label
                htmlFor="ws-github-repo-input"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                对应 GitHub 公开仓库名（独立同步与编译）
              </label>
              <input
                id="ws-github-repo-input"
                type="text"
                value={repoNameInput}
                onChange={(e) => {
                  setRepoNameInput(e.target.value);
                  setRepoNameTouched(true);
                }}
                placeholder="cloudstream-anime-repo"
                className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:border-blue-600"
              />
            </div>

            <div className="sm:col-span-2 flex items-end">
              <button
                type="submit"
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors"
              >
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{panelMode === 'create' ? '创建' : '保存'}</span>
              </button>
            </div>
          </div>

          {formError && (
            <p role="alert" className="text-xs text-red-600">
              {formError}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
