import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEvenSegments,
  scoreImageRgba,
  selectHighlightSegments,
} from './videoPreview.ts';

function makeSolidFrame(w: number, h: number, r: number, g: number, b: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = 255;
  }
  return buf;
}

function makeRichFrame(w: number, h: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const checker = (x + y) % 2 === 0;
      buf[i] = checker ? 220 : 35;
      buf[i + 1] = checker ? 95 : 185;
      buf[i + 2] = checker ? 40 : 210;
      buf[i + 3] = 255;
    }
  }
  return buf;
}

test('scoreImageRgba penalizes black fade frames and rewards sharp vibrant scenes', () => {
  const black = scoreImageRgba(makeSolidFrame(24, 16, 4, 4, 4), 24, 16);
  const flatGray = scoreImageRgba(makeSolidFrame(24, 16, 128, 128, 128), 24, 16);
  const vibrant = scoreImageRgba(makeRichFrame(24, 16), 24, 16);
  assert.ok(vibrant.score > flatGray.score, 'vibrant frame should outscore flat gray');
  assert.ok(flatGray.score >= black.score, 'flat gray should outscore black fade');
  assert.ok(vibrant.score > 40, `expected high score for rich frame, got ${vibrant.score}`);
});

test('selectHighlightSegments spreads top segments chronologically across story arcs', () => {
  const duration = 600;
  const scores = Array.from({ length: 12 }, (_, i) => ({
    timeSeconds: 30 + i * 48,
    lumaMean: 120,
    contrast: 50,
    saturation: 0.4,
    sharpness: 20,
    motionDelta: 10,
    score: i === 2 || i === 7 || i === 10 ? 92 : 40 + (i % 5) * 6,
  }));
  const segs = selectHighlightSegments(scores, duration, 21, 3.5);
  assert.ok(segs.length >= 4 && segs.length <= 6);
  for (let i = 1; i < segs.length; i++) {
    assert.ok(segs[i].startSeconds > segs[i - 1].startSeconds, 'segments must be chronological');
  }
  assert.equal(segs[0].tag, '开场');
  assert.ok(segs.some((s) => s.tag === '高潮'));
});

test('buildEvenSegments produces evenly spaced non-overlapping clips', () => {
  const segs = buildEvenSegments(300, 18, 3.5);
  assert.ok(segs.length >= 4);
  assert.ok(segs[0].startSeconds >= 0);
  assert.ok(segs[segs.length - 1].endSeconds <= 300);
  for (let i = 1; i < segs.length; i++) {
    assert.ok(segs[i].startSeconds > segs[i - 1].startSeconds);
  }
});
