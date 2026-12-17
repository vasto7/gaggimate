
#ifndef CONSTANTS_H
#define CONSTANTS_H

constexpr int PING_INTERVAL = 2000; // keepalive ping cadence (ms); feeds the controller's connection watchdog
constexpr int PROGRESS_INTERVAL = 100;
constexpr int HOT_WATER_SAFETY_DURATION_MS = 120000;
constexpr int STEAM_SAFETY_DURATION_MS = 600000;
constexpr int BREW_MIN_DURATION_MS = 5000;
constexpr int BREW_MAX_DURATION_MS = 300000;
constexpr int BREW_SAFETY_DURATION_MS = BREW_MAX_DURATION_MS;
constexpr double BREW_MIN_VOLUMETRIC = 5.0;
constexpr int DEFAULT_FLUSH_DURATION_S = 5;
constexpr int MAX_FLUSH_DURATION_S = 60;
constexpr int FLUSH_HOLD_MAX_DURATION_S = 60; // safety cap for hold-to-flush (flush duration 0)
constexpr int FLUSH_DRAIN_DURATION_S = 1;     // valve stays open this long after the flush pump stops
constexpr double BREW_MAX_VOLUMETRIC = 250.0;
constexpr int DEFAULT_STANDBY_TIMEOUT_MS = 900000;
constexpr int MIN_TEMP = 0;
constexpr int MAX_TEMP = 160;
constexpr int DEFAULT_TEMPERATURE_OFFSET = 0;
constexpr float DEFAULT_PRESSURE_OFFSET = 0.0f;
// Flow-derived pressure offset. A spring-loaded mushroom valve's drop is a function of the flow
// through it, so a single constant is only correct at one flow rate. When enabled, the offset is
// interpolated from two measured (pressure, flow) points and capped at a third measured at 100%
// pump duty. Disabled by default; the constant offset above is used and behaviour is unchanged.
constexpr bool DEFAULT_PRESSURE_OFFSET_FLOW_DERIVED = false;
constexpr float DEFAULT_VALVE_CAL_P1 = 5.0f;   // suggested first calibration pressure (bar)
constexpr float DEFAULT_VALVE_CAL_F1 = 0.0f;   // measured flow there (g/s); 0 = not calibrated
constexpr float DEFAULT_VALVE_CAL_P2 = 6.0f;   // suggested second calibration pressure (bar)
constexpr float DEFAULT_VALVE_CAL_F2 = 0.0f;   // measured flow there (g/s); 0 = not calibrated
constexpr float DEFAULT_VALVE_CAL_PMAX = 0.0f; // pressure at 100% pump duty (bar); 0 = not calibrated
constexpr float DEFAULT_VALVE_CAL_FMAX = 0.0f; // flow at 100% pump duty (g/s); checked by the settings page
// Measurement temperatures for the three two-point-mode points, in degrees C. Record only - the
// model does not read them - but viscosity moves the measured flow, so they are what lets a
// calibration be reproduced or explained. 0 = not recorded. Mirrors the pump cal's pct1/pct2.
constexpr float DEFAULT_VALVE_CAL_T1 = 0.0f;
constexpr float DEFAULT_VALVE_CAL_T2 = 0.0f;
constexpr float DEFAULT_VALVE_CAL_TMAX = 0.0f;
// Plausibility band for the derived slope, bar per g/s. Outside this the calibration is almost
// certainly a typo (e.g. two flows one digit apart) and is rejected on save.
constexpr float VALVE_CAL_MIN_SLOPE = 0.3f;
constexpr float VALVE_CAL_MAX_SLOPE = 2.0f;
// Multi-point (piecewise) valve-drop model. The two-point line above is a chord through a curve
// that is genuinely curved, so it is correct only where it crosses the real characteristic. When
// the multipoint model is selected the offset instead follows a measured drop-vs-flow curve, held
// as a CSV of "drop,flow" pairs (see ValveCurve.h). The line above is kept and remains selectable.
constexpr bool DEFAULT_PRESSURE_OFFSET_MULTIPOINT = false;
constexpr char DEFAULT_VALVE_CURVE[] = "";  // empty = no curve measured
constexpr int DEFAULT_VALVE_CURVE_ID = 0;   // calibration counter, stamped into each shot's header
constexpr int VALVE_CURVE_MAX_POINTS = 16;  // including the 100%-duty cap point, which is the last
// Loose sanity bounds for the whole curve. Deliberately NOT the per-segment equivalent of the
// band above: this valve's own measured segments run 1.74, 0.71, 0.79, 0.46, 0.20, 0.74, 1.00
// bar per g/s, so a per-segment 0.3-2.0 band would reject the real machine. These apply to the
// overall chord only, and exist to catch nonsense rather than to judge valve shape.
constexpr float VALVE_CURVE_MIN_SLOPE = 0.05f; // bar per g/s, first point to last
constexpr float VALVE_CURVE_MAX_SLOPE = 5.0f;
constexpr float VALVE_CURVE_MAX_DROP = 20.0f; // bar; beyond this the figure is not a valve drop
constexpr float VALVE_CURVE_MAX_FLOW = 20.0f; // g/s
constexpr float DEFAULT_PRESSURE_SCALING = 16.0f;
constexpr char DEFAULT_PID[] = "58.397,1.027,249.055,0.0";
constexpr int DEFAULT_HEATER_HANDOVER_MS = 50;
constexpr int MIN_HEATER_HANDOVER_MS = 20;
constexpr int MAX_HEATER_HANDOVER_MS = 5000;
constexpr char DEFAULT_PUMP_MODEL_COEFFS[] = "10.205,5.521";
constexpr char DEFAULT_PUMP_SLIP_COEFFS[] = "0,0,0,0";
// Pump-flow calibration measured points (Custom pressures mode), recorded alongside the
// coefficients so the UI can report them and a run can reuse one. 0 = not recorded.
constexpr float DEFAULT_PUMP_CAL_P1 = 0.0f; // low-point pressure (bar)
constexpr float DEFAULT_PUMP_CAL_F1 = 0.0f; // low-point flow (g/s)
constexpr float DEFAULT_PUMP_CAL_P2 = 0.0f; // high-point pressure (bar)
constexpr float DEFAULT_PUMP_CAL_F2 = 0.0f; // high-point flow (g/s)
constexpr float DEFAULT_PUMP_CAL_T1 = 0.0f; // low-point measured temperature (C), record only
constexpr float DEFAULT_PUMP_CAL_T2 = 0.0f; // high-point measured temperature (C), record only
// User-settable pressure-control ceiling for a Custom calibration run (bar). Plain default; not
// derived from the sensor rating.
constexpr float DEFAULT_PUMP_CAL_MAX_PRESSURE = 15.0f;
constexpr int DEFAULT_PUMP_CAL_MEASURE_GRAMS = 65; // measurement volume cap (g), applied to every point
constexpr int MIN_PUMP_CAL_MEASURE_GRAMS = 20;     // floor: below this the window is too short for a reliable flow fit
constexpr int DEFAULT_PUMP_CAL_MEASURE_SECONDS =
    20; // measurement time cap (s), applied to every point; bounds thermoblock droop on the slow (high-pressure) points
