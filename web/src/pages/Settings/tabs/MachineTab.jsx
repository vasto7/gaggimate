import { isProfileFieldLocked } from '../../../utils/machineProfiles.js';
import { PhysicalButtonsSection } from './PhysicalButtonsSection.jsx';
import { MachineProfileControl } from '../../../components/MachineProfileControl.jsx';
import { MachineProfileFields } from '../../../components/MachineProfileFields.jsx';
import { useCallback, useContext, useEffect, useRef, useState } from 'preact/hooks';
import { computed } from '@preact/signals';
import { Trans, useLingui } from '@lingui/react/macro';
import { ApiServiceContext, machine } from '../../../services/ApiService.js';
import Section from '../../../components/Card.jsx';
import { HeaterCoordinationSection } from './HeaterCoordinationSection.jsx';
import { Tooltip } from '../../../components/Tooltip.jsx';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCrosshairs } from '@fortawesome/free-solid-svg-icons/faCrosshairs';
import { faWeightScale } from '@fortawesome/free-solid-svg-icons/faWeightScale';
import {
  InputGroupField,
  SettingsFormField,
  ToggleField,
} from '../../../components/SettingsFormField.jsx';
import { CleaningSection } from './CleaningSection.jsx';
import { validateTankCalibration } from '../../../utils/waterLevel.js';
import { fitTwoPointCoeffs } from '../../../utils/pumpFlowCalibration.js';
import {
  parseValveCurve,
  valveCurveError,
  valveCurveAt,
  segmentOutliers,
  twoPointFromCurve,
} from '../../../utils/valveCurve.js';

const gearpumpAddon = computed(() => machine.value.capabilities.gearpumpAddon);
const ledControl = computed(() => machine.value.capabilities.ledControl);
const pressureAvailable = computed(() => machine.value.capabilities.pressure);
const tofDistance = computed(() => machine.value.status.tofDistance);
const hardwareScaleAvailable = computed(() => !!machine.value.capabilities.hardwareScale);
const status = computed(() => machine.value.status);

// Plausibility band for the mushroom-valve slope, bar per g/s. Mirrors VALVE_CAL_MIN_SLOPE /
// VALVE_CAL_MAX_SLOPE in src/display/core/constants.h — keep the two in step.
//
// Rounded to 32-bit, because the firmware's constants are floats and 0.3 is not exactly
// representable: compared in double precision, ordinary two-decimal entries land on the other
// side of the bound from where the machine puts them. 5.00/1.00 to 5.30/2.00 is accepted by the
// firmware and would be rejected here; 5.00/1.10 to 5.33/2.20 is the reverse.
const VALVE_CAL_MIN_SLOPE = Math.fround(0.3);
const VALVE_CAL_MAX_SLOPE = Math.fround(2.0);

// The settings are stored and used as 32-bit floats, so every step below rounds the way the
// firmware's arithmetic does. Without this the page can reach a different verdict from
// valveOffsetAt on the very same numbers.
const f32 = Math.fround;

// Two measured (pressure, flow) points define the valve's drop-vs-flow line, and a third measured
// at 100% pump duty caps it. Returns an error code instead of a line whenever the set cannot
// describe a valve. The codes are turned into text by ValveCalibrationError, so this stays a pure
// function and every user-visible string sits inside a component where the translation macros
// apply.
//
// Most of these conditions are also the ones valveOffsetAt falls back to the fixed offset on, but
// not all of them: it is never handed fMax, which exists only to place the cap in the preview. An
// error that concerns fMax alone is therefore marked previewOnly, because the firmware will go on
// using the fitted line regardless. Saying otherwise would tell the user the opposite of what the
// machine does.
function valveLine(formData) {
  const p1 = f32(Number.parseFloat(formData.valveCalP1));
  const f1 = f32(Number.parseFloat(formData.valveCalF1));
  const p2 = f32(Number.parseFloat(formData.valveCalP2));
  const f2 = f32(Number.parseFloat(formData.valveCalF2));
  const pMax = f32(Number.parseFloat(formData.valveCalPMax));
  const fMax = f32(Number.parseFloat(formData.valveCalFMax));
  if (![p1, f1, p2, f2].every(Number.isFinite)) {
    return { error: 'points-incomplete' };
  }
  // Zero is the uncalibrated default for the flows, not a measurement. A valve passes nothing
  // only at or below its cracking pressure, so a zero here means point 1 was taken too low —
  // and left unchecked it would fit a line off an unset field.
  if (p1 <= 0) return { error: 'first-pressure-missing' };
  if (f1 <= 0) return { error: 'first-flow-missing' };
  if (p2 <= p1) return { error: 'pressure-order' };
  if (f2 <= f1) return { error: 'flow-order' };
  const slope = f32(f32(p2 - p1) / f32(f2 - f1));
  if (slope < VALVE_CAL_MIN_SLOPE || slope > VALVE_CAL_MAX_SLOPE) {
    return { error: 'slope-implausible', slope };
  }
  // The ceiling is required: without it the line is unbounded and the model would ask for more
  // drop than the machine can produce.
  if (!Number.isFinite(pMax) || !Number.isFinite(fMax) || pMax <= 0 || fMax <= 0) {
    // Everything the firmware checks may still be present here: only the ceiling's flow is
    // missing, and that figure never reaches it.
    return { error: 'max-incomplete', previewOnly: Number.isFinite(pMax) && pMax > p2 };
  }
  // A ceiling at or below point 2 would clip a pressure the user measured.
  if (pMax <= p2) return { error: 'max-pressure-order' };
  if (fMax <= f2) return { error: 'max-flow-order', previewOnly: true };
  const intercept = f32(p1 - f32(slope * f1));
  return {
    slope,
    intercept,
    pMax,
    at: q => Math.max(0, Math.min(pMax, f32(intercept + f32(slope * Math.max(0, q))))),
  };
}

function ValveCalibrationError({ error, slope }) {
  switch (error) {
    case 'first-pressure-missing':
      return (
        <Trans>
          Point 1 pressure must be above zero — take it comfortably above where your valve cracks
          open.
        </Trans>
      );
    case 'first-flow-missing':
      return (
        <Trans>
          Point 1 flow must be above zero. If nothing flowed there, your valve cracks open above
          that pressure — take point 1 higher.
        </Trans>
      );
    case 'pressure-order':
      return <Trans>The second pressure must be higher than the first.</Trans>;
    case 'flow-order':
      return <Trans>The second flow must be higher than the first.</Trans>;
    case 'slope-implausible': {
      const slopeText = slope.toFixed(2);
      const lo = VALVE_CAL_MIN_SLOPE.toFixed(1);
      const hi = VALVE_CAL_MAX_SLOPE.toFixed(1);
      return (
        <Trans>
          That works out to {slopeText} bar per g/s. A mushroom valve&apos;s drop usually rises
          between {lo} and {hi} bar per g/s, so one of the two flow readings is probably off.
        </Trans>
      );
    }
    case 'max-incomplete':
      return <Trans>Enter the pressure and flow measured at 100% pump.</Trans>;
    case 'max-pressure-order':
      return <Trans>100% pump pressure must be higher than point 2.</Trans>;
    case 'max-flow-order':
      return <Trans>100% pump flow must be higher than point 2.</Trans>;
    default:
      return <Trans>Enter a pressure and a flow for both calibration points.</Trans>;
  }
}

function ValveCalibrationPreview({ line }) {
  const at1 = line.at(1).toFixed(2);
  const at2 = line.at(2).toFixed(2);
  const slopeText = line.slope.toFixed(3);
  const capBar = line.pMax.toFixed(2);
  const capFlow = ((line.pMax - line.intercept) / line.slope).toFixed(1);
  return (
    <div className='mt-2 text-xs opacity-70'>
      <Trans>
        Offset {at1} bar at 1 g/s, {at2} bar at 2 g/s
        <span className='opacity-60'> ({slopeText} bar per g/s)</span>, capped at {capBar} bar above{' '}
        {capFlow} g/s
      </Trans>
    </div>
  );
}

