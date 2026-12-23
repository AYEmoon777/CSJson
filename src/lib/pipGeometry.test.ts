import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampPipRect,
  formatAspectRatioLabel,
  getDefaultPipRect,
  getMaxPipWidth,
  PIP_MIN_WIDTH,
  resizePipFromCorner,
  sanitizeAspectRatio,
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
