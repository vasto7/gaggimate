import { useState } from 'preact/hooks';
import { machine } from '../../services/ApiService.js';
import { Trans } from '@lingui/react/macro';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faSpinner } from '@fortawesome/free-solid-svg-icons/faSpinner';
import { faCheck } from '@fortawesome/free-solid-svg-icons/faCheck';
import { faTriangleExclamation } from '@fortawesome/free-solid-svg-icons/faTriangleExclamation';
import { PrimaryButton, SecondaryButton } from './Buttons.jsx';
import LogPanel from './LogPanel.jsx';
import { STEP } from './useCustomCalibration.js';
import {
  CUSTOM_MAX_TEMP_C,
  CUSTOM_MIN_GRAMS,
  CUSTOM_TEMP_TOLERANCE_C,
  CUSTOM_WAND_HOT_WARN_C,
} from './constants.js';

function fmt(v, digits) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '—';
}

function Cell({ value, children }) {
  return (
    <div>
      <div className='font-mono text-xl'>{value}</div>
      <div className='text-base-content/60 text-xs'>{children}</div>
    </div>
  );
}

// Live system pressure / estimated flow / scale weight / temperature from the
// status signal (re-renders as telemetry arrives). Pressure is the system frame
// because the run ignores the offset; temperatures are already offset-corrected.
function LiveReadout() {
  const s = machine.value?.status || {};
  return (
    <div className='bg-base-200 my-3 grid grid-cols-4 gap-2 rounded-md p-3 text-center'>
      <Cell value={fmt(s.currentPressure, 1)}>
        <Trans>bar (system)</Trans>
      </Cell>
      <Cell value={fmt(s.currentFlow, 2)}>
        <Trans>g/s (est.)</Trans>
      </Cell>
      <Cell value={fmt(s.currentWeight, 1)}>
        <Trans>g (scale)</Trans>
      </Cell>
      <Cell value={fmt(s.currentTemperature, 0)}>
        <Trans>°C</Trans>
      </Cell>
    </div>
  );
}

// Two-gate readiness strip: tells the user exactly what's holding the pump — the scale not yet
// paired, or the temperature not yet reached — instead of a silent wait.
function ReadyRow({ ok, warn = false, children }) {
  return (
    <div className='flex items-center gap-2'>
      {warn ? (
        <FontAwesomeIcon icon={faTriangleExclamation} className='text-warning' />
      ) : ok ? (
        <FontAwesomeIcon icon={faCheck} className='text-success' />
      ) : (
        <FontAwesomeIcon icon={faSpinner} spin className='text-base-content/50' />
      )}
      <span className={ok && !warn ? '' : 'text-base-content/70'}>{children}</span>
    </div>
  );
}

function ReadinessStrip({ targetTemp }) {
  const s = machine.value?.status || {};
  const scaleOk = Boolean(s.bluetoothConnected);
  const cur = s.currentTemperature;
  const hasCur = typeof cur === 'number';
  // Above the target (the machine can only heat, so it sits where it warmed to) the measurement runs
  // hot and drifts as it cools; near the wand-flash point it is also a safety concern. The readiness
  // check was one-sided (hot enough) and showed a green check at any over-temperature — flag it.
  const tooHot =
    hasCur && (cur > targetTemp + CUSTOM_TEMP_TOLERANCE_C || cur >= CUSTOM_WAND_HOT_WARN_C);
  const atTemp = hasCur && !tooHot && cur >= targetTemp - CUSTOM_TEMP_TOLERANCE_C;
  return (
    <div className='bg-base-200 mb-3 space-y-1 rounded-md p-3 text-sm'>
      <ReadyRow ok={scaleOk}>
        {scaleOk ? <Trans>Scale — connected</Trans> : <Trans>Scale — waiting to pair</Trans>}
      </ReadyRow>
      {tooHot ? (
        <ReadyRow warn>
          {cur >= CUSTOM_WAND_HOT_WARN_C ? (
            <Trans>
              Temperature — {fmt(cur, 0)} °C, above the {targetTemp} °C target and near the
              steam-flash point. Run some water to cool it toward {targetTemp} °C (and below{' '}
              {CUSTOM_MAX_TEMP_C} °C on the wand) before measuring, or the reading will drift as it
              cools.
            </Trans>
          ) : (
            <Trans>
              Temperature — {fmt(cur, 0)} °C, above the {targetTemp} °C target. Run some water to
              cool it toward {targetTemp} °C before measuring, or the reading will drift as it
              cools.
            </Trans>
          )}
        </ReadyRow>
      ) : (
        <ReadyRow ok={atTemp}>
          {atTemp ? (
            <Trans>
              Temperature — at {fmt(cur, 0)} °C (set {targetTemp} °C)
            </Trans>
          ) : (
            <Trans>
              Temperature — heating {fmt(cur, 0)} → {targetTemp} °C
            </Trans>
          )}
        </ReadyRow>
      )}
    </div>
  );
}

