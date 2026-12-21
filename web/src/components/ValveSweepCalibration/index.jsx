import { computed } from '@preact/signals';
import { Trans, useLingui } from '@lingui/react/macro';
import { machine } from '../../services/ApiService.js';
import LogPanel from '../PumpFlowCalibration/LogPanel.jsx';
import { SWEEP_STEP } from './constants.js';
import { useValveSweepCalibration } from './useValveSweepCalibration.js';
import { valveCurveAt } from '../../utils/valveCurve.js';
import { SWEEP_PHASE } from '../../utils/valveSweepRun.js';

const connected = computed(() => machine.value.connected);

function Progress({ active }) {
  if (!active) return null;
  const bar = active.target.toFixed(1);
  return (
    <div className='bg-base-200 mt-3 rounded-lg p-3 text-sm'>
      <div className='font-medium'>
        <Trans>Step {bar} bar</Trans>
      </div>
      <div className='mt-1 opacity-70'>
        {active.phase === SWEEP_PHASE.SETTLING && <Trans>Letting the pressure settle...</Trans>}
        {active.phase === SWEEP_PHASE.PROBING && (
          <Trans>Checking whether the valve passes anything...</Trans>
        )}
        {active.phase === SWEEP_PHASE.MEASURING && (
          <Trans>
            Measuring: {active.grams.toFixed(1)} g in {active.seconds.toFixed(0)} s
          </Trans>
        )}
      </div>
    </div>
  );
}

