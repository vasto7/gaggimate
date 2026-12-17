// Unit tests for the page's piecewise valve-drop model. Mirrors test/test_valve_curve in the
// firmware: the two must agree, and tools/valve-curve-parity.mjs checks that mechanically.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseValveCurve,
  formatValveCurve,
  valveCurveError,
  isValveCurveValid,
  valveCurveAt,
  segmentOutliers,
  twoPointFromCurve,
  VALVE_CURVE_MAX_POINTS,
} from '../src/utils/valveCurve.js';

// What the automatic sweep produces on a DeLonghi ECP 3420: 0.5 bar steps held below 100% duty,
// then a final point where the pump pinned and the valve sat full open. That last point is the cap.
const MEASURED = [
  { drop: 4.5, flow: 0.5 },
  { drop: 5.0, flow: 1.11 },
  { drop: 5.5, flow: 1.8 },
  { drop: 6.0, flow: 2.67 },
  { drop: 6.5, flow: 4.1 },
  { drop: 6.835, flow: 4.609 },
];

test('passes through every measured point', () => {
  for (const p of MEASURED) {
    assert.ok(Math.abs(valveCurveAt(MEASURED, p.flow) - p.drop) < 0.0005);
  }
});

test('interpolates linearly between points', () => {
  assert.ok(Math.abs(valveCurveAt(MEASURED, (1.11 + 1.8) / 2) - 5.25) < 0.001);
});

test('holds flat below the first point', () => {
  for (const q of [0, 0.1, 0.25, 0.49]) {
    assert.ok(Math.abs(valveCurveAt(MEASURED, q) - 4.5) < 0.0005);
  }
});

test('clamps at the last point, which is the cap', () => {
  for (const q of [4.609, 5, 8, 50]) {
    assert.ok(Math.abs(valveCurveAt(MEASURED, q) - 6.835) < 0.0005);
  }
});

test('never falls as flow rises and never goes negative', () => {
  let previous = -1;
  for (let q = -1; q <= 6; q += 0.05) {
    const v = valveCurveAt(MEASURED, Math.max(0, q));
    assert.ok(v >= previous - 1e-6);
    assert.ok(v >= 0);
    previous = v;
  }
});

test('accepts a shallow segment the two-point band would reject', () => {
  // The real 2.90 -> 3.87 g/s segment runs at 0.20 bar per g/s, under the two-point lower bound
  // of 0.3. Rejecting it would reject the machine this feature exists for.
  const c = [
    { drop: 5.06, flow: 1.19 },
    { drop: 5.58, flow: 1.85 },
    { drop: 6.06, flow: 2.9 },
    { drop: 6.25, flow: 3.87 },
  ];
  assert.equal(valveCurveError(c), null);
  assert.ok((6.25 - 6.06) / (3.87 - 2.9) < 0.3);
});

test('guards reject what the firmware rejects', () => {
  assert.equal(valveCurveError([]).error, 'too-few-points');
  assert.equal(valveCurveError([{ drop: 5, flow: 1 }]).error, 'too-few-points');
  assert.equal(valveCurveError([{ drop: 5, flow: 0 }, { drop: 6, flow: 2 }]).error, 'first-flow-missing');
  assert.equal(valveCurveError([{ drop: 0, flow: 1 }, { drop: 6, flow: 2 }]).error, 'first-drop-missing');
  assert.equal(
    valveCurveError([{ drop: 5, flow: 1 }, { drop: 6, flow: 1 }]).error,
    'flow-order',
  );
  assert.equal(
    valveCurveError([{ drop: 5, flow: 1 }, { drop: 4, flow: 2 }]).error,
    'drop-order',
  );
  assert.equal(
    valveCurveError([{ drop: 5, flow: 1 }, { drop: 5.001, flow: 4 }]).error,
    'chord-implausible',
  );
  assert.equal(
    valveCurveError([{ drop: 5, flow: 1 }, { drop: 25, flow: 2 }]).error,
    'point-out-of-range',
  );
});

test('equal drops are allowed — a flat segment is real on this valve', () => {
  assert.equal(valveCurveError([
    { drop: 5, flow: 1 },
    { drop: 5, flow: 2 },
    { drop: 6, flow: 3 },
  ]), null);
});

test('parses and formats the stored representation', () => {
  const c = parseValveCurve('4.500,0.500;5.000,1.110;6.835,4.609');
  assert.equal(c.length, 3);
  assert.ok(Math.abs(c[2].drop - 6.835) < 0.0005);
  assert.ok(Math.abs(c[2].flow - 4.609) < 0.0005);
  assert.equal(formatValveCurve(c), '4.500,0.500;5.000,1.110;6.835,4.609');
});

test('carries the optional measurement temperature', () => {
  const c = parseValveCurve('4.500,0.500,92.000;5.000,1.110,91.500');
  assert.equal(c.length, 2);
  assert.ok(Math.abs(c[0].temp - 92) < 0.0005);
  assert.equal(formatValveCurve(c), '4.500,0.500,92.000;5.000,1.110,91.500');
  // Temperature is record only - it must not change the model.
  const withTemp = valveCurveAt(c, 0.8);
  const without = valveCurveAt(parseValveCurve('4.500,0.500;5.000,1.110'), 0.8);
  assert.ok(Math.abs(withTemp - without) < 1e-9);
  // A pair with no temperature round-trips as a pair.
  assert.equal(formatValveCurve(parseValveCurve('4.500,0.500')), '4.500,0.500');
  // Four fields is not a point.
  assert.equal(parseValveCurve('4.5,0.5,90,1'), null);
});

test('parse rejects empty and malformed strings', () => {
  for (const bad of ['', '   ', null, undefined, '5.0', '5.0,', '5.0,1.1 x', 'abc', '5,1;;x']) {
    assert.equal(parseValveCurve(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
  assert.equal(parseValveCurve('5.000,1.000; ').length, 1); // trailing separator tolerated
});

test('parse refuses more points than the model holds', () => {
  const tooMany = Array.from({ length: VALVE_CURVE_MAX_POINTS + 1 }, (_, i) =>
    `${(4 + 0.1 * i).toFixed(3)},${(0.5 + 0.1 * i).toFixed(3)}`,
  ).join(';');
  assert.equal(parseValveCurve(tooMany), null);
});

test('flags a segment far out of line with its neighbours', () => {
  const noisy = MEASURED.map(p => ({ ...p }));
  noisy[2].drop = 6.4; // a bad step: steep then nearly flat
  const flagged = segmentOutliers(noisy);
  assert.ok(flagged.length > 0);
  assert.equal(segmentOutliers(MEASURED).length, 0); // a clean sweep flags nothing
});

test('two-point distillation picks the points nearest 1 and 2 g/s, plus the cap', () => {
  const picked = twoPointFromCurve(MEASURED);
  assert.ok(Math.abs(picked.p1.flow - 1.11) < 1e-6); // nearest 1 g/s
  assert.ok(Math.abs(picked.p2.flow - 1.8) < 1e-6); // nearest 2 g/s (1.8 beats 2.67)
  assert.ok(Math.abs(picked.cap.flow - 4.609) < 1e-6); // the cap is the last point
  assert.ok(picked.p2.flow > picked.p1.flow);
});

test('isValveCurveValid agrees with valveCurveError', () => {
  assert.equal(isValveCurveValid(MEASURED), true);
  assert.equal(isValveCurveValid([{ drop: 5, flow: 1 }]), false);
});
