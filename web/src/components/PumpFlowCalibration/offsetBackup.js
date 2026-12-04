// Shared helpers for turning the pressure offset off during a calibration run
// and getting it back on afterwards — safely.
//
// Two problems this solves:
//  - The restore normally runs in the browser at the end of a run. If the tab
//    closes, the laptop sleeps, or Wi-Fi drops mid-run, the machine is left
//    with the offset off and no warning. So we also stash the original values
//    in localStorage; the page offers to restore them on next open.
//  - "pressureOffsetFlowDerived" only exists on builds with the flow-derived
//    offset (PR #1080 / this fork). On clean upstream firmware the field is
//    absent, so we only ever touch fields that are actually present.

const KEY = 'gm-pump-cal-offset-backup';

// Keep only the offset fields that exist on this build.
export function snapshotOffset(liveSettings) {
  const snap = {};
  if (liveSettings && 'pressureOffset' in liveSettings) {
    snap.pressureOffset = liveSettings.pressureOffset;
  }
  if (liveSettings && 'pressureOffsetFlowDerived' in liveSettings) {
    snap.pressureOffsetFlowDerived = liveSettings.pressureOffsetFlowDerived;
  }
  return snap;
}

// POST fields that turn the offset off, for whichever fields are present.
export function offsetOffFields(snap) {
  const f = {};
  if ('pressureOffset' in snap) f.pressureOffset = '0';
  if ('pressureOffsetFlowDerived' in snap) f.pressureOffsetFlowDerived = 'false';
  return f;
}

// POST fields that restore the snapshot, for whichever fields are present.
export function offsetRestoreFields(snap) {
  const f = {};
  if (snap && 'pressureOffset' in snap) f.pressureOffset = String(snap.pressureOffset);
  if (snap && 'pressureOffsetFlowDerived' in snap) {
    f.pressureOffsetFlowDerived = String(snap.pressureOffsetFlowDerived);
  }
  return f;
}

export function saveBackup(snap) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...snap, ts: Date.now() }));
  } catch {
    // localStorage may be unavailable; the in-page finally restore still runs.
  }
}

export function readBackup() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || (!('pressureOffset' in parsed) && !('pressureOffsetFlowDerived' in parsed))) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearBackup() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}
