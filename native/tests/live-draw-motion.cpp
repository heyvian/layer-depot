#include "LayerDepotLiveDrawMotion.hpp"

#include <array>
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string_view>
#include <utility>

using namespace Slic3r::GUI::LayerDepotLiveDraw;

namespace {

constexpr Vec3 start{90, 90, 15};
constexpr double dt = .1;
constexpr double tolerance = .0001;
constexpr double pi = 3.14159265358979323846;

void expect(bool condition, std::string_view message)
{
    if (condition) return;
    std::cerr << message << '\n';
    std::exit(EXIT_FAILURE);
}

bool near(double a, double b, double eps = tolerance) { return std::abs(a - b) <= eps; }
Vec3 delta(Vec3 from, Vec3 to) { return {to.x - from.x, to.y - from.y, to.z - from.z}; }
double norm(Vec3 value) { return std::hypot(value.x, value.y, value.z); }
double dot(Vec3 a, Vec3 b) { return a.x * b.x + a.y * b.y + a.z * b.z; }

Vec3 speed(const MotionStep& move)
{
    const auto d = delta(move.from, move.to);
    const double factor = move.feed_mm_min / (60 * norm(d));
    return {d.x * factor, d.y * factor, d.z * factor};
}

MotionStep require_step(MotionPlanner& planner, const MotionInput& input)
{
    const auto move = planner.step(input, dt);
    expect(move.has_value(), "Input must produce one scheduled move");
    return *move;
}

void check_views()
{
    struct Expected { View view; ViewAxes axes; };
    const std::array<Expected, 5> views{{
        {View::top,   {{ 1,  0, 0}, {0, 1, 0}, { 0,  0, 1}}},
        {View::north, {{-1,  0, 0}, {0, 0, 1}, { 0,  1, 0}}},
        {View::east,  {{ 0,  1, 0}, {0, 0, 1}, { 1,  0, 0}}},
        {View::south, {{ 1,  0, 0}, {0, 0, 1}, { 0, -1, 0}}},
        {View::west,  {{ 0, -1, 0}, {0, 0, 1}, {-1,  0, 0}}},
    }};
    for (const auto& item : views) {
        const auto actual = view_axes(item.view);
        expect(norm(delta(item.axes.right, actual.right)) == 0, "View right changed");
        expect(norm(delta(item.axes.up, actual.up)) == 0, "View up changed");
        expect(norm(delta(item.axes.depth, actual.depth)) == 0, "View depth changed");

        MotionPlanner planner({}, start);
        planner.set_view(item.view);
        MotionInput input;
        input.relative_view_x_mm = .2;
        input.relative_view_y_mm = .2;
        input.keyboard_depth = 1;
        const auto move = require_step(planner, input);
        const auto movement = delta(start, move.to);
        expect(dot(movement, actual.right) > 0, "Positive pointer X moves right");
        expect(dot(movement, actual.up) > 0, "Positive pointer Y moves up");
        expect(dot(movement, actual.depth) > 0, "R moves toward the viewer");
    }
}

void check_limits()
{
    MotionSettings settings;
    MotionPlanner motion(settings, start);
    MotionInput mouse;
    mouse.relative_view_x_mm = mouse.relative_view_y_mm = 1e10;
    mouse.keyboard_depth = 1;
    Vec3 previous{};
    for (int i = 0; i < 15; ++i) {
        const auto step = require_step(motion, mouse);
        const auto v = speed(step);
        expect(norm(delta(step.from, step.to)) <= settings.max_step_mm + tolerance, "Each dispatched move is limited");
        expect(norm(delta(step.to, motion.target())) <= settings.max_target_lead_mm + tolerance,
               "Fast pointer reports cannot create an unbounded queue");
        expect(std::hypot(v.x, v.y) <= settings.travel_xy_mm_s + tolerance, "XY travel never exceeds the machine rate");
        expect(std::abs(v.z) <= settings.z_mm_s + tolerance, "Z travel never exceeds the machine rate");
        expect(step.feed_mm_min >= 1 && step.feed_mm_min <= 720 && step.feed_mm_min == std::floor(step.feed_mm_min),
               "The live transport can send the exact integer feed");
        expect(norm(delta(step.from, step.to)) * 60 / step.feed_mm_min <= .35, "Each live wire move satisfies the drain duration");
        expect(std::hypot(v.x - previous.x, v.y - previous.y) <= settings.xy_acceleration_mm_s2 * dt + tolerance,
               "Wire feed observes the vector XY acceleration cap");
        expect(std::abs(v.z - previous.z) <= settings.z_acceleration_mm_s2 * dt + tolerance,
               "Wire feed observes the Z acceleration cap");
        expect(near(step.to.x * 1000, std::round(step.to.x * 1000)), "Planner coordinates match the 0.001 mm wire grid");
        previous = v;
    }

    MotionPlanner cardinal({}, start), diagonal({}, start);
    MotionInput straight, corner;
    straight.keyboard_view_x = 1;
    corner.keyboard_view_x = corner.keyboard_view_y = 1;
    for (int i = 0; i < 15; ++i) {
        require_step(cardinal, straight);
        require_step(diagonal, corner);
    }
    expect(near(norm(delta(start, cardinal.position())), norm(delta(start, diagonal.position())), .012),
           "Keyboard diagonals do not increase jogging distance");

    motion.reset({178.999, 90, 3});
    mouse.relative_view_y_mm = mouse.keyboard_depth = 0;
    const auto last = require_step(motion, mouse);
    expect(last.to.x <= settings.maximum.x, "A pointer cannot move beyond the build-margin limit");
    expect(!motion.step(mouse, dt), "Continued pressure cannot exceed the boundary");
}

void check_extrusion()
{
    MotionInput input;
    input.pointer_extrude = true;
    MotionPlanner planner({}, start);
    expect(!planner.step(input, dt), "A stationary pointer never extrudes");

    input.keyboard_view_x = 1;
    input.keyboard_depth = 1;
    const auto moved = require_step(planner, input);
    const double area = .24 * (.45 - .24) + pi * .24 * .24 / 4;
    const double filament = pi * 1.75 * 1.75 / 4;
    expect(near(moved.extrusion_mm, norm(delta(moved.from, moved.to)) * area / filament, 1e-8),
           "Extrusion follows actual XYZ length");
    const double middle_factor = moved.extrusion_mm / norm(delta(moved.from, moved.to));

    for (const auto& preset : std::array<std::pair<Flow, double>, 2>{{{Flow::low, .75}, {Flow::high, 1.25}}}) {
        planner.reset(start);
        input.flow = preset.first;
        const auto move = require_step(planner, input);
        expect(near(move.extrusion_mm / norm(delta(move.from, move.to)), middle_factor * preset.second, 1e-8),
               "The flow selection independently adjusts deposition volume");
    }

    input.flow = Flow::medium;
    input.rate_up = true;
    planner.reset(start);
    auto high = require_step(planner, input);
    for (int i = 0; i < 3; ++i)
        high = require_step(planner, input);
    expect(near(high.extrusion_mm / norm(delta(high.from, high.to)), middle_factor * 1.25, 1e-8),
           "Holding E smoothly raises extrusion");
    input.rate_up = false;
    input.rate_down = true;
    auto low = require_step(planner, input);
    for (int i = 0; i < 5; ++i)
        low = require_step(planner, input);
    expect(near(low.extrusion_mm / norm(delta(low.from, low.to)), middle_factor * .75, 1e-8),
           "Holding Q smoothly reduces extrusion");

    input.rate_down = false;
    input.pointer_extrude = false;
    input.keyboard_extrude = true;
    input.space_extrude = false;
    const auto pen_up = require_step(planner, input);
    expect(pen_up.extrusion_mm == 0, "The Space gate blocks Shift and pointer extrusion");
    input.space_extrude = true;
    expect(require_step(planner, input).extrusion_mm > 0, "Shift authorizes deliberate keyboard drawing");

    MotionSettings material;
    material.max_volumetric_mm3_s = .10;
    MotionPlanner constrained(material, start);
    const auto under_cap = require_step(constrained, input);
    const double flux = under_cap.extrusion_mm * filament
        * under_cap.feed_mm_min / (60 * norm(delta(under_cap.from, under_cap.to)));
    expect(flux <= material.max_volumetric_mm3_s + 1e-8, "Physical feed enforces the volumetric limit");
}

void check_release_and_validation()
{
    MotionPlanner planner({}, start);
    MotionInput input;
    input.relative_view_x_mm = .0002;
    expect(!planner.step(input, dt), "Submicron motion is retained");
    expect(!planner.step(input, dt), "The next fractional input is also retained");
    const auto smallest = require_step(planner, input);
    expect(near(smallest.to.x, start.x + .001, 1e-9),
           "Fractional input accumulates into one exactly representable move");
    expect(smallest.feed_mm_min == 1, "The smallest wire move still has a valid feed");

    planner.reset(start);
    input.pointer_extrude = true;
    input.relative_view_x_mm = 100;
    require_step(planner, input);
    expect(norm(delta(planner.position(), planner.target())) > .2, "The active stroke has bounded unsent pointer intent");
    input.pointer_extrude = false;
    const auto released = planner.step(input, dt);
    expect(!released, "Release discards queued pointer intent without a final draw");
    expect(norm(delta(planner.position(), planner.target())) == 0, "Release resets the visible target");

    planner.reset(start);
    input.relative_view_x_mm = 100;
    require_step(planner, input);
    input.relative_view_x_mm = 0;
    input.pointer_extrude = true;
    expect(!planner.step(input, dt), "A new pen press cannot deposit into older pen-up travel");

    planner.reset(start);
    const auto nan = std::numeric_limits<double>::quiet_NaN();
    try {
        MotionInput invalid;
        invalid.relative_view_x_mm = nan;
        planner.step(invalid, dt);
        expect(false, "NaN pointer input was accepted");
    } catch (const std::invalid_argument&) {
        expect(norm(delta(start, planner.position())) == 0, "Invalid input leaves machine position unchanged");
    }
    try {
        planner.reset({181, 0, .2});
        expect(false, "Out-of-volume position was accepted");
    } catch (const std::invalid_argument&) {
        expect(norm(delta(start, planner.position())) == 0, "Invalid reset leaves machine position unchanged");
    }
}

} // namespace

int main()
{
    check_views();
    check_limits();
    check_extrusion();
    check_release_and_validation();
    std::cout << "Live drawing motion fixtures passed\n";
}
