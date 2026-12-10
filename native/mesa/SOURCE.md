# Windows software OpenGL

Layer Depot bundles the x64 `opengl32.dll` and `libgallium_wgl.dll` from the Mesa 26.3.1 MSVC distribution for Windows. The app uses these files when it falls back to software rendering. [Windows binaries and build recipe](https://github.com/pal1000/mesa-dist-win/releases/tag/26.3.1) · [Mesa source archive](https://archive.mesa3d.org/mesa-26.3.1.tar.xz)

The SHA-256 of `mesa3d-26.3.1-release-msvc.7z` is `64e84cf13d67dd354640bf443ed0445e6a83afd06a5729f0750b3744d633b3f1`. The bundled Gallium build identifies LLVM 23.1.6, revision `5b10d2d74929eae78912771222c9855af97496f4`. [LLVM source](https://github.com/llvm/llvm-project/tree/5b10d2d74929eae78912771222c9855af97496f4/llvm)

The accompanying notices come from the [Mesa 26.3.1 source](https://gitlab.freedesktop.org/mesa/mesa/-/blob/mesa-26.3.1/docs/license.rst), the [Mesa Windows distribution](https://github.com/pal1000/mesa-dist-win/blob/26.3.1/LICENSE), and the [LLVM revision](https://github.com/llvm/llvm-project/blob/5b10d2d74929eae78912771222c9855af97496f4/llvm/LICENSE.TXT) used in that build.
