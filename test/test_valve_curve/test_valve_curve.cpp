// Unit tests: multi-point (piecewise) mushroom-valve pressure offset (ValveCurve.h).
// Host-side, no ESP32/Arduino runtime - pio test -e native -f test_valve_curve.
//
// The fixture is what the automatic sweep produces on a DeLonghi ECP 3420: the target pressure
// stepped in 0.5 bar increments with no portafilter, each step held below 100% pump duty, and a
// final point where the pump pinned at 100% and the valve sat full open. That last point is the
// cap; the model has no separate ceiling.

#include <unity.h>

#include <cmath>
#include <cstdio>
#include <limits>

#include "display/core/ValveCurve.h"
#include "display/core/ValveOffset.h"

static constexpr float FIXED = 5.0f; // the fallback constant offset

// A measured sweep: drop (bar, system frame) against flow (g/s), lowest flow first.
static ValveCurve measured() {
    ValveCurve c{};
    const float drops[] = {4.50f, 5.00f, 5.50f, 6.00f, 6.50f, 6.835f};
    const float flows[] = {0.50f, 1.11f, 1.80f, 2.67f, 4.10f, 4.609f};
    c.count = 6;
    for (int i = 0; i < c.count; ++i) {
        c.drop[i] = drops[i];
        c.flow[i] = flows[i];
    }
    return c;
}

static float at(float flow) { return valveCurveOffsetAt(flow, measured(), FIXED, true); }

// --- constant mode is untouched --------------------------------------------------------------

void test_constant_mode_ignores_the_curve(void) {
    for (float q : {0.0f, 1.0f, 2.0f, 9.9f}) {
        TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(q, measured(), FIXED, false));
    }
}

void test_constant_mode_passes_zero_through(void) {
    TEST_ASSERT_EQUAL_FLOAT(0.0f, valveCurveOffsetAt(1.5f, measured(), 0.0f, false));
}

// --- the curve itself ------------------------------------------------------------------------

void test_passes_through_every_measured_point(void) {
    const ValveCurve c = measured();
    for (int i = 0; i < c.count; ++i) {
        TEST_ASSERT_FLOAT_WITHIN(0.0005f, c.drop[i], at(c.flow[i]));
    }
}

void test_interpolates_linearly_between_points(void) {
    // Halfway along the 1.11 -> 1.80 g/s segment is halfway between 5.00 and 5.50 bar.
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 5.25f, at(0.5f * (1.11f + 1.80f)));
    // And a quarter of the way along 2.67 -> 4.10.
    const float q = 2.67f + 0.25f * (4.10f - 2.67f);
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 6.00f + 0.25f * (6.50f - 6.00f), at(q));
}

void test_holds_flat_below_the_first_point(void) {
    // The sub-cracking region is hysteretic, so the model does not extrapolate into it.
    for (float q : {0.0f, 0.1f, 0.25f, 0.49f}) {
        TEST_ASSERT_FLOAT_WITHIN(0.0005f, 4.50f, at(q));
    }
}

void test_clamps_at_the_last_point_which_is_the_cap(void) {
    for (float q : {4.609f, 5.0f, 8.0f, 50.0f}) {
        TEST_ASSERT_FLOAT_WITHIN(0.0005f, 6.835f, at(q));
    }
}

void test_offset_never_falls_as_flow_rises(void) {
    float previous = -1.0f;
    for (float q = 0.0f; q <= 6.0f; q += 0.05f) {
        const float v = at(q);
        TEST_ASSERT_TRUE(v >= previous - 1e-6f);
        previous = v;
    }
}

void test_offset_never_goes_negative(void) {
    for (float q = -2.0f; q <= 6.0f; q += 0.25f) {
        TEST_ASSERT_TRUE(at(q) >= 0.0f);
    }
}

void test_negative_flow_does_not_invert_the_offset(void) {
    // Clamped to zero flow, which lands in the flat region below the first point.
    TEST_ASSERT_FLOAT_WITHIN(0.0005f, at(0.0f), at(-3.0f));
}

// --- the point of the feature ------------------------------------------------------------------

void test_a_shallow_segment_outside_the_two_point_band_is_accepted(void) {
    // This machine's real 2.90 -> 3.87 g/s segment runs at 0.20 bar per g/s, well under the
    // two-point model's 0.3 lower bound. Applying that band per segment would reject the very
    // valve this feature exists for, so the curve must accept it.
    ValveCurve c{};
    c.count = 4;
    const float drops[] = {5.06f, 5.58f, 6.06f, 6.25f};
    const float flows[] = {1.19f, 1.85f, 2.90f, 3.87f};
    for (int i = 0; i < c.count; ++i) {
        c.drop[i] = drops[i];
        c.flow[i] = flows[i];
    }
    TEST_ASSERT_TRUE(valveCurveValid(c));
    const float segmentSlope = (6.25f - 6.06f) / (3.87f - 2.90f);
    TEST_ASSERT_TRUE(segmentSlope < VALVE_CAL_MIN_SLOPE); // would fail the two-point band
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 6.25f, valveCurveOffsetAt(3.87f, c, FIXED, true));
}

