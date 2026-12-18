// Analysis for the automatic mushroom-valve sweep calibration.
//
// The sweep marches the target pressure up in 0.5 bar steps with no portafilter and the offset
// suppressed, measuring the flow the valve passes at each step. Those (drop, flow) pairs are the
// piecewise model in src/display/core/ValveCurve.h.
//
// Two things differ from the pump-flow calibration this is modelled on, and both matter:
//
//   * It measures the valve, not the pump. With no puck the scale flow IS the through-valve flow,
//     so there is no `max(1, geo/fl)` capacity correction here — that term exists to extrapolate a
//     throttled point to full-duty pump capacity, which is a different quantity.
//   * The window is the LONGER of a minimum time and a minimum mass, not a fixed mass. A fixed
//     mass at the lowest steps (~0.5 g/s) would take a minute; a fixed time at the top steps
//     (~4.5 g/s) would collect too little to fit confidently. Taking whichever is longer gives
//     both ends enough to work with.
//
// Pure functions with no preact, no network and no lingui, so they can be unit tested under bare
// node — the same reason net.js is kept dependency-free. Failures throw an Error carrying a
// `code`; the hook turns that code into translated text, so no user-visible string lives here.
export const SWEEP_ERROR = Object.freeze({
  TOO_FEW_SAMPLES: 'too-few-samples',
  RUN_TOO_SHORT: 'run-too-short',
  WINDOW_TOO_SHORT: 'window-too-short',
  SCALE_DROPPED: 'scale-dropped',
  FLOW_NOT_POSITIVE: 'flow-not-positive',
  // Distinct from SCALE_DROPPED, which is found after the fact when fitting the window. This one
  // is caught live, while the pump is still running, so the pour can be cut instead of continuing
  // to the cap with nothing to measure.
  SCALE_LOST_DURING_RUN: 'scale-lost-during-run',
});

function sweepError(code) {
  return Object.assign(new Error(code), { code });
}

// Target pressures for the sweep, lowest first. Steps below the valve's cracking pressure pass no
// water; the run detects that and moves on, which is how cracking is found rather than assumed.
export function buildSweepSteps({ startBar, stepBar, maxBar }) {
  if (!(stepBar > 0) || !(maxBar >= startBar)) return [];
  const steps = [];
  // Accumulate in integer thousandths so 0.5 steps do not drift into 6.499999.
  const startMilli = Math.round(startBar * 1000);
  const stepMilli = Math.round(stepBar * 1000);
  const maxMilli = Math.round(maxBar * 1000);
  for (let m = startMilli; m <= maxMilli; m += stepMilli) steps.push(m / 1000);
  return steps;
}

// Least-squares slope of y against x, both plain arrays. Used for flow (weight vs time) and for
// the pressure trend. Returns NaN when the fit is degenerate.
function lsSlope(xs, ys) {
  const n = xs.length;
  if (n < 2) return Number.NaN;
  let sx = 0,
    sy = 0,
    sxx = 0,
    sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i];
    sy += ys[i];
    sxx += xs[i] * xs[i];
    sxy += xs[i] * ys[i];
  }
  const d = n * sxx - sx * sx;
  return d > 0 ? (n * sxy - sx * sy) / d : Number.NaN;
}

const mean = arr => arr.reduce((a, b) => a + b, 0) / arr.length;

