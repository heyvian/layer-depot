# Automatic roof infill in Layer Depot

Layer Depot adds roof infill in the native Windows x64 build for `native-v0.3.16`. It is based on OrcaSlicer v2.5.3 at `40c05129f566f3aef354ef4f9a6b3761fc678365`. The implementation is recorded in the Layer Depot patch at `1a4885df9b885b9f4cc768d697ded049f1d65841`. [Layer Depot 0.3.16 for Windows](https://github.com/heyvian/layer-depot/releases/tag/native-v0.3.16) · [Pinned OrcaSlicer source](https://github.com/OrcaSlicer/OrcaSlicer/tree/40c05129f566f3aef354ef4f9a6b3761fc678365) · [Layer Depot patch](https://github.com/heyvian/layer-depot/blob/1a4885df9b885b9f4cc768d697ded049f1d65841/native/orca-layer-depot.patch)

## Behavior and settings

In **Prepare → Process → Strength → Infill**, **Sparse infill density** controls the body of the part. **Roof infill density** sets a separate density beneath each detected top shell. Its default is **0%**, which disables the feature. **Roof infill layers** defaults to **5** consecutive sparse layers below each shell. Depth follows the sliced layers even when layer heights vary. Equal body and roof densities leave the slice unchanged. The bands follow each roof’s XY footprint at its own height. [Config definitions](https://github.com/heyvian/layer-depot/blob/1a4885df9b885b9f4cc768d697ded049f1d65841/native/orca-layer-depot.patch#L19127-L19145) · [Strength tab](https://github.com/heyvian/layer-depot/blob/1a4885df9b885b9f4cc768d697ded049f1d65841/native/orca-layer-depot.patch#L31917-L31925) · [Control enablement](https://github.com/heyvian/layer-depot/blob/1a4885df9b885b9f4cc768d697ded049f1d65841/native/orca-layer-depot.patch#L19593-L19607)

**Roof infill transition layers** adds a ramp below the full-density band in Layer Depot 0.3.17. The setting counts additional sparse layers and defaults to zero. With 15% body infill, 45% roof infill, and three transition layers, the densities from the body up to the full band are 15%, 22.5%, 30%, 37.5%, and 45%. The ramp follows the roof footprint and stops where sparse fill is interrupted.

The band uses the selected sparse pattern where it supports local density. Adaptive Cubic, Support Cubic, Lightning, Locked Zag and 100% roof density use Rectilinear in the band. Gyroid, TPMS-D and TPMS-FK retain their pattern at the fixed roof density. Their adaptive density gradient still applies to the body where enabled. [Fill pattern dispatch](https://github.com/heyvian/layer-depot/blob/1a4885df9b885b9f4cc768d697ded049f1d65841/native/orca-layer-depot.patch#L19024-L19035) · [TPMS handling](https://github.com/heyvian/layer-depot/blob/1a4885df9b885b9f4cc768d697ded049f1d65841/native/orca-layer-depot.patch#L19039-L19057)

## Implementation

`PrintObject::prepare_infill()` calls `mark_roof_infill()` after `bridge_over_infill()` and before `combine_infill()`. It sweeps downward over the processed fill polygons. Actual top skins seed the mask, which follows solid and bridge fill into the first sparse layer. Each band then advances only through touching sparse fill. A gap or solid interruption ends that band at the affected XY. The sweep collects geometry across regions and applies each receiving region’s roof settings when splitting its `stInternal` surfaces. [Pipeline and setting invalidation](https://github.com/heyvian/layer-depot/blob/1a4885df9b885b9f4cc768d697ded049f1d65841/native/orca-layer-depot.patch#L19175-L19191) · [Geometry pass](https://github.com/heyvian/layer-depot/blob/1a4885df9b885b9f4cc768d697ded049f1d65841/native/orca-layer-depot.patch#L19197-L19298)

```text
shell = empty
bands = []
for layer from highest to lowest:
    sparse = union of stInternal fill on this layer
    bands = [shell ∩ sparse] + [band ∩ sparse for band in bands]
    shell = printed top skins on this layer ∪ (shell ∩ (solid fill ∪ bridge fill))
    for each enabled region:
        split stInternal against the union of the first N bands
        mark the intersecting pieces as roof infill
    keep at most the maximum enabled depth in bands
```

`Surface::roof_infill` carries the marking through copies and splits. Marked surfaces bypass infill combination and its clearance cut, so they retain their original layer thickness. Both settings invalidate infill preparation on reslice. Keep the marker lifecycle and combination exclusion together when porting. [Surface marker](https://github.com/heyvian/layer-depot/blob/1a4885df9b885b9f4cc768d697ded049f1d65841/native/orca-layer-depot.patch#L19362-L19390) · [Combination logic](https://github.com/heyvian/layer-depot/blob/1a4885df9b885b9f4cc768d697ded049f1d65841/native/orca-layer-depot.patch#L19303-L19342)

## Reproduce the stepped roof comparison

1. Make one solid with a **64 × 32 mm** footprint. Use a **12 mm** roof over one 32 × 32 mm half and a **20 mm** roof over the other half. Keep the faces flat and the base on the bed.
2. Use the same **Prusa MINI 0.4 nozzle** printer preset and PLA for both slices. Set the first and subsequent layer heights to **0.20 mm**, top shell layers to **4**, top shell thickness to **0.80 mm**, and sparse infill to **15% Rectilinear**. Leave infill combination off for this comparison.
3. Slice with roof density at **0%**, then change only roof density to **45%**. Use **25 roof infill layers**, giving a 5 mm band below each solid shell at this layer height. Set the transition to **0** to reproduce these screenshots.
4. In **Preview**, keep **Sparse infill** visible under **Line Type** and hide the remaining toolpaths. Show the full layer range and rotate to an axonometric view.
5. For the translucent view, turn on **Translucent filaments** under **Preferences → Graphics → G-code Preview**, use the filament color swatch to set its opacity to about 20%, and switch Preview from **Line Type** to **Filament**. The visibility filters carry over.

![Layer Depot Strength settings showing 15% sparse infill, 45% roof infill and 25 roof layers](roof-infill-settings.png)

| Roof infill off | Roof infill at 45% |
| --- | --- |
| ![Axonometric Preview of the full sparse infill stack with even density](roof-infill-preview-before.png) | ![Matched full-height Preview showing tighter paths at both roof bands](roof-infill-preview-after.png) |

Both captures use the published Windows package under Wine and show the full layer range from Z 0.20 to 20.00 mm. Only **Sparse infill** is visible, drawn at 21% opacity so the layers underneath show through. The 45% slice shows a 5 mm band under both roofs, with 15% infill below each band.

![Schematic cross-section showing separate 5 mm bands beneath both roofs](roof-infill-diagram.png)

The released slicer produced 181.4 mm of sparse extrusion path with roof infill off and 543.9 mm with it on, measured inside a central 24 × 20 mm area under each roof. The increases appeared across 25 layers per roof, at Z 6.4–11.2 mm and Z 14.4–19.2 mm respectively. The Z values mark the top of each printed layer.

## Verify a port

The Windows workflow builds OrcaSlicer with `build_win.bat --tests` and the workflow’s normal build flags. Run the same test command from the patched OrcaSlicer checkout after the Release build. [Windows build and test step](https://github.com/heyvian/layer-depot/blob/1a4885df9b885b9f4cc768d697ded049f1d65841/.github/workflows/native-orca.yml#L141-L159)

```bash
bash scripts/run_unit_tests.sh build/tests Release
```

For a focused run, pass the Catch2 selector `[RoofInfill]` to the built `fff_print_tests` executable. The cases check marked layers and generated sparse paths at different roof heights, Rectilinear and Gyroid, two layer heights, preserved perimeter lengths, infill combination outside the band, and exact recovery of baseline sparse paths after switching roof infill off. [Roof infill tests](../../native/orca-layer-depot.patch#L32080-L32179)

## Limits and related work

Bridge classification and anchor calculations use the regular infill settings because they run before roof marking. Arbitrary density changes can shift the pattern at the first denser layer. Physical print testing of density transitions is pending. The ramp interpolates the requested density between layers. When the infill generator changes its line spacing or phase, consecutive layers may have different line positions. The broader upstream discussion includes graduated density and multiple steps. [Orca issue #7454](https://github.com/OrcaSlicer/OrcaSlicer/issues/7454)

Upstream PR #15343 approaches the same roof support problem with a maximum bridge span and density doubling for eligible patterns. It is a useful reference for preserving line alignment and testing the transition between densities. [Orca PR #15343](https://github.com/OrcaSlicer/OrcaSlicer/pull/15343)
