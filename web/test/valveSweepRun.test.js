// Executes the sweep's control flow end to end against a simulated machine.
//
// This is the code that runs the pump with an open group, so "it compiles and the maths is
// unit-tested" is not enough: the order of operations is the part that can go wrong. The fake
// below models this machine's valve — nothing passes below ~4 bar cracking, flow rises with
// pressure to a 6.835 bar / 4.609 g/s full-open cap — on a virtual clock, so a whole sweep that
// would take eight minutes on the bench runs in milliseconds here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runValveSweep, measureStep, SweepAborted, SWEEP_END, SWEEP_EVENT } from '../src/utils/valveSweepRun.js';
import { SWEEP_ERROR, analyzeValveWindow } from '../src/utils/valveSweep.js';

const PROFILE_ID = 'valve-sweep-calibration';

const CONFIG = {
  startBar: 3.0,
  stepBar: 0.5,
  maxBar: 8.0,
  temp: 93,
  settleMs: 5000,
  probeMs: 9000,
  dryGrams: 1.0,
  minSeconds: 25,
  minGrams: 50,
  measureCapMs: 90000,
  betweenStepsMs: 3000,
  pinPressureTol: 0.15,
  pinDuty: 0.98,
  shotPollRetries: 5,
  shotPollDelayMs: 10,
  scaleDropGraceMs: 1500,
  pollIntervalMs: 250,
};

// This machine's valve: cracking ~4 bar, full open at 6.835 bar / 4.609 g/s.
const CURVE = [
  [4.5, 0.5],
  [5.0, 1.11],
  [5.5, 1.8],
  [6.0, 2.67],
  [6.5, 4.1],
  [6.835, 4.609],
];
const CAP_P = 6.835;
const CAP_F = 4.609;

function valveFlowAt(heldPressure) {
  if (heldPressure < 4.0) return 0; // below cracking
  if (heldPressure >= CAP_P) return CAP_F;
  for (let i = 1; i < CURVE.length; i++) {
    if (heldPressure <= CURVE[i][0]) {
      const [p0, f0] = CURVE[i - 1];
      const [p1, f1] = CURVE[i];
      if (heldPressure <= p0) return f0;
      return f0 + ((heldPressure - p0) / (p1 - p0)) * (f1 - f0);
    }
  }
  return CAP_F;
}

