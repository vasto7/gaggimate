import { machine } from '../../services/ApiService.js';
import { Trans } from '@lingui/react/macro';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faSpinner } from '@fortawesome/free-solid-svg-icons/faSpinner';
import { PrimaryButton, SecondaryButton } from './Buttons.jsx';
import LogPanel from './LogPanel.jsx';
import { STEP } from './useCustomCalibration.js';
import {
  CUSTOM_MAX_TEMP_C,
  CUSTOM_MEASURE_GRAMS,
  CUSTOM_SETTLE_GRAMS,
  CUSTOM_WAND_HOT_WARN_C,
} from './constants.js';

function fmt(v, digits) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '—';
}

// Live system pressure / estimated flow / scale weight / temperature from the
// status signal (re-renders as telemetry arrives). Pressure is the system frame
// because the run ignores the offset; temperatures are already offset-corrected.
function Cell({ value, children }) {
  return (
    <div>
      <div className='font-mono text-xl'>{value}</div>
      <div className='text-base-content/60 text-xs'>{children}</div>
    </div>
  );
}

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

function Explanation({ maxPressure }) {
  return (
    <div className='text-base-content/70 mb-3 space-y-2 text-sm'>
      <p>
        <Trans>
          Custom pressures calibrates at two pressures you pick, instead of 1 and 9 bar. The pump
          runs under pressure control at a ceiling ({maxPressure} bar), and the restriction you fit
          sets where it sits below that.
        </Trans>
      </p>
      <p>
        <Trans>
          Connect your Bluetooth scale and place it with a cup under the outlet before you start, and
          keep it connected through the run — the measurement reads the scale.
        </Trans>
      </p>
      <p>
        <Trans>
          <strong>Low point</strong> — with an empty group head (empty or naked portafilter), press
          Start pump, set the pressure, and let it collect; it auto-captures after about{' '}
          {CUSTOM_MEASURE_GRAMS + CUSTOM_SETTLE_GRAMS} g, or press Stop &amp; capture once it's
          steady.
        </Trans>
      </p>
      <p>
        <Trans>
          <strong>High point</strong> — raise the pressure with a restriction (a pressurized basket,
          or throttle the steam wand), then do the same.
        </Trans>
      </p>
      <p>
        <Trans>
          The flow is fit from the shot log over the last {CUSTOM_MEASURE_GRAMS} g before the pump
          stops. Your pressure offset is ignored automatically during each run.
        </Trans>
      </p>
    </div>
  );
}

// Per-point setup row: Measure vs Keep, plus the temperature (when measuring) or the stored point
// (when keeping). Only editable in IDLE.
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
        {mode === 'measure' ? (
          <label className='ml-auto flex items-center gap-2'>
            <span className='text-base-content/70'>
              <Trans>Temp</Trans>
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
        ) : (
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
      {pointIndex === 0 ? <Trans>Point 1 — low pressure</Trans> : <Trans>Point 2 — high pressure</Trans>}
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
  const { step, pointIndex, temps, pointModes, canKeep, stored, maxPressure, grams, results, logs, saving, saved } =
    custom;
  const connected = machine.value?.connected;
  const captureTarget = CUSTOM_MEASURE_GRAMS + CUSTOM_SETTLE_GRAMS;
  const pct = Math.min(100, Math.round((grams / captureTarget) * 100));
  const targetTemp = temps[pointIndex];
  const curTemp = machine.value?.status?.currentTemperature;
  const tooHot = typeof curTemp === 'number' && curTemp > CUSTOM_MAX_TEMP_C;
  const bothKept = pointModes[0] === 'keep' && pointModes[1] === 'keep';

  return (
    <div>
      {step === STEP.IDLE && (
        <>
          <Explanation maxPressure={maxPressure} />
          <div className='bg-base-200 rounded-md p-3 text-sm'>
            <strong>
              <Trans>Current coefficients:</Trans>
            </strong>{' '}
            <span className='font-mono'>{currentCoeffs || '—'}</span>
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
              25 °C means "don't actively heat" — the machine runs at whatever it's warmed to. Raise
              a point to have the heater hold that temperature; keep it under ~95 °C on the wand.
            </Trans>
          </p>
          {bothKept && (
            <p className='text-error mt-1 text-xs'>
              <Trans>At least one point must be measured.</Trans>
            </p>
          )}
        </>
      )}

      {step === STEP.HEATING && (
        <div className='border-base-300 rounded-md border p-3'>
          <PointBadge pointIndex={pointIndex} />
          <LiveReadout />
          <p className='text-base-content/70 text-sm'>
            <Trans>
              Heating to {targetTemp} °C (now {fmt(curTemp, 0)} °C)… Start pump unlocks once it's
              there.
            </Trans>
          </p>
          <HotHint />
        </div>
      )}

      {(step === STEP.READY || step === STEP.PUMPING || step === STEP.ANALYZING) && (
        <div className='border-base-300 rounded-md border p-3'>
          <PointBadge pointIndex={pointIndex} />

          {step === STEP.READY && (
            <>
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

          {step === STEP.PUMPING && (
            <div className='mt-2'>
              <p className='text-base-content/70 text-sm'>
                <Trans>
                  Pump running. Set your pressure and let it collect; press Stop &amp; capture once
                  it's steady (it auto-captures too).
                </Trans>
              </p>
              <div className='bg-base-300 mt-2 h-2 w-full overflow-hidden rounded'>
                <div className='bg-primary h-2' style={{ width: `${pct}%` }} />
              </div>
              <p className='text-base-content/60 mt-1 text-xs'>
                <Trans>
                  Collected {grams.toFixed(1)} g (auto-captures ~{captureTarget} g)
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

      <div className='mt-5 flex justify-end gap-3'>
        {step === STEP.IDLE && (
          <PrimaryButton onClick={custom.begin} disabled={!connected || bothKept}>
            <Trans>Begin</Trans>
          </PrimaryButton>
        )}
        {step === STEP.HEATING && (
          <>
            <SecondaryButton onClick={custom.cancel}>
              <Trans>Cancel</Trans>
            </SecondaryButton>
            <PrimaryButton disabled>
              <FontAwesomeIcon icon={faSpinner} spin />
              <Trans>Heating…</Trans>
            </PrimaryButton>
          </>
        )}
        {step === STEP.READY && (
          <>
            <SecondaryButton onClick={custom.cancel}>
              <Trans>Cancel</Trans>
            </SecondaryButton>
            <PrimaryButton onClick={custom.startPump} disabled={!connected || tooHot}>
              <Trans>Start pump</Trans>
            </PrimaryButton>
          </>
        )}
        {step === STEP.PUMPING && (
          <>
            <SecondaryButton onClick={custom.cancel}>
              <Trans>Cancel</Trans>
            </SecondaryButton>
            <PrimaryButton onClick={custom.stopAndCapture}>
              <Trans>Stop &amp; capture</Trans>
            </PrimaryButton>
          </>
        )}
        {step === STEP.ANALYZING && (
          <PrimaryButton disabled>
            <FontAwesomeIcon icon={faSpinner} spin />
            <Trans>Analyzing…</Trans>
          </PrimaryButton>
        )}
        {step === STEP.DONE && !saved && (
          <>
            <SecondaryButton onClick={custom.cancel}>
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
        {step === STEP.ERROR && (
          <PrimaryButton onClick={custom.cancel}>
            <Trans>Back</Trans>
          </PrimaryButton>
        )}
      </div>
    </div>
  );
}
