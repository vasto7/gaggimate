import { useCallback, useContext, useEffect, useRef, useState } from 'preact/hooks';
import { t } from '@lingui/core/macro';
import { ApiServiceContext, machine, updateSettingsCache } from '../../services/ApiService.js';
import { fitTwoPointCoeffs, parseCoeffs } from '../../utils/pumpFlowCalibration.js';
import { getSettings, postCoefficients, postSettings } from './api.js';
import {
  clearBackup,
  offsetOffFields,
  offsetRestoreFields,
  saveBackup,
  snapshotOffset,
} from './offsetBackup.js';
import { customCalProfile, CUSTOM_CALIBRATION_PROFILE_ID } from './profile.js';
import {
  CUSTOM_DEFAULT_TEMP_C,
  CUSTOM_MAX_PRESSURE_BAR,
  CUSTOM_MAX_TEMP_C,
  CUSTOM_MEASURE_CAP_MS,
  CUSTOM_MEASURE_GRAMS,
  CUSTOM_PRECAPTURE_MS,
  CUSTOM_SAMPLE_INTERVAL_MS,
  CUSTOM_TEMP_STABLE_MS,
  CUSTOM_TEMP_TOLERANCE_C,
  CUSTOM_TEMP_WATCH_MS,
  MODE_BREW,
  POST_MODE_SETTLE_MS,
} from './constants.js';