void test_tracks_the_measured_curve_closer_than_the_two_point_line(void) {
    // Against the full measured characteristic, in the 0.5-2.0 g/s band a shot lives in. The
    // chord under-corrects there because it is fitted across a wider span than the shot uses;
    // the piecewise model is the measurement.
    const float trueFlow[] = {1.19f, 1.85f};
    const float trueDrop[] = {5.06f, 5.58f};
    for (int i = 0; i < 2; ++i) {
        const float piecewise = std::fabs(at(trueFlow[i]) - trueDrop[i]);
        const float line = std::fabs(valveOffsetAt(trueFlow[i], FIXED, true, 5.0f, 1.110f, 6.0f, 2.670f, 6.84f) -
                                     trueDrop[i]);
        TEST_ASSERT_TRUE(piecewise <= line);
    }
}

// --- guards: every failure returns the fixed offset ---------------------------------------------

void test_empty_curve_falls_back(void) {
    ValveCurve c{};
    c.count = 0;
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(1.5f, c, FIXED, true));
}

void test_single_point_falls_back(void) {
    // A lone point is a constant, not a curve, and is far more likely half-written settings.
    ValveCurve c{};
    c.count = 1;
    c.drop[0] = 5.0f;
    c.flow[0] = 1.0f;
    TEST_ASSERT_FALSE(valveCurveValid(c));
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(1.5f, c, FIXED, true));
}

void test_non_finite_point_falls_back(void) {
    ValveCurve c = measured();
    c.drop[2] = std::numeric_limits<float>::quiet_NaN();
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(1.5f, c, FIXED, true));
    c = measured();
    c.flow[3] = std::numeric_limits<float>::infinity();
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(1.5f, c, FIXED, true));
}

void test_unset_first_point_falls_back(void) {
    // Zero is the uncalibrated default, not a measurement.
    ValveCurve c = measured();
    c.flow[0] = 0.0f;
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(1.5f, c, FIXED, true));
    c = measured();
    c.drop[0] = 0.0f;
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(1.5f, c, FIXED, true));
}

void test_non_increasing_flow_falls_back(void) {
    ValveCurve c = measured();
    c.flow[3] = c.flow[2]; // equal would divide by zero on interpolation
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(1.5f, c, FIXED, true));
    c = measured();
    c.flow[3] = c.flow[2] - 0.1f; // out of order
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(1.5f, c, FIXED, true));
}

void test_falling_drop_falls_back(void) {
    ValveCurve c = measured();
    c.drop[4] = c.drop[3] - 0.5f; // a regulator's drop never falls as more passes through it
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(1.5f, c, FIXED, true));
}

void test_equal_drops_are_allowed(void) {
    // A nearly flat segment is real on this valve, so equal is not an error.
    ValveCurve c = measured();
    c.drop[4] = c.drop[3];
    TEST_ASSERT_TRUE(valveCurveValid(c));
}

void test_implausible_overall_chord_falls_back(void) {
    ValveCurve c{};
    c.count = 2;
    c.drop[0] = 5.0f;
    c.flow[0] = 1.0f;
    c.drop[1] = 5.001f; // essentially flat across the whole range
    c.flow[1] = 4.0f;
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(2.0f, c, FIXED, true));
    // Absurdly steep. The band is deliberately permissive - rejecting a real valve mid-shot is
    // the worse failure - so this has to be nonsense to trip it, which is the intent.
    c.drop[1] = 19.0f;
    c.flow[1] = 1.5f;
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(1.2f, c, FIXED, true));
}

void test_out_of_range_magnitudes_fall_back(void) {
    ValveCurve c = measured();
    c.drop[5] = 25.0f; // not a valve drop
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(1.5f, c, FIXED, true));
    c = measured();
    c.flow[5] = 25.0f;
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(1.5f, c, FIXED, true));
}

void test_non_finite_flow_falls_back(void) {
    TEST_ASSERT_EQUAL_FLOAT(FIXED, valveCurveOffsetAt(std::numeric_limits<float>::quiet_NaN(), measured(), FIXED, true));
}

// --- the stored representation ------------------------------------------------------------------

