#include "LayerDepotLiveDrawReference.hpp"

#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string_view>
#include <utility>

using namespace Slic3r::GUI::LayerDepotLiveDraw;

namespace {

ReferenceGeometry block(double near_height = 4.0, double far_height = 4.0)
{
    return {{{20, 20, 0}, {24, 20, 0}, {24, 24, 0}, {20, 24, 0},
             {20, 20, near_height}, {24, 20, far_height}, {24, 24, far_height}, {20, 24, near_height}},
            {{0, 2, 1}, {0, 3, 2}, {4, 5, 6}, {4, 6, 7},
             {0, 1, 5}, {0, 5, 4}, {1, 2, 6}, {1, 6, 5},
             {2, 3, 7}, {2, 7, 6}, {3, 0, 4}, {3, 4, 7}}};
}

ReferenceGeometry triangular_prism()
{
    return {{{20, 20, 0}, {30, 20, 0}, {20, 30, 0}, {20, 20, 4}, {30, 20, 4}, {20, 30, 4}},
            {{0, 2, 1}, {3, 4, 5}, {0, 1, 4}, {0, 4, 3}, {1, 2, 5}, {1, 5, 4}, {2, 0, 3}, {2, 3, 5}}};
}

void append_shell(ReferenceGeometry& solid, const ReferenceGeometry& shell, bool reverse = false)
{
    const auto offset = static_cast<std::uint32_t>(solid.vertices.size());
    solid.vertices.insert(solid.vertices.end(), shell.vertices.begin(), shell.vertices.end());
    for (const auto& triangle : shell.faces) {
        ReferenceFace face{triangle[0] + offset, triangle[1] + offset, triangle[2] + offset};
        if (reverse) std::swap(face[1], face[2]);
        solid.faces.push_back(face);
    }
}

void expect(const ReferenceMesh& mesh, const DrawXYZ& from, const DrawXYZ& to, bool extrudes,
            SafetyError error, bool supports, std::string_view scenario)
{
    const auto result = mesh.check(from, to, extrudes);
    if (result.error == error && static_cast<bool>(result) == (error == SafetyError::none) &&
        result.supports_extrusion == supports)
        return;

    std::cerr << scenario << " expected error " << static_cast<int>(error) << " and support " << supports
              << " but got error " << static_cast<int>(result.error) << " and support "
              << result.supports_extrusion << '\n';
    std::exit(EXIT_FAILURE);
}

void rejects(ReferenceGeometry geometry, std::string_view scenario)
{
    try {
        static_cast<void>(ReferenceMesh(std::move(geometry)));
    } catch (const std::invalid_argument&) {
        return;
    }
    std::cerr << scenario << " was accepted\n";
    std::exit(EXIT_FAILURE);
}

void check_flat_surface()
{
    const ReferenceMesh mesh(block());
    expect(mesh, {21, 22, 4.2}, {23, 22, 4.2}, true, SafetyError::none, true,
           "first deposition at the cube's surface crosses the top's triangle seam");
    expect(mesh, {21, 20.15, 4.2}, {23, 20.15, 4.2}, true, SafetyError::none, true,
           "deposition near the side of a flat surface");
    expect(mesh, {21, 22, 4.02}, {23, 22, 4.02}, true, SafetyError::collision, false,
           "nozzle too close to the reference top");
    expect(mesh, {21, 22, 4.7}, {23, 22, 4.7}, true, SafetyError::none, false,
           "air gap above the surface cannot support deposition");
    expect(mesh, {21, 19.90, 4.2}, {23, 19.90, 4.2}, true, SafetyError::none, false,
           "mere proximity beside the reference cannot support deposition");
    expect(mesh, {21, 22, 4.2}, {23, 22, 4.2}, false, SafetyError::none, false,
           "pen-up travel clears the reference top");
    expect(mesh, {19, 22, 2}, {25, 22, 2}, false, SafetyError::collision, false,
           "through-travel collides even when both endpoints are outside");
    expect(mesh, {21, 21, 2}, {23, 21, 2}, false, SafetyError::collision, false,
           "travel entirely inside a solid reference collides");

    const auto nan = std::numeric_limits<double>::quiet_NaN();
    expect(mesh, {nan, 22, 4.2}, {23, 22, 4.2}, false, SafetyError::out_of_bounds, false,
           "nonfinite motion coordinate");
}

void check_angled_surface()
{
    const ReferenceMesh shallow(block(4, 4.4));
    expect(shallow, {21, 22, 4.3}, {23, 22, 4.5}, true, SafetyError::none, true,
           "deposition follows a shallow sloped surface at the nominal gap");
    expect(shallow, {23, 22, 4.5}, {21, 22, 4.3}, true, SafetyError::none, true,
           "the same shallow surface supports motion in the opposite direction");

    const ReferenceMesh steep(block(4, 12));
    const auto near_wall = steep.check({22, 21, 8.2}, {22, 23, 8.2}, true);
    if (near_wall.supports_extrusion) {
        std::cerr << "a near-vertical surface was accepted for support\n";
        std::exit(EXIT_FAILURE);
    }

    const ReferenceMesh prism(triangular_prism());
    expect(prism, {28, 28, 2}, {29, 29, 2}, false, SafetyError::none, false,
           "travel through the empty corner of the reference bounding box");
    expect(prism, {25.3, 25.5, 2}, {25.5, 25.3, 2}, false, SafetyError::collision, false,
           "toolhead sweep can hit an angled side even when the nozzle stays outside");
}

void check_offset_probe()
{
    const ReferenceMesh mesh(block());
    expect(mesh, {43, 25, 0.2}, {49, 25, 0.2}, false, SafetyError::collision, false,
           "a low move whose centered toolhead clears the block sweeps the offset probe into it");
    expect(mesh, {43, 25, 4.2}, {49, 25, 4.2}, false, SafetyError::none, false,
           "lifting above the reference also clears the offset probe");
    expect(mesh, {43, 33, 0.2}, {49, 33, 0.2}, false, SafetyError::none, false,
           "the probe can travel beside the reference");

    auto raised = block();
    for (auto& point : raised.vertices) point[2] += 30;
    const ReferenceMesh upper(std::move(raised));
    expect(upper, {43, 25, 0.2}, {49, 25, 0.2}, false, SafetyError::collision, false,
           "the upper offset probe housing intersects a raised surface");

    auto deep = block();
    for (auto& point : deep.vertices) {
        point[0] = 20 + (point[0] - 20) * 7.5;
        point[1] = 20 + (point[1] - 20) * 10;
        point[2] *= 22;
    }
    const ReferenceMesh embedded(std::move(deep));
    expect(embedded, {68, 38, 2}, {70, 38, 2}, false, SafetyError::collision, false,
           "probe starting inside a solid is blocked even when all its surfaces are out of reach");
}

void check_multiple_shells()
{
    auto solid = block();
    auto separate = block();
    for (auto& vertex : separate.vertices) vertex[0] += 6;
    append_shell(solid, separate);

    const ReferenceMesh separated(std::move(solid));
    const auto split = separated.check({23, 22, 4.2}, {27, 22, 4.2}, true);
    if (!split || split.supports_extrusion || !split.supports_between(0.0, 0.20) ||
        !split.supports_between(0.80, 1.0) || split.supports_between(0.20, 0.80) ||
        split.supports_between(0.50, 0.50)) {
        std::cerr << "partial support on separate parts did not preserve the uncovered gap\n";
        std::exit(EXIT_FAILURE);
    }

    auto big = block();
    for (auto& vertex : big.vertices) {
        vertex[0] = 20 + (vertex[0] - 20) * 15;
        vertex[1] = 20 + (vertex[1] - 20) * 15;
        vertex[2] *= 15;
    }
    auto inverted = big;
    for (auto& vertex : inverted.vertices) {
        vertex[0] += 5;
        vertex[1] += 4;
        vertex[2] += 2;
    }
    append_shell(big, inverted, true);

    const ReferenceMesh overlapping(std::move(big));
    // The path is far from both shells' faces, so only their occupied interiors can block it.
    expect(overlapping, {61, 50, 15}, {62, 50, 15}, false, SafetyError::collision, false,
           "opposite input windings cannot cancel overlapping solid interiors");
}

void check_invalid_meshes()
{
    rejects({}, "empty reference");

    auto geometry = block();
    geometry.faces.pop_back();
    rejects(std::move(geometry), "open triangle shell");

    geometry = block();
    geometry.faces.push_back(geometry.faces.front());
    rejects(std::move(geometry), "duplicate face and non-manifold edges");

    geometry = block();
    std::swap(geometry.faces[0][0], geometry.faces[0][1]);
    rejects(std::move(geometry), "locally reversed face winding");

    geometry = block();
    geometry.faces[0][0] = 100;
    rejects(std::move(geometry), "triangle index outside the vertex array");

    geometry = block();
    geometry.vertices[0] = geometry.vertices[1];
    rejects(std::move(geometry), "zero-area triangle");

    geometry = block();
    geometry.vertices[0][0] = std::numeric_limits<double>::infinity();
    rejects(std::move(geometry), "nonfinite vertex");

    geometry = block();
    geometry.vertices[0][2] = -0.1;
    rejects(std::move(geometry), "reference below the bed");

    geometry = block();
    geometry.vertices[0][0] = 180.1;
    rejects(std::move(geometry), "reference outside the bed width");

    geometry = block();
    geometry.vertices[4][2] = 180.1;
    rejects(std::move(geometry), "reference higher than the build volume");
}

} // namespace

int main()
{
    check_flat_surface();
    check_angled_surface();
    check_offset_probe();
    check_multiple_shells();
    check_invalid_meshes();
    std::cout << "Live Draw reference mesh support, clearance and validation fixtures passed.\n";
}
