// Multi-point (piecewise) mushroom-valve drop model — the page's mirror of
// src/display/core/ValveCurve.h.
//
// Every post-review defect in PR #1080 was the settings page and the firmware disagreeing about
// the same numbers, so this model lives in a module rather than inline in a component: the
// firmware header and this file can then be run over the same inputs and compared mechanically
// (tools/valve-curve-parity.mjs). Keep the two in step — if you change a guard here, change it
// there, and run the parity check.
//
// The settings are stored and used as 32-bit floats on the machine, so every step below rounds
// the way the firmware's arithmetic does. Without this the page can reach a different verdict
// from valveCurveOffsetAt on the very same numbers.
const f32 = Math.fround;

// Mirrors the VALVE_CURVE_* constants in src/display/core/constants.h.
export const VALVE_CURVE_MAX_POINTS = 16;
export const VALVE_CURVE_MIN_SLOPE = f32(0.05);
export const VALVE_CURVE_MAX_SLOPE = f32(5.0);
export const VALVE_CURVE_MAX_DROP = f32(20.0);
export const VALVE_CURVE_MAX_FLOW = f32(20.0);

// "drop,flow,temp;drop,flow,temp;..." in bar, g/s and degrees C, lowest flow first — the stored
// representation. The temperature records the conditions a point was taken under (viscosity moves
// the measured flow, so it is what lets a calibration be reproduced); it plays no part in the
// model, and the firmware parses past it. It is optional, so a hand-typed "drop,flow" is accepted.
//
// Returns null for anything malformed, matching valveCurveParse() returning false. An empty
// string is "no curve", which is also null rather than an empty list: the firmware treats a
// cleared field the same way.
export function parseValveCurve(csv) {
  if (typeof csv !== 'string') return null;
  const body = csv.trim();
  if (body === '') return null;
  const points = [];
  for (const chunk of body.split(';')) {
    const part = chunk.trim();
    if (part === '') continue; // a trailing separator is tolerated, as in the firmware
    const fields = part.split(',');
    if (fields.length !== 2 && fields.length !== 3) return null;
    // Number.parseFloat ignores trailing junk, so check each field really was a number.
    const NUMERIC = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;
    if (!fields.every(x => NUMERIC.test(x))) return null;
    const drop = Number.parseFloat(fields[0]);
    const flow = Number.parseFloat(fields[1]);
    const temp = fields.length === 3 ? Number.parseFloat(fields[2]) : null;
    if (!Number.isFinite(drop) || !Number.isFinite(flow)) return null;
    if (temp !== null && !Number.isFinite(temp)) return null;
    if (points.length >= VALVE_CURVE_MAX_POINTS) return null; // refuse rather than truncate
    points.push({ drop: f32(drop), flow: f32(flow), temp });
  }
  return points.length > 0 ? points : null;
}

// The stored form. 3 dp so stored, served and posted are the same digits — the same reasoning as
// the pump-cal points, and what lets a change be detected exactly.
export function formatValveCurve(points) {
  // Emit the temperature column only when at least one point carries one, so a hand-entered
  // curve round-trips to exactly what was typed. 0 reads as "not recorded".
  const withTemp = points.some(p => Number.isFinite(p.temp));
  return points
    .map(p => {
      const pair = `${Number(p.drop).toFixed(3)},${Number(p.flow).toFixed(3)}`;
      return withTemp ? `${pair},${Number(Number.isFinite(p.temp) ? p.temp : 0).toFixed(3)}` : pair;
    })
    .join(';');
}

// Why a curve cannot be used, or null if it can. The firmware's valveCurveValid() returns only a
// bool; this returns the reason so the page can say which point is wrong. The conditions and
// their order are identical.
//
// Note what is deliberately NOT checked, here or there: the per-segment slope. This valve's real
// segments run 0.20 to 1.74 bar per g/s, so the two-point model's 0.3–2.0 band applied per
// segment would reject the machine the feature exists for. An odd segment is surfaced as a
// warning by the calibration review (see segmentOutliers), never as grounds to refuse the curve.
export function valveCurveError(points) {
  if (!Array.isArray(points) || points.length < 2) return { error: 'too-few-points' };
  if (points.length > VALVE_CURVE_MAX_POINTS) return { error: 'too-many-points' };
  for (let i = 0; i < points.length; i++) {
    const { drop, flow } = points[i];
    if (!Number.isFinite(drop) || !Number.isFinite(flow)) return { error: 'point-incomplete', index: i };
    if (f32(drop) > VALVE_CURVE_MAX_DROP || f32(flow) > VALVE_CURVE_MAX_FLOW) {
      return { error: 'point-out-of-range', index: i };
    }
  }
  // Zero is the uncalibrated default, not a measurement: a valve passes nothing at or below
  // cracking, so its first measured point sits above both zeros.
  if (!(f32(points[0].flow) > 0)) return { error: 'first-flow-missing' };
  if (!(f32(points[0].drop) > 0)) return { error: 'first-drop-missing' };
  for (let i = 1; i < points.length; i++) {
    if (!(f32(points[i].flow) > f32(points[i - 1].flow))) return { error: 'flow-order', index: i };
    if (f32(points[i].drop) < f32(points[i - 1].drop)) return { error: 'drop-order', index: i };
  }
  const last = points[points.length - 1];
  const chord = f32(f32(last.drop - points[0].drop) / f32(last.flow - points[0].flow));
  if (chord < VALVE_CURVE_MIN_SLOPE || chord > VALVE_CURVE_MAX_SLOPE) {
    return { error: 'chord-implausible', chord };
  }
  return null;
}

