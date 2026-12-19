import {
  buildCloudStreamDeepLink,
  buildPluginsJson,
  buildRepoJson,
  buildSourcesJson,
  generateBuildGradle,
  generateGitHubWorkflow,
  generateGradleProperties,
  generateKotlinPluginEntry,
  generateKotlinProvider,
  generateProviderManifest,
  generateRootBuildGradle,
  generateRootSettingsGradle,
  sanitizeInternalName,
} from './cloudstream.ts';
import type { ExtractedSiteProfile, RepoConfig } from '../types/cloudstream.ts';

export const DEFAULT_GITHUB_REPO_NAME = 'cloudstream-custom-repo';

export interface GitHubRawUrls {
  repoUrl: string;
  actionsUrl: string;
  rawBaseUrl: string;
  buildsRawBaseUrl: string;
  repoJsonUrl: string;
  pluginsJsonUrl: string;
  sourcesJsonUrl: string;
  deepLink: string;
}

export interface GitHubSyncFile {
  path: string;
  content: string;
}

export interface PreparedGitHubSync {
  files: GitHubSyncFile[];
  urls: GitHubRawUrls;
  effectiveConfig: RepoConfig;
}

/**
 * Validates a GitHub repository name strictly so it cannot contain slashes,
 * traversal segments, or unsupported characters.
 */
export function validateGitHubRepoName(raw: string): {
  ok: boolean;
  repoName?: string;
  error?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: '请输入 GitHub 公开仓库名称' };
  }
  if (trimmed.length > 100) {
    return { ok: false, error: '仓库名称长度不能超过 100 个字符' };
  }
  if (trimmed === '.' || trimmed === '..' || trimmed.endsWith('.git') || trimmed.startsWith('.')) {
    return { ok: false, error: '仓库名称不能以点开头或以 .git 结尾' };
  }
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed) || !/[A-Za-z0-9]/.test(trimmed)) {
    return {
      ok: false,
      error: '仓库名称仅支持英文字母、数字、连字符 (-)、下划线 (_) 和点 (.)',
    };
  }
  return { ok: true, repoName: trimmed };
}

/**
 * Builds canonical GitHub repository & raw.githubusercontent.com file URLs.
 * When `useBuildsBranch` is true, `plugins.json` and `.cs3` point to the
 * `builds` branch populated by the official CloudStream Gradle GitHub Action.
 */
export function buildGitHubRawUrls(
  owner: string,
  repoName: string,
  branch = 'main',
  useBuildsBranch = true
): GitHubRawUrls {
  const safeOwner = encodeURIComponent(owner.trim());
  const safeRepo = encodeURIComponent(repoName.trim());
  const safeBranch = encodeURIComponent(branch.trim() || 'main');

  const repoUrl = `https://github.com/${safeOwner}/${safeRepo}`;
  const actionsUrl = `${repoUrl}/actions`;
  const rawBaseUrl = `https://raw.githubusercontent.com/${safeOwner}/${safeRepo}/${safeBranch}`;
  const buildsRawBaseUrl = `https://raw.githubusercontent.com/${safeOwner}/${safeRepo}/builds`;
  const targetBase = useBuildsBranch ? buildsRawBaseUrl : rawBaseUrl;

  const repoJsonUrl = `${rawBaseUrl}/repo.json`;
  const pluginsJsonUrl = `${targetBase}/plugins.json`;
  const sourcesJsonUrl = `${rawBaseUrl}/sources.json`;

  return {
    repoUrl,
    actionsUrl,
    rawBaseUrl,
    buildsRawBaseUrl,
    repoJsonUrl,
    pluginsJsonUrl,
    sourcesJsonUrl,
    deepLink: buildCloudStreamDeepLink(repoJsonUrl),
  };
}

/**
 * Prepares a complete, ready-to-compile official CloudStream 3 Gradle
 * extension repository including `settings.gradle.kts`, root `build.gradle.kts`,
 * `gradle.properties`, root-level `<Provider>/` modules with `@CloudstreamPlugin`
 * entrypoints, `AndroidManifest.xml`, and `.github/workflows/build.yml`.
 */
