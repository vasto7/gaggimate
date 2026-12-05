import { useCallback, useContext, useEffect, useRef, useState } from 'preact/hooks';
import { t } from '@lingui/core/macro';
import { ApiServiceContext, machine, updateSettingsCache } from '../../services/ApiService.js';
import { analyzeCustomWindow, fitTwoPointCoeffs, parseCoeffs } from '../../utils/pumpFlowCalibration.js';
import { fetchAndParseShot, fetchShotIndex, getSettings, postSettings } from './api.js';
import { customCalProfile, CUSTOM_CALIBRATION_PROFILE_ID } from './profile.js';
import {
  CUSTOM_DEFAULT_TEMP_C,
  CUSTOM_MAX_PRESSURE_BAR,
  CUSTOM_MAX_TEMP_C,
  CUSTOM_MEASURE_CAP_MS,
  CUSTOM_MEASURE_GRAMS,
  CUSTOM_MIN_GRAMS,
  CUSTOM_PRESSURE_TREND_TOL,
  CUSTOM_SAMPLE_INTERVAL_MS,
  CUSTOM_SETTLE_GRAMS,
  CUSTOM_SPLIT_HALF_TOL,
  CUSTOM_TEMP_STABLE_MS,
  CUSTOM_TEMP_TOLERANCE_C,
  CUSTOM_TEMP_WATCH_MS,
  MODE_BREW,
  POST_MODE_SETTLE_MS,
  SHOT_SAVED_POLL_DELAY_MS,
  SHOT_SAVED_POLL_RETRIES,
} from './constants.js';

// Interactive "Custom pressures" calibration (Mode 2). The profile runs under pressure control at a
// (settable) ceiling: the restriction the user fits keeps the pump saturated at 100% duty below it,
// where the measured flow is the capacity. Each point is a short logged brew; after the pump stops
// we fetch the shot log and fit flow as the least-squares slope of weight vs time over the last
// ~50 g window (see analyzeCustomWindow), rather than sampling live over the websocket. The offset
// is suppressed by the profile flag (ignorePressureOffset), so nothing is written to settings.
// Either point can instead be "kept" — reused from the stored calibration points without a run.
export const STEP = Object.freeze({
  IDLE: 'idle', // before Begin
  HEATING: 'heating', // profile selected, waiting to reach a point's temperature
  READY: 'ready', // at temperature, waiting for Start pump for the current point
  PUMPING: 'pumping', // pump running, collecting water; user presses Stop & capture
  ANALYZING: 'analyzing', // pump stopped, fetching the shot log and fitting the window
  DONE: 'done', // both points resolved, fit ready to apply
  ERROR: 'error',
});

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

