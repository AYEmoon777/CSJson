export interface PipRect {
  x: number;
  y: number;
  width: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export const PIP_MIN_WIDTH = 160;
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
