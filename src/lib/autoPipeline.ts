import type {
  AutoPipelineBrainProfile,
  AutoPipelineSnapshot,
  AutoPipelineStepId,
  AutoPipelineStepState,
  AutoPipelineStepStatus,
  ExtractedSiteProfile,
  PlaybackVerificationSummary,
  SiteMemoryRecord,
  VerifiedStreamRoute,
} from '../types/cloudstream';
import {
  extractHtmlLocally,
  extractUrlsSmart,
  sniffSearchDirectoriesSmart,
  testSiteSearchSmart,
  validateClientHttpUrl,
  verifySitePlaybackSmart,
  type OptionalExtractHeaders,
  type SmartVerifyPlaybackResult,
} from './clientExtract';
import { parseSearchResponse } from './searchEngine';
import {
  isLikelyAdOrPreviewStreamUrl,
  rankAndFilterExtractedStreams,
  resolveBestBrowserStreamHeaders,
} from './autoDecrypt';
import {
  applyMemoryRecipeToSite,
  buildMemoryRecordFromSite,
  findMatchingSiteMemory,
  hydrateSiteProfileFromMemory,
  isSitePlayableVerified,
} from './siteMemory';
import {
  applyTransferLearningRecipe,
  buildWebViewSearchCandidates,
  extractSiteDna,
  findSimilarSiteMemory,
  getHostTransportPolicy,
  recordHostHttpFailure,
  recordHostHttpSuccess,
} from './smartBrain';
import {
  fetchNativePageHtml,
  isNativePageHtmlAvailable,
  stripEphemeralAntiBotCookies,
  type CapturedBrowserStream,
  type NativePageHtmlResult,
} from './nativeBrowser';

export interface AutoPipelineDeps {
  extractUrls: typeof extractUrlsSmart;
  extractHtml: typeof extractHtmlLocally;
  sniffSearch: typeof sniffSearchDirectoriesSmart;
  testSearch: typeof testSiteSearchSmart;
  verifyPlayback: typeof verifySitePlaybackSmart;
  fetchNativeHtml?: (url: string) => Promise<NativePageHtmlResult | null>;
}

const DEFAULT_DEPS: AutoPipelineDeps = {
  extractUrls: extractUrlsSmart,
  extractHtml: extractHtmlLocally,
  sniffSearch: sniffSearchDirectoriesSmart,
  testSearch: testSiteSearchSmart,
  verifyPlayback: verifySitePlaybackSmart,
  fetchNativeHtml: (url: string) =>
    isNativePageHtmlAvailable()
      ? fetchNativePageHtml({ url, ua: 'mobile', timeoutMs: 11000 })
      : Promise.resolve(null),
};

export interface RunAutoPipelineParams {
  targetUrl: string;
  query?: string;
  memoryRecords: SiteMemoryRecord[];
  requestHeaders?: OptionalExtractHeaders;
  /** 'turbo-single' enables parallel HTTP+WebView racing & auto-popup hint; 'silent-batch' runs quietly in background */
  mode?: 'turbo-single' | 'silent-batch';
  /** Force Chromium WebView first for Stage 2 & playback on tough Cloudflare/TLS-blocked domains */
  preferWebView?: boolean;
  /** Optional pre-extracted site when resuming directly at search/decrypt stage */
  resumeSite?: ExtractedSiteProfile;
  /** Optional HTML captured by user in built-in browser after solving interactive challenge */
  humanCapturedHtml?: string;
  humanCapturedUrl?: string;
  humanCapturedTitle?: string;
  humanCapturedUserAgent?: string;
  humanCapturedStreams?: CapturedBrowserStream[];
  /** Skip straight to playback decryption when resuming after human playback verification */
  resumeStage?: 'extract' | 'decrypt';
  resumeDetailUrl?: string;
  signal?: AbortSignal;
  onProgress?: (snapshot: AutoPipelineSnapshot) => void;
  onSiteReady?: (site: ExtractedSiteProfile) => void;
  onMemorize?: (site: ExtractedSiteProfile, record: SiteMemoryRecord) => void;
  deps?: Partial<AutoPipelineDeps>;
}

const CHALLENGE_ERROR_RE =
  /反爬|人机验证|cloudflare|turnstile|captcha|403|503|challenge|attention required|just a moment|cors|跨域|tls|ssl|handshake|packet header|connection reset|econnreset|socket|eof|protocol|cert|超时|timeout|failed to fetch|network/i;

function createInitialSteps(): AutoPipelineStepState[] {
  return [
    { id: 'memory', label: '1. 记忆库与基因检索', status: 'pending', detail: '等待检索精确记忆与跨站相似模板' },
    { id: 'extract', label: '2. 竞速抓站与结构画像', status: 'pending', detail: '等待多通道竞速获取页面结构与 DNA 画像' },
    { id: 'search', label: '3. 智能目录嗅探与实测', status: 'pending', detail: '等待自适应选择最佳通道实测搜索目录' },
    { id: 'decrypt', label: '4. 多策略解密与内核捕流', status: 'pending', detail: '等待动态决策解密视频直链并校验真实分片' },
    { id: 'memorize', label: '5. 自动沉淀记忆库', status: 'pending', detail: '验证可播后自动保存完整方案组合供复用' },
  ];
}

