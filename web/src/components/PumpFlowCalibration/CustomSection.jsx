import { machine } from '../../services/ApiService.js';
import { Trans } from '@lingui/react/macro';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faSpinner } from '@fortawesome/free-solid-svg-icons/faSpinner';
import { PrimaryButton, SecondaryButton } from './Buttons.jsx';
import LogPanel from './LogPanel.jsx';
import { STEP } from './useCustomCalibration.js';
import { CUSTOM_MEASURE_GRAMS } from './constants.js';

function fmt(v, digits) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '—';
}

// Live system pressure / estimated flow / scale weight, read from the status
// signal (re-renders as telemetry arrives). Pressure is the system frame here
// because the run disables the offset.
function LiveReadout() {
  const s = machine.value?.status || {};
  return (
    <div className='bg-base-200 my-3 grid grid-cols-3 gap-2 rounded-md p-3 text-center'>
      <div>
        <div className='font-mono text-xl'>{fmt(s.currentPressure, 1)}</div>
        <div className='text-base-content/60 text-xs'>
          <Trans>bar (system)</Trans>
        </div>
      </div>
      <div>
        <div className='font-mono text-xl'>{fmt(s.currentFlow, 2)}</div>
        <div className='text-base-content/60 text-xs'>
          <Trans>g/s (est.)</Trans>
        </div>
      </div>
      <div>
        <div className='font-mono text-xl'>{fmt(s.currentWeight, 1)}</div>
        <div className='text-base-content/60 text-xs'>
          <Trans>g (scale)</Trans>
        </div>
      </div>
    </div>
  );
}

function Explanation() {
  return (
    <div className='text-base-content/70 mb-3 space-y-2 text-sm'>
      <p>
        <Trans>
          Custom pressures calibrates at two pressures you pick, instead of 1 and 9 bar. The pump
          runs at full power, and the pressure comes from however you choose to restrict the flow.
        </Trans>
      </p>
      <p>
        <Trans>
          <strong>Low point</strong> — with an empty group head (empty or naked portafilter), press
          Start pump and watch the pressure settle. When it is steady, press Start measurement; it
          records until about {CUSTOM_MEASURE_GRAMS} g reaches the scale, then stops the pump.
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

function PointBadge({ pointIndex }) {
  return (
    <div className='text-sm font-semibold'>
      {pointIndex === 0 ? <Trans>Point 1 — low pressure</Trans> : <Trans>Point 2 — high pressure</Trans>}
    </div>
  );
}

export default function CustomSection({ custom, currentCoeffs }) {
  const { step, pointIndex, points, grams, results, logs, saving, saved } = custom;
  const connected = machine.value?.connected;
  const pct = Math.min(100, Math.round((grams / CUSTOM_MEASURE_GRAMS) * 100));

  return (
    <div>
      {step === STEP.READY && points.length === 0 && <Explanation />}

      {(step === STEP.READY || step === STEP.PUMPING || step === STEP.MEASURING) && (
        <div className='border-base-300 rounded-md border p-3'>
          <PointBadge pointIndex={pointIndex} />

          {step === STEP.READY && (
            <p className='text-base-content/70 mt-1 text-sm'>
              {pointIndex === 0 ? (
                <Trans>Fit an empty group head, then press Start pump.</Trans>
              ) : (
                <Trans>Fit your restriction (basket or wand), then press Start pump.</Trans>
              )}
            </p>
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
        {step === STEP.READY && (
          <>
            <SecondaryButton onClick={custom.cancel}>
              <Trans>Cancel</Trans>
            </SecondaryButton>
            <PrimaryButton onClick={custom.startPump} disabled={!connected}>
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
          <>
            <SecondaryButton onClick={custom.cancel}>
              <Trans>Back</Trans>
            </SecondaryButton>
            <PrimaryButton onClick={custom.startPump}>
              <Trans>Retry</Trans>
            </PrimaryButton>
          </>
        )}
      </div>
    </div>
  );
}
