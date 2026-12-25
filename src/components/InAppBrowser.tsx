import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ClipboardCopy,
  Code2,
  ExternalLink,
  Home,
  Loader2,
  Lock,
  Maximize2,
  Monitor,
  RefreshCw,
  Shield,
  Smartphone,
  Sparkles,
  Tablet,
  X,
} from 'lucide-react';
import { apiUrl } from '../lib/api';
import type { CapturedBrowserStream } from '../lib/nativeBrowser';
import { buildProxyRequestHeaders } from '../lib/proxyConfig';

type UaMode = 'mobile' | 'desktop';
type ViewportPreset = 'responsive' | 'mobile' | 'tablet';
type EngineMode = 'proxy' | 'direct';

export interface InAppBrowserCapture {
  url: string;
  html: string;
  title?: string;
  source: 'dom' | 'fetch';
  cookies?: string;
  userAgent?: string;
  capturedStreams?: CapturedBrowserStream[];
}

interface InAppBrowserProps {
  initialUrl: string;
  customCookie?: string;
  customReferer?: string;
  customUserAgent?: string;
  useProxy?: boolean;
  verifyOnly?: boolean;
  onClose: () => void;
  onVerifyDone?: () => void;
  onFillSource: (capture: InAppBrowserCapture) => void;
  onExtractNow: (capture: InAppBrowserCapture) => void;
}

function normalizeNavUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function InAppBrowser({
  initialUrl,
  customCookie,
  customReferer,
  customUserAgent,
  useProxy,
  verifyOnly = false,
  onClose,
  onVerifyDone,
  onFillSource,
  onExtractNow,
}: InAppBrowserProps) {
  const homeUrl = normalizeNavUrl(initialUrl) || 'https://example.com';

  const [history, setHistory] = useState<string[]>([homeUrl]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const currentUrl = history[historyIndex] || homeUrl;

  const [addressInput, setAddressInput] = useState(homeUrl);
  const [pageTitle, setPageTitle] = useState('');
  const [uaMode, setUaMode] = useState<UaMode>(() =>
    typeof window !== 'undefined' && window.innerWidth < 768 ? 'mobile' : 'mobile'
  );
  const [viewportPreset, setViewportPreset] = useState<ViewportPreset>('responsive');
  const [engineMode, setEngineMode] = useState<EngineMode>('proxy');
  const [reloadNonce, setReloadNonce] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [isCapturing, setIsCapturing] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'info' | 'success' | 'error'; text: string } | null>(
    null
  );

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const pendingHtmlRequests = useRef<
    Map<
      string,
      {
        resolve: (value: InAppBrowserCapture | null) => void;
        timer: number;
      }
    >
  >(new Map());

  const navigateTo = useCallback(
    (rawTarget: string) => {
      const normalized = normalizeNavUrl(rawTarget);
      if (!normalized) {
        setNotice({ kind: 'error', text: '请输入有效的 http:// 或 https:// 网址' });
        return;
      }
      setNotice(null);
      setIsLoading(true);
      setPageTitle('');
      setAddressInput(normalized);
      setHistory((prev) => {
        const sliced = prev.slice(0, historyIndex + 1);
        if (sliced[sliced.length - 1] === normalized) {
          setReloadNonce((n) => n + 1);
          return sliced;
        }
        const next = [...sliced, normalized];
        setHistoryIndex(next.length - 1);
        return next;
      });
    },
    [historyIndex]
  );

  const handleBack = useCallback(() => {
    if (historyIndex <= 0) return;
    const nextIdx = historyIndex - 1;
    setHistoryIndex(nextIdx);
    setAddressInput(history[nextIdx]);
    setIsLoading(true);
    setNotice(null);
  }, [history, historyIndex]);

  const handleForward = useCallback(() => {
    if (historyIndex >= history.length - 1) return;
    const nextIdx = historyIndex + 1;
    setHistoryIndex(nextIdx);
    setAddressInput(history[nextIdx]);
    setIsLoading(true);
    setNotice(null);
  }, [history, historyIndex]);

  const handleReload = useCallback(() => {
    setIsLoading(true);
    setNotice(null);
    setReloadNonce((n) => n + 1);
  }, []);

  // Lock body scroll & handle Escape close
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKey);
      pendingHtmlRequests.current.forEach(({ timer, resolve }) => {
        window.clearTimeout(timer);
        resolve(null);
      });
      pendingHtmlRequests.current.clear();
    };
  }, [onClose]);

  // Listen to sandboxed preview iframe postMessage events safely
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || event.source !== frameWin) return;
      const data = event.data as
        | {
            type?: string;
            url?: string;
            title?: string;
            html?: string;
            reqId?: string;
            error?: string;
          }
        | undefined;
      if (!data || typeof data.type !== 'string') return;

      if (data.type === 'INAPP_BROWSER_READY') {
        setIsLoading(false);
        if (typeof data.title === 'string' && data.title.trim()) {
          setPageTitle(data.title.trim());
        }
        return;
      }

      if (data.type === 'INAPP_BROWSER_NAVIGATE' && typeof data.url === 'string') {
        navigateTo(data.url);
        return;
      }

      if (data.type === 'INAPP_BROWSER_SWITCH_DIRECT') {
        setEngineMode('direct');
        setIsLoading(true);
        setNotice({
          kind: 'info',
          text: '已切换为“直接嵌入”模式（改用你当前设备的真实网络直接打开目标站）。',
        });
        return;
      }

      if (data.type === 'INAPP_BROWSER_HTML_RESPONSE' && typeof data.reqId === 'string') {
        const pending = pendingHtmlRequests.current.get(data.reqId);
        if (!pending) return;
        window.clearTimeout(pending.timer);
        pendingHtmlRequests.current.delete(data.reqId);
        if (typeof data.html === 'string' && data.html.trim().length > 0) {
          pending.resolve({
            url: typeof data.url === 'string' && data.url ? data.url : currentUrl,
            html: data.html,
            title: typeof data.title === 'string' ? data.title : undefined,
            source: 'dom',
          });
        } else {
          pending.resolve(null);
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [currentUrl, navigateTo]);

  // Capture live JS-rendered DOM from proxied iframe via postMessage,
  // with seamless fallback to /api/fetch-html when in direct mode or offline frame.
  const captureCurrentPage = useCallback(async (): Promise<InAppBrowserCapture | null> => {
    setIsCapturing(true);
    setNotice(null);
    try {
      if (engineMode === 'proxy' && iframeRef.current?.contentWindow) {
        const reqId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const domCapture = await new Promise<InAppBrowserCapture | null>((resolve) => {
          const timer = window.setTimeout(() => {
            pendingHtmlRequests.current.delete(reqId);
            resolve(null);
          }, 1500);
          pendingHtmlRequests.current.set(reqId, { resolve, timer });
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { type: 'INAPP_BROWSER_REQUEST_HTML', reqId },
              '*'
            );
          } catch {
            window.clearTimeout(timer);
            pendingHtmlRequests.current.delete(reqId);
            resolve(null);
          }
        });

        if (domCapture && domCapture.html.length > 80) {
          return domCapture;
        }
      }

      // Fallback: fetch current URL via backend /api/fetch-html with matching UA profile
      const resp = await fetch(apiUrl('/api/fetch-html'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildProxyRequestHeaders(useProxy),
        },
        body: JSON.stringify({
          url: currentUrl,
          profile: uaMode,
          customCookie: customCookie?.trim() || undefined,
          customReferer: customReferer?.trim() || undefined,
          customUserAgent: customUserAgent?.trim() || undefined,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        finalUrl?: string;
        html?: string;
        isAntiBotChallenge?: boolean;
        error?: string;
      };
      if (!resp.ok || !data.html) {
        setNotice({
          kind: 'error',
          text: data.error || '未能读取当前页面源码。若是反爬验证页，请点右上角“外部打开”复制源码。',
        });
        return null;
      }
      if (data.isAntiBotChallenge) {
        setNotice({
          kind: 'info',
          text: '检测到反爬验证页，已保留当前源码；如需真实列表请用外部浏览器过验证后粘贴。',
        });
      }
      return {
        url: data.finalUrl || currentUrl,
        html: data.html,
        title: pageTitle || undefined,
        source: 'fetch',
      };
    } catch {
      setNotice({
        kind: 'error',
        text: '无法读取当前页面源码，请检查网络或改用外部浏览器复制源码。',
      });
      return null;
    } finally {
      setIsCapturing(false);
    }
  }, [currentUrl, customCookie, customReferer, customUserAgent, engineMode, pageTitle, uaMode, useProxy]);

  async function handleCopySource() {
    if (verifyOnly) return;
    const capture = await captureCurrentPage();
    if (!capture) return;
    try {
      await navigator.clipboard.writeText(capture.html);
      setNotice({
        kind: 'success',
        text: `已复制完整源码（${capture.html.length.toLocaleString()} 字符 · ${
          capture.source === 'dom' ? '实时渲染 DOM' : '服务端抓取'
        }）`,
      });
    } catch {
      onFillSource(capture);
      setNotice({
        kind: 'info',
        text: '当前浏览器拦截了自动复制，已将源码回填到下方输入框。',
      });
    }
  }

  async function handleFillSource() {
    if (verifyOnly) return;
    const capture = await captureCurrentPage();
    if (!capture) return;
    onFillSource(capture);
    onClose();
  }

  async function handleExtractNow() {
    if (verifyOnly) return;
    const capture = await captureCurrentPage();
    if (!capture) return;
    onExtractNow(capture);
    setNotice({
      kind: 'success',
      text: `已提取并解析当前页面（${capture.url}），可关闭浏览器查看结果或继续打开下一站。`,
    });
  }

  const handleAddressSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    navigateTo(addressInput);
  };

  const iframeSrc =
    engineMode === 'proxy'
      ? apiUrl(
          `/api/preview?url=${encodeURIComponent(currentUrl)}&ua=${uaMode}&_r=${reloadNonce}`
        )
      : currentUrl;

  // NEVER grant allow-same-origin to proxied untrusted HTML!
  const sandboxPolicy =
    engineMode === 'proxy'
      ? 'allow-scripts allow-forms'
      : 'allow-scripts allow-forms allow-popups allow-same-origin';

  const frameWidthClass =
    viewportPreset === 'mobile'
      ? 'w-full max-w-[390px] mx-auto shadow-lg border-x border-slate-300'
      : viewportPreset === 'tablet'
        ? 'w-full max-w-[768px] mx-auto shadow-lg border-x border-slate-300'
        : 'w-full';

  const isHttps = currentUrl.startsWith('https://');

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="内置自适应浏览器"
      data-testid="inapp-browser-modal"
      className="fixed inset-0 z-50 flex flex-col bg-slate-100 h-[100dvh] w-full overflow-hidden"
    >
      {/* Slim loading indicator */}
      {isLoading && (
        <div className="h-0.5 w-full bg-blue-100 overflow-hidden shrink-0">
          <div className="h-full w-1/3 bg-blue-600 animate-pulse" />
        </div>
      )}

      {/* Top Navigation & Address Bar */}
      <header className="bg-white border-b border-slate-200 px-2.5 sm:px-3.5 py-2 space-y-2 shrink-0">
        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭内置浏览器"
            data-testid="inapp-browser-close"
            className="inline-flex items-center justify-center w-9 h-9 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-100 shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>

          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={handleBack}
              disabled={historyIndex <= 0}
              aria-label="后退"
              className="inline-flex items-center justify-center w-8 h-9 rounded-lg text-slate-700 hover:bg-slate-100 disabled:text-slate-300 disabled:hover:bg-transparent"
            >
              <ArrowLeft className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={handleForward}
              disabled={historyIndex >= history.length - 1}
              aria-label="前进"
              className="inline-flex items-center justify-center w-8 h-9 rounded-lg text-slate-700 hover:bg-slate-100 disabled:text-slate-300 disabled:hover:bg-transparent"
            >
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={handleReload}
              aria-label="刷新页面"
              className="inline-flex items-center justify-center w-8 h-9 rounded-lg text-slate-700 hover:bg-slate-100"
            >
              <RefreshCw
                className={`w-4 h-4 ${isLoading ? 'animate-spin text-blue-600' : ''}`}
                aria-hidden="true"
              />
            </button>
            <button
              type="button"
              onClick={() => navigateTo(homeUrl)}
              aria-label="回到首页"
              className="hidden sm:inline-flex items-center justify-center w-8 h-9 rounded-lg text-slate-700 hover:bg-slate-100"
            >
              <Home className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <form onSubmit={handleAddressSubmit} className="flex-1 min-w-0 flex items-center gap-1.5">
            <div className="flex-1 min-w-0 flex items-center gap-1.5 rounded-lg border border-slate-300 bg-slate-50 px-2.5 h-9 focus-within:bg-white focus-within:border-blue-600 focus-within:ring-2 focus-within:ring-blue-600/20">
              {isHttps ? (
                <Lock className="w-3.5 h-3.5 text-emerald-600 shrink-0" aria-hidden="true" />
              ) : (
                <Shield className="w-3.5 h-3.5 text-amber-600 shrink-0" aria-hidden="true" />
              )}
              <input
                type="text"
                value={addressInput}
                onChange={(e) => setAddressInput(e.target.value)}
                placeholder="输入网址并回车前往..."
                aria-label="浏览器地址栏"
                data-testid="inapp-browser-address"
                className="flex-1 min-w-0 bg-transparent text-xs sm:text-sm font-mono text-slate-900 focus:outline-none"
              />
              {addressInput && (
                <button
                  type="button"
                  onClick={() => setAddressInput('')}
                  aria-label="清空地址栏"
                  className="text-slate-400 hover:text-slate-700 shrink-0"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            <button
              type="submit"
              className="px-3 h-9 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              前往
            </button>
          </form>
        </div>

        {/* Adaptive Controls Row */}
        <div className="flex items-center justify-between gap-2 overflow-x-auto pb-0.5 text-xs">
          <div className="flex items-center gap-1.5 shrink-0">
            {/* UA Toggle */}
            <div className="inline-flex items-center p-0.5 rounded-md bg-slate-100 border border-slate-200">
              <button
                type="button"
                onClick={() => {
                  setUaMode('mobile');
                  setIsLoading(true);
                }}
                data-testid="inapp-ua-mobile"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-medium whitespace-nowrap transition-colors ${
                  uaMode === 'mobile'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Smartphone className="w-3 h-3" aria-hidden="true" />
                <span>手机版</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setUaMode('desktop');
                  setIsLoading(true);
                }}
                data-testid="inapp-ua-desktop"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-medium whitespace-nowrap transition-colors ${
                  uaMode === 'desktop'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Monitor className="w-3 h-3" aria-hidden="true" />
                <span>桌面版</span>
              </button>
            </div>

            {/* Viewport Width Toggle (visible on sm+ screens) */}
            <div className="hidden sm:inline-flex items-center p-0.5 rounded-md bg-slate-100 border border-slate-200">
              <button
                type="button"
                onClick={() => setViewportPreset('responsive')}
                title="自适应全宽"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded font-medium whitespace-nowrap ${
                  viewportPreset === 'responsive' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                }`}
              >
                <Maximize2 className="w-3 h-3" aria-hidden="true" />
                <span>自适应</span>
              </button>
              <button
                type="button"
                onClick={() => setViewportPreset('mobile')}
                title="手机宽度 (390px)"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded font-medium whitespace-nowrap ${
                  viewportPreset === 'mobile' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                }`}
              >
                <Smartphone className="w-3 h-3" aria-hidden="true" />
                <span>390</span>
              </button>
              <button
                type="button"
                onClick={() => setViewportPreset('tablet')}
                title="平板宽度 (768px)"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded font-medium whitespace-nowrap ${
                  viewportPreset === 'tablet' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                }`}
              >
                <Tablet className="w-3 h-3" aria-hidden="true" />
                <span>768</span>
              </button>
            </div>

            {/* Proxy vs Direct Toggle */}
            <button
              type="button"
              onClick={() => {
                setEngineMode((m) => (m === 'proxy' ? 'direct' : 'proxy'));
                setIsLoading(true);
                setNotice(null);
              }}
              data-testid="inapp-engine-toggle"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 font-medium whitespace-nowrap shrink-0"
            >
              <Shield
                className={`w-3 h-3 ${engineMode === 'proxy' ? 'text-emerald-600' : 'text-amber-600'}`}
                aria-hidden="true"
              />
              <span>{engineMode === 'proxy' ? '隔离代理' : '直接嵌入'}</span>
            </button>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {pageTitle && (
              <span className="hidden md:inline max-w-[240px] truncate text-slate-500">
                {pageTitle}
              </span>
            )}
            <a
              href={currentUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 bg-white text-blue-600 hover:bg-blue-50 font-medium whitespace-nowrap shrink-0"
            >
              <span>外部打开</span>
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
            </a>
          </div>
        </div>
      </header>

      {verifyOnly && (
        <div
          role="note"
          data-testid="inapp-browser-verify-banner"
          className="px-3 py-1.5 bg-blue-50 border-b border-blue-200 text-[11px] sm:text-xs text-blue-800 flex items-center gap-1.5 shrink-0"
        >
          <Lock className="w-3.5 h-3.5 text-blue-600 shrink-0" aria-hidden="true" />
          <span className="leading-snug">
            本站已提取 · 仅验证模式（已禁用下方源码提取按钮，保护已锁定搜索目录与主页）
          </span>
        </div>
      )}

      {/* Main Adaptive Browser Canvas */}
      <main className="flex-1 min-h-0 w-full overflow-hidden flex flex-col bg-slate-200/70">
        <div className={`flex-1 min-h-0 bg-white ${frameWidthClass}`}>
          <iframe
            ref={iframeRef}
            key={`${engineMode}-${uaMode}-${currentUrl}-${reloadNonce}`}
            src={iframeSrc}
            title="内置自适应浏览器视图"
            sandbox={sandboxPolicy}
            referrerPolicy="no-referrer"
            onLoad={() => setIsLoading(false)}
            className="w-full h-full border-0 bg-white"
          />
        </div>
      </main>

      {/* Status Notice Strip */}
      {notice && (
        <div
          role="status"
          className={`px-3.5 py-2 text-xs flex items-center gap-2 border-t shrink-0 ${
            notice.kind === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : notice.kind === 'error'
                ? 'bg-red-50 border-red-200 text-red-900'
                : 'bg-blue-50 border-blue-200 text-blue-900'
          }`}
        >
          {notice.kind === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
          ) : (
            <AlertTriangle
              className={`w-4 h-4 shrink-0 ${
                notice.kind === 'error' ? 'text-red-600' : 'text-blue-600'
              }`}
              aria-hidden="true"
            />
          )}
          <span className="flex-1 min-w-0 leading-snug">{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="关闭提示"
            className="text-slate-500 hover:text-slate-800 shrink-0"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Thumb-friendly Bottom Source Extraction Action Bar */}
      <footer className="bg-white border-t border-slate-200 px-3 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] shrink-0">
        {verifyOnly ? (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled
                aria-disabled="true"
                className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-100 text-slate-400 text-xs font-medium whitespace-nowrap cursor-not-allowed"
              >
                <ClipboardCopy className="w-3.5 h-3.5" aria-hidden="true" />
                <span>复制源码</span>
              </button>
              <button
                type="button"
                disabled
                aria-disabled="true"
                className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-100 text-slate-400 text-xs font-medium whitespace-nowrap cursor-not-allowed"
              >
                <Code2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>回填源码</span>
              </button>
              <button
                type="button"
                disabled
                aria-disabled="true"
                data-testid="inapp-browser-extract-btn"
                className="flex-[1.3] inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-200/80 text-slate-500 text-xs font-medium whitespace-nowrap cursor-not-allowed"
              >
                <Lock className="w-3.5 h-3.5" aria-hidden="true" />
                <span>一键提取(已锁)</span>
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                if (onVerifyDone) {
                  onVerifyDone();
                } else {
                  onClose();
                }
              }}
              data-testid="inapp-browser-verify-done-btn"
              className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 text-xs sm:text-sm font-medium whitespace-nowrap min-h-[40px]"
            >
              <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
              <span>完成验证并返回</span>
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={handleCopySource}
                disabled={isCapturing}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 disabled:opacity-50 text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 min-h-[40px]"
              >
                <ClipboardCopy className="w-4 h-4" aria-hidden="true" />
                <span>复制源码</span>
              </button>
              <button
                type="button"
                onClick={handleFillSource}
                disabled={isCapturing}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 disabled:opacity-50 text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 min-h-[40px]"
              >
                <Code2 className="w-4 h-4" aria-hidden="true" />
                <span>回填源码</span>
              </button>
            </div>

            <button
              type="button"
              onClick={handleExtractNow}
              disabled={isCapturing}
              data-testid="inapp-browser-extract-btn"
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:bg-blue-400 text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 min-h-[40px]"
            >
              {isCapturing ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  <span>提取中...</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-4 h-4" aria-hidden="true" />
                  <span>一键提取当前页</span>
                </>
              )}
            </button>
          </div>
        )}
      </footer>
    </div>
  );
}
