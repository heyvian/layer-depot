# Layer Depot for Windows

Layer Depot is a native Windows slicer built from OrcaSlicer, with direct USB streaming for the Prusa MINI+ and a **Design** workspace for experimental toolpaths. Slicing, preview, and printing run in the same window.

Read the setup and troubleshooting guides for Windows, USB printing, Android Buddy, Design, and Live Draw. [Layer Depot documentation](docs/README.md)

## Download for Windows

Use the **native Windows preview** on Windows 10 or 11 x64. Open the native releases list and look for a published release tagged `native-v…`. Download its `Layer-Depot-Native-<version>-Windows-x64.zip`, extract the entire archive, and open **Layer Depot.exe** from the top-level folder. Keep the adjacent `versions` folder with the launcher. [Native Windows releases](https://github.com/heyvian/layer-depot/releases?q=native-v&expanded=true)

If a native Windows ZIP is pending, you can build the preview from source. The `v0.2.x` Windows EXE and ZIP downloads are archived Electron builds. [Native build instructions](native/README.md#build-and-verify)

## Slice and print over USB

1. Open a model in Layer Depot and choose the stock **Prusa MINI** preset or its **Input Shaper** variant, matching the installed nozzle diameter. Choose **Slice plate**.
2. Connect your MINI+ to your PC with a micro-USB data cable. Open the **Print** dropdown and choose **Stream to Printer**.
3. Choose the printer's COM port and connect. Layer Depot checks the firmware identity before enabling **Start print**. Start with the printer idle and the plate clear.

Layer Depot sends numbered, checksummed text G-code and waits for printer acknowledgments. Windows 10 and 11 include the **USB Serial Device** driver used by the MINI+. [Native printing guide](native/README.md#stream-a-plate) · [Microsoft USB serial driver](https://learn.microsoft.com/en-us/windows-hardware/drivers/usbcon/usb-driver-installation-based-on-compatible-ids)

## Design and Live Draw

Click the arrow next to **Prepare** and choose **Design**. In the current source, **Design** generates tilted tubes and textured exterior walls with image-driven relief and flow, fuzzy skin, and weave effects. Generate the toolpaths, inspect extrusion and travel in **Preview**, and export the G-code or stream it to the MINI+. Check the native release notes for which tools are included in a download. [Design beta guide](native/README.md#design-beta)

**Live Draw** opens in Practice with the selected printer preset. The print-head ghost follows your drawing target and a separate marker shows the confirmed printer position. Practice supports reference models and preset-specific or custom nozzle-aligned toolhead meshes. Live USB drawing uses a stock Prusa MINI-family preset. [Live Draw guide](native/README.md#live-draw-on-windows)

## Android Buddy

Layer Depot Buddy is an optional Android 8.0+ companion with USB host support. It receives the full sliced job over local Wi-Fi and streams it to the MINI+ over USB. Select **Android Buddy** in the native **Stream to Printer** dialog to pair your phone. The companion APK is available in the `v0.2.0` release assets. [Android Buddy APK](https://github.com/heyvian/layer-depot/releases/download/v0.2.0/Layer-Depot-Buddy-Android.apk) · [Pairing guide](native/README.md#stream-a-plate)

## Native build and updates

The Windows x64 preview builds the Layer Depot source patch against pinned OrcaSlicer 2.5.3. The GitHub Actions build compiles and tests the patched app, checks that the extracted Windows ZIP opens its native window, and verifies that the updater accepts the archive. [Native build and verification guide](native/README.md#build-and-verify) · [Windows native build workflow](.github/workflows/native-orca.yml)

The native launcher checks the `native-v…` release channel and verifies a newer archive's published SHA-256 before staging it. Choose **Restart to update** when it is ready or reopen **Layer Depot.exe**. Windows Electron builds have their own archived release history. [Legacy Windows releases](https://github.com/heyvian/layer-depot/releases/tag/v0.2.1) · [Archived Electron documentation](https://github.com/heyvian/layer-depot/blob/v0.2.1/README.md)

To build Android Buddy from source, use JDK 17 and an Android SDK. From `android/`, run `./gradlew testDebugUnitTest assembleDebug` or use `gradlew.bat` on Windows. Find the debug-signed APK at `android/app/build/outputs/apk/debug/app-debug.apk`. [Android build workflow](.github/workflows/android.yml)

Layer Depot is released under [AGPL-3.0](LICENSE). The native version folder includes the upstream license, the source patch, and the exact build provenance. [OrcaSlicer source](https://github.com/OrcaSlicer/OrcaSlicer)
