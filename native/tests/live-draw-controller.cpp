#include "LayerDepotLiveDrawController.hpp"

#include <cassert>
#include <cmath>
#include <iostream>

using namespace Slic3r::GUI::LayerDepotLiveDraw;

int main()
{
    Controller draw;
    assert(draw.snapshot().phase == Phase::practice);
    assert(draw.snapshot().position.z == 0.20);

    MotionInput input;
    input.keyboard_view_x = 1;
    input.relative_view_y_mm = 1;
    input.keyboard_extrude = true;
    for (int step = 0; step < 5; ++step)
        draw.update(input, 0.10);
    const auto base = draw.snapshot();
    assert(base.position.x > 90 && base.position.y > 90);
    assert(!draw.trace().empty());
    assert(base.pen_down);
    const auto traces = draw.trace().size();

    draw.suspend();
    draw.update({}, 0.10);
    const auto suspended = draw.snapshot();
    assert(!suspended.in_flight);
    assert(std::abs(suspended.position.x - base.position.x) < 1e-6);
    assert(std::abs(suspended.position.y - base.position.y) < 1e-6);
    assert(draw.trace().size() == traces);

    draw.reset_practice();
    draw.set_view(View::east);
    input = {};
    input.space_extrude = false;
    input.keyboard_view_y = 1;
    for (int step = 0; step < 15; ++step)
        draw.update(input, 0.10);
    const auto elevated = draw.snapshot();
    assert(elevated.position.z > 1.0);
    assert(draw.trace().empty());

    draw.suspend();
    input = {};
    input.keyboard_view_x = 1;
    input.keyboard_extrude = true;
    for (int step = 0; step < 5; ++step)
        draw.update(input, 0.10);
    assert(!draw.snapshot().message.empty());
    assert(draw.trace().empty());
    assert(std::abs(draw.snapshot().position.y - elevated.position.y) < 1e-6);

    draw.reset_practice();
    assert(draw.trace().empty());
    assert(draw.snapshot().position.z == 0.20);
    std::cout << "Live Draw practice, combined inputs, focus suspension and unsupported ink checks passed.\n";
}
