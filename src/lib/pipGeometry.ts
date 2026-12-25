export interface PipRect {
  x: number;
  y: number;
  width: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export const PIP_MIN_WIDTH = 140;
export const PIP_MAX_WIDTH = 760;
export const PIP_SAFE_MARGIN = 8;
export const PIP_DEFAULT_HEADER_HEIGHT = 34;

export function sanitizeAspectRatio(videoWidth: number, videoHeight: number): number {
  if (
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0
  ) {
    return 16 / 9;
  }
  const raw = videoWidth / videoHeight;
  return Math.min(2.8, Math.max(0.45, raw));
}

export function formatAspectRatioLabel(videoWidth: number, videoHeight: number): string {
  if (videoWidth <= 0 || videoHeight <= 0) return '';
  const ratio = videoWidth / videoHeight;
  const presets: Array<{ value: number; label: string }> = [
    { value: 16 / 9, label: '16:9' },
    { value: 4 / 3, label: '4:3' },
    { value: 1, label: '1:1' },
    { value: 9 / 16, label: '9:16' },
    { value: 3 / 4, label: '3:4' },
    { value: 21 / 9, label: '21:9' },
    { value: 16 / 10, label: '16:10' },
  ];
  for (const preset of presets) {
    if (Math.abs(ratio - preset.value) / preset.value <= 0.06) {
      return preset.label;
    }
  }
  return ratio >= 1 ? `${ratio.toFixed(1)}:1` : `1:${(1 / ratio).toFixed(1)}`;
}

export function getMaxPipWidth(
  viewport: ViewportSize,
  aspectRatio: number,
  headerHeight = PIP_DEFAULT_HEADER_HEIGHT
): number {
  const safeRatio = Math.min(2.8, Math.max(0.45, aspectRatio || 16 / 9));
  const maxByViewportWidth = Math.max(PIP_MIN_WIDTH, viewport.width - PIP_SAFE_MARGIN * 2);
  const availVideoHeight = Math.max(90, viewport.height - PIP_SAFE_MARGIN * 2 - headerHeight);
  const maxByViewportHeight = Math.max(PIP_MIN_WIDTH, availVideoHeight * safeRatio);
  return Math.floor(Math.min(PIP_MAX_WIDTH, maxByViewportWidth, maxByViewportHeight));
}

export function clampPipRect(
  rect: PipRect,
  viewport: ViewportSize,
  aspectRatio: number,
  headerHeight = PIP_DEFAULT_HEADER_HEIGHT
): PipRect {
  const safeRatio = Math.min(2.8, Math.max(0.45, aspectRatio || 16 / 9));
  const maxWidth = getMaxPipWidth(viewport, safeRatio, headerHeight);
  const width = Math.round(Math.min(maxWidth, Math.max(PIP_MIN_WIDTH, rect.width)));
  const totalHeight = Math.round(width / safeRatio + headerHeight);

  const maxX = Math.max(PIP_SAFE_MARGIN, viewport.width - width - PIP_SAFE_MARGIN);
  const maxY = Math.max(PIP_SAFE_MARGIN, viewport.height - totalHeight - PIP_SAFE_MARGIN);

  return {
    x: Math.round(Math.min(maxX, Math.max(PIP_SAFE_MARGIN, rect.x))),
    y: Math.round(Math.min(maxY, Math.max(PIP_SAFE_MARGIN, rect.y))),
    width,
  };
}

export function getDefaultPipRect(
  viewport: ViewportSize,
  aspectRatio: number,
  preferredWidth?: number | null,
  headerHeight = PIP_DEFAULT_HEADER_HEIGHT
): PipRect {
  const safeRatio = Math.min(2.8, Math.max(0.45, aspectRatio || 16 / 9));
  const baseWidth =
    preferredWidth && Number.isFinite(preferredWidth) && preferredWidth >= PIP_MIN_WIDTH
      ? preferredWidth
      : viewport.width < 640
        ? Math.min(320, Math.round(viewport.width * 0.66))
        : 360;
  const maxWidth = getMaxPipWidth(viewport, safeRatio, headerHeight);
  const width = Math.round(Math.min(maxWidth, Math.max(PIP_MIN_WIDTH, baseWidth)));
  const totalHeight = Math.round(width / safeRatio + headerHeight);

  return clampPipRect(
    {
      x: viewport.width - width - 12,
      y: viewport.height - totalHeight - 16,
      width,
    },
    viewport,
    safeRatio,
    headerHeight
  );
}

export function resizePipFromCorner(
  startRect: PipRect,
  corner: 'bottom-right' | 'bottom-left',
  deltaX: number,
  deltaY: number,
  viewport: ViewportSize,
  aspectRatio: number,
  headerHeight = PIP_DEFAULT_HEADER_HEIGHT
): PipRect {
  const safeRatio = Math.min(2.8, Math.max(0.45, aspectRatio || 16 / 9));
  const horizontalDelta = corner === 'bottom-right' ? deltaX : -deltaX;
  const projectedByY = deltaY * safeRatio;
  // Blend horizontal & vertical gesture smoothly by picking the stronger intent axis
  const effectiveDelta =
    Math.abs(horizontalDelta) >= Math.abs(projectedByY) ? horizontalDelta : projectedByY;
  const rawWidth = startRect.width + effectiveDelta;
  const maxWidth = getMaxPipWidth(viewport, safeRatio, headerHeight);

  let nextWidth = Math.round(Math.min(maxWidth, Math.max(PIP_MIN_WIDTH, rawWidth)));
  let nextX = startRect.x;

  if (corner === 'bottom-left') {
    const rightEdge = startRect.x + startRect.width;
    const maxAnchoredWidth = Math.max(PIP_MIN_WIDTH, rightEdge - PIP_SAFE_MARGIN);
    nextWidth = Math.min(nextWidth, maxAnchoredWidth);
    nextX = rightEdge - nextWidth;
  } else {
    const maxAnchoredWidth = Math.max(
      PIP_MIN_WIDTH,
      viewport.width - PIP_SAFE_MARGIN - startRect.x
    );
    nextWidth = Math.min(nextWidth, maxAnchoredWidth);
  }

  return clampPipRect(
    {
      x: nextX,
      y: startRect.y,
      width: nextWidth,
    },
    viewport,
    safeRatio,
    headerHeight
  );
}

export interface YoutubeTransitionFrame {
  x: number;
  y: number;
  width: number;
  videoHeight: number;
  headerHeight: number;
  totalHeight: number;
  borderRadius: number;
  shadowOpacity: number;
  rightEdge: number;
}

export interface CompanionListMotion {
  translateY: number;
  opacity: number;
  pointerEvents: 'auto' | 'none';
}

export interface SpringStepInput {
  value: number;
  target: number;
  velocity: number;
}

export interface SpringStepOutput {
  value: number;
  velocity: number;
  settled: boolean;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function getYoutubeExpandedWidth(viewport: ViewportSize): number {
  if (viewport.width < 1024) {
    return Math.max(PIP_MIN_WIDTH, Math.round(viewport.width));
  }
  return Math.max(PIP_MIN_WIDTH, Math.min(1040, Math.round(viewport.width - 48)));
}

export function getYoutubeMiniWidth(
  viewport: ViewportSize,
  aspectRatio: number,
  headerHeight = PIP_DEFAULT_HEADER_HEIGHT,
  preferredWidth?: number | null
): number {
  const safeRatio = Math.min(2.8, Math.max(0.45, aspectRatio || 16 / 9));
  const halfScreenDefault =
    viewport.width < 640
      ? Math.round(viewport.width / 2)
      : Math.min(340, Math.round(viewport.width / 2));
  const target =
    preferredWidth && Number.isFinite(preferredWidth) && preferredWidth >= PIP_MIN_WIDTH
      ? preferredWidth
      : halfScreenDefault;
  const maxWidth = getMaxPipWidth(viewport, safeRatio, headerHeight);
  return Math.round(Math.min(maxWidth, Math.max(PIP_MIN_WIDTH, target)));
}

export function getYoutubeExpandedRect(params: {
  viewport: ViewportSize;
  aspectRatio: number;
  topBarBottom: number;
  headerHeight?: number;
}): YoutubeTransitionFrame {
  const safeRatio = Math.min(2.8, Math.max(0.45, params.aspectRatio || 16 / 9));
  const headerHeight = params.headerHeight ?? PIP_DEFAULT_HEADER_HEIGHT;
  const width = getYoutubeExpandedWidth(params.viewport);
  // Keep video from consuming the entire short viewport while preserving aspect ratio
  const maxVideoH = Math.max(140, Math.round((params.viewport.height - params.topBarBottom) * 0.52));
  const rawVideoH = width / safeRatio;
  const videoHeight = Math.round(Math.min(maxVideoH, rawVideoH));
  const x = params.viewport.width < 1024 ? 0 : Math.round((params.viewport.width - width) / 2);
  const y = Math.max(0, Math.round(params.topBarBottom));
  return {
    x,
    y,
    width,
    videoHeight,
    headerHeight,
    totalHeight: videoHeight + headerHeight,
    borderRadius: 0,
    shadowOpacity: 0,
    rightEdge: x + width,
  };
}

export function getYoutubeMiniRect(params: {
  viewport: ViewportSize;
  aspectRatio: number;
  headerHeight?: number;
  preferredWidth?: number | null;
  bottomMargin?: number;
  rightMargin?: number;
}): YoutubeTransitionFrame {
  const safeRatio = Math.min(2.8, Math.max(0.45, params.aspectRatio || 16 / 9));
  const headerHeight = params.headerHeight ?? PIP_DEFAULT_HEADER_HEIGHT;
  const rightMargin = params.rightMargin ?? (params.viewport.width < 640 ? 10 : 16);
  const bottomMargin = params.bottomMargin ?? (params.viewport.width < 640 ? 16 : 20);
  const width = getYoutubeMiniWidth(params.viewport, safeRatio, headerHeight, params.preferredWidth);
  const videoHeight = Math.round(width / safeRatio);
  const totalHeight = videoHeight + headerHeight;
  const x = Math.max(PIP_SAFE_MARGIN, Math.round(params.viewport.width - width - rightMargin));
  const y = Math.max(
    PIP_SAFE_MARGIN,
    Math.round(params.viewport.height - totalHeight - bottomMargin)
  );
  return {
    x,
    y,
    width,
    videoHeight,
    headerHeight,
    totalHeight,
    borderRadius: 14,
    shadowOpacity: 1,
    rightEdge: x + width,
  };
}

/**
 * Computes the YouTube drag-to-minimize frame at progress ∈ [0, 1].
 * - At progress = 0: flush below TopBar bottom edge.
 * - While moving 0 -> 1: right edge hugs screen right and scales down proportionally
 *   to a crisp small-medium floating window in the bottom-right corner.
 * - When customMiniRect is passed (e.g. expanding back from a user-dragged spot),
 *   it interpolates seamlessly back along the direct path to the top-docked slot.
 */
export function computeYoutubeTransitionFrame(params: {
  progress: number;
  viewport: ViewportSize;
  aspectRatio: number;
  topBarBottom: number;
  expandedHeaderHeight?: number;
  miniHeaderHeight?: number;
  preferredMiniWidth?: number | null;
  customMiniRect?: PipRect | null;
}): YoutubeTransitionFrame {
  const t = clamp01(params.progress);
  const safeRatio = Math.min(2.8, Math.max(0.45, params.aspectRatio || 16 / 9));
  const expH = params.expandedHeaderHeight ?? PIP_DEFAULT_HEADER_HEIGHT;
  const miniH = params.miniHeaderHeight ?? 30;

  const expanded = getYoutubeExpandedRect({
    viewport: params.viewport,
    aspectRatio: safeRatio,
    topBarBottom: params.topBarBottom,
    headerHeight: expH,
  });
  const baseMini = getYoutubeMiniRect({
    viewport: params.viewport,
    aspectRatio: safeRatio,
    headerHeight: miniH,
    preferredWidth: params.preferredMiniWidth,
  });

  const mini: YoutubeTransitionFrame = params.customMiniRect
    ? (() => {
        const clamped = clampPipRect(params.customMiniRect, params.viewport, safeRatio, miniH);
        const videoHeight = Math.round(clamped.width / safeRatio);
        return {
          x: clamped.x,
          y: clamped.y,
          width: clamped.width,
          videoHeight,
          headerHeight: miniH,
          totalHeight: videoHeight + miniH,
          borderRadius: 14,
          shadowOpacity: 1,
          rightEdge: clamped.x + clamped.width,
        };
      })()
    : baseMini;

  // Ease right-edge gently inward only near the bottom so it hugs the screen right edge during shrink
  const rightProgress = Math.pow(t, 1.35);
  const rightEdge = lerp(expanded.rightEdge, mini.rightEdge, rightProgress);
  const width = lerp(expanded.width, mini.width, t);
  const videoHeight = lerp(expanded.videoHeight, mini.videoHeight, t);
  const headerHeight = lerp(expanded.headerHeight, mini.headerHeight, t);
  const x = params.customMiniRect
    ? lerp(expanded.x, mini.x, t)
    : rightEdge - width;
  const y = lerp(expanded.y, mini.y, t);

  return {
    x: Math.round(x * 10) / 10,
    y: Math.round(y * 10) / 10,
    width: Math.round(width * 10) / 10,
    videoHeight: Math.round(videoHeight * 10) / 10,
    headerHeight: Math.round(headerHeight * 10) / 10,
    totalHeight: Math.round((videoHeight + headerHeight) * 10) / 10,
    borderRadius: Math.round(lerp(0, 14, t) * 10) / 10,
    shadowOpacity: Math.round(clamp01(t * 1.15) * 1000) / 1000,
    rightEdge: Math.round((x + width) * 10) / 10,
  };
}

/**
 * Companion history list motion beneath the YouTube expanded player:
 * slides slightly downward and rapidly fades out as the player moves toward the bottom-right.
 */
export function computeCompanionListMotion(progress: number): CompanionListMotion {
  const t = clamp01(progress);
  const fadeWindow = 0.56;
  const normFade = clamp01(t / fadeWindow);
  const opacity = normFade >= 1 ? 0 : Math.max(0, 1 - Math.pow(normFade, 1.25));
  const translateY = Math.round(Math.min(1, t / 0.72) * 52 * 10) / 10;
  return {
    translateY,
    opacity: Math.round(opacity * 1000) / 1000,
    pointerEvents: t < 0.14 ? 'auto' : 'none',
  };
}

/**
 * iOS-style rubber-band resistance when dragging a floating mini-player past a screen edge.
 */
export function applyRubberBand(overshoot: number, dimension: number, coeff = 0.52): number {
  if (!Number.isFinite(overshoot) || overshoot === 0) return 0;
  const safeDim = Math.max(60, dimension);
  const abs = Math.abs(overshoot);
  const banded = (safeDim * abs * coeff) / (safeDim + abs * coeff);
  return overshoot < 0 ? -banded : banded;
}

export function getMiniPipBounds(
  rectWidth: number,
  viewport: ViewportSize,
  aspectRatio: number,
  headerHeight = PIP_DEFAULT_HEADER_HEIGHT,
  topSafeInset = PIP_SAFE_MARGIN
): { minX: number; maxX: number; minY: number; maxY: number; width: number; totalHeight: number } {
  const safeRatio = Math.min(2.8, Math.max(0.45, aspectRatio || 16 / 9));
  const maxWidth = getMaxPipWidth(viewport, safeRatio, headerHeight);
  const width = Math.round(Math.min(maxWidth, Math.max(PIP_MIN_WIDTH, rectWidth)));
  const totalHeight = Math.round(width / safeRatio + headerHeight);
  const minX = PIP_SAFE_MARGIN;
  const maxX = Math.max(minX, viewport.width - width - PIP_SAFE_MARGIN);
  const minY = Math.max(PIP_SAFE_MARGIN, topSafeInset);
  const maxY = Math.max(minY, viewport.height - totalHeight - PIP_SAFE_MARGIN);
  return { minX, maxX, minY, maxY, width, totalHeight };
}

export function applyRubberBandRect(
  rect: PipRect,
  viewport: ViewportSize,
  aspectRatio: number,
  headerHeight = PIP_DEFAULT_HEADER_HEIGHT,
  topSafeInset = PIP_SAFE_MARGIN
): PipRect {
  const bounds = getMiniPipBounds(rect.width, viewport, aspectRatio, headerHeight, topSafeInset);
  let x = rect.x;
  let y = rect.y;
  if (x < bounds.minX) {
    x = bounds.minX + applyRubberBand(x - bounds.minX, Math.max(120, viewport.width * 0.45));
  } else if (x > bounds.maxX) {
    x = bounds.maxX + applyRubberBand(x - bounds.maxX, Math.max(120, viewport.width * 0.45));
  }
  if (y < bounds.minY) {
    y = bounds.minY + applyRubberBand(y - bounds.minY, Math.max(120, viewport.height * 0.35));
  } else if (y > bounds.maxY) {
    y = bounds.maxY + applyRubberBand(y - bounds.maxY, Math.max(120, viewport.height * 0.35));
  }
  return {
    x: Math.round(x * 10) / 10,
    y: Math.round(y * 10) / 10,
    width: bounds.width,
  };
}

/**
 * Semi-implicit Euler step for a crisp underdamped spring (ζ ≈ 0.63 at stiffness=280, damping=21).
 */
export function stepDampedSpring(
  state: SpringStepInput,
  dtSeconds: number,
  stiffness = 280,
  damping = 21
): SpringStepOutput {
  const dt = Math.min(0.034, Math.max(0.001, dtSeconds));
  const displacement = state.value - state.target;
  const springForce = -stiffness * displacement;
  const dampingForce = -damping * state.velocity;
  const nextVelocity = state.velocity + (springForce + dampingForce) * dt;
  const nextValue = state.value + nextVelocity * dt;
  const settled = Math.abs(nextValue - state.target) < 0.35 && Math.abs(nextVelocity) < 4;
  return {
    value: settled ? state.target : nextValue,
    velocity: settled ? 0 : nextVelocity,
    settled,
  };
}

export function getTopBarBottomOffset(fallbackDesktop = 56, fallbackMobile = 102): number {
  if (typeof document === 'undefined') return fallbackMobile;
  const el = document.querySelector<HTMLElement>('[data-app-topbar="true"]');
  if (!el) return typeof window !== 'undefined' && window.innerWidth >= 768 ? fallbackDesktop : fallbackMobile;
  const bottom = Math.round(el.getBoundingClientRect().bottom);
  return bottom > 0 ? bottom : typeof window !== 'undefined' && window.innerWidth >= 768 ? fallbackDesktop : fallbackMobile;
}

export function hasPlayerCrossedScreenCenter(
  frameY: number,
  frameHeight: number,
  viewportHeight: number
): boolean {
  if (!Number.isFinite(frameY) || !Number.isFinite(frameHeight) || !Number.isFinite(viewportHeight)) {
    return false;
  }
  return frameY + frameHeight / 2 >= viewportHeight / 2;
}

/**
 * Returns true once the detail drawer's top edge (playerBottom + drawerOffsetY)
 * crosses the horizontal midpoint between the docked player's bottom edge and screen bottom.
 */
export function hasDrawerCrossedRegionCenter(
  drawerOffsetY: number,
  regionHeight: number
): boolean {
  if (!Number.isFinite(drawerOffsetY) || !Number.isFinite(regionHeight) || regionHeight <= 0) {
    return false;
  }
  return drawerOffsetY >= regionHeight / 2;
}

export interface PortraitFullscreenFrame {
  x: number;
  y: number;
  width: number;
  height: number;
  backdropOpacity: number;
  topCurtainOffset: number;
  sheetTranslateY: number;
  sheetScale: number;
  sheetOpacity: number;
  sheetPointerEvents: 'auto' | 'none';
}

/**
 * Computes pure borderless video & unified companion sheet (TitleInfoCard + History list)
 * geometry while pulling down from docked (p = 0) into portrait fullscreen (p = 1).
 * - Video glides straight from flush beneath TopBar to exact vertical center of viewport.
 * - TopBar/top area moves up and fades behind the black cinema stage.
 * - TitleInfoCard + remaining history scale slightly and fade out together as ONE GPU layer.
 */
export function computePortraitFullscreenFrame(params: {
  progress: number;
  viewport: ViewportSize;
  aspectRatio: number;
  topBarBottom: number;
}): PortraitFullscreenFrame {
  const t = clamp01(params.progress);
  const safeRatio = Math.min(2.8, Math.max(0.45, params.aspectRatio || 16 / 9));

  const docked = getYoutubeExpandedRect({
    viewport: params.viewport,
    aspectRatio: safeRatio,
    topBarBottom: params.topBarBottom,
    headerHeight: 0,
  });

  // Strict letterbox fit inside the full viewport (zero stretching!)
  let fsW = params.viewport.width;
  let fsH = fsW / safeRatio;
  if (fsH > params.viewport.height) {
    fsH = params.viewport.height;
    fsW = fsH * safeRatio;
  }
  const fsX = (params.viewport.width - fsW) / 2;
  const fsY = (params.viewport.height - fsH) / 2;

  const width = lerp(docked.width, fsW, t);
  const height = lerp(docked.videoHeight, fsH, t);
  const x = lerp(docked.x, fsX, t);
  const y = lerp(docked.y, fsY, t);

  const fadeNorm = clamp01(t / 0.62);
  const sheetOpacity = fadeNorm >= 1 ? 0 : Math.max(0, 1 - Math.pow(fadeNorm, 1.2));
  const sheetScale = lerp(1, 0.94, t);
  const sheetTranslateY = lerp(0, 56, t);

  return {
    x: Math.round(x * 10) / 10,
    y: Math.round(y * 10) / 10,
    width: Math.round(width * 10) / 10,
    height: Math.round(height * 10) / 10,
    backdropOpacity: Math.round(Math.pow(clamp01(t * 1.25), 0.78) * 1000) / 1000,
    topCurtainOffset: Math.round(-params.topBarBottom * t * 10) / 10,
    sheetTranslateY: Math.round(sheetTranslateY * 10) / 10,
    sheetScale: Math.round(sheetScale * 1000) / 1000,
    sheetOpacity: Math.round(sheetOpacity * 1000) / 1000,
    sheetPointerEvents: t < 0.1 ? 'auto' : 'none',
  };
}


