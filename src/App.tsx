import { useEffect, useMemo, useState } from 'react';
import { TopBar, type WorkspaceTab } from './components/TopBar';
import { ExtractorWorkbench } from './components/ExtractorWorkbench';
import { RepoStudio } from './components/RepoStudio';
import { AndroidImportGuide } from './components/AndroidImportGuide';
import { SplashScreen } from './components/SplashScreen';
import {
  buildPluginsJson,
  buildRepoJson,
  buildSourcesJson,
  validateCloudStreamRepo,
} from './lib/cloudstream';
import { downloadRepositoryZip } from './lib/exporter';
import type {
  ExtractedSiteProfile,
  GitHubSyncResult,
  HostedRepoResult,
  RepoConfig,
} from './types/cloudstream';

const STORAGE_SITES_KEY = 'cloudstream_forge_sites_v1';
const STORAGE_CONFIG_KEY = 'cloudstream_forge_config_v1';
const STORAGE_HOSTED_KEY = 'cloudstream_forge_hosted_v1';
const STORAGE_GITHUB_SYNC_KEY = 'cloudstream_forge_github_sync_v1';

const DEFAULT_REPO_CONFIG: RepoConfig = {
  name: '我的云流自建影视仓库',
  description: '通过云流源工坊自动提取并生成的自定义视频站点仓库',
  author: 'StreamForge',
  repositoryUrl: 'https://github.com/your-username/cloudstream-custom-repo',
  baseRawUrl: 'https://raw.githubusercontent.com/your-username/cloudstream-custom-repo/builds',
  manifestVersion: 1,
  apiVersion: 1,
};

