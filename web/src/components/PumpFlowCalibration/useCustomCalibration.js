import { useCallback, useContext, useEffect, useRef, useState } from 'preact/hooks';
import { t } from '@lingui/core/macro';
import { ApiServiceContext, machine, updateSettingsCache } from '../../services/ApiService.js';
import {
  analyzeCustomWindow,
  fitTwoPointCoeffs,
  parseCoeffs,
} from '../../utils/pumpFlowCalibration.js';
import { fetchAndParseShot, fetchShotIndex, getSettings, postSettings } from './api.js';
import {
  customCalProfile,
  CUSTOM_CALIBRATION_PROFILE_ID,
  CALIBRATION_PROFILE_ID,
} from './profile.js';
import {
  CUSTOM_DEFAULT_TEMP_C,
  CUSTOM_MAX_PRESSURE_BAR,
  CUSTOM_MAX_TEMP_C,
  CUSTOM_MEASURE_CAP_MS,
  CUSTOM_MEASURE_GRAMS,
  CUSTOM_MEASURE_WINDOW_MS,
  CUSTOM_MIN_GRAMS,
  CUSTOM_MIN_SECONDS,
  CUSTOM_PRESSURE_TREND_TOL,
  CUSTOM_SAMPLE_INTERVAL_MS,
  CUSTOM_SCALE_DROP_GRACE_MS,
  CUSTOM_SETTLE_CAP_MS,
  CUSTOM_SPLIT_HALF_TOL,
  CUSTOM_TEMP_STABLE_MS,
  CUSTOM_TEMP_TOLERANCE_C,
  CUSTOM_TEMP_WATCH_MS,
  MODE_BREW,
  POST_MODE_SETTLE_MS,
  SHOT_SAVED_POLL_DELAY_MS,
  SHOT_SAVED_POLL_RETRIES,
} from './constants.js';

// Consecutive live-poll ticks the scale must read disconnected before a running point is aborted.
const SCALE_DROP_POLLS = Math.max(
  1,
  Math.round(CUSTOM_SCALE_DROP_GRACE_MS / CUSTOM_SAMPLE_INTERVAL_MS),
);

// Interactive "Custom pressures" calibration (Mode 2). The profile runs under pressure control at a
// (settable) ceiling: the restriction the user fits keeps the pump saturated at 100% duty below it,
// where the measured flow is the capacity. Each measured point is a short logged brew — the user
// dials the pressure, presses Measure, and the tool collects a per-point amount of water and auto-
// stops; after the pump stops we fetch the shot log and fit flow as the least-squares slope of weight
// vs time over that window (see analyzeCustomWindow), then show a Review where the point can be kept,
// swapped for the stored value, or redone. The offset is suppressed by the profile flag
// (ignorePressureOffset), so nothing is written to settings. A point can instead be "kept" up front
// (reused from the stored calibration), which skips the pump for that point — that's how you change
// just one point. Hand-entry of points lives in Pump Settings, not here.
export const STEP = Object.freeze({
  IDLE: 'idle', // before Begin
  WAIT_SCALE: 'wait-scale', // machine woken, waiting for the Bluetooth scale to pair
  HEATING: 'heating', // profile selected, waiting to reach a point's temperature
  READY: 'ready', // at temperature, waiting for Start pump for the current point
  PUMPING: 'pumping', // pump running — settling, then (after Measure) collecting the window
  ANALYZING: 'analyzing', // pump stopped, fetching the shot log and fitting the window
  REVIEW: 'review', // point captured — keep measured / keep current / redo
  DONE: 'done', // both points resolved, fit ready to apply
  ERROR: 'error',
});

// Measurement caps (volume in grams, time in seconds) are machine settings (pumpCalMeasureGrams /
// pumpCalMeasureSeconds), edited in Pump Parameters and loaded here; both apply to every point. A
// missing/invalid value falls back to the default. The firmware floors them at its own minimum; we
// clamp here too so the UI never acts on a sub-floor value.
function clampMeasureGrams(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return CUSTOM_MEASURE_GRAMS;
  return Math.max(CUSTOM_MIN_GRAMS, n);
}
function clampMeasureWindowMs(v) {
  const secs = Math.round(Number(v));
  if (!Number.isFinite(secs) || secs <= 0) return CUSTOM_MEASURE_WINDOW_MS;
  return Math.max(CUSTOM_MIN_SECONDS, secs) * 1000;
}

function makeGeoModel(currentCoeffs) {
  try {
    const [f1, f9] = parseCoeffs(currentCoeffs);
    const slope = (f9 - f1) / 8;
    return p => f1 + slope * (p - 1);
  } catch {
    return null; // fall back to raw scale flow (valid at 100% duty)
  }
}

// A usable stored point for index i (0 = low -> P1/F1, 1 = high -> P2/F2), or null.
function storedPointFor(stored, i) {
  if (!stored) return null;
  const p = i === 0 ? stored.p1 : stored.p2;
  const f = i === 0 ? stored.f1 : stored.f2;
  const temp = i === 0 ? stored.t1 : stored.t2;
  if (p > 0 && f > 0) return { pressure: p, flow: f, temperature: temp || null, kept: true };
  return null;
}

// Whether point i can be resolved given its mode: measured (always), or kept (a stored point exists).
function pointResolvable(mode, storedSnap, i) {
  if (mode === 'measure') return true;
  if (mode === 'keep') return Boolean(storedPointFor(storedSnap, i));
  return false;
}

