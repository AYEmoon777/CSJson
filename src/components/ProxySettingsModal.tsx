import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  Network,
  Route,
  Zap,
  X,
} from 'lucide-react';
import { AnimatedModalShell } from './AnimatedModalShell';
import {
  DEFAULT_PROXY_CONFIG,
  PROXY_PORT_PRESETS,
  normalizeProxyConfig,
  validateProxyHostPort,
  type ProxyTestResult,
  type Socks5ProxyConfig,
} from '../lib/proxyConfig';
import { testSocks5ProxySmart } from '../lib/nativeBrowser';

interface ProxySettingsModalProps {
  open: boolean;
  config: Socks5ProxyConfig;
  workspaceLabel: string;
  proxySiteCount: number;
  directSiteCount: number;
  onClose: () => void;
  onSave: (next: Socks5ProxyConfig) => void;
  onBulkSetWorkspaceProxy: (useProxy: boolean) => void;
}

export function ProxySettingsModal({
  open,
  config,
  workspaceLabel,
  proxySiteCount,
  directSiteCount,
  onClose,
  onSave,
  onBulkSetWorkspaceProxy,
}: ProxySettingsModalProps) {
  const [enabled, setEnabled] = useState(config.enabled);
  const [host, setHost] = useState(config.host);
  const [portText, setPortText] = useState(String(config.port));
  const [username, setUsername] = useState(config.username || '');
  const [password, setPassword] = useState(config.password || '');
  const [showAuth, setShowAuth] = useState(Boolean(config.username || config.password));
  const [showPassword, setShowPassword] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ProxyTestResult | null>(null);

  useEffect(() => {
    if (!open) return;
    setEnabled(config.enabled);
    setHost(config.host);
    setPortText(String(config.port));
    setUsername(config.username || '');
    setPassword(config.password || '');
    setShowAuth(Boolean(config.username || config.password));
    setShowPassword(false);
    setFormError(null);
    setTestResult(null);
  }, [open, config]);

  const totalSites = proxySiteCount + directSiteCount;

  function buildValidatedDraft(): { ok: true; config: Socks5ProxyConfig } | { ok: false; error: string } {
    const trimmedHost = host.trim() || DEFAULT_PROXY_CONFIG.host;
    const parsedPort = Number(portText.trim());
    const check = validateProxyHostPort(trimmedHost, parsedPort);
    if (!check.ok) {
      return { ok: false, error: check.error || '代理地址或端口格式不正确' };
    }
    const normalized = normalizeProxyConfig({
      enabled,
      host: check.host,
      port: check.port,
      username: username.trim() || undefined,
      password: password || undefined,
    });
    return { ok: true, config: normalized };
  }

  async function handleTestConnection() {
    setFormError(null);
    setTestResult(null);
    const draft = buildValidatedDraft();
    if (!draft.ok) {
      setFormError(draft.error);
      return;
    }
    setTesting(true);
    try {
      const res = await testSocks5ProxySmart({ ...draft.config, enabled: true });
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'SOCKS5 代理连通性测试失败',
      });
    } finally {
      setTesting(false);
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const draft = buildValidatedDraft();
    if (!draft.ok) {
      setFormError(draft.error);
      return;
    }
    onSave(draft.config);
    onClose();
  }

  return (
    <AnimatedModalShell
      open={open}
      onClose={onClose}
      ariaLabelledBy="socks5-proxy-modal-title"
      maxWidthClass="sm:max-w-lg"
    >
      <form onSubmit={handleSubmit} className="flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-slate-200 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 transition-colors ${
                enabled
                  ? 'bg-violet-100 text-violet-700 border border-violet-200'
                  : 'bg-slate-100 text-slate-600 border border-slate-200'
              }`}
            >
              <Network className="w-4 h-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2
                id="socks5-proxy-modal-title"
                className="text-sm sm:text-base font-bold text-slate-900 truncate"
              >
                SOCKS5 代理分流设置
              </h2>
              <p className="text-[11px] text-slate-500 truncate">
                按网站自由切换代理/直连，主页功能默认走代理通道
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="关闭代理设置"
            className="w-8 h-8 rounded-lg inline-flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-5 py-4 space-y-4">
          {/* Master switch */}
          <div
            className={`rounded-xl border p-3.5 transition-colors ${
              enabled
                ? 'bg-violet-50/70 border-violet-200'
                : 'bg-slate-50 border-slate-200'
            }`}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900">
                    SOCKS5 全局代理总开关
                  </span>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-semibold leading-none border ${
                      enabled
                        ? 'bg-violet-100 text-violet-800 border-violet-300'
                        : 'bg-slate-200/80 text-slate-600 border-slate-300'
                    }`}
                  >
                    {enabled ? '已开启' : '已关闭'}
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-600 leading-relaxed">
                  {enabled
                    ? '主页 4 个选项卡、GitHub 同步、云端字幕与版本更新均默认走代理；各网站条目可单独点击紫/灰标志切换代理或默认直连。'
                    : '关闭后所有请求均走软件默认网络路由，主页选项卡与各网站条目不显示任何代理标志。'}
                </p>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={enabled}
                aria-label="切换 SOCKS5 代理总开关"
                data-testid="socks5-master-toggle"
                onClick={() => {
                  setEnabled((prev) => !prev);
                  setTestResult(null);
                }}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-600 focus-visible:ring-offset-2 ${
                  enabled ? 'bg-violet-600' : 'bg-slate-300'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-sm transition-transform ${
                    enabled ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>
          </div>

          {/* Host & Port */}
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-2.5">
              <div className="col-span-2">
                <label
                  htmlFor="socks5-host-input"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  SOCKS5 主机地址
                </label>
                <input
                  id="socks5-host-input"
                  type="text"
                  value={host}
                  onChange={(e) => {
                    setHost(e.target.value);
                    setFormError(null);
                    setTestResult(null);
                  }}
                  placeholder="127.0.0.1"
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full h-9 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:border-violet-600 focus:outline-none focus:ring-2 focus:ring-violet-600/20"
                />
              </div>

              <div className="col-span-1">
                <label
                  htmlFor="socks5-port-input"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  端口
                </label>
                <input
                  id="socks5-port-input"
                  type="number"
                  min={1}
                  max={65535}
                  value={portText}
                  onChange={(e) => {
                    setPortText(e.target.value);
                    setFormError(null);
                    setTestResult(null);
                  }}
                  placeholder="10808"
                  className="w-full h-9 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono tabular-nums text-slate-900 placeholder:text-slate-400 focus:border-violet-600 focus:outline-none focus:ring-2 focus:ring-violet-600/20"
                />
              </div>
            </div>

            {/* Common local SOCKS5 port presets */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-slate-500 mr-0.5">常用端口：</span>
              {PROXY_PORT_PRESETS.map((preset) => {
                const active = Number(portText) === preset.port;
                return (
                  <button
                    key={preset.port}
                    type="button"
                    onClick={() => {
                      if (!host.trim()) setHost(DEFAULT_PROXY_CONFIG.host);
                      setPortText(String(preset.port));
                      setFormError(null);
                      setTestResult(null);
                    }}
                    className={`px-2 py-1 rounded-md text-[11px] font-medium border transition-colors tabular-nums ${
                      active
                        ? 'bg-violet-100 text-violet-900 border-violet-300'
                        : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <span className="font-mono font-semibold">{preset.port}</span>
                    <span className="ml-1 text-slate-500">{preset.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Optional username / password */}
            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <button
                type="button"
                onClick={() => setShowAuth((v) => !v)}
                className="w-full px-3 py-2 flex items-center justify-between text-xs font-medium text-slate-700 bg-slate-50/70 hover:bg-slate-100/70 transition-colors"
              >
                <span>代理认证（可选，本机客户端通常留空）</span>
                {showAuth ? (
                  <ChevronDown className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
                )}
              </button>

              {showAuth && (
                <div className="p-3 grid grid-cols-1 sm:grid-cols-2 gap-2.5 bg-white border-t border-slate-200">
                  <div>
                    <label
                      htmlFor="socks5-user-input"
                      className="block text-[11px] font-medium text-slate-600 mb-1"
                    >
                      用户名
                    </label>
                    <input
                      id="socks5-user-input"
                      type="text"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="留空表示无认证"
                      autoComplete="off"
                      className="w-full h-8 rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-violet-600 focus:outline-none focus:ring-2 focus:ring-violet-600/20"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="socks5-pass-input"
                      className="block text-[11px] font-medium text-slate-600 mb-1"
                    >
                      密码
                    </label>
                    <div className="relative">
                      <input
                        id="socks5-pass-input"
                        type={showPassword ? 'text' : 'password'}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="可选"
                        autoComplete="new-password"
                        className="w-full h-8 rounded-lg border border-slate-300 bg-white pl-2.5 pr-8 text-xs text-slate-900 placeholder:text-slate-400 focus:border-violet-600 focus:outline-none focus:ring-2 focus:ring-violet-600/20"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((v) => !v)}
                        aria-label={showPassword ? '隐藏密码' : '显示密码'}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                      >
                        {showPassword ? (
                          <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                        ) : (
                          <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Live SOCKS5 connectivity test */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <button
                type="button"
                onClick={() => void handleTestConnection()}
                disabled={testing}
                data-testid="socks5-test-btn"
                className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-violet-300 bg-violet-50 text-violet-800 hover:bg-violet-100 disabled:opacity-60 text-xs font-medium transition-colors"
              >
                {testing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Zap className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>{testing ? '握手测试中...' : '测试 SOCKS5 连通性'}</span>
              </button>

              {testResult && (
                <div
                  role="status"
                  className={`inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1 rounded-md border ${
                    testResult.ok
                      ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                      : 'bg-red-50 text-red-700 border-red-200'
                  }`}
                >
                  {testResult.ok ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" aria-hidden="true" />
                      <span className="tabular-nums">
                        SOCKS5 握手成功
                        {typeof testResult.latencyMs === 'number' ? ` · ${testResult.latencyMs} ms` : ''}
                      </span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0" aria-hidden="true" />
                      <span className="break-all">{testResult.message || '连接失败'}</span>
                    </>
                  )}
                </div>
              )}
            </div>

            {formError && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 flex items-center gap-1.5"
              >
                <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>{formError}</span>
              </div>
            )}
          </div>

          {/* Per-site split routing summary & bulk toggle */}
          {totalSites > 0 && (
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-medium text-slate-700">
                  当前仓库「{workspaceLabel}」分流统计
                </div>
                <div className="flex items-center gap-2 text-[11px] tabular-nums">
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-violet-100 text-violet-900 border border-violet-300 font-semibold">
                    <Globe className="w-3 h-3" aria-hidden="true" />
                    代理 {proxySiteCount} 站
                  </span>
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-300 font-semibold">
                    <Route className="w-3 h-3" aria-hidden="true" />
                    直连 {directSiteCount} 站
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onBulkSetWorkspaceProxy(true)}
                  disabled={directSiteCount === 0}
                  className="flex-1 h-8 px-2.5 rounded-lg border border-violet-200 bg-white text-violet-800 hover:bg-violet-50 disabled:opacity-45 text-xs font-medium transition-colors"
                >
                  全部设为走代理
                </button>
                <button
                  type="button"
                  onClick={() => onBulkSetWorkspaceProxy(false)}
                  disabled={proxySiteCount === 0}
                  className="flex-1 h-8 px-2.5 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-45 text-xs font-medium transition-colors"
                >
                  全部设为默认直连
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-4 sm:px-5 py-3 border-t border-slate-200 bg-slate-50/60 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="h-9 px-3.5 rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 text-xs sm:text-sm font-medium transition-colors"
          >
            取消
          </button>
          <button
            type="submit"
            data-testid="socks5-save-btn"
            className="h-9 px-4 rounded-lg bg-violet-600 text-white hover:bg-violet-700 active:scale-[0.98] text-xs sm:text-sm font-medium transition-all"
          >
            保存并应用
          </button>
        </div>
      </form>
    </AnimatedModalShell>
  );
}
