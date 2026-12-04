// Feature-scoped constants for the calibration state machine and I/O timing.
// Kept in the feature folder because none of these are meaningful elsewhere.

export const PHASE = Object.freeze({
  IDLE: 'idle',
  RUNNING: 'running',
  ANALYZING: 'analyzing',
  DONE: 'done',
  ERROR: 'error',
});

export const MODE_BREW = 1;
export const SHOT_END_TIMEOUT_MS = 5 * 60 * 1000;
export const POST_MODE_SETTLE_MS = 1500;
// Extended recording (scale settling) delays the index entry by up to ~3 s after the pump stops.
export const SHOT_SAVED_POLL_RETRIES = 15;
export const SHOT_SAVED_POLL_DELAY_MS = 1000;
export const SLOG_FETCH_RETRIES = 20;
export const SLOG_FETCH_DELAY_MS = 1000;

// "Custom pressures" mode (Mode 2): the pump runs open-loop at 100% duty and
// the user captures two points by hand.
export const CUSTOM_PRECAPTURE_MS = 45 * 1000; // pump auto-stops if no capture is started
export const CUSTOM_MEASURE_GRAMS = 50; // target grams collected per measurement
export const CUSTOM_MEASURE_CAP_MS = 75 * 1000; // hard cap on a single measurement window
export const CUSTOM_SAMPLE_INTERVAL_MS = 250; // how often we sample live weight/pressure
