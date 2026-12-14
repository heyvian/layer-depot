# Native Layer Depot preview

The native preview builds OrcaSlicer v2.5.3 at commit `40c05129f566f3aef354ef4f9a6b3761fc678365` with the changes in `orca-layer-depot.patch`. The Windows x64 build uses Visual Studio's clang-cl, CMake 4.3.0 and Ninja 1.13.2.

Run **Build the native Layer Depot preview** in GitHub Actions. A successful run produces the `Layer-Depot-Native-0.3.17-Windows-x64.zip` archive. Extract it and open **Layer Depot.exe** from the top-level folder. Prepare, Preview, Design and printing run in the Layer Depot window. The version folder includes the upstream license, the source patch and exact build provenance.

## Prusa MINI and MINI+ process presets

Layer Depot 0.3.8 includes 62 process presets adapted from PrusaSlicer 2.9.8. The **Process** list shows the presets for the selected printer and nozzle.

- **MINI and MINI+** have all 39 options for 0.25, 0.4, 0.6 and 0.8 mm nozzles. Select **Prusa MINI** for standard firmware settings or **Prusa MINIIS** for Input Shaper.
- **Prusa MK4** has 21 PrusaSlicer Input Shaper options for 0.25, 0.4, 0.6 and 0.8 mm nozzles.
- **Prusa MK3S** has the **0.15 mm Speed** and **0.20 mm Quality** options for a 0.4 mm nozzle.

For Layer Depot 0.3.7, enable the matching printer and nozzle in the printer list, then open **File → Import → Import Configs** and select a preset ZIP directly. The matching **PrusaSlicer** entries appear in the **Process** list. [Download all 62 presets](downloads/Layer-Depot-Prusa-Process-Presets.zip) · [Download the 39 MINI presets](downloads/Layer-Depot-Prusa-MINI-Presets.zip)

