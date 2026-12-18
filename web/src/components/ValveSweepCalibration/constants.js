// Feature-scoped constants for the mushroom-valve sweep. Browser-side only: these are not stored
// on the machine, so the sweep adds no settings beyond the curve itself and its calibration
// counter. If they need to become user settings later, follow the pump cal's pcgl/pcgh pattern.

export const SWEEP_STEP = Object.freeze({
  IDLE: 'idle',
  WAIT_SCALE: 'wait-scale',
  HEATING: 'heating',
  SWEEPING: 'sweeping',
  REVIEW: 'review',
  ERROR: 'error',
});

export const VALVE_SWEEP_PROFILE_ID = 'valve-sweep-calibration';

// The staircase. Starting near zero is deliberate: the steps below the valve's cracking pressure
// pass no water, and that is how the sweep FINDS where the valve opens rather than assuming it.
// They cost time but no water, and nothing is stored for them. Raise the start to skip them.
export const SWEEP_START_BAR = 0.5;
export const SWEEP_STEP_BAR = 0.5;
// The ceiling only bounds the march; the sweep normally ends before it, at the step where the pump
// pins at 100% and cannot hold the target — that step is the cap.
export const SWEEP_MAX_BAR = 10.0;

// Per step: settle, then the window. The window is the LONGER of these two, so the low steps get
// enough time and the high steps enough water. See analyzeValveWindow.
export const SWEEP_SETTLE_MS = 5000;
export const SWEEP_MIN_SECONDS = 25;
export const SWEEP_MIN_GRAMS = 50;
// How long to watch before calling a step dry. Generous enough that a slow trickle just above
// cracking is not mistaken for a closed valve.
export const SWEEP_PROBE_MS = 9000;
export const SWEEP_DRY_GRAMS = 1.0;
// Safety stop for the measurement itself, in case the weight never reaches either minimum.
export const SWEEP_MEASURE_CAP_MS = 90 * 1000;
// Pump off between steps: lets the group drain, lets you empty the cup, and lets temperature
// recover, so every step is measured in the same state.
export const SWEEP_BETWEEN_STEPS_MS = 3000;

// If the scale stays disconnected this long while the pump runs, stop the step and fail. Mirrors
// CUSTOM_SCALE_DROP_GRACE_MS in the pump cal, and matters more here: the sweep decides a step is
// "below cracking" by watching for weight that never arrives, so a dropped scale would otherwise be
// recorded as a dry step rather than a failure — a wrong curve instead of a failed run. The short
// grace rides out a single-frame BLE blip.
export const SWEEP_SCALE_DROP_GRACE_MS = 1500;

export const SWEEP_SAMPLE_INTERVAL_MS = 250;
export const SWEEP_SPLIT_HALF_TOL = 0.06;
// The machine failing to reach its target by more than this is the pin — the primary, model-free
// signal that the valve is full open and the pump is saturated.
export const SWEEP_PIN_PRESSURE_TOL = 0.15;
export const SWEEP_PIN_DUTY = 0.98;

// Measurement temperature. Viscosity moves the measured flow, so the sweep is taken at brew
// temperature and the figure is recorded with every point.
export const SWEEP_DEFAULT_TEMP_C = 93;
export const SWEEP_TEMP_TOLERANCE_C = 5;
export const SWEEP_TEMP_STABLE_MS = 3000;
export const SWEEP_TEMP_WATCH_MS = 500;
// Above this, water flashes to steam on the way out and the scale reads low.
export const SWEEP_MAX_TEMP_C = 95;

// Firmware-enforced run cap for one step's profile phase. Bounds the pour if the browser or Wi-Fi
// drops mid-step; every normal stop comes from a browser timer well before this. Kept at or under
// the budget the browser can actually use (settle + measurement cap + margin).
export const SWEEP_PHASE_DURATION_S = 115;
