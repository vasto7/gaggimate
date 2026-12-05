// Unit tests: pump-flow calibration clear-on-coeff-change decision (shouldClearPumpCalPoints).
// Host-side, no ESP32/Arduino runtime — pio test -e native -f test_pump_cal_clear.
//
// The stored pump-flow coefficients are the source of truth; the measured points are a record of
// how they were obtained. A hand edit of the coefficients invalidates the points and must clear
// them; a calibration run (which posts new points with the new coefficients) must keep them. The
// settings page posts every field on any save, which is what makes "coeffs changed, points didn't"
// detectable — and 3-dp storage is what makes the "points didn't change" comparison exact.

#include <unity.h>

#include "display/core/PumpCalClear.h"

void setUp(void) {}
void tearDown(void) {}

// A plausible stored calibration (values as served at 3 dp).
static PumpCalPoints stored() { return PumpCalPoints{5.000f, 1.110f, 6.000f, 2.670f, 92.000f, 93.000f}; }

// --- the four save scenarios -----------------------------------------------------------------

void test_unrelated_save_keeps_points(void) {
    // Coefficients unchanged (e.g. the user changed PID): never clear, whatever the points look like.
    TEST_ASSERT_FALSE(shouldClearPumpCalPoints(/*coeffsChanged=*/false, /*pointsPosted=*/true, stored(), stored()));
    TEST_ASSERT_FALSE(shouldClearPumpCalPoints(false, false, stored(), stored()));
}

void test_hand_edit_clears_points(void) {
    // Settings page posts all fields: changed coefficients + the same points as before -> clear.
    TEST_ASSERT_TRUE(shouldClearPumpCalPoints(/*coeffsChanged=*/true, /*pointsPosted=*/true, stored(), stored()));
}

void test_cal_run_keeps_points(void) {
    // A calibration run posts changed coefficients AND new points -> keep.
    PumpCalPoints fresh{5.000f, 1.200f, 6.000f, 2.800f, 92.000f, 93.000f};
    TEST_ASSERT_FALSE(shouldClearPumpCalPoints(true, true, stored(), fresh));
}

void test_guided_run_clears_points(void) {
    // Guided mode posts only coefficients, no point fields -> clear (its coeffs don't come from
    // these points). pointsPosted=false; posted is filled with stored by the caller.
    TEST_ASSERT_TRUE(shouldClearPumpCalPoints(true, false, stored(), stored()));
}

// --- rounding robustness: the reason setters store at 3 dp ------------------------------------

void test_full_precision_echo_counts_as_unchanged(void) {
    // Stored at 3 dp; the page echoes back values that carry extra precision. Rounding to 3 dp
    // makes them equal, so a hand edit still clears instead of mistaking the echo for new points.
    PumpCalPoints echo{5.0004f, 1.1098f, 6.0003f, 2.6701f, 92.0f, 93.0f};
    TEST_ASSERT_TRUE(pumpCalPointsEqual(stored(), echo));
    TEST_ASSERT_TRUE(shouldClearPumpCalPoints(true, true, stored(), echo));
}

void test_a_changed_point_beyond_3dp_is_detected(void) {
    // A genuine change at the 3rd decimal is not equal, so a cal run is correctly kept.
    PumpCalPoints changed{5.002f, 1.110f, 6.000f, 2.670f, 92.000f, 93.000f};
    TEST_ASSERT_FALSE(pumpCalPointsEqual(stored(), changed));
    TEST_ASSERT_FALSE(shouldClearPumpCalPoints(true, true, stored(), changed));
}

int main(int, char **) {
    UNITY_BEGIN();
    RUN_TEST(test_unrelated_save_keeps_points);
    RUN_TEST(test_hand_edit_clears_points);
    RUN_TEST(test_cal_run_keeps_points);
    RUN_TEST(test_guided_run_clears_points);
    RUN_TEST(test_full_precision_echo_counts_as_unchanged);
    RUN_TEST(test_a_changed_point_beyond_3dp_is_detected);
    return UNITY_END();
}
