#!/usr/bin/env python3
"""Port selected PrusaSlicer 2.9.8 process presets to OrcaSlicer."""

import argparse
import configparser
import json
import re
import zipfile
from pathlib import Path

SOURCE_COMMIT = "9d6d12461f0ac466fa3f923a266a6ba818ef464a"
SOURCE_URL = (
    f"https://github.com/prusa3d/PrusaSlicer/blob/{SOURCE_COMMIT}"
    "/resources/profiles/PrusaResearch.ini"
)
PROCESS = re.compile(
    r"print:(?P<height>\d+\.\d+)mm (?P<quality>[A-Z ]+) "
    r"@(?:(?P<base_nozzle>0\.\d+) nozzle )?MINI(?:(?P<shaper>IS) (?P<shaper_nozzle>0\.\d+))?"
)
MK4_PROCESS = re.compile(r"print:(\d+\.\d+mm) ((?!SOLUBLE)[A-Z ]+) @MK4IS (0\.25|0\.4|0\.6|0\.8)")
MK3S_ADDITIONS = ("0.15mm SPEED @MK3", "0.20mm QUALITY @MK3")

# Convert fields which are directly equivalent in the two slicers.
DIRECT = {
    "avoid_crossing_perimeters": "reduce_crossing_wall",
    "bottom_solid_layers": "bottom_shell_layers",
    "bottom_solid_min_thickness": "bottom_shell_thickness",
    "bridge_angle": "bridge_angle",
    "bridge_flow_ratio": "bridge_flow",
    "brim_separation": "brim_object_gap",
    "brim_width": "brim_width",
    "dont_support_bridges": "bridge_no_support",
    "external_perimeter_acceleration": "outer_wall_acceleration",
    "external_perimeter_extrusion_width": "outer_wall_line_width",
    "external_perimeter_speed": "outer_wall_speed",
    "extrusion_width": "line_width",
    "fill_angle": "infill_direction",
    "fill_density": "sparse_infill_density",
    "fill_pattern": "sparse_infill_pattern",
    "first_layer_acceleration": "initial_layer_acceleration",
    "first_layer_extrusion_width": "initial_layer_line_width",
    "first_layer_height": "initial_layer_print_height",
    "first_layer_speed": "initial_layer_speed",
    "gap_fill_speed": "gap_infill_speed",
    "infill_acceleration": "sparse_infill_acceleration",
    "infill_extrusion_width": "sparse_infill_line_width",
    "infill_overlap": "infill_wall_overlap",
    "infill_speed": "sparse_infill_speed",
    "overhangs": "detect_overhang_wall",
    "perimeter_acceleration": "inner_wall_acceleration",
    "perimeter_extrusion_width": "inner_wall_line_width",
    "perimeter_speed": "inner_wall_speed",
    "perimeters": "wall_loops",
    "skirts": "skirt_loops",
    "solid_infill_acceleration": "internal_solid_infill_acceleration",
    "solid_infill_below_area": "minimum_sparse_infill_area",
    "solid_infill_extrusion_width": "internal_solid_infill_line_width",
    "solid_infill_speed": "internal_solid_infill_speed",
    "support_material": "enable_support",
    "support_material_angle": "support_angle",
    "support_material_bottom_interface_layers": "support_interface_bottom_layers",
    "support_material_buildplate_only": "support_on_build_plate_only",
    "support_material_contact_distance": "support_top_z_distance",
    "support_material_enforce_layers": "enforce_support_layers",
    "support_material_extrusion_width": "support_line_width",
    "support_material_interface_contact_loops": "support_interface_loop_pattern",
    "support_material_interface_layers": "support_interface_top_layers",
    "support_material_interface_pattern": "support_interface_pattern",
    "support_material_interface_spacing": "support_interface_spacing",
    "support_material_pattern": "support_base_pattern",
    "support_material_spacing": "support_base_pattern_spacing",
    "support_material_speed": "support_speed",
    "support_material_style": "support_style",
    "support_material_threshold": "support_threshold_angle",
    "support_tree_tip_diameter": "tree_support_tip_diameter",
    "thin_walls": "detect_thin_wall",
    "top_infill_extrusion_width": "top_surface_line_width",
    "top_solid_infill_acceleration": "top_surface_acceleration",
    "top_solid_infill_speed": "top_surface_speed",
    "top_solid_layers": "top_shell_layers",
    "top_solid_min_thickness": "top_shell_thickness",
}
for key in (
    "bridge_acceleration", "bridge_speed", "default_acceleration",
    "elefant_foot_compensation", "gcode_comments", "infill_anchor", "infill_anchor_max",
    "interface_shells", "layer_height", "min_bead_width", "min_feature_size", "min_skirt_length",
    "raft_contact_distance", "raft_expansion", "raft_first_layer_density",
    "raft_first_layer_expansion", "raft_layers", "seam_position", "skirt_distance",
    "skirt_height", "slice_closing_radius", "small_perimeter_speed", "thick_bridges",
    "travel_acceleration", "travel_speed", "travel_speed_z",
):
    DIRECT[key] = key


