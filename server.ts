import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
import { analyzeHtmlDocument } from './src/lib/extractor.ts';
import { isPrivateIp, validatePublicUrl } from './src/lib/ssrf.ts';
import { SAMPLE_SITE_FIXTURES } from './src/lib/sampleFixtures.ts';
import { buildCloudStreamDeepLink } from './src/lib/cloudstream.ts';
import {
  DEFAULT_GITHUB_REPO_NAME,
  prepareGitHubSyncFiles,
  validateGitHubRepoName,
} from './src/lib/githubSync.ts';
import {
  SESSION_COOKIE_NAME,
  STATE_COOKIE_NAME,
  consumeOAuthState,
  createOAuthState,
  deleteSession,
  getRedirectUri,
  getSession,
  isAllowedRequestOrigin,
  renderOAuthCallbackHtml,
  saveSession,
} from './server/oauthHelpers.ts';
import type {
  CloudStreamPluginEntry,
  CloudStreamRepoJson,
  CloudStreamSourcesJson,
  ExtractedSiteProfile,
  ExtractionErrorItem,
  GitHubSyncResult,
  GitHubUserInfo,
  RepoConfig,
} from './src/types/cloudstream.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_BATCH_URLS = 15;
const MAX_REDIRECTS = 3;
const MAX_HOSTED_REPOS = 60;

interface HostedBundle {
  id: string;
  repoJson: CloudStreamRepoJson;
  pluginsJson: CloudStreamPluginEntry[];
  sourcesJson: CloudStreamSourcesJson;
  createdAt: string;
}

const hostedStore = new Map<string, HostedBundle>();

function saveHostedBundle(bundle: HostedBundle): void {
  if (hostedStore.size >= MAX_HOSTED_REPOS) {
    const oldestKey = hostedStore.keys().next().value;
    if (oldestKey) hostedStore.delete(oldestKey);
  }
  hostedStore.set(bundle.id, bundle);
}

async function assertResolvedPublicHost(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error('域名 DNS 解析失败');
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new Error('目标域名解析到了受限的内网或保留 IP 地址');
    }
  }
}

async function safeFetchHtml(rawUrl: string, timeoutMs = 10000): Promise<{
  finalUrl: string;
  html: string;
}> {
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const validation = validatePublicUrl(currentUrl);
    if (!validation.ok || !validation.url) {
      throw new Error(validation.error || '无效的网址');
    }

    await assertResolvedPublicHost(validation.url);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(validation.url.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          throw new Error(`HTTP ${response.status} 重定向缺少 Location 响应头`);
        }
        currentUrl = new URL(location, validation.url).toString();
        continue;
      }

      if (!response.ok) {
        throw new Error(`目标网站返回状态码 HTTP ${response.status}`);
      }

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (
        contentType &&
        !contentType.includes('text/html') &&
        !contentType.includes('application/xhtml') &&
        !contentType.includes('text/plain') &&
        !contentType.includes('application/xml')
      ) {
        throw new Error(`响应类型非 HTML 网页 (${contentType.split(';')[0]})`);
      }

      const reader = response.body?.getReader();
      if (!reader) {
        const text = await response.text();
        return { finalUrl: validation.url.toString(), html: text.slice(0, MAX_HTML_BYTES) };
      }

      const chunks: Uint8Array[] = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          received += value.byteLength;
          if (received > MAX_HTML_BYTES) {
            await reader.cancel();
            break;
          }
          chunks.push(value);
        }
      }

      const html = Buffer.concat(chunks).toString('utf-8');
      return { finalUrl: validation.url.toString(), html };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error('请求目标网站超时（10秒），可尝试“源码提取”模式');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error('重定向次数过多');
}

function getExternalBaseUrl(req: express.Request): string {
  const configuredAppUrl = process.env.APP_URL?.trim();
  if (configuredAppUrl && /^https?:\/\//i.test(configuredAppUrl)) {
    return configuredAppUrl.replace(/\/+$/, '');
  }
  const proto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim() || req.protocol;
  const host = req.get('host') || 'localhost:3000';
  return `${proto}://${host}`;
}

const CAPACITOR_ALLOWED_ORIGINS = new Set([
  'https://localhost',
  'http://localhost',
  'capacitor://localhost',
]);

