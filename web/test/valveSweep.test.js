import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SWEEP_ERROR,
  buildSweepSteps,
  analyzeValveWindow,
  isPinnedStep,
  isDryStep,
  curveFromSweep,
} from '../src/utils/valveSweep.js';

// A logged run at a steady flow: 250 ms samples, then a few post-stop drip samples that must be
// excluded (the weight keeps creeping after the pump stops, and that is not flow).
function run({ flow, pressure, seconds, temp = 92, drips = 4, scale = true, flowAfter = null }) {
  const samples = [];
  const n = Math.round((seconds * 1000) / 250);
  let v = 10; // the cup is not empty; the fit uses the slope, so the baseline is irrelevant
  for (let i = 0; i <= n; i++) {
    const rate = flowAfter !== null && i > n / 2 ? flowAfter : flow;
    if (i > 0) v += rate * 0.25;
    samples.push({
      t: i * 250,
      v: Math.round(v * 10) / 10, // the log stores 0.1 g resolution
      cp: pressure,
      fl: flow,
      ct: temp,
      systemInfo: { extendedRecording: false, activeScaleConnected: scale },
    });
  }
  for (let d = 1; d <= drips; d++) {
    samples.push({
      t: (n + d) * 250,
      v: Math.round((v + d * 0.05) * 10) / 10,
      cp: 0,
      fl: 0,
      ct: temp,
      systemInfo: { extendedRecording: true, activeScaleConnected: scale },
    });
  }
  return samples;
}

test('sweep steps land exactly on 0.5 bar increments', () => {
  const steps = buildSweepSteps({ startBar: 0.5, stepBar: 0.5, maxBar: 7 });
  assert.equal(steps[0], 0.5);
  assert.equal(steps[steps.length - 1], 7);
  assert.equal(steps.length, 14);
  // No float drift — 6.5 must be 6.5, not 6.499999999999999.
  assert.ok(steps.includes(6.5));
  assert.ok(steps.every(s => Number.isInteger(Math.round(s * 1000)) && Math.abs(s * 2 - Math.round(s * 2)) < 1e-12));
});

test('recovers a known flow and the system-frame pressure', () => {
  const r = analyzeValveWindow(run({ flow: 1.1, pressure: 5.0, seconds: 40 }), {
    minSeconds: 25,
    minGrams: 50,
  });
  assert.ok(Math.abs(r.flow - 1.1) < 0.01, `flow ${r.flow}`);
  assert.ok(Math.abs(r.pressure - 5.0) < 1e-6);
  assert.ok(Math.abs(r.temperature - 92) < 1e-6);
  assert.equal(r.steady, true);
});

test('drip samples after pump stop are excluded', () => {
  const withDrips = analyzeValveWindow(run({ flow: 1.1, pressure: 5, seconds: 40, drips: 40 }), {
    minSeconds: 25,
    minGrams: 50,
  });
  // 40 drip samples at 0.05 g would drag a naive fit down; the window must ignore them.
  assert.ok(Math.abs(withDrips.flow - 1.1) < 0.01);
});

test('window honours the minimum time at low flow', () => {
  // 0.5 g/s for 40 s collects only 20 g, well under a 50 g minimum, so time is what binds.
  const r = analyzeValveWindow(run({ flow: 0.5, pressure: 4.5, seconds: 40 }), {
    minSeconds: 25,
    minGrams: 50,
  });
  assert.ok(r.seconds >= 24.9, `window ${r.seconds}s`);
  assert.ok(Math.abs(r.flow - 0.5) < 0.01);
});

test('window honours the minimum mass at high flow', () => {
  // 4.5 g/s reaches 50 g in ~11 s, but the 25 s minimum still applies — whichever is longer.
  const r = analyzeValveWindow(run({ flow: 4.5, pressure: 6.8, seconds: 40 }), {
    minSeconds: 25,
    minGrams: 50,
  });
  assert.ok(r.seconds >= 24.9);
  assert.ok(r.grams >= 50);
  assert.ok(Math.abs(r.flow - 4.5) < 0.02);
});

test('a scale dropout in the window is refused, not averaged', () => {
  assert.throws(
    () => analyzeValveWindow(run({ flow: 1.1, pressure: 5, seconds: 40, scale: false }), {}),
    e => e.code === SWEEP_ERROR.SCALE_DROPPED,
  );
});

test('no weight increase is refused', () => {
  assert.throws(
    () => analyzeValveWindow(run({ flow: 0, pressure: 2, seconds: 30 }), {}),
    e => e.code === SWEEP_ERROR.FLOW_NOT_POSITIVE,
  );
});

test('a drifting flow is flagged as unsteady', () => {
  const r = analyzeValveWindow(
    run({ flow: 2.0, pressure: 6, seconds: 40, flowAfter: 1.4 }),
    { minSeconds: 25, minGrams: 50 },
  );
  assert.ok(r.splitHalfDelta > 0.06, `delta ${r.splitHalfDelta}`);
  assert.equal(r.steady, false);
});

test('the pinned step is detected without needing the pump model', () => {
  // Commanded 7.0, settled at 6.835: the machine could not hold it — that is the cap.
  assert.equal(isPinnedStep({ target: 7.0, pressure: 6.835, dutyRatio: null }), true);
  // Held its target at partial duty: an ordinary point.
  assert.equal(isPinnedStep({ target: 6.0, pressure: 5.99, dutyRatio: 0.7 }), false);
  // Duty corroborates when the pump model is known.
  assert.equal(isPinnedStep({ target: 6.5, pressure: 6.5, dutyRatio: 0.99 }), true);
});

test('a dry step is one that passed no water', () => {
  assert.equal(isDryStep({ grams: 0.2 }), true);
  assert.equal(isDryStep({ grams: 14 }), false);
});

test('the stored steps become the curve', () => {
  const curve = curveFromSweep([
    { stored: false, pressure: 3.5, flow: 0, temperature: 92 },
    { stored: true, pressure: 5.0, flow: 1.11, temperature: 92 },
    { stored: true, pressure: 6.835, flow: 4.609, temperature: 90 },
  ]);
  assert.equal(curve.length, 2);
  assert.deepEqual(curve[0], { drop: 5.0, flow: 1.11, temp: 92 });
  assert.equal(curve[1].drop, 6.835);
});
