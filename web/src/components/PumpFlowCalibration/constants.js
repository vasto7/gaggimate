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
// Longer than that for the Finish-Calculation recovery: after a client drop the machine keeps
// pumping to its own ~125 s cap and only saves the run when that ends, so the shot can appear well
// after the connection is back. The poll shows progress and can be cancelled, so a patient wait
// beats failing early and making the user tap Finish again.
export const SHOT_SAVED_POLL_RETRIES = 30;
export const SHOT_SAVED_POLL_DELAY_MS = 1000;
export const SLOG_FETCH_RETRIES = 20;
export const SLOG_FETCH_DELAY_MS = 1000;
// A dropped connection makes fetch() reject with "Failed to fetch" rather than return a non-ok
// response, so the status-based retries above never see it. The ESP32's HTTP server can briefly stop
// answering right after a long pump run (flash flush, Wi-Fi/mDNS hiccup, or a watchdog/brownout
// reset), which would otherwise abort a run whose .slog is already safe on the device. Ride it out.
export const NET_RETRIES = 5;
export const NET_RETRY_DELAY_MS = 1000;

// "Custom pressures" mode (Mode 2): the user captures two points by hand while
// the pump runs under pressure control at a safe ceiling.
export const CUSTOM_PRECAPTURE_MS = 45 * 1000; // live-grams poll also auto-stops after this if no flow
// Measurement window — the pump auto-stops at the volume cap OR the time cap, whichever comes first,
// and the fit reads that same span (from the Measure press to the stop). Both caps apply to every
// point; the point's own flow decides which one binds. The volume cap stops a fast (low-pressure)
// point — it reaches 65 g in ~13 s. The time cap governs a slow (high-pressure) point, where a fixed
// volume target would drag the run out to ~28 s while the thermoblock cools ~0.25 C/s, measuring that
// point several degrees cooler than a fast one. Capping the time holds every point to a similar
// temperature span regardless of flow, which is what the fit needs. Both are machine settings the
// user can override in Pump settings; these are the defaults used when nothing is stored.
export const CUSTOM_MEASURE_GRAMS = 65; // default measurement volume cap (g), applied to every point
export const CUSTOM_MEASURE_WINDOW_MS = 20 * 1000; // default measurement time cap after Measure (ms)
export const CUSTOM_MIN_SECONDS = 8; // floor for the settable time cap (mirrors firmware MIN_PUMP_CAL_MEASURE_SECONDS)
export const CUSTOM_MEASURE_CAP_MS = 90 * 1000; // hard safety after Measure: stop and capture whatever's collected
export const CUSTOM_SETTLE_CAP_MS = 45 * 1000; // safety before Measure: stop if it runs unattended. Kept at/under the firmware run cap's ~45 s pre-capture budget (the old 180 s was unreachable — the 125 s firmware cap always fired first — and only lengthened a lost-connection pour).
export const CUSTOM_SAMPLE_INTERVAL_MS = 250; // live progress poll (the fit itself reads the 250 ms log)
// If the scale stays disconnected this long while the pump is running, stop the run and fail: the
// measurement window needs an unbroken scale, so a dropped scale makes the run unusable. Cutting the
// pour here (instead of waiting for the settle/measure cap) saves the water that would otherwise pour
// with no usable reading. The short grace rides out a single-frame BLE blip before aborting.
export const CUSTOM_SCALE_DROP_GRACE_MS = 1500;
export const CUSTOM_MIN_GRAMS = 20; // the time cap won't stop the pump below this, and a captured window under it is flagged low-confidence (also the settable-volume floor). 20 g pins the least-squares flow to ~0.5% on the logged high points, so it, not 40, is the real confidence floor; 40 would flag every time-capped high point.
// Flow steadiness is the real gate: the first/second-half flow (least-squares slope of each half)
// must agree within this fraction. 6% clears the scale-quantization floor (a clean capture reads
// ~3% from 0.1 g steps) while catching a real drift like a mid-window temperature crash (~8%).
export const CUSTOM_SPLIT_HALF_TOL = 0.06;
// Pressure trend is a loose coordinate guard, not the gate: the least-squares pressure trend across
// the window, as a fraction of mean pressure, must stay under this. Relative (not a flat bar value)
// so it isn't over-tight at the low point, where mean pressure is small. Catches a window that leaked
// into the pressure ramp; flow steadiness catches everything else.
export const CUSTOM_PRESSURE_TREND_TOL = 0.04;
// Fallback pressure-control ceiling when the machine has no stored pumpCalMaxPressure (the default
// is 15 bar; the setting is user-editable). The run holds the pump against this ceiling; below it
// the restriction the user fits keeps the pump saturated at 100% duty for the measurement.
export const CUSTOM_MAX_PRESSURE_BAR = 15;
// Default per-point measurement temperature. 25 C matches the guided mode and
// means "don't actively heat" — the machine runs at whatever it is soaked to.
// Raise a point's value to have the heater actively hold a brew temperature;
// keep it under ~95 C on the wand path (water flashes to steam above that).
// Temperatures are already offset-corrected on screen and in the status.
export const CUSTOM_DEFAULT_TEMP_C = 25;
export const CUSTOM_TEMP_TOLERANCE_C = 5; // "at temperature" band when heating up (matches the brew preheat feel)
export const CUSTOM_TEMP_STABLE_MS = 3 * 1000; // hold within the band this long so it can't fire mid-ramp
export const CUSTOM_TEMP_WATCH_MS = 500; // temperature poll interval while heating
export const CUSTOM_WAND_HOT_WARN_C = 93; // suggest running water to cool below the steam-flash point
// Hard refusal: above this, water flashes to steam on the way out (e.g. right
// after steaming), so the scale reads low and the capacity comes out low. Block
// Start pump until it cools.
export const CUSTOM_MAX_TEMP_C = 95;