function loadInitialSites(): ExtractedSiteProfile[] {
  try {
    const raw = localStorage.getItem(STORAGE_SITES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function loadInitialConfig(): RepoConfig {
  try {
    const raw = localStorage.getItem(STORAGE_CONFIG_KEY);
    if (!raw) return DEFAULT_REPO_CONFIG;
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_REPO_CONFIG, ...parsed };
  } catch {
    return DEFAULT_REPO_CONFIG;
  }
}

function loadInitialHosted(): HostedRepoResult | null {
  try {
    const raw = localStorage.getItem(STORAGE_HOSTED_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.repoJsonUrl === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function loadInitialGitHubSync(): GitHubSyncResult | null {
  try {
    const raw = localStorage.getItem(STORAGE_GITHUB_SYNC_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.repoJsonUrl === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('extractor');
  const [sites, setSites] = useState<ExtractedSiteProfile[]>(loadInitialSites);
  const [config, setConfig] = useState<RepoConfig>(loadInitialConfig);
  const [selectedSiteId, setSelectedSiteId] = useState<string | null>(() => {
    const initial = loadInitialSites();
    return initial[0]?.id || null;
  });
  const [hostedResult, setHostedResult] = useState<HostedRepoResult | null>(loadInitialHosted);
  const [githubSyncResult, setGithubSyncResult] = useState<GitHubSyncResult | null>(
    loadInitialGitHubSync
  );
  const [isExporting, setIsExporting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [showSplash, setShowSplash] = useState(true);

  useEffect(() => {
    try {
      if (githubSyncResult) {
        localStorage.setItem(STORAGE_GITHUB_SYNC_KEY, JSON.stringify(githubSyncResult));
      } else {
        localStorage.removeItem(STORAGE_GITHUB_SYNC_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }, [githubSyncResult]);

  useEffect(() => {
    try {
      if (hostedResult) {
        localStorage.setItem(STORAGE_HOSTED_KEY, JSON.stringify(hostedResult));
      } else {
        localStorage.removeItem(STORAGE_HOSTED_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }, [hostedResult]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_SITES_KEY, JSON.stringify(sites));
    } catch {
      // ignore storage quota errors
    }
  }, [sites]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(config));
    } catch {
      // ignore storage quota errors
    }
  }, [config]);

  const repoJson = useMemo(() => buildRepoJson(config), [config]);
  const pluginsJson = useMemo(() => buildPluginsJson(config, sites), [config, sites]);
  const sourcesJson = useMemo(() => buildSourcesJson(config, sites), [config, sites]);
  const validationIssues = useMemo(
    () => validateCloudStreamRepo(config, sites, repoJson, pluginsJson),
    [config, sites, repoJson, pluginsJson]
  );

  function showNotice(message: string, persistent = false) {
    setNotice(message);
    if (!persistent) {
      setTimeout(() => {
        setNotice((prev) => (prev === message ? null : prev));
      }, 6000);
    }
  }

  function handleAddSites(newSites: ExtractedSiteProfile[]) {
    if (newSites.length === 0) return;
    setSites((prev) => {
      const byOrigin = new Map(prev.map((item) => [item.mainUrl, item]));
      for (const item of newSites) {
        byOrigin.set(item.mainUrl, item);
      }
      return Array.from(byOrigin.values());
    });
    setSelectedSiteId(newSites[0].id);
    showNotice(`成功自动提取 ${newSites.length} 个视频站点，已同步更新 JSON 仓库`);
  }

  function handleUpdateSite(
    id: string,
    updater: (site: ExtractedSiteProfile) => ExtractedSiteProfile
  ) {
    setSites((prev) => prev.map((item) => (item.id === id ? updater(item) : item)));
  }

  function handleDeleteSite(id: string) {
    setSites((prev) => {
      const next = prev.filter((item) => item.id !== id);
      if (selectedSiteId === id) {
        setSelectedSiteId(next[0]?.id || null);
      }
      return next;
    });
  }

  async function handleExportZip() {
    if (sites.filter((s) => s.enabled).length === 0) {
      showNotice('请先在“提取工坊”中提取并启用至少一个视频站点');
      return;
    }
    setIsExporting(true);
    try {
      const result = await downloadRepositoryZip({
        config,
        sites,
        repoJson,
        pluginsJson,
        sourcesJson,
      });
      showNotice(result.message, true);
    } catch (err) {
      showNotice(err instanceof Error ? `导出失败：${err.message}` : '导出失败，请稍后重试', true);
    } finally {
      setIsExporting(false);
    }
  }

  const enabledSiteCount = sites.filter((s) => s.enabled).length;

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {showSplash && <SplashScreen durationMs={850} onFinish={() => setShowSplash(false)} />}
      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        enabledSiteCount={enabledSiteCount}
        onExportZip={handleExportZip}
        isExporting={isExporting}
      />

      {notice && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-4 left-4 right-4 sm:left-auto sm:right-5 sm:bottom-5 z-40 sm:max-w-md rounded-lg bg-slate-900 text-white text-xs sm:text-sm py-3 px-4 shadow-lg border border-slate-800 flex items-start justify-between gap-3"
        >
          <span className="leading-relaxed break-all">{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="关闭提示"
            className="text-slate-300 hover:text-white text-xs font-medium shrink-0 px-1.5 py-0.5 rounded"
          >
            关闭
          </button>
        </div>
      )}

      <main className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
        {activeTab === 'extractor' && (
          <ExtractorWorkbench
            sites={sites}
            selectedSiteId={selectedSiteId}
            onSelectSite={setSelectedSiteId}
            onAddSites={handleAddSites}
            onUpdateSite={handleUpdateSite}
            onDeleteSite={handleDeleteSite}
            onGoToRepo={() => setActiveTab('repo')}
          />
        )}

        {activeTab === 'repo' && (
          <RepoStudio
            config={config}
            onChangeConfig={setConfig}
            sites={sites}
            repoJson={repoJson}
            pluginsJson={pluginsJson}
            sourcesJson={sourcesJson}
            issues={validationIssues}
            onExportZip={handleExportZip}
            isExporting={isExporting}
            onGoToAndroid={() => setActiveTab('android')}
            onNotify={(msg) => showNotice(msg, true)}
          />
        )}

        {/* Keep mounted from startup so GitHub auth detection finishes before opening the tab */}
        <div
          className={activeTab === 'android' ? undefined : 'hidden'}
          aria-hidden={activeTab !== 'android'}
        >
          <AndroidImportGuide
            config={config}
            sites={sites}
            repoJson={repoJson}
            pluginsJson={pluginsJson}
            sourcesJson={sourcesJson}
            githubSyncResult={githubSyncResult}
            onGitHubSynced={(res) => {
              setGithubSyncResult(res);
              const rawBase = res.pluginsJsonUrl.includes('/builds/plugins.json')
                ? `https://raw.githubusercontent.com/${encodeURIComponent(
                    res.owner
                  )}/${encodeURIComponent(res.repoName)}/builds`
                : `https://raw.githubusercontent.com/${encodeURIComponent(
                    res.owner
                  )}/${encodeURIComponent(res.repoName)}/${encodeURIComponent(res.branch)}`;
              setConfig((prev) => ({
                ...prev,
                author:
                  !prev.author.trim() || prev.author.trim() === 'StreamForge'
                    ? res.owner
                    : prev.author,
                repositoryUrl: res.repoUrl,
                baseRawUrl: rawBase,
              }));
              showNotice(
                `已自动${res.createdNewRepo ? '创建公开库并' : ''}同步到 GitHub (${res.owner}/${res.repoName})，repo.json 永久直链已生成`,
                true
              );
            }}
            hostedResult={hostedResult}
            onHostedCreated={(res) => {
              setHostedResult(res);
              showNotice('临时在线托管 JSON 链接已生成，可直接扫码或复制导入 CloudStream');
            }}
            onExportZip={handleExportZip}
            isExporting={isExporting}
          />
        </div>
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
          <span>云流源工坊 · 面向 CloudStream v3 的自动化视频源提取与仓库生成工具</span>
          <div className="flex items-center gap-4">
            <a
              href="/api/app-icon?download=1"
              download="cloudstream-forge-icon.png"
              className="hover:text-slate-800 transition-colors"
            >
              下载应用图标
            </a>
            <a
              href="https://cloudstreamrepo.com/download.html"
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-slate-800 transition-colors"
            >
              CloudStream 客户端下载
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