export function isValveCurveValid(points) {
  return valveCurveError(points) === null;
}

// The offset the firmware would apply at this flow: flat below the first point, linear between,
// clamped at the last point — which is the cap, measured where the pump pinned at 100% duty.
export function valveCurveAt(points, flow) {
  const q = f32(Math.max(0, flow));
  const n = points.length;
  if (q <= f32(points[0].flow)) return f32(Math.max(0, points[0].drop));
  if (q >= f32(points[n - 1].flow)) return f32(Math.max(0, points[n - 1].drop));
  for (let i = 1; i < n; i++) {
    if (q <= f32(points[i].flow)) {
      const span = f32(points[i].flow - points[i - 1].flow);
      const t = f32(f32(q - points[i - 1].flow) / span);
      return f32(Math.max(0, f32(points[i - 1].drop + f32(t * f32(points[i].drop - points[i - 1].drop)))));
    }
  }
  return f32(Math.max(0, points[n - 1].drop));
}

// The whole evaluation as the firmware performs it, fall-back included, in the same order:
// feature off, then an unusable curve, then a bad flow. Exposed so the page and the firmware can
// be compared function-to-function (tools/valve-curve-parity).
export function valveCurveOffsetAt(points, flow, fixedOffset, flowDerived) {
  if (!flowDerived) return fixedOffset;
  if (!isValveCurveValid(points)) return fixedOffset;
  if (!Number.isFinite(flow)) return fixedOffset;
  return valveCurveAt(points, flow);
}

// Segments whose slope is far out of line with their neighbours. Advisory only — a noisy step in
// a sweep becomes a real kink in the model, because each point is now load-bearing for the two
// segments it joins, so this is surfaced in the review panel before the curve is accepted. It
// never blocks a save: an unusual segment can be the valve rather than the measurement.
export function segmentOutliers(points, ratio = 3.0) {
  if (!Array.isArray(points) || points.length < 4) return [];
  const slopes = [];
  for (let i = 1; i < points.length; i++) {
    const span = points[i].flow - points[i - 1].flow;
    slopes.push(span > 0 ? (points[i].drop - points[i - 1].drop) / span : Number.NaN);
  }
  const finite = slopes.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (finite.length < 3) return [];
  const median = finite[Math.floor(finite.length / 2)];
  if (!(median > 0)) return [];
  const flagged = [];
  for (let i = 0; i < slopes.length; i++) {
    const s = slopes[i];
    if (!Number.isFinite(s)) continue;
    if (s > median * ratio || s < median / ratio) {
      flagged.push({ index: i + 1, slope: s, median });
    }
  }
  return flagged;
}

// Which two measured points stand in for the curve when the user picks the two-point line.
// Nearest 1 g/s and nearest 2 g/s: those bracket the 0.5–2.0 g/s band a shot lives in, which is
// where the line needs to be right, and a chord fitted wider than the shot uses comes out too
// shallow (v4 §4.4). The cap is the curve's last point, measured at 100% duty.
export function twoPointFromCurve(points, lowTarget = 1.0, highTarget = 2.0) {
  if (!Array.isArray(points) || points.length < 3) return null;
  const cap = points[points.length - 1];
  const body = points.slice(0, -1); // the cap is not a candidate for P1/P2
  if (body.length < 2) return null;
  const nearest = target =>
    body.reduce((best, p) => (Math.abs(p.flow - target) < Math.abs(best.flow - target) ? p : best), body[0]);
  const p1 = nearest(lowTarget);
  let p2 = nearest(highTarget);
  if (p2.flow <= p1.flow) {
    // Degenerate pick (both targets landed on the same point): take the next point up so the
    // line still has a span. The firmware rejects f2 <= f1 outright.
    const next = body.find(p => p.flow > p1.flow);
    if (!next) return null;
    p2 = next;
  }
  return { p1, p2, cap };
}