function ValveCalibrationFields({ formData, onChange, setField }) {
  const { t } = useLingui();
  const line = valveLine(formData);
  return (
    <div className='border-base-content/10 mt-2 rounded-lg border p-3'>
      <p className='mb-3 text-xs opacity-70'>
        <Trans>
          Before measuring, untick Vary offset with flow, set Pressure Offset to 0, and save —
          otherwise the machine keeps applying the offset it already has and the reading is not the
          valve&apos;s own drop. Take every measurement with no puck in the portafilter, then turn
          the mode back on once the numbers are in.
        </Trans>
      </p>
      <p className='mb-3 text-xs opacity-70'>
        <Trans>
          Hold a target pressure long enough to read a steady flow in g/s, then repeat about a bar
          higher. Record the pressure the machine actually holds, not the target you set. Keep the
          two points well apart — the span is what makes the slope trustworthy. If nothing flows at
          the lower value, your valve cracks above it.
        </Trans>
      </p>
      {[1, 2].map(n => (
        <div key={n} className='mb-2 grid grid-cols-1 gap-2 sm:grid-cols-3'>
          <InputGroupField
            label={t`Point ${n} pressure`}
            htmlFor={`valveCalP${n}`}
            unit='bar'
            noMargin
          >
            <input
              id={`valveCalP${n}`}
              name={`valveCalP${n}`}
              type='number'
              step='0.001'
              className='grow'
              value={formData[`valveCalP${n}`]}
              onChange={onChange(`valveCalP${n}`)}
            />
          </InputGroupField>
          <InputGroupField
            label={t`Point ${n} flow`}
            htmlFor={`valveCalF${n}`}
            unit='g/s'
            unitAriaLabel={t`grams per second`}
            noMargin
          >
            <input
              id={`valveCalF${n}`}
              name={`valveCalF${n}`}
              type='number'
              step='0.001'
              className='grow'
              value={formData[`valveCalF${n}`]}
              onChange={onChange(`valveCalF${n}`)}
            />
          </InputGroupField>
          <InputGroupField
            label={t`Point ${n} temperature`}
            htmlFor={`valveCalT${n}`}
            unit='°C'
            noMargin
          >
            <input
              id={`valveCalT${n}`}
              name={`valveCalT${n}`}
              type='number'
              step='0.001'
              className='grow'
              value={formData[`valveCalT${n}`]}
              onChange={onChange(`valveCalT${n}`)}
            />
          </InputGroupField>
        </div>
      ))}
      <p className='mt-3 mb-2 text-xs opacity-70'>
        <Trans>
          Finally, run the pump at 100% and record the stable pressure and flow. That is the highest
          drop this machine can produce, and the offset is capped there. If the pressure is not
          above Point 2, Point 2 was never actually reached — redo it lower.
        </Trans>
      </p>
      <div className='mb-2 grid grid-cols-1 gap-2 sm:grid-cols-3'>
        <InputGroupField
          label={t`Pressure at 100% pump`}
          htmlFor='valveCalPMax'
          unit='bar'
          noMargin
        >
          <input
            id='valveCalPMax'
            name='valveCalPMax'
            type='number'
            step='0.001'
            className='grow'
            value={formData.valveCalPMax}
            onChange={onChange('valveCalPMax')}
          />
        </InputGroupField>
        <InputGroupField
          label={t`Flow at 100% pump`}
          htmlFor='valveCalFMax'
          unit='g/s'
          unitAriaLabel={t`grams per second`}
          noMargin
        >
          <input
            id='valveCalFMax'
            name='valveCalFMax'
            type='number'
            step='0.001'
            className='grow'
            value={formData.valveCalFMax}
            onChange={onChange('valveCalFMax')}
          />
        </InputGroupField>
        <InputGroupField
          label={t`Temperature at 100% pump`}
          htmlFor='valveCalTMax'
          unit='°C'
          noMargin
        >
          <input
            id='valveCalTMax'
            name='valveCalTMax'
            type='number'
            step='0.001'
            className='grow'
            value={formData.valveCalTMax}
            onChange={onChange('valveCalTMax')}
          />
        </InputGroupField>
      </div>
      {line.error ? (
        <div className='mt-2 text-xs'>
          <div className='text-error'>
            <ValveCalibrationError error={line.error} slope={line.slope} />
          </div>
          {/* Conditional on saving, because formData is what is being edited rather than what the
              firmware holds, and split on previewOnly, because an fMax the firmware never reads
              must not be reported as something that disables the model. */}
          <div className='mt-1 opacity-70'>
            {line.previewOnly ? (
              <Trans>
                The machine does not read this figure — it only places the cap in the preview. Save
                this and the fitted line will still be used.
              </Trans>
            ) : (
              <Trans>
                Save this and the machine will use the fixed Pressure Offset above, not a
                flow-derived one.
              </Trans>
            )}
          </div>
        </div>
      ) : (
        <ValveCalibrationPreview line={line} />
      )}
      <TwoPointFromSweep formData={formData} setField={setField} />
    </div>
  );
}

// --- multi-point (piecewise) valve model -------------------------------------------------------

// The curve is held in the form as the single CSV string the firmware stores, but it is edited as
// a grid, so the cells keep their raw text while they are being typed: re-formatting on every
// keystroke would fight the user (typing "5." would become "5.000"). The CSV pushed back is built
// from that raw text, and the firmware rounds it on save.
const CURVE_FIELDS = [
  { key: 'drop', unit: 'bar' },
  { key: 'flow', unit: 'g/s' },
  { key: 'temp', unit: '°C' },
];

function rowsFromCsv(csv) {
  const parsed = parseValveCurve(csv);
  if (!parsed) {
    // Nothing on record: offer two points and a cap, the smallest useful curve.
    return [emptyCurveRow(), emptyCurveRow(), emptyCurveRow()];
  }
  return parsed.map(p => ({
    drop: String(p.drop),
    flow: String(p.flow),
    temp: Number.isFinite(p.temp) ? String(p.temp) : '',
  }));
}

function emptyCurveRow() {
  return { drop: '', flow: '', temp: '' };
}

function csvFromRows(rows) {
  return rows
    .map(r => (r.temp === '' ? `${r.drop},${r.flow}` : `${r.drop},${r.flow},${r.temp}`))
    .join(';');
}

function ValveCurveError({ error }) {
  switch (error.error) {
    case 'too-few-points':
      return <Trans>A curve needs at least two points plus the 100% pump point.</Trans>;
    case 'too-many-points':
      return <Trans>Too many points for the model to hold.</Trans>;
    case 'point-incomplete':
      return <Trans>Point {error.index + 1} is missing a pressure or a flow.</Trans>;
    case 'point-out-of-range':
      return <Trans>Point {error.index + 1} is outside any plausible valve reading.</Trans>;
    case 'first-flow-missing':
      return (
        <Trans>
          The first point&apos;s flow must be above zero. If nothing flowed there, the valve cracks
          open above that pressure — drop that point.
        </Trans>
      );
    case 'first-drop-missing':
      return <Trans>The first point&apos;s pressure must be above zero.</Trans>;
    case 'flow-order':
      return (
        <Trans>
          Flow must rise from point to point. Point {error.index + 1} is not above the one before
          it.
        </Trans>
      );
    case 'drop-order':
      return (
        <Trans>
          Pressure must not fall as flow rises. Point {error.index + 1} is below the one before it.
        </Trans>
      );
    case 'chord-implausible':
      return (
        <Trans>
          Across the whole curve the pressure rises {error.chord.toFixed(2)} bar per g/s, which is
          not a valve. Check the points.
        </Trans>
      );
    default:
      return <Trans>This curve cannot be used.</Trans>;
  }
}

