// Preact wiring for the automatic mushroom-valve sweep.
//
// The control flow itself lives in src/utils/valveSweepRun.js, which takes the machine, the clock
// and the shot log as injected dependencies so a whole sweep can be executed in a test against a
// simulated valve (test/valveSweepRun.test.js). This file supplies the real implementations and
// maps the run's events onto component state. Keeping the sequencing out of the hook is the only
// way this code gets executed anywhere but on the bench, and it drives the pump with an open
// group, so that matters more here than it would elsewhere.
//
// Everything hard-won in the pump cal is inherited rather than rebuilt: the scale pre-start gate,
// the resilient fetch, the Finish Calculation recovery for a read-back that drops, the guarded
// stopPump, and shot lookup scoped to this feature's own profile id.
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { t } from '@lingui/core/macro';
import { ApiServiceContext, machine } from '../../services/ApiService.js';
import { fetchShotIndex, fetchAndParseShot, getSettings, postSettings } from '../PumpFlowCalibration/api.js';
import { MODE_BREW, SHOT_SAVED_POLL_DELAY_MS, SHOT_SAVED_POLL_RETRIES } from '../PumpFlowCalibration/constants.js';
import { parseCoeffs } from '../../utils/pumpFlowCalibration.js';
import {
  SWEEP_STEP,
  VALVE_SWEEP_PROFILE_ID,
  SWEEP_START_BAR,
  SWEEP_STEP_BAR,
  SWEEP_MAX_BAR,
  SWEEP_SETTLE_MS,
  SWEEP_MIN_SECONDS,
  SWEEP_MIN_GRAMS,
  SWEEP_PROBE_MS,
  SWEEP_DRY_GRAMS,
  SWEEP_MEASURE_CAP_MS,
  SWEEP_BETWEEN_STEPS_MS,
  SWEEP_SAMPLE_INTERVAL_MS,
  SWEEP_SCALE_DROP_GRACE_MS,
  SWEEP_SPLIT_HALF_TOL,
  SWEEP_PIN_PRESSURE_TOL,
  SWEEP_PIN_DUTY,
  SWEEP_DEFAULT_TEMP_C,
  SWEEP_TEMP_TOLERANCE_C,
  SWEEP_TEMP_STABLE_MS,
  SWEEP_MAX_TEMP_C,
} from './constants.js';
import { valveSweepProfile } from './profile.js';
import { SWEEP_ERROR, analyzeValveWindow, curveFromSweep, isPinnedStep } from '../../utils/valveSweep.js';
import { SWEEP_EVENT, SweepAborted, measureStep, runValveSweep } from '../../utils/valveSweepRun.js';
import { formatValveCurve, valveCurveError } from '../../utils/valveCurve.js';

// valveSweep.js and valveSweepRun.js are kept free of lingui so they can be unit tested under
// bare node; their failures carry a code, and every user-visible string lives here.
function sweepErrorText(code) {
  switch (code) {
    case SWEEP_ERROR.TOO_FEW_SAMPLES:
      return t`The shot log has too few samples to measure.`;
    case SWEEP_ERROR.RUN_TOO_SHORT:
      return t`The pump run was too short to measure.`;
    case SWEEP_ERROR.WINDOW_TOO_SHORT:
      return t`Measurement window too short — let more water through before stopping.`;
    case SWEEP_ERROR.SCALE_DROPPED:
      return t`The scale disconnected during the measurement — reconnect it and redo this step.`;
    case SWEEP_ERROR.FLOW_NOT_POSITIVE:
      return t`Measured flow was not positive — redo this step.`;
    case SWEEP_ERROR.SCALE_LOST_DURING_RUN:
      return t`The scale disconnected while the pump was running, so this step can't be used. Reconnect the scale and run the sweep again.`;
    case 'shot-not-found':
      return t`The step did not appear in shot history — was it cancelled?`;
    case 'wrong-shot':
      return t`That run wasn't a sweep step — tap Finish Calculation to retry.`;
    default:
      return null;
  }
}

function makeGeoModel(currentCoeffs) {
  try {
    const [f1, f9] = parseCoeffs(currentCoeffs);
    const slope = (f9 - f1) / 8;
    return p => f1 + slope * (p - 1);
  } catch {
    return null; // duty is advisory here; the pin is detected without a pump model
  }
}

const liveWeight = () => machine.value?.status?.currentWeight || 0;

