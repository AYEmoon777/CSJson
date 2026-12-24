import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Compass,
  Database,
  Hand,
  Layers,
  Loader2,
  Play,
  Square,
  Zap,
} from 'lucide-react';
import type {
  AutoPipelineSnapshot,
  AutoPipelineStepStatus,
  ExtractedSiteProfile,
  SiteMemoryRecord,
} from '../types/cloudstream';
import { runFullSiteAutoPipeline } from '../lib/autoPipeline';
import {
  isNativeBrowserAvailable,
  openNativeBrowser,
  saveEphemeralHostSession,
  type CapturedBrowserStream,
} from '../lib/nativeBrowser';
import type { OptionalExtractHeaders } from '../lib/clientExtract';
import { parseUrlBatch } from '../lib/extractor';
import { DebugLogConsole } from './DebugLogConsole';

interface AutoPipelinePanelProps {
  memoryRecords: SiteMemoryRecord[];
  requestHeaders?: OptionalExtractHeaders;
  pendingAutoRun?: { url: string; query?: string; triggerId: number } | null;
  onConsumePendingAutoRun?: () => void;
  onSiteUpserted: (site: ExtractedSiteProfile) => void;
  onMemorizeSite: (site: ExtractedSiteProfile, record: SiteMemoryRecord) => void;
  onRequestWebBrowser?: (
    url: string,
    onCaptured: (capture: {
      url: string;
      title?: string;
      html: string;
      cookies?: string;
      userAgent?: string;
      capturedStreams?: CapturedBrowserStream[];
    }) => void
  ) => void;
  onGoToMemory?: () => void;
}

type ConsoleMode = 'single' | 'batch';

interface BatchQueueItem {
  id: string;
  url: string;
  snapshot: AutoPipelineSnapshot | null;
  status: 'queued' | 'running' | 'success' | 'needs_human' | 'partial' | 'failed';
}

function StepStatusIcon({ status }: { status: AutoPipelineStepStatus }) {
  if (status === 'running') {
    return <Loader2 className="w-4 h-4 text-blue-600 animate-spin shrink-0" aria-hidden="true" />;
  }
  if (status === 'success') {
    return <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />;
  }
  if (status === 'needs_human') {
    return <Hand className="w-4 h-4 text-amber-600 shrink-0" aria-hidden="true" />;
  }
  if (status === 'warning') {
    return <AlertCircle className="w-4 h-4 text-amber-500 shrink-0" aria-hidden="true" />;
  }
  if (status === 'failed') {
    return <AlertCircle className="w-4 h-4 text-red-600 shrink-0" aria-hidden="true" />;
  }
  return <Clock className="w-4 h-4 text-slate-300 shrink-0" aria-hidden="true" />;
}