const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_OAUTH_SCOPE = 'public_repo workflow';

const BASE_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/',
};

const STATE_COOKIE_BASE = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/auth/callback',
};

function githubHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'CloudStream-Source-Forge',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForGitHubBranchReady(
  accessToken: string,
  owner: string,
  repoName: string,
  branch: string
): Promise<void> {
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repoName
  )}/git/ref/heads/${encodeURIComponent(branch)}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const resp = await fetch(url, { headers: githubHeaders(accessToken) });
    if (resp.ok) return;
    await sleep(500);
  }
}

async function upsertGitHubFile(params: {
  accessToken: string;
  owner: string;
  repoName: string;
  branch: string;
  filePath: string;
  content: string;
  message: string;
}): Promise<void> {
  const { accessToken, owner, repoName, branch, filePath, content, message } = params;
  const encodedPath = filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const endpoint = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repoName
  )}/contents/${encodedPath}`;
  const base64Content = Buffer.from(content, 'utf8').toString('base64');

  for (let attempt = 0; attempt < 2; attempt++) {
    let existingSha: string | undefined;
    const getResp = await fetch(`${endpoint}?ref=${encodeURIComponent(branch)}`, {
      headers: githubHeaders(accessToken),
    });

    if (getResp.ok) {
      const existingData = (await getResp.json()) as { sha?: string };
      existingSha = existingData.sha;
    } else if (getResp.status !== 404) {
      const errBody = await getResp.text().catch(() => '');
      throw new Error(`读取文件 ${filePath} 失败 (HTTP ${getResp.status}) ${errBody.slice(0, 120)}`);
    }

    const putResp = await fetch(endpoint, {
      method: 'PUT',
      headers: {
        ...githubHeaders(accessToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message,
        content: base64Content,
        branch,
        ...(existingSha ? { sha: existingSha } : {}),
      }),
    });

    if (putResp.ok) return;
    if (putResp.status === 409 && attempt === 0) {
      await sleep(300);
      continue;
    }

    const errJson = (await putResp.json().catch(() => ({}))) as { message?: string };
    if (
      putResp.status === 403 &&
      (filePath.startsWith('.github/workflows/') ||
        /workflow/i.test(errJson.message || ''))
    ) {
      throw new Error(
        '当前 GitHub 授权缺少 workflow 权限，无法自动写入 .cs3 编译工作流。请点击右上角“断开”，再重新“连接 GitHub 账号”授权即可。'
      );
    }
    throw new Error(
      `同步文件 ${filePath} 失败 (HTTP ${putResp.status})${
        errJson.message ? `：${errJson.message}` : ''
      }`
    );
  }
}

async function createServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '3mb' }));
  app.use(cookieParser());

  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && CAPACITOR_ALLOWED_ORIGINS.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/app-icon', (req, res) => {
    const candidates = [
      path.resolve(__dirname, 'src/assets/images/app_icon_1797714643274.jpg'),
      path.resolve(__dirname, 'dist/src/assets/images/app_icon_1797714643274.jpg'),
    ];
    const iconFile = candidates.find((p) => fs.existsSync(p));
    if (!iconFile) {
      res.status(404).json({ error: '应用图标文件不存在' });
      return;
    }
    if (req.query['download'] === '1' || req.query['download'] === 'true') {
      res.download(iconFile, 'cloudstream-forge-icon.jpg');
      return;
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(iconFile);
  });

  // --- GitHub OAuth 2.0 & Auto-Sync Routes ---
  app.get('/api/auth/status', (req, res) => {
    const configured = Boolean(
      process.env['GITHUB_CLIENT_ID']?.trim() && process.env['GITHUB_CLIENT_SECRET']?.trim()
    );
    const sid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
    const session = getSession(sid);
    res.json({
      configured,
      connected: Boolean(session),
      user: session?.user,
      callbackUrl: getRedirectUri('/auth/callback'),
    });
  });

  app.get('/api/auth/url', (_req, res) => {
    const clientId = process.env['GITHUB_CLIENT_ID']?.trim();
    const clientSecret = process.env['GITHUB_CLIENT_SECRET']?.trim();
    if (!clientId || !clientSecret) {
      res.status(500).json({
        configured: false,
        error: '尚未配置 GITHUB_CLIENT_ID 或 GITHUB_CLIENT_SECRET，请先在 Settings > Secrets 中添加。',
      });
      return;
    }

    const { state, nonce } = createOAuthState();
    res.cookie(STATE_COOKIE_NAME, nonce, {
      ...STATE_COOKIE_BASE,
      maxAge: 10 * 60 * 1000,
    });

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: getRedirectUri('/auth/callback'),
      scope: GITHUB_OAUTH_SCOPE,
      state,
    });
    res.json({ url: `${GITHUB_AUTHORIZE_URL}?${params.toString()}` });
  });

  app.get(['/auth/callback', '/auth/callback/'], async (req, res) => {
    const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
    const errorDescription =
      typeof req.query['error_description'] === 'string'
        ? req.query['error_description']
        : undefined;
    const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
    const stateNonce = req.cookies?.[STATE_COOKIE_NAME] as string | undefined;

    res.clearCookie(STATE_COOKIE_NAME, STATE_COOKIE_BASE);

    if (error || !code || !consumeOAuthState(state, stateNonce)) {
      res
        .status(400)
        .type('html')
        .send(
          renderOAuthCallbackHtml(
            false,
            errorDescription || error || '无效或已过期的 OAuth 授权状态，请重新连接'
          )
        );
      return;
    }

    try {
      const tokenResp = await fetch(GITHUB_TOKEN_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: process.env['GITHUB_CLIENT_ID']?.trim() || '',
          client_secret: process.env['GITHUB_CLIENT_SECRET']?.trim() || '',
          code,
          redirect_uri: getRedirectUri('/auth/callback'),
        }),
      });

      const tokenData = (await tokenResp.json()) as {
        access_token?: string;
        error?: string;
        error_description?: string;
      };
      if (!tokenResp.ok || !tokenData.access_token) {
        throw new Error(tokenData.error_description || tokenData.error || 'GitHub 令牌交换失败');
      }

      const userResp = await fetch(`${GITHUB_API_BASE}/user`, {
        headers: githubHeaders(tokenData.access_token),
      });
      if (!userResp.ok) {
        throw new Error(`无法读取 GitHub 账号信息 (HTTP ${userResp.status})`);
      }

      const rawUser = (await userResp.json()) as {
        login?: string;
        name?: string | null;
        avatar_url?: string;
        html_url?: string;
      };
      if (!rawUser.login) {
        throw new Error('GitHub 返回的用户数据缺少用户名');
      }

      const userInfo: GitHubUserInfo = {
        login: rawUser.login,
        name: rawUser.name ?? null,
        avatarUrl: rawUser.avatar_url || '',
        htmlUrl: rawUser.html_url || `https://github.com/${encodeURIComponent(rawUser.login)}`,
      };

      const sessionId = crypto.randomBytes(32).toString('hex');
      saveSession(sessionId, tokenData.access_token, userInfo);
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...BASE_COOKIE_OPTIONS,
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
      res.type('html').send(renderOAuthCallbackHtml(true));
    } catch (err) {
      console.error('GitHub OAuth callback error:', err);
      res
        .status(500)
        .type('html')
        .send(renderOAuthCallbackHtml(false, 'GitHub 授权回调处理失败，请稍后重试'));
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: '非法请求来源' });
      return;
    }
    const sid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
    deleteSession(sid);
    res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
    res.json({ ok: true });
  });

  app.post('/api/github/sync', async (req, res) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: '非法请求来源，已拒绝同步操作' });
      return;
    }

    const sid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
    const session = getSession(sid);
    if (!session) {
      res.status(401).json({ error: '请先点击“连接 GitHub 账号”完成授权后再同步' });
      return;
    }

    const rawRepoName =
      typeof req.body?.repoName === 'string' ? req.body.repoName : DEFAULT_GITHUB_REPO_NAME;
    const repoCheck = validateGitHubRepoName(rawRepoName);
    if (!repoCheck.ok || !repoCheck.repoName) {
      res.status(400).json({ error: repoCheck.error || '仓库名称格式不正确' });
      return;
    }

    const sites = Array.isArray(req.body?.sites)
      ? (req.body.sites as ExtractedSiteProfile[]).slice(0, 50)
      : [];
    const enabledSites = sites.filter((s) => s && s.enabled);
    if (enabledSites.length === 0) {
      res.status(400).json({ error: '请先提取并启用至少一个视频站点后再同步到 GitHub' });
      return;
    }

    const rawConfig = (req.body?.config || {}) as Partial<RepoConfig>;
    const config: RepoConfig = {
      name:
        typeof rawConfig.name === 'string' && rawConfig.name.trim()
          ? rawConfig.name.trim().slice(0, 80)
          : '我的云流自建影视仓库',
      description:
        typeof rawConfig.description === 'string'
          ? rawConfig.description.trim().slice(0, 240)
          : '由云流源工坊自动同步的 CloudStream 公开仓库',
      author:
        typeof rawConfig.author === 'string' && rawConfig.author.trim()
          ? rawConfig.author.trim().slice(0, 60)
          : session.user.login,
      repositoryUrl: typeof rawConfig.repositoryUrl === 'string' ? rawConfig.repositoryUrl : '',
      baseRawUrl: typeof rawConfig.baseRawUrl === 'string' ? rawConfig.baseRawUrl : '',
      manifestVersion: 1,
      apiVersion: 1,
    };

    const includeKotlinProviders = req.body?.includeKotlinProviders !== false;
    const repoName = repoCheck.repoName;
    const owner = session.user.login;
    const accessToken = session.accessToken;

    try {
      let branch = 'main';
      let createdNewRepo = false;

      const repoCheckResp = await fetch(
        `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`,
        { headers: githubHeaders(accessToken) }
      );

      if (repoCheckResp.status === 401) {
        deleteSession(sid);
        res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
        res.status(401).json({ error: 'GitHub 授权已失效，请重新连接 GitHub 账号' });
        return;
      }

      if (repoCheckResp.ok) {
        const existingRepo = (await repoCheckResp.json()) as {
          private?: boolean;
          default_branch?: string;
        };
        if (existingRepo.private) {
          res.status(400).json({
            error: `仓库 "${repoName}" 已存在且为私有仓库，CloudStream 无法直接读取私有仓库的 JSON。请更换一个新的公开仓库名称，或在 GitHub 改为 Public。`,
          });
          return;
        }
        branch = existingRepo.default_branch || 'main';
      } else if (repoCheckResp.status === 404) {
        const createResp = await fetch(`${GITHUB_API_BASE}/user/repos`, {
          method: 'POST',
          headers: {
            ...githubHeaders(accessToken),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            name: repoName,
            description: config.description || 'CloudStream custom video source repository',
            private: false,
            auto_init: true,
          }),
        });

        if (createResp.status === 401) {
          deleteSession(sid);
          res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
          res.status(401).json({ error: 'GitHub 授权已失效，请重新连接 GitHub 账号' });
          return;
        }

        if (!createResp.ok) {
          const errData = (await createResp.json().catch(() => ({}))) as { message?: string };
          throw new Error(
            `自动创建公开仓库失败 (HTTP ${createResp.status})${
              errData.message ? `：${errData.message}` : ''
            }`
          );
        }

        const createdRepo = (await createResp.json()) as { default_branch?: string };
        branch = createdRepo.default_branch || 'main';
        createdNewRepo = true;
        await waitForGitHubBranchReady(accessToken, owner, repoName, branch);
      } else {
        const errData = (await repoCheckResp.json().catch(() => ({}))) as { message?: string };
        throw new Error(
          `检查 GitHub 仓库失败 (HTTP ${repoCheckResp.status})${
            errData.message ? `：${errData.message}` : ''
          }`
        );
      }

      const prepared = prepareGitHubSyncFiles({
        owner,
        repoName,
        branch,
        config,
        sites: enabledSites,
        includeKotlinProviders,
      });

      const syncedFiles: string[] = [];
      const commitTime = new Date().toISOString();
      for (const file of prepared.files) {
        await upsertGitHubFile({
          accessToken,
          owner,
          repoName,
          branch,
          filePath: file.path,
          content: file.content,
          message: `Sync ${file.path} via CloudStream Source Forge (${commitTime})`,
        });
        syncedFiles.push(file.path);
      }

      const result: GitHubSyncResult = {
        owner,
        repoName,
        branch,
        createdNewRepo,
        repoUrl: prepared.urls.repoUrl,
        actionsUrl: prepared.urls.actionsUrl,
        repoJsonUrl: prepared.urls.repoJsonUrl,
        pluginsJsonUrl: prepared.urls.pluginsJsonUrl,
        sourcesJsonUrl: prepared.urls.sourcesJsonUrl,
        deepLink: prepared.urls.deepLink,
        syncedFiles,
        syncedAt: commitTime,
      };

      res.json(result);
    } catch (err) {
      console.error('GitHub sync error:', err);
      const message = err instanceof Error ? err.message : '同步到 GitHub 失败，请稍后重试';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/fetch-html', async (req, res) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!rawUrl) {
      res.status(400).json({ error: '请输入要读取源码的视频网站地址' });
      return;
    }

    const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    const sampleMatch = SAMPLE_SITE_FIXTURES.find(
      (fixture) => fixture.url.replace(/\/+$/, '') === normalized.replace(/\/+$/, '')
    );
    if (sampleMatch) {
      res.json({
        finalUrl: sampleMatch.url,
        html: sampleMatch.html,
        isAntiBotChallenge: false,
      });
      return;
    }

    const check = validatePublicUrl(normalized);
    if (!check.ok || !check.url) {
      res.status(400).json({ error: check.error || '网址格式校验未通过' });
      return;
    }

    try {
      const { finalUrl, html } = await safeFetchHtml(check.url.toString(), 10000);
      const isAntiBotChallenge =
        /cf-browser-verification|just a moment|cloudflare|\/TSPD\/|bobcmn|__cf_chl_|akamai|_abck|incapsula/i.test(
          html
        );
      res.json({ finalUrl, html, isAntiBotChallenge });
    } catch (err) {
      const message = err instanceof Error ? err.message : '抓取目标网页源码失败';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/extract', async (req, res) => {
    const rawUrls = req.body?.urls;
    const includeDetailProbe = Boolean(req.body?.includeDetailProbe);

    if (!Array.isArray(rawUrls) || rawUrls.length === 0) {
      res.status(400).json({ error: '请提供至少一个有效的视频网站地址' });
      return;
    }

    const targets = rawUrls
      .filter((u): u is string => typeof u === 'string')
      .map((u) => u.trim())
      .filter(Boolean)
      .slice(0, MAX_BATCH_URLS);

    if (targets.length === 0) {
      res.status(400).json({ error: '未检测到有效网址' });
      return;
    }

    const sites: ExtractedSiteProfile[] = [];
    const errors: ExtractionErrorItem[] = [];

    for (const target of targets) {
      const normalized = /^https?:\/\//i.test(target) ? target : `https://${target}`;

      // Check built-in sample fixtures first so demo extraction runs deterministically through the exact same parser
      const sampleMatch = SAMPLE_SITE_FIXTURES.find(
        (fixture) => fixture.url.replace(/\/+$/, '') === normalized.replace(/\/+$/, '')
      );
      if (sampleMatch) {
        const profile = analyzeHtmlDocument(sampleMatch.html, sampleMatch.url, {
          sourceMode: 'sample',
          detailHtml: includeDetailProbe ? sampleMatch.detailHtml : undefined,
        });
        sites.push(profile);
        continue;
      }

      const check = validatePublicUrl(normalized);
      if (!check.ok || !check.url) {
        errors.push({ url: target, error: check.error || '网址格式校验未通过' });
        continue;
      }

      try {
        const { finalUrl, html } = await safeFetchHtml(check.url.toString(), 10000);
        let detailHtml: string | undefined;

        const initialProfile = analyzeHtmlDocument(html, finalUrl, { sourceMode: 'live' });
        if (includeDetailProbe && initialProfile.sampleItems.length > 0) {
          const firstItemUrl = initialProfile.sampleItems[0].url;
          try {
            const parsedItem = new URL(firstItemUrl);
            if (parsedItem.origin === new URL(finalUrl).origin) {
              const detailRes = await safeFetchHtml(firstItemUrl, 6000);
              detailHtml = detailRes.html;
            }
          } catch {
            // Detail probe is best-effort; ignore failures
          }
        }

        const finalProfile = detailHtml
          ? analyzeHtmlDocument(html, finalUrl, { sourceMode: 'live', detailHtml })
          : initialProfile;

        sites.push(finalProfile);
      } catch (err) {
        const message = err instanceof Error ? err.message : '抓取目标网页失败';
        errors.push({ url: target, error: message });
      }
    }

    res.json({ sites, errors });
  });

  app.post('/api/extract-html', (req, res) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const html = typeof req.body?.html === 'string' ? req.body.html : '';

    if (!rawUrl) {
      res.status(400).json({ error: '请输入该源码对应的网站域名或首页地址' });
      return;
    }
    if (!html.trim()) {
      res.status(400).json({ error: '请粘贴网页 HTML 源码后再提取' });
      return;
    }
    if (html.length > MAX_HTML_BYTES) {
      res.status(413).json({ error: 'HTML 内容超过 2MB 大小限制' });
      return;
    }

    const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    const check = validatePublicUrl(normalized);
    if (!check.ok || !check.url) {
      res.status(400).json({ error: check.error || '网站地址格式不正确' });
      return;
    }

    try {
      const profile = analyzeHtmlDocument(html, check.url.toString(), { sourceMode: 'html' });
      res.json({ site: profile });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '解析 HTML 失败';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/hosted', (req, res) => {
    const repoJson = req.body?.repoJson as CloudStreamRepoJson | undefined;
    const pluginsJson = req.body?.pluginsJson as CloudStreamPluginEntry[] | undefined;
    const sourcesJson = req.body?.sourcesJson as CloudStreamSourcesJson | undefined;

    if (!repoJson || typeof repoJson.name !== 'string' || !Array.isArray(pluginsJson)) {
      res.status(400).json({ error: '仓库配置不完整，无法生成在线托管链接' });
      return;
    }
    if (pluginsJson.length === 0) {
      res.status(400).json({ error: '请至少包含一个已启用的视频站点后再发布托管链接' });
      return;
    }

    const id = crypto.randomBytes(6).toString('hex');
    const baseUrl = getExternalBaseUrl(req);
    const repoJsonUrl = `${baseUrl}/api/hosted/${id}/repo.json`;
    const pluginsJsonUrl = `${baseUrl}/api/hosted/${id}/plugins.json`;
    const sourcesJsonUrl = `${baseUrl}/api/hosted/${id}/sources.json`;

    const hostedRepo: CloudStreamRepoJson = {
      name: repoJson.name.slice(0, 80),
      description: (repoJson.description || '').slice(0, 240),
      manifestVersion: 1,
      pluginLists: [pluginsJsonUrl],
    };

    const createdAt = new Date().toISOString();
    saveHostedBundle({
      id,
      repoJson: hostedRepo,
      pluginsJson,
      sourcesJson: sourcesJson || {
        schemaVersion: 1,
        generatedAt: createdAt,
        repository: {
          name: hostedRepo.name,
          description: hostedRepo.description,
          author: pluginsJson[0]?.authors?.[0] || 'StreamForge',
        },
        sources: [],
      },
      createdAt,
    });

    res.json({
      id,
      repoJsonUrl,
      pluginsJsonUrl,
      sourcesJsonUrl,
      deepLink: buildCloudStreamDeepLink(repoJsonUrl),
      createdAt,
    });
  });

  app.get('/api/hosted/:id/repo.json', (req, res) => {
    const bundle = hostedStore.get(req.params.id);
    if (!bundle) {
      res.status(404).json({ error: '未找到对应的托管仓库，可能服务已重启，请重新生成' });
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(JSON.stringify(bundle.repoJson, null, 2));
  });

  app.get('/api/hosted/:id/plugins.json', (req, res) => {
    const bundle = hostedStore.get(req.params.id);
    if (!bundle) {
      res.status(404).json({ error: '未找到对应的 plugins.json' });
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(JSON.stringify(bundle.pluginsJson, null, 2));
  });

  app.get('/api/hosted/:id/sources.json', (req, res) => {
    const bundle = hostedStore.get(req.params.id);
    if (!bundle) {
      res.status(404).json({ error: '未找到对应的 sources.json' });
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(JSON.stringify(bundle.sourcesJson, null, 2));
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