function StepsTable({ steps, onDrop, canDrop }) {
  const { t } = useLingui();
  if (steps.length === 0) return null;
  return (
    <div className='mt-3 overflow-x-auto'>
      <table className='table-xs table'>
        <thead>
          <tr>
            <th>
              <Trans>Target</Trans>
            </th>
            <th>
              <Trans>Pressure</Trans>
            </th>
            <th>
              <Trans>Flow</Trans>
            </th>
            <th>
              <Trans>Temp</Trans>
            </th>
            <th>
              <Trans>Duty</Trans>
            </th>
            <th />
          </tr>
        </thead>
        <tbody>
          {steps.map(s => (
            <tr key={s.target} className={s.stored ? '' : 'opacity-50'}>
              <td>{s.target.toFixed(1)}</td>
              <td>
                {s.dry ? <Trans>no flow</Trans> : `${s.pressure.toFixed(2)} bar`}
                {s.pinned && (
                  <span className='badge badge-xs badge-neutral ml-1'>
                    <Trans>cap</Trans>
                  </span>
                )}
              </td>
              <td>{s.dry ? '—' : `${s.flow.toFixed(3)} g/s`}</td>
              <td>{Number.isFinite(s.temperature) ? `${s.temperature.toFixed(1)} °C` : '—'}</td>
              <td>{Number.isFinite(s.dutyRatio) ? `${(s.dutyRatio * 100).toFixed(0)}%` : '—'}</td>
              <td>
                {s.stored && !s.steady && (
                  <span className='text-warning' title={t`Flow drifted across the window`}>
                    <Trans>unsteady</Trans>
                  </span>
                )}
                {s.stored && canDrop && (
                  <button
                    type='button'
                    className='btn btn-ghost btn-xs'
                    onClick={() => onDrop(s.target)}
                  >
                    <Trans>Drop</Trans>
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CurveSummary({ curve, problem }) {
  if (problem) {
    return (
      <div className='text-error mt-3 text-sm'>
        <Trans>
          Not enough usable points yet to make a curve. Drop any bad step and run the sweep again.
        </Trans>
      </div>
    );
  }
  const cap = curve[curve.length - 1];
  const sample = [1.0, 1.5, 2.0].filter(q => q < cap.flow);
  return (
    <div className='mt-3 text-sm'>
      <Trans>
        {curve.length} points, capped at {cap.drop.toFixed(2)} bar from {cap.flow.toFixed(2)} g/s.
      </Trans>
      {sample.length > 0 && (
        <div className='mt-1 text-xs opacity-70'>
          <Trans>Offset this would apply:</Trans>{' '}
          {sample
            .map(q => `${q.toFixed(1)} g/s → ${valveCurveAt(curve, q).toFixed(2)} bar`)
            .join(', ')}
        </div>
      )}
    </div>
  );
}

export default function ValveSweepCalibration({ currentCoeffs, onApplied }) {
  const { t } = useLingui();
  const cal = useValveSweepCalibration({ currentCoeffs, onApplied });
  const idle = cal.step === SWEEP_STEP.IDLE;
  const running =
    cal.step === SWEEP_STEP.WAIT_SCALE ||
    cal.step === SWEEP_STEP.HEATING ||
    cal.step === SWEEP_STEP.SWEEPING;

  return (
    <div className='p-4'>
      {idle && (
        <>
          <p className='text-sm opacity-80'>
            <Trans>
              Measures the mushroom valve&apos;s drop against flow automatically, and writes the
              result as the multipoint curve the pressure offset uses. The target pressure is
              stepped up in 0.5 bar increments; steps below the valve&apos;s cracking pressure pass
              no water and are skipped, and the sweep stops at the step where the pump pins at 100%
              — that step is the cap.
            </Trans>
          </p>
          <p className='mt-2 text-sm opacity-80'>
            <Trans>
              Take the portafilter out, put a cup on your Bluetooth scale under the group, and keep
              the scale connected. The pump stops between steps, so you can empty the cup then — a
              full sweep puts roughly 250–300 mL through the group.
            </Trans>
          </p>
          <div className='mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2'>
            <label className='form-control'>
              <span className='label-text text-xs'>
                <Trans>Brew temperature (°C)</Trans>
              </span>
              <input
                type='number'
                step='1'
                className='input input-sm'
                value={cal.temp}
                onChange={e => cal.setTemp(Number.parseFloat(e.currentTarget.value))}
              />
            </label>
            <label className='form-control'>
              <span className='label-text text-xs'>
                <Trans>Start pressure (bar)</Trans>
              </span>
              <input
                type='number'
                step='0.5'
                className='input input-sm'
                value={cal.startBar}
                onChange={e => cal.setStartBar(Number.parseFloat(e.currentTarget.value))}
              />
              <span className='label-text-alt mt-1 text-xs opacity-60'>
                <Trans>
                  Raise this to skip the dry steps below where your valve cracks open — each one
                  still costs a short run.
                </Trans>
              </span>
            </label>
          </div>
        </>
      )}

      {cal.step === SWEEP_STEP.WAIT_SCALE && (
        <p className='text-sm'>
          <Trans>Waiting for the scale...</Trans>
        </p>
      )}
      {cal.step === SWEEP_STEP.HEATING && (
        <p className='text-sm'>
          <Trans>Heating to the measurement temperature...</Trans>
        </p>
      )}

      {cal.step === SWEEP_STEP.ERROR && cal.errorRedoable && cal.steps.some(s => s.stored) && (
        <p className='mt-3 text-sm'>
          <Trans>
            The steps below were measured before this went wrong and are still held — redo the
            failed step to carry on from it, or keep what you have.
          </Trans>
        </p>
      )}

      <Progress active={cal.active} />
      <StepsTable
        steps={cal.steps}
        onDrop={cal.dropStep}
        canDrop={cal.step === SWEEP_STEP.REVIEW}
      />
      {cal.step === SWEEP_STEP.REVIEW && (
        <CurveSummary curve={cal.curve} problem={cal.curveProblem} />
      )}
      {cal.logs.length > 0 && <LogPanel logs={cal.logs} />}

      <div className='mt-4 flex flex-wrap gap-2'>
        {idle && (
          <button
            type='button'
            className='btn btn-primary btn-sm'
            disabled={!connected.value}
            onClick={cal.begin}
          >
            <Trans>Start sweep</Trans>
          </button>
        )}
        {running && (
          <button type='button' className='btn btn-sm' onClick={cal.cancel}>
            <Trans>Stop</Trans>
          </button>
        )}
        {cal.canFinishCalc && (
          <button type='button' className='btn btn-sm' onClick={cal.finishCalculation}>
            <Trans>Finish Calculation</Trans>
          </button>
        )}
        {cal.step === SWEEP_STEP.ERROR && cal.errorRedoable && (
          <button type='button' className='btn btn-primary btn-sm' onClick={cal.redoFromFailedStep}>
            <Trans>Redo {cal.failedTarget?.toFixed(1)} bar and continue</Trans>
          </button>
        )}
        {cal.step === SWEEP_STEP.ERROR && cal.errorRedoable && !cal.curveProblem && (
          <button type='button' className='btn btn-sm' onClick={cal.finishWithMeasured}>
            <Trans>Keep the {cal.curve.length} steps measured so far</Trans>
          </button>
        )}
        {cal.step === SWEEP_STEP.REVIEW && !cal.saved && (
          <button
            type='button'
            className='btn btn-primary btn-sm'
            disabled={!!cal.curveProblem || cal.saving}
            onClick={cal.apply}
            title={cal.curveProblem ? t`The measured points do not make a usable curve` : undefined}
          >
            {cal.saving ? <Trans>Saving...</Trans> : <Trans>Save curve</Trans>}
          </button>
        )}
        {(cal.step === SWEEP_STEP.REVIEW || cal.step === SWEEP_STEP.ERROR) && (
          <button type='button' className='btn btn-ghost btn-sm' onClick={cal.reset}>
            {cal.step === SWEEP_STEP.ERROR && cal.errorRedoable ? (
              <Trans>Start over</Trans>
            ) : (
              <Trans>Close</Trans>
            )}
          </button>
        )}
      </div>

      {cal.saved && (
        <p className='text-success mt-2 text-sm'>
          <Trans>Curve saved and the offset switched to the multipoint model.</Trans>
        </p>
      )}
    </div>
  );
}
