import JSZip from 'jszip';
import type {
  CloudStreamPluginEntry,
  CloudStreamRepoJson,
  CloudStreamSourcesJson,
  ExtractedSiteProfile,
  ModuleHashesManifest,
  RepoConfig,
} from '../types/cloudstream';
import {
  generateBuildGradle,
  generateGitHubWorkflow,
  generateGradleProperties,
  generateKotlinPluginEntry,
  generateKotlinProvider,
  generateProviderManifest,
  generateRootBuildGradle,
  generateRootSettingsGradle,
  sanitizeInternalName,
} from './cloudstream';
import { computeContentHash } from './githubSync';
import { buildWorkspaceBackupPayload } from './repoImporter';

export interface ExportResult {
  ok: boolean;
  mode: 'native-documents' | 'native-share' | 'browser';
  message: string;
  path?: string;
}

interface CapacitorExportBridge {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  Plugins?: {
    Filesystem?: {
      writeFile: (options: {
        path: string;
        data: string;
        directory: string;
        recursive?: boolean;
      }) => Promise<{ uri: string }>;
    };
    Share?: {
      share: (options: {
        title?: string;
        text?: string;
        url?: string;
        dialogTitle?: string;
      }) => Promise<unknown>;
    };
  };
}

function getCapacitorExportBridge(): CapacitorExportBridge | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as { Capacitor?: CapacitorExportBridge };
  return win.Capacitor || null;
}

function isNativeApp(): boolean {
  const cap = getCapacitorExportBridge();
  if (!cap) return false;
  if (typeof cap.isNativePlatform === 'function') return cap.isNativePlatform();
  const platform = typeof cap.getPlatform === 'function' ? cap.getPlatform() : '';
  return platform === 'android' || platform === 'ios';
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  return bytesToBase64(new Uint8Array(buffer));
}

