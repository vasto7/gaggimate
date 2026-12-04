import { useCallback, useContext, useEffect, useRef, useState } from 'preact/hooks';
import { t } from '@lingui/core/macro';
import { ApiServiceContext, machine, updateSettingsCache } from '../../services/ApiService.js';
import { fitTwoPointCoeffs } from '../../utils/pumpFlowCalibration.js';
import { getSettings, postCoefficients, postSettings } from './api.js';
import { CUSTOM_CALIBRATION_PROFILE, CUSTOM_CALIBRATION_PROFILE_ID } from './profile.js';
import {
  CUSTOM_MEASURE_CAP_MS,
  CUSTOM_MEASURE_GRAMS,
  CUSTOM_PRECAPTURE_MS,
  CUSTOM_SAMPLE_INTERVAL_MS,
  MODE_BREW,
  POST_MODE_SETTLE_MS,
} from './constants.js';

// Interactive "Custom pressures" calibration (Mode 2). The pump runs open-loop
// at 100% duty; the user sets the pressure with a restriction and captures two
// points by hand. Kept as its own hook so it can't disturb the guided flow.
export const STEP = Object.freeze({
  READY: 'ready', // waiting for Start pump for the current point
  PUMPING: 'pumping', // pump at full power, waiting for Start measurement
  MEASURING: 'measuring', // collecting grams
  DONE: 'done', // both points captured, fit ready to apply
  ERROR: 'error',
});

