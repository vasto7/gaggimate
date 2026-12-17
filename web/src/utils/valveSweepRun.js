// The sweep's control flow, lifted out of the preact hook so it can actually be executed in a
// test instead of only on the machine.
//
// Everything it touches — the machine, the clock, the shot log, the analysis — arrives as an
// injected dependency, so a test can drive a whole sweep in milliseconds against a fake machine:
// dry steps below cracking, measured steps, the pin that ends the run, an abort, and a read-back
// that fails. That matters more here than elsewhere, because this is the code that runs the pump
// with an open group; "it has never been executed" is not a state it should ship in.
//
// No preact, no lingui, no network, for the same reason net.js and valveSweep.js avoid them.
// Messages come back as { code, ... } records that the hook renders; no user-visible string here.
import { buildSweepSteps, isDryStep, isPinnedStep } from './valveSweep.js';

export class SweepAborted extends Error {}

export const SWEEP_EVENT = Object.freeze({
  STEP_BEGIN: 'step-begin',
  STEP_DRY: 'step-dry',
  STEP_MEASURED: 'step-measured',
  STEP_PINNED: 'step-pinned',
  STEP_UNSTEADY: 'step-unsteady',
});

export const SWEEP_PHASE = Object.freeze({
  SETTLING: 'settling',
  PROBING: 'probing',
  MEASURING: 'measuring',
});

// Why the march stopped — the caller reports it and the tests assert on it.
export const SWEEP_END = Object.freeze({
  PINNED: 'pinned', // the pump could not hold the next step: that step is the cap
  CEILING: 'ceiling', // ran out of staircase without ever pinning
});

/**
 * Runs the staircase. Returns { steps, endedBecause }.
 *
 * deps:
 *   saveProfile(tempC, bar) / selectProfile() / changeMode() / activate() / stopPump()
 *   weight()                 live scale reading, grams
 *   shotIndex()              [{ id, profileId, timestamp }]
 *   fetchShot(id)            { profileId, samples }
 *   analyze(samples)         measurement; throws on an unusable window
 *   sleep(ms)                delay; MUST throw SweepAborted promptly if the user cancels
 *   poll(predicate, timeoutMs, onTick)  -> 'met' | 'timeout'; same abort contract
 *   checkAbort()             throws SweepAborted if the user cancelled
 *
 * The abort contract on sleep/poll is what bounds how long Stop takes to register: without it,
 * cancelling during a measurement window would not be noticed until the window ended, up to
 * 90 seconds later. checkAbort() is also called after every await below as a backstop, so a
 * timer implementation that is not abort-aware still cannot carry the march into another step.
 *   emit(event)              progress reporting; must not throw
 *   onPending({target, preIds} | null)  records what Finish Calculation would retry
 */
export async function runValveSweep(deps, config) {
  const {
    saveProfile,
    selectProfile,
    changeMode,
    activate,
    stopPump,
    weight,
    shotIndex,
    fetchShot,
    analyze,
    sleep,
    poll,
    checkAbort,
    emit,
    onPending,
    profileId,
  } = deps;

  const targets = buildSweepSteps({
    startBar: config.startBar,
    stepBar: config.stepBar,
    maxBar: config.maxBar,
  });

  const steps = [];
  let endedBecause = SWEEP_END.CEILING;

  for (const target of targets) {
    checkAbort();
    emit({ type: SWEEP_EVENT.STEP_BEGIN, target });

    await saveProfile(config.temp, target);
    await selectProfile();
    changeMode();

    const before = await shotIndex();
    const preIds = new Set(before.map(e => e.id));
    onPending({ target, preIds });

    let dry = false;
    try {
      activate();
      emit({ type: 'phase', target, phase: SWEEP_PHASE.SETTLING, grams: 0, seconds: 0 });
      await sleep(config.settleMs);
      checkAbort();

      // Below the valve's cracking pressure nothing comes out. That is a measurement in itself —
      // it is how the sweep finds where the valve opens rather than being told.
      const probeBase = weight();
      const probed = await poll(
        () => weight() - probeBase > config.dryGrams,
        config.probeMs,
        elapsed =>
          emit({
            type: 'phase',
            target,
            phase: SWEEP_PHASE.PROBING,
            grams: weight() - probeBase,
            seconds: elapsed / 1000,
          }),
      );
      checkAbort();
      if (probed === 'timeout' && isDryStep({ grams: weight() - probeBase }, { dryGrams: config.dryGrams })) {
        dry = true;
      } else {
        // The window is the LONGER of the minimum time and the minimum mass, so the low steps get
        // enough seconds and the high steps enough water.
        const windowBase = weight();
        await poll(
          elapsed => elapsed >= config.minSeconds * 1000 && weight() - windowBase >= config.minGrams,
          config.measureCapMs,
          elapsed =>
            emit({
              type: 'phase',
              target,
              phase: SWEEP_PHASE.MEASURING,
              grams: weight() - windowBase,
              seconds: elapsed / 1000,
            }),
        );
        checkAbort();
      }
    } finally {
      stopPump();
    }

    if (dry) {
      onPending(null);
      const entry = { target, stored: false, dry: true };
      steps.push(entry);
      emit({ type: SWEEP_EVENT.STEP_DRY, target });
      continue;
    }

    const measurement = await measureStep({ preIds, shotIndex, fetchShot, analyze, profileId, sleep, config });
    onPending(null);

    const pinned = isPinnedStep(
      { target, pressure: measurement.pressure, dutyRatio: measurement.dutyRatio },
      { pressureTol: config.pinPressureTol, dutyThreshold: config.pinDuty },
    );
    const entry = { target, stored: true, dry: false, pinned, ...measurement };
    steps.push(entry);
    emit({ type: pinned ? SWEEP_EVENT.STEP_PINNED : SWEEP_EVENT.STEP_MEASURED, target, step: entry });
    if (!measurement.steady) {
      emit({ type: SWEEP_EVENT.STEP_UNSTEADY, target, splitHalfDelta: measurement.splitHalfDelta });
    }

    if (pinned) {
      endedBecause = SWEEP_END.PINNED;
      break;
    }
    // Pump off between steps: the group drains, the cup can be emptied, temperature recovers.
    await sleep(config.betweenStepsMs);
  }

  return { steps, endedBecause };
}

// Finds this step's run in the shot log and fits it. Shared with the Finish Calculation recovery,
// which re-runs exactly this against the already-saved shot rather than re-pumping.
export async function measureStep({ preIds, shotIndex, fetchShot, analyze, profileId, sleep, config }) {
  let shotId = null;
  for (let attempt = 1; attempt <= config.shotPollRetries; attempt++) {
    const index = await shotIndex();
    // Scoped to this feature's own profile: with a second client on the machine, "newest shot not
    // seen before" could otherwise pick up somebody else's run.
    const fresh = index
      .filter(e => !preIds.has(e.id) && e.profileId === profileId)
      .sort((a, b) => b.timestamp - a.timestamp);
    if (fresh.length) {
      shotId = fresh[0].id;
      break;
    }
    if (attempt === config.shotPollRetries) break;
    await sleep(config.shotPollDelayMs);
  }
  if (shotId === null) {
    throw Object.assign(new Error('shot-not-found'), { code: 'shot-not-found' });
  }
  const shot = await fetchShot(shotId);
  if (shot.profileId && shot.profileId !== profileId) {
    throw Object.assign(new Error('wrong-shot'), { code: 'wrong-shot' });
  }
  const r = analyze(shot.samples);
  return { ...r, shotId };
}