function ValveCurvePreview({ points }) {
  const cap = points[points.length - 1];
  const sample = [0.5, 1.0, 1.5, 2.0, 2.5].filter(q => q < cap.flow);
  return (
    <div className='mt-2 text-xs opacity-70'>
      <Trans>
        {points.length} points, flat below {points[0].flow.toFixed(2)} g/s and capped at{' '}
        {cap.drop.toFixed(2)} bar from {cap.flow.toFixed(2)} g/s.
      </Trans>
      {sample.length > 0 && (
        <div className='mt-1'>
          <Trans>Offset applied:</Trans>{' '}
          {sample.map(q => `${q.toFixed(1)} g/s → ${valveCurveAt(points, q).toFixed(2)} bar`).join(', ')}
        </div>
      )}
    </div>
  );
}

// A segment whose slope is far out of line with its neighbours is usually a noisy measurement
// rather than the valve. It is advisory only: each point is load-bearing for the two segments it
// joins, so it is worth seeing, but an unusual segment can be real and must not block a save.
function ValveCurveOutliers({ points }) {
  const flagged = segmentOutliers(points);
  if (flagged.length === 0) return null;
  return (
    <div className='text-warning mt-2 text-xs'>
      <Trans>
        Check the measurement at{' '}
        {flagged.map(f => `point ${f.index + 1}`).join(', ')} — that segment is well out of line
        with the rest of the curve.
      </Trans>
    </div>
  );
}

