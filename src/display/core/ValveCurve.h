#ifndef VALVE_CURVE_H
#define VALVE_CURVE_H

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <display/core/constants.h>

// Multi-point (piecewise-linear) mushroom-valve pressure offset.
//
// The two-point model in ValveOffset.h fits a straight line to a characteristic that is genuinely
// curved, so it is exactly right at the two flows where the chord crosses the real curve and wrong
// either side of them. On a DeLonghi ECP the chord slope is ~0.641 bar per g/s against a true local
// slope of 0.71-0.79 in the 0.5-2.0 g/s band a shot lives in - it under-corrects there - while above
// ~2.9 g/s the true slope falls to 0.20 and the same line over-corrects. One slope cannot be both.
//
// This model stores the measured curve instead: N (drop, flow) points taken by sweeping the target
// pressure in 0.5 bar steps with no portafilter, and interpolates between them.
//
//   below the first point   hold flat at its drop. The sub-cracking region is hysteretic (this
//                           valve closes ~3.1 bar and opens ~4.0), so it is not single-valued and
//                           extrapolating a slope into it would be inventing data.
//   between points          linear interpolation.
//   at or above the last    clamp to it. The last point IS the cap - it is the step where the pump
//                           pinned at 100% duty and the valve sat full open - so no separate pMax.
//
// Piecewise-linear is continuous in value, so the offset never steps as flow crosses a knot; only
// its rate of change kinks. Nothing downstream sees a discontinuity.
//
// Kept free-standing and header-only, with no Arduino or ESP-IDF dependency, so it can be unit
// tested natively (see test/test_valve_curve). Same discipline as ValveOffset.h: if the curve is
// incomplete or implausible, fall back to the fixed offset rather than act on a model that cannot
// be trusted. The registry is writable over the API and survives downgrades, so nothing here
// trusts what it is handed.

struct ValveCurve {
    float drop[VALVE_CURVE_MAX_POINTS]; // bar, system frame - what the valve eats at this flow
    float flow[VALVE_CURVE_MAX_POINTS]; // g/s
    int count = 0;
};

// A curve that can be used. Note what is deliberately NOT checked: the per-segment slope. This
// valve's real segments span 0.20 to 1.74 bar per g/s, so applying the two-point model's 0.3-2.0
// band per segment would reject the very machine the feature exists for. Shape is judged in the
// calibration UI, which can flag an odd segment to the user; it is not grounds for the firmware to
// throw the whole curve away mid-shot.
inline bool valveCurveValid(const ValveCurve &c) {
    // One point is a constant, not a curve, and is far more likely to be a half-written setting
    // than a deliberate choice.
    if (c.count < 2 || c.count > VALVE_CURVE_MAX_POINTS)
        return false;
    for (int i = 0; i < c.count; ++i) {
        if (!std::isfinite(c.drop[i]) || !std::isfinite(c.flow[i]))
            return false;
        if (c.drop[i] > VALVE_CURVE_MAX_DROP || c.flow[i] > VALVE_CURVE_MAX_FLOW)
            return false;
    }
    // Zero is the uncalibrated default, not a measurement - the same reasoning as valveOffsetAt's
    // f1/p1 guards. A valve passes nothing at or below cracking, so its first measured point sits
    // above both zeros.
    if (!(c.flow[0] > 0.0f))
        return false;
    if (!(c.drop[0] > 0.0f))
        return false;
    for (int i = 1; i < c.count; ++i) {
        // Strictly increasing flow: equal flows would divide by zero on interpolation, and a
        // decreasing flow means the points were stored out of order.
        if (!(c.flow[i] > c.flow[i - 1]))
            return false;
        // A regulator's drop never falls as more passes through it. Equal is allowed - a nearly
        // flat segment is real on this valve.
        if (c.drop[i] < c.drop[i - 1])
            return false;
    }
    const float chord = (c.drop[c.count - 1] - c.drop[0]) / (c.flow[c.count - 1] - c.flow[0]);
    if (chord < VALVE_CURVE_MIN_SLOPE || chord > VALVE_CURVE_MAX_SLOPE)
        return false;
    return true;
}

