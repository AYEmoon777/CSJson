import type {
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
import {
  applyMemoryRecipeToSite,
  buildMemoryRecordFromSite,
  findMatchingSiteMemory,
  hydrateSiteProfileFromMemory,
  isSitePlayableVerified,
} from './siteMemory';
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
      ? fetchNativePageHtml({ url, ua: 'mobile', timeoutMs: 13000 })
      : Promise.resolve(null),
};

export interface RunAutoPipelineParams {
  targetUrl: string;
  query?: string;
  memoryRecords: SiteMemoryRecord[];
  requestHeaders?: OptionalExtractHeaders;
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
    { id: 'memory', label: '1. 记忆库匹配', status: 'pending', detail: '等待检索历史成功方案' },
    { id: 'extract', label: '2. 站点抓取提取', status: 'pending', detail: '等待抓取页面结构与 CMS 规则' },
    { id: 'search', label: '3. 搜索目录嗅探', status: 'pending', detail: '等待嗅探并实测可用搜索目录' },
    { id: 'decrypt', label: '4. 多策略解密播测', status: 'pending', detail: '等待解密视频直链并校验真实分片' },
    { id: 'memorize', label: '5. 自动写入记忆库', status: 'pending', detail: '验证可播后自动保存完整方案组合' },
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
    // Prefer code-like token (e.g. ABC-123 / FC2-PPV-123456) or short meaningful prefix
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
  const seen = new Set<string>();
  const routes: VerifiedStreamRoute[] = [];
  for (const s of streams) {
    const cleanUrl = (s.url || '').trim();
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl) || seen.has(cleanUrl)) continue;
    seen.add(cleanUrl);
    routes.push({
      serverLabel: `内置浏览器捕获线路 #${routes.length + 1}`,
      streamUrl: cleanUrl,
      streamType: s.streamType || 'hls',
      decryptionChain: ['内置浏览器实时抓流'],
      capturedHeaders: {
        referer: s.referer || pageUrl,
        ...(s.origin ? { origin: s.origin } : {}),
        ...(userAgent ? { userAgent } : {}),
      },
      playable: true,
      statusText: '内置浏览器实时捕获（已确认播放流）',
      source: 'browser-sniff',
    });
  }
  if (routes.length === 0) return null;
  const best = routes[0];
  return {
    verifiedAt: new Date().toISOString(),
    status: 'playable',
    testedTitle: title,
    testedDetailUrl: pageUrl,
    playableCount: routes.length,
    totalRoutesTested: routes.length,
    bestStreamUrl: best.streamUrl,
    bestStreamType: best.streamType,
    bestHeaders: best.capturedHeaders,
    decryptionMethods: ['browser-network-sniff'],
    usedBrowserSniff: true,
    summaryText: `内置浏览器实时捕获 ${routes.length} 条可播视频流`,
    routes,
  };
}

