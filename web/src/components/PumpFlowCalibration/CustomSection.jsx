import { machine } from '../../services/ApiService.js';
import { Trans } from '@lingui/react/macro';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faSpinner } from '@fortawesome/free-solid-svg-icons/faSpinner';
import { faCheck } from '@fortawesome/free-solid-svg-icons/faCheck';
import { PrimaryButton, SecondaryButton } from './Buttons.jsx';
import LogPanel from './LogPanel.jsx';
import { STEP } from './useCustomCalibration.js';
import {
  CUSTOM_MAX_TEMP_C,
  CUSTOM_MEASURE_GRAMS_HIGH,
  CUSTOM_MEASURE_GRAMS_LOW,
  CUSTOM_TEMP_TOLERANCE_C,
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

// Two-gate readiness strip: tells the user exactly what's holding the pump — the scale not yet
// paired, or the temperature not yet reached — instead of a silent wait.
function ReadyRow({ ok, children }) {
  return (
    <div className='flex items-center gap-2'>
      {ok ? (
        <FontAwesomeIcon icon={faCheck} className='text-success' />
      ) : (
        <FontAwesomeIcon icon={faSpinner} spin className='text-base-content/50' />
      )}
      <span className={ok ? '' : 'text-base-content/70'}>{children}</span>
    </div>
  );
}

function ReadinessStrip({ targetTemp }) {
  const s = machine.value?.status || {};
  const scaleOk = Boolean(s.bluetoothConnected);
  const cur = s.currentTemperature;
  const tempOk = typeof cur === 'number' && cur >= targetTemp - CUSTOM_TEMP_TOLERANCE_C;
  return (
    <div className='bg-base-200 mb-3 space-y-1 rounded-md p-3 text-sm'>
      <ReadyRow ok={scaleOk}>
        {scaleOk ? <Trans>Scale — connected</Trans> : <Trans>Scale — waiting to pair</Trans>}
      </ReadyRow>
      <ReadyRow ok={tempOk}>
        {tempOk ? (
          <Trans>
            Temperature — at {fmt(cur, 0)} °C (set {targetTemp} °C)
          </Trans>
        ) : (
          <Trans>
            Temperature — heating {fmt(cur, 0)} → {targetTemp} °C
          </Trans>
        )}
      </ReadyRow>
    </div>
  );
}

function Explanation() {
  return (
    <div className='text-base-content/70 mb-3 space-y-2 text-sm'>
      <p>
        <Trans>
          Custom pressures calibrates at two pressures you pick, instead of 1 and 9 bar. The pump
          runs under pressure control at a ceiling (15 bar default), and the restriction you fit
          sets where it sits below that.
        </Trans>
      </p>
      <p>
        <Trans>
          Connect your Bluetooth scale and place it with a cup under the outlet before you start,
          and keep it connected through the run — the measurement reads the scale.
        </Trans>
      </p>
      <p>
        <Trans>
          <strong>Low point</strong> — with an empty group head (empty or naked portafilter), Start
          pump, set the pressure, press Measure, and it auto-captures (about{' '}
          {CUSTOM_MEASURE_GRAMS_LOW} g).
        </Trans>
      </p>
      <p>
        <Trans>
          <strong>High point</strong> — raise the pressure with a restriction (a pressurized basket,
          or throttle the steam wand), then do the same (about {CUSTOM_MEASURE_GRAMS_HIGH} g).
        </Trans>
      </p>
      <p>
        <Trans>
          The flow is fit from the shot log over the captured window. Your pressure offset is
          ignored automatically during each run.
        </Trans>
      </p>
    </div>
  );
}

// Per-point setup row: Measure / Keep / Enter manually, plus the Measurement Temp (when measuring),
// the stored point (when keeping), or pressure/flow inputs (when manual). Only editable in IDLE.
function PointConfig({ i, mode, canKeep, stored, temp, manual, onMode, onTemp, onManual }) {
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
        <label className='flex items-center gap-1'>
          <input
            type='radio'
            className='radio radio-sm radio-primary'
            name={`pt-mode-${i}`}
            checked={mode === 'manual'}
            onChange={() => onMode(i, 'manual')}
          />
          <Trans>Enter manually</Trans>
        </label>
        {mode === 'measure' && (
          <label className='ml-auto flex items-center gap-2'>
            <span className='text-base-content/70'>
              <Trans>Measurement Temp</Trans>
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
      {mode === 'manual' && (
        <div className='mt-2 flex flex-wrap items-center gap-3 text-sm'>
          <label className='flex items-center gap-2'>
            <span className='text-base-content/70'>
              <Trans>Pressure</Trans>
            </span>
            <input
              type='number'
              step='0.001'
              className='input input-bordered input-sm w-24'
              value={manual.pressure}
              onChange={e => onManual(i, 'pressure', e.target.value)}
            />
            <span className='text-base-content/60'>bar</span>
          </label>
          <label className='flex items-center gap-2'>
            <span className='text-base-content/70'>
              <Trans>Flow</Trans>
            </span>
            <input
              type='number'
              step='0.001'
              className='input input-bordered input-sm w-24'
              value={manual.flow}
              onChange={e => onManual(i, 'flow', e.target.value)}
            />
            <span className='text-base-content/60'>g/s</span>
          </label>
        </div>
      )}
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

function PointResult({ label, point }) {
  return (
    <>
      <div>{label}</div>
      <div>
        {point.pressure.toFixed(2)} bar → {point.flow.toFixed(3)} g/s{point.kept ? ' ' : ''}
        {point.kept ? <Trans>(kept)</Trans> : null}
        {point.manual ? <Trans>(entered)</Trans> : null}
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
    manualPoints,
    canKeep,
    stored,
    grams,
    measuring,
    measureTarget,
    results,
    logs,
    saving,
    saved,
    canBegin,
    beginBlockReason,
  } = custom;
  const connected = machine.value?.connected;
  const pct = Math.min(100, Math.round((grams / measureTarget) * 100));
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
          {[0, 1].map(i => (
            <PointConfig
              key={i}
              i={i}
              mode={pointModes[i]}
              canKeep={canKeep[i]}
              stored={stored}
              temp={temps[i]}
              manual={manualPoints[i]}
              onMode={custom.setPointMode}
              onTemp={custom.setPointTemp}
              onManual={custom.setPointManual}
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
                Pump running. Set your pressure and let it steady, then press Measure to capture the
                window.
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
          <PrimaryButton onClick={custom.begin} disabled={!connected || !canBegin}>
            <Trans>Begin</Trans>
          </PrimaryButton>
        )}
        {step === STEP.WAIT_SCALE && (
          <>
            <SecondaryButton onClick={custom.cancel}>
              <Trans>Cancel</Trans>
            </SecondaryButton>
            <PrimaryButton disabled>
              <FontAwesomeIcon icon={faSpinner} spin />
              <Trans>Waiting for scale…</Trans>
            </PrimaryButton>
          </>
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
        {step === STEP.PUMPING && !measuring && (
          <>
            <SecondaryButton onClick={custom.cancel}>
              <Trans>Cancel</Trans>
            </SecondaryButton>
            <PrimaryButton onClick={custom.measure}>
              <Trans>Measure</Trans>
            </PrimaryButton>
          </>
        )}
        {step === STEP.PUMPING && measuring && (
          <>
            <SecondaryButton onClick={custom.cancel}>
              <Trans>Cancel</Trans>
            </SecondaryButton>
            <PrimaryButton onClick={custom.stopAndCapture}>
              <Trans>Stop now</Trans>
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