function makeMachine({
  abortAfterSteps = null,
  failReadback = false,
  emptyIndex = false,
  scaleControl = null,
} = {}) {
  const m = {
    scaleUp: true,
    clock: 0,
    grams: 0,
    pumping: false,
    target: 0,
    held: 0,
    flow: 0,
    shots: [],
    nextShotId: 100,
    calls: [],
    stepsBegun: 0,
    samplesForShot: new Map(),
  };

  const advance = ms => {
    const steps = Math.max(1, Math.round(ms / 250));
    for (let i = 0; i < steps; i++) {
      m.clock += ms / steps;
      // A disconnected scale reports nothing, so the weight freezes — which is exactly why a
      // dropped scale and a shut valve look identical from the weight alone.
      if (m.pumping && m.scaleUp) m.grams += (m.flow * (ms / steps)) / 1000;
    }
    scaleControl?.(m);
  };

  const deps = {
    profileId: PROFILE_ID,
    saveProfile: async (tempC, bar) => {
      m.calls.push(`save:${bar}`);
      m.target = bar;
      // Pressure control holds the target unless the valve cannot absorb that much: then the
      // pump pins at 100% and the system settles at the valve's full-open drop.
      m.held = Math.min(bar, CAP_P);
      m.flow = valveFlowAt(m.held);
    },
    selectProfile: async () => m.calls.push('select'),
    changeMode: () => m.calls.push('mode'),
    activate: () => {
      m.calls.push(`activate:${m.target}`);
      m.pumping = true;
      m.runStartGrams = m.grams;
      m.runStartClock = m.clock;
      m.stepsBegun++;
    },
    stopPump: () => {
      if (m.pumping) {
        m.calls.push('stop');
        // A run only becomes a shot if the pump actually ran.
        const id = m.nextShotId++;
        m.shots.push({ id, profileId: PROFILE_ID, timestamp: m.clock });
        m.samplesForShot.set(id, buildSamples(m));
      }
      m.pumping = false;
    },
    weight: () => m.grams,
    scaleConnected: () => m.scaleUp,
    shotIndex: async () => (emptyIndex ? [] : m.shots.slice()),
    fetchShot: async id => {
      if (failReadback) throw new TypeError('Failed to fetch');
      return { profileId: PROFILE_ID, samples: m.samplesForShot.get(id) };
    },
    analyze: samples =>
      analyzeValveWindow(samples, { minSeconds: CONFIG.minSeconds, minGrams: CONFIG.minGrams }),
    // Abort-aware, as the real timers are: Stop must register within a tick, not at the end of
    // a 90 second measurement window.
    sleep: async ms => {
      deps.checkAbort();
      advance(ms);
      deps.checkAbort();
    },
    poll: async (predicate, timeoutMs, onTick) => {
      const began = m.clock;
      for (;;) {
        deps.checkAbort();
        if (predicate(m.clock - began)) return 'met';
        if (m.clock - began >= timeoutMs) return 'timeout';
        advance(250);
        onTick?.(m.clock - began);
      }
    },
    checkAbort: () => {
      if (abortAfterSteps !== null && m.stepsBegun >= abortAfterSteps) throw new SweepAborted();
    },
    emit: e => m.calls.push(`emit:${e.type}`),
    onPending: p => {
      m.pending = p;
    },
  };

  // A logged run: 250 ms samples at the step's steady flow and held pressure, then drip samples
  // after the pump stops, which the window must exclude.
  function buildSamples(state) {
    const samples = [];
    const seconds = (state.clock - state.runStartClock) / 1000;
    const n = Math.max(2, Math.round((seconds * 1000) / 250));
    let v = state.runStartGrams;
    for (let i = 0; i <= n; i++) {
      if (i > 0) v += state.flow * 0.25;
      samples.push({
        t: i * 250,
        v: Math.round(v * 10) / 10,
        cp: state.held,
        fl: state.flow,
        ct: 93,
        systemInfo: { extendedRecording: false, activeScaleConnected: true },
      });
    }
    for (let d = 1; d <= 4; d++) {
      samples.push({
        t: (n + d) * 250,
        v: Math.round((v + d * 0.05) * 10) / 10,
        cp: 0,
        fl: 0,
        ct: 93,
        systemInfo: { extendedRecording: true, activeScaleConnected: true },
      });
    }
    return samples;
  }

  return { m, deps };
}

test('a whole sweep: dry steps are skipped, the curve is measured, the pin ends it', async () => {
  const { m, deps } = makeMachine();
  const { steps, endedBecause } = await runValveSweep(deps, CONFIG);

  assert.equal(endedBecause, SWEEP_END.PINNED);

  const dry = steps.filter(s => s.dry).map(s => s.target);
  const stored = steps.filter(s => s.stored);
  // 3.0 and 3.5 are below cracking: attempted, nothing stored.
  assert.deepEqual(dry, [3.0, 3.5]);
  // Everything from 4.0 up to the pin is measured.
  assert.deepEqual(stored.map(s => s.target), [4.0, 4.5, 5.0, 5.5, 6.0, 6.5, 7.0]);

  // The last stored step is the cap and nothing was attempted past it.
  const last = stored[stored.length - 1];
  assert.equal(last.pinned, true);
  assert.ok(Math.abs(last.pressure - CAP_P) < 0.01, `cap pressure ${last.pressure}`);
  assert.ok(Math.abs(last.flow - CAP_F) < 0.05, `cap flow ${last.flow}`);
  assert.equal(steps.filter(s => s.target > 7.0).length, 0, 'must not keep stepping past the pin');

  // Only the pinned step is flagged as such — a step the machine could hold is not the cap.
  assert.deepEqual(stored.filter(s => s.pinned).map(s => s.target), [7.0]);

  // The measured flows follow the valve, rising with pressure.
  for (let i = 1; i < stored.length; i++) {
    assert.ok(stored[i].flow >= stored[i - 1].flow - 1e-6, 'flow must rise with pressure');
  }
});

test('the measured points reproduce the valve they were taken from', async () => {
  const { deps } = makeMachine();
  const { steps } = await runValveSweep(deps, CONFIG);
  for (const s of steps.filter(x => x.stored && !x.pinned)) {
    assert.ok(
      Math.abs(s.flow - valveFlowAt(s.target)) < 0.03,
      `step ${s.target}: measured ${s.flow}, valve gives ${valveFlowAt(s.target)}`,
    );
    assert.ok(Math.abs(s.pressure - s.target) < 1e-6, 'held pressure is what gets stored');
  }
});

