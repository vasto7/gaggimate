import { machine } from '../../services/ApiService.js';
import { Trans } from '@lingui/react/macro';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faSpinner } from '@fortawesome/free-solid-svg-icons/faSpinner';
import { PrimaryButton, SecondaryButton } from './Buttons.jsx';
import LogPanel from './LogPanel.jsx';
import { STEP } from './useCustomCalibration.js';
import { CUSTOM_MAX_TEMP_C, CUSTOM_MEASURE_GRAMS, CUSTOM_WAND_HOT_WARN_C } from './constants.js';

function fmt(v, digits) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '—';
}

// Live system pressure / estimated flow / scale weight / temperature from the
// status signal (re-renders as telemetry arrives). Pressure is the system frame
// because the run disables the offset; temperatures are already offset-corrected.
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

function Explanation() {
  return (
    <div className='text-base-content/70 mb-3 space-y-2 text-sm'>
      <p>
        <Trans>
          Custom pressures calibrates at two pressures you pick, instead of 1 and 9 bar. The pump
          runs under pressure control at a safe ceiling, and the restriction you fit sets where it
          sits below that.
        </Trans>
      </p>
      <p>
        <Trans>
          <strong>Low point</strong> — with an empty group head (empty or naked portafilter), press
          Start pump and let the pressure settle, then press Start measurement; it records until
          about {CUSTOM_MEASURE_GRAMS} g reaches the scale.
        </Trans>
      </p>
      <p>
        <Trans>
          <strong>High point</strong> — raise the pressure with a restriction (a pressurized basket,
          or throttle the steam wand), then do the same.
        </Trans>
      </p>
      <p>
        <Trans>Your pressure offset is turned off automatically and restored when it finishes.</Trans>
      </p>
    </div>
  );
}

function TempFields({ temps, setPointTemp, disabled }) {
  return (
    <div className='my-3 flex flex-wrap gap-4'>
      {[0, 1].map(i => (
        <label key={i} className='flex items-center gap-2 text-sm'>
          <span>{i === 0 ? <Trans>Low-point temp</Trans> : <Trans>High-point temp</Trans>}</span>
          <input
            type='number'
            className='input input-bordered input-sm w-20'
            value={temps[i]}
            disabled={disabled}
            min='20'
            max='96'
            onChange={e => setPointTemp(i, Number(e.target.value))}
          />
          <span className='text-base-content/60'>°C</span>
        </label>
      ))}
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

export default function CustomSection({ custom, currentCoeffs }) {
  const { step, pointIndex, temps, grams, results, logs, saving, saved } = custom;
  const connected = machine.value?.connected;
  const pct = Math.min(100, Math.round((grams / CUSTOM_MEASURE_GRAMS) * 100));
  const targetTemp = temps[pointIndex];
  const curTemp = machine.value?.status?.currentTemperature;
  const tooHot = typeof curTemp === 'number' && curTemp > CUSTOM_MAX_TEMP_C;

  return (
    <div>
      {step === STEP.IDLE && (
        <>
          <Explanation />
          <div className='bg-base-200 rounded-md p-3 text-sm'>
            <strong>
              <Trans>Current coefficients:</Trans>
            </strong>{' '}
            <span className='font-mono'>{currentCoeffs || '—'}</span>
          </div>
          <TempFields temps={temps} setPointTemp={custom.setPointTemp} disabled={false} />
          <p className='text-base-content/60 text-xs'>
            <Trans>
              25 °C means "don't actively heat" — the machine runs at whatever it's warmed to. Raise
              a point to have the heater hold that temperature; keep it under ~95 °C on the wand.
            </Trans>
          </p>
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

      {(step === STEP.READY || step === STEP.PUMPING || step === STEP.MEASURING) && (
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

          {(step === STEP.PUMPING || step === STEP.MEASURING) && <LiveReadout />}

          {step === STEP.PUMPING && (
            <p className='text-base-content/70 text-sm'>
              <Trans>
                Pump running. Set your pressure and let it settle, then press Start measurement.
              </Trans>
            </p>
          )}

          {step === STEP.MEASURING && (
            <div className='mt-2'>
              <div className='bg-base-300 h-2 w-full overflow-hidden rounded'>
                <div className='bg-primary h-2' style={{ width: `${pct}%` }} />
              </div>
              <p className='text-base-content/60 mt-1 text-xs'>
                <Trans>
                  Measuring… {grams.toFixed(1)} / {CUSTOM_MEASURE_GRAMS} g
                </Trans>
              </p>
            </div>
          )}
        </div>
      )}

      {step === STEP.DONE && results && (
        <div className='border-base-300 rounded-md border p-3'>
          <div className='mb-2 font-semibold'>
            <Trans>Result</Trans>
          </div>
          <div className='grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-sm'>
            <div>
              <Trans>Low point</Trans>
            </div>
            <div>
              {results.low.pressure.toFixed(2)} bar → {results.low.flow.toFixed(3)} g/s
            </div>
            <div>
              <Trans>High point</Trans>
            </div>
            <div>
              {results.high.pressure.toFixed(2)} bar → {results.high.flow.toFixed(3)} g/s
            </div>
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
          <PrimaryButton onClick={custom.begin} disabled={!connected}>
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
            <SecondaryButton onClick={custom.stopCurrent}>
              <Trans>Stop</Trans>
            </SecondaryButton>
            <PrimaryButton onClick={custom.startMeasurement}>
              <Trans>Start measurement</Trans>
            </PrimaryButton>
          </>
        )}
        {step === STEP.MEASURING && (
          <PrimaryButton disabled>
            <FontAwesomeIcon icon={faSpinner} spin />
            <Trans>Measuring…</Trans>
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
