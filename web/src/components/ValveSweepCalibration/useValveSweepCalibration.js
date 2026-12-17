// Automatic mushroom-valve sweep: marches the target pressure up in 0.5 bar steps with no
// portafilter, measures the flow the valve passes at each, and writes the result as the piecewise
// curve the offset uses.
//
// Unlike the pump-flow calibration this is modelled on, the sweep needs no decision from the user
// between steps, so it is written as one sequential async run with an abort flag rather than an
// event-driven machine. That keeps the order of operations — settle, probe, measure, stop, read
// back — visible in one place, which matters because this drives the pump with an open group.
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
  SWEEP_SPLIT_HALF_TOL,
  SWEEP_PIN_PRESSURE_TOL,
  SWEEP_PIN_DUTY,
  SWEEP_DEFAULT_TEMP_C,
  SWEEP_TEMP_TOLERANCE_C,
  SWEEP_TEMP_STABLE_MS,
  SWEEP_MAX_TEMP_C,
} from './constants.js';
import { valveSweepProfile } from './profile.js';
import {
  SWEEP_ERROR,
  analyzeValveWindow,
  buildSweepSteps,
  curveFromSweep,
  isDryStep,
  isPinnedStep,
} from '../../utils/valveSweep.js';
import { formatValveCurve, valveCurveError } from '../../utils/valveCurve.js';

class Aborted extends Error {}