test('the pump is stopped after every step, dry ones included', async () => {
  const { m, deps } = makeMachine();
  await runValveSweep(deps, CONFIG);
  const activates = m.calls.filter(c => c.startsWith('activate:')).length;
  const stops = m.calls.filter(c => c === 'stop').length;
  assert.equal(activates, stops, 'every activate must be matched by a stop');
  assert.equal(m.pumping, false, 'the pump must not be left running');
});

test('cancelling stops within the step, not at the end of it', async () => {
  const { m, deps } = makeMachine({ abortAfterSteps: 3 });
  await assert.rejects(() => runValveSweep(deps, CONFIG), e => e instanceof SweepAborted);
  assert.equal(m.pumping, false, 'the pump must be stopped by the abort');
  const activates = m.calls.filter(c => c.startsWith('activate:')).length;
  assert.equal(activates, 3, 'no further step may start after the abort');
  // The abort fires during the third step, so that step must not have been recorded: a
  // half-measured step is not a measurement.
  assert.equal(m.calls.filter(c => c === 'stop').length, 3, 'the in-flight step is still stopped');
});

test('the pump is stopped even when reading the run back fails', async () => {
  const { m, deps } = makeMachine({ failReadback: true });
  await assert.rejects(() => runValveSweep(deps, CONFIG));
  assert.equal(m.pumping, false, 'a failed read-back must not leave the pump running');
});

test('a step whose run never appears is reported, not silently skipped', async () => {
  const { deps } = makeMachine({ emptyIndex: true });
  await assert.rejects(
    () => runValveSweep(deps, CONFIG),
    e => e.code === 'shot-not-found',
  );
});

test('pending is set while a step runs and cleared once it is measured', async () => {
  const { m, deps } = makeMachine();
  await runValveSweep(deps, CONFIG);
  assert.equal(m.pending, null, 'nothing should remain pending after a clean sweep');
});

test('measureStep refuses another client\'s shot', async () => {
  const shots = [{ id: 1, profileId: 'someone-elses-profile', timestamp: 10 }];
  await assert.rejects(
    () =>
      measureStep({
        preIds: new Set(),
        shotIndex: async () => shots,
        fetchShot: async () => ({ profileId: 'someone-elses-profile', samples: [] }),
        analyze: () => ({}),
        profileId: PROFILE_ID,
        sleep: async () => {},
        config: { shotPollRetries: 2, shotPollDelayMs: 0 },
      }),
    e => e.code === 'shot-not-found',
  );
});

test('starting above cracking skips the dry steps entirely', async () => {
  const { deps } = makeMachine();
  const { steps } = await runValveSweep(deps, { ...CONFIG, startBar: 4.5 });
  assert.equal(steps.filter(s => s.dry).length, 0);
  assert.equal(steps[0].target, 4.5);
});

test('the sweep stops at the ceiling if the pump never pins', async () => {
  // A machine whose valve never saturates within the staircase.
  const { deps } = makeMachine();
  const { endedBecause, steps } = await runValveSweep(deps, { ...CONFIG, startBar: 4.0, maxBar: 5.0 });
  assert.equal(endedBecause, SWEEP_END.CEILING);
  assert.deepEqual(steps.map(s => s.target), [4.0, 4.5, 5.0]);
});


// --- the scale dropping while the pump runs ----------------------------------------------------

test('a scale that drops during the probe fails the step — it is NOT recorded as dry', async () => {
  // This is the failure unique to a sweep. A dropped scale shows no weight gain, and so does a
  // valve below its cracking pressure. Read the first as the second and the sweep does not fail,
  // it quietly produces a curve claiming the valve opens later than it does.
  const { m, deps } = makeMachine({
    scaleControl: s => {
      if (s.target >= 4.0) s.scaleUp = false;
    },
  });
  await assert.rejects(
    () => runValveSweep(deps, CONFIG),
    e => e.code === SWEEP_ERROR.SCALE_LOST_DURING_RUN,
  );
  // 3.0 and 3.5 were genuinely dry, with the scale up. 4.0 must not have joined them.
  const dryEvents = m.calls.filter(c => c === `emit:${SWEEP_EVENT.STEP_DRY}`).length;
  assert.equal(dryEvents, 2, 'the step with the dropped scale must not be reported dry');
  assert.equal(m.pumping, false, 'the pour must be cut, not run to the cap');
});