def resolve_ini(config, name):
    section = dict(config["print:" + name])
    result = {}
    for base in section.pop("inherits", "").split(";"):
        base = base.strip().strip('"')
        if base:
            result.update(resolve_ini(config, base))
    return result | section


def absolute(value, reference):
    """Orca's XY clearance and interface speed are absolute values."""
    if not value.endswith("%"):
        return value
    return f"{float(value[:-1]) * float(reference) / 100:.4f}".rstrip("0").rstrip(".")


def convert(values, nozzle):
    keys = {target: values[source] for source, target in DIRECT.items() if source in values}
    keys.update({
        "top_surface_pattern": "monotonicline",
        "bottom_surface_pattern": "monotonic",
        "wall_generator": values.get("perimeter_generator", "classic"),
        "initial_layer_infill_speed": values.get("first_layer_infill_speed", values["first_layer_speed"]),
        "support_interface_speed": absolute(values.get("support_material_interface_speed", "100%"),
                                            values["support_material_speed"]),
        # Prusa expresses clearance relative to outer perimeter extrusion width.
        "support_object_xy_distance": absolute(values["support_material_xy_spacing"],
                                               values["external_perimeter_extrusion_width"] or nozzle),
        "support_bottom_z_distance": values.get("support_material_bottom_contact_distance", "0"),
        "support_type": "normal(manual)" if values.get("support_material_auto") == "0" else "normal(auto)",
        "enable_overhang_speed": values.get("enable_dynamic_overhang_speeds", "0"),
        # Keep the MINI's single-extruder print behavior and host preprocessing.
        "enable_prime_tower": "0",
        "enable_arc_fitting": "1" if values.get("arc_fitting") == "emit_center" else "0",
    })
    # Zero for the bottom contact distance means to use the top gap in PrusaSlicer.
    if keys["support_bottom_z_distance"] == "0":
        keys["support_bottom_z_distance"] = keys["support_top_z_distance"]
    for quadrant in range(1, 5):
        prusa_speed = f"overhang_speed_{4 - quadrant}"
        if prusa_speed in values:
            keys[f"overhang_{quadrant}_4_speed"] = values[prusa_speed]
    if "gcode_resolution" in values:
        keys["resolution"] = values["gcode_resolution"]
    if "brim_width" in values and float(values["brim_width"]) == 0:
        keys["brim_type"] = "no_brim"
    return keys


def format_json(data):
    return json.dumps(data, indent="\t", ensure_ascii=False) + "\n"


