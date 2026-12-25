import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyRubberBand,
  applyRubberBandRect,
  clampPipRect,
  computeCompanionListMotion,
  computePortraitFullscreenFrame,
  computeYoutubeTransitionFrame,
  formatAspectRatioLabel,
  getDefaultPipRect,
  getMaxPipWidth,
  hasDrawerCrossedRegionCenter,
  hasPlayerCrossedScreenCenter,
  PIP_MIN_WIDTH,
  resizePipFromCorner,
  sanitizeAspectRatio,
  stepDampedSpring,
} from './pipGeometry';

test('sanitizeAspectRatio and formatAspectRatioLabel handle common and extreme dimensions', () => {
  assert.equal(formatAspectRatioLabel(1920, 1080), '16:9');
  assert.equal(formatAspectRatioLabel(1080, 1920), '9:16');
  assert.equal(formatAspectRatioLabel(1024, 768), '4:3');
  assert.equal(formatAspectRatioLabel(1080, 1080), '1:1');
  assert.equal(formatAspectRatioLabel(2560, 1080), '21:9');
  assert.equal(formatAspectRatioLabel(0, 0), '');

  assert.equal(sanitizeAspectRatio(0, 1080), 16 / 9);
  assert.equal(sanitizeAspectRatio(100, 1000), 0.45);
  assert.equal(sanitizeAspectRatio(4000, 1000), 2.8);
});

test('getDefaultPipRect and clampPipRect keep landscape and portrait videos inside viewport', () => {
  const phone = { width: 390, height: 844 };
  const landscape = getDefaultPipRect(phone, 16 / 9);
  assert.ok(landscape.width >= PIP_MIN_WIDTH && landscape.width <= phone.width - 16);
  assert.ok(landscape.x >= 8 && landscape.x + landscape.width <= phone.width - 8);
  assert.ok(landscape.y >= 8 && landscape.y + landscape.width / (16 / 9) <= phone.height - 8);

  const portraitMax = getMaxPipWidth({ width: 800, height: 400 }, 9 / 16, 54);
  const portraitClamped = clampPipRect({ x: 100, y: 100, width: 600 }, { width: 800, height: 400 }, 9 / 16, 54);
  assert.equal(portraitClamped.width, portraitMax);
  assert.ok(portraitClamped.width / (9 / 16) + 54 <= 400 - 16 + 2);
});

test('resizePipFromCorner anchors opposite edge and clamps bounds', () => {
  const viewport = { width: 1024, height: 768 };
  const start = { x: 600, y: 400, width: 300 };

  // Bottom-left drag leftward grows width while keeping right edge fixed at 900
  const grownLeft = resizePipFromCorner(start, 'bottom-left', -80, 0, viewport, 16 / 9, 54);
  assert.equal(grownLeft.width, 380);
  assert.equal(grownLeft.x + grownLeft.width, 900);

  // Bottom-right drag rightward grows width while keeping left edge fixed at 600
  const grownRight = resizePipFromCorner(start, 'bottom-right', 60, 0, viewport, 16 / 9, 54);
  assert.equal(grownRight.width, 360);
  assert.equal(grownRight.x, 600);

  // Shrinking below minimum clamps cleanly at PIP_MIN_WIDTH
  const shrunk = resizePipFromCorner(start, 'bottom-right', -400, 0, viewport, 16 / 9, 54);
  assert.equal(shrunk.width, PIP_MIN_WIDTH);
});

test('computeYoutubeTransitionFrame hugs right edge and shrinks proportionally', () => {
  const phone = { width: 390, height: 844 };
  const start = computeYoutubeTransitionFrame({
    progress: 0,
    viewport: phone,
    aspectRatio: 16 / 9,
    topBarBottom: 100,
  });
  const mid = computeYoutubeTransitionFrame({
    progress: 0.5,
    viewport: phone,
    aspectRatio: 16 / 9,
    topBarBottom: 100,
  });
  const end = computeYoutubeTransitionFrame({
    progress: 1,
    viewport: phone,
    aspectRatio: 16 / 9,
    topBarBottom: 100,
  });

  assert.equal(start.x, 0);
  assert.equal(start.y, 100);
  assert.equal(start.width, 390);
  assert.equal(start.rightEdge, 390);
  assert.equal(start.borderRadius, 0);

  // Right edge stays tight to screen right edge while shrinking down
  assert.ok(mid.rightEdge >= 384 && mid.rightEdge <= 390);
  assert.ok(mid.width < start.width && mid.width > end.width);
  assert.ok(mid.y > start.y && mid.y < end.y);

  // Aspect ratio stays strictly proportional and default mobile mini width is exactly half screen width
  assert.ok(Math.abs(mid.width / mid.videoHeight - 16 / 9) < 0.05);
  assert.ok(Math.abs(end.width / end.videoHeight - 16 / 9) < 0.05);
  assert.equal(end.width, Math.round(phone.width / 2));
  assert.equal(end.borderRadius, 14);
  assert.equal(end.rightEdge, 380);
});

