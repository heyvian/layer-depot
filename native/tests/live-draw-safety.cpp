#include "LayerDepotLiveDrawSafety.hpp"
#include "LayerDepotLiveDrawReference.hpp"

#include <cstdlib>
#include <iostream>
#include <limits>
#include <string_view>

using namespace Slic3r::GUI::LayerDepotLiveDraw;

namespace {

constexpr double bed_z = 0.20;

void expect(const Safety& safety, const DrawXYZ& from, const DrawXYZ& to,
            bool extrudes, SafetyError expected, std::string_view scenario)
{
    const auto result = safety.check(from, to, extrudes);
    if (result.error == expected && static_cast<bool>(result) == (expected == SafetyError::none))
        return;

    std::cerr << scenario << " expected " << static_cast<int>(expected)
              << " but got " << static_cast<int>(result.error) << " ("
              << safety_message(result.error) << ")\n";
    std::exit(EXIT_FAILURE);
}

void deposit(Safety& safety, const DrawXYZ& from, const DrawXYZ& to, std::string_view scenario)
{
    expect(safety, from, to, true, SafetyError::none, scenario);
    safety.record_deposition(from, to);
}

void check_limits()
{
    const Safety safety;
    const DrawXYZ start{20, 20, bed_z};
    const auto infinity = std::numeric_limits<double>::infinity();
    const auto nan = std::numeric_limits<double>::quiet_NaN();

    expect(safety, start, start, true, SafetyError::stationary, "extrusion at rest");
    expect(safety, start, {20.15, 20, 1.2}, true, SafetyError::too_steep, "steep diagonal extrusion");
    expect(safety, {20, 20, 1}, {25, 20, 1}, true, SafetyError::unsupported, "extrusion in empty air");
    expect(safety, start, {21, 20, 0.3}, true, SafetyError::unsupported, "first-layer ramp rising into empty air");
    expect(safety, start, {100, 20, bed_z}, true, SafetyError::too_long, "oversized extrusion stroke");
    expect(safety, {nan, 20, bed_z}, start, false, SafetyError::out_of_bounds, "nonfinite start coordinate");
    expect(safety, start, {21, infinity, bed_z}, false, SafetyError::out_of_bounds, "nonfinite end coordinate");
    expect(safety, {3, 20, bed_z}, {1, 20, bed_z}, false, SafetyError::out_of_bounds, "left bed margin");
    expect(safety, {20, 177, bed_z}, {20, 179, bed_z}, true, SafetyError::out_of_bounds, "back bed margin");
    expect(safety, start, {21, 20, -0.1}, false, SafetyError::out_of_bounds, "below the bed");
    expect(safety, start, {21, 20, 41}, false, SafetyError::out_of_bounds, "above the default draw height");

    SafetyLimits limits;
    limits.max_z = 12;
    const Safety shorter(limits);
    expect(shorter, {20, 20, 11}, {20, 20, 12.1}, false, SafetyError::out_of_bounds, "above a configured height limit");
    expect(shorter, {20, 20, 11}, {20, 20, 11.9}, false, SafetyError::none, "travel below a configured height limit");

    const ReferenceCheck obstacle{SafetyError::collision};
    if (safety.check(start, {20, 20, 1.0}, false, &obstacle).error != SafetyError::collision) {
        std::cerr << "upward travel bypassed a physical reference obstruction\n";
        std::exit(EXIT_FAILURE);
    }
}

void check_ordinary_strokes()
{
    Safety safety;
    deposit(safety, {20, 20, bed_z}, {27, 20, bed_z}, "straight first-layer stroke");
    deposit(safety, {20, 20.50, bed_z}, {27, 20.50, bed_z}, "parallel stroke beside its neighbor");
    deposit(safety, {30, 30, bed_z}, {32, 31, bed_z}, "separated first-layer stroke");

    DrawXYZ from{40, 40, bed_z};
    for (int step = 1; step <= 100; ++step) {
        const DrawXYZ to{40 + static_cast<double>(step) * 0.08, 40, bed_z};
        deposit(safety, from, to, "continuation across small input increments");
        from = to;
    }

    expect(safety, {48, 40, bed_z}, {46, 40, bed_z}, true, SafetyError::none,
           "reversing down a previously deposited bead");
    expect(safety, {48, 40, bed_z}, {47.92, 40, bed_z}, true, SafetyError::none,
           "a tiny reversal may draw back over the last bead");
    expect(safety, {22, 18, bed_z}, {22, 22, bed_z}, true, SafetyError::none,
           "extruding across two existing beads at the same height");
}

void check_lifted_travel()
{
    Safety safety;
    deposit(safety, {20, 20, bed_z}, {27, 20, bed_z}, "material under pen-up travel");

    expect(safety, {23, 18, bed_z}, {23, 22, bed_z}, false, SafetyError::none,
           "pen-up movement crosses deposited material");
    expect(safety, {27.3, 20, bed_z}, {27.3, 20, 0.8}, false, SafetyError::none,
           "lifting from just beyond the active stroke endpoint");
    expect(safety, {23, 20, bed_z}, {23, 20, 0.8}, false, SafetyError::none,
           "lifting above the middle of a previously deposited line");
    expect(safety, {27, 20, bed_z}, {27, 20, 0.8}, false, SafetyError::none,
           "lifting from the active stroke endpoint");
    expect(safety, {23, 18, 0.8}, {23, 22, 0.8}, false, SafetyError::none,
           "raised pen-up movement clears deposited material");
    expect(safety, {23, 22, 0.8}, {23, 22, bed_z}, false, SafetyError::none,
           "lowering in a clear area after lifted travel");

    safety.reset();
    expect(safety, {21, 20, 0.4}, {26, 20, 0.4}, true, SafetyError::unsupported,
           "reset releases the previous session's deposit history");
}

void check_supported_ramps()
{
    Safety safety;
    deposit(safety, {20, 20, bed_z}, {27, 20, bed_z}, "prior support bead");

    const DrawXYZ ramp_start{21, 20, 0.36};
    const DrawXYZ ramp_end{26, 20, 0.42};
    expect(safety, {21, 19, 0.4}, {21, 20, 0.4}, false, SafetyError::none,
           "pen-up approach to the supported ramp above the base bead");
    expect(safety, {21, 20, 0.40}, ramp_start, false, SafetyError::none,
           "adjusting the nozzle at the supported ramp start");
    expect(safety, {21, 20, 0.65}, {26, 20, 0.65}, true, SafetyError::unsupported,
           "extrusion too high above the prior bead");
    expect(safety, {21, 20, 0.34}, {26, 21, 0.40}, true, SafetyError::unsupported,
           "ramp veering off its supporting line");
    deposit(safety, ramp_start, ramp_end, "gentle rising stroke over a continuous support bead");
    expect(safety, ramp_end, {26, 20, 0.36}, false, SafetyError::none,
           "the completed ramp does not block pen-up motion");
    expect(safety, ramp_end, {26, 20, 0.82}, false, SafetyError::none,
           "lifting the nozzle from the raised ramp endpoint");

    safety.reset();
    deposit(safety, {20, 20, bed_z}, {22, 20, bed_z}, "support on the first end");
    deposit(safety, {24, 20, bed_z}, {27, 20, bed_z}, "support on the second end");
    expect(safety, {21, 20, 0.36}, {26, 20, 0.40}, true, SafetyError::unsupported,
           "supported endpoints cannot hide an unsupported middle");
}

void check_work_limit()
{
    Safety safety;
    for (int step = 0; step < 40'000; ++step)
        safety.record_deposition({20, 20, bed_z}, {25, 20, bed_z});

    expect(safety, {22, 18, bed_z}, {22, 22, bed_z}, true, SafetyError::none,
           "a saturated history does not block a bed-supported crossing");
    expect(safety, {22, 20, bed_z}, {22, 20, 0.8}, false, SafetyError::none,
           "a saturated history does not block lifting from a dense area");
    expect(safety, {21, 20, 0.4}, {24, 20, 0.4}, true, SafetyError::none,
           "dense history can still supply support for raised strokes");
}

} // namespace

int main()
{
    check_limits();
    check_ordinary_strokes();
    check_lifted_travel();
    check_supported_ramps();
    check_work_limit();
    std::cout << "Live Draw bounds, deposition, travel, ramp and work limit fixtures passed.\n";
}
