# Layer Depot for Windows

Layer Depot includes the full OrcaSlicer desktop interface, direct USB printing for the Prusa MINI+, and Path Lab in one Windows app. OrcaSlicer, USB Print and Path Lab are tabs in the same window.

The native Windows preview builds the Print and Design controls directly into OrcaSlicer. [Native build and printing guide](native/README.md)

## Get started

1. Download and run the portable Windows x64 EXE. If you use a ZIP build, extract it and open `Layer Depot.exe`. [Download Layer Depot](https://github.com/heyvian/layer-depot/releases).
2. Open a model in **OrcaSlicer**, select the **MINI+ USB** printer preset and prepare the plate. Slice it and use the **Print** action.
3. Review the job in **USB Print**. Plug a micro-USB **data** cable into the printer’s micro-USB port and your PC. Select **Connect printer**, choose **This computer**, then select the MINI+ COM port.
4. Select **Stream job**. Check that the printer is idle and the plate is clear, then select **Start printing**. Keep Layer Depot open and Windows awake until the job finishes. The printer’s display can pause or cancel a serial job.

Layer Depot checks the firmware identity when it connects. Streaming uses numbered and checksummed G-code, waits for printer acknowledgments, and checks for motion completion. If USB becomes unavailable during an emergency, use the printer’s physical controls. A disconnected stream cannot resume from the last acknowledged line.

On Windows 10 and 11, the MINI+ uses the included **USB Serial Device** driver. Its COM port appears in Device Manager under **Ports (COM & LPT)** when Windows has assigned it. The native Stream to Printer dialog checks for a connected MINI+ that has no COM port. [Microsoft USB serial driver](https://learn.microsoft.com/en-us/windows-hardware/drivers/usbcon/usb-driver-installation-based-on-compatible-ids) · [Prusa MINI+ firmware](https://github.com/prusa3d/Prusa-Firmware-Buddy/blob/v8.0.3/include/common/printer_model_data.hpp#L82)

## Android USB companion

Layer Depot Buddy lets a phone running Android 8.0 or later stream to the MINI+ over USB while Layer Depot for Windows handles slicing and preview. The phone receives the complete text G-code file over your local Wi-Fi and owns the printer connection for the job.

1. Install the **Layer Depot Buddy** APK. Connect the phone and PC to the same private Wi-Fi network. [Layer Depot releases](https://github.com/heyvian/layer-depot/releases)
2. Connect the phone to the printer’s micro-USB port with a USB data cable and a USB-OTG adapter, or a USB-C to micro-USB data cable that supports host mode. Power the MINI+ from its usual supply. In the phone app, tap **Connect printer** and grant USB access when Android asks.
3. On the phone, tap **Start receiving**, then use **Copy code** or **Share code**. In **USB Print** on Windows, select **Connect printer → Android phone**, paste the complete `LDB1.` pairing code, and select **Pair phone**.
4. Slice and review the job on Windows, then select **Send to phone**. Check that the printer is idle and the plate is clear. Review the staged job and select **Start print** on the phone.

For remote start, turn on **Allow start from Windows** on the phone during the current receiving session. The Windows **Start from Windows** action then becomes available for the staged job. The default requires confirmation on the phone. **Clear job** on the phone removes a staged job before it starts.

Pairing uses HTTPS on the local network. The code contains the phone’s address, a temporary access token, and a SHA-256 fingerprint used to verify the phone’s TLS certificate. Treat it like a temporary password. Restarting the receiver generates a new code. If pairing fails, check that both devices are on the same network and that the network permits devices to reach one another.

The phone streams the job through an Android foreground service. Once printing has started, it can continue if Windows closes or Wi-Fi drops. Keep the phone powered and attached to USB. Allow notifications to see phone print progress when the app is in the background. If you need to stop the print, use **Emergency stop** on the phone. Use the printer’s physical controls if you lose access to the phone. Reconnect the printer after an emergency stop or USB disconnect.

USB host printing still needs a hardware check with a phone and MINI+. Start with a small job and confirm discovery, progress and the stop controls while you are at the printer.

USB printing requires an Android device with USB host support and a cable that carries data. The companion uses Android’s built-in USB interface to talk to the MINI+ firmware over CDC serial. Actual compatibility depends on your phone, its USB adapter and the printer’s firmware. [Android USB host documentation](https://developer.android.com/develop/connectivity/usb/host)

## Windows updates

Layer Depot 0.2.1 includes OrcaSlicer 2.5.3. Open Help to see the versions. The bundled OrcaSlicer updates with Layer Depot. [OrcaSlicer 2.5.3](https://github.com/OrcaSlicer/OrcaSlicer/releases/tag/v2.5.3)

The Windows x64 portable EXE checks GitHub for a newer Layer Depot release, downloads it in the background, and verifies its published SHA-256 checksum. Close Layer Depot when no Windows USB job is printing to apply a verified update. In **Help → Windows updates**, you can also select **Check for updates** or **Restart to update**. Keep the EXE in a folder you can write to. The installer and ZIP builds can be updated by downloading a newer release. [Layer Depot releases](https://github.com/heyvian/layer-depot/releases)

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

The Windows build workflow checks stable OrcaSlicer releases weekly, runs the Layer Depot tests, and exercises the embedded Orca workspace before producing Windows artifacts. [Windows build workflow](.github/workflows/windows.yml)

### Android build

Use JDK 17 and an Android SDK. From the `android` directory, run the Gradle tests and build the APK.

```sh
./gradlew testDebugUnitTest assembleDebug
```

On Windows, use `gradlew.bat` with the same task names. The debug-signed APK is `android/app/build/outputs/apk/debug/app-debug.apk`. Install it with `adb install -r android/app/build/outputs/apk/debug/app-debug.apk` from the repository root or open it from the phone’s file manager and grant installation access when prompted.

For a hardware check, pair from Windows, send a small job, and verify the staged job on the phone. Start with a clear plate and stay at the printer. An emulator can check installation and app behavior. Confirm USB attachment, firmware identification, stream progress and stop controls with an actual Android phone and MINI+.

Layer Depot is provided under [AGPL-3.0](LICENSE). The app bundles the upstream OrcaSlicer runtime. Its license, precise upstream source revision and build information are included under `resources/orca`. Upstream development is on [GitHub](https://github.com/OrcaSlicer/OrcaSlicer). Clipper’s licenses are in [vendor](vendor/).