function SetupNotes() {
  return (
    <div className='text-base-content/70 mb-3 space-y-2 text-sm'>
      <p>
        <Trans>
          Connect your Bluetooth scale and place it with a cup under the outlet before you start,
          and keep it connected through the run — the measurement reads the scale.
        </Trans>
      </p>
      <p>
        <Trans>
          Set the measurement temperature for each point below — ideally your normal brew
          temperature.
        </Trans>
      </p>
    </div>
  );
}

function ProcedureNotes({ measureGrams, measureSeconds }) {
  return (
    <div className='border-base-300 text-base-content/70 mt-5 space-y-2 border-t pt-3 text-sm'>
      <p>
        <Trans>
          The pump runs under pressure control at a ceiling (15 bar default), and the restriction
          you fit sets where it sits below that.
        </Trans>
      </p>
      <p>
        <Trans>
          <strong>Low point</strong> — with an empty group head (empty or naked portafilter), Start
          pump, let the pressure settle, press Measure, and it auto-captures.
        </Trans>
      </p>
      <p>
        <Trans>
          <strong>High point</strong> — raise the pressure with a restriction in the group head. For
          the most accurate calibration, get as close to your normal brew pressure as the
          restriction allows. A pressurized basket could be used, potentially with coffee. On a
          spring-valve machine the steam wand can be used instead.
        </Trans>
      </p>
      <p>
        <Trans>
          Each measurement ends at {measureGrams} g or {measureSeconds} seconds, whichever comes
          first — but never before {CUSTOM_MIN_GRAMS} g. Measurement volume and Measurement time
          limit are set in Pump Parameters.
        </Trans>
      </p>
      <p>
        <Trans>
          After each point you can keep it, fall back to the stored value, or redo it. The flow is
          fit from the shot log over the captured window, and the pressure offset is ignored
          automatically during each run.
        </Trans>
      </p>
    </div>
  );
}