function isAbortError(signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted);
}

function pickAutoQuery(site: ExtractedSiteProfile, userQuery?: string): string {
  const trimmed = (userQuery || '').trim();
  if (trimmed) return trimmed;
  const firstTitle = (site.sampleItems[0]?.title || '').trim();
  if (firstTitle) {
    const codeMatch = firstTitle.match(/\b([A-Z]{2,6}-?\d{2,7})\b/i);
    if (codeMatch?.[1]) return codeMatch[1];
    const compact = firstTitle.replace(/[【】\[\]()（）《》]/g, ' ').trim();
    const firstSegment = compact.split(/\s+/)[0] || compact;
    return firstSegment.slice(0, 14);
  }
  return '';
}

function mergeSuggestedPatchIntoSite(
  site: ExtractedSiteProfile,
  pv: PlaybackVerificationSummary
): ExtractedSiteProfile {
  const patch = pv.suggestedSitePatch;
  if (!patch) return site;
  const cleanCookie = stripEphemeralAntiBotCookies(patch.autoCookie);
  const mergedIframeHosts = Array.from(
    new Set([...(site.streamHints?.iframeHosts || []), ...(patch.streamHints?.iframeHosts || [])])
  ).slice(0, 12);

  return {
    ...site,
    dynamicPlayer: patch.dynamicPlayer || site.dynamicPlayer,
    requiresWebView:
      patch.requiresWebView !== undefined ? patch.requiresWebView : site.requiresWebView,
    searchConfig: cleanCookie
      ? {
          method: site.searchConfig?.method || 'GET',
          responseType: site.searchConfig?.responseType || 'html',
          verified: Boolean(site.searchConfig?.verified),
          ...site.searchConfig,
          autoCookie: cleanCookie,
        }
      : site.searchConfig,
    streamHints: {
      hasM3u8: Boolean(site.streamHints?.hasM3u8 || patch.streamHints?.hasM3u8),
      hasMp4: Boolean(site.streamHints?.hasMp4 || patch.streamHints?.hasMp4),
      iframeHosts: mergedIframeHosts,
      playerPattern: patch.streamHints?.playerPattern || site.streamHints?.playerPattern || '',
    },
  };
}

function buildVerificationFromCapturedStreams(
  streams: CapturedBrowserStream[],
  pageUrl: string,
  title: string,
  userAgent?: string
): PlaybackVerificationSummary | null {
  const byUrl = new Map<string, CapturedBrowserStream>();
  for (const s of streams) {
    const cleanUrl = (s.url || '').trim();
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl) || byUrl.has(cleanUrl)) continue;
    byUrl.set(cleanUrl, { ...s, url: cleanUrl });
  }
  const ordered = rankAndFilterExtractedStreams(Array.from(byUrl.keys()), pageUrl);
  const routes: VerifiedStreamRoute[] = [];
  for (const u of ordered) {
    const s = byUrl.get(u);
    if (!s) continue;
    const adSuspect = isLikelyAdOrPreviewStreamUrl(u);
    if (adSuspect && ordered.some((cand) => !isLikelyAdOrPreviewStreamUrl(cand))) continue;
    const headers = resolveBestBrowserStreamHeaders(s, pageUrl, userAgent);
    routes.push({
      serverLabel: `浏览器抓流 ${routes.length + 1}`,
      streamUrl: u,
      streamType: s.streamType || 'hls',
      decryptionChain: ['内置浏览器实时抓流'],
      capturedHeaders: headers,
      playable: !adSuspect,
      isAdSuspect: adSuspect || undefined,
      statusText: adSuspect ? '疑似广告/直播窗流（已过滤）' : '内置浏览器捕获（待测速校验）',
      source: 'browser-sniff',
    });
  }
  if (routes.length === 0) return null;
  const playableRoutes = routes.filter((r) => r.playable && !r.isAdSuspect);
  const best = playableRoutes[0] || routes[0];
  return {
    verifiedAt: new Date().toISOString(),
    status: playableRoutes.length > 0 ? 'playable' : 'partial',
    testedTitle: title,
    testedDetailUrl: pageUrl,
    playableCount: playableRoutes.length,
    totalRoutesTested: routes.length,
    bestStreamUrl: best.streamUrl,
    bestStreamType: best.streamType,
    bestHeaders: best.capturedHeaders,
    decryptionMethods: ['browser-network-sniff'],
    usedBrowserSniff: true,
    summaryText:
      playableRoutes.length > 0
        ? `内置浏览器实时捕获 ${playableRoutes.length} 条候选播放流`
        : '仅捕获到疑似广告/直播窗流，请继续播放正片后再回填',
    routes,
  };
}

interface ExtractRaceResult {
  site?: ExtractedSiteProfile;
  rawHtml?: string;
  channel: 'http' | 'webview' | 'none';
  httpError?: string;
  interactiveChallenge?: boolean;
}

/**
 * Races Fast-HTTP extraction against Chromium WebView DOM capture simultaneously so
 * the faster healthy channel wins in ~1-2s instead of waiting 10s+ for TLS/403 timeouts.
 */