export async function runFullSiteAutoPipeline(
  params: RunAutoPipelineParams
): Promise<AutoPipelineSnapshot> {
  const deps: AutoPipelineDeps = { ...DEFAULT_DEPS, ...(params.deps || {}) };
  const startedAt = Date.now();
  const steps = createInitialSteps();
  const logs: string[] = [];

  const check = validateClientHttpUrl(params.targetUrl);
  const normalizedUrl = check.ok && check.url ? check.url.toString() : params.targetUrl.trim();

  const snapshot: AutoPipelineSnapshot = {
    status: 'running',
    targetUrl: normalizedUrl,
    query: (params.query || '').trim(),
    steps,
    logs,
    startedAt,
  };

  const emit = () => {
    params.onProgress?.({
      ...snapshot,
      steps: snapshot.steps.map((s) => ({ ...s })),
      logs: [...snapshot.logs],
    });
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

  // ── STAGE 1: Site Memory Library Lookup ──
  const t1 = Date.now();
  setStep('memory', 'running', '正在检索历史网站记忆库...');
  const memoryHit = findMatchingSiteMemory(params.memoryRecords, normalizedUrl);
  if (memoryHit) {
    snapshot.matchedMemory = {
      id: memoryHit.record.id,
      name: memoryHit.record.name,
      domain: memoryHit.record.domain,
      matchType: memoryHit.matchType,
      solutionSummary: memoryHit.record.solutionSummary,
    };
    setStep(
      'memory',
      'success',
      `命中${memoryHit.matchType === 'exact' ? '本站' : '同根域名'}方案：${memoryHit.record.solutionSummary}`,
      Date.now() - t1
    );
    addLog(
      `[记忆库] 命中 ${memoryHit.record.domain}（历史成功 ${memoryHit.record.successCount} 次）：${memoryHit.record.solutionSummary}`
    );
  } else {
    setStep('memory', 'warning', '记忆库暂无记录，将启动全自动探索流程', Date.now() - t1);
    addLog('[记忆库] 未命中历史方案，启用自动探测模式');
  }

  if (isAbortError(params.signal)) {
    snapshot.status = 'failed';
    snapshot.finishedAt = Date.now();
    addLog('用户已取消自动任务');
    return snapshot;
  }

  // ── STAGE 2: Smart Site Extraction ──
  let site: ExtractedSiteProfile | undefined = params.resumeSite;
  const t2 = Date.now();

  if (site && params.resumeStage === 'decrypt') {
    setStep('extract', 'success', `复用已提取站点「${site.name}」`, 0);
  } else {
    setStep('extract', 'running', '正在抓取站点结构、分类与播放器指纹...');
    try {
      if (params.humanCapturedHtml && params.humanCapturedHtml.trim().length > 80) {
        const parsed = deps.extractHtml(params.humanCapturedUrl || normalizedUrl, params.humanCapturedHtml);
        site = parsed;
        addLog(`[提取] 已使用内置浏览器验证后的页面源码解析「${parsed.name}」（匹配 ${parsed.matchedCardCount} 条卡片）`);
      } else {
        const batch = await deps.extractUrls([normalizedUrl], true, params.requestHeaders);
        if (batch.sites.length > 0) {
          site = batch.sites[0];
          addLog(
            `[提取] 自动提取成功「${site.name}」(${site.cmsType})，匹配 ${site.matchedCardCount} 张影片卡片`
          );
        } else {
          const errMsg = batch.errors[0]?.error || '未能抓取目标站点页面';
          const isTlsOrBlocked = CHALLENGE_ERROR_RE.test(errMsg);

          // Automatic silent Chromium/Blink WebView TLS fallback on Android APK before asking the user
          if (isTlsOrBlocked && deps.fetchNativeHtml) {
            setStep('extract', 'running', '直连遇 TLS/反爬拦截，正在静默切换 WebView 内核重试...');
            addLog(`[提取] 直连受阻（${errMsg}），自动尝试静默 WebView 内核抓取`);
            try {
              const hl = await deps.fetchNativeHtml(normalizedUrl);
              if (hl?.ok && hl.html && hl.html.trim().length > 80) {
                site = deps.extractHtml(hl.url || normalizedUrl, hl.html);
                addLog(
                  `[提取] 静默 WebView 内核抓取成功「${site.name}」（匹配 ${site.matchedCardCount} 张卡片）`
                );
              } else if (hl?.interactiveChallenge) {
                addLog('[提取] WebView 检测到交互式 Cloudflare 人机勾选，需人工协助一次');
              }
            } catch {
              // Fall through cleanly to human-assist pause below
            }
          }

          if (!site && isTlsOrBlocked) {
            const isTlsErr = /tls|ssl|handshake|packet header|reset|socket|eof/i.test(errMsg);
            addLog(`[提取] 暂停等待内置浏览器接管：${errMsg}`);
            setStep(
              'extract',
              'needs_human',
              isTlsErr
                ? '直连 TLS 握手受阻，请点击下方按钮由内置浏览器接管页面并自动继续'
                : '检测到反爬/人机验证，需在内置浏览器勾选一次后自动继续',
              Date.now() - t2
            );
            snapshot.status = 'needs_human';
            snapshot.humanAction = {
              kind: 'verify_site',
              url: normalizedUrl,
              title: isTlsErr ? '直连 TLS 握手受阻，需要内置浏览器接管' : '需要协助完成人机验证',
              reason: isTlsErr
                ? `目标站或当前代理拦截了直连 HTTP 的 TLS 握手（${errMsg}）。请点击下方按钮用内置浏览器加载首页，加载完成后点击提取即可无缝继续搜索嗅探与视频解密。`
                : `目标站返回反爬拦截（${errMsg}）。请点击下方按钮在内置浏览器中打开并完成勾选/等待首页加载，完成后将自动继续搜索嗅探与视频解密。`,
            };
            snapshot.finishedAt = Date.now();
            emit();
            return snapshot;
          }

          // Non-challenge extraction failure: if memory library has a saved profile, hydrate and try verifying directly
          if (!site && memoryHit) {
            site = hydrateSiteProfileFromMemory(memoryHit.record);
            addLog(`[提取] 直接抓取失败（${errMsg}），已自动回退使用历史记忆库结构继续验证`);
          } else if (!site) {
            setStep('extract', 'failed', errMsg, Date.now() - t2);
            snapshot.status = 'failed';
            snapshot.finishedAt = Date.now();
            addLog(`[提取] 失败：${errMsg}`);
            emit();
            return snapshot;
          }
        }
      }

      if (site && memoryHit) {
        site = applyMemoryRecipeToSite(site, memoryHit.record);
        addLog('[提取] 已自动注入历史记忆库中的搜索规则与动态播放器配置');
      }

      if (site) {
        snapshot.site = site;
        params.onSiteReady?.(site);
        setStep(
          'extract',
          'success',
          `${site.name} · ${site.cmsType} · 识别 ${site.matchedCardCount} 条影片`,
          Date.now() - t2
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '抓取目标网站异常';
      if (CHALLENGE_ERROR_RE.test(msg)) {
        setStep('extract', 'needs_human', '需要人工在内置浏览器过人机验证后继续', Date.now() - t2);
        snapshot.status = 'needs_human';
        snapshot.humanAction = {
          kind: 'verify_site',
          url: normalizedUrl,
          title: '需要协助完成人机验证',
          reason: `抓取阶段触发反爬验证（${msg}）。点击下方按钮打开内置浏览器过一下验证，返回后将自动继续。`,
        };
        snapshot.finishedAt = Date.now();
        addLog(`[提取] 暂停等待人工验证：${msg}`);
        emit();
        return snapshot;
      }
      setStep('extract', 'failed', msg, Date.now() - t2);
      snapshot.status = 'failed';
      snapshot.finishedAt = Date.now();
      addLog(`[提取] 异常终止：${msg}`);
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

  // ── STAGE 3: Automated Search Directory Sniffing & Verification ──
  const t3 = Date.now();
  let effectiveQuery = pickAutoQuery(site, params.query);
  let targetDetailUrl: string | undefined = params.resumeDetailUrl;
  let targetTitle: string | undefined;

  if (params.resumeStage === 'decrypt' && targetDetailUrl) {
    setStep('search', 'success', '复用已定位影片详情页，直接进入解密实测', 0);
  } else {
    setStep('search', 'running', '正在自动嗅探并验证有效搜索目录...');
    let searchVerified = false;

    // Fast-path: if memory or extraction already provided a verified search template, test it directly first
    if (site.searchUrlTemplate && site.searchConfig?.verified && effectiveQuery) {
      try {
        const fastTest = await deps.testSearch(site, effectiveQuery, params.requestHeaders);
        if (fastTest.items.length > 0) {
          searchVerified = true;
          targetDetailUrl = targetDetailUrl || fastTest.items[0]?.url;
          targetTitle = fastTest.items[0]?.title;
          setStep(
            'search',
            'success',
            `记忆目录极速命中「${effectiveQuery}」(${fastTest.items.length} 条 · ${fastTest.usedTemplate})`,
            Date.now() - t3
          );
          addLog(`[搜索] 复用已验证目录 ${fastTest.usedTemplate}，直接搜到 ${fastTest.items.length} 部影片`);
        }
      } catch {
        // Fall through to full directory sniffing
      }
    }

    if (!searchVerified) {
      try {
        const sniff = await deps.sniffSearch(site, effectiveQuery, params.requestHeaders);
        effectiveQuery = sniff.query || effectiveQuery;
        const best = sniff.bestAttempt;
        if (best && (best.status === 'verified' || best.status === 'partial')) {
          const cleanAutoCookie = stripEphemeralAntiBotCookies(
            sniff.autoCookie || best.discoveredConfig?.autoCookie
          );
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
          snapshot.site = site;
          params.onSiteReady?.(site);

          if (best.sampleItems.length > 0) {
            targetDetailUrl = targetDetailUrl || best.sampleItems[0].url;
            targetTitle = best.sampleItems[0].title;
          }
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
          if (!targetDetailUrl && site.sampleItems[0]?.url) {
            targetDetailUrl = site.sampleItems[0].url;
            targetTitle = site.sampleItems[0].title;
          }
          setStep(
            'search',
            'warning',
            `已探测 ${sniff.testedCount} 个目录暂未直接命中，已自动改用首页样本影片继续解密`,
            Date.now() - t3
          );
          addLog(
            `[搜索] 未直接命中有效搜索目录（已测 ${sniff.testedCount} 个），回退使用首页影片进行解密实测`
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '搜索目录嗅探超时';
        if (!targetDetailUrl && site.sampleItems[0]?.url) {
          targetDetailUrl = site.sampleItems[0].url;
          targetTitle = site.sampleItems[0].title;
        }
        setStep('search', 'warning', `目录嗅探遇阻（${msg}），尝试直接解密样本影片`, Date.now() - t3);
        addLog(`[搜索] 嗅探异常（${msg}），继续尝试样本页解密`);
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

  // ── STAGE 4: Multi-Strategy Decryption & Live Playback Verification ──
  const t4 = Date.now();
  setStep('decrypt', 'running', '正在并发执行静态/动态接口解密、分片校验与真机抓流兜底...');

  let finalVerification: PlaybackVerificationSummary | undefined;
  let verifyResult: SmartVerifyPlaybackResult | undefined;

  // If human already captured live video streams directly in the built-in browser, use them first!
  if (params.humanCapturedStreams && params.humanCapturedStreams.length > 0) {
    const capturedPv = buildVerificationFromCapturedStreams(
      params.humanCapturedStreams,
      params.humanCapturedUrl || targetDetailUrl || site.mainUrl,
      params.humanCapturedTitle || targetTitle || site.name,
      params.humanCapturedUserAgent
    );
    if (capturedPv) {
      finalVerification = capturedPv;
      addLog(`[解密] 直接采用内置浏览器捕获到的 ${capturedPv.playableCount} 条实时播放流`);
    }
  }

  if (!finalVerification) {
    try {
      verifyResult = await deps.verifyPlayback(
        site,
        {
          query: effectiveQuery || undefined,
          detailUrl: targetDetailUrl,
          enableBrowserSniff: true,
          forceBrowserSniff: false,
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

      // Auto-escalate to forced browser/WebView live network sniffing if HTTP decryption returned 0 playable routes
      if (
        finalVerification.playableCount === 0 &&
        !finalVerification.usedBrowserSniff &&
        !finalVerification.challengeExpired &&
        !isAbortError(params.signal)
      ) {
        setStep('decrypt', 'running', '纯 HTTP 解密未命中，自动升级至真机/浏览器实时抓流兜底...');
        addLog('[解密] 纯 HTTP 解密暂未命中可播流，自动升级至强制浏览器实时抓流');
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
            addLog(`[抓流兜底] ${line}`);
          }
        }
        if (forced.verification.playableCount > 0 || forced.verification.routes.length > finalVerification.routes.length) {
          verifyResult = forced;
          finalVerification = forced.verification;
          snapshot.mediaProxyToken = forced.mediaProxyToken || snapshot.mediaProxyToken;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '播放解密实测异常';
      addLog(`[解密] 异常：${msg}`);
      if (CHALLENGE_ERROR_RE.test(msg)) {
        setStep('decrypt', 'needs_human', '播放解密触发人机验证，请点击按钮在内置浏览器协助解锁', Date.now() - t4);
        snapshot.status = 'needs_human';
        snapshot.site = site;
        snapshot.humanAction = {
          kind: 'verify_playback',
          url: targetDetailUrl || site.mainUrl,
          title: '需要人工协助解锁播放流',
          reason: `解密播放页时触发反爬拦截（${msg}）。点击下方按钮在内置浏览器打开影片页并点击播放，捕获到播放流或验证 Cookie 后将自动继续。`,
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
          ? '目标站存在交互式防广告检测，需要在内置浏览器中点击一下播放按钮预热。'
          : '自动 HTTP 解密与后台抓流暂未捕获到正片播放流，请在内置浏览器中打开影片页点击播放以实时拦截播放直链。';
      setStep('decrypt', 'needs_human', '等待在内置浏览器协助点击/过验证以捕获播放流', Date.now() - t4);
      snapshot.status = 'needs_human';
      snapshot.humanAction = {
        kind: 'verify_playback',
        url: detailTarget,
        title: '需要人工协助完成验证或点击播放',
        reason: reasonDetail,
      };
      snapshot.finishedAt = Date.now();
      addLog(`[解密] 暂停等待人工协助：${reasonDetail}`);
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
  setStep('memorize', 'running', '正在沉淀本站完整解决方案组合至历史记忆库...');
  const savedRecord = buildMemoryRecordFromSite(site, memoryHit?.record);
  if (savedRecord) {
    snapshot.memorizedRecord = savedRecord;
    params.onMemorize?.(site, savedRecord);
    setStep(
      'memorize',
      'success',
      `已自动记住方案组合（累计成功 ${savedRecord.successCount} 次 · 可随时搜索/导出/导入）`,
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
