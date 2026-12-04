import { useState } from 'preact/hooks';
import { Trans } from '@lingui/react/macro';
import { updateSettingsCache } from '../../services/ApiService.js';
import { postSettings } from './api.js';
import { clearBackup, offsetRestoreFields, readBackup } from './offsetBackup.js';
import { PrimaryButton, SecondaryButton } from './Buttons.jsx';

// If a previous calibration run was interrupted (tab closed, sleep, Wi-Fi drop)
// before it could switch the pressure offset back on, a backup of the original
// settings is left in local storage. On open, offer to restore it.
export default function OffsetRestoreBanner() {
  const [backup] = useState(() => readBackup());
  const [done, setDone] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState(null);

  if (!backup || done) return null;

  const restore = async () => {
    setRestoring(true);
    setError(null);
    try {
      updateSettingsCache(await postSettings(offsetRestoreFields(backup)));
      clearBackup();
      setDone(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className='border-warning bg-warning/10 mb-4 rounded-md border p-3 text-sm'>
      <p className='mb-2'>
        <Trans>
          A calibration run didn't finish — restore offset settings turned off for calibration?
        </Trans>
      </p>
      {error && (
        <p className='text-error mb-2 text-xs'>
          <Trans>Couldn't restore automatically — set your offset in Settings. ({error})</Trans>
        </p>
      )}
      <div className='flex gap-2'>
        <PrimaryButton onClick={restore} disabled={restoring}>
          {restoring ? <Trans>Restoring…</Trans> : <Trans>Restore offset settings</Trans>}
        </PrimaryButton>
        <SecondaryButton onClick={() => setDone(true)}>
          <Trans>Dismiss</Trans>
        </SecondaryButton>
      </div>
    </div>
  );
}