async function raceExtractChannels(params: {
  url: string;
  deps: AutoPipelineDeps;
  requestHeaders?: OptionalExtractHeaders;
  webviewOnly: boolean;
}): Promise<ExtractRaceResult> {
  const { url, deps, requestHeaders, webviewOnly } = params;

  const runWebView = async (): Promise<ExtractRaceResult> => {
    if (!deps.fetchNativeHtml) return { channel: 'none' };
    try {
      const hl = await deps.fetchNativeHtml(url);
      if (hl?.ok && hl.html && hl.html.trim().length > 80) {
        const parsed = deps.extractHtml(hl.url || url, hl.html);
        return {
          site: { ...parsed, extractionStrategy: 'WebView Chromium 极速渲染提取' },
          rawHtml: hl.html,
          channel: 'webview',
        };
      }
      if (hl?.interactiveChallenge) {
        return {
          channel: 'none',
          interactiveChallenge: true,
          httpError: '检测到 Cloudflare 交互式人机勾选验证',
        };
      }
      return { channel: 'none', httpError: hl?.error };
    } catch (err) {
      return {
        channel: 'none',
        httpError: err instanceof Error ? err.message : 'WebView 抓取异常',
      };
    }
  };

  if (webviewOnly && deps.fetchNativeHtml) {
    const wvRes = await runWebView();
    if (wvRes.site || wvRes.interactiveChallenge) {
      return wvRes;
    }
    // If webview didn't return anything (e.g. non-native env), fall through to HTTP
  }

  const runHttp = async (): Promise<ExtractRaceResult> => {
    try {
      const batch = await deps.extractUrls([url], true, requestHeaders);
      if (batch.sites.length > 0) {
        return { site: batch.sites[0], channel: 'http' };
      }
      return {
        channel: 'none',
        httpError: batch.errors[0]?.error || '未能抓取目标站点页面',
      };
    } catch (err) {
      return {
        channel: 'none',
        httpError: err instanceof Error ? err.message : '抓取目标网站异常',
      };
    }
  };

  // When native WebView is not available (e.g., Web preview or mock without fetchNativeHtml), just run HTTP
  if (!deps.fetchNativeHtml) {
    return runHttp();
  }

  // Parallel Speculative Race: whichever returns a valid site FIRST wins immediately!
  return new Promise<ExtractRaceResult>((resolve) => {
    let settled = false;
    let remaining = 2;
    let lastHttpError: string | undefined;
    let sawInteractiveChallenge = false;

    const finishIfWinner = (res: ExtractRaceResult, isFromHttp: boolean) => {
      if (res.site) {
        if (isFromHttp) {
          recordHostHttpSuccess(url);
        } else if (lastHttpError && CHALLENGE_ERROR_RE.test(lastHttpError)) {
          recordHostHttpFailure(url, lastHttpError);
        }
        if (!settled) {
          settled = true;
          resolve({
            ...res,
            ...(lastHttpError ? { httpError: lastHttpError } : {}),
          });
        }
        return;
      }

      if (isFromHttp && res.httpError) {
        lastHttpError = res.httpError;
        if (CHALLENGE_ERROR_RE.test(res.httpError)) {
          recordHostHttpFailure(url, res.httpError);
        }
      }
      if (res.interactiveChallenge) {
        sawInteractiveChallenge = true;
      }

      remaining -= 1;
      if (remaining <= 0 && !settled) {
        settled = true;
        resolve({
          channel: 'none',
          httpError: lastHttpError || res.httpError || '未能抓取目标站点页面',
          interactiveChallenge: sawInteractiveChallenge,
        });
      }
    };

    void runHttp().then((res) => finishIfWinner(res, true));
    void runWebView().then((res) => finishIfWinner(res, false));
  });
}