export function AutoPipelinePanel({
  memoryRecords,
  requestHeaders,
  pendingAutoRun,
  onConsumePendingAutoRun,
  onSiteUpserted,
  onMemorizeSite,
  onRequestWebBrowser,
  onGoToMemory,
}: AutoPipelinePanelProps) {
  const [consoleMode, setConsoleMode] = useState<ConsoleMode>('single');

  // Single-site turbo state
  const [urlInput, setUrlInput] = useState('');
  const [queryInput, setQueryInput] = useState('');
  const [autoPopBrowserOnChallenge, setAutoPopBrowserOnChallenge] = useState(true);
  const [preferWebView, setPreferWebView] = useState(false);
  const [snapshot, setSnapshot] = useState<AutoPipelineSnapshot | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [isAssistingHuman, setIsAssistingHuman] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const autoPoppedKeyRef = useRef<string | null>(null);

  // Multi-site batch silent queue state
  const [batchText, setBatchText] = useState('');
  const [batchItems, setBatchItems] = useState<BatchQueueItem[]>([]);
  const [isBatchRunning, setIsBatchRunning] = useState(false);
  const batchAbortRef = useRef<AbortController | null>(null);

  const isRunning = snapshot?.status === 'running';

  async function startSinglePipeline(options: {
    url: string;
    query?: string;
    resumeSite?: ExtractedSiteProfile;
    resumeStage?: 'extract' | 'decrypt';
    resumeDetailUrl?: string;
    humanCapturedHtml?: string;
    humanCapturedUrl?: string;
    humanCapturedTitle?: string;
    humanCapturedUserAgent?: string;
    humanCapturedStreams?: CapturedBrowserStream[];
  }) {
    const targetUrl = options.url.trim();
    if (!targetUrl) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const result = await runFullSiteAutoPipeline({
      targetUrl,
      query: options.query,
      memoryRecords,
      requestHeaders,
      mode: 'turbo-single',
      preferWebView,
      resumeSite: options.resumeSite,
      resumeStage: options.resumeStage,
      resumeDetailUrl: options.resumeDetailUrl,
      humanCapturedHtml: options.humanCapturedHtml,
      humanCapturedUrl: options.humanCapturedUrl,
      humanCapturedTitle: options.humanCapturedTitle,
      humanCapturedUserAgent: options.humanCapturedUserAgent,
      humanCapturedStreams: options.humanCapturedStreams,
      signal: controller.signal,
      onProgress: (snap) => {
        if (!controller.signal.aborted) {
          setSnapshot(snap);
        }
      },
      onSiteReady: (site) => {
        if (!controller.signal.aborted) {
          onSiteUpserted(site);
        }
      },
      onMemorize: (site, record) => {
        if (!controller.signal.aborted) {
          onMemorizeSite(site, record);
        }
      },
    });

    if (!controller.signal.aborted) {
      setSnapshot(result);
    }
  }

  // Triggered when user clicks "一键复测" from History Site Memory Library
  useEffect(() => {
    if (!pendingAutoRun || !pendingAutoRun.url) return;
    setConsoleMode('single');
    setUrlInput(pendingAutoRun.url);
    setQueryInput(pendingAutoRun.query || '');
    autoPoppedKeyRef.current = null;
    onConsumePendingAutoRun?.();
    void startSinglePipeline({
      url: pendingAutoRun.url,
      query: pendingAutoRun.query,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAutoRun?.triggerId]);

  // Auto-open native built-in browser once per challenge pause in Single-Site Turbo mode (when enabled)
  useEffect(() => {
    if (
      consoleMode !== 'single' ||
      !autoPopBrowserOnChallenge ||
      !isNativeBrowserAvailable() ||
      isAssistingHuman ||
      snapshot?.status !== 'needs_human' ||
      !snapshot.humanAction?.autoTriggerBrowser
    ) {
      return;
    }
    const key = `${snapshot.startedAt}:${snapshot.humanAction.kind}:${snapshot.humanAction.url}`;
    if (autoPoppedKeyRef.current === key) return;
    autoPoppedKeyRef.current = key;
    void handleHumanAssist(snapshot);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot?.status, snapshot?.startedAt, snapshot?.humanAction?.url, autoPopBrowserOnChallenge, consoleMode]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      batchAbortRef.current?.abort();
    };
  }, []);

  function handleSingleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!urlInput.trim() || isRunning) return;
    autoPoppedKeyRef.current = null;
    void startSinglePipeline({
      url: urlInput,
      query: queryInput,
    });
  }

  async function handleDirectBrowserCaptureAndSolve() {
    const raw = urlInput.trim();
    if (!raw || isRunning || isAssistingHuman) return;
    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;

    const onCapture = (capture: {
      url: string;
      title?: string;
      html: string;
      cookies?: string;
      userAgent?: string;
      capturedStreams?: CapturedBrowserStream[];
    }) => {
      if (capture.cookies || capture.userAgent) {
        saveEphemeralHostSession(capture.url || normalized, capture.cookies, capture.userAgent);
      }
      void startSinglePipeline({
        url: normalized,
        query: queryInput,
        humanCapturedHtml: capture.html,
        humanCapturedUrl: capture.url || normalized,
        humanCapturedTitle: capture.title,
        humanCapturedUserAgent: capture.userAgent,
        humanCapturedStreams: capture.capturedStreams,
      });
    };

    if (isNativeBrowserAvailable()) {
      setIsAssistingHuman(true);
      try {
        const res = await openNativeBrowser({ url: normalized, ua: 'mobile', forceFresh: false });
        if (res) {
          onCapture({
            url: res.url,
            title: res.title,
            html: res.html,
            cookies: res.cookies,
            userAgent: res.userAgent,
            capturedStreams: res.capturedStreams,
          });
        }
      } finally {
        setIsAssistingHuman(false);
      }
      return;
    }

    onRequestWebBrowser?.(normalized, onCapture);
  }

  function handleStopSingle() {
    abortRef.current?.abort();
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            status: 'failed',
            finishedAt: Date.now(),
            logs: [...prev.logs, '已手动停止当前解析任务'],
          }
        : null
    );
  }

  async function handleHumanAssist(targetSnap: AutoPipelineSnapshot | null = snapshot) {
    if (!targetSnap) return;
    const action = targetSnap.humanAction || {
      kind: 'verify_site' as const,
      url: targetSnap.targetUrl,
      title: '内置浏览器接管抓取',
      reason: '使用内置浏览器接管目标页面并继续',
    };

    const resumeAfterCapture = (capture: {
      url: string;
      title?: string;
      html: string;
      cookies?: string;
      userAgent?: string;
      capturedStreams?: CapturedBrowserStream[];
    }) => {
      if (capture.cookies || capture.userAgent) {
        saveEphemeralHostSession(capture.url || action.url, capture.cookies, capture.userAgent);
      }
      if (action.kind === 'verify_site') {
        void startSinglePipeline({
          url: targetSnap.targetUrl,
          query: targetSnap.query,
          humanCapturedHtml: capture.html,
          humanCapturedUrl: capture.url || targetSnap.targetUrl,
          humanCapturedTitle: capture.title,
          humanCapturedUserAgent: capture.userAgent,
          humanCapturedStreams: capture.capturedStreams,
        });
      } else {
        void startSinglePipeline({
          url: targetSnap.targetUrl,
          query: targetSnap.query,
          resumeSite: targetSnap.site,
          resumeStage: 'decrypt',
          resumeDetailUrl: action.url,
          humanCapturedUrl: capture.url || action.url,
          humanCapturedTitle: capture.title,
          humanCapturedUserAgent: capture.userAgent,
          humanCapturedStreams: capture.capturedStreams,
        });
      }
    };

    if (isNativeBrowserAvailable()) {
      setIsAssistingHuman(true);
      try {
        const res = await openNativeBrowser({
          url: action.url,
          ua: 'mobile',
          forceFresh: action.kind === 'verify_site',
        });
        if (res) {
          resumeAfterCapture({
            url: res.url,
            title: res.title,
            html: res.html,
            cookies: res.cookies,
            userAgent: res.userAgent,
            capturedStreams: res.capturedStreams,
          });
        }
      } finally {
        setIsAssistingHuman(false);
      }
      return;
    }

    onRequestWebBrowser?.(action.url, resumeAfterCapture);
  }

  function handleRetryCurrentStage() {
    if (!snapshot) return;
    autoPoppedKeyRef.current = null;
    if (snapshot.humanAction?.kind === 'verify_playback' && snapshot.site) {
      void startSinglePipeline({
        url: snapshot.targetUrl,
        query: snapshot.query,
        resumeSite: snapshot.site,
        resumeStage: 'decrypt',
        resumeDetailUrl: snapshot.humanAction.url,
      });
    } else {
      void startSinglePipeline({
        url: snapshot.targetUrl,
        query: snapshot.query,
      });
    }
  }

  // ── Multi-Site Silent Batch Runner ──
  async function handleStartBatch(e: FormEvent) {
    e.preventDefault();
    if (isBatchRunning) return;
    const { validUrls: urls } = parseUrlBatch(batchText);
    if (urls.length === 0) return;

    batchAbortRef.current?.abort();
    const controller = new AbortController();
    batchAbortRef.current = controller;

    const initialQueue: BatchQueueItem[] = urls.map((u, idx) => ({
      id: `batch_${idx}_${Date.now().toString(36)}`,
      url: u,
      snapshot: null,
      status: 'queued',
    }));
    setBatchItems(initialQueue);
    setIsBatchRunning(true);

    // Keep live copy of memory records so later sites in the batch immediately learn from earlier sites!
    let liveMemories = [...memoryRecords];

    try {
      for (const item of initialQueue) {
        if (controller.signal.aborted) break;
        setBatchItems((prev) =>
          prev.map((row) => (row.id === item.id ? { ...row, status: 'running' } : row))
        );
        const res = await runFullSiteAutoPipeline({
          targetUrl: item.url,
          memoryRecords: liveMemories,
          requestHeaders,
          mode: 'silent-batch',
          preferWebView,
          signal: controller.signal,
          onProgress: (snap) => {
            if (!controller.signal.aborted) {
              setBatchItems((prev) =>
                prev.map((row) => (row.id === item.id ? { ...row, snapshot: snap } : row))
              );
            }
          },
          onSiteReady: (site) => {
            if (!controller.signal.aborted) {
              onSiteUpserted(site);
            }
          },
          onMemorize: (site, rec) => {
            liveMemories = [rec, ...liveMemories.filter((m) => m.domain !== rec.domain)];
            if (!controller.signal.aborted) {
              onMemorizeSite(site, rec);
            }
          },
        });
        if (!controller.signal.aborted) {
          setBatchItems((prev) =>
            prev.map((row) =>
              row.id === item.id
                ? {
                    ...row,
                    snapshot: res,
                    status:
                      res.status === 'success'
                        ? 'success'
                        : res.status === 'needs_human'
                          ? 'needs_human'
                          : res.status === 'partial'
                            ? 'partial'
                            : 'failed',
                  }
                : row
            )
          );
        }
      }
    } finally {
      setIsBatchRunning(false);
    }
  }

  function handleStopBatch() {
    batchAbortRef.current?.abort();
    setIsBatchRunning(false);
  }

  async function handleResolveBatchHumanItem(item: BatchQueueItem) {
    const snap = item.snapshot;
    const actionUrl = snap?.humanAction?.url || item.url;
    const actionKind = snap?.humanAction?.kind || 'verify_site';

    const resumeBatchItem = async (capture: {
      url: string;
      title?: string;
      html: string;
      cookies?: string;
      userAgent?: string;
      capturedStreams?: CapturedBrowserStream[];
    }) => {
      if (capture.cookies || capture.userAgent) {
        saveEphemeralHostSession(capture.url || actionUrl, capture.cookies, capture.userAgent);
      }
      setBatchItems((prev) =>
        prev.map((row) => (row.id === item.id ? { ...row, status: 'running' } : row))
      );
      const res = await runFullSiteAutoPipeline({
        targetUrl: item.url,
        memoryRecords,
        requestHeaders,
        mode: 'silent-batch',
        preferWebView,
        ...(actionKind === 'verify_site'
          ? {
              humanCapturedHtml: capture.html,
              humanCapturedUrl: capture.url || item.url,
              humanCapturedTitle: capture.title,
              humanCapturedUserAgent: capture.userAgent,
              humanCapturedStreams: capture.capturedStreams,
            }
          : {
              resumeSite: snap?.site,
              resumeStage: 'decrypt' as const,
              resumeDetailUrl: actionUrl,
              humanCapturedUrl: capture.url || actionUrl,
              humanCapturedTitle: capture.title,
              humanCapturedUserAgent: capture.userAgent,
              humanCapturedStreams: capture.capturedStreams,
            }),
        onProgress: (s) => {
          setBatchItems((prev) =>
            prev.map((row) => (row.id === item.id ? { ...row, snapshot: s } : row))
          );
        },
        onSiteReady: onSiteUpserted,
        onMemorize: onMemorizeSite,
      });
      setBatchItems((prev) =>
        prev.map((row) =>
          row.id === item.id
            ? {
                ...row,
                snapshot: res,
                status:
                  res.status === 'success'
                    ? 'success'
                    : res.status === 'needs_human'
                      ? 'needs_human'
                      : res.status === 'partial'
                        ? 'partial'
                        : 'failed',
              }
            : row
        )
      );
    };

    if (isNativeBrowserAvailable()) {
      const res = await openNativeBrowser({
        url: actionUrl,
        ua: 'mobile',
        forceFresh: actionKind === 'verify_site',
      });
      if (res) {
        await resumeBatchItem({
          url: res.url,
          title: res.title,
          html: res.html,
          cookies: res.cookies,
          userAgent: res.userAgent,
          capturedStreams: res.capturedStreams,
        });
      }
      return;
    }

    onRequestWebBrowser?.(actionUrl, (cap) => {
      void resumeBatchItem(cap);
    });
  }

  const batchSummary = {
    total: batchItems.length,
    done: batchItems.filter((i) => i.status !== 'queued' && i.status !== 'running').length,
    success: batchItems.filter((i) => i.status === 'success').length,
    needsHuman: batchItems.filter((i) => i.status === 'needs_human').length,
  };

  return (
    <div className="mt-4 space-y-4">
      {/* Mode switcher: Single-Site Turbo vs Multi-Site Silent Batch */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div
          role="tablist"
          aria-label="智能解析模式"
          className="w-full sm:w-auto grid grid-cols-2 sm:inline-flex items-center p-1 rounded-lg bg-slate-100 border border-slate-200"
        >
          <button
            type="button"
            role="tab"
            aria-selected={consoleMode === 'single'}
            onClick={() => setConsoleMode('single')}
            className={`inline-flex items-center justify-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs sm:text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
              consoleMode === 'single'
                ? 'bg-white text-blue-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Brain className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>单站极速智驾</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={consoleMode === 'batch'}
            onClick={() => setConsoleMode('batch')}
            className={`inline-flex items-center justify-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs sm:text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
              consoleMode === 'batch'
                ? 'bg-white text-blue-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Layers className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>批量静默队列</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={preferWebView}
              onChange={(e) => setPreferWebView(e.target.checked)}
              className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
            />
            <span>WebView 内核优先（跳过 HTTP TLS 试探）</span>
          </label>
          {consoleMode === 'single' && (
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={autoPopBrowserOnChallenge}
                onChange={(e) => setAutoPopBrowserOnChallenge(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              <span>遇人机勾选自动弹出内置浏览器</span>
            </label>
          )}
        </div>
      </div>

      {consoleMode === 'single' ? (
        <>
          <form onSubmit={handleSingleSubmit} className="space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
              <div className="md:col-span-7">
                <label
                  htmlFor="auto-pipeline-url"
                  className="block text-sm font-medium text-slate-800 mb-1.5"
                >
                  目标视频网站地址（多通道竞速 + 跨站基因迁移 + 通道熔断 + 记忆库沉淀）
                </label>
                <input
                  id="auto-pipeline-url"
                  type="text"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="输入任意视频网站，例如 https://javgg.net 或 https://javfc2.xyz"
                  className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                />
              </div>

              <div className="md:col-span-5">
                <label
                  htmlFor="auto-pipeline-query"
                  className="block text-sm font-medium text-slate-800 mb-1.5"
                >
                  测试搜索片名 / 番号（可选，留空自动识别）
                </label>
                <input
                  id="auto-pipeline-query"
                  type="text"
                  value={queryInput}
                  onChange={(e) => setQueryInput(e.target.value)}
                  placeholder="留空自动抽取首页片名，或指定片名/番号"
                  className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                />
              </div>
            </div>

            <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-2.5 pt-0.5">
              <p className="text-[11px] sm:text-xs text-slate-500 leading-relaxed">
                并行竞速 HTTP 与 Chromium WebView（1~2 秒拿 DOM）；直连遇 TLS/403 自动熔断并全程切换 WebView 通道。
              </p>
              <div className="grid grid-cols-1 sm:flex sm:flex-wrap items-center gap-2 shrink-0 w-full sm:w-auto">
                <button
                  type="button"
                  onClick={() => void handleDirectBrowserCaptureAndSolve()}
                  disabled={isRunning || isAssistingHuman || !urlInput.trim()}
                  className="inline-flex items-center justify-center gap-1.5 h-9 px-3 text-xs sm:text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap"
                >
                  <Compass className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>秒开浏览器抓站并智解</span>
                </button>
                {isRunning && (
                  <button
                    type="button"
                    onClick={handleStopSingle}
                    className="inline-flex items-center justify-center gap-1.5 h-9 px-3 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
                  >
                    <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                    <span>停止</span>
                  </button>
                )}
                <button
                  type="submit"
                  disabled={isRunning || !urlInput.trim()}
                  className="inline-flex items-center justify-center gap-1.5 h-9 px-4 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap"
                >
                  {isRunning ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Zap className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>{isRunning ? '超智引擎运行中...' : '一键超级智能解析'}</span>
                </button>
              </div>
            </div>
          </form>

          {snapshot && (
            <div className="border border-slate-200 rounded-xl bg-slate-50/70 overflow-hidden">
              {/* Header status summary + Brain DNA strip */}
              <div className="px-4 py-3 bg-white border-b border-slate-200 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900 truncate">
                      {snapshot.status === 'running'
                        ? '超智决策引擎运行中'
                        : snapshot.status === 'success'
                          ? '全流程解密成功并已自动写入历史记忆库'
                          : snapshot.status === 'needs_human'
                            ? '已暂停：需要您协助完成一次人机验证 / 播放触发'
                            : snapshot.status === 'partial'
                              ? '站点已提取，暂未捕获可播直链（可下方手动调整或重测）'
                              : '全流程执行中断'}
                    </div>
                    <div className="text-xs text-slate-500 font-mono truncate mt-0.5 tabular-nums">
                      {snapshot.targetUrl}
                      {snapshot.finishedAt
                        ? ` · 耗时 ${((snapshot.finishedAt - snapshot.startedAt) / 1000).toFixed(1)}s`
                        : ''}
                    </div>
                  </div>

                  {snapshot.status === 'success' && onGoToMemory && (
                    <button
                      type="button"
                      onClick={onGoToMemory}
                      className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 transition-colors whitespace-nowrap shrink-0"
                    >
                      <Database className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>查看历史记忆库</span>
                    </button>
                  )}
                </div>

                {/* Live Brain Profile metadata line (unboxed, clean separators) */}
                {snapshot.brainProfile && (
                  <div className="pt-1.5 border-t border-slate-100 text-xs text-slate-600 flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-medium text-slate-800">
                      通道策略：{snapshot.brainProfile.transportPolicy === 'webview-first' ? 'WebView 优先（HTTP已熔断）' : '多通道竞速'}
                    </span>
                    <span className="text-slate-300">·</span>
                    <span>基因分类：{snapshot.brainProfile.cmsFamily}</span>
                    {snapshot.brainProfile.winningChannel && (
                      <>
                        <span className="text-slate-300">·</span>
                        <span>胜出通道：{snapshot.brainProfile.winningChannel}</span>
                      </>
                    )}
                    {snapshot.brainProfile.transferMatch && (
                      <>
                        <span className="text-slate-300">·</span>
                        <span className="text-blue-700 font-medium">
                          跨站迁移：{snapshot.brainProfile.transferMatch.domain} ({snapshot.brainProfile.transferMatch.score}%)
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* Live Brain Decisions feed */}
              {snapshot.brainProfile && snapshot.brainProfile.decisions.length > 0 && (
                <div className="px-4 py-2.5 bg-blue-50/50 border-b border-blue-100 space-y-1">
                  <div className="text-xs font-semibold text-blue-900 flex items-center gap-1.5">
                    <Brain className="w-3.5 h-3.5 text-blue-600 shrink-0" aria-hidden="true" />
                    <span>实时智能决策轨迹</span>
                  </div>
                  <ul className="space-y-0.5 text-xs text-blue-950/85">
                    {snapshot.brainProfile.decisions.slice(-4).map((d, idx) => (
                      <li key={idx} className="leading-relaxed">
                        • {d}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Human-in-the-loop assist prompt (also shown as browser takeover recovery if failed) */}
              {((snapshot.status === 'needs_human' && snapshot.humanAction) ||
                snapshot.status === 'failed') && (
                <div className="px-4 py-3.5 bg-amber-50 border-b border-amber-200 space-y-2.5">
                  <div className="flex items-start gap-2.5">
                    <Hand className="w-4 h-4 text-amber-700 mt-0.5 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-amber-950">
                        {snapshot.humanAction?.title || '直连抓取受阻，可用内置浏览器接管继续'}
                      </p>
                      <p className="mt-0.5 text-xs sm:text-sm text-amber-900 leading-relaxed">
                        {snapshot.humanAction?.reason ||
                          '当前网络直连未通过，点击下方按钮通过内置浏览器打开目标站加载页面，即可接管源码与会话并自动继续后续嗅探和解密。'}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pl-6">
                    <button
                      type="button"
                      onClick={() => void handleHumanAssist(snapshot)}
                      disabled={isAssistingHuman}
                      className="inline-flex items-center gap-1.5 h-9 px-3.5 text-xs sm:text-sm font-medium rounded-lg bg-amber-600 text-white hover:bg-amber-700 disabled:bg-amber-300 transition-colors whitespace-nowrap"
                    >
                      {isAssistingHuman ? (
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <Compass className="w-4 h-4" aria-hidden="true" />
                      )}
                      <span>
                        {isNativeBrowserAvailable()
                          ? '打开内置浏览器协助验证并自动继续'
                          : '打开页面抓取/验证窗口并自动继续'}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={handleRetryCurrentStage}
                      className="inline-flex items-center gap-1.5 h-9 px-3 text-xs sm:text-sm font-medium rounded-lg border border-amber-300 bg-white text-amber-900 hover:bg-amber-100/60 transition-colors whitespace-nowrap"
                    >
                      <Play className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>直接重试当前阶段</span>
                    </button>
                  </div>
                </div>
              )}

              {/* 5-stage progress stepper */}
              <ol className="divide-y divide-slate-200/80 bg-white">
                {snapshot.steps.map((step) => (
                  <li key={step.id} className="px-4 py-2.5 flex items-start justify-between gap-3">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <div className="mt-0.5">
                        <StepStatusIcon status={step.status} />
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs sm:text-sm font-medium text-slate-900">
                          {step.label}
                        </div>
                        <div className="text-xs text-slate-600 break-words leading-relaxed mt-0.5">
                          {step.detail}
                        </div>
                      </div>
                    </div>
                    {step.durationMs !== undefined && step.durationMs > 0 && (
                      <span className="text-xs text-slate-400 font-mono tabular-nums whitespace-nowrap shrink-0 mt-0.5">
                        {(step.durationMs / 1000).toFixed(1)}s
                      </span>
                    )}
                  </li>
                ))}
              </ol>

              {/* Collapsible detailed live debug log console */}
              {snapshot.logs.length > 0 && (
                <div className="border-t border-slate-200 bg-slate-50 px-3 sm:px-4 py-2.5 space-y-2">
                  <button
                    type="button"
                    onClick={() => setShowLogs((prev) => !prev)}
                    className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 transition-colors"
                  >
                    {showLogs ? (
                      <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <span>
                      {showLogs ? '收起全流程日志' : `查看全流程实时日志 (${snapshot.logs.length} 条)`}
                    </span>
                  </button>
                  {showLogs && (
                    <DebugLogConsole
                      logs={snapshot.logs}
                      title="全流程实时抓取日志"
                      compactMaxHeightClass="max-h-60"
                      autoScroll
                      exportMeta={{
                        siteName: snapshot.site?.name,
                        siteUrl: snapshot.targetUrl,
                        extraNotes: [
                          `流水线状态: ${snapshot.status}`,
                          snapshot.query ? `验证关键词: ${snapshot.query}` : '',
                        ].filter(Boolean),
                      }}
                    />
                  )}
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        /* Multi-site Silent Batch Mode */
        <div className="space-y-4">
          <form onSubmit={handleStartBatch} className="space-y-3">
            <div>
              <label
                htmlFor="auto-batch-urls"
                className="block text-sm font-medium text-slate-800 mb-1.5"
              >
                批量输入多个视频网站（每行一个，全程后台静默解析；仅将需人工勾选的站点单独列队）
              </label>
              <textarea
                id="auto-batch-urls"
                rows={4}
                value={batchText}
                onChange={(e) => setBatchText(e.target.value)}
                placeholder={`https://javgg.net\nhttps://javfc2.xyz\nhttps://example-video.org`}
                className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <p className="text-xs text-slate-500">
                前站成功沉淀的基因模板会实时迁移给同批次后续新站；绝不中途弹窗打断。
              </p>
              <div className="flex items-center gap-2 shrink-0">
                {isBatchRunning && (
                  <button
                    type="button"
                    onClick={handleStopBatch}
                    className="inline-flex items-center gap-1.5 h-9 px-3 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
                  >
                    <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                    <span>停止队列</span>
                  </button>
                )}
                <button
                  type="submit"
                  disabled={isBatchRunning || !batchText.trim()}
                  className="inline-flex items-center gap-1.5 h-9 px-4 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap"
                >
                  {isBatchRunning ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Layers className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>{isBatchRunning ? '后台静默批处理中...' : '启动多站静默智能批处理'}</span>
                </button>
              </div>
            </div>
          </form>

          {batchItems.length > 0 && (
            <div className="border border-slate-200 rounded-xl bg-white overflow-hidden">
              <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 tabular-nums">
                <span>
                  队列进度 <strong className="text-slate-900">{batchSummary.done}/{batchSummary.total}</strong> ·
                  已解密入库 <strong className="text-emerald-700">{batchSummary.success}</strong> ·
                  待人工过验证 <strong className="text-amber-700">{batchSummary.needsHuman}</strong>
                </span>
                {batchSummary.success > 0 && onGoToMemory && (
                  <button
                    type="button"
                    onClick={onGoToMemory}
                    className="text-blue-600 hover:text-blue-700 font-medium"
                  >
                    查看历史记忆库
                  </button>
                )}
              </div>

              <ul className="divide-y divide-slate-200">
                {batchItems.map((item) => {
                  const lastDecision =
                    item.snapshot?.brainProfile?.decisions[
                      item.snapshot.brainProfile.decisions.length - 1
                    ];
                  return (
                    <li
                      key={item.id}
                      className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                    >
                      <div className="min-w-0 flex items-start gap-2.5">
                        <div className="mt-0.5">
                          <StepStatusIcon
                            status={
                              item.status === 'queued'
                                ? 'pending'
                                : item.status === 'partial'
                                  ? 'warning'
                                  : item.status
                            }
                          />
                        </div>
                        <div className="min-w-0">
                          <div className="text-xs sm:text-sm font-medium text-slate-900 font-mono truncate">
                            {item.url}
                          </div>
                          <div className="text-xs text-slate-600 mt-0.5 break-words">
                            {item.status === 'queued'
                              ? '排队等待后台静默解析'
                              : item.status === 'running'
                                ? lastDecision || '正在多通道竞速分析与解密...'
                                : item.status === 'success'
                                  ? `已解密可播并入库 · ${item.snapshot?.memorizedRecord?.solutionSummary || '已验证'}`
                                  : item.status === 'needs_human'
                                    ? item.snapshot?.humanAction?.title || '需人工在内置浏览器过一次验证'
                                    : item.snapshot?.steps.find((s) => s.status === 'failed')?.detail ||
                                      '暂未捕获可播直链'}
                          </div>
                        </div>
                      </div>

                      {item.status === 'needs_human' && (
                        <button
                          type="button"
                          onClick={() => void handleResolveBatchHumanItem(item)}
                          className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded-lg bg-amber-600 text-white hover:bg-amber-700 transition-colors whitespace-nowrap shrink-0 self-start sm:self-center"
                        >
                          <Compass className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>过验证并继续</span>
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
