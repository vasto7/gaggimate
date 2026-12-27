import { t } from '@lingui/core/macro';

// Pure pump-flow calibration math. No I/O, no state — safe to call from
// anywhere (including tests). Same algorithm as the community `analyze.js`
// that originally shipped outside the web UI.

// Filters a parsed shot for samples in a "Measure X bar" phase (target temp
// 25 °C, target pressure = X bar) and computes the calibration factor from
// real flow (delta volume / delta time) vs. estimated flow (integral of
// reported pump flow). Caller multiplies the existing coefficient for that
// pressure point by this factor to get the new coefficient.
export function analyze(samples, targetPressure) {
  const measure = samples.filter(s => s.tt === 25 && s.tp === targetPressure);
  if (measure.length < 2) {
    throw new Error(
      t`Not enough samples for tp=${targetPressure} bar (Measure phase). Was the valve closed enough to reach ${targetPressure} bar?`,
    );
  }
  const first = measure[0];
  const last = measure[measure.length - 1];
  const volume = last.v - first.v;
  const time = (last.t - first.t) / 1000;
  let pumped = 0;
  let lastT = 0;
  for (const s of measure) {
    if (lastT !== 0) pumped += (s.fl / 1000) * (s.t - lastT);
    lastT = s.t;
  }
  const actualFlow = volume / time;
  const estimatedFlow = pumped / time;
  // Reject zero/negative actualFlow too — without a paired Bluetooth scale every
  // sample's `v` decodes to 0, which would silently produce factor=0 and write
  // "0.000,0.000" back to the machine.
  if (
    !Number.isFinite(actualFlow) ||
    actualFlow <= 0 ||
    !Number.isFinite(estimatedFlow) ||
    estimatedFlow <= 0
  ) {
    throw new Error(
      t`Invalid flow data for tp=${targetPressure} bar (estimatedFlow=${estimatedFlow}, actualFlow=${actualFlow}). Did the scale see any weight increase during the shot?`,
    );
  }
  const factor = actualFlow / estimatedFlow;
  // Plausibility bound: a real model mismatch sits close to 1; anything outside
  // [0.5, 2.0] usually means the user couldn't hold the target pressure during
  // the Measure phase (valve too open / not open enough).
  if (factor < 0.5 || factor > 2.0) {
    const shownFactor = factor.toFixed(3);
    throw new Error(
      t`Calibration factor for tp=${targetPressure} bar is out of plausible range (${shownFactor}). Did pressure actually reach ${targetPressure} bar during the Measure phase?`,
    );
  }
  return { volume, time, actualFlow, estimatedFlow, factor };
}

// "Custom pressures" mode: fit the linear pump-capacity model
// (flow = slope*P + intercept) through two measured 100%-duty points and
// extrapolate to F1 (1 bar) and F9 (9 bar). At 100% duty the measured scale
// flow IS the pump's capacity at that system pressure, so there is no factor
// to apply — unlike the guided 1/9 bar mode. Pressures must be in the system
// frame (the run disables the offset so logged/live pressure already is).
export function fitTwoPointCoeffs(pLow, fLow, pHigh, fHigh) {
  for (const [label, v] of [
    ['pLow', pLow],
    ['fLow', fLow],
    ['pHigh', pHigh],
    ['fHigh', fHigh],
  ]) {
    if (!Number.isFinite(v)) throw new TypeError(t`Non-numeric calibration value (${label}).`);
  }
  if (fLow <= 0 || fHigh <= 0) {
    throw new Error(t`Measured flow must be positive at both points.`);
  }
  if (Math.abs(pHigh - pLow) < 1) {
    const span = Math.abs(pHigh - pLow).toFixed(2);
    const lo = pLow.toFixed(2);
    const hi = pHigh.toFixed(2);
    throw new Error(
      t`The two calibration points are too close: ${lo} bar and ${hi} bar are only ${span} bar apart. Pick points at least ~1 bar apart (wider is better).`,
    );
  }
  const slope = (fHigh - fLow) / (pHigh - pLow);
  if (slope >= 0) {
    throw new Error(
      t`Pump flow should fall as pressure rises, but the higher-pressure point measured a higher flow. Re-check the two captures.`,
    );
  }
  const intercept = fLow - slope * pLow;
  const F1 = slope * 1 + intercept;
  const F9 = slope * 9 + intercept;
  return { F1, F9, slope, intercept, newCoeffs: `${F1.toFixed(3)},${F9.toFixed(3)}` };
}

