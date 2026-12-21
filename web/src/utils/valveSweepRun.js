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
import { SWEEP_ERROR, buildSweepSteps, isDryStep, isPinnedStep } from './valveSweep.js';

// Failures carry whether retrying is worth offering. Read-back failures are retryable — the run is
// already saved on the machine's flash, so Finish Calculation can re-fit it without re-pumping. A
// failure of the measurement itself is terminal: re-fitting the same shot hits the same problem,
// and offering a button that can only fail again is worse than not offering one.
function sweepFail(code, retryable) {
  return Object.assign(new Error(code), { code, retryable });
}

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
 *   scaleConnected()         is the scale currently reporting? watched while the pump runs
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
    scaleConnected,
    shotIndex,
    fetchShot,
    analyze,
    sleep,
    poll,
    checkAbort,
    emit,
    onPending,
    onProgress,
    profileId,
  } = deps;

  const targets = buildSweepSteps({
    startBar: config.startBar,
    stepBar: config.stepBar,
    maxBar: config.maxBar,
  });

  const steps = [];
  let endedBecause = SWEEP_END.CEILING;

  // Anything thrown out of the march carries the steps measured before it, so a caller that is
  // not accumulating from the events still cannot lose them. Belt and braces: losing eight good
  // steps because the ninth failed is the expensive mistake here.
  const withSteps = e => {
    e.steps = steps;
    return e;
  };

  try {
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
      // Consecutive disconnected polls before a running step is abandoned. Counted rather than
      // tripped on the first false reading so a one-frame BLE blip does not abort a good run.
      const dropLimit = Math.max(1, Math.round(config.scaleDropGraceMs / config.pollIntervalMs));
      let dropPolls = 0;
      let scaleLost = false;
      const scaleTripped = () => {
        const connected = scaleConnected?.();
        if (connected === false) {
          dropPolls += 1;
          if (dropPolls >= dropLimit) {
            scaleLost = true;
            return true;
          }
        } else if (connected) {
          dropPolls = 0;
        }
        return false;
      };

      try {
        activate();
        emit({ type: 'phase', target, phase: SWEEP_PHASE.SETTLING, grams: 0, seconds: 0 });
        // Settle is polled rather than slept so the scale is watched through it too.
        await poll(() => scaleTripped(), config.settleMs, null);
        checkAbort();

        // Below the valve's cracking pressure nothing comes out. That is a measurement in itself —
        // it is how the sweep finds where the valve opens rather than being told.
        const probeBase = weight();
        const probed = await poll(
          // Order matters: a dropped scale also shows no weight gain, so it must be ruled out before
          // "nothing came out" can be read as the valve being shut.
          () => scaleTripped() || weight() - probeBase > config.dryGrams,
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
        if (scaleLost) throw sweepFail(SWEEP_ERROR.SCALE_LOST_DURING_RUN, false);
        if (
          probed === 'timeout' &&
          isDryStep({ grams: weight() - probeBase }, { dryGrams: config.dryGrams })
        ) {
          dry = true;
        } else {
          // The window is the LONGER of the minimum time and the minimum mass, so the low steps get
          // enough seconds and the high steps enough water.
          const windowBase = weight();
          await poll(
            elapsed =>
              scaleTripped() ||
              (elapsed >= config.minSeconds * 1000 && weight() - windowBase >= config.minGrams),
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
          if (scaleLost) throw sweepFail(SWEEP_ERROR.SCALE_LOST_DURING_RUN, false);
        }
      } finally {
        stopPump();
      }

      if (dry) {
        onPending(null);
        const entry = { target, stored: false, dry: true };
        steps.push(entry);
        // Every step event carries its record, so a caller accumulating from the events keeps
        // whatever was measured even when a later step throws. A thirteen-step sweep that dies at
        // step nine must not discard steps one to eight — that is the expensive part.
        emit({ type: SWEEP_EVENT.STEP_DRY, target, step: entry });
        continue;
      }

      const measurement = await measureStep({
        preIds,
        shotIndex,
        fetchShot,
        analyze,
        profileId,
        sleep,
        config,
        onProgress,
      });
      onPending(null);

      const pinned = isPinnedStep(
        { target, pressure: measurement.pressure, dutyRatio: measurement.dutyRatio },
        { pressureTol: config.pinPressureTol, dutyThreshold: config.pinDuty },
      );
      const entry = { target, stored: true, dry: false, pinned, ...measurement };
      steps.push(entry);
      emit({
        type: pinned ? SWEEP_EVENT.STEP_PINNED : SWEEP_EVENT.STEP_MEASURED,
        target,
        step: entry,
      });
      if (!measurement.steady) {
        emit({
          type: SWEEP_EVENT.STEP_UNSTEADY,
          target,
          splitHalfDelta: measurement.splitHalfDelta,
        });
      }

      if (pinned) {
        endedBecause = SWEEP_END.PINNED;
        break;
      }
      // Pump off between steps: the group drains, the cup can be emptied, temperature recovers.
      await sleep(config.betweenStepsMs);
    }
  } catch (e) {
    throw withSteps(e);
  }

  return { steps, endedBecause };
}

// Finds this step's run in the shot log and fits it. Shared with the Finish Calculation recovery,
// which re-runs exactly this against the already-saved shot rather than re-pumping.
export async function measureStep({
  preIds,
  shotIndex,
  fetchShot,
  analyze,
  profileId,
  sleep,
  config,
  onProgress,
}) {
  // Phase 1 — read back. The run is already on the machine's flash, so everything that can fail
  // here (a lost connection, or the shot not indexed yet) is retryable without re-pumping.
  let shot;
  let shotId = null;
  try {
    for (let attempt = 1; attempt <= config.shotPollRetries; attempt++) {
      const index = await shotIndex();
      // Scoped to this feature's own profile: with a second client on the machine, "newest shot
      // not seen before" could otherwise pick up somebody else's run.
      const fresh = index
        .filter(e => !preIds.has(e.id) && e.profileId === profileId)
        .sort((a, b) => b.timestamp - a.timestamp);
      if (fresh.length) {
        shotId = fresh[0].id;
        break;
      }
      if (attempt === config.shotPollRetries) break;
      // With a scale connected the firmware writes the index entry late, so a few seconds of
      // waiting is normal. Say so rather than leaving a spinner that looks hung.
      if (attempt === 5) onProgress?.();
      await sleep(config.shotPollDelayMs);
    }
    if (shotId === null) throw sweepFail('shot-not-found', true);
    shot = await fetchShot(shotId);
    if (shot.profileId && shot.profileId !== profileId) throw sweepFail('wrong-shot', true);
  } catch (e) {
    e.retryable = true;
    throw e;
  }

  // Phase 2 — fit. A failure here is a problem with the measurement itself (the scale dropped
  // mid-window, the window will not fit), so re-reading the same shot would hit it again.
  try {
    const r = analyze(shot.samples);
    return { ...r, shotId };
  } catch (e) {
    e.retryable = false;
    throw e;
  }
}