// Interactive "Custom pressures" calibration (Mode 2). The profile runs under
// pressure control at CUSTOM_MAX_PRESSURE_BAR: the restriction the user fits
// keeps the pump saturated at 100% duty below the ceiling (where the measured
// flow is the capacity), and the firmware holds the ceiling if they over-close.
// The user captures two points by hand, each at its own temperature.
export const STEP = Object.freeze({
  IDLE: 'idle', // before Begin
  HEATING: 'heating', // profile selected, waiting to reach a point's temperature
  READY: 'ready', // at temperature, waiting for Start pump for the current point
  PUMPING: 'pumping', // pump running, waiting for Start measurement
  MEASURING: 'measuring', // collecting grams
  DONE: 'done', // both points captured, fit ready to apply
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

export function useCustomCalibration({ currentCoeffs, onApplied }) {
  const apiService = useContext(ApiServiceContext);

  const [step, setStep] = useState(STEP.IDLE);
  const [pointIndex, setPointIndex] = useState(0); // 0 = low, 1 = high
  const [temps, setTemps] = useState([CUSTOM_DEFAULT_TEMP_C, CUSTOM_DEFAULT_TEMP_C]);
  const [points, setPoints] = useState([]); // [{ pressure, flow }]
  const [grams, setGrams] = useState(0); // live progress during a measurement
  const [results, setResults] = useState(null);
  const [logs, setLogs] = useState([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  // Session bookkeeping — survives across the two points.
  const sessionRef = useRef(false);
  const prevProfileRef = useRef(null);
  const savedOffsetRef = useRef(null);
  const preCaptureTimerRef = useRef(null);
  const monitorRef = useRef(null); // sampling interval during a measurement
  const tempWatchRef = useRef(null); // heat-up poll
  const tempStableSinceRef = useRef(null);
  const measureRef = useRef(null); // { startWeight, startTime, pressures, fls }

  const pushLog = useCallback((text, level = 'info') => {
    setLogs(prev => [...prev, { text, level }]);
  }, []);

  const clearTimers = useCallback(() => {
    for (const ref of [preCaptureTimerRef, monitorRef, tempWatchRef]) {
      if (ref.current) {
        clearTimeout(ref.current);
        clearInterval(ref.current);
        ref.current = null;
      }
    }
  }, []);

  const stopPump = useCallback(() => {
    if (!apiService) return;
    apiService.send({ tp: 'req:process:deactivate' });
    apiService.send({ tp: 'req:process:clear' });
  }, [apiService]);

  // Put the machine back: restore the pressure offset and the user's profile,
  // and remove the custom calibration profile. Best-effort.
  const endSession = useCallback(async () => {
    clearTimers();
    stopPump();
    if (savedOffsetRef.current) {
      try {
        const updated = await postSettings(offsetRestoreFields(savedOffsetRef.current));
        updateSettingsCache(updated);
        clearBackup();
      } catch (e) {
        const message = e.message;
        pushLog(t`Could not restore pressure offset — check it in Settings: ${message}`, 'warn');
      }
      savedOffsetRef.current = null;
    }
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
  }, [apiService, clearTimers, stopPump, pushLog]);

  const fail = useCallback(
    async message => {
      pushLog(t`Error: ${message}`, 'err');
      setStep(STEP.ERROR);
      await endSession();
    },
    [pushLog, endSession],
  );

  // Select the profile at a point's temperature, then wait (one-sided) until the
  // machine is hot enough. With the default 25 C the machine is already warmer,
  // so this is immediate; it only waits when a point's temp is set above current.
  const prepPoint = useCallback(
    async i => {
      const target = temps[i];
      pushLog(t`Preparing point ${i + 1} (target ${target} °C)...`);
      await apiService.request({
        tp: 'req:profiles:save',
        profile: customCalProfile(target, CUSTOM_MAX_PRESSURE_BAR),
      });
      await apiService.request({ tp: 'req:profiles:select', id: CUSTOM_CALIBRATION_PROFILE_ID });
      apiService.send({ tp: 'req:change-mode', mode: MODE_BREW });
      await new Promise(r => setTimeout(r, POST_MODE_SETTLE_MS));

      const cur = machine.value?.status?.currentTemperature ?? 0;
      if (cur >= target) {
        setStep(STEP.READY); // already hot enough — no heat-up wait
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

  const begin = useCallback(async () => {
    if (!apiService || sessionRef.current) return;
    try {
      const status = machine.value?.status || {};
      if (!status.bluetoothConnected) {
        throw new Error(t`Connect a Bluetooth scale first — the measurement reads the scale.`);
      }
      const prev = status.selectedProfileId;
      if (prev && prev !== CUSTOM_CALIBRATION_PROFILE_ID) prevProfileRef.current = prev;

      pushLog(t`Disabling pressure offset for the run...`);
      const live = await getSettings();
      const snap = snapshotOffset(live);
      saveBackup(snap);
      savedOffsetRef.current = snap;
      await postSettings(offsetOffFields(snap));

      sessionRef.current = true;
      await prepPoint(0);
    } catch (e) {
      await fail(e.message);
    }
  }, [apiService, pushLog, prepPoint, fail]);

  const startPump = useCallback(() => {
    if (!apiService || step !== STEP.READY) return;
    // Refuse if the boiler is too hot (e.g. just after steaming): the water would
    // flash to steam on the way out, the scale would read low, and F1/F9 low.
    const cur = machine.value?.status?.currentTemperature ?? 0;
    if (cur > CUSTOM_MAX_TEMP_C) {
      const temp = Math.round(cur);
      pushLog(t`Too hot to measure (${temp} °C). Run some water or wait until it's below ${CUSTOM_MAX_TEMP_C} °C, then Start pump.`, 'warn');
      return;
    }
    const label = pointIndex === 0 ? t`low point` : t`high point`;
    pushLog(t`Running the pump for the ${label}. Set your pressure, then Start measurement.`);
    apiService.send({ tp: 'req:process:activate', ignoreWarnings: true });
    setStep(STEP.PUMPING);
    preCaptureTimerRef.current = setTimeout(() => {
      preCaptureTimerRef.current = null;
      stopPump();
      setStep(STEP.READY);
      pushLog(t`No measurement started within 45 s — pump stopped. Press Start pump to try again.`, 'warn');
    }, CUSTOM_PRECAPTURE_MS);
  }, [apiService, step, pointIndex, pushLog, stopPump]);

  const finishMeasurement = useCallback(async () => {
    clearTimers();
    const m = measureRef.current;
    measureRef.current = null;
    stopPump();
    if (!m) return;

    const status = machine.value?.status || {};
    const grabbed = (status.currentWeight || 0) - m.startWeight;
    const seconds = (Date.now() - m.startTime) / 1000;
    const scaleFlow = seconds > 0 ? grabbed / seconds : 0;
    const avg = arr => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
    const avgPressure = avg(m.pressures);
    const avgFl = avg(m.fls);

    if (!(grabbed > 0) || !(scaleFlow > 0)) {
      await fail(t`The scale saw no weight increase — is a Bluetooth scale under the outlet?`);
      return;
    }

    // Factor method (duty-agnostic), corrected UPWARD only:
    //   capacity = scaleFlow × max(1, geo_model(P) / fl)
    // At a saturated 100%-duty point the firmware's flow estimate runs a touch
    // ABOVE the model (measured 1–5%), so a plain ×model/fl would divide the
    // true capacity (= scaleFlow) by ~1.01–1.03 and bias F1/F9 low. max(1, …)
    // keeps saturated points at the raw scale flow and still corrects a
    // throttled (capped) point, where fl < model. Falls back to raw scale flow
    // if coefficients can't be parsed. dutyPct is logged so saturation is visible.
    const geoModel = makeGeoModel(currentCoeffs);
    let capacity = scaleFlow;
    let dutyPct = null;
    if (geoModel && avgFl > 0) {
      const g = geoModel(avgPressure);
      if (Number.isFinite(g) && g > 0) {
        dutyPct = (avgFl / g) * 100;
        capacity = scaleFlow * Math.max(1, g / avgFl);
      }
    }

    const point = { pressure: avgPressure, flow: capacity };
    const nextPoints = [...points, point];
    setPoints(nextPoints);
    const label = nextPoints.length === 1 ? t`low point` : t`high point`;
    const bar = avgPressure.toFixed(2);
    const flow = capacity.toFixed(3);
    const duty = dutyPct === null ? '—' : `${dutyPct.toFixed(0)}%`;
    pushLog(t`Captured ${label}: ${bar} bar, ${flow} g/s (${duty} duty).`, 'ok');
    if (avgPressure > CUSTOM_MAX_PRESSURE_BAR - 0.5) {
      pushLog(t`That point was near the ${CUSTOM_MAX_PRESSURE_BAR}-bar ceiling — the pump was throttling, so it's less reliable. Open the restriction a little for a cleaner reading.`, 'warn');
    }

    if (nextPoints.length < 2) {
      setPointIndex(1);
      setGrams(0);
      await prepPoint(1);
      return;
    }

    try {
      const [a, b] = nextPoints;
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
  }, [clearTimers, stopPump, points, currentCoeffs, pushLog, prepPoint, fail, endSession]);

  const startMeasurement = useCallback(() => {
    if (step !== STEP.PUMPING) return;
    if (preCaptureTimerRef.current) {
      clearTimeout(preCaptureTimerRef.current);
      preCaptureTimerRef.current = null;
    }
    const status = machine.value?.status || {};
    measureRef.current = {
      startWeight: status.currentWeight || 0,
      startTime: Date.now(),
      pressures: [],
      fls: [],
    };
    setGrams(0);
    setStep(STEP.MEASURING);
    const target = CUSTOM_MEASURE_GRAMS;
    pushLog(t`Measuring — collecting ${target} g...`);
    monitorRef.current = setInterval(() => {
      const s = machine.value?.status || {};
      const m = measureRef.current;
      if (!m) return;
      if (typeof s.currentPressure === 'number') m.pressures.push(s.currentPressure);
      if (typeof s.currentFlow === 'number') m.fls.push(s.currentFlow);
      const got = (s.currentWeight || 0) - m.startWeight;
      setGrams(got > 0 ? got : 0);
      const elapsed = Date.now() - m.startTime;
      if (got >= CUSTOM_MEASURE_GRAMS || elapsed >= CUSTOM_MEASURE_CAP_MS) {
        finishMeasurement();
      }
    }, CUSTOM_SAMPLE_INTERVAL_MS);
  }, [step, pushLog, finishMeasurement]);

  // Stop the pump for the current point without ending the session (keeps any
  // captured point and the offset-off state). Start pump again, or Cancel.
  const stopCurrent = useCallback(() => {
    clearTimers();
    stopPump();
    measureRef.current = null;
    setGrams(0);
    setStep(STEP.READY);
  }, [clearTimers, stopPump]);

  const cancel = useCallback(async () => {
    await endSession();
    setStep(STEP.IDLE);
    setPointIndex(0);
    setPoints([]);
    setGrams(0);
    setResults(null);
    setSaved(false);
    setSaving(false);
    setLogs([]);
  }, [endSession]);

  const apply = useCallback(async () => {
    if (!results) return;
    setSaving(true);
    try {
      updateSettingsCache(await postCoefficients(results.newCoeffs));
      const newCoeffs = results.newCoeffs;
      pushLog(t`Coefficients saved to machine: ${newCoeffs}`, 'ok');
      setSaved(true);
      onApplied?.(results.newCoeffs);
    } catch (e) {
      const message = e.message;
      pushLog(t`Save failed: ${message}`, 'err');
    } finally {
      setSaving(false);
    }
  }, [results, pushLog, onApplied]);

  const setPointTemp = useCallback((i, value) => {
    setTemps(prev => {
      const next = [...prev];
      next[i] = value;
      return next;
    });
  }, []);

  // Safety net: if the component unmounts mid-session, put the machine back.
  useEffect(() => {
    return () => {
      if (sessionRef.current) {
        clearTimers();
        stopPump();
        endSession();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const busy = step !== STEP.IDLE && step !== STEP.DONE && step !== STEP.ERROR;

  return {
    step,
    pointIndex,
    temps,
    points,
    grams,
    results,
    logs,
    saving,
    saved,
    busy,
    setPointTemp,
    begin,
    startPump,
    startMeasurement,
    stopCurrent,
    cancel,
    reset: cancel,
    apply,
  };
}