// valveSweep.js is kept free of lingui so it can be unit tested under bare node; its failures
// carry a code, and the text lives here.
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
  const [steps, setSteps] = useState([]); // every attempted target, dry ones included
  const [active, setActive] = useState(null); // { target, phase, grams, seconds }
  const [logs, setLogs] = useState([]);
  const [temp, setTemp] = useState(SWEEP_DEFAULT_TEMP_C);
  const [startBar, setStartBar] = useState(SWEEP_START_BAR);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [canFinishCalc, setCanFinishCalc] = useState(false);

  const abortRef = useRef(false);
  const sessionRef = useRef(false);
  const prevProfileRef = useRef(null);
  const stepsRef = useRef([]);
  const tickRef = useRef(null);
  const pendingRef = useRef(null); // { target, preIds } for Finish Calculation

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
  // throw here would wedge the stop path. The firmware's run cap stops the pump regardless.
  const stopPump = useCallback(() => {
    if (!apiService) return;
    try {
      apiService.send({ tp: 'req:process:deactivate' });
      apiService.send({ tp: 'req:process:clear' });
    } catch {
      // unreachable machine; the phase duration bounds the pour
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

  const sleep = useCallback(ms => {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => (abortRef.current ? reject(new Aborted()) : resolve()), ms);
      void timer;
    });
  }, []);

  // Polls a predicate on the live status. Resolves with the reason it finished so the caller can
  // tell "collected enough" from "ran out of time".
  const waitFor = useCallback((predicate, timeoutMs, onTick) => {
    return new Promise((resolve, reject) => {
      const began = Date.now();
      clearInterval(tickRef.current);
      tickRef.current = setInterval(() => {
        if (abortRef.current) {
          clearInterval(tickRef.current);
          tickRef.current = null;
          reject(new Aborted());
          return;
        }
        const elapsed = Date.now() - began;
        onTick?.(elapsed);
        if (predicate(elapsed)) {
          clearInterval(tickRef.current);
          tickRef.current = null;
          resolve('met');
        } else if (elapsed >= timeoutMs) {
          clearInterval(tickRef.current);
          tickRef.current = null;
          resolve('timeout');
        }
      }, SWEEP_SAMPLE_INTERVAL_MS);
    });
  }, []);

  const waitForSavedShot = useCallback(async preIds => {
    for (let attempt = 1; attempt <= SHOT_SAVED_POLL_RETRIES; attempt++) {
      const index = await fetchShotIndex();
      // Scoped to this feature's own profile: with a second client on the machine, "newest shot
      // not seen before" could otherwise pick up somebody else's run.
      const fresh = index
        .filter(e => !preIds.has(e.id) && e.profileId === VALVE_SWEEP_PROFILE_ID)
        .sort((a, b) => b.timestamp - a.timestamp);
      if (fresh.length) return fresh[0].id;
      if (attempt === SHOT_SAVED_POLL_RETRIES) break;
      await new Promise(r => setTimeout(r, SHOT_SAVED_POLL_DELAY_MS));
    }
    throw new Error(t`The step did not appear in shot history — was it cancelled?`);
  }, []);

  // Reads one step's run back and fits it. Separated so Finish Calculation can retry it without
  // re-pumping: the run is already on the machine's flash, only reading it back failed.
  const measureFromLog = useCallback(
    async (target, preIds) => {
      const shotId = await waitForSavedShot(preIds);
      const shot = await fetchAndParseShot(shotId, msg => pushLog(msg, 'warn'));
      if (shot.profileId && shot.profileId !== VALVE_SWEEP_PROFILE_ID) {
        throw new Error(t`That run wasn't a sweep step — tap Finish Calculation to retry.`);
      }
      const r = analyzeValveWindow(shot.samples, {
        minSeconds: SWEEP_MIN_SECONDS,
        minGrams: SWEEP_MIN_GRAMS,
        splitHalfTol: SWEEP_SPLIT_HALF_TOL,
        geoModel: makeGeoModel(currentCoeffs),
      });
      return { ...r, target, shotId };
    },
    [waitForSavedShot, pushLog, currentCoeffs],
  );

  const recordStep = useCallback(entry => {
    stepsRef.current = [...stepsRef.current, entry];
    setSteps(stepsRef.current);
  }, []);

  // One step of the staircase. Returns 'dry' (below cracking, nothing stored), 'measured', or
  // 'pinned' (the pump could not hold the target — that is the cap, and the sweep ends).
  const runStep = useCallback(
    async target => {
      const bar = target.toFixed(1);
      await apiService.request({ tp: 'req:profiles:save', profile: valveSweepProfile(temp, target) });
      await apiService.request({ tp: 'req:profiles:select', id: VALVE_SWEEP_PROFILE_ID });
      apiService.send({ tp: 'req:change-mode', mode: MODE_BREW });

      const before = await fetchShotIndex();
      const preIds = new Set(before.map(e => e.id));
      pendingRef.current = { target, preIds };

      pushLog(t`Step ${bar} bar: running...`);
      setActive({ target, phase: 'settling', grams: 0, seconds: 0 });
      apiService.send({ tp: 'req:process:activate', ignoreWarnings: true });

      try {
        await sleep(SWEEP_SETTLE_MS);

        // Probe: has anything come out? Below the valve's cracking pressure nothing will, and
        // that is information rather than a failure.
        const base = liveWeight();
        setActive({ target, phase: 'probing', grams: 0, seconds: 0 });
        const probed = await waitFor(
          () => liveWeight() - base > SWEEP_DRY_GRAMS,
          SWEEP_PROBE_MS,
          elapsed => setActive({ target, phase: 'probing', grams: liveWeight() - base, seconds: elapsed / 1000 }),
        );
        if (probed === 'timeout' && isDryStep({ grams: liveWeight() - base, dryGrams: SWEEP_DRY_GRAMS })) {
          stopPump();
          pushLog(t`Step ${bar} bar: no flow — below the valve's cracking pressure.`);
          recordStep({ target, stored: false, dry: true });
          return 'dry';
        }

        // The window: whichever of the minimum time and the minimum mass takes longer.
        const windowBase = liveWeight();
        setActive({ target, phase: 'measuring', grams: 0, seconds: 0 });
        await waitFor(
          elapsed => elapsed >= SWEEP_MIN_SECONDS * 1000 && liveWeight() - windowBase >= SWEEP_MIN_GRAMS,
          SWEEP_MEASURE_CAP_MS,
          elapsed =>
            setActive({ target, phase: 'measuring', grams: liveWeight() - windowBase, seconds: elapsed / 1000 }),
        );
      } finally {
        stopPump();
        clearTick();
        setActive(null);
      }

      const r = await measureFromLog(target, preIds);
      pendingRef.current = null;
      const pinned = isPinnedStep(
        { target, pressure: r.pressure, dutyRatio: r.dutyRatio },
        { pressureTol: SWEEP_PIN_PRESSURE_TOL, dutyThreshold: SWEEP_PIN_DUTY },
      );
      const p = r.pressure.toFixed(2);
      const f = r.flow.toFixed(3);
      if (pinned) {
        pushLog(t`Step ${bar} bar: pump pinned at 100% — ${p} bar, ${f} g/s. That is the cap.`, 'ok');
      } else {
        pushLog(t`Step ${bar} bar: ${p} bar, ${f} g/s.`, 'ok');
      }
      if (!r.steady) {
        const pct = (r.splitHalfDelta * 100).toFixed(0);
        pushLog(t`Flow drifted ${pct}% across that window — consider redoing this step.`, 'warn');
      }
      recordStep({
        target,
        stored: true,
        dry: false,
        pinned,
        pressure: r.pressure,
        flow: r.flow,
        temperature: r.temperature,
        dutyRatio: r.dutyRatio,
        grams: r.grams,
        seconds: r.seconds,
        steady: r.steady,
        splitHalfDelta: r.splitHalfDelta,
        shotId: r.shotId,
      });
      return pinned ? 'pinned' : 'measured';
    },
    [apiService, temp, pushLog, sleep, waitFor, stopPump, clearTick, measureFromLog, recordStep],
  );

  const fail = useCallback(
    async message => {
      pushLog(t`Error: ${message}`, 'err');
      setStep(SWEEP_STEP.ERROR);
      await endSession();
    },
    [pushLog, endSession],
  );

  const sweep = useCallback(async () => {
    const targets = buildSweepSteps({ startBar, stepBar: SWEEP_STEP_BAR, maxBar: SWEEP_MAX_BAR });
    setStep(SWEEP_STEP.SWEEPING);
    for (const target of targets) {
      if (abortRef.current) throw new Aborted();
      const outcome = await runStep(target);
      if (outcome === 'pinned') break;
      await sleep(SWEEP_BETWEEN_STEPS_MS); // pump off: drain, empty the cup, let temperature recover
    }
    setStep(SWEEP_STEP.REVIEW);
    await endSession();
  }, [startBar, runStep, sleep, endSession]);

  const begin = useCallback(async () => {
    if (!apiService || sessionRef.current) return;
    abortRef.current = false;
    sessionRef.current = true;
    stepsRef.current = [];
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
        await waitFor(() => !!machine.value?.status?.bluetoothConnected, 120000);
        if (!machine.value?.status?.bluetoothConnected) {
          throw new Error(t`The scale never connected — the sweep needs it to measure flow.`);
        }
      }

      // Taken at brew temperature, because viscosity moves the measured flow.
      setStep(SWEEP_STEP.HEATING);
      pushLog(t`Waiting for the machine to reach ${temp} °C...`);
      let stableSince = null;
      await waitFor(() => {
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
      await sweep();
    } catch (e) {
      if (e instanceof Aborted) {
        pushLog(t`Cancelled.`, 'warn');
        setStep(SWEEP_STEP.IDLE);
        await endSession();
        return;
      }
      // The pump run is saved on the machine even when reading it back failed, so offer to re-fit
      // rather than discarding the step.
      if (pendingRef.current) setCanFinishCalc(true);
      const text = sweepErrorText(e.code) ?? e.message;
      await fail(text);
    }
  }, [apiService, temp, startBar, pushLog, waitFor, sweep, endSession, fail]);

  // Recovery: the step's run is already on the machine; re-fetch and re-fit it without re-pumping.
  const finishCalculation = useCallback(async () => {
    const pending = pendingRef.current;
    if (!pending) return;
    try {
      pushLog(t`Reading the saved step back...`);
      const r = await measureFromLog(pending.target, pending.preIds);
      pendingRef.current = null;
      setCanFinishCalc(false);
      recordStep({
        target: pending.target,
        stored: true,
        dry: false,
        pinned: isPinnedStep({ target: pending.target, pressure: r.pressure, dutyRatio: r.dutyRatio }),
        pressure: r.pressure,
        flow: r.flow,
        temperature: r.temperature,
        dutyRatio: r.dutyRatio,
        grams: r.grams,
        seconds: r.seconds,
        steady: r.steady,
        splitHalfDelta: r.splitHalfDelta,
        shotId: r.shotId,
      });
      setStep(SWEEP_STEP.REVIEW);
    } catch (e) {
      const text = sweepErrorText(e.code) ?? e.message;
      pushLog(t`Still could not read it back: ${text}`, 'err');
    }
  }, [measureFromLog, pushLog, recordStep]);

  const cancel = useCallback(async () => {
    abortRef.current = true;
    clearTick();
    pushLog(t`Stopping...`, 'warn');
    await endSession();
    setStep(SWEEP_STEP.IDLE);
    setActive(null);
  }, [clearTick, pushLog, endSession]);

  // Drop one step and keep the rest — the redo is simply running the sweep again from that
  // pressure, so this only removes a measurement the user does not trust.
  const dropStep = useCallback(target => {
    stepsRef.current = stepsRef.current.filter(s => s.target !== target);
    setSteps(stepsRef.current);
  }, []);

  // Memoised: both feed apply()'s dependency list, and a fresh array every render would rebuild
  // the callback on every tick of the live progress timer.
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
    stepsRef.current = [];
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