// Per-point setup row: Measure or Keep current, plus the Measurement Temp (when measuring) or the
// stored point (when keeping). To change just one point, set the other to Keep current. Only
// editable in IDLE. Hand-entry of points lives in Pump Settings, not here.
function PointConfig({ i, mode, canKeep, stored, temp, onMode, onTemp }) {
  const storedP = stored ? (i === 0 ? stored.p1 : stored.p2) : 0;
  const storedF = stored ? (i === 0 ? stored.f1 : stored.f2) : 0;
  return (
    <div className='border-base-300 my-2 rounded-md border p-2'>
      <div className='flex flex-wrap items-center gap-3 text-sm'>
        <span className='font-semibold'>
          {i === 0 ? <Trans>Point 1 — low</Trans> : <Trans>Point 2 — high</Trans>}
        </span>
        <label className='flex items-center gap-1'>
          <input
            type='radio'
            className='radio radio-sm radio-primary'
            name={`pt-mode-${i}`}
            checked={mode === 'measure'}
            onChange={() => onMode(i, 'measure')}
          />
          <Trans>Measure</Trans>
        </label>
        <label className={`flex items-center gap-1 ${canKeep ? '' : 'opacity-40'}`}>
          <input
            type='radio'
            className='radio radio-sm radio-primary'
            name={`pt-mode-${i}`}
            checked={mode === 'keep'}
            disabled={!canKeep}
            onChange={() => onMode(i, 'keep')}
          />
          <Trans>Keep current</Trans>
        </label>
        {mode === 'measure' && (
          <label className='ml-auto flex items-center gap-2'>
            <span className='text-base-content/70'>
              <Trans>Measurement Temp (ideally brew temp)</Trans>
            </span>
            <input
              type='number'
              className='input input-bordered input-sm w-20'
              value={temp}
              min='20'
              max='96'
              onChange={e => onTemp(i, Number(e.target.value))}
            />
            <span className='text-base-content/60'>°C</span>
          </label>
        )}
        {mode === 'keep' && (
          <span className='text-base-content/70 ml-auto font-mono text-xs'>
            {storedF > 0 ? `${storedP.toFixed(3)} bar → ${storedF.toFixed(3)} g/s` : '—'}
          </span>
        )}
      </div>
    </div>
  );
}

function HotHint() {
  const cur = machine.value?.status?.currentTemperature ?? 0;
  if (cur <= CUSTOM_WAND_HOT_WARN_C) return null;
  return (
    <p className='text-warning mt-1 text-xs'>
      <Trans>
        The machine is hot. If you're measuring through the steam wand, run some water to cool it
        below ~{CUSTOM_WAND_HOT_WARN_C} °C so it doesn't flash to steam.
      </Trans>
    </p>
  );
}

function PointBadge({ pointIndex }) {
  return (
    <div className='text-sm font-semibold'>
      {pointIndex === 0 ? (
        <Trans>Point 1 — low pressure</Trans>
      ) : (
        <Trans>Point 2 — high pressure</Trans>
      )}
    </div>
  );
}

function ReviewSection({ reviewPoint }) {
  const { i, pressure, flow, temperature, steady, lowSample, dutyRatio } = reviewPoint;
  const dutyPct = dutyRatio != null ? Math.round(dutyRatio * 100) : null;
  return (
    <div className='border-base-300 rounded-md border p-3'>
      <div className='mb-2 font-semibold'>
        {i === 0 ? <Trans>Review low point</Trans> : <Trans>Review high point</Trans>}
      </div>
      <div className='bg-base-200 rounded-md p-3 font-mono text-sm'>
        {pressure.toFixed(2)} bar → {flow.toFixed(3)} g/s
        {temperature != null ? ` @ ${temperature.toFixed(0)} °C` : ''}
      </div>
      {!steady && (
        <p className='text-warning mt-2 text-xs'>
          {lowSample ? (
            <Trans>
              Low confidence — not much water collected. A redo with more water is safer.
            </Trans>
          ) : (
            <Trans>
              The flow was not steady across the window (the pressure or the restriction had not
              fully settled) — a redo may be more reliable.
            </Trans>
          )}
        </p>
      )}
      {dutyPct != null && dutyPct < 85 && (
        <p className='text-base-content/70 mt-2 text-xs'>
          {dutyPct < 40 ? (
            <Trans>
              Measured at {dutyPct}% duty cycle — capacity is extrapolated to full duty and the
              estimate is noisy at low duty. Re-measure with reduced restriction for a reliable
              point.
            </Trans>
          ) : (
            <Trans>
              Measured at {dutyPct}% duty cycle — capacity extrapolated to full duty; a measurement
              near full duty has lower measurement uncertainty.
            </Trans>
          )}
        </p>
      )}
      <p className='text-base-content/60 mt-2 text-xs'>
        <Trans>Keep this measurement, fall back to the stored value, or redo this point.</Trans>
      </p>
    </div>
  );
}

