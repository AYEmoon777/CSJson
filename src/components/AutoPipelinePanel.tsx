import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Compass,
  Database,
  Hand,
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

interface AutoPipelinePanelProps {
  memoryRecords: SiteMemoryRecord[];
  requestHeaders?: OptionalExtractHeaders;
  pendingAutoRun?: { url: string; query?: string; triggerId: number } | null;
  onConsumePendingAutoRun?: () => void;
  onSiteUpserted: (site: ExtractedSiteProfile) => void;
  onMemorizeSite: (site: ExtractedSiteProfile, record: SiteMemoryRecord) => void;
  onRequestWebBrowser?: (url: string, onCaptured: (capture: {
    url: string;
    title?: string;
    html: string;
    cookies?: string;
    userAgent?: string;
    capturedStreams?: CapturedBrowserStream[];
  }) => void) => void;
  onGoToMemory?: () => void;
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
  const [urlInput, setUrlInput] = useState('');
  const [queryInput, setQueryInput] = useState('');
  const [snapshot, setSnapshot] = useState<AutoPipelineSnapshot | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [isAssistingHuman, setIsAssistingHuman] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const isRunning = snapshot?.status === 'running';

  async function startPipeline(options: {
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

  useEffect(() => {
    if (!pendingAutoRun || !pendingAutoRun.url) return;
    setUrlInput(pendingAutoRun.url);
    setQueryInput(pendingAutoRun.query || '');
    onConsumePendingAutoRun?.();
    void startPipeline({
      url: pendingAutoRun.url,
      query: pendingAutoRun.query,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAutoRun?.triggerId]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!urlInput.trim() || isRunning) return;
    void startPipeline({
      url: urlInput,
      query: queryInput,
    });
  }

  function handleStop() {
    abortRef.current?.abort();
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            status: 'failed',
            finishedAt: Date.now(),
            logs: [...prev.logs, '已手动停止当前全自动解析任务'],
          }
        : null
    );
  }

  async function handleHumanAssist() {
    if (!snapshot) return;
    const action = snapshot.humanAction || {
      kind: 'verify_site' as const,
      url: snapshot.targetUrl,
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
        void startPipeline({
          url: snapshot.targetUrl,
          query: snapshot.query,
          humanCapturedHtml: capture.html,
          humanCapturedUrl: capture.url || snapshot.targetUrl,
          humanCapturedTitle: capture.title,
          humanCapturedUserAgent: capture.userAgent,
          humanCapturedStreams: capture.capturedStreams,
        });
      } else {
        void startPipeline({
          url: snapshot.targetUrl,
          query: snapshot.query,
          resumeSite: snapshot.site,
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

    if (onRequestWebBrowser) {
      onRequestWebBrowser(action.url, resumeAfterCapture);
    }
  }

  function handleRetryCurrentStage() {
    if (!snapshot) return;
    if (snapshot.humanAction?.kind === 'verify_playback' && snapshot.site) {
      void startPipeline({
        url: snapshot.targetUrl,
        query: snapshot.query,
        resumeSite: snapshot.site,
        resumeStage: 'decrypt',
        resumeDetailUrl: snapshot.humanAction.url,
      });
    } else {
      void startPipeline({
        url: snapshot.targetUrl,
        query: snapshot.query,
      });
    }
  }

  return (
    <div className="mt-4 space-y-4">
      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-7">
            <label
              htmlFor="auto-pipeline-url"
              className="block text-sm font-medium text-slate-800 mb-1.5"
            >
              目标视频网站地址（自动串联记忆库 → 抓取 → 嗅探目录 → 解密播测 → 记忆保存）
            </label>
            <input
              id="auto-pipeline-url"
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="输入任意视频网站，例如 https://javgg.net 或 https://example.com"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            />
          </div>

          <div className="md:col-span-5">
            <label
              htmlFor="auto-pipeline-query"
              className="block text-sm font-medium text-slate-800 mb-1.5"
            >
              测试搜索片名 / 番号（可选，留空自动提取首页片名）
            </label>
            <input
              id="auto-pipeline-query"
              type="text"
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="留空自动识别，或输入片名 / 番号"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-0.5">
          <p className="text-xs text-slate-500">
            遇到 Cloudflare 交互式人机勾选或防广告检测时会自动暂停提示，协助点击一次后自动恢复并写入历史记忆库。
          </p>
          <div className="flex items-center gap-2 shrink-0">
            {isRunning && (
              <button
                type="button"
                onClick={handleStop}
                className="inline-flex items-center gap-1.5 h-9 px-3 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
              >
                <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                <span>停止</span>
              </button>
            )}
            <button
              type="submit"
              disabled={isRunning || !urlInput.trim()}
              className="inline-flex items-center gap-1.5 h-9 px-4 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap"
            >
              {isRunning ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <Zap className="w-4 h-4" aria-hidden="true" />
              )}
              <span>{isRunning ? '全自动解析中...' : '一键全自动嗅探并解密'}</span>
            </button>
          </div>
        </div>
      </form>

      {snapshot && (
        <div className="border border-slate-200 rounded-xl bg-slate-50/70 overflow-hidden">
          {/* Header status summary */}
          <div className="px-4 py-3 bg-white border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 truncate">
                {snapshot.status === 'running'
                  ? '全流程智能引擎运行中'
                  : snapshot.status === 'success'
                    ? '全流程解密成功并已自动写入历史记忆库'
                    : snapshot.status === 'needs_human'
                      ? '已暂停：需要您协助完成一次人机验证 / 播放触发'
                      : snapshot.status === 'partial'
                        ? '站点已提取，暂未捕获可播直链（可下方手动调整或重测）'
                        : '全流程执行中断'}
              </div>
              <div className="text-xs text-slate-500 font-mono truncate mt-0.5">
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
                  onClick={() => void handleHumanAssist()}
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

          {/* Collapsible detailed log */}
          {snapshot.logs.length > 0 && (
            <div className="border-t border-slate-200 bg-slate-50 px-4 py-2">
              <button
                type="button"
                onClick={() => setShowLogs((prev) => !prev)}
                className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                {showLogs ? (
                  <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>{showLogs ? '收起全流程日志' : `查看全流程日志 (${snapshot.logs.length} 条)`}</span>
              </button>
              {showLogs && (
                <ul className="mt-2 space-y-1 text-xs font-mono text-slate-600 max-h-48 overflow-y-auto">
                  {snapshot.logs.map((line, i) => (
                    <li key={i} className="leading-relaxed break-all">
                      {i + 1}. {line}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