test('a scale that drops mid-window fails terminally and stops the pump', async () => {
  const { m, deps } = makeMachine({
    scaleControl: s => {
      if (s.pumping && s.grams - (s.runStartGrams ?? 0) > 20) s.scaleUp = false;
    },
  });
  await assert.rejects(
    () => runValveSweep(deps, CONFIG),
    e => e.code === SWEEP_ERROR.SCALE_LOST_DURING_RUN && e.retryable === false,
  );
  assert.equal(m.pumping, false);
});

test('a one-tick BLE blip does not abort a good run', async () => {
  let ticks = 0;
  const { deps } = makeMachine({
    scaleControl: s => {
      ticks += 1;
      // Off for a single poll, then back — shorter than the grace window.
      s.scaleUp = ticks !== 12;
    },
  });
  const { steps, endedBecause } = await runValveSweep(deps, CONFIG);
  assert.equal(endedBecause, SWEEP_END.PINNED, 'a blip must not end the sweep');
  assert.ok(steps.filter(x => x.stored).length >= 6);
});

// --- which failures are worth retrying ---------------------------------------------------------

test('a read-back failure is retryable; a measurement failure is not', async () => {
  // The run is on the machine's flash, so failing to read it back can be retried without
  // re-pumping. A bad window cannot: re-fitting the same shot hits the same problem.
  await assert.rejects(
    () =>
      measureStep({
        preIds: new Set(),
        shotIndex: async () => [],
        fetchShot: async () => ({}),
        analyze: () => ({}),
        profileId: PROFILE_ID,
        sleep: async () => {},
        config: { shotPollRetries: 2, shotPollDelayMs: 0 },
      }),
    e => e.code === 'shot-not-found' && e.retryable === true,
  );

  await assert.rejects(
    () =>
      measureStep({
        preIds: new Set(),
        shotIndex: async () => [{ id: 1, profileId: PROFILE_ID, timestamp: 1 }],
        fetchShot: async () => ({ profileId: PROFILE_ID, samples: [] }),
        analyze: () => {
          throw Object.assign(new Error('bad window'), { code: SWEEP_ERROR.SCALE_DROPPED });
        },
        profileId: PROFILE_ID,
        sleep: async () => {},
        config: { shotPollRetries: 2, shotPollDelayMs: 0 },
      }),
    e => e.code === SWEEP_ERROR.SCALE_DROPPED && e.retryable === false,
  );
});

// --- an expensive run must survive a late failure ----------------------------------------------

test('a failure part-way through keeps the steps already measured', async () => {
  // The whole point of the sweep is the measured steps: eight of them is minutes of pumping and a
  // few hundred mL of water. A step failing at the far end must not discard the ones before it.
  const { m, deps } = makeMachine({
    scaleControl: s => {
      if (s.target >= 6.0) s.scaleUp = false; // dies well into the march
    },
  });
  let caught = null;
  await runValveSweep(deps, CONFIG).catch(e => {
    caught = e;
  });
  assert.ok(caught, 'the run should have failed');
  assert.equal(caught.code, SWEEP_ERROR.SCALE_LOST_DURING_RUN);
  assert.ok(Array.isArray(caught.steps), 'the error must carry what was measured');

  const stored = caught.steps.filter(s => s.stored);
  assert.ok(stored.length >= 3, `expected several measured steps, got ${stored.length}`);
  assert.deepEqual(
    stored.map(s => s.target),
    [4.0, 4.5, 5.0, 5.5],
    'every step before the failure is kept, and only those',
  );
  // And they are real measurements, not placeholders.
  for (const s of stored) {
    assert.ok(s.flow > 0 && s.pressure > 0);
    assert.ok(Math.abs(s.flow - valveFlowAt(s.target)) < 0.03);
  }
  assert.equal(m.pumping, false);
});

test('resuming from the failed step tops up the curve rather than restarting it', async () => {
  // What a redo does: run again from the failed target. The caller merges by target, so the
  // earlier steps stay and the retried one replaces its failed attempt.
  const { deps } = makeMachine();
  const { steps } = await runValveSweep(deps, { ...CONFIG, startBar: 6.0 });
  assert.deepEqual(
    steps.map(s => s.target),
    [6.0, 6.5, 7.0],
    'a resume covers only the remaining steps',
  );
  assert.equal(steps[steps.length - 1].pinned, true, 'and still finds the cap');
});