function PointResult({ label, point }) {
  return (
    <>
      <div>{label}</div>
      <div>
        {point.pressure.toFixed(2)} bar → {point.flow.toFixed(3)} g/s{point.kept ? ' ' : ''}
        {point.kept ? <Trans>(kept)</Trans> : null}
      </div>
    </>
  );
}

export default function CustomSection({ custom, currentCoeffs }) {
  const {
    step,
    pointIndex,
    temps,
    pointModes,
    canKeep,
    stored,
    maxPressure,
    grams,
    measuring,
    measureTarget,
    measureWindowMs,
    reviewPoint,
    reviewCanKeepCurrent,
    hasCapture,
    results,
    logs,
    saving,
    saved,
    canFinishCalc,
    errorRedoable,
    canBegin,
    beginBlockReason,
  } = custom;
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const connected = machine.value?.connected;
  const pct = Math.min(100, Math.round((grams / measureTarget) * 100));
  const targetTemp = temps[pointIndex];
  const curTemp = machine.value?.status?.currentTemperature;
  const tooHot = typeof curTemp === 'number' && curTemp > CUSTOM_MAX_TEMP_C;

  // Cancel guards a captured point: confirm before discarding, straight through when nothing's at risk.
  const requestCancel = () => {
    if (hasCapture) setConfirmingCancel(true);
    else custom.cancel();
  };
  const CancelButton = () => (
    <SecondaryButton onClick={requestCancel}>
      <Trans>Cancel</Trans>
    </SecondaryButton>
  );

  return (
    <div>
      {step === STEP.IDLE && (
        <>
          <SetupNotes />
          <div className='bg-base-200 rounded-md p-3 text-sm'>
            <div>
              <strong>
                <Trans>Current coefficients:</Trans>
              </strong>{' '}
              <span className='font-mono'>{currentCoeffs || '—'}</span>
            </div>
            <div className='text-base-content/70 mt-1'>
              <Trans>
                Ceiling: <span className='font-mono'>{maxPressure}</span> bar (set in Pump
                Parameters)
              </Trans>
            </div>
          </div>
          {[0, 1].map(i => (
            <PointConfig
              key={i}
              i={i}
              mode={pointModes[i]}
              canKeep={canKeep[i]}
              stored={stored}
              temp={temps[i]}
              onMode={custom.setPointMode}
              onTemp={custom.setPointTemp}
            />
          ))}
          <p className='text-base-content/60 text-xs'>
            <Trans>
              If Measurement Temp is below the current water temperature, the water won't heat — the
              machine runs at whatever it's warmed to. Set it higher to have the heater hold that
              temperature; keep it under ~95 °C on the wand.
            </Trans>
          </p>
          {!canBegin && beginBlockReason && (
            <p className='text-error mt-1 text-xs'>{beginBlockReason}</p>
          )}
        </>
      )}

      {step === STEP.WAIT_SCALE && (
        <div className='border-base-300 rounded-md border p-3'>
          <PointBadge pointIndex={pointIndex} />
          <ReadinessStrip targetTemp={targetTemp} />
          <p className='text-base-content/70 text-sm'>
            <Trans>
              The machine is awake. Pair your Bluetooth scale now — the run starts on its own once
              the scale is connected.
            </Trans>
          </p>
        </div>
      )}

      {step === STEP.HEATING && (
        <div className='border-base-300 rounded-md border p-3'>
          <PointBadge pointIndex={pointIndex} />
          <ReadinessStrip targetTemp={targetTemp} />
          <LiveReadout />
          <p className='text-base-content/70 text-sm'>
            <Trans>Heating to {targetTemp} °C… Start pump unlocks once it's there.</Trans>
          </p>
          <HotHint />
        </div>
      )}

      {(step === STEP.READY || step === STEP.PUMPING || step === STEP.ANALYZING) && (
        <div className='border-base-300 rounded-md border p-3'>
          <PointBadge pointIndex={pointIndex} />

          {step === STEP.READY && (
            <>
              <ReadinessStrip targetTemp={targetTemp} />
              <p className='text-base-content/70 mt-1 text-sm'>
                {pointIndex === 0 ? (
                  <Trans>Fit an empty group head, then press Start pump.</Trans>
                ) : (
                  <Trans>Fit your restriction (basket or wand), then press Start pump.</Trans>
                )}
              </p>
              {tooHot ? (
                <p className='text-error mt-1 text-xs'>
                  <Trans>
                    Too hot to measure ({fmt(curTemp, 0)} °C). Run some water or wait until it's
                    below {CUSTOM_MAX_TEMP_C} °C.
                  </Trans>
                </p>
              ) : (
                <HotHint />
              )}
            </>
          )}

          {(step === STEP.PUMPING || step === STEP.ANALYZING) && <LiveReadout />}

          {step === STEP.PUMPING && !measuring && (
            <p className='text-base-content/70 mt-2 text-sm'>
              <Trans>
                Pump running. Let the pressure settle — adjust your restriction if you can — then
                press Measure.
              </Trans>
            </p>
          )}

          {step === STEP.PUMPING && measuring && (
            <div className='mt-2'>
              <p className='text-base-content/70 text-sm'>
                <Trans>Measuring — hold the pressure steady until it captures.</Trans>
              </p>
              <div className='bg-base-300 mt-2 h-2 w-full overflow-hidden rounded'>
                <div className='bg-primary h-2' style={{ width: `${pct}%` }} />
              </div>
              <p className='text-base-content/60 mt-1 text-xs'>
                <Trans>
                  Collected {grams.toFixed(1)} of {measureTarget} g
                </Trans>
              </p>
            </div>
          )}

          {step === STEP.ANALYZING && (
            <p className='text-base-content/70 mt-2 text-sm'>
              <FontAwesomeIcon icon={faSpinner} spin /> <Trans>Analyzing the run…</Trans>
            </p>
          )}
        </div>
      )}

      {step === STEP.REVIEW && reviewPoint && <ReviewSection reviewPoint={reviewPoint} />}

      {step === STEP.DONE && results && (
        <div className='border-base-300 rounded-md border p-3'>
          <div className='mb-2 font-semibold'>
            <Trans>Result</Trans>
          </div>
          <div className='grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-sm'>
            <PointResult label={<Trans>Low point</Trans>} point={results.low} />
            <PointResult label={<Trans>High point</Trans>} point={results.high} />
            <div>
              <Trans>Current F1,F9</Trans>
            </div>
            <div>{currentCoeffs || '—'}</div>
            <div>
              <Trans>New F1,F9</Trans>
            </div>
            <div className='font-bold'>{results.newCoeffs}</div>
          </div>
        </div>
      )}

      {logs.length > 0 && <LogPanel logs={logs} />}

      {confirmingCancel ? (
        <div className='border-warning/40 bg-warning/10 mt-5 flex flex-wrap items-center justify-between gap-3 rounded-md border p-3'>
          <span className='text-sm'>
            <Trans>Discard your progress and start over?</Trans>
          </span>
          <div className='flex gap-3'>
            <SecondaryButton
              onClick={() => {
                setConfirmingCancel(false);
                custom.cancel();
              }}
            >
              <Trans>Confirm Discard</Trans>
            </SecondaryButton>
            <PrimaryButton onClick={() => setConfirmingCancel(false)}>
              <Trans>Cancel Discard</Trans>
            </PrimaryButton>
          </div>
        </div>
      ) : (
        <div className='mt-5 flex justify-end gap-3'>
          {step === STEP.IDLE && (
            <PrimaryButton onClick={custom.begin} disabled={!connected || !canBegin}>
              <Trans>Begin</Trans>
            </PrimaryButton>
          )}
          {step === STEP.WAIT_SCALE && (
            <>
              <CancelButton />
              <PrimaryButton disabled>
                <FontAwesomeIcon icon={faSpinner} spin />
                <Trans>Waiting for scale…</Trans>
              </PrimaryButton>
            </>
          )}
          {step === STEP.HEATING && (
            <>
              <CancelButton />
              <PrimaryButton disabled>
                <FontAwesomeIcon icon={faSpinner} spin />
                <Trans>Heating…</Trans>
              </PrimaryButton>
            </>
          )}
          {step === STEP.READY && (
            <>
              <CancelButton />
              <PrimaryButton onClick={custom.startPump} disabled={!connected || tooHot}>
                <Trans>Start pump</Trans>
              </PrimaryButton>
            </>
          )}
          {step === STEP.PUMPING && !measuring && (
            <>
              <CancelButton />
              <PrimaryButton onClick={custom.measure}>
                <Trans>Measure</Trans>
              </PrimaryButton>
            </>
          )}
          {step === STEP.PUMPING && measuring && (
            <>
              <CancelButton />
              <PrimaryButton onClick={custom.stopAndCapture}>
                <Trans>Stop now</Trans>
              </PrimaryButton>
            </>
          )}
          {step === STEP.ANALYZING && (
            <>
              <CancelButton />
              <PrimaryButton disabled>
                <FontAwesomeIcon icon={faSpinner} spin />
                <Trans>Analyzing…</Trans>
              </PrimaryButton>
            </>
          )}
          {step === STEP.REVIEW && (
            <>
              <CancelButton />
              <SecondaryButton onClick={custom.reviewRedo}>
                <Trans>Redo</Trans>
              </SecondaryButton>
              {reviewCanKeepCurrent && (
                <SecondaryButton onClick={custom.reviewKeepCurrent}>
                  <Trans>Keep current</Trans>
                </SecondaryButton>
              )}
              <PrimaryButton onClick={custom.acceptMeasured}>
                <Trans>Keep measured</Trans>
              </PrimaryButton>
            </>
          )}
          {step === STEP.DONE && !saved && (
            <>
              <SecondaryButton onClick={requestCancel}>
                <Trans>Discard</Trans>
              </SecondaryButton>
              <PrimaryButton onClick={custom.apply} disabled={saving}>
                {saving && <FontAwesomeIcon icon={faSpinner} spin />}
                {saving ? <Trans>Saving…</Trans> : <Trans>Save to machine</Trans>}
              </PrimaryButton>
            </>
          )}
          {step === STEP.DONE && saved && (
            <PrimaryButton onClick={custom.cancel}>
              <Trans>Done</Trans>
            </PrimaryButton>
          )}
          {step === STEP.ERROR && canFinishCalc && (
            <>
              <SecondaryButton onClick={custom.cancel}>
                <Trans>Back</Trans>
              </SecondaryButton>
              <PrimaryButton onClick={custom.finishCalculation} disabled={!connected}>
                <Trans>Finish Calculation</Trans>
              </PrimaryButton>
            </>
          )}
          {step === STEP.ERROR && !canFinishCalc && errorRedoable && (
            <>
              <SecondaryButton onClick={requestCancel}>
                <Trans>Start over</Trans>
              </SecondaryButton>
              <PrimaryButton onClick={custom.redoPoint} disabled={!connected}>
                <Trans>Redo this point</Trans>
              </PrimaryButton>
            </>
          )}
          {step === STEP.ERROR && !canFinishCalc && !errorRedoable && (
            <PrimaryButton onClick={custom.cancel}>
              <Trans>Back</Trans>
            </PrimaryButton>
          )}
        </div>
      )}
      {step === STEP.IDLE && (
        <ProcedureNotes
          measureGrams={measureTarget}
          measureSeconds={Math.round(measureWindowMs / 1000)}
        />
      )}
    </div>
  );
}
