# Native Layer Depot preview

The native preview builds OrcaSlicer v2.5.3 at commit `40c05129f566f3aef354ef4f9a6b3761fc678365` with the changes in `orca-layer-depot.patch`. The Windows x64 build uses Visual Studio's clang-cl, CMake 4.3.0 and Ninja 1.13.2.

Run **Build the native Layer Depot preview** in GitHub Actions. A successful run produces the `Layer-Depot-Native-Orca-v2.5.3-Windows-x64` artifact. Extract it and open `orca-slicer.exe`. It includes the upstream license, the source patch and the exact build provenance.

The **Build and cache the Windows x64 dependencies** option prepares the dependency cache for the app build. At this exact upstream revision, the upstream Windows x64 job spent 57 minutes building dependencies, 70 minutes compiling Orca and its tests, and 6 minutes running tests. A cache hit can skip the dependency compile. Runner speed, downloads, and the compiler object cache affect subsequent timings.

The preview build runs the native unit suite and checks that the installed executable loads and prints its slicing help. The stream controls and actual USB printing need a Windows hardware trial with a Prusa MINI+.