export function useValveSweepCalibration({ currentCoeffs, onApplied }) {
  const apiService = useContext(ApiServiceContext);

  const [step, setStep] = useState(SWEEP_STEP.IDLE);
  const [steps, setSteps] = useState([]);
  const [active, setActive] = useState(null);
  const [logs, setLogs] = useState([]);
  const [temp, setTemp] = useState(SWEEP_DEFAULT_TEMP_C);
  const [startBar, setStartBar] = useState(SWEEP_START_BAR);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [canFinishCalc, setCanFinishCalc] = useState(false);

  const abortRef = useRef(false);
  const sessionRef = useRef(false);
  const prevProfileRef = useRef(null);
  const tickRef = useRef(null);
  const pendingRef = useRef(null); // { target, preIds } — what Finish Calculation would re-fit

  const pushLog = useCallback((msg, tone = 'info') => {
    setLogs(prev => [...prev, { key: prev.length, msg, tone }]);
  }, []);

  const clearTick = useCallback(() => {
    if (tickRef.current) {
      clearInterval(tickRef.current);
      tickRef.current = null;
    }
  }, []);

  // Guarded exactly as the pump cal's is: send() throws when the socket is down, and an escaping
  // throw here would wedge the stop path. The firmware's phase duration bounds the pour anyway.
  const stopPump = useCallback(() => {
    if (!apiService) return;
    try {
      apiService.send({ tp: 'req:process:deactivate' });
      apiService.send({ tp: 'req:process:clear' });
    } catch {
      // unreachable machine; the profile's phase duration stops the pump
    }
  }, [apiService]);

  const endSession = useCallback(async () => {
    clearTick();
    stopPump();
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
        await apiService.request({ tp: 'req:profiles:delete', id: VALVE_SWEEP_PROFILE_ID });
      } catch {
        // may not exist — ignore
      }
    }
    sessionRef.current = false;
  }, [apiService, clearTick, stopPump, pushLog]);

  const checkAbort = useCallback(() => {
    if (abortRef.current) throw new SweepAborted();
  }, []);

  // Both timers honour the abort contract runValveSweep documents: Stop registers within a tick
  // rather than at the end of a 90 second measurement window.
  const poll = useCallback((predicate, timeoutMs, onTick) => {
    return new Promise((resolve, reject) => {
      const began = Date.now();
      clearInterval(tickRef.current);
      const finish = fn => {
        clearInterval(tickRef.current);
        tickRef.current = null;
        fn();
      };
      tickRef.current = setInterval(() => {
        if (abortRef.current) return finish(() => reject(new SweepAborted()));
        const elapsed = Date.now() - began;
        onTick?.(elapsed);
        if (predicate(elapsed)) return finish(() => resolve('met'));
        if (elapsed >= timeoutMs) return finish(() => resolve('timeout'));
      }, SWEEP_SAMPLE_INTERVAL_MS);
    });
  }, []);

  const sleep = useCallback(ms => poll(elapsed => elapsed >= ms, ms + SWEEP_SAMPLE_INTERVAL_MS), [poll]);

  const sweepConfig = useMemo(
    () => ({
      startBar,
      stepBar: SWEEP_STEP_BAR,
      maxBar: SWEEP_MAX_BAR,
      temp,
      settleMs: SWEEP_SETTLE_MS,
      probeMs: SWEEP_PROBE_MS,
      dryGrams: SWEEP_DRY_GRAMS,
      minSeconds: SWEEP_MIN_SECONDS,
      minGrams: SWEEP_MIN_GRAMS,
      measureCapMs: SWEEP_MEASURE_CAP_MS,
      betweenStepsMs: SWEEP_BETWEEN_STEPS_MS,
      pinPressureTol: SWEEP_PIN_PRESSURE_TOL,
      pinDuty: SWEEP_PIN_DUTY,
      shotPollRetries: SHOT_SAVED_POLL_RETRIES,
      shotPollDelayMs: SHOT_SAVED_POLL_DELAY_MS,
      scaleDropGraceMs: SWEEP_SCALE_DROP_GRACE_MS,
      pollIntervalMs: SWEEP_SAMPLE_INTERVAL_MS,
    }),
    [startBar, temp],
  );

  const analyze = useCallback(
    samples =>
      analyzeValveWindow(samples, {
        minSeconds: SWEEP_MIN_SECONDS,
        minGrams: SWEEP_MIN_GRAMS,
        splitHalfTol: SWEEP_SPLIT_HALF_TOL,
        geoModel: makeGeoModel(currentCoeffs),
      }),
    [currentCoeffs],
  );

  // Progress reporting. The run emits records; the words are chosen here.
  const emit = useCallback(
    e => {
      if (e.type === 'phase') {
        setActive({ target: e.target, phase: e.phase, grams: e.grams, seconds: e.seconds });
        return;
      }
      const bar = e.target?.toFixed(1);
      switch (e.type) {
        case SWEEP_EVENT.STEP_BEGIN:
          pushLog(t`Step ${bar} bar: running...`);
          break;
        case SWEEP_EVENT.STEP_DRY:
          pushLog(t`Step ${bar} bar: no flow — below the valve's cracking pressure.`);
          break;
        case SWEEP_EVENT.STEP_MEASURED: {
          const p = e.step.pressure.toFixed(2);
          const f = e.step.flow.toFixed(3);
          pushLog(t`Step ${bar} bar: ${p} bar, ${f} g/s.`, 'ok');
          break;
        }
        case SWEEP_EVENT.STEP_PINNED: {
          const p = e.step.pressure.toFixed(2);
          const f = e.step.flow.toFixed(3);
          pushLog(t`Step ${bar} bar: pump pinned at 100% — ${p} bar, ${f} g/s. That is the cap.`, 'ok');
          break;
        }
        case SWEEP_EVENT.STEP_UNSTEADY: {
          const pct = (e.splitHalfDelta * 100).toFixed(0);
          pushLog(t`Flow drifted ${pct}% across that window — consider redoing this step.`, 'warn');
          break;
        }
        default:
          break;
      }
    },
    [pushLog],
  );

  const deps = useMemo(
    () => ({
      profileId: VALVE_SWEEP_PROFILE_ID,
      saveProfile: (tempC, bar) =>
        apiService.request({ tp: 'req:profiles:save', profile: valveSweepProfile(tempC, bar) }),
      selectProfile: () => apiService.request({ tp: 'req:profiles:select', id: VALVE_SWEEP_PROFILE_ID }),
      changeMode: () => apiService.send({ tp: 'req:change-mode', mode: MODE_BREW }),
      activate: () => apiService.send({ tp: 'req:process:activate', ignoreWarnings: true }),
      stopPump,
      weight: liveWeight,
      scaleConnected: () => machine.value?.status?.bluetoothConnected,
      shotIndex: fetchShotIndex,
      fetchShot: id => fetchAndParseShot(id, msg => pushLog(msg, 'warn')),
      analyze,
      sleep,
      poll,
      checkAbort,
      emit,
      onPending: p => {
        pendingRef.current = p;
      },
    }),
    [apiService, stopPump, analyze, sleep, poll, checkAbort, emit, pushLog],
  );

  const fail = useCallback(
    async message => {
      pushLog(t`Error: ${message}`, 'err');
      setStep(SWEEP_STEP.ERROR);
      await endSession();
    },
    [pushLog, endSession],
  );

  const begin = useCallback(async () => {
    if (!apiService || sessionRef.current) return;
    abortRef.current = false;
    sessionRef.current = true;
    setSteps([]);
    setLogs([]);
    setSaved(false);
    setCanFinishCalc(false);
    try {
      const status = machine.value?.status || {};
      const prev = status.selectedProfileId;
      if (prev && prev !== VALVE_SWEEP_PROFILE_ID) prevProfileRef.current = prev;

      pushLog(t`Take the portafilter out and put a cup on the scale under the group.`);
      pushLog(t`Waking the machine...`);
      await apiService.request({ tp: 'req:profiles:save', profile: valveSweepProfile(temp, startBar) });
      await apiService.request({ tp: 'req:profiles:select', id: VALVE_SWEEP_PROFILE_ID });
      apiService.send({ tp: 'req:change-mode', mode: MODE_BREW });

      if (!machine.value?.status?.bluetoothConnected) {
        pushLog(t`Waiting for your Bluetooth scale to connect...`);
        setStep(SWEEP_STEP.WAIT_SCALE);
        await poll(() => !!machine.value?.status?.bluetoothConnected, 120000);
        if (!machine.value?.status?.bluetoothConnected) {
          throw new Error(t`The scale never connected — the sweep needs it to measure flow.`);
        }
      }

      // Taken at brew temperature, because viscosity moves the measured flow.
      setStep(SWEEP_STEP.HEATING);
      pushLog(t`Waiting for the machine to reach ${temp} °C...`);
      let stableSince = null;
      await poll(() => {
        const cur = machine.value?.status?.currentTemperature ?? 0;
        if (cur >= temp - SWEEP_TEMP_TOLERANCE_C) {
          stableSince ??= Date.now();
          return Date.now() - stableSince >= SWEEP_TEMP_STABLE_MS;
        }
        stableSince = null;
        return false;
      }, 10 * 60 * 1000);

      const cur = machine.value?.status?.currentTemperature ?? 0;
      if (cur > SWEEP_MAX_TEMP_C) {
        throw new Error(t`Too hot to measure (${Math.round(cur)} °C) — water flashes to steam. Let it cool.`);
      }

      setStep(SWEEP_STEP.SWEEPING);
      const { steps: measured } = await runValveSweep(deps, sweepConfig);
      setSteps(measured);
      setActive(null);
      setStep(SWEEP_STEP.REVIEW);
      await endSession();
    } catch (e) {
      setActive(null);
      if (e instanceof SweepAborted) {
        pushLog(t`Cancelled.`, 'warn');
        setStep(SWEEP_STEP.IDLE);
        await endSession();
        return;
      }
      // Offer the re-fit only when reading the run back is what failed: the shot is on the
      // machine, so retrying can work. For a failure of the measurement itself — a scale that
      // dropped mid-window — re-fitting the same shot hits the same gap, so the step ends with a
      // plain Back rather than a button that can only fail again.
      if (pendingRef.current && e.retryable) setCanFinishCalc(true);
      await fail(sweepErrorText(e.code) ?? e.message);
    }
  }, [apiService, temp, startBar, pushLog, poll, deps, sweepConfig, endSession, fail]);

  // Recovery: the step's run is already on the machine; re-fetch and re-fit without re-pumping.
  const finishCalculation = useCallback(async () => {
    const pending = pendingRef.current;
    if (!pending) return;
    try {
      pushLog(t`Reading the saved step back...`);
      const r = await measureStep({
        preIds: pending.preIds,
        shotIndex: fetchShotIndex,
        fetchShot: id => fetchAndParseShot(id, msg => pushLog(msg, 'warn')),
        analyze,
        profileId: VALVE_SWEEP_PROFILE_ID,
        sleep,
        config: sweepConfig,
      });
      pendingRef.current = null;
      setCanFinishCalc(false);
      setSteps(prev => [
        ...prev,
        {
          target: pending.target,
          stored: true,
          dry: false,
          pinned: isPinnedStep(
            { target: pending.target, pressure: r.pressure, dutyRatio: r.dutyRatio },
            { pressureTol: SWEEP_PIN_PRESSURE_TOL, dutyThreshold: SWEEP_PIN_DUTY },
          ),
          ...r,
        },
      ]);
      setStep(SWEEP_STEP.REVIEW);
    } catch (e) {
      const text = sweepErrorText(e.code) ?? e.message;
      pushLog(t`Still could not read it back: ${text}`, 'err');
    }
  }, [analyze, sleep, sweepConfig, pushLog]);

  const cancel = useCallback(async () => {
    abortRef.current = true;
    clearTick();
    pushLog(t`Stopping...`, 'warn');
    await endSession();
    setStep(SWEEP_STEP.IDLE);
    setActive(null);
  }, [clearTick, pushLog, endSession]);

  // Drop one step and keep the rest — redoing is just running the sweep again, so this only
  // removes a measurement the user does not trust.
  const dropStep = useCallback(target => {
    setSteps(prev => prev.filter(s => s.target !== target));
  }, []);

  const curve = useMemo(() => curveFromSweep(steps), [steps]);
  const curveProblem = useMemo(
    () => (curve.length >= 2 ? valveCurveError(curve) : { error: 'too-few-points' }),
    [curve],
  );

  const apply = useCallback(async () => {
    if (curveProblem) return;
    setSaving(true);
    try {
      const csv = formatValveCurve(curve);
      // Select the multipoint model at the same time: a sweep that left the machine on the
      // two-point line would measure a curve and then not use it.
      await postSettings({ valveCurve: csv, pressureOffsetMultipoint: 'true' });
      const fresh = await getSettings();
      setSaved(true);
      pushLog(t`Saved ${curve.length} points as the valve curve.`, 'ok');
      onApplied?.(csv, fresh);
    } catch (e) {
      pushLog(t`Could not save: ${e.message}`, 'err');
    } finally {
      setSaving(false);
    }
  }, [curve, curveProblem, pushLog, onApplied]);

  const reset = useCallback(() => {
    setSteps([]);
    setLogs([]);
    setSaved(false);
    setStep(SWEEP_STEP.IDLE);
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current = true;
      clearTick();
      stopPump();
    };
  }, [clearTick, stopPump]);

  return {
    step,
    steps,
    active,
    logs,
    temp,
    setTemp,
    startBar,
    setStartBar,
    curve,
    curveProblem,
    saving,
    saved,
    canFinishCalc,
    begin,
    cancel,
    apply,
    reset,
    dropStep,
    finishCalculation,
  };
}
