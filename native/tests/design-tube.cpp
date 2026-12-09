#include "LayerDepotDesignTube.hpp"

#include <cassert>
#include <cmath>
#include <cstddef>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>

using namespace Slic3r::GUI::LayerDepotDesign;

namespace {

constexpr double tolerance = 1e-8;
constexpr double radians_to_degrees = 180.0 / 3.14159265358979323846;

bool near(double left, double right)
{
    return std::abs(left - right) < tolerance;
}

const Point& opposite(const Path& ring)
{
    return ring.points[ring.points.size() / 2];
}

double ring_tilt(const Path& ring)
{
    const auto& start = ring.points.front();
    const auto& across = opposite(ring);
    return std::atan2(std::abs(start.z - across.z), std::hypot(start.x - across.x, start.y - across.y)) *
        radians_to_degrees;
}

void rejects(const TubeSettings& settings, const std::string& reason)
{
    try {
        static_cast<void>(generate_tilted_tube(settings));
    } catch (const std::invalid_argument& error) {
        assert(std::string(error.what()).find(reason) != std::string::npos);
        return;
    }
    assert(false);
}

} // namespace

int main()
{
    const TubeSettings settings;
    const auto tube = generate_tilted_tube(settings);
    assert(tube.layers > settings.flat_layers);
    assert(tube.paths.size() == tube.layers * settings.walls);
    assert(near(tube.paths.front().height, settings.first_layer_height));
    assert(near(tube.max_slope_degrees, settings.tilt_degrees));
    assert(tube.axis_shift > 0.0);
    assert(tube.max_wall_shift <= settings.line_width * (1.0 - settings.minimum_overlap));
    assert(tube.minimum_layer_gap > 0.0);
    assert(tube.maximum_layer_gap > tube.minimum_layer_gap);
    assert(tube.max[2] > settings.height);

    double previous_tilt = 0.0;
    for (std::size_t layer = 0; layer < tube.layers; ++layer) {
        const auto& outer = tube.paths[layer * settings.walls];
        const auto& inner = tube.paths[layer * settings.walls + 1];
        assert(outer.closed && outer.layer == layer);
        assert(inner.closed && inner.layer == layer);
        assert(outer.points.size() == inner.points.size());
        assert(outer.points.size() >= 24);
        assert(outer.points.front().y != outer.points.back().y);
        const double tilt = ring_tilt(outer);
        if (layer < settings.flat_layers) {
            assert(near(tilt, 0.0));
            for (const auto& point : outer.points)
                assert(near(point.z, outer.points.front().z));
        }
        assert(tilt >= previous_tilt - tolerance);
        previous_tilt = tilt;
        for (const auto& point : outer.points) {
            assert(near(std::hypot(point.nx, point.ny), 1.0));
            assert(point.flow == 1.0);
            assert(point.x >= tube.min[0] && point.x <= tube.max[0]);
            assert(point.y >= tube.min[1] && point.y <= tube.max[1]);
            assert(point.z >= settings.first_layer_height - tolerance && point.z <= tube.max[2] + tolerance);
        }
    }
    const auto& last = tube.paths[(tube.layers - 1) * settings.walls];
    assert(near(ring_tilt(last), settings.tilt_degrees));
    assert(near((last.points.front().z + opposite(last).z) * 0.5, settings.height));
    assert(near((last.points.front().x + opposite(last).x) * 0.5, settings.center_x + tube.axis_shift));

    auto changed = settings;
    changed.tilt_degrees = -settings.tilt_degrees;
    changed.azimuth_degrees = 90.0;
    const auto rotated = generate_tilted_tube(changed);
    const auto& rotated_last = rotated.paths[(rotated.layers - 1) * changed.walls];
    assert(near((rotated_last.points.front().x + opposite(rotated_last).x) * 0.5, settings.center_x));
    assert(near((rotated_last.points.front().y + opposite(rotated_last).y) * 0.5, settings.center_y - rotated.axis_shift));
    assert(near(ring_tilt(rotated_last), settings.tilt_degrees));
    assert(near(rotated.axis_shift, tube.axis_shift));

    changed = settings;
    changed.height = changed.first_layer_height;
    changed.tilt_degrees = 0.0;
    const auto flat = generate_tilted_tube(changed);
    assert(flat.layers == 1);
    assert(flat.paths.size() == settings.walls);
    assert(near(flat.max[2], changed.first_layer_height));

    changed = settings;
    changed.transition_height = 0.8;
    rejects(changed, "too quickly");
    changed = settings;
    changed.minimum_overlap = 0.98;
    rejects(changed, "wall overlap");
    changed = settings;
    changed.max_z = settings.height;
    rejects(changed, "build volume");
    changed = settings;
    changed.center_x = 175.0;
    rejects(changed, "build volume");
    changed = settings;
    changed.tilt_degrees = 40.0;
    rejects(changed, "35");
    changed = settings;
    changed.diameter = changed.line_width * 2.0 * static_cast<double>(changed.walls);
    rejects(changed, "opening");
    changed = settings;
    changed.chord_error = 1e-25;
    rejects(changed, "point count");
    changed = settings;
    changed.layer_height = std::numeric_limits<double>::quiet_NaN();
    rejects(changed, "finite");

    std::cout << "Tilted tube geometry passed across " << tube.layers << " layers. "
              << "Final angle " << ring_tilt(last) << " deg, axis shift " << tube.axis_shift
              << " mm, clearances " << tube.minimum_layer_gap << "–" << tube.maximum_layer_gap << " mm.\n";
}
