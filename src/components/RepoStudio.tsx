import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileCode2,
  FileJson,
  Package,
  Upload,
} from 'lucide-react';
import type {
  CloudStreamPluginEntry,
  CloudStreamRepoJson,
  CloudStreamSourcesJson,
  ExtractedSiteProfile,
  RepoConfig,
  ValidationIssue,
} from '../types/cloudstream';
import {
  generateApkGitHubWorkflow,
  generateBuildGradle,
  generateGitHubWorkflow,
  generateKotlinProvider,
} from '../lib/cloudstream';
import { downloadTextFile } from '../lib/exporter';

interface RepoStudioProps {
  config: RepoConfig;
  onChangeConfig: (next: RepoConfig) => void;
  sites: ExtractedSiteProfile[];
  repoJson: CloudStreamRepoJson;
  pluginsJson: CloudStreamPluginEntry[];
  sourcesJson: CloudStreamSourcesJson;
  issues: ValidationIssue[];
  onExportZip: () => void;
  onImportRepoFile?: (file: File) => void;
  isImportingRepo?: boolean;
  isExporting: boolean;
  onGoToAndroid: () => void;
  onNotify?: (message: string) => void;
}

type OutputTab = 'repo' | 'plugins' | 'sources' | 'kotlin' | 'workflow' | 'apkWorkflow';

