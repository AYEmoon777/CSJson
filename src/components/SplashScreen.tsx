import { useEffect, useState } from 'react';
import heroPrismArtwork from '../assets/images/studio_optical_prism_1797802232618.jpg';

interface SplashScreenProps {
  onFinish?: () => void;
  durationMs?: number;
}

/**
 * Refined light architectural launch splash screen using the bespoke optical-prism
 * studio artwork. Auto-dismisses quickly, supports immediate tap/key skip, and
 * honors prefers-reduced-motion.
 */
export function SplashScreen({ onFinish, durationMs = 1350 }: SplashScreenProps) {
  const [phase, setPhase] = useState<'enter' | 'visible' | 'exit'>('enter');
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    const enterTimer = window.setTimeout(() => setPhase('visible'), 20);
    const exitDelay = prefersReduced ? 450 : durationMs;
    const exitTimer = window.setTimeout(() => setPhase('exit'), exitDelay);
    const doneTimer = window.setTimeout(() => {
      onFinish?.();
    }, exitDelay + (prefersReduced ? 50 : 360));

    const handleKey = () => {
      setPhase('exit');
      window.setTimeout(() => onFinish?.(), 180);
    };
    window.addEventListener('keydown', handleKey, { once: true });

    return () => {
      window.clearTimeout(enterTimer);
      window.clearTimeout(exitTimer);
      window.clearTimeout(doneTimer);
      window.removeEventListener('keydown', handleKey);
    };
  }, [durationMs, onFinish]);

  function handleSkip() {
    if (phase === 'exit') return;
    setPhase('exit');
    window.setTimeout(() => onFinish?.(), 180);
  }

  const isExiting = phase === 'exit';
  const isEntered = phase !== 'enter';

  return (
    <div
      role="dialog"
      aria-label="云流源工坊启动画面"
      onClick={handleSkip}
      className={`fixed inset-0 z-50 bg-slate-50 flex flex-col justify-between p-5 sm:p-8 lg:p-10 cursor-pointer select-none transition-opacity duration-300 ease-out ${
        isExiting ? 'opacity-0 pointer-events-none' : 'opacity-100'
      }`}
    >
      {/* Top quiet brand bar */}
      <div
        className={`max-w-5xl w-full mx-auto flex items-center justify-between gap-4 transition-all duration-300 ease-out ${
          isEntered ? 'opacity-100 translate-y-0' : 'opacity-0 -translate-y-1.5'
        }`}
      >
        <div className="flex items-center gap-2.5">
          <img
            src="/app-icon.png"
            alt="云流源工坊"
            width={28}
            height={28}
            referrerPolicy="no-referrer"
            className="w-7 h-7 rounded-md object-cover shrink-0"
          />
          <span className="text-sm font-semibold tracking-tight text-slate-900">
            云流源工坊
          </span>
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            handleSkip();
          }}
          className="px-3 py-1.5 text-xs font-medium text-slate-500 hover:text-slate-900 transition-colors rounded-md"
        >
          跳过
        </button>
      </div>

      {/* Center framed optical-prism composition */}
      <div className="max-w-5xl w-full mx-auto my-auto py-6 sm:py-8">
        <div
          className={`bg-white border border-slate-200 rounded-2xl overflow-hidden grid grid-cols-1 md:grid-cols-12 items-stretch transition-all duration-500 ease-out ${
            isEntered
              ? 'opacity-100 translate-y-0 scale-100'
              : 'opacity-0 translate-y-3 scale-[0.985]'
          }`}
        >
          <div className="md:col-span-7 relative h-56 sm:h-72 md:h-80 lg:h-[360px] bg-slate-100 overflow-hidden">
            {!imageFailed ? (
              <img
                src={heroPrismArtwork}
                alt="精密金属电影镜头与光学棱镜折射深蓝光束"
                referrerPolicy="no-referrer"
                onError={() => setImageFailed(true)}
                className={`w-full h-full object-cover object-center transition-transform duration-1000 ease-out ${
                  isEntered ? 'scale-100' : 'scale-105'
                }`}
              />
            ) : (
              <div className="w-full h-full bg-gradient-to-br from-slate-100 via-slate-200 to-blue-100" />
            )}
          </div>

          <div className="md:col-span-5 p-6 sm:p-8 flex flex-col justify-between gap-6 bg-white border-t md:border-t-0 md:border-l border-slate-200">
            <div className="space-y-3">
              <div className="text-xs text-slate-500">
                CloudStream v3 规则提取与构建
              </div>
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-950 leading-[1.2] [text-wrap:balance]">
                光学级精准提取，直达可搜可播
              </h1>
              <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
                五层纯净分类识别 · 中英文搜片实测 · 一键同步构建扩展
              </p>
            </div>

            <div className="border-t border-slate-100 pt-4 flex items-center justify-between text-xs text-slate-500">
              <span>轻触屏幕立即进入</span>
              <span className="font-mono tabular-nums text-blue-700 font-medium">
                Studio
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Bottom hairline progress accent (compositor scaleX only) */}
      <div className="max-w-5xl w-full mx-auto">
        <div className="h-[2px] w-full bg-slate-200/80 rounded-full overflow-hidden">
          <div
            className="h-full bg-blue-600 origin-left transition-transform ease-linear"
            style={{
              transform: phase === 'enter' ? 'scaleX(0.08)' : 'scaleX(1)',
              transitionDuration: `${Math.max(300, durationMs - 80)}ms`,
            }}
          />
        </div>
      </div>
    </div>
  );
}