The settings are adapted from Prusa Research’s AGPL-3.0 PrusaSlicer preset bundle 2.4.14. [Source](https://github.com/prusa3d/PrusaSlicer/blob/9d6d12461f0ac466fa3f923a266a6ba818ef464a/resources/profiles/PrusaResearch.ini)

## Roof infill

In **Prepare → Process → Strength → Infill**, set **Sparse infill density** for the body of the part. Set **Roof infill density** above 0% to give the sparse infill directly beneath each top shell its own density. **Roof infill layers** defaults to five printed layers, counted downward from each shell using the layer heights in the slice. Check the bands in **Preview**.

**Roof infill transition layers** gradually changes the density below the full-density band. At 15% sparse infill and 45% roof infill, three transition layers print at 22.5%, 30%, and 37.5% below the band. The default of zero keeps the direct change between densities.

The roof band uses the chosen infill pattern where the pattern supports local density. It uses **Rectilinear** for 100% roof density and for roofs on parts using Adaptive Cubic, Support Cubic, Lightning, or Locked Zag. Experimental adaptive density grading applies outside the roof band.

## Stream a plate

1. Choose a Prusa MINI-family preset in Orca's printer settings and slice the current plate.
2. Open the **Print** dropdown and choose **Stream to Printer**. Select the printer's COM port and connect. The dialog checks the firmware identity before enabling **Start print**.
3. To have your phone control the printer, select **Android Buddy** in the stream dialog. Pair the phone on the same Wi-Fi, then send the sliced job. Start from the phone or enable **Allow start from Windows** in the Android app.

During USB printing, use **Hide** to move the progress window out of the way while you keep editing or slicing. Reopen it with **View → USB Print Status**. Layer Depot streams the G-code saved when you opened the print window, so edits to the current project cannot change that job.

**G-code streamed** and the layer number follow acknowledged commands. The printer may still be executing queued moves after the stream reaches 100%. **Estimated time progress** compares elapsed active time with the current estimate of the total duration and shows 100% on confirmed completion. The time readout also shows elapsed minutes and the slicer's original estimate when the G-code provides it. Design estimates include generated toolpath motion and retractions.

For G-code with time markers, **Time remaining** and **Estimated finish** use the MINI+ firmware’s estimate when available. This includes speed changes made on the printer’s screen. Layer Depot checks for a new estimate every five seconds during streaming and falls back to the slicer’s estimate when firmware does not report a time.

The controls below the COM selector unlock after the first layer of a sliced plate. **Print speed** offers **Careful (50%)**, **Quiet (75%)**, **Standard (100%)**, **Sport (115%)**, and **Turbo (130%)**. Changes apply to upcoming moves. **Time remaining** and **Estimated finish** show the comparable **100%** estimate in parentheses when available. Faster moves can demand more flow from the nozzle. Use **Standard** if you see under-extrusion.

**Part cooling fan** defaults to **Auto (G-code)**. Select **Off**, **25%**, **50%**, **75%**, or **100%** for a temporary override. Switch back to **Auto** to restore the current fan setting from the sliced job.

Use **Stop print** to cut off the G-code stream and request the MINI+ firmware's normal print abort. The printer may finish queued moves or move the head to park. Layer Depot verifies that motion has finished and both heater targets are off before showing the print as stopped. Reconnect before starting another print. **Emergency stop** sends a full shutdown and requires a printer reset. [Prusa firmware serial abort](https://github.com/prusa3d/Prusa-Firmware-Buddy/blob/v8.0.3/src/marlin_stubs/host/M604.cpp)

Windows 10 and 11 use their included USB Serial Device driver for the MINI+. The USB dialog identifies a detected MINI+ without an assigned COM port. [Microsoft USB serial driver](https://learn.microsoft.com/en-us/windows-hardware/drivers/usbcon/usb-driver-installation-based-on-compatible-ids) · [Android Buddy APK](https://github.com/heyvian/layer-depot/releases/tag/v0.2.0)

## Design beta

1. Start a model project with a Prusa MINI-family FFF preset and one filament. Select **Plate 1** and use the stock 180 × 180 × 180 mm build volume with zero slicer Z offset. Click the arrow next to **Prepare** and choose **Design**.
2. Choose **Tilted tube** for a wall that starts flat and gradually transitions into layers that move in XY and Z together. Set the diameter, height, tilt direction, transition and wall count. To texture an imported mesh, place one printable instance of a watertight solid on the plate and choose **Placed model surface**. That source traces one closed exterior contour at each horizontal layer. It supports one solid part with no holes, separate islands, modifiers or infill.
3. Add a PNG, JPEG or BMP in **Image mapping**. Brightness can displace the wall and vary extrusion independently. Repeats run around each contour and up the wall. **Skip dark pixels** can introduce short gaps above the first two layers, limited to 0.8 mm per gap and 5% of each contour. **Fuzzy skin** offers smooth noise, pebbles and ridges. **Weave** embosses plain, twill or basket patterns on the wall.
4. Choose **Generate toolpaths**. Orca's **Preview** opens the generated G-code so you can inspect deposition and travel. Then choose **Export G-code** or **Stream to Printer**. After changing the settings, generate a fresh preview.

Design checks the build bounds, permitted slope, Z speed, volumetric flow and clearance around the generated deposits using an approximate stock MINI+ toolhead. Hardware outside that model, such as clips, fixtures and custom toolheads, can still collide. Inspect the preview and try a small sample on a clear bed before committing to a larger print.

The tube workflow draws on curved fixed-axis FFF and explicit nonplanar toolpaths. Lithophanes and Orca's Fuzzy Skin settings show how brightness, surface displacement and extrusion can control texture. MIT's DefeXtiles explores textile effects made by FDM. [CurviSlicer](https://doi.org/10.1145/3306346.3323022) · [FullControl nonplanar spacer](https://github.com/FullControlXYZ/fullcontrol/blob/master/models/nonplanar_spacer.ipynb) · [Lithophanes](https://pmc.ncbi.nlm.nih.gov/articles/PMC9385137/) · [OrcaSlicer Fuzzy Skin](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.3/src/libslic3r/PrintConfig.cpp#L4272-L4350) · [MIT DefeXtiles](https://www.media.mit.edu/projects/defextiles/overview/)

## Live Draw on Windows

Open **Design → Live Draw** to start in Practice with the selected FFF preset’s rectangular build plate. USB drawing is available for stock Prusa MINI-family presets. Clear the bed and check the nozzle and filament preset. Select the MINI+ COM port and choose **Connect**. Use **Level bed** to measure a mesh if needed, then choose **Arm live printing** to home the axes and heat for drawing. Arming reuses a mesh measured during the same connection at the selected bed temperature. Keep the printer in sight while drawing.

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

The print-head ghost follows your drawing target. A separate marker shows the position confirmed by the printer, and the trace shows completed extrusion. Elevation views and Z jogs cover the MINI+ preset’s full 180 mm height. Live Draw shows actual and target nozzle and bed temperatures. You can cross earlier strokes. A straight upward jog travels without extruding even while the drawing input is held. Motion is capped, and extrusion scales with the distance actually moved. When the drawing area loses focus, it clears new input and retracts after any in-flight motion. Live Draw ends and turns off the heaters after five minutes without motion.

**Import mesh…** centers an STL, OBJ, or 3MF on the plate. **Use placed model** keeps the selected model’s position. The reference appears in all five views, and **Position…** adjusts its XY offsets and rotation. Choose **Use a physical part after homing** when a matching solid will be physically present. Keep the bed empty while leveling or arming. After the nozzle parks and cools, place and secure the part in the displayed position, clear your hands, then choose **Confirm part placed**. This mode supports parts up to 32 mm tall with room for the head to park.

**Toolhead…** lets you load nozzle-aligned STL, OBJ, or 3MF geometry saved per printer preset. Use millimeters and set the mesh’s nozzle tip at its origin, or enter the tip coordinates in the file. Live Draw uses the original Ender-3 stock CAD and explicit hotend meshes available in Orca profiles. The MINI+ fallback is an approximate outline. Custom meshes change the ghost display. Physical reference clearance is modeled for the stock MINI+ carriage and SuperPINDA probe.

Live Draw checks clearance against a registered physical part. It uses earlier deposits and the registered part to check support for raised extrusion. The screen cannot detect an object that shifted, loose filament, or a fixture missing from the model. If USB drops or the stop cannot be confirmed, use the printer controls to stop it and turn off its heaters.

## MINI+ performance and firmware

Select the stock **Prusa MINI** preset for standard settings or **Prusa MINIIS** for Input Shaper settings. Match the preset to the installed nozzle. Prusa introduced stable Input Shaper and Pressure Advance support for the MINI and MINI+ in firmware 5.1.0. Layer Depot verifies that the connected printer reports Input Shaper support before streaming a job that requires it. The presets retain their Orca motion limits. [Prusa firmware 5.1.0](https://github.com/prusa3d/Prusa-Firmware-Buddy/releases/tag/v5.1.0)

With a MINI preset selected, open **Help → Prusa MINI+ setup** for profile and firmware guidance. Micro-USB carries G-code and firmware information. To update the printer, use Prusa's official MINI `.bbf` on a flash drive in the printer's USB-A port and confirm the update on the printer. Prusa documents the extra bootloader update required for firmware older than 4.4.0. [Prusa MINI and MINI+ firmware guide](https://help.prusa3d.com/article/firmware-updating-mini-mini_124784)

## Build and verify

The **Build and cache the Windows x64 dependencies** option prepares the dependency cache for the app build. At this exact upstream revision, the upstream Windows x64 job spent 57 minutes building dependencies, 70 minutes compiling Orca and its tests, and 6 minutes running tests. A cache hit can skip the dependency compile. Runner speed, downloads, and the compiler object cache affect subsequent timings.

The preview build runs the native unit suite, runs the installed executable's help command, and verifies that the extracted ZIP opens one responsive Layer Depot main window. It also tests that the updater can stage the exact release ZIP. The Windows package includes an app-local software OpenGL fallback. Printing over USB and Android still needs a trial with a physical Prusa MINI+. [Software renderer source and licenses](mesa/SOURCE.md)

The launcher links its checked-in Windows icon resource. After changing `assets/layerform.ico`, regenerate it from `native/launcher` with `go run github.com/akavel/rsrc@v0.10.2 -arch amd64 -ico ../../assets/layerform.ico -o layer-depot_windows_amd64.syso`.

The upstream compatibility workflow compiles the portable MINI serial and Design code against the latest stable Orca source. Its fixtures inspect generated XYZ and extrusion moves and validate that a textured tilted tube passes the serial streamer's G-code preflight.

Select **Publish the tested native ZIP as a GitHub preview release** when dispatching the workflow to publish the verified archive as `native-v0.3.17` and make it the current GitHub download. The native launcher checks `native-v` releases, verifies the ZIP's GitHub SHA-256 digest, and stages the newer version directory. Use **Restart to update** in the app once it is ready, or open **Layer Depot.exe** again to start the staged version.
