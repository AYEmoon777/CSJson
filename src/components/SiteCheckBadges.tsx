import { Check, CircleCheck, FolderSearch, Play } from 'lucide-react';

export interface SiteCheckBadgesProps {
  /** Check 1: Search directory sniffed & verified */
  searchVerified: boolean;
  /** Check 2: Real full-length playable video stream decrypted & verified */
  playbackVerified: boolean;
  /** Optional: only trailer/short clip captured so far (distinct amber cue) */
  playbackTrailerOnly?: boolean;
  /** Optional: status came from persisted memory record rather than current session */
  fromMemory?: boolean;
  /** Compact for dense site list rows, comfortable for memory library & detail headers */
  size?: 'sm' | 'md';
  /** Optional tooltip details */
  searchHint?: string;
  playbackHint?: string;
}

/**
 * Two visually distinct, high-recognition Check indicators:
 * 1) Sky-blue Search Directory Check (目录✓)
 * 2) Emerald-green Playable Stream Check (播放✓)
 */
export function SiteCheckBadges({
  searchVerified,
  playbackVerified,
  playbackTrailerOnly = false,
  fromMemory = false,
  size = 'sm',
  searchHint,
  playbackHint,
}: SiteCheckBadgesProps) {
  const isCompact = size === 'sm';
  const bothVerified = searchVerified && playbackVerified;

  const searchTitle = searchVerified
    ? `目录已嗅探并实测可用${searchHint ? `：${searchHint}` : ''}${fromMemory ? '（历史记忆）' : ''}`
    : '尚未嗅探到实测可用的搜索目录';

  const playbackTitle = playbackVerified
    ? `正片播放链接已解密并校验可播${playbackHint ? `：${playbackHint}` : ''}${fromMemory ? '（历史记忆）' : ''}`
    : playbackTrailerOnly
      ? '仅捕获到样片/短片或疑似广告，暂未捕获正片'
      : '尚未解密出实测可播的正片链接';

  const badgeBase = isCompact
    ? 'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium leading-none border transition-colors whitespace-nowrap shrink-0'
    : 'inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium leading-none border transition-colors whitespace-nowrap shrink-0';

  return (
    <div
      className="inline-flex flex-wrap items-center gap-1.5 max-w-full"
      aria-label={`验证状态：${searchVerified ? '目录已嗅探' : '目录未嗅探'}，${
        playbackVerified ? '播放已解密' : playbackTrailerOnly ? '仅捕获样片' : '播放未解密'
      }`}
    >
      {/* Check 1: Search Directory Verified (Distinct Sky-Blue + FolderSearch + Check) */}
      <span
        title={searchTitle}
        data-check="search"
        data-verified={searchVerified ? 'true' : 'false'}
        className={`${badgeBase} ${
          searchVerified
            ? 'bg-sky-50 text-sky-800 border-sky-200/90'
            : 'bg-slate-50/80 text-slate-400 border-slate-200/80 border-dashed'
        }`}
      >
        {searchVerified ? (
          <span className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full bg-sky-600 text-white shrink-0">
            <Check className="w-2.5 h-2.5 stroke-[3]" aria-hidden="true" />
          </span>
        ) : (
          <FolderSearch className="w-3 h-3 text-slate-400 shrink-0" aria-hidden="true" />
        )}
        <span>{isCompact ? '目录' : searchVerified ? '目录已嗅探' : '待嗅探目录'}</span>
      </span>

      {/* Check 2: Playable Video Decrypted (Distinct Emerald-Green + Play/CircleCheck) */}
      <span
        title={playbackTitle}
        data-check="playback"
        data-verified={playbackVerified ? 'true' : 'false'}
        className={`${badgeBase} ${
          playbackVerified
            ? 'bg-emerald-50 text-emerald-800 border-emerald-200/90'
            : playbackTrailerOnly
              ? 'bg-amber-50 text-amber-800 border-amber-200/90'
              : 'bg-slate-50/80 text-slate-400 border-slate-200/80 border-dashed'
        }`}
      >
        {playbackVerified ? (
          <CircleCheck
            className={`${isCompact ? 'w-3.5 h-3.5' : 'w-4 h-4'} text-emerald-600 fill-emerald-600/15 shrink-0`}
            aria-hidden="true"
          />
        ) : (
          <Play
            className={`w-3 h-3 shrink-0 ${
              playbackTrailerOnly ? 'text-amber-600' : 'text-slate-400'
            }`}
            aria-hidden="true"
          />
        )}
        <span>
          {isCompact
            ? playbackTrailerOnly && !playbackVerified
              ? '仅样片'
              : '播放'
            : playbackVerified
              ? '播放已解密'
              : playbackTrailerOnly
                ? '仅捕获样片'
                : '待解密播放'}
        </span>
      </span>

      {/* Subtle completion accent when both checks are green-lit */}
      {bothVerified && !isCompact && (
        <span
          title="目录嗅探与正片播放解密均已实测通过"
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold leading-none bg-slate-900 text-white whitespace-nowrap shrink-0"
        >
          <span>双✓全通</span>
        </span>
      )}
    </div>
  );
}
