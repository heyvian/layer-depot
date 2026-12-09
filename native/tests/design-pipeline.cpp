#include "LayerDepotDesignEffects.hpp"
#include "LayerDepotDesignGcode.hpp"
#include "LayerDepotDesignTube.hpp"
#include "LayerDepotMiniSerial.hpp"

#include <algorithm>
#include <array>
#include <cassert>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

namespace design = Slic3r::GUI::LayerDepotDesign;
using Slic3r::GUI::LayerDepotMini::Session;

namespace {

using Coordinates = std::array<double, 3>;
struct Deposit {
    Coordinates position;
    double extrusion;
    bool tilted;
};

std::vector<Deposit> deposition_moves(const std::string &gcode)
{
    std::vector<Deposit> deposits;
    Coordinates position{};
    std::istringstream program(gcode);
    std::string line;
    while (std::getline(program, line)) {
        if (line.rfind("G1 ", 0) != 0) continue;
        std::istringstream move(line);
        std::string word;
        move >> word;
        auto previous = position;
        double extrusion = 0;
        while (move >> word && word.front() != ';') {
            switch (word.front()) {
            case 'X': position[0] = std::stod(word.substr(1)); break;
            case 'Y': position[1] = std::stod(word.substr(1)); break;
            case 'Z': position[2] = std::stod(word.substr(1)); break;
            case 'E': extrusion = std::stod(word.substr(1)); break;
            }
        }
        if (extrusion > 0 && position != previous) {
            const bool tilted = std::abs(position[2] - previous[2]) > 0.0002
                && (position[0] != previous[0] || position[1] != previous[1]);
            deposits.push_back({position, extrusion, tilted});
        }
    }
    return deposits;
}

void assert_changed_geometry(const std::vector<Deposit> &before, const std::vector<Deposit> &after)
{
    assert(before.size() == after.size());
    const auto changed = std::mismatch(before.begin(), before.end(), after.begin(),
        [](const Deposit &left, const Deposit &right) {
            return std::hypot(left.position[0] - right.position[0],
                              left.position[1] - right.position[1]) <= 0.001;
        });
    assert(changed.first != before.end());
}

design::Paths with_effects(const design::Paths &paths, const design::SurfaceEffects &effects)
{
    auto result = paths;
    design::apply_surface_effects(result, effects);
    return result;
}

void validate_stream_file(const design::GcodeResult &result, const std::filesystem::path &filename,
                          std::size_t deposit_count)
{
    const auto &program = result.gcode;
    assert(result.filament_mm > 0);
    assert(result.estimated_motion_seconds > 0);
    assert(program.find("M862.3 P\"MINI\"\nM862.1 P0.400\n") != std::string::npos);
    assert(program.find("\nG90\nM83\n") != std::string::npos);
    const auto home = program.find("\nG28\n");
    const auto mesh = program.find("\nG29\n");
    const auto first_layer = program.find("\n;LAYER_CHANGE\n");
    assert(home < mesh && mesh < first_layer && first_layer != std::string::npos);
    assert(program.find("\nM400\nM104 S0\nM140 S0\nM107\nM84\n") != std::string::npos);

    std::ofstream file(filename, std::ios::binary);
    file.exceptions(std::ios::failbit | std::ios::badbit);
    file << program;
    file.close();
    assert(Session::validate(filename) > deposit_count);
}

} // namespace

int main(int argc, char **argv)
{
    if (argc != 2) return 2;
    const std::filesystem::path fixtures = argv[1];
    std::filesystem::create_directories(fixtures);

    const auto default_tube = design::generate_tilted_tube(design::TubeSettings{});
    const auto base = design::build_gcode(default_tube.paths);
    const auto base_deposits = deposition_moves(base.gcode);
    assert(!base_deposits.empty());
    assert(std::any_of(base_deposits.begin(), base_deposits.end(),
                       [](const auto &move) { return move.tilted; }));
    validate_stream_file(base, fixtures / "tilted-tube.gcode", base_deposits.size());

    design::TubeSettings tube;
    tube.tilt_degrees = 2;
    const auto plan = design::generate_tilted_tube(tube);
    design::SurfaceEffects effects;
    effects.image = design::SurfaceImage{4, 2, {0, 50, 255, 170, 240, 255, 180, 50}};
    effects.sample_spacing_mm = 0.25;
    effects.image_flow_strength = 0.10;
    const auto flow_paths = with_effects(plan.paths, effects);
    auto neutral = flow_paths;
    for (auto &path : neutral)
        for (auto &point : path.points)
            point.flow = 1;
    const auto neutral_deposits = deposition_moves(design::build_gcode(neutral).gcode);
    const auto flow_deposits = deposition_moves(design::build_gcode(flow_paths).gcode);
    assert(neutral_deposits.size() == flow_deposits.size());
    bool changed_flow = false;
    for (std::size_t i = 0; i < flow_deposits.size(); ++i) {
        assert(neutral_deposits[i].position == flow_deposits[i].position);
        changed_flow |= std::abs(neutral_deposits[i].extrusion - flow_deposits[i].extrusion) > 0.00001;
    }
    assert(changed_flow);

    effects.image_relief_mm = 0.03;
    const auto relief = deposition_moves(design::build_gcode(with_effects(plan.paths, effects)).gcode);
    assert_changed_geometry(flow_deposits, relief);
    effects.fuzzy = design::FuzzyPattern::smooth;
    effects.fuzzy_amplitude_mm = 0.03;
    const auto fuzzy = deposition_moves(design::build_gcode(with_effects(plan.paths, effects)).gcode);
    assert_changed_geometry(relief, fuzzy);
    effects.weave = design::WeavePattern::basket;
    effects.weave_amplitude_mm = 0.02;
    const auto weave = deposition_moves(design::build_gcode(with_effects(plan.paths, effects)).gcode);
    assert_changed_geometry(fuzzy, weave);

    effects.image_gap_threshold = 0.25;
    const auto textured = design::build_gcode(with_effects(plan.paths, effects));
    const auto textured_deposits = deposition_moves(textured.gcode);
    assert(!textured_deposits.empty() && textured_deposits.size() < weave.size());
    assert(std::any_of(textured_deposits.begin(), textured_deposits.end(),
                       [](const auto &move) { return move.tilted; }));
    validate_stream_file(textured, fixtures / "textured-tilted-tube.gcode", textured_deposits.size());
    std::cout << "Verified MINI+ tube G-code, image relief, flow and gaps, fuzzy texture, and basket relief.\n";
}
