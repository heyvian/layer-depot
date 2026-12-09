# Native Layer Depot preview

The native preview builds OrcaSlicer v2.5.3 at commit `40c05129f566f3aef354ef4f9a6b3761fc678365` with the changes in `orca-layer-depot.patch`. The Windows x64 build uses Visual Studio's clang-cl, CMake 4.3.0 and Ninja 1.13.2.

Run **Build the native Layer Depot preview** in GitHub Actions. A successful run produces the `Layer-Depot-Native-0.3.0-Windows-x64.zip` archive. Extract it and open **Layer Depot.exe** from the top-level folder. The launcher uses `versions/0.3.0/orca-slicer.exe` and its adjacent OrcaSlicer resources. The version folder includes the upstream license, the source patch and exact build provenance.

## Stream a plate

1. Choose a Prusa MINI-family preset in Orca's printer settings and slice the current plate.
2. Open the **Print** dropdown and choose **Stream to Printer**. Select the printer's COM port and connect. The dialog checks the firmware identity before enabling **Start print**.
3. To have your phone control the printer, select **Android Buddy** in the stream dialog. Pair the phone on the same Wi-Fi, then send the sliced job. Start from the phone or enable **Allow start from Windows** in the Android app.

Windows 10 and 11 use their included USB Serial Device driver for the MINI+. The USB dialog identifies a detected MINI+ without an assigned COM port. [Microsoft USB serial driver](https://learn.microsoft.com/en-us/windows-hardware/drivers/usbcon/usb-driver-installation-based-on-compatible-ids) · [Android Buddy APK](https://github.com/heyvian/layer-depot/releases/tag/v0.2.0)

**Prepare** remains the normal Orca workspace. Open its dropdown to select **Design** and see the in-development overlay on the same plate.

## MINI+ performance and firmware

Select the stock **Prusa MINI** preset for standard settings or **Prusa MINIIS** for Input Shaper settings. Match the preset to the installed nozzle. Prusa introduced stable Input Shaper and Pressure Advance support for the MINI and MINI+ in firmware 5.1.0. Layer Depot verifies that the connected printer reports Input Shaper support before streaming a job that requires it. The presets retain their Orca motion limits. [Prusa firmware 5.1.0](https://github.com/prusa3d/Prusa-Firmware-Buddy/releases/tag/v5.1.0)

With a MINI preset selected, open **Help → Prusa MINI+ setup** for profile and firmware guidance. Micro-USB carries G-code and firmware information. To update the printer, use Prusa's official MINI `.bbf` on a flash drive in the printer's USB-A port and confirm the update on the printer. Prusa documents the extra bootloader update required for firmware older than 4.4.0. [Prusa MINI and MINI+ firmware guide](https://help.prusa3d.com/article/firmware-updating-mini-mini_124784)

## Build and verify

The **Build and cache the Windows x64 dependencies** option prepares the dependency cache for the app build. At this exact upstream revision, the upstream Windows x64 job spent 57 minutes building dependencies, 70 minutes compiling Orca and its tests, and 6 minutes running tests. A cache hit can skip the dependency compile. Runner speed, downloads, and the compiler object cache affect subsequent timings.

The preview build runs the native unit suite, checks the installed executable's slicing help, and verifies that the extracted ZIP's launcher opens the expected versioned OrcaSlicer window. It also tests that the updater can stage the exact release ZIP. Printing over USB and Android still needs a trial with a physical Prusa MINI+.

Select **Publish the tested native ZIP as a GitHub preview release** when dispatching the workflow to publish the verified archive as `native-v0.3.0`. The native launcher checks `native-v` releases, verifies the ZIP's GitHub SHA-256 digest, and stages the newer version directory. Use **Restart to update** in the app once it is ready, or open **Layer Depot.exe** again to start the staged version.
