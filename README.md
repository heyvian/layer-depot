# Layer Depot for Windows

Layer Depot includes the full OrcaSlicer desktop interface, direct USB printing for the Prusa MINI+, and Path Lab in one Windows app. OrcaSlicer, USB Print and Path Lab are tabs in the same window.

## Get started

1. Download and run the portable Windows x64 EXE. If you use a ZIP build, extract it and open `Layer Depot.exe`. [Download Layer Depot](https://github.com/heyvian/layer-depot/releases).
2. Open a model in **OrcaSlicer**, select the **MINI+ USB** printer preset and prepare the plate. Slice it and use the **Print** action.
3. Review the job in **USB Print**. Plug a micro-USB **data** cable into the printer’s micro-USB port and your PC. Select **Connect USB**, then choose the MINI+ COM port.
4. Select **Stream job**. Check that the printer is idle and the plate is clear, then select **Start printing**. Keep Layer Depot open and Windows awake until the job finishes. The printer’s display can pause or cancel a serial job.

Layer Depot checks the firmware identity when it connects. Streaming uses numbered and checksummed G-code, waits for printer acknowledgments, and checks for motion completion. If USB becomes unavailable during an emergency, use the printer’s physical controls. A disconnected stream cannot resume from the last acknowledged line.

## OrcaSlicer workflow

- **Full interface**. Supports, painting, materials, plate setup, custom profiles, calibration and the rest of OrcaSlicer’s controls are in the OrcaSlicer tab.
- **USB printing**. The bundled **MINI+ USB** preset connects OrcaSlicer’s Print action to the USB Print tab. The print stays in Layer Depot throughout slicing, review and streaming.
- **Slice directly**. In USB Print, import a MINI or MINI+ OrcaSlicer project (`.3mf`) and select **Slice model**. Layer Depot slices plate 1 with the project’s embedded settings. For a raw STL, OBJ, or mesh-only 3MF, it uses the bundled stock MINI 0.4 mm Standard/PLA presets.
- **Quick slicer**. Works without an Orca installation for STL and OBJ. It supports walls, top and bottom layers, grid or rectilinear infill, a brim and adjustable extrusion settings. It reports unsupported overhangs. Prepare supported or complex prints in OrcaSlicer.

Layer Depot accepts regular text G-code. Export text G-code from OrcaSlicer or PrusaSlicer when the slicer offers a binary G-code option.

## MINI+ startup profile

Generated jobs from the quick slicer and Path Lab use the built-in MINI+ startup sequence. It warms the nozzle for probing, heats the bed, homes the axes, builds a fresh bed mesh with `G29` and waits for the print temperature. **Printer startup** lets you switch auto bed leveling off, toggle the MINI model and nozzle diameter checks, and enable the stock front-edge purge line. The model and nozzle commands are checked by firmware when printing a file from the printer. For USB streaming, Layer Depot identifies the printer on connection and shows the G-code’s declared model and nozzle in the print review.

OrcaSlicer supplies the startup sequence for its raw MINI preset and uses the embedded start G-code for saved projects. Layer Depot shows the startup commands it finds in Orca-generated or imported G-code. To edit that sequence for an Orca job, use **Printer settings → Machine G-code** in OrcaSlicer and reslice.

## Path Lab

- **Wavy raster** generates standalone extrusion tracks that move up and down in one pass.
- **Conformal layers** builds a small coupon with a flat first layer and progressively wavier supported layers. The extrusion amount adjusts with the local spacing between layers.
- **Mesh surface follow** generates paths that follow the top surface of an STL or OBJ. Export the XYZ paths to use in a workflow where you can establish the substrate and its position. The overlay’s G-code export is disabled because the existing substrate and homing clearance cannot be verified.
- **XYZ paths or Bézier curves** converts paths you enter or import into an extrusion job, with a MINI+ startup and shutdown sequence. Coordinates are in millimeters and use the printer’s build plate origin.

The check estimates where the moving vertical nozzle, cone, hex, and body may hit material from earlier extrusion segments. It uses the supplied body radius, height and clearance margin. Flagged positions are marked in the preview and the job is withheld from USB streaming and G-code export. The approximation does not account for clips, a changed toolhead, warped material or obstacles already on the plate. The included toolhead dimensions are starting values and have not been measured against your machine.

### Path Lab file formats

CSV accepts XYZ columns, optionally with a header. A blank line separates paths. Use a `path,x,y,z` header to group multiple paths by ID instead.

```csv
x,y,z
60,85,0.24
90,85,0.31
120,85,0.24

120,88,0.24
90,88,0.30
60,88,0.24
```

JSON accepts arrays of XYZ points or a list of curve segments. The segment types are `line`, `quadratic` and `cubic`.

```json
{
  "paths": [
    [[60, 85, 0.24], [90, 85, 0.31], [120, 85, 0.24]],
    {
      "start": [60, 89, 0.24],
      "segments": [
        {
          "type": "cubic",
          "control1": [75, 89, 0.40],
          "control2": [100, 89, 0.40],
          "to": [120, 89, 0.24]
        }
      ]
    }
  ]
}
```

## Build

Use Node.js 22 or later. On Windows x64, these commands install dependencies, run tests and create the installer and portable ZIP in `release/`.

```powershell
npm ci
npm test
npm run package:windows
```

Run `node scripts/bundle-orca.mjs` before `npm start` on Windows to stage the pinned upstream runtime. The build verifies the official Windows x64 portable archive against its SHA-256. Use `node scripts/bundle-orca.mjs --latest` to stage the newest stable OrcaSlicer runtime with a published GitHub asset digest.

The [Windows build workflow](.github/workflows/windows.yml) checks stable OrcaSlicer releases weekly, runs the Layer Depot tests, and exercises the embedded Orca workspace before producing Windows artifacts. Installed copies update by installing a newer build.

Layer Depot is provided under [AGPL-3.0](LICENSE). The app bundles the upstream OrcaSlicer runtime. Its license, precise upstream source revision and build information are included under `resources/orca`. Upstream development is on [GitHub](https://github.com/OrcaSlicer/OrcaSlicer). Clipper’s licenses are in [vendor](vendor/).
