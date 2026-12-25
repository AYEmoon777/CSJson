import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampSliceBatchCount,
  formatBlobSize,
  formatSliceTime,
  parseSliceTimeInput,
  pickRandomSliceTimes,
  pickSliceTimes,
} from './videoSlices';

test('clampSliceBatchCount enforces 1..20 bounds safely', () => {
  assert.equal(clampSliceBatchCount(0), 1);
  assert.equal(clampSliceBatchCount(-5), 1);
  assert.equal(clampSliceBatchCount(5), 5);
  assert.equal(clampSliceBatchCount(20), 20);
  assert.equal(clampSliceBatchCount(99), 20);
  assert.equal(clampSliceBatchCount(Number.NaN), 5);
});

test('formatSliceTime and parseSliceTimeInput roundtrip MM:SS and HH:MM:SS cleanly', () => {
  assert.equal(formatSliceTime(0), '00:00');
  assert.equal(formatSliceTime(75), '01:15');
  assert.equal(formatSliceTime(3723), '01:02:03');
  assert.equal(parseSliceTimeInput('01:15'), 75);
  assert.equal(parseSliceTimeInput('1:02:03'), 3723);
  assert.equal(parseSliceTimeInput('90'), 90);
  assert.equal(parseSliceTimeInput('bad'), null);
  assert.equal(parseSliceTimeInput(''), null);
  assert.equal(formatBlobSize(2048), '2 KB');
  assert.equal(formatBlobSize(2 * 1024 * 1024), '2.0 MB');
});

test('pickRandomSliceTimes respects range bounds, cap of 20, and returns unsorted random timestamps', () => {
  let seed = 42;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const times = pickRandomSliceTimes(3600, 5, {
    startSeconds: 600,
    endSeconds: 1800,
    rng,
  });
  assert.equal(times.length, 5);
  assert.ok(times.every((t) => t >= 600 && t <= 1800));
  const sorted = [...times].sort((a, b) => a - b);
  assert.notDeepEqual(times, sorted, 'initial random slices should not be forced into chronological order');

  const capped = pickRandomSliceTimes(1200, 50, { rng });
  assert.equal(capped.length, 20);
});

test('pickRandomSliceTimes avoids crowding existing captured timestamps when span permits', () => {
  const existing = [100, 200, 300, 400];
  let idx = 0;
  const seq = [0.05, 0.2, 0.5, 0.85, 0.95];
  const rng = () => seq[idx++ % seq.length];
  const next = pickRandomSliceTimes(1000, 3, {
    startSeconds: 50,
    endSeconds: 950,
    existingTimes: existing,
    rng,
  });
  assert.equal(next.length, 3);
  for (const t of next) {
    assert.ok(t >= 50 && t <= 950);
  }
});

test('pickSliceTimes supports intro_highlight, random_full, and climax_even presets', () => {
  const intro = pickSliceTimes(1000, 5, { presetMode: 'intro_highlight' });
  assert.equal(intro.length, 5);
  for (const t of intro) {
    assert.ok(t >= 0 && t <= 190, `intro timestamp ${t} should stay inside opening zone`);
  }

  const climax = pickSliceTimes(1000, 5, { presetMode: 'climax_even' });
  assert.equal(climax.length, 5);
  for (const t of climax) {
    assert.ok(t >= 175 && t <= 925, `climax timestamp ${t} should stay in 18%..92% arc`);
  }
  for (let i = 1; i < climax.length; i++) {
    assert.ok(climax[i] > climax[i - 1], 'climax_even should distribute monotonically across slots');
  }
});