constexpr int MIN_PUMP_CAL_MEASURE_SECONDS = 8; // floor for the settable time cap
constexpr char DEFAULT_MDNS_NAME[] = "gaggimate";
constexpr char DEFAULT_OTA_CHANNEL[] = "latest";
constexpr char DEFAULT_TIMEZONE[] = "Europe/Rome";
constexpr char DEFAULT_HOME_ASSISTANT_TOPIC[] = "homeassistant";
constexpr float DEFAULT_STEAM_PUMP_PERCENTAGE = 4.f;
constexpr float DEFAULT_STEAM_PUMP_CUTOFF = 2.f;
constexpr int WIFI_CONNECT_ATTEMPTS = 20;

constexpr float DEFAULT_COMMUTATION_GAIN = 0.7f;
constexpr float DEFAULT_CONVERGENCE_GAIN = 1.0f;
constexpr float DEFAULT_INTEGRAL_GAIN = 0.25f;

constexpr int MODE_STANDBY = 0;
constexpr int MODE_BREW = 1;
constexpr int MODE_STEAM = 2;
constexpr int MODE_WATER = 3;
constexpr int MODE_GRIND = 4;

// Alt Relay / SSR2 Function constants
constexpr int ALT_RELAY_NONE = 0;
constexpr int ALT_RELAY_GRIND = 1;
constexpr int ALT_RELAY_STEAM_BOILER = 2;

constexpr int WIFI_CONNECT_TIMEOUT_MS = 30000;
constexpr int DEFAULT_WIFI_AP_TIMEOUT_MS = 600000;
constexpr int DEFAULT_WIFI_AP_PASSWORD_LENGTH = 10; // generated AP password length (alphanumeric)
constexpr int WIFI_AP_PASSWORD_MIN_LENGTH = 8;      // WPA2 minimum passphrase length

#endif // CONSTANTS_H