export function prepareGitHubSyncFiles(params: {
  owner: string;
  repoName: string;
  branch: string;
  config: RepoConfig;
  sites: ExtractedSiteProfile[];
  includeKotlinProviders?: boolean;
}): PreparedGitHubSync {
  const { owner, repoName, branch, config, sites, includeKotlinProviders = true } = params;
  const urls = buildGitHubRawUrls(owner, repoName, branch, includeKotlinProviders);

  const effectiveConfig: RepoConfig = {
    ...config,
    author:
      !config.author.trim() || config.author.trim() === 'StreamForge'
        ? owner
        : config.author.trim(),
    repositoryUrl: urls.repoUrl,
    baseRawUrl: includeKotlinProviders ? urls.buildsRawBaseUrl : urls.rawBaseUrl,
  };

  const repoJson = buildRepoJson(effectiveConfig, urls.pluginsJsonUrl);
  const pluginsJson = buildPluginsJson(effectiveConfig, sites, effectiveConfig.baseRawUrl);
  const sourcesJson = buildSourcesJson(effectiveConfig, sites);

  const enabledSites = sites.filter((s) => s.enabled);

  const readme = `# ${repoJson.name}

${repoJson.description}

## CloudStream 安卓导入地址

- **repo.json 仓库地址**（复制到 CloudStream → 设置 → 扩展 → 添加仓库）：
  \`${urls.repoJsonUrl}\`
- **一键唤起深链**：
  \`${urls.deepLink}\`
- **plugins.json 插件索引**（由 GitHub Actions 编译发布至 \`builds\` 分支）：
  \`${urls.pluginsJsonUrl}\`
- **GitHub Actions 编译状态**：
  ${urls.actionsUrl}

## 自动编译 \`.cs3\` 插件说明

本仓库已内置官方 CloudStream 3 Gradle 模板（\`settings.gradle.kts\`、\`build.gradle.kts\`、\`gradle.properties\`、\`@CloudstreamPlugin\` 入口及 \`.github/workflows/build.yml\`）。
每次推送后，GitHub Actions 会自动编译出可安装的 \`.cs3\` 插件包与最新的 \`plugins.json\`，并发布到 \`builds\` 分支。等待 Actions 变为绿色后，即可在 CloudStream 安卓版中通过上方 \`repo.json\` 地址直接导入安装使用。

## 已包含站点 (${enabledSites.length})

${enabledSites.map((s) => `- **${s.name}** (\`${s.internalName}\`) — ${s.mainUrl}`).join('\n')}
`;

  const files: GitHubSyncFile[] = [
    { path: 'repo.json', content: `${JSON.stringify(repoJson, null, 2)}\n` },
    { path: 'plugins.json', content: `${JSON.stringify(pluginsJson, null, 2)}\n` },
    { path: 'sources.json', content: `${JSON.stringify(sourcesJson, null, 2)}\n` },
    { path: 'README.md', content: readme },
  ];

  if (includeKotlinProviders) {
    files.push(
      { path: 'settings.gradle.kts', content: generateRootSettingsGradle() },
      { path: 'build.gradle.kts', content: generateRootBuildGradle() },
      { path: 'gradle.properties', content: generateGradleProperties() },
      { path: '.github/workflows/build.yml', content: generateGitHubWorkflow() }
    );

    const usedNames = new Set<string>();
    for (const [idx, site] of enabledSites.entries()) {
      let folder = sanitizeInternalName(site.internalName || site.name, `Site${idx + 1}`);
      if (usedNames.has(folder)) {
        let suffix = 2;
        while (usedNames.has(`${folder}${suffix}`)) suffix++;
        folder = `${folder}${suffix}`;
      }
      usedNames.add(folder);

      const safeSite: ExtractedSiteProfile = { ...site, internalName: folder };
      const pkgSlug = folder.toLowerCase();
      files.push(
        {
          path: `${folder}/build.gradle.kts`,
          content: generateBuildGradle(safeSite, effectiveConfig),
        },
        {
          path: `${folder}/src/main/AndroidManifest.xml`,
          content: generateProviderManifest(),
        },
        {
          path: `${folder}/src/main/kotlin/com/cloudstream/custom/${pkgSlug}/${folder}.kt`,
          content: generateKotlinProvider(safeSite, effectiveConfig),
        },
        {
          path: `${folder}/src/main/kotlin/com/cloudstream/custom/${pkgSlug}/${folder}Plugin.kt`,
          content: generateKotlinPluginEntry(safeSite),
        }
      );
    }
  }

  return { files, urls, effectiveConfig };
}