export function useCustomCalibration({ currentCoeffs, onApplied }) {
  const apiService = useContext(ApiServiceContext);

  const [step, setStep] = useState(STEP.IDLE);
  const [pointIndex, setPointIndex] = useState(0); // 0 = low, 1 = high
  const [temps, setTemps] = useState([CUSTOM_DEFAULT_TEMP_C, CUSTOM_DEFAULT_TEMP_C]);
  const [pointModes, setPointModes] = useState(['measure', 'measure']); // per point: 'measure' | 'keep'
  const [stored, setStored] = useState(null); // { p1,f1,p2,f2,t1,t2 } from /api/settings
  const [maxPressure, setMaxPressure] = useState(CUSTOM_MAX_PRESSURE_BAR);
  const [measureGrams, setMeasureGramsState] = useState([
    CUSTOM_MEASURE_GRAMS,
    CUSTOM_MEASURE_GRAMS,
  ]); // volume cap, same for every point, loaded from settings
  const [measureWindowMs, setMeasureWindowMsState] = useState(CUSTOM_MEASURE_WINDOW_MS); // time cap (ms), loaded from settings
  const [points, setPoints] = useState([]); // resolved points in order [{ pressure, flow, temperature, ... }]
  const [grams, setGrams] = useState(0); // live progress while pumping
  const [measuring, setMeasuring] = useState(false); // true once Measure is pressed (window collecting)
  const [reviewPoint, setReviewPoint] = useState(null); // the just-captured candidate awaiting Review
  const [results, setResults] = useState(null);
  const [logs, setLogs] = useState([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // True while in ERROR after a run was captured: the shot is saved on the machine, so the finalize
  // (read-back + fit) can be retried without re-pumping. Drives the "Finish Calculation" button.
  const [canFinishCalc, setCanFinishCalc] = useState(false);
  const [errorRedoable, setErrorRedoable] = useState(false); // ERROR was a point-measurement failure, so the point can be re-run keeping the others

  // Sequence/session bookkeeping that must survive async user interaction.
  const sessionRef = useRef(false);
  const prevProfileRef = useRef(null);
  const restorePendingRef = useRef(false); // machine may be on the cal profile; cleared only on a successful restore
  const cancelledRef = useRef(false); // set by cancel() to abort an in-flight read-back wait
  const pointsRef = useRef([]);
  const pointIndexRef = useRef(0);
  const modesRef = useRef(['measure', 'measure']);
  const tempsRef = useRef([CUSTOM_DEFAULT_TEMP_C, CUSTOM_DEFAULT_TEMP_C]);
  const storedRef = useRef(null);
  const maxPressureRef = useRef(CUSTOM_MAX_PRESSURE_BAR);
  const measureGramsRef = useRef(measureGrams);
  const measureWindowMsRef = useRef(measureWindowMs);
  const reviewPointRef = useRef(null);
  const startWeightRef = useRef(0);
  const monitorRef = useRef(null); // live-grams poll while pumping
  const settleTimerRef = useRef(null); // safety auto-stop before Measure is pressed
  const capTimerRef = useRef(null); // safety auto-stop after Measure
  const tempWatchRef = useRef(null);
  const tempStableSinceRef = useRef(null);
  const scaleWatchRef = useRef(null); // poll for the scale to pair after waking the machine
  const scaleDropCountRef = useRef(0); // consecutive live polls with the scale disconnected while pumping
  const scaleAbortRef = useRef(null); // -> abortForScaleLoss, called from the live monitors via ref

  // Run/capture bookkeeping.
  const preIdsRef = useRef(new Set());
  const pumpingRef = useRef(false);
  const measuringRef = useRef(false);
  const capturingRef = useRef(false);
  const stopRef = useRef(null);
  const proceedRef = useRef(null);

  // Shot-saved listener plumbing.
  const listenersRef = useRef([]);
  const savedShotIdRef = useRef(null);
  const savedWakeRef = useRef(null);

  const pushLog = useCallback((msg, tone = 'info') => {
    setLogs(prev => [...prev, { key: prev.length, msg, tone }]);
  }, []);

  const clearLiveTimers = useCallback(() => {
    for (const ref of [monitorRef, settleTimerRef, capTimerRef, tempWatchRef, scaleWatchRef]) {
      if (ref.current) {
        clearTimeout(ref.current);
        clearInterval(ref.current);
        ref.current = null;
      }
    }
  }, []);

  const detachListeners = useCallback(() => {
    if (apiService) for (const [type, id] of listenersRef.current) apiService.off(type, id);
    listenersRef.current = [];
    savedWakeRef.current?.();
  }, [apiService]);

  const listen = useCallback(
    (type, handler) => listenersRef.current.push([type, apiService.on(type, handler)]),
    [apiService],
  );

  const stopPump = useCallback(() => {
    if (!apiService) return;
    try {
      apiService.send({ tp: 'req:process:deactivate' });
      apiService.send({ tp: 'req:process:clear' });
    } catch {
      // Socket down (offline): send() throws. The firmware's run cap stops the pump on its own, so
      // swallow it — otherwise the throw escapes stopAndCapture (blocking the capture and its offline
      // recovery) and endSession/cancel (wedging them). The stop just can't reach the machine until
      // the connection is back, which is unavoidable.
    }
  }, [apiService]);

  // Put the machine back: restore the user's profile and remove the custom profile. No offset
  // handling — the profile flag suppressed it only for the duration of each run.
  const endSession = useCallback(async () => {
    clearLiveTimers();
    detachListeners();
    stopPump();
    pumpingRef.current = false;
    measuringRef.current = false;
    // Only when a restore is still owed: once we've put a profile back, a later endSession must not
    // re-select (it could land on a different profile than the one the user started on).
    if (apiService && restorePendingRef.current) {
      // Put a usable profile back. Mirrors the guided fix (jniebuhr#909): if we don't have the
      // user's previous profile remembered — or an earlier restore failed while offline — fall back
      // to the first non-calibration profile so the machine is never stranded on the cal profile.
      // On failure keep prevProfileRef and the restore-pending flag so a later exit retries.
      try {
        let profileToRestore = prevProfileRef.current;
        if (!profileToRestore) {
          const list = await apiService.request({ tp: 'req:profiles:list', minimal: true });
          profileToRestore = list.profiles?.find(
            p => p.id !== CUSTOM_CALIBRATION_PROFILE_ID && p.id !== CALIBRATION_PROFILE_ID,
          )?.id;
        }
        if (profileToRestore) {
          await apiService.request({ tp: 'req:profiles:select', id: profileToRestore });
          prevProfileRef.current = null;
          restorePendingRef.current = false;
        } else {
          pushLog(t`No other profile found to switch back to.`, 'warn');
        }
      } catch (e) {
        const message = e.message;
        pushLog(t`Could not restore your profile: ${message}`, 'warn');
        // Keep prevProfileRef and restorePendingRef so a later exit (once reconnected) retries.
      }
      try {
        await apiService.request({ tp: 'req:profiles:delete', id: CUSTOM_CALIBRATION_PROFILE_ID });
      } catch {
        // may not exist / offline — ignore
      }
    }
    sessionRef.current = false;
  }, [apiService, clearLiveTimers, detachListeners, stopPump, pushLog]);

  const fail = useCallback(
    async message => {
      pushLog(t`Error: ${message}`, 'err');
      setStep(STEP.ERROR);
      await endSession();
    },
    [pushLog, endSession],
  );

  // A measurement failed on the current point (scale dropped, or the window won't fit). Unlike fail(),
  // this keeps the session alive (machine stays on the cal profile) and marks the error redo-able, so
  // the user can re-run just this point — keeping the points already accepted — instead of starting
  // over. "Start over" from the error does the full teardown + profile restore.
  const failPoint = useCallback(
    message => {
      pushLog(t`Error: ${message}`, 'err');
      clearLiveTimers();
      stopPump();
      pumpingRef.current = false;
      measuringRef.current = false;
      setMeasuring(false);
      capturingRef.current = false;
      setCanFinishCalc(false);
      setErrorRedoable(true);
      setStep(STEP.ERROR);
    },
    [pushLog, clearLiveTimers, stopPump],
  );

  // The scale dropped while the pump was running. The fit needs an unbroken scale across the window,
  // so the run can't be used — stop the pour now instead of letting it run to the settle/measure cap,
  // and fail. Not retryable (re-fitting the saved shot would hit the same gap), so no Finish Calculation.
  const abortForScaleLoss = useCallback(() => {
    if (capturingRef.current || !pumpingRef.current) return;
    capturingRef.current = true;
    pumpingRef.current = false;
    scaleDropCountRef.current = 0;
    failPoint(
      t`The scale disconnected while the pump was running, so this run can't be used. Reconnect the scale and redo this point.`,
    );
  }, [failPoint]);
  scaleAbortRef.current = abortForScaleLoss;

  // Called at the top of each live monitor tick while the pump runs. Counts consecutive disconnected
  // polls and, once a real drop (not a one-frame blip) is confirmed, aborts the run. Returns true when
  // it tripped so the monitor can stop its own work for this tick.
  const scaleDropTripped = useCallback(() => {
    const connected = machine.value?.status?.bluetoothConnected;
    if (connected === false) {
      scaleDropCountRef.current += 1;
      if (scaleDropCountRef.current >= SCALE_DROP_POLLS) {
        scaleAbortRef.current?.();
        return true;
      }
    } else if (connected) {
      scaleDropCountRef.current = 0;
    }
    return false;
  }, []);

  // Load the stored calibration points + ceiling so the UI can offer "keep" and the run can use the
  // user's chosen ceiling. Best-effort; failure leaves keep disabled and the fallback ceiling.
  const loadStored = useCallback(async () => {
    try {
      const s = await getSettings();
      const toNum = v => (Number.isFinite(Number.parseFloat(v)) ? Number.parseFloat(v) : 0);
      const snap = {
        p1: toNum(s.pumpCalP1),
        f1: toNum(s.pumpCalF1),
        p2: toNum(s.pumpCalP2),
        f2: toNum(s.pumpCalF2),
        t1: toNum(s.pumpCalT1),
        t2: toNum(s.pumpCalT2),
      };
      const mp = Number.parseFloat(s.pumpCalMaxPressure);
      setStored(snap);
      storedRef.current = snap;
      if (Number.isFinite(mp) && mp > 0) {
        setMaxPressure(mp);
        maxPressureRef.current = mp;
      }
      const vol = clampMeasureGrams(s.pumpCalMeasureGrams);
      const mg = [vol, vol];
      setMeasureGramsState(mg);
      measureGramsRef.current = mg;
      const win = clampMeasureWindowMs(s.pumpCalMeasureSeconds);
      setMeasureWindowMsState(win);
      measureWindowMsRef.current = win;
      return snap;
    } catch {
      return storedRef.current;
    }
  }, []);

  useEffect(() => {
    loadStored();
  }, [loadStored]);

  const waitForSavedShot = useCallback(
    async preIds => {
      for (let attempt = 1; attempt <= SHOT_SAVED_POLL_RETRIES; attempt++) {
        if (cancelledRef.current) throw new Error(t`Cancelled.`);
        if (savedShotIdRef.current !== null) return savedShotIdRef.current;
        const index = await fetchShotIndex();
        // Scope to THIS cal mode's own runs: with a second client on the machine, "newest shot not
        // seen" could otherwise pick another client's shot. (The fast-path above comes from the
        // broadcast shot-saved event, which isn't profile-scoped; captureFromLog verifies it after
        // fetching and re-polls here if it wasn't a cal shot.)
        const fresh = index
          .filter(e => !preIds.has(e.id) && e.profileId === CUSTOM_CALIBRATION_PROFILE_ID)
          .sort((a, b) => b.timestamp - a.timestamp);
        if (fresh.length) return fresh[0].id;
        // After a client drop the machine keeps pumping to its own cap and only saves the run when
        // that ends, so the shot can appear several seconds late. Only say so once we're past the
        // normal save delay (~3 s of extended recording), so a healthy run doesn't flash this.
        if (attempt === 5) pushLog(t`Waiting for the machine to finish saving the run...`);
        if (attempt === SHOT_SAVED_POLL_RETRIES) break;
        await new Promise(resolve => {
          const timer = setTimeout(resolve, SHOT_SAVED_POLL_DELAY_MS);
          savedWakeRef.current = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        savedWakeRef.current = null;
      }
      throw new Error(
        t`The machine hasn't saved the run yet — wait a few seconds and tap Finish Calculation.`,
      );
    },
    [pushLog],
  );

  // Fetch the just-finished run's log, fit the window, and hold the point for Review (not pushed yet).
  // Two phases with different recoverability:
  //   1. Read-back (find + fetch the saved shot). The run is on the machine's flash, so a failure here
  //      — lost connection, or the shot not indexed yet — is retryable without re-pumping: offer Finish.
  //   2. Analysis (fit the window). A failure here is a problem with the measurement itself (the scale
  //      dropped mid-window, or the window won't fit), so re-fitting the same shot can't help — fail
  //      terminally with no Finish Calculation.
  const captureFromLog = useCallback(
    async preIds => {
      setStep(STEP.ANALYZING);
      let shot;
      try {
        const shotId = await waitForSavedShot(preIds);
        detachListeners();
        pushLog(t`Analyzing run #${shotId}...`);
        shot = await fetchAndParseShot(shotId, msg => pushLog(msg, 'warn'));
        // Guard the fast-path: savedShotIdRef is set from a non-profile-scoped event, so a shot from
        // another client could slip in. If this isn't a custom-cal run, drop it and retry (the
        // profile-filtered poll in waitForSavedShot will then find the right one).
        if (shot.profileId && shot.profileId !== CUSTOM_CALIBRATION_PROFILE_ID) {
          savedShotIdRef.current = null;
          throw new Error(
            t`That run wasn't the calibration shot — tap Finish Calculation to retry.`,
          );
        }
      } catch (e) {
        if (cancelledRef.current) return; // user cancelled the wait; cancel() owns the UI from here
        // Reading the run back failed, but the shot is saved on the machine — offer to retry the
        // read-back (see finishCalculation) rather than discarding a completed run.
        setCanFinishCalc(true);
        if (e instanceof TypeError) {
          // fetch() rejects with a TypeError ("Failed to fetch") on a lost connection — common on a
          // phone (Wi-Fi sleep/roam) and right after a long run. Not a real failure of the run.
          pushLog(
            t`Your measurement was saved on the machine — only reading it back failed. Reconnect and calculate the result.`,
            'warn',
          );
        } else {
          pushLog(t`Error: ${e.message}`, 'warn');
        }
        setStep(STEP.ERROR);
        await endSession();
        return;
      }
      try {
        const geoModel = makeGeoModel(currentCoeffs);
        const i = pointsRef.current.length;
        const r = analyzeCustomWindow(shot.samples, {
          targetGrams: measureGramsRef.current[i],
          windowMs: measureWindowMsRef.current,
          geoModel,
          minGrams: CUSTOM_MIN_GRAMS,
          splitHalfTol: CUSTOM_SPLIT_HALF_TOL,
          pressureTrendTol: CUSTOM_PRESSURE_TREND_TOL,
        });
        const label = i === 0 ? t`low point` : t`high point`;
        const bar = r.pressure.toFixed(2);
        const flow = r.flow.toFixed(3);
        const duty = r.dutyRatio === null ? '—' : `${(r.dutyRatio * 100).toFixed(0)}%`;
        pushLog(t`Captured ${label}: ${bar} bar, ${flow} g/s (duty ${duty}).`, 'ok');
        if (!r.steady) {
          if (r.lowSample) {
            const g = r.grams.toFixed(0);
            pushLog(
              t`Only ${g} g collected — low confidence. Consider a redo with more water.`,
              'warn',
            );
          } else if (r.splitHalfDelta > CUSTOM_SPLIT_HALF_TOL) {
            const pct = (r.splitHalfDelta * 100).toFixed(0);
            pushLog(
              t`Flow drifted ${pct}% across the window — temperature or restriction was not steady. Consider a redo.`,
              'warn',
            );
          } else {
            pushLog(
              t`Pressure drifted across the window — the measurement may have started before pressure settled. Consider a redo.`,
              'warn',
            );
          }
        }
        // Duty advisory (not a gate): a throttled point is a valid, model-free capacity measurement,
        // just lower precision. Surface it without rejecting the point.
        if (r.dutyRatio !== null && r.dutyRatio < 0.85) {
          const dutyPct = (r.dutyRatio * 100).toFixed(0);
          if (r.dutyRatio < 0.4) {
            pushLog(
              t`Measured at ${dutyPct}% duty cycle. The extrapolation to full-duty capacity scales measurement noise by 1/duty, and the duty estimate itself becomes unreliable at low duty. Re-measure with reduced restriction so the pump operates at or near 100% duty.`,
              'warn',
            );
          } else {
            pushLog(
              t`Measured at ${dutyPct}% duty cycle; capacity extrapolated to 100% duty. A measurement at or near full duty has lower measurement uncertainty.`,
            );
          }
        }
        const rp = {
          i,
          pressure: r.pressure,
          flow: r.flow,
          temperature: r.temperature,
          steady: r.steady,
          lowSample: r.lowSample,
          dutyRatio: r.dutyRatio,
          grams: r.grams,
        };
        reviewPointRef.current = rp;
        setReviewPoint(rp);
        setStep(STEP.REVIEW);
      } catch (e) {
        if (cancelledRef.current) return; // user cancelled; cancel() owns the UI from here
        // The run read back fine; the measurement itself won't fit (e.g. the scale dropped mid-window).
        // Re-fitting the same shot can't help, but re-running this point can — keep the others.
        failPoint(e.message);
      }
    },
    [waitForSavedShot, detachListeners, pushLog, currentCoeffs, failPoint, endSession],
  );

  // Recovery from a finalize failure: the run is already saved on the machine, so re-fetch and re-fit
  // it without re-pumping. Reuses the normal capture path, which re-finds the shot by preIds (the id
  // may never have been learned if the drop hit the very first request).
  const finishCalculation = useCallback(async () => {
    if (step === STEP.ANALYZING) return;
    pushLog(t`Reading the saved run back and calculating...`);
    await captureFromLog(preIdsRef.current);
  }, [step, pushLog, captureFromLog]);

  const stopAndCapture = useCallback(() => {
    if (!pumpingRef.current || capturingRef.current) return;
    capturingRef.current = true;
    pumpingRef.current = false;
    measuringRef.current = false;
    setMeasuring(false);
    clearLiveTimers();
    stopPump();
    captureFromLog(preIdsRef.current);
  }, [clearLiveTimers, stopPump, captureFromLog]);
  stopRef.current = stopAndCapture;

  // Select the profile at a point's temperature and wait (one-sided) until hot enough.
  const prepPoint = useCallback(
    async i => {
      setErrorRedoable(false); // starting a point attempt — any prior redo-able error is cleared
      const target = tempsRef.current[i];
      pushLog(t`Preparing point ${i + 1} (target ${target} °C)...`);
      await apiService.request({
        tp: 'req:profiles:save',
        profile: customCalProfile(target, maxPressureRef.current),
      });
      await apiService.request({ tp: 'req:profiles:select', id: CUSTOM_CALIBRATION_PROFILE_ID });
      apiService.send({ tp: 'req:change-mode', mode: MODE_BREW });
      await new Promise(r => setTimeout(r, POST_MODE_SETTLE_MS));

      const cur = machine.value?.status?.currentTemperature ?? 0;
      if (cur >= target) {
        setStep(STEP.READY);
        return;
      }
      setStep(STEP.HEATING);
      tempStableSinceRef.current = null;
      tempWatchRef.current = setInterval(() => {
        const now = machine.value?.status?.currentTemperature ?? 0;
        if (now >= target - CUSTOM_TEMP_TOLERANCE_C) {
          if (tempStableSinceRef.current === null) tempStableSinceRef.current = Date.now();
          else if (Date.now() - tempStableSinceRef.current >= CUSTOM_TEMP_STABLE_MS) {
            clearInterval(tempWatchRef.current);
            tempWatchRef.current = null;
            setStep(STEP.READY);
          }
        } else {
          tempStableSinceRef.current = null;
        }
      }, CUSTOM_TEMP_WATCH_MS);
    },
    [apiService, pushLog],
  );

  // Re-run the point that just failed (scale drop, or a window that won't fit), keeping the points
  // already accepted. The session is still alive (failPoint left it up), so prepPoint re-selects the
  // cal profile and waits for the scale, exactly like a normal next point. Defined after prepPoint so
  // its dependency array doesn't read prepPoint before initialization (that throws on every render).
  const redoPoint = useCallback(async () => {
    setErrorRedoable(false);
    cancelledRef.current = false;
    capturingRef.current = false;
    await prepPoint(pointsRef.current.length);
  }, [prepPoint]);

  // Drive the point sequence: resolve kept points immediately, hand measured points to the UI.
  const proceed = useCallback(
    async i => {
      if (i >= 2) {
        try {
          if (pointsRef.current.length < 2) {
            const n = pointsRef.current.length;
            throw new Error(
              t`Calibration needs two points but only ${n} was captured. Start over with both points set to Measure or Keep current.`,
            );
          }
          const [a, b] = pointsRef.current;
          const low = a.pressure <= b.pressure ? a : b;
          const high = a.pressure <= b.pressure ? b : a;
          const fit = fitTwoPointCoeffs(low.pressure, low.flow, high.pressure, high.flow);
          setResults({ ...fit, low, high });
          const f1 = fit.F1.toFixed(3);
          const f9 = fit.F9.toFixed(3);
          pushLog(t`Fit complete: F1 ${f1}, F9 ${f9}.`, 'ok');
          setStep(STEP.DONE);
        } catch (e) {
          await fail(e.message);
          return;
        }
        await endSession();
        return;
      }
      setPointIndex(i);
      pointIndexRef.current = i;
      setGrams(0);
      setMeasuring(false);
      const mode = modesRef.current[i];
      if (mode === 'keep') {
        const kept = storedPointFor(storedRef.current, i);
        if (!kept) {
          await fail(t`No stored point to keep for point ${i + 1}. Set it to Measure.`);
          return;
        }
        const bar = kept.pressure.toFixed(2);
        const flow = kept.flow.toFixed(3);
        pushLog(
          t`Keeping point ${i + 1}: ${bar} bar, ${flow} g/s (from stored calibration).`,
          'ok',
        );
        pointsRef.current = [...pointsRef.current, kept];
        setPoints(pointsRef.current);
        await proceed(i + 1);
        return;
      }
      await prepPoint(i);
    },
    [prepPoint, endSession, pushLog, fail],
  );
  proceedRef.current = proceed;

  const begin = useCallback(async () => {
    if (!apiService || sessionRef.current) return;
    try {
      const modes = modesRef.current;
      await loadStored();
      for (const i of [0, 1]) {
        if (!pointResolvable(modes[i], storedRef.current, i)) {
          throw new Error(t`Point ${i + 1} has no stored value to keep — set it to Measure.`);
        }
      }

      pointsRef.current = [];
      setPoints([]);
      setResults(null);
      setSaved(false);
      setReviewPoint(null);
      reviewPointRef.current = null;
      setCanFinishCalc(false);
      capturingRef.current = false;
      scaleDropCountRef.current = 0;
      cancelledRef.current = false;
      restorePendingRef.current = true;
      setErrorRedoable(false);
      sessionRef.current = true;

      const needMeasure = modes[0] === 'measure' || modes[1] === 'measure';
      if (!needMeasure) {
        // Nothing to pump — resolve both points from stored numbers and fit.
        await proceed(0);
        return;
      }

      // Measuring: remember the user's profile, wake the machine out of standby into the calibration
      // profile (so the Bluetooth scale can pair and the boiler holds the measurement temp instead of
      // heating hard), then wait for the scale before running any point.
      const status = machine.value?.status || {};
      const prev = status.selectedProfileId;
      if (prev && prev !== CUSTOM_CALIBRATION_PROFILE_ID) prevProfileRef.current = prev;

      const firstMeasured = modes[0] === 'measure' ? 0 : 1;
      const wakeTemp = tempsRef.current[firstMeasured];
      pushLog(t`Waking the machine...`);
      await apiService.request({
        tp: 'req:profiles:save',
        profile: customCalProfile(wakeTemp, maxPressureRef.current),
      });
      await apiService.request({ tp: 'req:profiles:select', id: CUSTOM_CALIBRATION_PROFILE_ID });
      apiService.send({ tp: 'req:change-mode', mode: MODE_BREW });

      if (machine.value?.status?.bluetoothConnected) {
        await proceed(0);
        return;
      }
      pushLog(t`Waiting for your Bluetooth scale to connect...`);
      // Show the point actually being measured while we wait for the scale (e.g. keep P1 / measure P2
      // wakes to P2's temperature) instead of the point-1 default, which proceed() would only correct
      // once the scale connects.
      setPointIndex(firstMeasured);
      pointIndexRef.current = firstMeasured;
      setStep(STEP.WAIT_SCALE);
      scaleWatchRef.current = setInterval(() => {
        if (machine.value?.status?.bluetoothConnected) {
          clearInterval(scaleWatchRef.current);
          scaleWatchRef.current = null;
          proceed(0);
        }
      }, CUSTOM_TEMP_WATCH_MS);
    } catch (e) {
      await fail(e.message);
    }
  }, [apiService, loadStored, proceed, pushLog, fail]);

  const startPump = useCallback(async () => {
    if (!apiService || step !== STEP.READY) return;
    const cur = machine.value?.status?.currentTemperature ?? 0;
    if (cur > CUSTOM_MAX_TEMP_C) {
      const temp = Math.round(cur);
      pushLog(
        t`Too hot to measure (${temp} °C). Run some water or wait until it's below ${CUSTOM_MAX_TEMP_C} °C, then Start pump.`,
        'warn',
      );
      return;
    }
    const label = pointIndex === 0 ? t`low point` : t`high point`;
    pushLog(
      t`Running the pump for the ${label}. Set your pressure, then press Measure to capture.`,
    );

    const before = await fetchShotIndex();
    const preIds = new Set(before.map(e => e.id));
    preIdsRef.current = preIds;
    savedShotIdRef.current = null;
    listen('evt:history-shot-saved', m => {
      if (typeof m.id !== 'number' || preIds.has(m.id)) return;
      savedShotIdRef.current = m.id;
      savedWakeRef.current?.();
    });
    apiService.send({ tp: 'req:process:activate', ignoreWarnings: true });
    capturingRef.current = false;
    pumpingRef.current = true;
    measuringRef.current = false;
    setMeasuring(false);
    setCanFinishCalc(false);
    setStep(STEP.PUMPING);

    // Settle phase: show accumulating water, but don't capture until the user presses Measure. A
    // generous safety stops the pump if it's left running unattended before Measure.
    startWeightRef.current = machine.value?.status?.currentWeight || 0;
    setGrams(0);
    scaleDropCountRef.current = 0;
    monitorRef.current = setInterval(() => {
      if (scaleDropTripped()) return;
      const got = (machine.value?.status?.currentWeight || 0) - startWeightRef.current;
      setGrams(got > 0 ? got : 0);
    }, CUSTOM_SAMPLE_INTERVAL_MS);
    settleTimerRef.current = setTimeout(() => stopRef.current?.(), CUSTOM_SETTLE_CAP_MS);
  }, [apiService, step, pointIndex, pushLog, listen, scaleDropTripped]);

  // User has dialed the pressure and it's steady: start the measurement window. Reset the grams
  // baseline here so progress counts from the Measure press, collect the per-point target, then stop.
  const measure = useCallback(() => {
    if (!pumpingRef.current || measuringRef.current || capturingRef.current) return;
    measuringRef.current = true;
    setMeasuring(true);
    if (settleTimerRef.current) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    if (monitorRef.current) {
      clearInterval(monitorRef.current);
      monitorRef.current = null;
    }
    const target = measureGramsRef.current[pointIndexRef.current];
    const label = pointIndexRef.current === 0 ? t`low point` : t`high point`;
    const windowMs = measureWindowMsRef.current;
    const secs = Math.round(windowMs / 1000);
    pushLog(t`Measuring the ${label}: stops at ${target} g or ${secs} s, whichever comes first...`);
    startWeightRef.current = machine.value?.status?.currentWeight || 0;
    const measureStartMs = Date.now();
    setGrams(0);
    scaleDropCountRef.current = 0;
    monitorRef.current = setInterval(() => {
      if (scaleDropTripped()) return;
      const got = (machine.value?.status?.currentWeight || 0) - startWeightRef.current;
      setGrams(got > 0 ? got : 0);
      // Stop at the gram cap, or at the time cap once at least the confidence floor is collected. The
      // time cap bounds the high point's temperature droop; the floor keeps a very slow point from
      // stopping with too little water to read (CUSTOM_MEASURE_CAP_MS is the hard backstop).
      const timedOut = Date.now() - measureStartMs >= windowMs && got >= CUSTOM_MIN_GRAMS;
      if (got >= target || timedOut) stopRef.current?.();
    }, CUSTOM_SAMPLE_INTERVAL_MS);
    capTimerRef.current = setTimeout(() => stopRef.current?.(), CUSTOM_MEASURE_CAP_MS);
  }, [pushLog, scaleDropTripped]);

  // Review actions (after a measured point is captured and held in reviewPoint).
  const acceptMeasured = useCallback(async () => {
    const rp = reviewPointRef.current;
    if (!rp) return;
    pointsRef.current = [
      ...pointsRef.current,
      {
        pressure: rp.pressure,
        flow: rp.flow,
        temperature: rp.temperature,
        kept: false,
        steady: rp.steady,
        lowSample: rp.lowSample,
        dutyRatio: rp.dutyRatio,
      },
    ];
    setPoints(pointsRef.current);
    reviewPointRef.current = null;
    setReviewPoint(null);
    await proceedRef.current?.(rp.i + 1);
  }, []);

  const reviewKeepCurrent = useCallback(async () => {
    const rp = reviewPointRef.current;
    if (!rp) return;
    const kept = storedPointFor(storedRef.current, rp.i);
    if (!kept) {
      await fail(t`No stored point to keep for point ${rp.i + 1}.`);
      return;
    }
    const bar = kept.pressure.toFixed(2);
    const flow = kept.flow.toFixed(3);
    pushLog(t`Using the stored point ${rp.i + 1} instead: ${bar} bar, ${flow} g/s.`, 'ok');
    pointsRef.current = [...pointsRef.current, kept];
    setPoints(pointsRef.current);
    reviewPointRef.current = null;
    setReviewPoint(null);
    await proceedRef.current?.(rp.i + 1);
  }, [pushLog, fail]);

  const reviewRedo = useCallback(async () => {
    reviewPointRef.current = null;
    setReviewPoint(null);
    setGrams(0);
    setMeasuring(false);
    pushLog(t`Redoing point ${pointIndexRef.current + 1}.`);
    // Don't assume the machine is still awake: a connection gap since the point ran can drop it to
    // standby, which unpairs the scale and leaves Start pump unusable. If the scale is still there,
    // prepPoint re-asserts the profile and returns to READY; if not, re-wake and wait for the scale
    // first — the same sequence Begin runs.
    const i = pointIndexRef.current;
    if (machine.value?.status?.bluetoothConnected) {
      await prepPoint(i);
      return;
    }
    try {
      await apiService.request({
        tp: 'req:profiles:save',
        profile: customCalProfile(tempsRef.current[i], maxPressureRef.current),
      });
      await apiService.request({ tp: 'req:profiles:select', id: CUSTOM_CALIBRATION_PROFILE_ID });
      apiService.send({ tp: 'req:change-mode', mode: MODE_BREW });
    } catch (e) {
      await fail(e.message);
      return;
    }
    pushLog(t`Waiting for your Bluetooth scale to reconnect...`);
    setStep(STEP.WAIT_SCALE);
    scaleWatchRef.current = setInterval(() => {
      if (machine.value?.status?.bluetoothConnected) {
        clearInterval(scaleWatchRef.current);
        scaleWatchRef.current = null;
        prepPoint(i);
      }
    }, CUSTOM_TEMP_WATCH_MS);
  }, [pushLog, prepPoint, apiService, fail]);

  const cancel = useCallback(async () => {
    cancelledRef.current = true; // abort an in-flight read-back poll (checked in waitForSavedShot)
    savedWakeRef.current?.(); // break its sleep immediately so it stops without waiting out the poll
    await endSession();
    setStep(STEP.IDLE);
    setPointIndex(0);
    pointIndexRef.current = 0;
    pointsRef.current = [];
    setPoints([]);
    setGrams(0);
    setMeasuring(false);
    capturingRef.current = false;
    scaleDropCountRef.current = 0;
    reviewPointRef.current = null;
    setReviewPoint(null);
    setResults(null);
    setSaved(false);
    setSaving(false);
    setCanFinishCalc(false);
    setErrorRedoable(false);
    setLogs([]);
    loadStored();
  }, [endSession, loadStored]);

  const apply = useCallback(async () => {
    if (!results) return;
    setSaving(true);
    try {
      const { low, high, newCoeffs } = results;
      const fields = {
        pumpModelCoeffs: newCoeffs,
        pumpCalP1: low.pressure.toFixed(3),
        pumpCalF1: low.flow.toFixed(3),
        pumpCalP2: high.pressure.toFixed(3),
        pumpCalF2: high.flow.toFixed(3),
        pumpCalT1: (low.temperature ?? 0).toFixed(3),
        pumpCalT2: (high.temperature ?? 0).toFixed(3),
      };
      updateSettingsCache(await postSettings(fields));
      pushLog(t`Saved to machine: coefficients ${newCoeffs} and the measured points.`, 'ok');
      setSaved(true);
      await loadStored();
      onApplied?.(newCoeffs);
    } catch (e) {
      const message = e.message;
      pushLog(t`Save failed: ${message}`, 'err');
    } finally {
      setSaving(false);
    }
  }, [results, pushLog, onApplied, loadStored]);

  const setPointTemp = useCallback((i, value) => {
    setTemps(prev => {
      const next = [...prev];
      next[i] = value;
      tempsRef.current = next;
      return next;
    });
  }, []);

  const setPointMode = useCallback((i, mode) => {
    setPointModes(prev => {
      const next = [...prev];
      next[i] = mode;
      modesRef.current = next;
      return next;
    });
  }, []);

  // Safety net: if the component unmounts mid-session, put the machine back.
  useEffect(() => {
    return () => {
      cancelledRef.current = true; // stop any in-flight read-back poll from running on after unmount
      // Restore even if the session was already marked ended: a drop may have left the machine on
      // the cal profile with the restore still owed (restorePendingRef), which endSession retries.
      if (sessionRef.current || restorePendingRef.current) {
        clearLiveTimers();
        detachListeners();
        stopPump();
        endSession();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const busy = step !== STEP.IDLE && step !== STEP.DONE && step !== STEP.ERROR;
  const canKeep = [Boolean(storedPointFor(stored, 0)), Boolean(storedPointFor(stored, 1))];
  // Something a stray Cancel could throw away: an accepted point, or one waiting in Review.
  const hasCapture = points.length > 0 || reviewPoint !== null;

  // Why Begin can't go yet (shown inline next to the button), or null when it can.
  let beginBlockReason = null;
  if (!machine.value?.connected) {
    beginBlockReason = t`Not connected to the machine.`;
  } else {
    for (const i of [0, 1]) {
      if (!pointResolvable(pointModes[i], stored, i)) {
        beginBlockReason = t`Point ${i + 1} has no stored value — set it to Measure.`;
        break;
      }
    }
  }
  const canBegin = beginBlockReason === null;

  return {
    step,
    pointIndex,
    temps,
    pointModes,
    canKeep,
    stored,
    maxPressure,
    points,
    grams,
    measuring,
    reviewPoint,
    results,
    logs,
    saving,
    saved,
    canFinishCalc,
    busy,
    hasCapture,
    canBegin,
    beginBlockReason,
    measureTarget: measureGrams[pointIndex],
    measureWindowMs,
    reviewCanKeepCurrent: reviewPoint ? Boolean(storedPointFor(stored, reviewPoint.i)) : false,
    setPointTemp,
    setPointMode,
    begin,
    startPump,
    measure,
    stopAndCapture,
    acceptMeasured,
    reviewKeepCurrent,
    reviewRedo,
    finishCalculation,
    redoPoint,
    errorRedoable,
    cancel,
    reset: cancel,
    apply,
  };
}