function triggerBrowserDownload(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function saveBlobSmart(filename: string, blob: Blob): Promise<ExportResult> {
  const cap = getCapacitorExportBridge();
  const filesystem = cap?.Plugins?.Filesystem;
  const share = cap?.Plugins?.Share;

  if (isNativeApp()) {
    if (filesystem?.writeFile) {
      const base64 = await blobToBase64(blob);
      const docPath = `CloudStreamForge/${filename}`;
      let savedToDocuments = false;
      let shareUri = '';

      // 1. Save a persistent user-visible copy to Documents/CloudStreamForge/
      try {
        await filesystem.writeFile({
          path: docPath,
          data: base64,
          directory: 'DOCUMENTS',
          recursive: true,
        });
        savedToDocuments = true;
      } catch {
        savedToDocuments = false;
      }

      // 2. Always write a temporary copy to CACHE so @capacitor/share FileProvider works reliably on Android 11+
      try {
        const cacheRes = await filesystem.writeFile({
          path: filename,
          data: base64,
          directory: 'CACHE',
          recursive: true,
        });
        shareUri = cacheRes.uri;
      } catch {
        shareUri = '';
      }

      if (share?.share && shareUri) {
        try {
          await share.share({
            title: filename,
            url: shareUri,
            dialogTitle: '保存或分享导出文件',
          });
        } catch {
          // User may dismiss the share dialog after the file is saved
        }
      }

      if (savedToDocuments) {
        return {
          ok: true,
          mode: 'native-documents',
          path: `Documents/${docPath}`,
          message: `已保存到手机「文件管理 → 文档(Documents) → CloudStreamForge/${filename}」`,
        };
      }

      if (shareUri) {
        return {
          ok: true,
          mode: 'native-share',
          path: shareUri,
          message: `已生成「${filename}」，请在弹出的系统分享菜单中选择“保存到文件”或发送保存`,
        };
      }

      return {
        ok: false,
        mode: 'native-share',
        message: `无法写入手机存储保存「${filename}」，请检查存储权限或点击“复制”保存文本内容`,
      };
    }

    // Older APK built before Filesystem plugin was added
    return {
      ok: false,
      mode: 'browser',
      message:
        '当前安装的旧版 APK 尚未内置原生文件保存插件（系统 WebView 会拦截下载）。请先点击“复制”保存内容，或使用最新 GitHub Actions 重新打包 APK。',
    };
  }

  triggerBrowserDownload(filename, blob);
  return {
    ok: true,
    mode: 'browser',
    path: `Downloads/${filename}`,
    message: `已开始下载「${filename}」，请前往浏览器「下载 (Downloads)」文件夹查看`,
  };
}

export async function downloadTextFile(
  filename: string,
  content: string,
  mimeType = 'application/json'
): Promise<ExportResult> {
  const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
  return saveBlobSmart(filename, blob);
}

function buildReadme(config: RepoConfig, sites: ExtractedSiteProfile[]): string {
  const list = sites
    .filter((s) => s.enabled)
    .map((s) => `- **${s.name}** (\`${s.internalName}\`): ${s.mainUrl} (${s.cmsType})`)
    .join('\n');

  return `# ${config.name}

${config.description}

## 包含的视频站点 (${sites.filter((s) => s.enabled).length})

${list || '暂无已启用站点'}

## 导入到 Android CloudStream 步骤

1. 从官网下载并安装 CloudStream 安卓版：https://cloudstreamrepo.com/download.html
2. 将本仓库推送到 GitHub（或托管 \`repo.json\` 与 \`plugins.json\` 到任意 HTTPS 空间）。
3. 若需编译为 \`.cs3\` 插件二进制文件，推送到基于官方模板的 GitHub 仓库后，本压缩包附带的 \`.github/workflows/build.yml\` 会自动构建 \`.cs3\` 并发布到 \`builds\` 分支。
4. 在安卓手机打开 **CloudStream → 设置 (Settings) → 扩展 (Extensions) → 添加仓库 (Add Repository)**。
5. 粘贴 \`repo.json\` 的直链地址，确认后即可在扩展列表中安装并正常使用。

## 压缩包目录结构

- \`repo.json\` — CloudStream 仓库入口清单 (\`manifestVersion: 1\`)
- \`plugins.json\` — CloudStream 扩展元数据索引 (\`SitePlugin\` 标准结构)
- \`sources.json\` — 自动提取的 CSS 选择器、搜索模板与视频流规则集
- \`providers/<InternalName>/\` — 已填入提取规则的 Kotlin \`MainAPI\` 源码与 \`build.gradle.kts\`
- \`.github/workflows/build.yml\` — GitHub Actions 自动编译 \`.cs3\` 插件工作流
`;
}

export async function downloadRepositoryZip(params: {
  config: RepoConfig;
  sites: ExtractedSiteProfile[];
  repoJson: CloudStreamRepoJson;
  pluginsJson: CloudStreamPluginEntry[];
  sourcesJson: CloudStreamSourcesJson;
  workspaceMeta?: {
    label: string;
    category: string;
    githubRepoName: string;
  };
}): Promise<ExportResult> {
  const { config, sites, repoJson, pluginsJson, sourcesJson, workspaceMeta } = params;
  const zip = new JSZip();

  const rootBuildGradle = generateRootBuildGradle();
  const gradleProperties = generateGradleProperties();
  const rootHash = computeContentHash(`${rootBuildGradle}\n---\n${gradleProperties}`);

  const backupPayload = buildWorkspaceBackupPayload({
    label: workspaceMeta?.label || config.name,
    category: workspaceMeta?.category || '综合影视',
    githubRepoName: workspaceMeta?.githubRepoName || '',
    config,
    sites,
  });

  zip.file('repo.json', JSON.stringify(repoJson, null, 2));
  zip.file('plugins.json', JSON.stringify(pluginsJson, null, 2));
  zip.file('sources.json', JSON.stringify(sourcesJson, null, 2));
  zip.file('workspace-backup.json', JSON.stringify(backupPayload, null, 2));
  zip.file('README_CLOUDSTREAM.md', buildReadme(config, sites));
  zip.file('build.gradle.kts', rootBuildGradle);
  zip.file('gradle.properties', gradleProperties);
  zip.file('.github/workflows/build.yml', generateGitHubWorkflow());

  const enabledSites = sites.filter((s) => s.enabled);
  const usedFolders = new Set<string>();
  const activeModules: string[] = [];
  const moduleHashMap: Record<string, string> = {};

  for (const [idx, site] of enabledSites.entries()) {
    let folderName = sanitizeInternalName(site.internalName || site.name, `Site${idx + 1}`);
    if (usedFolders.has(folderName)) {
      let suffix = 2;
      while (usedFolders.has(`${folderName}${suffix}`)) suffix++;
      folderName = `${folderName}${suffix}`;
    }
    usedFolders.add(folderName);
    activeModules.push(folderName);

    const safeSite: ExtractedSiteProfile = { ...site, internalName: folderName };
    const pkgSlug = folderName.toLowerCase();

    const buildGradle = generateBuildGradle(safeSite, config);
    const manifest = generateProviderManifest();
    const kotlinProvider = generateKotlinProvider(safeSite, config);
    const kotlinPlugin = generateKotlinPluginEntry(safeSite);
    const normalizedBuildGradle = buildGradle.replace(/^version\s*=\s*\d+/m, 'version = 0');
    moduleHashMap[folderName] = computeContentHash(
      [manifest, kotlinProvider, kotlinPlugin, normalizedBuildGradle].join('\n===\n')
    );

    zip.file(`${folderName}/build.gradle.kts`, buildGradle);
    zip.file(`${folderName}/src/main/AndroidManifest.xml`, manifest);
    zip.file(
      `${folderName}/src/main/kotlin/com/cloudstream/custom/${pkgSlug}/${folderName}.kt`,
      kotlinProvider
    );
    zip.file(
      `${folderName}/src/main/kotlin/com/cloudstream/custom/${pkgSlug}/${folderName}Plugin.kt`,
      kotlinPlugin
    );
  }

  const manifestObj: ModuleHashesManifest = {
    schemaVersion: 1,
    rootHash,
    modules: moduleHashMap,
  };
  zip.file('module-hashes.json', `${JSON.stringify(manifestObj, null, 2)}\n`);
  zip.file('settings.gradle.kts', generateRootSettingsGradle(activeModules));

  const blob = await zip.generateAsync({ type: 'blob' });
  const filename = `cloudstream-repo-${Date.now().toString(36)}.zip`;
  return saveBlobSmart(filename, blob);
}
