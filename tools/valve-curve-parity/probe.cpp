// Parity probe: evaluates the firmware's piecewise valve model on stdin cases so the settings
// page's mirror can be compared against it. Built and driven by run.mjs.
//
// Input  : one case per line, "<curve csv>\t<flow>"
// Output : one "%.9g" per line — valveCurveOffsetAt() with a sentinel fixed offset, so a
//          fall-back is unmistakable rather than being confused with a real result.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

#include "display/core/ValveCurve.h"

static constexpr float SENTINEL = -999.0f;

int main() {
    std::string line;
    char buf[4096];
    while (std::fgets(buf, sizeof(buf), stdin) != nullptr) {
        line.assign(buf);
        while (!line.empty() && (line.back() == '\n' || line.back() == '\r'))
            line.pop_back();
        const size_t tab = line.find('\t');
        if (tab == std::string::npos)
            continue;
        const std::string csv = line.substr(0, tab);
        const float flow = std::strtof(line.c_str() + tab + 1, nullptr);
        ValveCurve curve{};
        if (!valveCurveParse(csv.c_str(), curve))
            curve.count = 0; // an unparseable curve is an empty one, which the guards reject
        std::printf("%.9g\n", static_cast<double>(valveCurveOffsetAt(flow, curve, SENTINEL, true)));
    }
    return 0;
}
