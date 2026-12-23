import { Check, FolderSearch, Play } from 'lucide-react';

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
 * Two visually distinct, high-contrast Check indicators:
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
    : '尚未嗅探或实测到可用的搜索目录';

  const playbackTitle = playbackVerified
    ? `正片播放链接已解密并校验可播${playbackHint ? `：${playbackHint}` : ''}${fromMemory ? '（历史记忆）' : ''}`
    : playbackTrailerOnly
      ? '仅捕获到样片/短片或疑似广告，暂未捕获正片'
      : '尚未解密出实测可播的正片链接';

  const badgeBase = isCompact
    ? 'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold leading-none border transition-colors whitespace-nowrap shrink-0'
    : 'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-semibold leading-none border transition-colors whitespace-nowrap shrink-0';

  const circleBase = isCompact ? 'w-3.5 h-3.5' : 'w-4 h-4';
  const checkIcon = isCompact ? 'w-2.5 h-2.5 stroke-[3.2]' : 'w-2.5 h-2.5 stroke-[3.2]';

  return (
    <div
      className="inline-flex flex-wrap items-center gap-1.5 max-w-full"
      data-testid="site-check-badges"
      aria-label={`验证状态：${searchVerified ? '目录已通过' : '目录待验证'}，${
        playbackVerified ? '播放已解密' : playbackTrailerOnly ? '仅捕获样片' : '播放待解密'
      }`}
    >
      {/* Check 1: Search Directory Verified (Distinct Sky-Blue Solid Check) */}
      <span
        title={searchTitle}
        data-check="search"
        data-verified={searchVerified ? 'true' : 'false'}
        className={`${badgeBase} ${
          searchVerified
            ? 'bg-sky-100 text-sky-900 border-sky-300'
            : 'bg-slate-100 text-slate-600 border-slate-300'
        }`}
      >
        {searchVerified ? (
          <span
            className={`inline-flex items-center justify-center ${circleBase} rounded-full bg-sky-600 text-white shrink-0`}
          >
            <Check className={checkIcon} aria-hidden="true" />
          </span>
        ) : (
          <FolderSearch className="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true" />
        )}
        <span>{isCompact ? '目录' : searchVerified ? '目录已通过' : '待验证目录'}</span>
      </span>

      {/* Check 2: Playable Video Decrypted (Distinct Emerald-Green Solid Check) */}
      <span
        title={playbackTitle}
        data-check="playback"
        data-verified={playbackVerified ? 'true' : 'false'}
        className={`${badgeBase} ${
          playbackVerified
            ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
            : playbackTrailerOnly
              ? 'bg-amber-100 text-amber-900 border-amber-300'
              : 'bg-slate-100 text-slate-600 border-slate-300'
        }`}
      >
        {playbackVerified ? (
          <span
            className={`inline-flex items-center justify-center ${circleBase} rounded-full bg-emerald-600 text-white shrink-0`}
          >
            <Check className={checkIcon} aria-hidden="true" />
          </span>
        ) : (
          <Play
            className={`w-3 h-3 shrink-0 ${
              playbackTrailerOnly ? 'text-amber-700' : 'text-slate-500'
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

      {/* Distinct completion pill when both checks pass */}
      {bothVerified && (
        <span
          title="目录验证与正片播放解密均已实测通过"
          className={`inline-flex items-center gap-0.5 rounded-md font-bold leading-none bg-slate-900 text-white whitespace-nowrap shrink-0 ${
            isCompact ? 'px-1.5 py-0.5 text-[10px]' : 'px-2 py-1 text-[11px]'
          }`}
        >
          <span>双✓全通</span>
        </span>
      )}
    </div>
  );
}