export function useCustomCalibration({ onApplied }) {
  const apiService = useContext(ApiServiceContext);

  const [step, setStep] = useState(STEP.READY);
  const [pointIndex, setPointIndex] = useState(0); // 0 = low, 1 = high
  const [points, setPoints] = useState([]); // [{ pressure, flow }]
  const [grams, setGrams] = useState(0); // live progress during a measurement
  const [results, setResults] = useState(null);
  const [logs, setLogs] = useState([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  // Session bookkeeping — survives across the two points.
  const sessionRef = useRef(false); // snapshotted + custom profile selected?
  const prevProfileRef = useRef(null);
  const savedOffsetRef = useRef(null);
  const preCaptureTimerRef = useRef(null);
  const sampleTimerRef = useRef(null);
  const measureRef = useRef(null); // { startWeight, startTime, pressures: [] }

  const pushLog = useCallback((text, level = 'info') => {
    setLogs(prev => [...prev, { text, level }]);
  }, []);

  const clearTimers = useCallback(() => {
    if (preCaptureTimerRef.current) {
      clearTimeout(preCaptureTimerRef.current);
      preCaptureTimerRef.current = null;
    }
    if (sampleTimerRef.current) {
      clearInterval(sampleTimerRef.current);
      sampleTimerRef.current = null;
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
        const updated = await postSettings({
          pressureOffset: String(savedOffsetRef.current.pressureOffset),
          pressureOffsetFlowDerived: String(savedOffsetRef.current.pressureOffsetFlowDerived),
        });
        updateSettingsCache(updated);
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

  // Snapshot + disable the offset and select the full-power profile. Runs once
  // per session, on the first Start pump.
  const ensureSession = useCallback(async () => {
    if (sessionRef.current) return;

    const status = machine.value?.status || {};
    if (!status.bluetoothConnected) {
      throw new Error(t`Connect a Bluetooth scale first — the measurement reads the scale.`);
    }

    const prev = status.selectedProfileId;
    if (prev && prev !== CUSTOM_CALIBRATION_PROFILE_ID) prevProfileRef.current = prev;

    pushLog(t`Disabling pressure offset for the run...`);
    const live = await getSettings();
    savedOffsetRef.current = {
      pressureOffset: live.pressureOffset,
      pressureOffsetFlowDerived: live.pressureOffsetFlowDerived,
    };
    await postSettings({ pressureOffset: '0', pressureOffsetFlowDerived: 'false' });

    pushLog(t`Preparing full-power profile...`);
    await apiService.request({ tp: 'req:profiles:save', profile: CUSTOM_CALIBRATION_PROFILE });
    await apiService.request({ tp: 'req:profiles:select', id: CUSTOM_CALIBRATION_PROFILE_ID });
    apiService.send({ tp: 'req:change-mode', mode: MODE_BREW });
    await new Promise(r => setTimeout(r, POST_MODE_SETTLE_MS));
    sessionRef.current = true;
  }, [apiService, pushLog]);

  const fail = useCallback(
    async message => {
      pushLog(t`Error: ${message}`, 'err');
      setStep(STEP.ERROR);
      await endSession();
    },
    [pushLog, endSession],
  );

  const startPump = useCallback(async () => {
    if (!apiService) return;
    try {
      await ensureSession();
      const label = pointIndex === 0 ? t`low point` : t`high point`;
      pushLog(t`Running the pump at full power for the ${label}. Set your pressure, then Start measurement.`);
      apiService.send({ tp: 'req:process:activate', ignoreWarnings: true });
      setStep(STEP.PUMPING);
      preCaptureTimerRef.current = setTimeout(() => {
        preCaptureTimerRef.current = null;
        stopPump();
        setStep(STEP.READY);
        pushLog(t`No measurement started within 45 s — pump stopped. Press Start pump to try again.`, 'warn');
      }, CUSTOM_PRECAPTURE_MS);
    } catch (e) {
      await fail(e.message);
    }
  }, [apiService, ensureSession, pointIndex, pushLog, stopPump, fail]);

  const finishMeasurement = useCallback(async () => {
    clearTimers();
    const m = measureRef.current;
    measureRef.current = null;
    stopPump();
    if (!m) return;

    const status = machine.value?.status || {};
    const endWeight = status.currentWeight || 0;
    const grabbed = endWeight - m.startWeight;
    const seconds = (Date.now() - m.startTime) / 1000;
    const capacity = seconds > 0 ? grabbed / seconds : 0;
    const avgPressure = m.pressures.length
      ? m.pressures.reduce((a, b) => a + b, 0) / m.pressures.length
      : 0;

    if (!(grabbed > 0) || !(capacity > 0)) {
      await fail(t`The scale saw no weight increase — is a Bluetooth scale under the outlet?`);
      return;
    }

    const point = { pressure: avgPressure, flow: capacity };
    const nextPoints = [...points, point];
    setPoints(nextPoints);
    const label = nextPoints.length === 1 ? t`low point` : t`high point`;
    const bar = avgPressure.toFixed(2);
    const flow = capacity.toFixed(3);
    pushLog(t`Captured ${label}: ${bar} bar, ${flow} g/s.`, 'ok');

    if (nextPoints.length < 2) {
      setPointIndex(1);
      setGrams(0);
      setStep(STEP.READY);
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
  }, [clearTimers, stopPump, points, pushLog, fail, endSession]);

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
    };
    setGrams(0);
    setStep(STEP.MEASURING);
    const target = CUSTOM_MEASURE_GRAMS;
    pushLog(t`Measuring — collecting ${target} g...`);
    sampleTimerRef.current = setInterval(() => {
      const s = machine.value?.status || {};
      const m = measureRef.current;
      if (!m) return;
      if (typeof s.currentPressure === 'number') m.pressures.push(s.currentPressure);
      const got = (s.currentWeight || 0) - m.startWeight;
      setGrams(got > 0 ? got : 0);
      const elapsed = Date.now() - m.startTime;
      if (got >= CUSTOM_MEASURE_GRAMS || elapsed >= CUSTOM_MEASURE_CAP_MS) {
        finishMeasurement();
      }
    }, CUSTOM_SAMPLE_INTERVAL_MS);
  }, [step, pushLog, finishMeasurement]);

  // Stop the pump for the current point without tearing down the session —
  // keeps any point already captured and the offset-off state. The user can
  // Start pump again or Cancel.
  const stopCurrent = useCallback(() => {
    clearTimers();
    stopPump();
    measureRef.current = null;
    setGrams(0);
    setStep(STEP.READY);
  }, [clearTimers, stopPump]);

  const cancel = useCallback(async () => {
    await endSession();
    setStep(STEP.READY);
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

  const busy = step === STEP.PUMPING || step === STEP.MEASURING;

  return {
    step,
    pointIndex,
    points,
    grams,
    results,
    logs,
    saving,
    saved,
    busy,
    startPump,
    startMeasurement,
    stopCurrent,
    cancel,
    reset: cancel,
    apply,
  };
}