// Measures one step from its logged run.
//
// The window is log-defined, never browser-clock-defined: pump stop is the sample where post-shot
// recording begins, because after it the weight keeps creeping from drips, which is not flow.
export function analyzeValveWindow(
  samples,
  { minSeconds = 25, minGrams = 50, splitHalfTol = 0.06, geoModel = null } = {},
) {
  if (!Array.isArray(samples) || samples.length < 2) {
    throw sweepError(SWEEP_ERROR.TOO_FEW_SAMPLES);
  }
  let stopIdx = samples.findIndex(s => s.systemInfo?.extendedRecording);
  if (stopIdx === -1) stopIdx = samples.length;
  const pumping = samples.slice(0, stopIdx);
  if (pumping.length < 2) throw sweepError(SWEEP_ERROR.RUN_TOO_SHORT);

  const last = pumping[pumping.length - 1];
  // Whichever start is earlier gives the longer window, which is what satisfies both minima.
  let byGrams = pumping.findIndex(s => s.v >= last.v - minGrams);
  let byTime = pumping.findIndex(s => s.t >= last.t - minSeconds * 1000);
  if (byGrams < 0) byGrams = 0;
  if (byTime < 0) byTime = 0;
  const startIdx = Math.min(byGrams, byTime);
  const win = pumping.slice(startIdx);
  if (win.length < 2) {
    throw sweepError(SWEEP_ERROR.WINDOW_TOO_SHORT);
  }

  // A mid-run dropout freezes the weight and would otherwise read as a plausible low flow.
  if (!win.every(s => s.systemInfo?.activeScaleConnected)) {
    throw sweepError(SWEEP_ERROR.SCALE_DROPPED);
  }

  const seconds = (win[win.length - 1].t - win[0].t) / 1000;
  const grams = win[win.length - 1].v - win[0].v;
  const xs = win.map(s => (s.t - win[0].t) / 1000);
  const flow = lsSlope(xs, win.map(s => s.v));
  if (!Number.isFinite(flow) || !(flow > 0)) {
    throw sweepError(SWEEP_ERROR.FLOW_NOT_POSITIVE);
  }

  // The offset is suppressed for the whole run (ignorePressureOffset), so cp IS the system-frame
  // reading: the valve's own drop. That is the pressure stored with the point.
  const pressure = mean(win.map(s => s.cp));
  const avgFl = mean(win.map(s => s.fl));
  const ct = win.map(s => s.ct).filter(Number.isFinite);
  const temperature = ct.length ? mean(ct) : null;

  // Duty is only used to corroborate the pin at the top of the sweep; the primary signal is the
  // machine failing to reach its target, which needs no pump model at all.
  let dutyRatio = null;
  if (geoModel) {
    const geo = geoModel(pressure);
    if (Number.isFinite(geo) && geo > 0 && Number.isFinite(avgFl)) dutyRatio = avgFl / geo;
  }

  const mid = Math.floor(win.length / 2);
  const firstHalf = lsSlope(xs.slice(0, mid), win.slice(0, mid).map(s => s.v));
  const secondHalf = lsSlope(xs.slice(mid), win.slice(mid).map(s => s.v));
  const splitHalfDelta =
    Number.isFinite(firstHalf) && Number.isFinite(secondHalf) && firstHalf > 0
      ? Math.abs(secondHalf - firstHalf) / firstHalf
      : 0;
  const lowSample = seconds < minSeconds * 0.6 && grams < minGrams * 0.6;
  const steady = !lowSample && splitHalfDelta <= splitHalfTol;

  return { pressure, flow, temperature, dutyRatio, grams, seconds, steady, splitHalfDelta, lowSample };
}

// The step where the pump pins at 100% and the system settles below the commanded target is the
// cap — the valve full open, the most drop it can produce — and it ends the sweep. The primary
// test is model-free: the machine could not hold what it was asked for. Duty, when the pump model
// is known, only corroborates it.
export function isPinnedStep({ target, pressure, dutyRatio }, { pressureTol = 0.15, dutyThreshold = 0.98 } = {}) {
  if (Number.isFinite(pressure) && pressure < target - pressureTol) return true;
  if (Number.isFinite(dutyRatio) && dutyRatio >= dutyThreshold) return true;
  return false;
}

// A step that passed no water: below the valve's cracking pressure. Not an error and not stored —
// it is how the sweep finds where the valve opens instead of assuming it.
export function isDryStep({ grams }, { dryGrams = 1.0 } = {}) {
  return !(grams > dryGrams);
}

// The measured steps, in sweep order, as the curve the model stores.
export function curveFromSweep(steps) {
  return steps
    .filter(s => s.stored)
    .map(s => ({ drop: s.pressure, flow: s.flow, temp: Number.isFinite(s.temperature) ? s.temperature : null }));
}
