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
import type {
  ExtractedSiteProfile,
  ModuleHashesManifest,
  RepoConfig,
} from '../types/cloudstream.ts';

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
  changedModules: string[];
  unchangedModules: string[];
  moduleHashes?: ModuleHashesManifest;
  syncHash: string;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Pure-JS synchronous SHA-256 hex digest (UTF-8), identical across Node.js,
 * browsers, and Android WebView with zero external dependencies.
 */
export function computeContentHash(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('');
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
 * entrypoints, `AndroidManifest.xml`, `module-hashes.json` (for incremental `.cs3` builds),
 * and `.github/workflows/build.yml`.
 */
export function prepareGitHubSyncFiles(params: {
  owner: string;
  repoName: string;
  branch: string;
  config: RepoConfig;
  sites: ExtractedSiteProfile[];
  includeKotlinProviders?: boolean;
  existingVersions?: Record<string, number>;
  existingHashes?: ModuleHashesManifest | null;
}): PreparedGitHubSync {
  const {
    owner,
    repoName,
    branch,
    config,
    sites,
    includeKotlinProviders = true,
    existingVersions = {},
    existingHashes = null,
  } = params;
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

  const rootBuildGradle = generateRootBuildGradle();
  const gradleProperties = generateGradleProperties();
  const rootHash = computeContentHash(`${rootBuildGradle}\n---\n${gradleProperties}`);
  const rootUnchanged = Boolean(existingHashes && existingHashes.rootHash === rootHash);

  const enabledRawSites = sites.filter((s) => s.enabled);
  const usedNames = new Set<string>();
  const changedModules: string[] = [];
  const unchangedModules: string[] = [];
  const moduleHashMap: Record<string, string> = {};

  interface PreparedModuleBundle {
    site: ExtractedSiteProfile;
    manifest: string;
    kotlinProvider: string;
    kotlinPlugin: string;
    buildGradle: string;
  }

  const bundles: PreparedModuleBundle[] = enabledRawSites.map((site, idx) => {
    let folder = sanitizeInternalName(site.internalName || site.name, `Site${idx + 1}`);
    if (usedNames.has(folder)) {
      let suffix = 2;
      while (usedNames.has(`${folder}${suffix}`)) suffix++;
      folder = `${folder}${suffix}`;
    }
    usedNames.add(folder);

    const draftSite: ExtractedSiteProfile = {
      ...site,
      internalName: folder,
      version: 0,
    };

    const manifest = generateProviderManifest();
    const kotlinProvider = generateKotlinProvider(draftSite, effectiveConfig);
    const kotlinPlugin = generateKotlinPluginEntry(draftSite);
    const normalizedBuildGradle = generateBuildGradle(draftSite, effectiveConfig).replace(
      /^version\s*=\s*\d+/m,
      'version = 0'
    );
    const moduleHash = computeContentHash(
      [manifest, kotlinProvider, kotlinPlugin, normalizedBuildGradle].join('\n===\n')
    );
    moduleHashMap[folder] = moduleHash;

    const prevVer = existingVersions[folder] || 0;
    const baseVer = Math.max(1, Math.floor(site.version || 1));
    const prevHash = existingHashes?.modules?.[folder];
    const isUnchanged = Boolean(
      includeKotlinProviders && prevVer > 0 && rootUnchanged && prevHash && prevHash === moduleHash
    );

    const nextVer = isUnchanged
      ? Math.max(baseVer, prevVer)
      : prevVer > 0
        ? Math.max(baseVer, prevVer + 1)
        : baseVer;

    if (isUnchanged) {
      unchangedModules.push(folder);
    } else {
      changedModules.push(folder);
    }

    const finalSite: ExtractedSiteProfile = {
      ...site,
      internalName: folder,
      version: nextVer,
    };

    return {
      site: finalSite,
      manifest,
      kotlinProvider,
      kotlinPlugin,
      buildGradle: generateBuildGradle(finalSite, effectiveConfig),
    };
  });

  const normalizedEnabledSites = bundles.map((b) => b.site);
  const activeModules = normalizedEnabledSites.map((s) => s.internalName);
  const settingsGradle = includeKotlinProviders ? generateRootSettingsGradle(activeModules) : '';
  const workflowYaml = includeKotlinProviders ? generateGitHubWorkflow() : '';

  const repoJson = buildRepoJson(effectiveConfig, urls.pluginsJsonUrl);
  const pluginsJson = buildPluginsJson(
    effectiveConfig,
    normalizedEnabledSites,
    effectiveConfig.baseRawUrl
  );
  const sourcesJson = buildSourcesJson(effectiveConfig, normalizedEnabledSites);

  const normalizedSourcesForHash = {
    ...sourcesJson,
    generatedAt: '',
    sources: sourcesJson.sources.map((s) => ({ ...s, version: 0 })),
  };
  const sortedModuleEntries = Object.keys(moduleHashMap)
    .sort()
    .map((k) => [k, moduleHashMap[k]] as const);

  const syncHash = computeContentHash(
    JSON.stringify({
      v: 1,
      includeKotlinProviders,
      repoJson,
      sources: normalizedSourcesForHash,
      rootHash: includeKotlinProviders ? rootHash : '',
      modules: includeKotlinProviders ? sortedModuleEntries : [],
      settingsGradle,
      workflowYaml,
    })
  );

  const moduleHashes: ModuleHashesManifest = {
    schemaVersion: 1,
    rootHash,
    modules: moduleHashMap,
    syncHash,
  };

  const readme = `# ${repoJson.name}

${repoJson.description}

## CloudStream 安卓导入地址

- **repo.json 仓库地址**（复制到 CloudStream → 设置 → 扩展 → 添加仓库）：
  \`${urls.repoJsonUrl}\`
- **一键唤起深链**：
  \`${urls.deepLink}\`
- **plugins.json 插件索引**（由 GitHub Actions 增量编译发布至 \`builds\` 分支）：
  \`${urls.pluginsJsonUrl}\`
- **GitHub Actions 编译状态**：
  ${urls.actionsUrl}

## 自动增量编译 \`.cs3\` 插件说明

本仓库已内置官方 CloudStream 3 Gradle 模板（\`settings.gradle.kts\`、\`build.gradle.kts\`、\`gradle.properties\`、\`module-hashes.json\`、\`@CloudstreamPlugin\` 入口及 \`.github/workflows/build.yml\`）。
每次推送后，GitHub Actions 会自动对比 \`module-hashes.json\` 与 \`builds\` 分支缓存：**仅重新编译有改动的站点模块，未改动的站点直接复用已有 \`.cs3\` 插件且不递增版本号**。等待 Actions 变为绿色后，即可在 CloudStream 安卓版中通过上方 \`repo.json\` 地址直接导入安装使用。

## 已包含站点 (${normalizedEnabledSites.length})

${normalizedEnabledSites.map((s) => `- **${s.name}** (\`${s.internalName}\` v${s.version}) — ${s.mainUrl}`).join('\n')}
`;

  const files: GitHubSyncFile[] = [
    { path: 'repo.json', content: `${JSON.stringify(repoJson, null, 2)}\n` },
    { path: 'plugins.json', content: `${JSON.stringify(pluginsJson, null, 2)}\n` },
    { path: 'sources.json', content: `${JSON.stringify(sourcesJson, null, 2)}\n` },
    { path: 'README.md', content: readme },
  ];

  if (includeKotlinProviders) {
    files.push(
      { path: 'module-hashes.json', content: `${JSON.stringify(moduleHashes, null, 2)}\n` },
      { path: 'settings.gradle.kts', content: settingsGradle },
      { path: 'build.gradle.kts', content: rootBuildGradle },
      { path: 'gradle.properties', content: gradleProperties },
      { path: '.github/workflows/build.yml', content: workflowYaml }
    );

    for (const bundle of bundles) {
      const folder = bundle.site.internalName;
      const pkgSlug = folder.toLowerCase();
      files.push(
        {
          path: `${folder}/build.gradle.kts`,
          content: bundle.buildGradle,
        },
        {
          path: `${folder}/src/main/AndroidManifest.xml`,
          content: bundle.manifest,
        },
        {
          path: `${folder}/src/main/kotlin/com/cloudstream/custom/${pkgSlug}/${folder}.kt`,
          content: bundle.kotlinProvider,
        },
        {
          path: `${folder}/src/main/kotlin/com/cloudstream/custom/${pkgSlug}/${folder}Plugin.kt`,
          content: bundle.kotlinPlugin,
        }
      );
    }
  }

  return {
    files,
    urls,
    effectiveConfig,
    changedModules,
    unchangedModules,
    syncHash,
    ...(includeKotlinProviders ? { moduleHashes } : {}),
  };
}

