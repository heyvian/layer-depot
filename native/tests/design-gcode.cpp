#include "LayerDepotDesignEffects.hpp"
#include "LayerDepotDesignGcode.hpp"
#include "LayerDepotDesignTube.hpp"
#include "LayerDepotMiniSerial.hpp"

#include <cassert>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>

using namespace Slic3r::GUI::LayerDepotDesign;

namespace {

Point point(double x, double y, double z, double flow = 1.0) { return {x, y, z, 0.0, 0.0, flow}; }

std::size_t count(std::string_view text, std::string_view item)
{
    std::size_t found = 0;
    for (std::size_t offset = text.find(item); offset != text.npos; offset = text.find(item, offset + item.size())) ++found;
    return found;
}

std::string_view line_at(std::string_view gcode, std::string_view command)
{
    const auto position = gcode.find(command);
    assert(position != gcode.npos);
    const auto end = gcode.find('\n', position);
    return gcode.substr(position, end == gcode.npos ? end : end - position);
}

template <class F> void expect_error(F fn, std::string_view message)
{
    try { fn(); }
    catch (const std::runtime_error &error) {
        assert(std::string_view(error.what()).find(message) != std::string_view::npos);
        return;
    }
    assert(false);
}

} // namespace

int main(int argc, char **argv)
{
    if (argc != 2) return 2;
    const std::filesystem::path scratch = argv[1];
    std::filesystem::create_directories(scratch);

    GcodeSettings settings;
    settings.first_layer_nozzle_temperature = 220;
    settings.nozzle_temperature = 208;
    settings.first_layer_bed_temperature = 65;
    settings.fan_percent = 50;
    settings.fan_start_layer = 1;
    settings.input_shaper = true;
    settings.viewer_config = {{"filament_type", "PLA"}, {"illegal\nkey", "G28"}, {"filament_colour", "bad\nINJECTED"}};
    const Paths gaps{{0, 0.2, {point(20, 20, 0.2), point(25, 20, 0.2, 0), point(30, 20, 0.2, 1.5), point(35, 20, 0.2)}, false},
                     {1, 0.2, {point(20, 20, 0.4), point(25, 20, 0.4)}, false}};
    const auto program = build_gcode(gaps, settings);
    const std::string &gcode = program.gcode;
    assert(gcode.find("M862.6 P\"Input shaper\"") < gcode.find("G28\n"));
    assert(gcode.find("G28\n") < gcode.find("G29\n"));
    assert(gcode.find("M190 S65\n") < gcode.find("G29\n"));
    assert(gcode.find("G29\n") < gcode.find("M109 S220\n"));
    assert(gcode.find("M104 S208\n") != gcode.npos);
    assert(count(gcode, "M106 S128\n") == 1);
    assert(gcode.find("M400\nM104 S0\nM140 S0\nM107\nM84\n") != gcode.npos);
    const auto estimated_seconds = static_cast<long long>(std::ceil(program.estimated_motion_seconds));
    assert(gcode.find("; estimated printing time (normal mode) = " + std::to_string(estimated_seconds) + "s\n") != gcode.npos);
    assert(count(gcode, ";LAYER_CHANGE\n") == 2);
    assert(count(gcode, ";HEIGHT:0.2000\n") == 2);
    const auto gap = line_at(gcode, "G1 X30.0000 Y20.0000 Z0.2000");
    assert(gap.find(" E") == gap.npos);
    assert(gcode.find("G1 E-1.0000 F1800\nG1 X30") != gcode.npos);
    assert(gcode.find("G1 E1.0000 F1800\nG1 X35") != gcode.npos);
    const double pi = std::acos(-1.0);
    const auto area = 0.2 * (0.45 + (pi / 4.0 - 1.0) * 0.2);
    assert(std::abs(program.filament_mm - 17.5 * area / (pi * 1.75 * 1.75 / 4.0)) < 1e-9);
    assert(gcode.find("; printer_model = Prusa MINI IS\n") != gcode.npos);
    assert(gcode.find("INJECTED") == gcode.npos);
    assert(!program.warnings.empty());
    const auto serial_fixture = scratch / "design.gcode";
    std::ofstream(serial_fixture, std::ios::binary) << gcode;
    assert(Slic3r::GUI::LayerDepotMini::Session::validate(serial_fixture) > 20);

    GcodeSettings slow;
    slow.max_z_speed = 0.25;
    const auto sloped = build_gcode({{0, 0.2, {point(20, 20, 0.2), point(30, 20, 2.2)}, false}}, slow);
    const auto sloped_line = line_at(sloped.gcode, "G1 X30.0000 Y20.0000 Z2.2000");
    assert(sloped_line.find(" E") != sloped_line.npos);
    assert(sloped_line.substr(sloped_line.rfind('F')) == "F76");

    expect_error([] { build_gcode({{0, 0.2, {point(0.05, 20, 0.2), point(30, 20, 0.2)}, false}}); }, "printable area");
    expect_error([] { build_gcode({{0, 0.2, {point(0.3, 20, 0.2, 2), point(30, 20, 0.2)}, false}}); }, "extrusion width");
    expect_error([] { build_gcode({{0, 0.2, {point(20, 20, 0.2), point(20, 20, 2.0)}, false}}); }, "slope limit");
    expect_error([] {
        build_gcode({{0, 0.2, {point(20, 20, 0.2), point(30, 30, 0.2)}, false}, {0, 0.2, {point(20, 30, 0.2), point(30, 20, 0.2)}, false}});
    }, "collide");
    expect_error([] {
        build_gcode({{0, 0.2, {point(20, 20, 0.6), point(30, 30, 0.6)}, false}, {0, 0.2, {point(20, 30, 0.2), point(30, 20, 0.2)}, false}});
    }, "collide");

    const auto tube = generate_tilted_tube(TubeSettings{});
    const auto tilted_program = build_gcode(tube.paths);
    assert(tilted_program.filament_mm > 0.0);
    assert(count(tilted_program.gcode, ";LAYER_CHANGE\n") == tube.layers);

    Paths textured = tube.paths;
    SurfaceEffects effects;
    effects.fuzzy = FuzzyPattern::pebbled;
    effects.fuzzy_amplitude_mm = 0.08;
    effects.weave = WeavePattern::plain;
    effects.weave_amplitude_mm = 0.08;
    apply_surface_effects(textured, effects);
    const auto textured_program = build_gcode(textured);
    assert(textured_program.gcode.size() > tilted_program.gcode.size());
    assert(count(textured_program.gcode, ";LAYER_CHANGE\n") == tube.layers);
    std::cout << "Design G-code safety and default tilted tube tests passed.\n";
}