//   flow         current pump flow, g/s (the firmware's own estimate)
//   curve        the measured drop-vs-flow points, lowest flow first
//   fixedOffset  the constant Pressure Offset setting, returned whenever the model is unusable
//   flowDerived  whether the user enabled varying the offset with flow
//
// Returns the offset in bar to add to the brew pressure target and subtract from readings.
inline float valveCurveOffsetAt(float flow, const ValveCurve &curve, float fixedOffset, bool flowDerived) {
    if (!flowDerived)
        return fixedOffset;
    if (!valveCurveValid(curve))
        return fixedOffset;
    if (!std::isfinite(flow))
        return fixedOffset;
    // A negative reading must not invert the model; treat it as no flow.
    const float q = std::max(0.0f, flow);
    const int n = curve.count;
    if (q <= curve.flow[0])
        return std::max(0.0f, curve.drop[0]); // flat below the first measured point
    if (q >= curve.flow[n - 1])
        return std::max(0.0f, curve.drop[n - 1]); // the last point is the cap
    for (int i = 1; i < n; ++i) {
        if (q <= curve.flow[i]) {
            const float span = curve.flow[i] - curve.flow[i - 1];
            const float t = (q - curve.flow[i - 1]) / span;
            return std::max(0.0f, curve.drop[i - 1] + t * (curve.drop[i] - curve.drop[i - 1]));
        }
    }
    return std::max(0.0f, curve.drop[n - 1]); // unreachable while flow is sorted
}

// Parses the stored representation: "drop,flow,temp;drop,flow,temp;..." in bar, g/s and degrees C,
// lowest flow first, as the settings page writes it. The temperature is a record of the conditions
// a point was measured under - viscosity moves the measured flow, so it matters for reproducing a
// calibration - but it plays no part in the model, so it is parsed past and discarded here. The
// third field is optional: a hand-typed "drop,flow" pair is accepted with no temperature. One string rather than a field per number means the whole curve
// arrives in a single registry write, so a mid-shot save can never be read half-applied - the
// atomicity the two-point model's six separate fields do not have.
//
// Returns false and leaves count at 0 for anything malformed; an empty string is "no curve", which
// is also false. Validity of the numbers themselves is valveCurveValid's job, not this one's.
//
// Must never be called per sample: parse once when the setting changes and keep the result.
inline bool valveCurveParse(const char *csv, ValveCurve &out) {
    out.count = 0;
    if (csv == nullptr)
        return false;
    const char *s = csv;
    for (;;) {
        while (*s == ' ' || *s == '\t' || *s == ';')
            ++s;
        if (*s == '\0')
            break;
        char *end = nullptr;
        const float drop = std::strtof(s, &end);
        if (end == s)
            return false; // not a number where a drop was due
        s = end;
        while (*s == ' ' || *s == '\t')
            ++s;
        if (*s != ',')
            return false; // a point is a pair; a lone number is not one
        ++s;
        const float flow = std::strtof(s, &end);
        if (end == s)
            return false;
        s = end;
        if (out.count >= VALVE_CURVE_MAX_POINTS) {
            out.count = 0;
            return false; // more points than the model holds - refuse rather than silently truncate
        }
        out.drop[out.count] = drop;
        out.flow[out.count] = flow;
        ++out.count;
        while (*s == ' ' || *s == '\t')
            ++s;
        if (*s == ',') {
            // Optional third field: the measurement temperature. Recorded by the page, not used
            // by the model, so it is consumed and dropped rather than stored.
            ++s;
            (void)std::strtof(s, &end);
            if (end == s)
                return false;
            s = end;
            while (*s == ' ' || *s == '\t')
                ++s;
        }
        if (*s != ';' && *s != '\0')
            return false; // trailing junk after a point
    }
    return out.count > 0;
}

#endif // VALVE_CURVE_H
