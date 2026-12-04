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

// "Custom pressures" mode (Mode 2): the user captures two points by hand while
// the pump runs under pressure control at a safe ceiling.
export const CUSTOM_PRECAPTURE_MS = 45 * 1000; // pump auto-stops if no capture is started
export const CUSTOM_MEASURE_GRAMS = 50; // target grams collected per measurement
export const CUSTOM_MEASURE_CAP_MS = 75 * 1000; // hard cap on a single measurement window
export const CUSTOM_SAMPLE_INTERVAL_MS = 200; // how often we sample live weight/pressure
// Safety ceiling: the profile runs under pressure control at this target, so the
// firmware caps system pressure here (sensor is rated 16 bar) even if the browser
// drops. Below it the restriction keeps the pump saturated at 100% duty for the
// measurement. A per-machine/settable max is a future enhancement.
export const CUSTOM_MAX_PRESSURE_BAR = 15;
// Default per-point measurement temperature. 25 C matches the guided mode and
// means "don't actively heat" — the machine runs at whatever it is soaked to.
// Raise a point's value to have the heater actively hold a brew temperature;
// keep it under ~95 C on the wand path (water flashes to steam above that).
// Temperatures are already offset-corrected on screen and in the status.
export const CUSTOM_DEFAULT_TEMP_C = 25;
export const CUSTOM_TEMP_TOLERANCE_C = 2; // "at temperature" band
export const CUSTOM_TEMP_STABLE_MS = 10 * 1000; // must hold within band this long after heating up
export const CUSTOM_TEMP_WATCH_MS = 500; // temperature poll interval while heating
export const CUSTOM_WAND_HOT_WARN_C = 93; // suggest running water to cool below the steam-flash point
// Hard refusal: above this, water flashes to steam on the way out (e.g. right
// after steaming), so the scale reads low and the capacity comes out low. Block
// Start pump until it cools.
export const CUSTOM_MAX_TEMP_C = 95;