export function parseCoeffs(raw) {
  const [c1, c9] = (raw || '').split(',').map(Number.parseFloat);
  if (!Number.isFinite(c1) || !Number.isFinite(c9)) {
    throw new TypeError(t`Current coefficients are not numeric: "${raw}"`);
  }
  return [c1, c9];
}

// Analyze a Custom-pressures measurement from a parsed shot log. The run is a brew, so the
// firmware logs weight (v), pressure (cp) and its flow estimate (fl) every ~250 ms with real
// timestamps. We take the last `targetGrams` of weight before the pump stopped and:
//   - fit flow as the least-squares slope of weight vs time across EVERY sample in that window
//     (not an endpoint difference), using each sample's actual logged time;
//   - average pressure and the flow estimate over the same samples;
//   - apply the duty safety net capacity = scaleFlow * max(1, geo(P)/fl) (1 at a saturated point);
//   - check the scale stayed connected for every sample, and report steadiness.
// Pump stop is where post-shot (extended) recording begins. Throws on hard failures (scale
// dropout, no weight, un-fittable window); returns `steady`/`lowSample` flags for soft ones.
export function analyzeCustomWindow(
  samples,
  {
    targetGrams,
    windowMs,
    geoModel,
    minGrams = 40,
    splitHalfTol = 0.06,
    pressureTrendTol = 0.04,
  } = {},
) {
  if (!Array.isArray(samples) || samples.length < 2) {
    throw new Error(t`The shot log has too few samples to measure.`);
  }
  // Pump stop = first sample where extended (post-shot) recording begins. After it the weight
  // keeps creeping up from drips, which is not pump flow, so it must be excluded.
  let stopIdx = samples.findIndex(s => s.systemInfo?.extendedRecording);
  if (stopIdx === -1) stopIdx = samples.length;
  const pumping = samples.slice(0, stopIdx);
  if (pumping.length < 2) throw new Error(t`The pump run was too short to measure.`);

  const endWeight = pumping[pumping.length - 1].v;
  const endT = pumping[pumping.length - 1].t;
  // The live run auto-stops at the gram cap or the time cap, whichever came first, so the window is
  // whichever bound is tighter measured back from the stop. Taking the later of the two start points
  // recovers exactly the Measure-press-to-stop span and excludes the pre-Measure settling pour. With
  // no windowMs this reduces to the old grams-only behavior.
  let gramsStart = pumping.findIndex(s => s.v >= endWeight - targetGrams);
  if (gramsStart < 0) gramsStart = 0; // collected less than targetGrams — use the whole run
  let timeStart = windowMs ? pumping.findIndex(s => s.t >= endT - windowMs) : 0;
  if (timeStart < 0) timeStart = 0;
  const startIdx = Math.max(gramsStart, timeStart);
  const win = pumping.slice(startIdx);
  if (win.length < 2)
    throw new Error(t`Measurement window too short — let more water through before stopping.`);

  // The scale must have been connected for the whole window; a mid-run dropout freezes the weight
  // and would otherwise read as a plausible (but wrong) low flow.
  if (!win.every(s => s.systemInfo?.activeScaleConnected)) {
    throw new Error(
      t`The scale disconnected during the measurement — reconnect it and redo this point.`,
    );
  }

  const t0 = win[0].t;
  const grams = win[win.length - 1].v - win[0].v;
  const seconds = (win[win.length - 1].t - win[0].t) / 1000;
  if (!(grams > 0) || !(seconds > 0)) {
    throw new Error(
      t`The scale saw no weight increase in the window — is a scale under the outlet?`,
    );
  }

  // Least-squares slope of weight vs time over the window (seconds vs grams).
  const n = win.length;
  let sx = 0,
    sy = 0,
    sxx = 0,
    sxy = 0,
    qxy = 0,
    qy = 0;
  for (const s of win) {
    const x = (s.t - t0) / 1000;
    sx += x;
    sy += s.v;
    sxx += x * x;
    sxy += x * s.v;
    qxy += x * s.cp;
    qy += s.cp;
  }
  const denom = n * sxx - sx * sx;
  if (!(denom > 0)) throw new Error(t`Could not fit the measurement window.`);
  const scaleFlow = (n * sxy - sx * sy) / denom;
  if (!(scaleFlow > 0)) throw new Error(t`Measured flow was not positive — redo this point.`);

  const avg = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
  const avgPressure = avg(win.map(s => s.cp));
  const avgFl = avg(win.map(s => s.fl));
  // On-screen (offset-corrected) temperature averaged over the window — stored as a record only.
  const ctVals = win.map(s => s.ct).filter(v => Number.isFinite(v));
  const temperature = ctVals.length ? ctVals.reduce((a, b) => a + b, 0) / ctVals.length : null;

  // Steadiness. Flow steadiness is the gate: compare the flow in the first vs second half of the
  // window, each as a least-squares slope of weight over that half (integrated weight smooths the
  // pump's pulsing, so a steady point is near-linear; a least-squares half-slope also averages the
  // 0.1 g scale quantization down, unlike a two-point endpoint slope). A monotonic drift — e.g. a
  // mid-window temperature crash dragging the flow down — shows up here; quantization noise does not.
  const lsFlow = pts => {
    const k = pts.length;
    if (k < 2) return NaN;
    const tt0 = pts[0].t;
    let ax = 0,
      ay = 0,
      axx = 0,
      axy = 0;
    for (const s of pts) {
      const x = (s.t - tt0) / 1000;
      ax += x;
      ay += s.v;
      axx += x * x;
      axy += x * s.v;
    }
    const d = k * axx - ax * ax;
    return d > 0 ? (k * axy - ax * ay) / d : NaN;
  };
  const mid = Math.floor(win.length / 2);
  const fa = lsFlow(win.slice(0, mid + 1));
  const fb = lsFlow(win.slice(mid));
  const splitHalfDelta =
    Number.isFinite(fa) && Number.isFinite(fb) && scaleFlow > 0
      ? Math.abs(fa - fb) / scaleFlow
      : Infinity;
  // Pressure trend is a loose coordinate guard, not the gate. Relative to mean pressure (a flat bar
  // tolerance is over-tight at the low point). The least-squares slope is jitter-robust on its own.
  const pressureSlope = (n * qxy - sx * qy) / denom; // bar/s
  const pressureDrift = Math.abs(pressureSlope * seconds); // bar across the window (kept for display)
  const pressureDriftFrac = avgPressure > 0 ? pressureDrift / avgPressure : Infinity;
  const lowSample = grams < minGrams;
  // Duty is NOT a gate: a throttled point is a valid, model-free capacity measurement (the correction
  // below is capacity = scaleFlow / duty, and duty = fl/geo is the commanded PWM, coefficients cancel).
  // Its lower precision is surfaced in the UI from dutyRatio as an advisory, never rejected here.
  const steady =
    splitHalfDelta <= splitHalfTol && pressureDriftFrac <= pressureTrendTol && !lowSample;

  // Factor safety net: at a saturated (100%-duty) point the firmware's flow estimate tracks the old
  // model, so geo/fl ≈ 1 and capacity = raw scale flow; a throttled point (fl < model) corrects up.
  let capacity = scaleFlow;
  let dutyRatio = null; // fl / geo — ~1 when saturated, <1 when throttled
  if (geoModel) {
    const g = geoModel(avgPressure);
    if (Number.isFinite(g) && g > 0 && avgFl > 0) {
      dutyRatio = avgFl / g;
      capacity = scaleFlow * Math.max(1, g / avgFl);
    }
  }

  return {
    pressure: avgPressure,
    flow: capacity,
    temperature,
    scaleFlow,
    avgFl,
    dutyRatio,
    grams,
    seconds,
    sampleCount: win.length,
    steady,
    lowSample,
    splitHalfDelta,
    pressureDrift,
    pressureDriftFrac,
  };
}
