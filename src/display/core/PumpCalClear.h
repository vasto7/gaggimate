#ifndef PUMP_CAL_CLEAR_H
#define PUMP_CAL_CLEAR_H

#include <cmath>

// Decides whether to clear the stored pump-flow calibration points when the settings page is saved.
//
// The pump-flow coefficients are the single source of truth the controller uses; the measured
// points (if any) are only a record of how those coefficients were obtained. When the user edits
// the coefficients by hand, the stored points no longer describe them and must be cleared, or the
// UI would show points that don't match the active coefficients.
//
// The settings page posts every field on any save, so a hand edit arrives as "changed coefficients
// plus the same points as before"; a calibration run arrives as "changed coefficients plus new
// points"; a guided run posts only coefficients (no point fields at all); an unrelated save leaves
// the coefficients untouched. The rule: clear when the coefficients changed and the points did not.
//
// Equality is exact because points are stored and posted at 3 dp (see Settings::setPumpCal*); this
// header rounds the same way, so a stored value that once carried extra precision cannot read as
// "changed" against its own 3 dp echo.
//
// Header-only and dependency-free so it can be unit tested natively (see test/test_pump_cal_clear).

struct PumpCalPoints {
    float p1 = 0.0f;
    float f1 = 0.0f;
    float p2 = 0.0f;
    float f2 = 0.0f;
    float t1 = 0.0f;
    float t2 = 0.0f;
};

inline float pumpCalRound3(float v) {
    return std::isfinite(v) ? static_cast<float>(std::round(static_cast<double>(v) * 1000.0) / 1000.0) : v;
}

inline bool pumpCalPointsEqual(const PumpCalPoints &a, const PumpCalPoints &b) {
    return pumpCalRound3(a.p1) == pumpCalRound3(b.p1) && pumpCalRound3(a.f1) == pumpCalRound3(b.f1) &&
           pumpCalRound3(a.p2) == pumpCalRound3(b.p2) && pumpCalRound3(a.f2) == pumpCalRound3(b.f2) &&
           pumpCalRound3(a.t1) == pumpCalRound3(b.t1) && pumpCalRound3(a.t2) == pumpCalRound3(b.t2);
}

// coeffsChanged: the posted pumpModelCoeffs differs from the stored value.
// pointsPosted:  the POST included at least one pump-cal point field.
// stored/posted: the point values before the save and as posted (unposted fields should be filled
//                with the stored value by the caller, so they compare equal).
// Returns true when the stored points should be cleared.
inline bool shouldClearPumpCalPoints(bool coeffsChanged, bool pointsPosted, const PumpCalPoints &stored,
                                     const PumpCalPoints &posted) {
    if (!coeffsChanged)
        return false; // coefficients untouched -> nothing to invalidate
    if (!pointsPosted)
        return true;                           // guided run posts only coefficients -> clear
    return pumpCalPointsEqual(stored, posted); // hand edit (points unchanged) -> clear; cal run (changed) -> keep
}

#endif // PUMP_CAL_CLEAR_H