void test_parses_a_stored_curve(void) {
    ValveCurve c{};
    TEST_ASSERT_TRUE(valveCurveParse("4.500,0.500;5.000,1.110;6.835,4.609", c));
    TEST_ASSERT_EQUAL_INT(3, c.count);
    TEST_ASSERT_FLOAT_WITHIN(0.0005f, 4.5f, c.drop[0]);
    TEST_ASSERT_FLOAT_WITHIN(0.0005f, 0.5f, c.flow[0]);
    TEST_ASSERT_FLOAT_WITHIN(0.0005f, 6.835f, c.drop[2]);
    TEST_ASSERT_FLOAT_WITHIN(0.0005f, 4.609f, c.flow[2]);
}

void test_parse_tolerates_whitespace_and_a_trailing_separator(void) {
    ValveCurve c{};
    TEST_ASSERT_TRUE(valveCurveParse(" 5.000 , 1.110 ; 6.000 , 2.670 ; ", c));
    TEST_ASSERT_EQUAL_INT(2, c.count);
}

void test_parse_rejects_an_empty_or_malformed_string(void) {
    ValveCurve c{};
    TEST_ASSERT_FALSE(valveCurveParse("", c));       // a cleared field reaches us as empty
    TEST_ASSERT_FALSE(valveCurveParse(nullptr, c));
    TEST_ASSERT_FALSE(valveCurveParse("5.0", c));    // a lone number is not a point
    TEST_ASSERT_FALSE(valveCurveParse("5.0,", c));   // pair with no flow
    TEST_ASSERT_FALSE(valveCurveParse("5.0,1.1 x", c)); // trailing junk
    TEST_ASSERT_FALSE(valveCurveParse("abc", c));
    TEST_ASSERT_EQUAL_INT(0, c.count);
}

void test_parse_refuses_more_points_than_the_model_holds(void) {
    // Refuse rather than silently truncate: a truncated curve would still look valid and would
    // cap the offset at whatever point happened to survive.
    char buf[512];
    int n = 0;
    buf[0] = '\0';
    for (int i = 0; i < VALVE_CURVE_MAX_POINTS + 2; ++i) {
        n += std::snprintf(buf + n, sizeof(buf) - n, "%s%.3f,%.3f", i ? ";" : "", 4.0 + 0.1 * i, 0.5 + 0.1 * i);
    }
    ValveCurve c{};
    TEST_ASSERT_FALSE(valveCurveParse(buf, c));
    TEST_ASSERT_EQUAL_INT(0, c.count);
}

void test_a_parsed_curve_evaluates(void) {
    ValveCurve c{};
    TEST_ASSERT_TRUE(valveCurveParse("4.500,0.500;5.000,1.110;5.500,1.800;6.000,2.670;6.500,4.100;6.835,4.609", c));
    TEST_ASSERT_TRUE(valveCurveValid(c));
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 5.0f, valveCurveOffsetAt(1.110f, c, FIXED, true));
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 6.835f, valveCurveOffsetAt(9.0f, c, FIXED, true));
}

void setUp(void) { /* No shared fixture state. */ }
void tearDown(void) { /* No shared fixture state. */ }

int main(int, char **) {
    UNITY_BEGIN();
    RUN_TEST(test_constant_mode_ignores_the_curve);
    RUN_TEST(test_constant_mode_passes_zero_through);
    RUN_TEST(test_passes_through_every_measured_point);
    RUN_TEST(test_interpolates_linearly_between_points);
    RUN_TEST(test_holds_flat_below_the_first_point);
    RUN_TEST(test_clamps_at_the_last_point_which_is_the_cap);
    RUN_TEST(test_offset_never_falls_as_flow_rises);
    RUN_TEST(test_offset_never_goes_negative);
    RUN_TEST(test_negative_flow_does_not_invert_the_offset);
    RUN_TEST(test_a_shallow_segment_outside_the_two_point_band_is_accepted);
    RUN_TEST(test_tracks_the_measured_curve_closer_than_the_two_point_line);
    RUN_TEST(test_empty_curve_falls_back);
    RUN_TEST(test_single_point_falls_back);
    RUN_TEST(test_non_finite_point_falls_back);
    RUN_TEST(test_unset_first_point_falls_back);
    RUN_TEST(test_non_increasing_flow_falls_back);
    RUN_TEST(test_falling_drop_falls_back);
    RUN_TEST(test_equal_drops_are_allowed);
    RUN_TEST(test_implausible_overall_chord_falls_back);
    RUN_TEST(test_out_of_range_magnitudes_fall_back);
    RUN_TEST(test_non_finite_flow_falls_back);
    RUN_TEST(test_parses_a_stored_curve);
    RUN_TEST(test_parse_tolerates_whitespace_and_a_trailing_separator);
    RUN_TEST(test_parse_rejects_an_empty_or_malformed_string);
    RUN_TEST(test_parse_refuses_more_points_than_the_model_holds);
    RUN_TEST(test_a_parsed_curve_evaluates);
    return UNITY_END();
}