function ValveCurveFields({ formData, setField }) {
  const { t } = useLingui();
  const stored = formData.valveCurve ?? '';
  const [rows, setRows] = useState(() => rowsFromCsv(stored));
  // What we last wrote into the form. Anything else arriving in valveCurve came from outside
  // this grid — a calibration run, or settings reloaded — so the grid resyncs to it.
  const pushed = useRef(stored);
  useEffect(() => {
    if (stored !== pushed.current) {
      setRows(rowsFromCsv(stored));
      pushed.current = stored;
    }
  }, [stored]);

  const push = next => {
    setRows(next);
    const csv = csvFromRows(next);
    pushed.current = csv;
    setField('valveCurve', csv);
  };
  const setCell = (i, key, value) => push(rows.map((r, n) => (n === i ? { ...r, [key]: value } : r)));
  const addPoint = () => push([...rows, emptyCurveRow()]);
  const removePoint = () => (rows.length > 2 ? push(rows.slice(0, -1)) : undefined);

  const points = parseValveCurve(csvFromRows(rows));
  const problem = points ? valveCurveError(points) : { error: 'point-incomplete', index: 0 };

  const label = { drop: t`Pressure`, flow: t`Flow`, temp: t`Temperature` };

  return (
    <div className='border-base-content/10 mt-2 rounded-lg border p-3'>
      <p className='mb-3 text-xs opacity-70'>
        <Trans>
          The measured drop-vs-flow curve. Run Mushroom Valve Calibration under Calibration to fill
          this automatically, or type points in by hand, lowest flow first. The last column is the
          reading with the pump pinned at 100% — the most drop the valve can produce, and where the
          offset is capped.
        </Trans>
      </p>
      <div className='overflow-x-auto'>
        <table className='table-xs table'>
          <thead>
            <tr>
              <th />
              {rows.map((_, i) => (
                <th key={i} className='text-center font-normal'>
                  {i === rows.length - 1 ? <Trans>100% Pump</Trans> : `P${i + 1}`}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {CURVE_FIELDS.map(f => (
              <tr key={f.key}>
                <th className='text-xs font-normal whitespace-nowrap'>
                  {label[f.key]} <span className='opacity-60'>({f.unit})</span>
                </th>
                {rows.map((r, i) => (
                  <td key={i}>
                    <input
                      type='number'
                      step='0.001'
                      aria-label={`${label[f.key]} ${i === rows.length - 1 ? t`100% Pump` : `P${i + 1}`}`}
                      className='input input-xs w-20'
                      value={r[f.key]}
                      onChange={e => setCell(i, f.key, e.currentTarget.value)}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className='mt-2 flex gap-2'>
        <button type='button' className='btn btn-xs' onClick={addPoint}>
          <Trans>Add point</Trans>
        </button>
        <button
          type='button'
          className='btn btn-xs'
          onClick={removePoint}
          disabled={rows.length <= 2}
        >
          <Trans>Remove last</Trans>
        </button>
      </div>
      {problem ? (
        <div className='mt-2 text-xs'>
          <div className='text-error'>
            <ValveCurveError error={problem} />
          </div>
          <div className='mt-1 opacity-70'>
            <Trans>
              Save this and the machine will use the fixed Pressure Offset above, not the curve.
            </Trans>
          </div>
        </div>
      ) : (
        <>
          <ValveCurvePreview points={points} />
          <ValveCurveOutliers points={points} />
        </>
      )}
    </div>
  );
}

// Which model the offset follows. Both keep their own numbers, so switching back and forth never
// loses a calibration, and the sweep always fills the multipoint curve whichever is selected.
function ValveModelSelector({ formData, setField }) {
  const multipoint = !!formData.pressureOffsetMultipoint;
  return (
    <div className='mt-2 flex flex-col gap-1'>
      <label className='flex cursor-pointer items-center gap-2 text-sm'>
        <input
          type='radio'
          name='valveModel'
          className='radio radio-xs'
          checked={!multipoint}
          onChange={() => setField('pressureOffsetMultipoint', false)}
        />
        <Trans>Two point calibration</Trans>
      </label>
      <label className='flex cursor-pointer items-center gap-2 text-sm'>
        <input
          type='radio'
          name='valveModel'
          className='radio radio-xs'
          checked={multipoint}
          onChange={() => setField('pressureOffsetMultipoint', true)}
        />
        <Trans>Multipoint calibration</Trans>
      </label>
    </div>
  );
}

// The two-point line distilled from the swept curve: nearest 1 g/s and nearest 2 g/s, plus the
// cap. Those bracket the 0.5-2.0 g/s band a shot lives in, which is where the line has to be
// right; a chord fitted wider than the shot uses comes out too shallow.
//
// Filling is automatic only when the two-point fields are empty - there is nothing to lose then.
// Once they hold numbers it takes the button, so a sweep can never silently overwrite something
// typed by hand. Same reasoning as Recalculate coefficients on the pump-cal points.
function TwoPointFromSweep({ formData, setField }) {
  const points = parseValveCurve(formData.valveCurve ?? '');
  const usable = points && valveCurveError(points) === null ? twoPointFromCurve(points) : null;
  const filledOnce = useRef(false);

  const fields = useCallback(
    pick => ({
      valveCalP1: pick.p1.drop.toFixed(3),
      valveCalF1: pick.p1.flow.toFixed(3),
      valveCalT1: Number.isFinite(pick.p1.temp) ? pick.p1.temp.toFixed(3) : '0.000',
      valveCalP2: pick.p2.drop.toFixed(3),
      valveCalF2: pick.p2.flow.toFixed(3),
      valveCalT2: Number.isFinite(pick.p2.temp) ? pick.p2.temp.toFixed(3) : '0.000',
      valveCalPMax: pick.cap.drop.toFixed(3),
      valveCalFMax: pick.cap.flow.toFixed(3),
      valveCalTMax: Number.isFinite(pick.cap.temp) ? pick.cap.temp.toFixed(3) : '0.000',
    }),
    [],
  );

  const apply = useCallback(() => {
    if (!usable) return;
    const next = fields(usable);
    for (const [key, value] of Object.entries(next)) setField(key, value);
  }, [usable, fields, setField]);

  const blank = ['valveCalP1', 'valveCalF1', 'valveCalP2', 'valveCalF2'].every(k => {
    const v = Number.parseFloat(formData[k]);
    return !Number.isFinite(v) || v === 0;
  });

  useEffect(() => {
    if (usable && blank && !filledOnce.current) {
      filledOnce.current = true;
      apply();
    }
  }, [usable, blank, apply]);

  if (!usable) return null;

  const current = fields(usable);
  const matches = Object.entries(current).every(([key, value]) => {
    const a = Number.parseFloat(formData[key]);
    const b = Number.parseFloat(value);
    return Number.isFinite(a) && Number.isFinite(b) ? Math.abs(a - b) < 0.0005 : true;
  });

  return (
    <div className='mt-2 text-xs'>
      {matches ? (
        <span className='opacity-70'>
          <Trans>These two points were taken from the measured curve.</Trans>
        </span>
      ) : (
        <div className='flex flex-wrap items-center gap-2'>
          <span className='opacity-70'>
            <Trans>
              These points differ from the measured curve. The curve is still on record and is used
              if you switch to Multipoint.
            </Trans>
          </span>
          <button type='button' className='btn btn-xs' onClick={apply}>
            <Trans>Fill from sweep</Trans>
          </button>
        </div>
      )}
    </div>
  );
}

// The two measured (pressure, flow) points + temperatures behind the pump-flow coefficients,
// recorded by the Custom calibration. Reported here and hand-editable; 0 means none on record.
// The pump model is the straight line through the two calibration points, re-expressed as its flow
// at 1 bar and 9 bar. The points fully determine the coefficients (via the fit); the coefficients
// don't recover the points. So the only consistent states are: coefficients with matching points, or
// coefficients with the points blank. These helpers classify the form into those states so the UI
// can offer Recalculate and block an inconsistent save.
function parseCoeffsPair(s) {
  const parts = String(s ?? '')
    .split(',')
    .map(x => Number.parseFloat(x.trim()));
  return parts.length === 2 && parts.every(Number.isFinite) ? parts : null;
}

function coeffsMatch(a, b) {
  const pa = parseCoeffsPair(a);
  const pb = parseCoeffsPair(b);
  if (!pa || !pb) return false;
  // Loose: stored coefficients and points are both 3-dp rounded, so refitting the points drifts a
  // little. A real point edit moves the coefficients far more than this.
  return Math.abs(pa[0] - pb[0]) < 0.01 && Math.abs(pa[1] - pb[1]) < 0.01;
}

function pumpModelState(formData) {
  const num = v => Number.parseFloat(v);
  const p1 = num(formData.pumpCalP1);
  const f1 = num(formData.pumpCalF1);
  const p2 = num(formData.pumpCalP2);
  const f2 = num(formData.pumpCalF2);
  const has = v => Number.isFinite(v) && v > 0;
  const present = [p1, f1, p2, f2].filter(has).length;
  if (present === 0) return { status: 'blank' }; // no points on record — coefficients stand alone
  if (present < 4) return { status: 'incomplete' }; // partial pair — can't fit
  const lowFirst = p1 <= p2;
  let fit;
  try {
    fit = fitTwoPointCoeffs(
      lowFirst ? p1 : p2,
      lowFirst ? f1 : f2,
      lowFirst ? p2 : p1,
      lowFirst ? f2 : f1,
    );
  } catch (e) {
    return { status: 'invalid', reason: e.message };
  }
  return coeffsMatch(formData.pumpModelCoeffs, fit.newCoeffs)
    ? { status: 'consistent', fit }
    : { status: 'stale', fit };
}

// Pump Flow Coefficients + the two calibration points behind them, as Low/High rows. The
// coefficients are what the machine actually uses; the points are a record that also feeds "Keep
// current" in the Custom calibration. Editing a point marks the coefficients stale and blocks the
// save (via the coefficients input's custom validity) until you Recalculate or clear the points.
// Hand-editing the coefficients clears the points, since they'd no longer describe them.
const PUMP_MODEL_FIELD_KEYS = [
  'pumpModelCoeffs',
  'pumpCalP1',
  'pumpCalF1',
  'pumpCalT1',
  'pumpCalP2',
  'pumpCalF2',
  'pumpCalT2',
];

function PumpModelFields({ formData, onChange, setField, pumpModelSnapshot = null }) {
  const { t } = useLingui();
  const coeffsRef = useRef(null);
  const state = pumpModelState(formData);
  // The block differs from what was loaded (or last saved): offer a Revert so a change can be undone
  // without abandoning the whole Settings form (and so an accidental edit can't be saved blindly).
  const changedFromSnapshot =
    pumpModelSnapshot != null &&
    PUMP_MODEL_FIELD_KEYS.some(
      k => String(formData[k] ?? '') !== String(pumpModelSnapshot[k] ?? ''),
    );
  const revertPumpModel = () => {
    if (!pumpModelSnapshot) return;
    for (const k of PUMP_MODEL_FIELD_KEYS) setField(k, pumpModelSnapshot[k]);
  };

  useEffect(() => {
    const el = coeffsRef.current;
    if (!el) return undefined;
    let msg = '';
    if (state.status === 'stale')
      msg = t`The calibration points changed — recalculate the coefficients or clear the points.`;
    else if (state.status === 'incomplete')
      msg = t`Enter both calibration points (pressure and flow), or clear them.`;
    else if (state.status === 'invalid') msg = state.reason;
    el.setCustomValidity(msg);
    return () => el.setCustomValidity('');
  }, [state.status, state.reason, t]);

  const clearPoints = () => {
    for (const k of ['pumpCalP1', 'pumpCalF1', 'pumpCalP2', 'pumpCalF2', 'pumpCalT1', 'pumpCalT2'])
      setField(k, '0');
  };
  const onCoeffsChange = e => {
    setField('pumpModelCoeffs', e.target.value);
    clearPoints();
  };
  const recalculate = () => {
    if (state.fit) setField('pumpModelCoeffs', state.fit.newCoeffs);
  };

  const cell = (name, unit) => (
    <label className='flex items-center gap-1.5 text-sm'>
      <input
        type='number'
        step='0.001'
        className='input input-bordered input-sm w-24'
        name={name}
        value={formData[name]}
        onChange={onChange(name)}
      />
      <span className='text-base-content/60'>{unit}</span>
    </label>
  );
  const pointRow = (label, p, f, tmp) => (
    <div className='flex flex-wrap items-center gap-x-3 gap-y-2'>
      <span className='w-12 text-sm font-semibold'>{label}</span>
      {cell(p, 'bar')}
      {cell(f, 'g/s')}
      {cell(tmp, '°C')}
    </div>
  );

  return (
    <div className='border-base-300 rounded-md border p-3'>
      <SettingsFormField
        label={t`Pump Flow Coefficients`}
        htmlFor='pumpModelCoeffs'
        helpText={t`Enter 2 values (flow at 1 bar, flow at 9 bar)`}
        noMargin
      >
        <input
          ref={coeffsRef}
          id='pumpModelCoeffs'
          name='pumpModelCoeffs'
          type='text'
          className='input input-bordered w-full'
          placeholder='10.205,5.521'
          value={formData.pumpModelCoeffs}
          onChange={onCoeffsChange}
        />
      </SettingsFormField>

      <div className='mt-3 mb-1 text-sm font-medium'>
        <Trans>Pump flow calibration points</Trans>
      </div>
      <p className='text-base-content/60 mb-2 text-xs'>
        <Trans>
          The two measured points behind the coefficients, recorded by the Custom pressures
          calibration. 0 means none on record. Editing the coefficients by hand clears these.
        </Trans>
      </p>
      <div className='space-y-2'>
        {pointRow(t`Low`, 'pumpCalP1', 'pumpCalF1', 'pumpCalT1')}
        {pointRow(t`High`, 'pumpCalP2', 'pumpCalF2', 'pumpCalT2')}
      </div>

      {changedFromSnapshot && (
        <div className='mt-3 flex items-center justify-between gap-2 text-sm'>
          <span className='text-base-content/60'>
            <Trans>Unsaved changes to the pump model.</Trans>
          </span>
          <button type='button' className='btn btn-ghost btn-sm' onClick={revertPumpModel}>
            <Trans>Revert</Trans>
          </button>
        </div>
      )}

      {state.status === 'stale' && (
        <div className='border-warning/40 bg-warning/10 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border p-2 text-sm'>
          <span>
            <Trans>
              Points changed — coefficients would become{' '}
              <span className='font-mono'>{state.fit.newCoeffs}</span>.
            </Trans>
          </span>
          <button type='button' className='btn btn-warning btn-sm' onClick={recalculate}>
            <Trans>Recalculate coefficients</Trans>
          </button>
        </div>
      )}
      {state.status === 'incomplete' && (
        <p className='text-warning mt-2 text-xs'>
          <Trans>Enter both points (pressure and flow), or clear them, before saving.</Trans>
        </p>
      )}
      {state.status === 'invalid' && <p className='text-error mt-2 text-xs'>{state.reason}</p>}
    </div>
  );
}

function SunriseColorField({ id, label, value, fallback, onChange }) {
  return (
    <SettingsFormField label={label} htmlFor={id} noMargin>
      <label className='input input-bordered w-full cursor-pointer p-1' htmlFor={id}>
        <div className='h-full w-full rounded-sm' style={{ backgroundColor: value || fallback }}>
          <input
            id={id}
            name={id}
            type='color'
            className='input cursor-pointer opacity-0'
            value={value || fallback}
            onChange={onChange}
          />
        </div>
      </label>
    </SettingsFormField>
  );
}

function TankDistanceField({ id, label, value, error, onChange, onUseCurrent }) {
  const { t } = useLingui();
  const distance = tofDistance.value;
  const inputRef = useRef(null);

  // Feeds the rule into native form validation so a plain Save is blocked with the same message.
  useEffect(() => {
    inputRef.current?.setCustomValidity(error || '');
  }, [error]);

  return (
    <SettingsFormField label={label} htmlFor={id} error={error} noMargin>
      <div className='flex flex-row gap-2'>
        <div className='input-group flex-grow'>
          <label htmlFor={id} className={`input w-full ${error ? 'input-error' : ''}`}>
            <input
              ref={inputRef}
              id={id}
              name={id}
              type='number'
              className='grow'
              placeholder='16'
              required
              min='0'
              step='1'
              aria-invalid={error ? 'true' : undefined}
              aria-describedby={error ? `${id}-error` : undefined}
              value={value}
              onChange={onChange}
            />
            <span aria-label={t`millimeter`}>mm</span>
          </label>
        </div>
        <Tooltip content={t`Set to current measurement: ${distance}mm`}>
          <button
            type='button'
            className='btn btn-ghost'
            disabled={!distance}
            onClick={onUseCurrent}
          >
            <FontAwesomeIcon icon={faCrosshairs} />
          </button>
        </Tooltip>
      </div>
    </SettingsFormField>
  );
}

export function MachineTab({
  formData,
  onChange,
  setField,
  profiles = [],
  pumpModelSnapshot = null,
}) {
  const { t } = useLingui();
  const apiService = useContext(ApiServiceContext);
  const [steamPumpDraft, setSteamPumpDraft] = useState(null);
  const [calibrationWeight, setCalibrationWeight] = useState('');

  const tareScale = useCallback(() => {
    apiService.send({ tp: 'req:scale:tare' });
  }, [apiService]);

  const changeHardwareScaleSampleRate = useCallback(
    event => {
      const sampleRate = Number.parseInt(event.currentTarget.value, 10) === 80 ? 80 : 10;
      const defaultAlpha = sampleRate === 80 ? '0.40' : '0.80';
      setField('hardwareScaleSampleRateSps', sampleRate);
      setField('hardwareScaleIdleAlpha', defaultAlpha);
      setField('hardwareScaleActiveAlpha', defaultAlpha);
    },
    [setField],
  );

  const calibrateLoadCell = useCallback(
    cellNumber => {
      const measuredWeight =
        cellNumber === 1
          ? status.value?.hardwareScaleCell1Weight
          : status.value?.hardwareScaleCell2Weight;
      const measurementValid =
        cellNumber === 1
          ? status.value?.hardwareScaleCell1Valid
          : status.value?.hardwareScaleCell2Valid;
      const actualWeight = Number.parseFloat(calibrationWeight);
      if (
        !measurementValid ||
        !Number.isFinite(measuredWeight) ||
        Math.abs(measuredWeight) < 0.01 ||
        !Number.isFinite(actualWeight) ||
        actualWeight <= 0
      ) {
        window.alert(
          t`Please ensure the scale is showing a weight and enter a valid calibration weight.`,
        );
        return;
      }

      const currentFactor =
        cellNumber === 1
          ? Number.parseFloat(formData.scaleFactor1) || 1
          : Number.parseFloat(formData.scaleFactor2) || 1;
      const newFactor = (measuredWeight * currentFactor) / actualWeight;
      setField(`scaleFactor${cellNumber}`, newFactor.toFixed(2));
      setCalibrationWeight('');
    },
    [calibrationWeight, formData.scaleFactor1, formData.scaleFactor2, setField, t],
  );

  const tankErrors = validateTankCalibration(formData.emptyTankDistance, formData.fullTankDistance);
  const tankErrorMessages = {
    invalid: t`Enter a whole number of millimeters, 0 or more.`,
    order: t`Must be larger than the distance to the fill line.`,
  };

  const extLedPct = ((formData.sunriseExtBrightness / 255) * 100).toFixed(0);

  return (
    <div className='grid grid-cols-1 items-start gap-4 sm:gap-6 lg:grid-cols-2 lg:gap-4'>
      <div className='lg:col-span-2'>
        <Section title={t`Machine Configuration`}>
          <MachineProfileControl
            formData={formData}
            setFields={values =>
              Object.entries(values).forEach(([key, value]) => setField(key, value))
            }
          />
        </Section>
      </div>
      <Section title={t`Heating & Pump Settings`} className='h-full'>
        <div className='space-y-6'>
          <div className='grid grid-cols-1 gap-4 md:grid-cols-2'>
            <InputGroupField
              label={t`Default Steam Temperature`}
              htmlFor='targetSteamTemp'
              unit='°C'
              unitAriaLabel={t`celsius`}
              noMargin
            >
              <input
                disabled={isProfileFieldLocked(formData, 'targetSteamTemp')}
                id='targetSteamTemp'
                name='targetSteamTemp'
                type='number'
                placeholder='135'
                value={formData.targetSteamTemp}
                onChange={onChange('targetSteamTemp')}
              />
            </InputGroupField>
            {!machine.value.capabilities.dualBoiler && (
              <InputGroupField
                label={t`Default Water Temperature`}
                htmlFor='targetWaterTemp'
                unit='°C'
                unitAriaLabel={t`celsius`}
                noMargin
              >
                <input
                  id='targetWaterTemp'
                  name='targetWaterTemp'
                  type='number'
                  placeholder='80'
                  value={formData.targetWaterTemp}
                  onChange={onChange('targetWaterTemp')}
                />
              </InputGroupField>
            )}
          </div>
          <details className='border-base-content/10 border-t pt-4'>
            <summary className='cursor-pointer font-medium'>
              <Trans>Heating Parameters</Trans>
            </summary>
            <fieldset disabled={!!formData.machineProfileSelection} className='mt-4 space-y-4'>
              <div className='grid grid-cols-1 gap-4 md:grid-cols-2'>
                <InputGroupField
                  label={machine.value.capabilities.dualBoiler ? t`Brew PID Values` : t`PID Values`}
                  htmlFor='pid'
                  unit={
                    <>
                      K<sub>p</sub>, K<sub>i</sub>, K<sub>d</sub>
                    </>
                  }
                  noMargin
                >
                  <input
                    id='pid'
                    name='pid'
                    type='text'
                    className='grow'
                    placeholder='2.0, 0.1, 0.01'
                    value={formData.pid}
                    onChange={onChange('pid')}
                  />
                </InputGroupField>
                {machine.value.capabilities.dualBoiler && (
                  <InputGroupField
                    label={t`Steam PID Values`}
                    htmlFor='steamPid'
                    unit={
                      <>
                        K<sub>p</sub>, K<sub>i</sub>, K<sub>d</sub>
                      </>
                    }
                    noMargin
                  >
                    <input
                      id='steamPid'
                      name='steamPid'
                      type='text'
                      className='grow'
                      value={formData.steamPid ?? ''}
                      onChange={onChange('steamPid')}
                    />
                  </InputGroupField>
                )}
                <InputGroupField
                  label={t`Thermal Feedforward Gain`}
                  htmlFor='kf'
                  unit={
                    <>
                      K<sub>ff</sub>
                    </>
                  }
                  helpText={t`Set to 0 to disable feedforward control.`}
                  noMargin
                >
                  <input
                    id='kf'
                    name='kf'
                    type='number'
                    step='0.001'
                    className='grow'
                    placeholder='0.600'
                    value={formData.kf}
                    onChange={onChange('kf')}
                  />
                </InputGroupField>
              </div>
              <div className='grid grid-cols-1 gap-4 md:grid-cols-2'>
                <InputGroupField
                  label={t`Temperature Offset (°C)`}
                  htmlFor='temperatureOffset'
                  unit='°C'
                  unitAriaLabel={t`celsius`}
                  noMargin
                >
                  <input
                    id='temperatureOffset'
                    name='temperatureOffset'
                    type='number'
                    step='any'
                    className='grow'
                    placeholder='0'
                    value={formData.temperatureOffset}
                    onChange={onChange('temperatureOffset')}
                  />
                </InputGroupField>
              </div>
            </fieldset>
          </details>
          <details className='border-base-content/10 border-t pt-4'>
            <summary className='cursor-pointer font-medium'>
              <Trans>Pump Parameters</Trans>
            </summary>
            <fieldset disabled={!!formData.machineProfileSelection} className='mt-4'>
              <div className='grid grid-cols-1 gap-4 md:grid-cols-2'>
                <div className='md:col-span-2'>
                  <PumpModelFields
                    formData={formData}
                    onChange={onChange}
                    setField={setField}
                    pumpModelSnapshot={pumpModelSnapshot}
                  />
                </div>
                {pressureAvailable.value && (
                  <InputGroupField
                    label={t`Max calibration pressure`}
                    htmlFor='pumpCalMaxPressure'
                    unit='bar'
                    helpText={t`Pressure-control ceiling used by the Custom pressures calibration (default 15). The run holds the pump against this; keep it below your sensor rating.`}
                    noMargin
                  >
                    <input
                      id='pumpCalMaxPressure'
                      name='pumpCalMaxPressure'
                      type='number'
                      step='0.1'
                      className='grow'
                      placeholder='15'
                      value={formData.pumpCalMaxPressure}
                      onChange={onChange('pumpCalMaxPressure')}
                    />
                  </InputGroupField>
                )}
                {pressureAvailable.value && (
                  <InputGroupField
                    label={t`Measurement volume`}
                    htmlFor='pumpCalMeasureGrams'
                    unit='g'
                    helpText={t`Water collected before the pump stops, at any measurement point (default 65). Raise it to lower measurement uncertainty. The pump also stops at the time limit below, whichever comes first. The measurement needs at least 20 g to be reliable; below that it is flagged.`}
                    noMargin
                  >
                    <input
                      id='pumpCalMeasureGrams'
                      name='pumpCalMeasureGrams'
                      type='number'
                      step='5'
                      min='20'
                      className='grow'
                      placeholder='65'
                      value={formData.pumpCalMeasureGrams}
                      onChange={onChange('pumpCalMeasureGrams')}
                    />
                  </InputGroupField>
                )}
                {pressureAvailable.value && (
                  <InputGroupField
                    label={t`Measurement time limit`}
                    htmlFor='pumpCalMeasureSeconds'
                    unit='s'
                    helpText={t`How long the pump runs after you press Measure before it stops, at any point (default 20). A slow high-pressure point is usually governed by this: a shorter limit collects less; a longer one collects more but gives the restriction more time to drift, as a coffee puck compacts while it soaks. The pump also stops at the volume above, whichever comes first.`}
                    noMargin
                  >
                    <input
                      id='pumpCalMeasureSeconds'
                      name='pumpCalMeasureSeconds'
                      type='number'
                      step='1'
                      min='8'
                      className='grow'
                      placeholder='20'
                      value={formData.pumpCalMeasureSeconds}
                      onChange={onChange('pumpCalMeasureSeconds')}
                    />
                  </InputGroupField>
                )}
                {pressureAvailable.value && !formData.pressureOffsetFlowDerived && (
                  <InputGroupField
                    label={t`Pressure Offset`}
                    htmlFor='pressureOffset'
                    unit='bar'
                    helpText={t`Cracking pressure of a grouphead mushroom valve (e.g. 4.0 on Delonghi machines). Subtracted from readings and added to targets only while a brew is running. Leave at 0.0 for a 3-way solenoid.`}
                    noMargin
                  >
                    <input
                      id='pressureOffset'
                      name='pressureOffset'
                      type='number'
                      step='any'
                      className='grow'
                      placeholder='0.0'
                      value={formData.pressureOffset}
                      onChange={onChange('pressureOffset')}
                    />
                  </InputGroupField>
                )}
                {pressureAvailable.value && (
                  <div className='form-control'>
                    <ToggleField
                      label={t`Vary offset with flow`}
                      htmlFor='pressureOffsetFlowDerived'
                      checked={!!formData.pressureOffsetFlowDerived}
                      onChange={onChange('pressureOffsetFlowDerived')}
                      helpText={t`A spring-loaded mushroom valve's drop grows with the flow through it, so a single number is only correct at one flow rate. Enable this to enter measured points instead. Leave off for a 3-way solenoid or a fixed offset. Calibrate Pump Flow Coefficients above first — this mode reads the firmware's flow estimate, so the offset is only as accurate as that model.`}
                    />
                    {formData.pressureOffsetFlowDerived && (
                      <>
                        <ValveModelSelector formData={formData} setField={setField} />
                        {formData.pressureOffsetMultipoint ? (
                          <ValveCurveFields formData={formData} setField={setField} />
                        ) : (
                          <ValveCalibrationFields
                            formData={formData}
                            onChange={onChange}
                            setField={setField}
                          />
                        )}
                      </>
                    )}
                  </div>
                )}
                {pressureAvailable.value && (
                  <InputGroupField
                    label={t`Pressure Sensor Rating`}
                    htmlFor='pressureScaling'
                    unit='bar'
                    helpText={t`Enter the bar rating of the pressure sensor being used`}
                    noMargin
                  >
                    <input
                      id='pressureScaling'
                      name='pressureScaling'
                      type='number'
                      step='any'
                      className='grow'
                      placeholder='0.0'
                      value={formData.pressureScaling}
                      onChange={onChange('pressureScaling')}
                    />
                  </InputGroupField>
                )}
                {!machine.value.capabilities.dualBoiler && (
                  <InputGroupField
                    label={t`Steam Pump Assist`}
                    htmlFor='steamPumpPercentage'
                    unit={pressureAvailable.value ? 'ml/s' : '%'}
                    unitAriaLabel={pressureAvailable.value ? t`milliliter per second` : t`percent`}
                    helpText={
                      pressureAvailable.value
                        ? t`How many ml/s to pump into the boiler during steaming`
                        : t`What percentage to run the pump at during steaming`
                    }
                    noMargin
                  >
                    <input
                      id='steamPumpPercentage'
                      name='steamPumpPercentage'
                      type='number'
                      step='0.1'
                      className='grow'
                      placeholder={pressureAvailable.value ? '0.0' : '0.0 %'}
                      value={
                        steamPumpDraft ??
                        String(formData.steamPumpPercentage / (pressureAvailable.value ? 10 : 1))
                      }
                      onChange={e => setSteamPumpDraft(e.target.value)}
                      onBlur={e => {
                        setSteamPumpDraft(null);
                        setField(
                          'steamPumpPercentage',
                          (parseFloat(e.target.value) * (pressureAvailable.value ? 10 : 1)).toFixed(
                            0,
                          ),
                        );
                      }}
                    />
                  </InputGroupField>
                )}
                {pressureAvailable.value && !machine.value.capabilities.dualBoiler && (
                  <InputGroupField
                    label={t`Pump Assist Cutoff`}
                    htmlFor='steamPumpCutoff'
                    unit='bar'
                    helpText={t`At how many bars should the pump assist stop. This makes it so the pump will only run when steam is flowing.`}
                    noMargin
                  >
                    <input
                      id='steamPumpCutoff'
                      name='steamPumpCutoff'
                      type='number'
                      step='any'
                      className='grow'
                      placeholder='0.0'
                      value={formData.steamPumpCutoff}
                      onChange={onChange('steamPumpCutoff')}
                    />
                  </InputGroupField>
                )}
                {!machine.value.capabilities.dualBoiler && (
                  <SettingsFormField
                    label={t`Alt Relay / SSR2 Function`}
                    htmlFor='altRelayFunction'
                    noMargin
                  >
                    <select
                      id='altRelayFunction'
                      name='altRelayFunction'
                      className='select select-bordered w-full'
                      value={formData.altRelayFunction ?? 1}
                      onChange={onChange('altRelayFunction')}
                    >
                      <option value={0}>{t({ message: 'None', context: 'relay function' })}</option>
                      <option value={1}>
                        {t({ message: 'Grind', context: 'relay function' })}
                      </option>
                      <option value={2} disabled className='text-gray-400'>
                        {t`Steam Boiler (Coming Soon)`}
                      </option>
                    </select>
                  </SettingsFormField>
                )}
              </div>
            </fieldset>
          </details>
        </div>
      </Section>

      {machine.value.capabilities.dualBoiler && (
        <Section title={t`Dual Boiler Hardware`}>
          <MachineProfileFields
            formData={formData}
            hardwareOnly
            setFields={values =>
              Object.entries(values).forEach(([key, value]) => setField(key, value))
            }
          />
          <fieldset
            disabled={!!formData.machineProfileSelection}
            className='border-base-content/10 mt-6 border-t pt-4'
          >
            <HeaterCoordinationSection formData={formData} onChange={onChange} />
          </fieldset>
        </Section>
      )}
      <PhysicalButtonsSection formData={formData} onChange={onChange} profiles={profiles} />
      {hardwareScaleAvailable.value && (
        <Section title={t`Scales`}>
          <div className='grid grid-cols-1 gap-4 md:grid-cols-2'>
            <SettingsFormField
              label={t`Preferred Scale Source`}
              htmlFor='preferredScaleSource'
              helpText={t`Choose which source to prefer when both hardware and Bluetooth scales are available.`}
              noMargin
            >
              <select
                id='preferredScaleSource'
                name='preferredScaleSource'
                className='select select-bordered w-full'
                value={formData.preferredScaleSource || 'auto'}
                onChange={onChange('preferredScaleSource')}
              >
                <option value='auto'>{t`Auto (Bluetooth when connected)`}</option>
                <option value='hardware'>{t`Prefer Hardware Scale (Built-in)`}</option>
                <option value='bluetooth'>{t`Prefer Bluetooth Scale`}</option>
              </select>
            </SettingsFormField>
          </div>

          <div className='border-base-content/5 mt-6 space-y-4 border-t pt-6'>
            <div>
              <h3 className='font-medium'>
                <Trans>Hardware Scale</Trans>
              </h3>
              <p className='text-base-content/60 mt-1 text-sm'>
                <Trans>
                  Configure acquisition and filtering, then tare and calibrate each load cell.
                </Trans>
              </p>
            </div>

            <div className='grid grid-cols-1 gap-4 md:grid-cols-3'>
              <SettingsFormField
                label={t`HX711 Sample Rate`}
                htmlFor='hardwareScaleSampleRateSps'
                helpText={t`Must match the physical RATE-jumper configuration on the HX711 board. This setting does not switch the RATE pin.`}
                noMargin
              >
                <select
                  id='hardwareScaleSampleRateSps'
                  name='hardwareScaleSampleRateSps'
                  className='select select-bordered w-full'
                  value={formData.hardwareScaleSampleRateSps || 10}
                  onChange={changeHardwareScaleSampleRate}
                >
                  <option value='10'>10 SPS</option>
                  <option value='80'>80 SPS</option>
                </select>
              </SettingsFormField>
              <SettingsFormField
                label={t`Idle Filter Alpha`}
                htmlFor='hardwareScaleIdleAlpha'
                helpText={t`Larger alpha responds faster with less smoothing; smaller alpha is smoother but slower.`}
                noMargin
              >
                <input
                  id='hardwareScaleIdleAlpha'
                  name='hardwareScaleIdleAlpha'
                  type='number'
                  className='input input-bordered w-full'
                  min='0.05'
                  max='1'
                  step='0.01'
                  value={formData.hardwareScaleIdleAlpha}
                  onChange={onChange('hardwareScaleIdleAlpha')}
                />
              </SettingsFormField>
              <SettingsFormField
                label={t`Brewing Filter Alpha`}
                htmlFor='hardwareScaleActiveAlpha'
                helpText={t`Larger alpha responds faster with less smoothing; smaller alpha is smoother but slower.`}
                noMargin
              >
                <input
                  id='hardwareScaleActiveAlpha'
                  name='hardwareScaleActiveAlpha'
                  type='number'
                  className='input input-bordered w-full'
                  min='0.05'
                  max='1'
                  step='0.01'
                  value={formData.hardwareScaleActiveAlpha}
                  onChange={onChange('hardwareScaleActiveAlpha')}
                />
              </SettingsFormField>
            </div>

            <p className='text-base-content/60 text-xs'>
              <Trans>
                A given alpha behaves faster in time at 80 SPS because it is applied more often.
                Tune the two alpha values independently for your installed sample rate. Changing
                sample rate resets both values to 0.80 at 10 SPS or 0.40 at 80 SPS as sensible
                starting points.
              </Trans>
            </p>

            <div>
              <h4 className='font-medium'>
                <Trans>Calibration</Trans>
              </h4>
              <p className='text-base-content/60 mt-1 text-sm'>
                <Trans>
                  Tare the scale, then place a known weight and calibrate each load cell.
                </Trans>
              </p>
            </div>

            <div className='bg-base-200 flex items-center justify-between rounded-lg p-3'>
              <div className='flex items-center gap-2'>
                <FontAwesomeIcon icon={faWeightScale} className='text-primary' />
                <span className='text-2xl font-bold'>
                  {status.value?.currentWeight?.toFixed(1) || '0.0'}g
                </span>
              </div>
              <button type='button' className='btn btn-outline btn-sm' onClick={tareScale}>
                <Trans>Tare</Trans>
              </button>
            </div>

            <SettingsFormField
              label={t`Actual Weight of Calibration Object`}
              htmlFor='calibrationWeight'
              noMargin
            >
              <label className='input input-bordered w-full'>
                <input
                  id='calibrationWeight'
                  type='number'
                  className='grow'
                  placeholder='100.0'
                  min='0.1'
                  step='0.1'
                  value={calibrationWeight}
                  onChange={event => setCalibrationWeight(event.currentTarget.value)}
                />
                <span>g</span>
              </label>
            </SettingsFormField>

            <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
              <button
                type='button'
                className='btn btn-primary btn-sm'
                onClick={() => calibrateLoadCell(1)}
                disabled={!status.value?.hardwareScaleCell1Valid || !calibrationWeight}
              >
                <Trans>Calibrate Load Cell 1</Trans>
              </button>
              <button
                type='button'
                className='btn btn-primary btn-sm'
                onClick={() => calibrateLoadCell(2)}
                disabled={!status.value?.hardwareScaleCell2Valid || !calibrationWeight}
              >
                <Trans>Calibrate Load Cell 2</Trans>
              </button>
            </div>

            <div className='grid grid-cols-1 gap-4 md:grid-cols-2'>
              <div>
                <p className='text-base-content/60 mb-1 text-xs'>
                  {t`Current:`}{' '}
                  {status.value?.hardwareScaleCell1Valid
                    ? `${status.value.hardwareScaleCell1Weight.toFixed(1)} g`
                    : t`Unavailable / uncalibrated`}
                </p>
                <SettingsFormField
                  label={t`Load Cell 1 Scale Factor`}
                  htmlFor='scaleFactor1'
                  noMargin
                >
                  <input
                    id='scaleFactor1'
                    name='scaleFactor1'
                    type='number'
                    className='input input-bordered w-full'
                    min='-50000'
                    max='50000'
                    step='0.01'
                    value={formData.scaleFactor1}
                    onChange={onChange('scaleFactor1')}
                  />
                </SettingsFormField>
              </div>
              <div>
                <p className='text-base-content/60 mb-1 text-xs'>
                  {t`Current:`}{' '}
                  {status.value?.hardwareScaleCell2Valid
                    ? `${status.value.hardwareScaleCell2Weight.toFixed(1)} g`
                    : t`Unavailable / uncalibrated`}
                </p>
                <SettingsFormField
                  label={t`Load Cell 2 Scale Factor`}
                  htmlFor='scaleFactor2'
                  noMargin
                >
                  <input
                    id='scaleFactor2'
                    name='scaleFactor2'
                    type='number'
                    className='input input-bordered w-full'
                    min='-50000'
                    max='50000'
                    step='0.01'
                    value={formData.scaleFactor2}
                    onChange={onChange('scaleFactor2')}
                  />
                </SettingsFormField>
              </div>
            </div>
          </div>
        </Section>
      )}

      {/* Alba Settings */}
      {ledControl.value && (
        <Section title={t`Alba Settings`} className='h-full'>
          {machine.value.capabilities.dualBoiler && (
            <div className='mb-4 space-y-2'>
              <label
                htmlFor='albaRefillInterlock'
                className='label cursor-pointer justify-start gap-3'
              >
                <input
                  id='albaRefillInterlock'
                  name='albaRefillInterlock'
                  type='checkbox'
                  className='toggle toggle-primary'
                  checked={!!formData.albaRefillInterlock}
                  disabled={!!formData.tankLevelEnabled}
                  onChange={onChange('albaRefillInterlock')}
                />
                <span>
                  <Trans>Use Alba reservoir level to interlock steam refill</Trans>
                </span>
              </label>
              <p className='text-sm opacity-70'>
                {formData.tankLevelEnabled ? (
                  <Trans>The physical reservoir sensor takes priority.</Trans>
                ) : (
                  <Trans>
                    Block steam boiler refill when Alba reports a low reservoir level or its reading
                    is unavailable. Leave off if no reservoir distance sensor is installed.
                  </Trans>
                )}
              </p>
            </div>
          )}
          <div className='grid grid-cols-1 gap-4 md:grid-cols-2'>
            <TankDistanceField
              id='emptyTankDistance'
              label={t`Distance from sensor to bottom of the tank`}
              value={formData.emptyTankDistance}
              error={tankErrorMessages[tankErrors.empty]}
              onChange={onChange('emptyTankDistance')}
              onUseCurrent={() => setField('emptyTankDistance', tofDistance.value)}
            />
            <TankDistanceField
              id='fullTankDistance'
              label={t`Distance from sensor to the fill line`}
              value={formData.fullTankDistance}
              error={tankErrorMessages[tankErrors.full]}
              onChange={onChange('fullTankDistance')}
              onUseCurrent={() => setField('fullTankDistance', tofDistance.value)}
            />
          </div>
          <div className='border-base-content/5 mt-6 grid grid-cols-1 gap-4 border-t pt-6 md:grid-cols-4'>
            <SunriseColorField
              id='sunriseIdle'
              label={t`Idle Color`}
              value={formData.sunriseIdle}
              fallback='#00ffff'
              onChange={onChange('sunriseIdle')}
            />
            <SunriseColorField
              id='sunriseActive'
              label={t`Brew Color`}
              value={formData.sunriseActive}
              fallback='#0000ff'
              onChange={onChange('sunriseActive')}
            />
            <SunriseColorField
              id='sunriseFinished'
              label={t`Finished Color`}
              value={formData.sunriseFinished}
              fallback='#00ff00'
              onChange={onChange('sunriseFinished')}
            />
            <SunriseColorField
              id='sunriseError'
              label={t`Error Color`}
              value={formData.sunriseError}
              fallback='#ff0000'
              onChange={onChange('sunriseError')}
            />
          </div>
          <SettingsFormField
            label={t`External LED (${extLedPct}%)`}
            htmlFor='sunriseExtBrightness'
            className='mt-4'
            noMargin
          >
            <input
              id='sunriseExtBrightness'
              name='sunriseExtBrightness'
              type='range'
              className='range w-full'
              min={0}
              max={255}
              step={1}
              value={formData.sunriseExtBrightness}
              onChange={onChange('sunriseExtBrightness')}
            />
          </SettingsFormField>
        </Section>
      )}
      {gearpumpAddon.value && (
        <Section title={t`BLDC Pump Settings`}>
          <div className='space-y-4'>
            <p className='text-sm opacity-70'>
              <Trans>
                The BLDC pump addon was detected in your system. You can change the pump control
                characteristics using the values below.
              </Trans>
            </p>

            <div className='form-control'>
              <label htmlFor='commutationGain' className='mb-2 block text-sm font-medium'>
                <Trans>Commutation Gain</Trans>
              </label>
              <input
                id='commutationGain'
                name='commutationGain'
                type='number'
                className='input input-bordered w-full'
                placeholder='0'
                min='0'
                max='100'
                step='any'
                value={formData.commutationGain?.toString()}
                onChange={onChange('commutationGain')}
              />
            </div>

            <div className='form-control'>
              <label htmlFor='convergenceGain' className='mb-2 block text-sm font-medium'>
                <Trans>Convergence Gain</Trans>
              </label>
              <input
                id='convergenceGain'
                name='convergenceGain'
                type='number'
                className='input input-bordered w-full'
                placeholder='0'
                min='0'
                max='100'
                step='any'
                value={formData.convergenceGain?.toString()}
                onChange={onChange('convergenceGain')}
              />
            </div>

            <div className='form-control'>
              <label htmlFor='integralGain' className='mb-2 block text-sm font-medium'>
                <Trans>Integral Gain</Trans>
              </label>
              <input
                id='integralGain'
                name='integralGain'
                type='number'
                className='input input-bordered w-full'
                placeholder='0'
                min='0'
                max='100'
                step='any'
                value={formData.integralGain?.toString()}
                onChange={onChange('integralGain')}
              />
            </div>
            <div className='form-control'>
              <label htmlFor='maxPumpPower' className='mb-2 block text-sm font-medium'>
                <Trans>Maximum Pump Power (0 - 1)</Trans>
              </label>
              <input
                id='maxPumpPower'
                name='maxPumpPower'
                type='number'
                placeholder='0'
                min='0'
                max='1'
                step='any'
                className='input input-bordered w-full'
                value={formData.maxPumpPower?.toString()}
                onChange={onChange('maxPumpPower')}
              />
            </div>
            <div className='form-control'>
              <label htmlFor='pumpSlipCoeffs' className='mb-2 block text-sm font-medium'>
                <Trans>Pump Slip Coefficients</Trans>
              </label>
              <input
                id='pumpSlipCoeffs'
                name='pumpSlipCoeffs'
                type='text'
                className='input input-bordered w-full'
                placeholder='0,0,0,0'
                value={formData.pumpSlipCoeffs}
                onChange={onChange('pumpSlipCoeffs')}
              />
              <span className='mt-1 text-xs opacity-70'>
                <Trans>
                  Pressure polynomial (a,b,c,d) for vane-/gear-pump internal leakage. Leave at
                  0,0,0,0 if uncalibrated.
                </Trans>
              </span>
            </div>
          </div>
        </Section>
      )}
      <CleaningSection formData={formData} onChange={onChange} setField={setField} />
    </div>
  );
}