export async function runFullSiteAutoPipeline(
  params: RunAutoPipelineParams
): Promise<AutoPipelineSnapshot> {
  const deps: AutoPipelineDeps = { ...DEFAULT_DEPS, ...(params.deps || {}) };
  const startedAt = Date.now();
  const steps = createInitialSteps();
  const logs: string[] = [];
  const mode = params.mode || 'turbo-single';

  const check = validateClientHttpUrl(params.targetUrl);
  const normalizedUrl = check.ok && check.url ? check.url.toString() : params.targetUrl.trim();

  const initialHostPolicy = getHostTransportPolicy(normalizedUrl);
  const brainProfile: AutoPipelineBrainProfile = {
    cmsFamily: '探测中',
    transportPolicy: params.preferWebView ? 'webview-first' : initialHostPolicy.policy,
    decisions: [],
  };

  const snapshot: AutoPipelineSnapshot = {
    status: 'running',
    targetUrl: normalizedUrl,
    query: (params.query || '').trim(),
    steps,
    brainProfile,
    logs,
    startedAt,
  };

  const emit = () => {
    params.onProgress?.({
      ...snapshot,
      steps: snapshot.steps.map((s) => ({ ...s })),
      brainProfile: snapshot.brainProfile
        ? {
            ...snapshot.brainProfile,
            decisions: [...snapshot.brainProfile.decisions],
          }
        : undefined,
      logs: [...snapshot.logs],
    });
  };

  const addDecision = (text: string) => {
    brainProfile.decisions.push(text);
    snapshot.logs.push(`[大脑决策] ${text}`);
    emit();
  };

  const setStep = (
    id: AutoPipelineStepId,
    status: AutoPipelineStepStatus,
    detail: string,
    durationMs?: number
  ) => {
    const idx = snapshot.steps.findIndex((s) => s.id === id);
    if (idx >= 0) {
      snapshot.steps[idx] = {
        ...snapshot.steps[idx],
        status,
        detail,
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }
    emit();
  };

  const addLog = (msg: string) => {
    snapshot.logs.push(msg);
    emit();
  };

  if (!check.ok || !check.url) {
    setStep('memory', 'failed', check.error || '网站地址格式不正确');
    snapshot.status = 'failed';
    snapshot.finishedAt = Date.now();
    emit();
    return snapshot;
  }

  // ── STAGE 1: Exact/Root Memory Recall + Policy Pre-Warm ──
  const t1 = Date.now();
  setStep('memory', 'running', '正在检索历史网站记忆库与历史通道画像...');
  const memoryHit = findMatchingSiteMemory(params.memoryRecords, normalizedUrl);
  if (memoryHit) {
    snapshot.matchedMemory = {
      id: memoryHit.record.id,
      name: memoryHit.record.name,
      domain: memoryHit.record.domain,
      matchType: memoryHit.matchType,
      solutionSummary: memoryHit.record.solutionSummary,
    };
    if (memoryHit.record.requiresWebView || memoryHit.record.usedBrowserSniff) {
      brainProfile.transportPolicy = 'webview-first';
      addDecision(`记忆命中 ${memoryHit.record.domain}，历史标记需 WebView 通道，直接跳过低效直连重试`);
    } else {
      addDecision(`记忆命中 ${memoryHit.record.domain}，预加载已验证搜索与解密方案`);
    }
    setStep(
      'memory',
      'success',
      `命中${memoryHit.matchType === 'exact' ? '本站' : '同根域名'}方案：${memoryHit.record.solutionSummary}`,
      Date.now() - t1
    );
  } else {
    if (brainProfile.transportPolicy === 'webview-first') {
      addDecision(`本站当前会话已触发 HTTP 熔断（${initialHostPolicy.reason || '用户指定 WebView 优先'}），直连 WebView Chromium 内核`);
    }
    setStep(
      'memory',
      'warning',
      '未精确命中，抓取页面后将自动启动跨站基因相似度匹配',
      Date.now() - t1
    );
  }

  if (isAbortError(params.signal)) {
    snapshot.status = 'failed';
    snapshot.finishedAt = Date.now();
    addLog('用户已取消自动任务');
    return snapshot;
  }

  // ── STAGE 2: Parallel Multi-Channel Racing + DNA Profiling + Transfer Learning ──
  let site: ExtractedSiteProfile | undefined = params.resumeSite;
  let capturedRawHtml: string | undefined = params.humanCapturedHtml;
  const t2 = Date.now();

  if (site && params.resumeStage === 'decrypt') {
    brainProfile.cmsFamily = extractSiteDna(site).cmsFamily;
    brainProfile.winningChannel = '复用已提取站点';
    setStep('extract', 'success', `复用已提取站点「${site.name}」`, 0);
  } else {
    const useWebViewOnly = Boolean(
      params.preferWebView ||
        brainProfile.transportPolicy === 'webview-first' ||
        memoryHit?.record.requiresWebView
    );
    setStep(
      'extract',
      'running',
      params.humanCapturedHtml
        ? '正在解析内置浏览器回传的已验证源码...'
        : useWebViewOnly
          ? '已直切 WebView Chromium 内核极速拉取页面 DOM...'
          : '正在多通道并发竞速抓取（高速 HTTP ∥ Chromium WebView 内核）...'
    );

    try {
      if (params.humanCapturedHtml && params.humanCapturedHtml.trim().length > 80) {
        site = deps.extractHtml(params.humanCapturedUrl || normalizedUrl, params.humanCapturedHtml);
        brainProfile.winningChannel = '内置浏览器人工协助 DOM';
        addDecision(`已秒级接管内置浏览器回传 DOM（${params.humanCapturedHtml.length.toLocaleString()} 字符），直接解析站点骨架`);
      } else {
        const race = await raceExtractChannels({
          url: normalizedUrl,
          deps,
          requestHeaders: params.requestHeaders,
          webviewOnly: useWebViewOnly,
        });

        if (race.site) {
          site = race.site;
          capturedRawHtml = race.rawHtml;
          if (race.channel === 'webview') {
            brainProfile.winningChannel = 'Chromium WebView 竞速胜出';
            if (race.httpError) {
              brainProfile.transportPolicy = 'webview-first';
              addDecision(`WebView 内核 ${((Date.now() - t2) / 1000).toFixed(1)}s 极速胜出；HTTP 直连遇阻（${race.httpError}）已自动熔断，后续阶段自动避坑`);
            } else {
              addDecision(`WebView 内核 ${((Date.now() - t2) / 1000).toFixed(1)}s 极速返回完整渲染 DOM`);
            }
          } else {
            brainProfile.winningChannel = '高速 HTTP 直连胜出';
            addDecision(`高速 HTTP 直连 ${((Date.now() - t2) / 1000).toFixed(1)}s 胜出，识别 ${site.matchedCardCount} 条影片卡片`);
          }
        } else {
          const errMsg = race.httpError || '未能抓取目标站点页面';
          const isTlsOrBlocked = Boolean(race.interactiveChallenge) || CHALLENGE_ERROR_RE.test(errMsg);

          if (isTlsOrBlocked) {
            recordHostHttpFailure(normalizedUrl, errMsg);
            brainProfile.transportPolicy = 'webview-first';
            const isTlsErr = /tls|ssl|handshake|packet header|reset|socket|eof/i.test(errMsg);
            const title = race.interactiveChallenge
              ? '检测到交互式人机勾选，需点击屏幕过一次验证'
              : isTlsErr
                ? '直连 TLS 握手受阻，需切换内置浏览器接管'
                : '需要协助完成人机验证';
            const reason = race.interactiveChallenge
              ? '目标站弹出 Cloudflare Turnstile 人机勾选框，请在内置浏览器中勾选一次，通过后软件立即接管并自动完成后续嗅探与解密。'
              : isTlsErr
                ? `目标站或网络代理拦截了直连 HTTP 的 TLS 握手（${errMsg}）。打开内置浏览器即可 1~2 秒加载首页并无缝继续。`
                : `目标站返回反爬拦截（${errMsg}）。在内置浏览器中打开页面过一次验证即可无缝继续。`;

            addDecision(`抓取受阻（${errMsg}），自动切换至人机协作模式（${mode === 'turbo-single' ? '单站模式可自动弹出内置浏览器' : '批量静默模式已入队待处理'}）`);
            setStep('extract', 'needs_human', title, Date.now() - t2);
            snapshot.status = 'needs_human';
            snapshot.humanAction = {
              kind: 'verify_site',
              url: normalizedUrl,
              title,
              reason,
              autoTriggerBrowser: mode === 'turbo-single',
            };
            snapshot.finishedAt = Date.now();
            emit();
            return snapshot;
          }

          if (memoryHit) {
            site = hydrateSiteProfileFromMemory(memoryHit.record);
            brainProfile.winningChannel = '记忆库离线骨架兜底';
            addDecision(`首页直抓失败（${errMsg}），自动调用记忆库骨架直接进入后续验证`);
          } else {
            setStep('extract', 'failed', errMsg, Date.now() - t2);
            snapshot.status = 'failed';
            snapshot.finishedAt = Date.now();
            addLog(`[提取] 失败：${errMsg}`);
            emit();
            return snapshot;
          }
        }
      }

      if (site) {
        const dna = extractSiteDna(site, capturedRawHtml);
        brainProfile.cmsFamily = dna.cmsFamily;

        if (memoryHit) {
          site = applyMemoryRecipeToSite(site, memoryHit.record);
        } else {
          // Cross-site Transfer Learning from History Site Memory Library!
          const transfer = findSimilarSiteMemory(params.memoryRecords, site, capturedRawHtml);
          if (transfer) {
            site = applyTransferLearningRecipe(site, transfer);
            brainProfile.transferMatch = {
              domain: transfer.record.domain,
              name: transfer.record.name,
              score: transfer.score,
              traits: transfer.matchedTraits,
            };
            addDecision(
              `跨站基因迁移命中：与历史站点 ${transfer.record.domain} 相似度 ${transfer.score}%（${transfer.matchedTraits.join(' / ')}），已迁移其搜索与解密策略`
            );
            setStep(
              'memory',
              'success',
              `跨站迁移命中「${transfer.record.name}」(相似度 ${transfer.score}%)`,
              Date.now() - t1
            );
          }
        }

        if (brainProfile.transportPolicy === 'webview-first') {
          site = { ...site, requiresWebView: true };
        }

        snapshot.site = site;
        params.onSiteReady?.(site);
        setStep(
          'extract',
          'success',
          `${site.name} · ${site.cmsType} · ${brainProfile.winningChannel || '解析完成'}（${site.matchedCardCount} 条影片）`,
          Date.now() - t2
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '抓取目标网站异常';
      recordHostHttpFailure(normalizedUrl, msg);
      brainProfile.transportPolicy = 'webview-first';
      setStep('extract', 'needs_human', '抓取异常，需切换内置浏览器接管后自动继续', Date.now() - t2);
      snapshot.status = 'needs_human';
      snapshot.humanAction = {
        kind: 'verify_site',
        url: normalizedUrl,
        title: '需要内置浏览器协助抓取',
        reason: `抓取阶段受阻（${msg}），点击按钮用内置浏览器加载首页即可秒级接管继续。`,
        autoTriggerBrowser: mode === 'turbo-single',
      };
      snapshot.finishedAt = Date.now();
      addLog(`[提取] 暂停等待内置浏览器接管：${msg}`);
      emit();
      return snapshot;
    }
  }

  if (!site) {
    snapshot.status = 'failed';
    snapshot.finishedAt = Date.now();
    emit();
    return snapshot;
  }

  if (isAbortError(params.signal)) {
    snapshot.status = 'failed';
    snapshot.finishedAt = Date.now();
    return snapshot;
  }

  // ── STAGE 3: Adaptive Search Directory Discovery (Fast-Path + HTTP Sniff + WebView Search Rescue) ──
  const t3 = Date.now();
  let effectiveQuery = pickAutoQuery(site, params.query);
  let targetDetailUrl: string | undefined = params.resumeDetailUrl;
  let targetTitle: string | undefined;

  if (params.resumeStage === 'decrypt' && targetDetailUrl) {
    setStep('search', 'success', '复用已定位影片详情页，直接进入解密实测', 0);
  } else {
    setStep('search', 'running', '正在根据站点通道画像选择最佳搜片路径...');
    let searchVerified = false;

    const tryWebViewSearchRescue = async (): Promise<boolean> => {
      if (!deps.fetchNativeHtml || !effectiveQuery || !site) return false;
      if (site.searchTemplateLocked) return false;
      const candidates = buildWebViewSearchCandidates(site, effectiveQuery);
      for (const cand of candidates) {
        if (isAbortError(params.signal)) return false;
        try {
          const hl = await deps.fetchNativeHtml(cand.url);
          if (!hl?.ok || !hl.html) continue;
          const parsed = parseSearchResponse(
            hl.html,
            hl.url || cand.url,
            site.mainUrl,
            effectiveQuery,
            site.selectors
          );
          if (parsed.items.length > 0) {
            site = {
              ...site,
              searchUrlTemplate: cand.template,
              requiresWebView: true,
              searchConfig: {
                method: 'GET',
                responseType: parsed.responseType,
                verified: true,
                verifiedQuery: effectiveQuery,
                verifiedCount: parsed.directMatchCount || parsed.items.length,
                listItemSelector: parsed.matchedSelector || site.selectors.listItem,
                detailUrlPattern: parsed.detailUrlPattern,
              },
            };
            snapshot.site = site;
            params.onSiteReady?.(site);
            targetDetailUrl = targetDetailUrl || parsed.items[0].url;
            targetTitle = parsed.items[0].title;
            addDecision(`WebView 内核搜片成功：${cand.template} 实测命中 ${parsed.items.length} 条影片`);
            setStep(
              'search',
              'success',
              `WebView 内核搜索命中 ${cand.template}（${parsed.items.length} 条结果）`,
              Date.now() - t3
            );
            return true;
          }
        } catch {
          // try next candidate
        }
      }
      return false;
    };

    // Decision A: If HTTP is already circuit-broken (webview-first) and we have WebView, run WebView Search FIRST!
    if (brainProfile.transportPolicy === 'webview-first' && deps.fetchNativeHtml && effectiveQuery) {
      addDecision('检测到本站直连 HTTP 已熔断，跳过无效 HTTP 目录探测，直接由 WebView 内核实测搜索目录');
      searchVerified = await tryWebViewSearchRescue();
    }

    // Decision B: Memory/extracted verified search fast-path
    if (!searchVerified && site.searchUrlTemplate && site.searchConfig?.verified && effectiveQuery) {
      try {
        const fastTest = await deps.testSearch(site, effectiveQuery, params.requestHeaders);
        if (fastTest.items.length > 0) {
          searchVerified = true;
          targetDetailUrl = targetDetailUrl || fastTest.items[0]?.url;
          targetTitle = fastTest.items[0]?.title;
          addDecision(`记忆搜索目录极速验证通过：${fastTest.usedTemplate}（跳过批量试探）`);
          setStep(
            'search',
            'success',
            `记忆目录极速命中「${effectiveQuery}」(${fastTest.items.length} 条 · ${fastTest.usedTemplate})`,
            Date.now() - t3
          );
        }
      } catch {
        // Fall through to directory sniff
      }
    }

    // Decision C: Full multi-directory sniffing
    if (!searchVerified) {
      try {
        const sniff = await deps.sniffSearch(site, effectiveQuery, params.requestHeaders);
        effectiveQuery = sniff.query || effectiveQuery;
        const best = sniff.bestAttempt;
        if (best && (best.status === 'verified' || best.status === 'partial')) {
          const cleanAutoCookie = stripEphemeralAntiBotCookies(
            sniff.autoCookie || best.discoveredConfig?.autoCookie
          );
          if (site.searchTemplateLocked) {
            site = {
              ...site,
              savedSniffResult: sniff,
            };
          } else {
            site = {
              ...site,
              searchUrlTemplate: best.template || site.searchUrlTemplate,
              apiEndpoint: best.discoveredApiEndpoint || site.apiEndpoint,
              searchConfig: best.discoveredConfig
                ? {
                    ...best.discoveredConfig,
                    ...(cleanAutoCookie ? { autoCookie: cleanAutoCookie } : {}),
                  }
                : site.searchConfig,
              savedSniffResult: sniff,
            };
          }
          snapshot.site = site;
          params.onSiteReady?.(site);

          if (best.sampleItems.length > 0) {
            targetDetailUrl = targetDetailUrl || best.sampleItems[0].url;
            targetTitle = best.sampleItems[0].title;
          }
          searchVerified = true;
          setStep(
            'search',
            'success',
            `嗅探命中 ${best.method} ${best.template}（${best.directMatchCount || best.totalCount} 条结果）`,
            Date.now() - t3
          );
          addLog(
            `[搜索] 嗅探测试 ${sniff.testedCount} 个目录，最佳目录 ${best.template} (${best.responseType.toUpperCase()}) 命中 ${best.directMatchCount || best.totalCount} 条`
          );
        } else {
          site = { ...site, savedSniffResult: sniff };
          snapshot.site = site;
          params.onSiteReady?.(site);

          // Decision D: HTTP sniff returned 0 hits -> try WebView Search Rescue!
          if (!searchVerified && brainProfile.transportPolicy !== 'webview-first' && deps.fetchNativeHtml) {
            searchVerified = await tryWebViewSearchRescue();
          }

          if (!searchVerified) {
            if (!targetDetailUrl && site.sampleItems[0]?.url) {
              targetDetailUrl = site.sampleItems[0].url;
              targetTitle = site.sampleItems[0].title;
            }
            setStep(
              'search',
              'warning',
              `搜索目录暂未直接命中，已智能切用首页样本影片直通解密`,
              Date.now() - t3
            );
            addDecision('搜索目录受限或未命中关键词，智能回退选取首页实采影片详情页继续解密');
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '搜索目录嗅探超时';
        if (!searchVerified && deps.fetchNativeHtml) {
          searchVerified = await tryWebViewSearchRescue();
        }
        if (!searchVerified) {
          if (!targetDetailUrl && site.sampleItems[0]?.url) {
            targetDetailUrl = site.sampleItems[0].url;
            targetTitle = site.sampleItems[0].title;
          }
          setStep('search', 'warning', `目录嗅探遇阻（${msg}），已改用样本影片继续解密`, Date.now() - t3);
          addLog(`[搜索] 嗅探异常（${msg}），回退使用样本详情页`);
        }
      }
    }
  }

  if (!targetDetailUrl && site.sampleItems[0]?.url) {
    targetDetailUrl = site.sampleItems[0].url;
    targetTitle = site.sampleItems[0].title;
  }

  if (isAbortError(params.signal)) {
    snapshot.status = 'failed';
    snapshot.finishedAt = Date.now();
    return snapshot;
  }

  // ── STAGE 4: Dynamic Strategy Decryption & Runtime WebView Media Magnet ──
  const t4 = Date.now();
  const preferDirectSniff = Boolean(
    brainProfile.transportPolicy === 'webview-first' ||
      params.preferWebView ||
      memoryHit?.record.usedBrowserSniff ||
      site.requiresWebView
  );

  setStep(
    'decrypt',
    'running',
    preferDirectSniff
      ? '已决策直启 WebView 运行时内核捕流 + 自动触发播放（跳过低效 TLS 重试）...'
      : '正在并发执行静态/动态接口解密、分片字节校验与真机抓流兜底...'
  );

  let finalVerification: PlaybackVerificationSummary | undefined;
  let verifyResult: SmartVerifyPlaybackResult | undefined;

  if (params.humanCapturedStreams && params.humanCapturedStreams.length > 0) {
    const capturedPv = buildVerificationFromCapturedStreams(
      params.humanCapturedStreams,
      params.humanCapturedUrl || targetDetailUrl || site.mainUrl,
      params.humanCapturedTitle || targetTitle || site.name,
      params.humanCapturedUserAgent
    );
    if (capturedPv) {
      finalVerification = capturedPv;
      addDecision(`直接采用内置浏览器实时拦截到的 ${capturedPv.playableCount} 条正片播放流`);
    }
  }

  if (!finalVerification) {
    try {
      if (preferDirectSniff) {
        addDecision('根据本站通道画像（WebView 优先/历史抓流），首轮直接启用强制浏览器内核抓流 + 运行时 Media/Hls 劫持');
      }

      verifyResult = await deps.verifyPlayback(
        site,
        {
          query: effectiveQuery || undefined,
          detailUrl: targetDetailUrl,
          enableBrowserSniff: true,
          forceBrowserSniff: preferDirectSniff,
        },
        params.requestHeaders
      );
      if (verifyResult.logs?.length) {
        for (const line of verifyResult.logs.slice(-6)) {
          addLog(`[解密] ${line}`);
        }
      }
      snapshot.mediaProxyToken = verifyResult.mediaProxyToken;
      finalVerification = verifyResult.verification;

      // Auto-escalate if first pass didn't force browser sniff and returned 0 playable routes
      if (
        finalVerification.playableCount === 0 &&
        !preferDirectSniff &&
        !finalVerification.usedBrowserSniff &&
        !finalVerification.challengeExpired &&
        !isAbortError(params.signal)
      ) {
        setStep('decrypt', 'running', '纯 HTTP 解密未命中，智能升级至 WebView 运行时捕流引擎...');
        addDecision('纯 HTTP 解密未命中正片流，自动升级至 WebView 实时网络拦截 + HTMLMediaElement/Hls.js 运行时捕流');
        const forced = await deps.verifyPlayback(
          site,
          {
            query: effectiveQuery || undefined,
            detailUrl: finalVerification.testedDetailUrl || targetDetailUrl,
            enableBrowserSniff: true,
            forceBrowserSniff: true,
          },
          params.requestHeaders
        );
        if (forced.logs?.length) {
          for (const line of forced.logs.slice(-4)) {
            addLog(`[内核捕流] ${line}`);
          }
        }
        if (
          forced.verification.playableCount > 0 ||
          forced.verification.routes.length > finalVerification.routes.length
        ) {
          verifyResult = forced;
          finalVerification = forced.verification;
          snapshot.mediaProxyToken = forced.mediaProxyToken || snapshot.mediaProxyToken;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '播放解密实测异常';
      addLog(`[解密] 异常：${msg}`);
      if (CHALLENGE_ERROR_RE.test(msg)) {
        setStep('decrypt', 'needs_human', '播放解密触发人机验证，需在内置浏览器点击解锁', Date.now() - t4);
        snapshot.status = 'needs_human';
        snapshot.site = site;
        snapshot.humanAction = {
          kind: 'verify_playback',
          url: targetDetailUrl || site.mainUrl,
          title: '需要人工协助解锁播放流',
          reason: `解密播放页时触发反爬拦截（${msg}）。在内置浏览器打开影片页点击播放，拦截到直链或过验证后自动继续。`,
          autoTriggerBrowser: mode === 'turbo-single',
        };
        snapshot.finishedAt = Date.now();
        emit();
        return snapshot;
      }
      setStep('decrypt', 'failed', msg, Date.now() - t4);
      setStep('memorize', 'failed', '未获得可播直链，未写入记忆库');
      snapshot.status = 'partial';
      snapshot.site = site;
      snapshot.finishedAt = Date.now();
      emit();
      return snapshot;
    }
  }

  if (finalVerification) {
    site = mergeSuggestedPatchIntoSite(site, finalVerification);
    site = {
      ...site,
      playbackVerification: finalVerification,
    };
    snapshot.site = site;
    params.onSiteReady?.(site);
  }

  if (!finalVerification || !isSitePlayableVerified(site)) {
    const needsInteractiveHelp = Boolean(
      finalVerification?.challengeExpired ||
        finalVerification?.adblockBlocked ||
        finalVerification?.totalRoutesTested === 0
    );
    if (needsInteractiveHelp) {
      const detailTarget = finalVerification?.testedDetailUrl || targetDetailUrl || site.mainUrl;
      const reasonDetail = finalVerification?.challengeExpired
        ? 'Cloudflare / 人机验证会话已过期，需要重新勾选一次。'
        : finalVerification?.adblockBlocked
          ? '目标站存在交互式防广告检测，需要在内置浏览器中点一下播放按钮预热。'
          : '后台静默抓流未拦截到正片直链（可能是需要手动点击播放或滑块验证），在内置浏览器点击播放即可实时捕获并自动完成。';
      setStep('decrypt', 'needs_human', '等待在内置浏览器协助点击播放/过验证以拦截直链', Date.now() - t4);
      snapshot.status = 'needs_human';
      snapshot.humanAction = {
        kind: 'verify_playback',
        url: detailTarget,
        title: '需要人工协助点播放或过人机验证',
        reason: reasonDetail,
        autoTriggerBrowser: mode === 'turbo-single',
      };
      snapshot.finishedAt = Date.now();
      addDecision(`进入人机协作接管：${reasonDetail}`);
      emit();
      return snapshot;
    }

    setStep(
      'decrypt',
      'failed',
      finalVerification?.summaryText || '暂未解密出可播放视频流',
      Date.now() - t4
    );
    setStep('memorize', 'failed', '仅自动记录已验证可播的站点');
    snapshot.status = 'partial';
    snapshot.finishedAt = Date.now();
    emit();
    return snapshot;
  }

  setStep(
    'decrypt',
    'success',
    `实测可播 ${finalVerification.playableCount}/${finalVerification.totalRoutesTested} 条 · ${finalVerification.summaryText}`,
    Date.now() - t4
  );

  // ── STAGE 5: Auto-Memorize Winning Solution Combination ──
  const t5 = Date.now();
  setStep('memorize', 'running', '正在沉淀本站完整解决方案组合与基因画像至历史记忆库...');
  const savedRecord = buildMemoryRecordFromSite(site, memoryHit?.record);
  if (savedRecord) {
    snapshot.memorizedRecord = savedRecord;
    params.onMemorize?.(site, savedRecord);
    setStep(
      'memorize',
      'success',
      `已自动记住完整方案组合（累计成功 ${savedRecord.successCount} 次 · 可供本域与相似新站复用）`,
      Date.now() - t5
    );
    addLog(`[记忆库] 已自动保存「${savedRecord.name}」(${savedRecord.domain})：${savedRecord.solutionSummary}`);
  } else {
    setStep('memorize', 'warning', '站点验证成功，但写入记忆库时跳过', Date.now() - t5);
  }

  snapshot.status = 'success';
  snapshot.finishedAt = Date.now();
  emit();
  return snapshot;
}
