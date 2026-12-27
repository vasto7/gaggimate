// Regression test for analyzeCustomWindow's measurement-window selection. The live run auto-stops at
// the gram cap OR the time cap (CUSTOM_MEASURE_WINDOW_MS), whichever comes first, and the fit must
// read exactly that span — from the Measure press to the stop — excluding the pre-Measure settling
// pour. The window is recovered by taking the later (tighter) of the grams-back and time-back start
// points. These tests cover both regimes plus the no-windowMs (grams-only) backward-compatible path.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Lingui's macro import is Vite-only; stub it to a plain tag/function for Node (same approach as
// calibration-hooks-render.test.js).
const STUBS = {
  '@lingui/core/macro':
    'export const t = (s, ...v) => (Array.isArray(s) && s.raw ? s.reduce((a, p, i) => a + p + (i < v.length ? v[i] : ""), "") : s);',
};
registerHooks({
  resolve(spec, ctx, next) {
    return STUBS[spec] ? { url: 'stub:' + spec, shortCircuit: true } : next(spec, ctx);
  },
  load(url, ctx, next) {
    const key = url.replace(/^stub:/, '');
    return STUBS[key]
      ? { format: 'module', source: STUBS[key], shortCircuit: true }
      : next(url, ctx);
  },
});

const { analyzeCustomWindow } = await import('../src/utils/pumpFlowCalibration.js');

// Build a run of 250 ms samples: a settling pour of `pourG` grams over `pourS` s, then a measurement
// span of `measG` grams over `measS` s. Weight ramps linearly in each phase; pressure/temp constant.
function makeRun({ pourG, pourS, measG, measS, cp = 12, ct = 90 }) {
  const dt = 250;
  const samples = [];
  let t = 0;
  const push = v =>
    samples.push({ t, v, cp, fl: 0, ct, systemInfo: { activeScaleConnected: true } });
  const pourN = Math.round((pourS * 1000) / dt);
  for (let i = 0; i < pourN; i++, t += dt) push((pourG * i) / pourN);
  const measN = Math.round((measS * 1000) / dt);
  for (let i = 0; i <= measN; i++, t += dt) push(pourG + (measG * i) / measN);
  return samples;
}

test('time-governed high point: window is the last ~20 s, not the whole run', () => {
  // Pour 33 g over 13 s, then measure 38 g over 20 s (the pump time-capped at 20 s).
  const samples = makeRun({ pourG: 33, pourS: 13, measG: 38, measS: 20, cp: 14 });
  const r = analyzeCustomWindow(samples, { targetGrams: 65, windowMs: 20000, minGrams: 20 });
  // Should keep only the 20 s / 38 g measurement span, dropping the 33 g pre-Measure pour.
  assert.ok(Math.abs(r.seconds - 20) < 0.5, `seconds ${r.seconds} should be ~20`);
  assert.ok(Math.abs(r.grams - 38) < 2, `grams ${r.grams} should be ~38, not ~65`);
  assert.ok(Math.abs(r.flow - 1.9) < 0.1, `flow ${r.flow} should be ~1.9 g/s`);
  assert.equal(r.lowSample, false, '38 g is above the 20 g floor, so not flagged');
});

test('grams-governed low point: window is the last 65 g', () => {
  // Pour 10 g over 5 s, then measure 65 g over 13 s (the pump gram-capped at 65 g before 20 s).
  const samples = makeRun({ pourG: 10, pourS: 5, measG: 65, measS: 13, cp: 7 });
  const r = analyzeCustomWindow(samples, { targetGrams: 65, windowMs: 20000, minGrams: 20 });
  assert.ok(Math.abs(r.grams - 65) < 2, `grams ${r.grams} should be ~65`);
  assert.ok(Math.abs(r.seconds - 13) < 0.5, `seconds ${r.seconds} should be ~13`);
  assert.ok(Math.abs(r.flow - 5) < 0.2, `flow ${r.flow} should be ~5 g/s`);
});

test('no windowMs reduces to the old grams-only behavior', () => {
  // Same high-point run, but without a time cap the window is the last 65 g — it reaches back into
  // the pre-Measure pour, exactly as the mass-only code did before the time cap was added.
  const samples = makeRun({ pourG: 33, pourS: 13, measG: 38, measS: 20, cp: 14 });
  const r = analyzeCustomWindow(samples, { targetGrams: 65, minGrams: 20 });
  assert.ok(Math.abs(r.grams - 65) < 2, `grams ${r.grams} should be ~65 (whole-ish run)`);
  assert.ok(r.seconds > 25, `seconds ${r.seconds} should span back into the pour`);
});
