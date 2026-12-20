import { useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Loader2,
  ShieldCheck,
} from 'lucide-react';
import {
  generateAndroidKeystore,
  generateStrongKeystorePassword,
  type GeneratedKeystore,
} from '../lib/keystoreGenerator';

export function KeystoreGeneratorCard() {
  const [open, setOpen] = useState(false);
  const [alias, setAlias] = useState('cloudstream_forge');
  const [password, setPassword] = useState(() => generateStrongKeystorePassword(20));
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<GeneratedKeystore | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  async function copyValue(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      setError('当前环境阻止自动复制，请长按文本框手动全选复制。');
    }
  }

  async function handleGenerate() {
    setError(null);
    setGenerating(true);
    try {
      const ks = await generateAndroidKeystore({ alias, password });
      setResult(ks);
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成签名文件失败，请重试。');
    } finally {
      setGenerating(false);
    }
  }

  function handleDownload() {
    if (!result) return;
    const copy = new Uint8Array(result.bytes.byteLength);
    copy.set(result.bytes);
    const blob = new Blob([copy], { type: 'application/x-pkcs12' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = result.filename;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <section
      aria-label="手机端生成 APK 签名密钥"
      className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-3"
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        data-testid="toggle-keystore-generator-btn"
        className="w-full flex items-center justify-between gap-3 text-left"
      >
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" aria-hidden="true" />
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              没有电脑？在手机本地一键生成 APK 签名 Secrets
            </h2>
            <p className="mt-0.5 text-xs text-slate-600">
              100% 在本机生成标准 PKCS#12 (.p12) 签名证书（不上传任何服务器），直接一键复制 4 项 GitHub Actions Secrets，彻底解决覆盖安装冲突。
            </p>
          </div>
        </div>
        {open ? (
          <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
        )}
      </button>

      {open && (
        <div className="pt-3 border-t border-slate-100 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="ks-alias-input"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                别名（Alias）
              </label>
              <input
                id="ks-alias-input"
                type="text"
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
                placeholder="cloudstream_forge"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>
            <div>
              <label
                htmlFor="ks-password-input"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                签名密码（至少 6 位，已自动随机生成）
              </label>
              <div className="flex gap-2">
                <input
                  id="ks-password-input"
                  type="text"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="flex-1 min-w-0 rounded-lg border border-slate-300 px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setPassword(generateStrongKeystorePassword(20))}
                  className="px-2.5 py-2 text-xs rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                >
                  随机
                </button>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleGenerate}
              disabled={generating}
              data-testid="generate-keystore-btn"
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 transition-colors whitespace-nowrap"
            >
              {generating ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  <span>本机生成中（约 2-5 秒）...</span>
                </>
              ) : (
                <>
                  <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                  <span>{result ? '重新生成签名密钥' : '生成 4 项签名 Secrets'}</span>
                </>
              )}
            </button>
            {result && (
              <button
                type="button"
                onClick={handleDownload}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                <span>下载 {result.filename} 备份</span>
              </button>
            )}
          </div>

          {error && (
            <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              {error}
            </p>
          )}

          {result && (
            <div
              data-testid="generated-keystore-result"
              className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-4 space-y-3"
            >
              <div className="text-xs text-slate-700 space-y-1">
                <p className="font-semibold text-emerald-900">
                  已在本机生成完毕（有效期 {result.validFrom} 至 {result.validTo}）
                </p>
                <p className="font-mono text-[11px] text-slate-600 break-all">
                  SHA-256 指纹：{result.sha256Fingerprint}
                </p>
                <p className="text-slate-600">
                  打开 GitHub 仓库 → <strong>Settings → Secrets and variables → Actions → New repository secret</strong>，依次粘贴下面 4 项即可：
                </p>
              </div>

              <div className="space-y-2">
                {(
                  [
                    ['ANDROID_KEYSTORE_BASE64', result.base64],
                    ['ANDROID_KEYSTORE_PASSWORD', result.password],
                    ['ANDROID_KEY_ALIAS', result.alias],
                    ['ANDROID_KEY_PASSWORD', result.password],
                  ] as const
                ).map(([secretName, secretVal]) => (
                  <div key={secretName} className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-mono font-semibold text-slate-800">
                        {secretName}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyValue(secretName, secretVal)}
                        className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                      >
                        {copiedKey === secretName ? (
                          <>
                            <Check className="w-3 h-3 text-emerald-600" aria-hidden="true" />
                            <span>已复制</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" aria-hidden="true" />
                            <span>复制值</span>
                          </>
                        )}
                      </button>
                    </div>
                    <input
                      type="text"
                      readOnly
                      value={secretVal}
                      aria-label={secretName}
                      className="w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-mono text-slate-700"
                    />
                  </div>
                ))}
              </div>

              <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5">
                请务必下载并保存好 <strong>{result.filename}</strong> 和密码，且不要上传到公开仓库或发到聊天里。填好这 4 项后重新运行一次 APK 构建（首次切换需卸载旧版装一次，之后即可永久覆盖安装）。
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