test('computeCompanionListMotion slides down and fades out quickly before halfway', () => {
  const open = computeCompanionListMotion(0);
  const early = computeCompanionListMotion(0.3);
  const done = computeCompanionListMotion(0.6);

  assert.equal(open.opacity, 1);
  assert.equal(open.translateY, 0);
  assert.equal(open.pointerEvents, 'auto');

  assert.ok(early.opacity > 0 && early.opacity < 0.6);
  assert.ok(early.translateY > 10);
  assert.equal(early.pointerEvents, 'none');

  assert.equal(done.opacity, 0);
  assert.equal(done.pointerEvents, 'none');
});

test('rubber-band resistance and damped spring bounce settle cleanly', () => {
  assert.ok(Math.abs(applyRubberBand(100, 390)) < 100);
  assert.ok(applyRubberBand(-100, 390) < 0 && applyRubberBand(-100, 390) > -100);

  const banded = applyRubberBandRect({ x: -80, y: 200, width: 220 }, { width: 390, height: 844 }, 16 / 9, 30);
  assert.ok(banded.x < 8 && banded.x > -80);

  let state = { value: -40, target: 8, velocity: 0 };
  let maxVal = -40;
  for (let i = 0; i < 80; i++) {
    const next = stepDampedSpring(state, 1 / 60);
    maxVal = Math.max(maxVal, next.value);
    state = { value: next.value, target: 8, velocity: next.velocity };
  }
  // Underdamped spring gently overshoots past target for tactile elasticity and settles at 8
  assert.ok(maxVal > 8);
  assert.equal(state.value, 8);
  assert.equal(state.velocity, 0);
});

test('computePortraitFullscreenFrame centers video with strict ratio and fades unified sheet', () => {
  const phone = { width: 390, height: 844 };
  const start = computePortraitFullscreenFrame({
    progress: 0,
    viewport: phone,
    aspectRatio: 16 / 9,
    topBarBottom: 100,
  });
  const mid = computePortraitFullscreenFrame({
    progress: 0.5,
    viewport: phone,
    aspectRatio: 16 / 9,
    topBarBottom: 100,
  });
  const end = computePortraitFullscreenFrame({
    progress: 1,
    viewport: phone,
    aspectRatio: 16 / 9,
    topBarBottom: 100,
  });

  // At rest: flush beneath top bar, sheet fully visible and unscaled
  assert.equal(start.y, 100);
  assert.equal(start.width, 390);
  assert.equal(start.sheetOpacity, 1);
  assert.equal(start.sheetScale, 1);
  assert.equal(start.sheetPointerEvents, 'auto');
  assert.equal(start.backdropOpacity, 0);

  // Mid pull: moving downward to center while unified sheet shrinks and fades
  assert.ok(mid.y > start.y && mid.y < end.y);
  assert.ok(mid.sheetOpacity < 1 && mid.sheetOpacity > 0);
  assert.ok(mid.sheetScale < 1 && mid.sheetScale > end.sheetScale);
  assert.equal(mid.sheetPointerEvents, 'none');

  // Fullscreen: vertically centered, strict 16:9 ratio, sheet hidden
  assert.ok(Math.abs(end.y - (844 - end.height) / 2) <= 1);
  assert.ok(Math.abs(end.width / end.height - 16 / 9) < 0.02);
  assert.equal(end.sheetOpacity, 0);
  assert.equal(end.backdropOpacity, 1);
  assert.ok(mid.backdropOpacity > 0.5 && mid.backdropOpacity < 1);
  assert.equal(end.topCurtainOffset, -100);
});

test('hasPlayerCrossedScreenCenter triggers only once player centerline reaches screen center', () => {
  // Phone viewport height 844 -> centerline is 422
  assert.equal(hasPlayerCrossedScreenCenter(102, 220, 844), false); // centerY = 212
  assert.equal(hasPlayerCrossedScreenCenter(311, 220, 844), false); // centerY = 421
  assert.equal(hasPlayerCrossedScreenCenter(312, 220, 844), true);  // centerY = 422
  assert.equal(hasPlayerCrossedScreenCenter(420, 180, 844), true);  // centerY = 510
});

test('hasDrawerCrossedRegionCenter triggers only once drawer top edge passes midpoint below docked player', () => {
  // Region from docked player bottom (324) to screen bottom (844) -> regionHeight = 520, midpoint offset = 260
  assert.equal(hasDrawerCrossedRegionCenter(0, 520), false);
  assert.equal(hasDrawerCrossedRegionCenter(259, 520), false);
  assert.equal(hasDrawerCrossedRegionCenter(260, 520), true);
  assert.equal(hasDrawerCrossedRegionCenter(380, 520), true);
});



