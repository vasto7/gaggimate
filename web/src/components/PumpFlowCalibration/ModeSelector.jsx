import { Trans } from '@lingui/react/macro';

export const CAL_MODE = Object.freeze({ GUIDED: 'guided', CUSTOM: 'custom' });

// Two-way picker for the calibration method, styled like the settings toggles
// (label + one-line description). Disabled while a run is in progress so the
// method can't change mid-calibration.
export default function ModeSelector({ mode, setMode, disabled }) {
  const options = [
    {
      id: CAL_MODE.GUIDED,
      title: <Trans>1 &amp; 9 bar (guided)</Trans>,
      desc: (
        <Trans>
          The machine targets 1 and 9 bar; you hold each with the steam valve while it measures.
        </Trans>
      ),
    },
    {
      id: CAL_MODE.CUSTOM,
      title: <Trans>Custom pressures</Trans>,
      desc: (
        <Trans>
          The pump runs at full power; dial any two pressures you choose and capture each when it is
          steady.
        </Trans>
      ),
    },
  ];

  return (
    <div className='mb-4 flex flex-col gap-2'>
      {options.map(o => (
        <label
          key={o.id}
          className={`flex items-start gap-3 rounded-md border p-3 ${
            mode === o.id ? 'border-primary bg-primary/5' : 'border-base-300'
          } ${disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
        >
          <input
            type='radio'
            name='cal-mode'
            className='radio radio-primary mt-1'
            checked={mode === o.id}
            disabled={disabled}
            onChange={() => setMode(o.id)}
          />
          <div>
            <div className='font-semibold'>{o.title}</div>
            <div className='text-base-content/60 text-xs'>{o.desc}</div>
          </div>
        </label>
      ))}
    </div>
  );
}
