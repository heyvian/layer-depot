# Design and Live Draw

**Design** generates experimental G-code for preview and export. **Live Draw** lets you draw in Practice or on a USB-connected Prusa MINI+. [Windows Setup](Windows-Setup.md) · [USB Printing](USB-Printing.md)

## Generate toolpaths in Design

Click the arrow next to **Prepare** and choose **Design**. Click **Prepare** itself to return to the standard slicer workspace. Use a MINI-family preset, **Plate 1**, one filament, zero slicer Z offset, and the stock 180 × 180 × 180 mm volume with no excluded bed regions.

- **Tilted tube** starts with flat layers and gradually tilts the wall loops, moving XY and Z together. Set the diameter, height, tilt, transition, and wall count.
- **Placed model surface** traces one printable, watertight solid with one closed exterior outline per layer. It generates walls only and excludes holes, islands, modifier volumes, and bridges.
- **Image mapping** uses PNG, JPEG, or BMP brightness to vary wall relief and extrusion independently. Repeat the image around or up the wall. **Skip dark pixels** allows gaps above the first two layers, up to 0.8 mm per gap and 5% per contour.
- **Fuzzy skin** offers smooth noise, pebbles, and ridges. **Weave** offers plain, twill, and basket relief. Combine them with image mapping.

Choose **Generate toolpaths**, inspect extrusion and travel in **Preview**, then **Export G-code** or **Stream to Printer**. Regenerate after changing settings. Design checks bounds, slope, Z speed, flow, and clearance using an approximate MINI+ toolhead model.

## Draw live

Open **Design → Live Draw…**. Practice uses the selected FFF preset’s rectangular plate. Click the canvas to focus it.

| Input | Action |
| --- | --- |
| Mouse or tablet pen | Move the toolhead target relative to the pointer |
| Hold left button or **Shift** | Extrude while moving when extrusion is enabled |
| **W A S D** or arrows | Move in the active view. Up and down move Z in an elevation |
| **R / F** | Raise or lower Z in Top view. Move toward or away from the camera in an elevation |
| **1 / 2 / 3 / 4 / 5** | Switch to Top, North, East, South, or West |
| **Space** | Enable or disable extrusion |
| **Low / Medium / High**, hold **Q / E** | Set the base flow, or temporarily lower or raise it |

The ghost follows the target, the dot marks the confirmed printer position, and the trace shows completed extrusion. Live Draw acts on the current steering input. The MINI+ can blend a few short moves it has already accepted over USB, and the dot and trace update when those moves finish. You can draw across earlier strokes. A straight upward jog travels without extrusion, even with the drawing input held. **Import mesh…** centers an STL, OBJ, or 3MF reference. **Use placed model** keeps the model’s plate position. **Position…** adjusts XY and rotation.

**Toolhead…** saves a ghost mesh per preset. Use millimeters and set the nozzle-tip origin or enter its coordinates. Practice includes original Ender-3 stock CAD and uses hotend meshes from presets when available. The MINI+ fallback is an approximate outline. USB clearance checks use the stock MINI+ carriage and probe model.

### Draw on the MINI+ over USB

Use a stock MINI-family setup with the same plate and filament requirements as Design. Clear the bed, attach a micro-USB data cable, select the COM port and click **Connect**. To measure a mesh, choose **Level bed**. **Arm live printing** homes and heats for drawing and reuses a mesh measured during the same connection at the selected bed temperature. The elevation views and Z jogs cover the MINI+ preset’s full 180 mm height. Live Draw shows actual and target temperatures for the nozzle and bed and flags readings that have stopped updating. End with **Finish and cool**. Press **Esc** to request an emergency stop. Live Draw ends and turns off the heaters after five minutes without motion. [USB Printing](USB-Printing.md)

For a physical reference, select **Use a physical part after homing**. Start with an empty bed. After homing and parking, secure the part in the displayed position and clear your hands before choosing **Confirm part placed**. Parts can be up to 32 mm tall and must leave room for parking. Keep the printer in sight. Clearance checks use the registered part, and earlier strokes can support new extrusion. A shifted part, loose filament, or an unmodeled fixture can still collide.

Automated checks cover generated Design G-code, motion in Practice, and modeled clearance. Live drawing on a physical MINI+ still needs verification.