export function useCustomCalibration({ currentCoeffs, onApplied }) {
  const apiService = useContext(ApiServiceContext);

  const [step, setStep] = useState(STEP.IDLE);
  const [pointIndex, setPointIndex] = useState(0); // 0 = low, 1 = high
  const [temps, setTemps] = useState([CUSTOM_DEFAULT_TEMP_C, CUSTOM_DEFAULT_TEMP_C]);
  const [pointModes, setPointModes] = useState(['measure', 'measure']); // per point: 'measure' | 'keep'
  const [stored, setStored] = useState(null); // { p1,f1,p2,f2,t1,t2 } from /api/settings
  const [maxPressure, setMaxPressure] = useState(CUSTOM_MAX_PRESSURE_BAR);
  const [points, setPoints] = useState([]); // resolved points in order [{ pressure, flow, temperature, ... }]
  const [grams, setGrams] = useState(0); // live progress while pumping
  const [results, setResults] = useState(null);
  const [logs, setLogs] = useState([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  // Sequence/session bookkeeping that must survive async user interaction.
  const sessionRef = useRef(false);
  const prevProfileRef = useRef(null);
  const pointsRef = useRef([]);
  const modesRef = useRef(['measure', 'measure']);
  const storedRef = useRef(null);
  const maxPressureRef = useRef(CUSTOM_MAX_PRESSURE_BAR);
  const startWeightRef = useRef(0);
  const monitorRef = useRef(null); // live-grams poll while pumping
  const capTimerRef = useRef(null); // safety auto-stop timer
  const tempWatchRef = useRef(null);
  const tempStableSinceRef = useRef(null);

  // Run/capture bookkeeping.
  const preIdsRef = useRef(new Set());
  const pumpingRef = useRef(false);
  const capturingRef = useRef(false);
  const stopRef = useRef(null);
  const proceedRef = useRef(null);

  // Shot-saved listener plumbing.
  const listenersRef = useRef([]);
  const savedShotIdRef = useRef(null);
  const savedWakeRef = useRef(null);

  const pushLog = useCallback((text, level = 'info') => {
    setLogs(prev => [...prev, { text, level }]);
  }, []);

  const clearLiveTimers = useCallback(() => {
    for (const ref of [monitorRef, capTimerRef, tempWatchRef]) {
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
    apiService.send({ tp: 'req:process:deactivate' });
    apiService.send({ tp: 'req:process:clear' });
  }, [apiService]);

  // Put the machine back: restore the user's profile and remove the custom profile. No offset
  // handling — the profile flag suppressed it only for the duration of each run.
  const endSession = useCallback(async () => {
    clearLiveTimers();
    detachListeners();
    stopPump();
    pumpingRef.current = false;
    if (prevProfileRef.current && apiService) {
      try {
        await apiService.request({ tp: 'req:profiles:select', id: prevProfileRef.current });
      } catch (e) {
        const message = e.message;
        pushLog(t`Could not restore your profile: ${message}`, 'warn');
      }
      prevProfileRef.current = null;
    }
    if (apiService) {
      try {
        await apiService.request({ tp: 'req:profiles:delete', id: CUSTOM_CALIBRATION_PROFILE_ID });
      } catch {
        // may not exist — ignore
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
      return snap;
    } catch {
      return storedRef.current;
    }
  }, []);

  useEffect(() => {
    loadStored();
  }, [loadStored]);

  const waitForSavedShot = useCallback(async preIds => {
    for (let attempt = 1; attempt <= SHOT_SAVED_POLL_RETRIES; attempt++) {
      if (savedShotIdRef.current !== null) return savedShotIdRef.current;
      const index = await fetchShotIndex();
      const fresh = index.filter(e => !preIds.has(e.id)).sort((a, b) => b.timestamp - a.timestamp);
      if (fresh.length) return fresh[0].id;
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
    throw new Error(t`The run did not appear in shot history — was it cancelled?`);
  }, []);

  // Fetch the just-finished run's log, fit the window, record the point, advance the sequence.
  const captureFromLog = useCallback(
    async preIds => {
      setStep(STEP.ANALYZING);
      try {
        const shotId = await waitForSavedShot(preIds);
        detachListeners();
        pushLog(t`Analyzing run #${shotId}...`);
        const shot = await fetchAndParseShot(shotId, msg => pushLog(msg, 'warn'));
        const geoModel = makeGeoModel(currentCoeffs);
        const r = analyzeCustomWindow(shot.samples, {
          targetGrams: CUSTOM_MEASURE_GRAMS,
          geoModel,
          minGrams: CUSTOM_MIN_GRAMS,
          splitHalfTol: CUSTOM_SPLIT_HALF_TOL,
          pressureTrendTol: CUSTOM_PRESSURE_TREND_TOL,
        });
        const i = pointsRef.current.length;
        const label = i === 0 ? t`low point` : t`high point`;
        const bar = r.pressure.toFixed(2);
        const flow = r.flow.toFixed(3);
        const duty = r.dutyRatio === null ? '—' : `${(r.dutyRatio * 100).toFixed(0)}%`;
        pushLog(t`Captured ${label}: ${bar} bar, ${flow} g/s (duty ${duty}).`, 'ok');
        if (!r.steady) {
          if (r.lowSample) {
            const g = r.grams.toFixed(0);
            pushLog(t`Only ${g} g collected — low confidence. Consider a redo with more water.`, 'warn');
          } else {
            pushLog(t`Flow or pressure drifted during the window — less reliable. Consider a redo.`, 'warn');
          }
        }
        pointsRef.current = [
          ...pointsRef.current,
          {
            pressure: r.pressure,
            flow: r.flow,
            temperature: r.temperature,
            kept: false,
            steady: r.steady,
            lowSample: r.lowSample,
            dutyRatio: r.dutyRatio,
          },
        ];
        setPoints(pointsRef.current);
        await proceedRef.current?.(i + 1);
      } catch (e) {
        await fail(e.message);
      }
    },
    [waitForSavedShot, detachListeners, pushLog, currentCoeffs, fail],
  );

  const stopAndCapture = useCallback(() => {
    if (!pumpingRef.current || capturingRef.current) return;
    capturingRef.current = true;
    pumpingRef.current = false;
    clearLiveTimers();
    stopPump();
    captureFromLog(preIdsRef.current);
  }, [clearLiveTimers, stopPump, captureFromLog]);
  stopRef.current = stopAndCapture;

  // Select the profile at a point's temperature and wait (one-sided) until hot enough.
  const prepPoint = useCallback(
    async i => {
      const target = temps[i];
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
    [apiService, temps, pushLog],
  );

  // Drive the point sequence: resolve kept points immediately, hand measured points to the UI.
  const proceed = useCallback(
    async i => {
      if (i >= 2) {
        try {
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
      setGrams(0);
      if (modesRef.current[i] === 'keep') {
        const kept = storedPointFor(storedRef.current, i);
        if (!kept) {
          await fail(t`No stored point to keep for point ${i + 1}. Set it to Measure.`);
          return;
        }
        const bar = kept.pressure.toFixed(2);
        const flow = kept.flow.toFixed(3);
        pushLog(t`Keeping point ${i + 1}: ${bar} bar, ${flow} g/s (from stored calibration).`, 'ok');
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
      const status = machine.value?.status || {};
      if (!status.bluetoothConnected) {
        throw new Error(t`Connect a Bluetooth scale first — the measurement reads the scale.`);
      }
      if (modesRef.current[0] === 'keep' && modesRef.current[1] === 'keep') {
        throw new Error(t`At least one point must be measured.`);
      }
      await loadStored();
      for (const i of [0, 1]) {
        if (modesRef.current[i] === 'keep' && !storedPointFor(storedRef.current, i)) {
          throw new Error(t`No stored point to keep for point ${i + 1}. Set it to Measure.`);
        }
      }
      const prev = status.selectedProfileId;
      if (prev && prev !== CUSTOM_CALIBRATION_PROFILE_ID) prevProfileRef.current = prev;

      pointsRef.current = [];
      setPoints([]);
      setResults(null);
      setSaved(false);
      sessionRef.current = true;
      await proceed(0);
    } catch (e) {
      await fail(e.message);
    }
  }, [apiService, loadStored, proceed, fail]);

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
    pushLog(t`Running the pump for the ${label}. Set your pressure and let it collect; then Stop & capture.`);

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
    setStep(STEP.PUMPING);

    startWeightRef.current = machine.value?.status?.currentWeight || 0;
    setGrams(0);
    monitorRef.current = setInterval(() => {
      const got = (machine.value?.status?.currentWeight || 0) - startWeightRef.current;
      setGrams(got > 0 ? got : 0);
      if (got >= CUSTOM_MEASURE_GRAMS + CUSTOM_SETTLE_GRAMS) stopRef.current?.();
    }, CUSTOM_SAMPLE_INTERVAL_MS);
    capTimerRef.current = setTimeout(() => stopRef.current?.(), CUSTOM_MEASURE_CAP_MS);
  }, [apiService, step, pointIndex, pushLog, listen]);

  const cancel = useCallback(async () => {
    await endSession();
    setStep(STEP.IDLE);
    setPointIndex(0);
    pointsRef.current = [];
    setPoints([]);
    setGrams(0);
    setResults(null);
    setSaved(false);
    setSaving(false);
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
      if (sessionRef.current) {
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
    results,
    logs,
    saving,
    saved,
    busy,
    setPointTemp,
    setPointMode,
    begin,
    startPump,
    stopAndCapture,
    cancel,
    reset: cancel,
    apply,
  };
}
