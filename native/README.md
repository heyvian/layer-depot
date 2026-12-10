# Native Layer Depot preview

The native preview builds OrcaSlicer v2.5.3 at commit `40c05129f566f3aef354ef4f9a6b3761fc678365` with the changes in `orca-layer-depot.patch`. The Windows x64 build uses Visual Studio's clang-cl, CMake 4.3.0 and Ninja 1.13.2.

Run **Build the native Layer Depot preview** in GitHub Actions. A successful run produces the `Layer-Depot-Native-0.3.2-Windows-x64.zip` archive. Extract it and open **Layer Depot.exe** from the top-level folder. The launcher uses `versions/0.3.2/orca-slicer.exe` and its adjacent OrcaSlicer resources. The version folder includes the upstream license, the source patch and exact build provenance.

## Stream a plate

1. Choose a Prusa MINI-family preset in Orca's printer settings and slice the current plate.
2. Open the **Print** dropdown and choose **Stream to Printer**. Select the printer's COM port and connect. The dialog checks the firmware identity before enabling **Start print**.
3. To have your phone control the printer, select **Android Buddy** in the stream dialog. Pair the phone on the same Wi-Fi, then send the sliced job. Start from the phone or enable **Allow start from Windows** in the Android app.

Windows 10 and 11 use their included USB Serial Device driver for the MINI+. The USB dialog identifies a detected MINI+ without an assigned COM port. [Microsoft USB serial driver](https://learn.microsoft.com/en-us/windows-hardware/drivers/usbcon/usb-driver-installation-based-on-compatible-ids) · [Android Buddy APK](https://github.com/heyvian/layer-depot/releases/tag/v0.2.0)

## Design beta

1. Start a model project with a Prusa MINI-family FFF preset and one filament. Select **Plate 1** and use the stock 180 × 180 × 180 mm build volume with zero slicer Z offset. Open the **Prepare** dropdown and select **Design**.
2. Choose **Tilted tube** for a wall that starts flat and gradually transitions into layers that move in XY and Z together. Set the diameter, height, tilt direction, transition and wall count. To texture an imported mesh, place one printable instance of a watertight solid on the plate and choose **Placed model surface**. That source traces one closed exterior contour at each horizontal layer. It supports one solid part with no holes, separate islands, modifiers or infill.
3. Add a PNG, JPEG or BMP in **Image mapping**. Brightness can displace the wall and vary extrusion independently. Repeats run around each contour and up the wall. **Skip dark pixels** can introduce short gaps above the first two layers, limited to 0.8 mm per gap and 5% of each contour. **Fuzzy skin** offers smooth noise, pebbles and ridges. **Weave** embosses plain, twill or basket patterns on the wall.
4. Choose **Generate toolpaths**. Orca's **Preview** opens the generated G-code so you can inspect deposition and travel. Then choose **Export G-code** or **Stream to Printer**. After changing the settings, generate a fresh preview.

Design checks the build bounds, permitted slope, Z speed, volumetric flow and clearance around the generated deposits using an approximate stock MINI+ toolhead. Hardware outside that model, such as clips, fixtures and custom toolheads, can still collide. Inspect the preview and try a small sample on a clear bed before committing to a larger print.

The tube workflow draws on curved fixed-axis FFF and explicit nonplanar toolpaths. Lithophanes and Orca's Fuzzy Skin settings show how brightness, surface displacement and extrusion can control texture. MIT's DefeXtiles explores textile effects made by FDM. [CurviSlicer](https://doi.org/10.1145/3306346.3323022) · [FullControl nonplanar spacer](https://github.com/FullControlXYZ/fullcontrol/blob/master/models/nonplanar_spacer.ipynb) · [Lithophanes](https://pmc.ncbi.nlm.nih.gov/articles/PMC9385137/) · [OrcaSlicer Fuzzy Skin](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.3/src/libslic3r/PrintConfig.cpp#L4272-L4350) · [MIT DefeXtiles](https://www.media.mit.edu/projects/defextiles/overview/)

## Live Draw on Windows

With a stock Prusa MINI preset selected, open **Design → Live Draw**. Start in Practice to learn the controls. For physical drawing, clear the bed, check the nozzle and filament preset, connect to the MINI+ COM port, and choose **Arm live printing**. The printer homes, levels the mesh, and heats using the selected profile. Keep the printer in sight while drawing.

| Input | Effect |
| --- | --- |
| Mouse or tablet pen | Moves the toolhead relative to the pointer while the drawing area has focus |
| Hold left click or **Shift** | Deposits material while moving. Shift also works with keyboard-only drawing |
| **W A S D** or arrows | Adds movement in the active view. In an elevation, up and down move Z |
| **R / F** | Raises and lowers Z in plan. In an elevation, moves toward and away from the camera |
| **1 / 2 / 3 / 4 / 5** | Top, north, east, south, and west views |
| **Space** | Enables or disables extrusion. Releasing the pen or turning extrusion off requests a small retraction |
| **Low / Medium / High** and hold **Q / E** | Sets the base bead size and trims it down or up while held |
| **Finish and cool** or **Esc** | Finish drains movement and switches off heat. While armed, Esc requests an emergency stop |

The trace shows completed extrusion and marks the one move currently sent to the printer. Motion is capped, and extrusion scales with the distance actually moved. When the drawing area loses focus, it clears new input and retracts after any in-flight step. Live Draw ends after 90 seconds without motion.

Live Draw checks local support and clearance against recorded deposits. Use travel mode to lift over a previous stroke and to jog in Z. A supported ramp can add Z while extruding. The toolhead model cannot see clips, previously printed objects, or loose filament. If USB drops or the stop cannot be confirmed, use the printer controls to stop it and turn off its heaters.

## MINI+ performance and firmware

Select the stock **Prusa MINI** preset for standard settings or **Prusa MINIIS** for Input Shaper settings. Match the preset to the installed nozzle. Prusa introduced stable Input Shaper and Pressure Advance support for the MINI and MINI+ in firmware 5.1.0. Layer Depot verifies that the connected printer reports Input Shaper support before streaming a job that requires it. The presets retain their Orca motion limits. [Prusa firmware 5.1.0](https://github.com/prusa3d/Prusa-Firmware-Buddy/releases/tag/v5.1.0)

With a MINI preset selected, open **Help → Prusa MINI+ setup** for profile and firmware guidance. Micro-USB carries G-code and firmware information. To update the printer, use Prusa's official MINI `.bbf` on a flash drive in the printer's USB-A port and confirm the update on the printer. Prusa documents the extra bootloader update required for firmware older than 4.4.0. [Prusa MINI and MINI+ firmware guide](https://help.prusa3d.com/article/firmware-updating-mini-mini_124784)

## Build and verify

The **Build and cache the Windows x64 dependencies** option prepares the dependency cache for the app build. At this exact upstream revision, the upstream Windows x64 job spent 57 minutes building dependencies, 70 minutes compiling Orca and its tests, and 6 minutes running tests. A cache hit can skip the dependency compile. Runner speed, downloads, and the compiler object cache affect subsequent timings.

The preview build runs the native unit suite, checks the installed executable's slicing help, and verifies that the extracted ZIP's launcher opens the expected versioned OrcaSlicer window. It also tests that the updater can stage the exact release ZIP. Printing over USB and Android still needs a trial with a physical Prusa MINI+.

The upstream compatibility workflow compiles the portable MINI serial and Design code against the latest stable Orca source. Its fixtures inspect generated XYZ and extrusion moves and validate that a textured tilted tube passes the serial streamer's G-code preflight.

Select **Publish the tested native ZIP as a GitHub preview release** when dispatching the workflow to publish the verified archive as `native-v0.3.2`. The native launcher checks `native-v` releases, verifies the ZIP's GitHub SHA-256 digest, and stages the newer version directory. Use **Restart to update** in the app once it is ready, or open **Layer Depot.exe** again to start the staged version.