def resolve_orca_preset(preset_dir, name):
    values = json.loads((preset_dir / f"{name}.json").read_text(encoding="utf-8"))
    parent = values.pop("inherits", "")
    if parent:
        return resolve_orca_preset(preset_dir, parent) | values
    return values


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("prusa_ini", type=Path)
    parser.add_argument("orca_source", type=Path)
    parser.add_argument("--import-zip", type=Path)
    parser.add_argument("--write-system", action="store_true")
    parser.add_argument("--include-mk4-and-mk3s", action="store_true")
    args = parser.parse_args()

    config = configparser.ConfigParser(interpolation=None, strict=False, delimiters=("=",))
    with args.prusa_ini.open(encoding="utf-8") as source:
        config.read_file(source)
    if config["vendor"]["config_version"] != "2.4.14":
        parser.error("expected PrusaResearch 2.4.14 from PrusaSlicer 2.9.8")

    process_dir = args.orca_source / "resources/profiles/Prusa/process"
    result = {}

    def add(source_name, name, printer, parent, nozzle):
        if name in result:
            parser.error(f"duplicate process: {name}")
        base = resolve_orca_preset(process_dir, parent)
        settings = convert(resolve_ini(config, source_name), nozzle)
        result[name] = {
            "type": "process",
            "name": name,
            "inherits": parent,
            "from": "system",
            "instantiation": "true",
            "compatible_printers": [printer],
            **{key: value for key, value in settings.items() if key == "layer_height" or base.get(key) != value},
        }

    for section in config.sections():
        match = PROCESS.fullmatch(section)
        if match is None:
            continue
        height, quality, base_nozzle, shaper, shaper_nozzle = match.groups()
        nozzle = base_nozzle or shaper_nozzle or "0.4"
        family = "MINIIS" if shaper else "MINI"
        target = family + (f" {nozzle}" if nozzle != "0.4" else "")
        name = f"{float(height):.2f}mm {quality.title()} @{target} (PrusaSlicer)"
        add(section.removeprefix("print:"), name, f"Prusa {family} {nozzle} nozzle",
            "process_common_miniis" if shaper else "fdm_process_common", nozzle)

    if len(result) != 39:
        parser.error(f"expected 39 MINI profiles, got {len(result)}")

    if args.include_mk4_and_mk3s:
        for section in config.sections():
            match = MK4_PROCESS.fullmatch(section)
            if not match:
                continue
            height, quality, nozzle = match.groups()
            source_name = section.removeprefix("print:")
            add(source_name, f"{height} {quality.title()} @MK4 {nozzle} (PrusaSlicer)",
                f"Prusa MK4 {nozzle} nozzle", "fdm_process_common", nozzle)
        for source_name in MK3S_ADDITIONS:
            height, quality, _ = source_name.split()
            add(source_name, f"{height} {quality.title()} @MK3S (PrusaSlicer)",
                "Prusa MK3S 0.4 nozzle", "fdm_process_common", "0.4")
        if len(result) != 62:
            parser.error(f"expected 62 MINI, MK4 and MK3S profiles, got {len(result)}")

    if args.write_system:
        # Keep the variable layer-height tool within the range of shipped presets.
        by_printer = {}
        for name, values in result.items():
            target = process_dir / f"{name}.json"
            if target.exists():
                setting_id = json.loads(target.read_text(encoding="utf-8")).get("setting_id")
                if setting_id:
                    identity = ("type", "name", "inherits", "from")
                    ordered = {key: values[key] for key in identity}
                    ordered["setting_id"] = setting_id
                    ordered.update((key, value) for key, value in values.items() if key not in identity)
                    values = ordered
            target.write_text(format_json(values), encoding="utf-8")
            for printer in values["compatible_printers"]:
                by_printer.setdefault(printer, []).append(float(values["layer_height"]))
        machine_dir = process_dir.parent / "machine"
        for printer, heights in by_printer.items():
            machine_file = machine_dir / f"{printer}.json"
            config = resolve_orca_preset(machine_dir, printer)
            overrides = json.loads(machine_file.read_text(encoding="utf-8"))
            previous = overrides.copy()
            for key, desired, bound in (("min_layer_height", min(heights), min),
                                        ("max_layer_height", max(heights), max)):
                old = config[key]
                old = float(old[0] if isinstance(old, list) else old)
                updated = bound(old, desired)
                if updated != old:
                    overrides[key] = [f"{updated:g}"]
            if overrides != previous:
                machine_file.write_text(format_json(overrides), encoding="utf-8")

    if args.import_zip:
        bundle = "Prusa process presets" if args.include_mk4_and_mk3s else "PrusaSlicer MINI and MINI+"
        metadata = {
            "id": "layer-depot-prusaslicer-2-9-8" if args.include_mk4_and_mk3s else "layer-depot-prusaslicer-mini-2-9-8",
            "name": bundle,
            "version": "1.0.0",
            "description": f"Process settings adapted from PrusaSlicer 2.9.8. Source: {SOURCE_URL}",
            "author": "Layer Depot and Prusa Research",
            "print_presets": [f"process/{name}.json" for name in sorted(result)],
        }
        with zipfile.ZipFile(args.import_zip, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.comment = (
                f"Layer Depot {bundle}. Licensed under AGPL-3.0.\n"
                f"PrusaSlicer 2.9.8 source: {SOURCE_URL}\n\n"
            ).encode() + (args.orca_source / "LICENSE.txt").read_bytes()
            archive.writestr("bundle_structure.json", format_json(metadata))
            for name, profile in sorted(result.items()):
                merged = resolve_orca_preset(process_dir, profile["inherits"]) | profile
                imported = {key: value for key, value in merged.items()
                            if key not in {"setting_id", "instantiation", "inherits"}}
                imported.update({"from": "User", "version": "2.5.3.0"})
                archive.writestr(f"process/{name}.json", format_json(imported))


if __name__ == "__main__":
    main()