export function RepoStudio({
  config,
  onChangeConfig,
  sites,
  repoJson,
  pluginsJson,
  sourcesJson,
  issues,
  onExportZip,
  onImportRepoFile,
  isImportingRepo = false,
  isExporting,
  onGoToAndroid,
  onNotify,
}: RepoStudioProps) {
  const [activeOutput, setActiveOutput] = useState<OutputTab>('repo');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showFileGuide, setShowFileGuide] = useState(false);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const enabledSites = useMemo(() => sites.filter((s) => s.enabled), [sites]);
  const [kotlinSiteId, setKotlinSiteId] = useState<string>(enabledSites[0]?.id || '');

  const activeKotlinSite =
    enabledSites.find((s) => s.id === kotlinSiteId) || enabledSites[0] || null;

  const { filename, content, mimeType } = useMemo(() => {
    if (activeOutput === 'repo') {
      return {
        filename: 'repo.json',
        content: JSON.stringify(repoJson, null, 2),
        mimeType: 'application/json',
      };
    }
    if (activeOutput === 'plugins') {
      return {
        filename: 'plugins.json',
        content: JSON.stringify(pluginsJson, null, 2),
        mimeType: 'application/json',
      };
    }
    if (activeOutput === 'sources') {
      return {
        filename: 'sources.json',
        content: JSON.stringify(sourcesJson, null, 2),
        mimeType: 'application/json',
      };
    }
    if (activeOutput === 'workflow') {
      return {
        filename: 'build.yml',
        content: generateGitHubWorkflow(),
        mimeType: 'text/yaml',
      };
    }
    if (activeOutput === 'apkWorkflow') {
      return {
        filename: 'build-apk.yml',
        content: generateApkGitHubWorkflow(),
        mimeType: 'text/yaml',
      };
    }
    if (activeKotlinSite) {
      return {
        filename: `${activeKotlinSite.internalName}.kt`,
        content: `${generateKotlinProvider(activeKotlinSite, config)}\n// ---- build.gradle.kts ----\n${generateBuildGradle(activeKotlinSite, config)}`,
        mimeType: 'text/plain',
      };
    }
    return {
      filename: 'Provider.kt',
      content: '// 请先在“提取工坊”中提取并启用至少一个视频站点',
      mimeType: 'text/plain',
    };
  }, [activeOutput, repoJson, pluginsJson, sourcesJson, activeKotlinSite, config]);

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedKey(activeOutput);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // ignore clipboard denial in restricted iframe
    }
  }

  function handleImportChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file && onImportRepoFile) onImportRepoFile(file);
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900">
            仓库 JSON 与源码
          </h1>
          <p className="mt-0.5 text-xs text-slate-500">
            实时生成 <span className="font-mono">repo.json</span>、<span className="font-mono">plugins.json</span> 与 Kotlin 扩展工程。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onImportRepoFile && (
            <>
              <input
                ref={importInputRef}
                type="file"
                accept=".json,.zip,application/json,application/zip"
                onChange={handleImportChange}
                className="hidden"
                aria-label="选择统一备份或旧版仓库包"
              />
              <button
                type="button"
                onClick={() => importInputRef.current?.click()}
                disabled={isImportingRepo}
                title="从统一备份恢复仓库与记忆库（支持 .json 与旧版 .zip）"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{isImportingRepo ? '读取中...' : '恢复备份'}</span>
              </button>
            </>
          )}
          <button
            type="button"
            onClick={onGoToAndroid}
            className="px-3.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            前往 GitHub 同步
          </button>
        </div>
      </div>

      {/* Compact collapsible reference bar for repo.json / plugins.json / .cs3 */}
      <section
        aria-label="CloudStream 导入文件说明"
        className="bg-white border border-slate-200 rounded-xl overflow-hidden"
      >
        <button
          type="button"
          onClick={() => setShowFileGuide((v) => !v)}
          aria-expanded={showFileGuide}
          className="w-full px-4 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50 transition-colors"
        >
          <span className="text-xs text-slate-700 truncate">
            <span className="font-semibold text-slate-900">导入说明：</span>
            客户端仅填 <span className="font-mono">repo.json</span> 直链 · 扩展需编译为 <span className="font-mono">.cs3</span>
          </span>
          <span className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 whitespace-nowrap shrink-0">
            <span>{showFileGuide ? '收起' : '详情'}</span>
            {showFileGuide ? (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </span>
        </button>
        {showFileGuide && (
          <div className="px-4 pb-3.5 pt-2.5 border-t border-slate-100 grid grid-cols-1 md:grid-cols-3 gap-3 text-xs leading-relaxed">
            <div>
              <div className="font-semibold text-slate-900 font-mono">1. repo.json</div>
              <p className="mt-0.5 text-slate-600">
                唯一导入地址；内部 <span className="font-mono">pluginLists</span> 指向可访问的 <span className="font-mono">plugins.json</span>。
              </p>
            </div>
            <div>
              <div className="font-semibold text-slate-900 font-mono">2. plugins.json</div>
              <p className="mt-0.5 text-slate-600">
                扩展索引，不要单独导入；每项 <span className="font-mono">url</span> 指向编译后的 <span className="font-mono">.cs3</span>。
              </p>
            </div>
            <div>
              <div className="font-semibold text-slate-900 font-mono">3. .cs3 扩展包</div>
              <p className="mt-0.5 text-slate-600">
                由 GitHub Actions 自动将 Kotlin 源码编译产出并发布到 <span className="font-mono">builds</span> 分支。
              </p>
            </div>
          </div>
        )}
      </section>

      {/* Repository Metadata Config */}
      <section
        aria-label="仓库基础信息设置"
        className="bg-white border border-slate-200 rounded-xl p-3.5 sm:p-5 space-y-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
      >
        <h2 className="text-sm font-semibold text-slate-900">基础配置 (repo.json)</h2>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
          <div>
            <label htmlFor="repo-name" className="block text-xs font-medium text-slate-700 mb-1">
              仓库名称
            </label>
            <input
              id="repo-name"
              type="text"
              value={config.name}
              onChange={(e) => onChangeConfig({ ...config, name: e.target.value })}
              className="w-full rounded-lg border border-slate-300 px-2.5 sm:px-3 py-2 text-xs sm:text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor="repo-author" className="block text-xs font-medium text-slate-700 mb-1">
              维护者 / 作者
            </label>
            <input
              id="repo-author"
              type="text"
              value={config.author}
              onChange={(e) => onChangeConfig({ ...config, author: e.target.value })}
              className="w-full rounded-lg border border-slate-300 px-2.5 sm:px-3 py-2 text-xs sm:text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>
          <div className="col-span-2">
            <label htmlFor="repo-desc" className="block text-xs font-medium text-slate-700 mb-1">
              仓库说明 (description)
            </label>
            <input
              id="repo-desc"
              type="text"
              value={config.description}
              onChange={(e) => onChangeConfig({ ...config, description: e.target.value })}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs sm:text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>
          <div className="col-span-2">
            <label
              htmlFor="repo-base-raw"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              插件托管根目录 URL（指向 GitHub Raw builds 目录或你的 HTTPS 服务器）
            </label>
            <input
              id="repo-base-raw"
              type="url"
              value={config.baseRawUrl}
              onChange={(e) => onChangeConfig({ ...config, baseRawUrl: e.target.value })}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>
          <div className="col-span-2">
            <label
              htmlFor="repo-git-url"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              Git 源码仓库地址 (repositoryUrl)
            </label>
            <input
              id="repo-git-url"
              type="url"
              value={config.repositoryUrl}
              onChange={(e) => onChangeConfig({ ...config, repositoryUrl: e.target.value })}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>
        </div>
      </section>

      {/* Schema Validation Summary */}
      <section
        aria-label="CloudStream 格式校验"
        className="bg-white border border-slate-200 rounded-xl p-4 sm:px-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-sm font-medium">
            {errorCount === 0 ? (
              <>
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
                <span className="text-slate-900">
                  CloudStream v3 协议结构校验通过
                </span>
              </>
            ) : (
              <>
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" aria-hidden="true" />
                <span className="text-red-700">发现 {errorCount} 项结构错误，需修复后导入</span>
              </>
            )}
            <span className="text-xs text-slate-500 tabular-nums">
              · {enabledSites.length} 个有效站点 · {warningCount} 条提示
            </span>
          </div>
          <button
            type="button"
            onClick={onExportZip}
            disabled={isExporting || enabledSites.length === 0}
            title="仅导出当前仓库的 CloudStream 源码与构建工作流 ZIP"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 text-slate-800 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Package className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{isExporting ? '打包中...' : '单库构建 ZIP'}</span>
          </button>
        </div>

        {issues.length > 0 && (
          <ul className="mt-3 pt-3 border-t border-slate-100 space-y-1.5 text-xs">
            {issues.map((issue, idx) => (
              <li
                key={`${issue.field}-${idx}`}
                className={`flex items-start gap-2 ${
                  issue.severity === 'error' ? 'text-red-700' : 'text-amber-800'
                }`}
              >
                <span className="font-mono shrink-0">
                  [{issue.severity === 'error' ? '错误' : '提示'}]
                </span>
                <span>{issue.message}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Output Viewer */}
      <section
        aria-label="JSON 与代码预览"
        className="bg-white border border-slate-200 rounded-xl overflow-hidden"
      >
        <div className="px-3 py-2.5 sm:px-4 sm:py-3 border-b border-slate-200 flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-2.5 sm:gap-3">
          <div
            role="tablist"
            aria-label="生成文件切换"
            className="flex flex-nowrap overflow-x-auto sm:flex-wrap items-center gap-1 -mx-1 px-1 pb-0.5 sm:mx-0 sm:px-0 sm:pb-0"
          >
            {(
              [
                ['repo', 'repo.json'],
                ['plugins', 'plugins.json'],
                ['sources', 'sources.json'],
                ['kotlin', 'Kotlin MainAPI'],
                ['workflow', 'CS3 Actions'],
                ['apkWorkflow', 'APK Actions'],
              ] as const
            ).map(([id, label]) => {
              const active = activeOutput === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveOutput(id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                  }`}
                >
                  {id === 'kotlin' || id === 'workflow' || id === 'apkWorkflow' ? (
                    <FileCode2 className="w-3.5 h-3.5" aria-hidden="true" />
                  ) : (
                    <FileJson className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span className="font-mono">{label}</span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2">
            {activeOutput === 'kotlin' && enabledSites.length > 0 && (
              <select
                aria-label="选择要预览的 Kotlin 站点"
                value={activeKotlinSite?.id || ''}
                onChange={(e) => setKotlinSiteId(e.target.value)}
                className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
              >
                {enabledSites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.internalName}.kt)
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-200 text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              {copiedKey === activeOutput ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                  <span>已复制</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>复制</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={async () => {
                try {
                  const res = await downloadTextFile(filename, content, mimeType);
                  onNotify?.(res.message);
                } catch (err) {
                  onNotify?.(
                    err instanceof Error ? `导出失败：${err.message}` : '导出失败，请稍后重试'
                  );
                }
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              <span>下载 {filename}</span>
            </button>
          </div>
        </div>

        <div className="bg-slate-950 text-slate-100 p-4 sm:p-5 overflow-x-auto max-h-[540px] overflow-y-auto">
          <pre className="text-xs sm:text-[13px] leading-6 font-mono whitespace-pre">
            <code data-testid="generated-code-output">{content}</code>
          </pre>
        </div>
      </section>
    </div>
  );
}
