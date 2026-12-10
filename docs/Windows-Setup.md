# Windows setup

Layer Depot’s native preview targets Windows 10 and 11 x64. It opens the slicer, Design, and printer controls in one main window.

## Download and open

1. Find a published `native-v…` release and choose `Layer-Depot-Native-<version>-Windows-x64.zip`. If no native ZIP is listed yet, check the Windows build. The release publishes after Windows startup and updater verification. [Native Windows releases](https://github.com/heyvian/layer-depot/releases?q=native-v&expanded=true) · [Native Windows build status](https://github.com/heyvian/layer-depot/actions/workflows/native-orca.yml)
2. Extract the entire ZIP to a folder you can write to. Keep the `versions` folder beside **Layer Depot.exe**.
3. Open the top-level **Layer Depot.exe**. In Prepare, select the printer and nozzle that match your equipment. [USB printing](USB-Printing.md) · [Design and Live Draw](Design-and-Live-Draw.md)

The Windows `v0.2.x` downloads, including the 0.2.1 portable EXE, are archived Electron builds that opened OrcaSlicer separately. If you used that version, download and extract the native ZIP once to move to the native update channel. [Legacy 0.2.1 release](https://github.com/heyvian/layer-depot/releases/tag/v0.2.1)

## Update Layer Depot

Open **Help → Check for Updates**, or let the app check in the background. Layer Depot verifies the release ZIP and stages the update. Finish any print, then choose **Restart to update** when the app says it is ready. Reopening the top-level launcher also applies a staged update.

## If the main window does not open

Check that the archive has been fully extracted, and that you started **Layer Depot.exe** from the top-level folder. If startup still fails, report the native version, Windows version, and any message you saw. [Report a startup problem](https://github.com/heyvian/layer-depot/issues/new)
