import { cp, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'dist');
const staging = await mkdtemp(join(root, '.layer-depot-build-'));

// Keep desktop renderer assets independent of the main process and test files.
const rendererFiles = [
  'index.html',
  'styles.css',
  'app.js',
  'buddy-controls.js',
  'assets',
  'viewport.js',
  'slicer.js',
  'slicer-core.js',
  'slicer-worker.js',
  'mesh.js',
  'vendor',
  'mini-gcode.js',
  'experimental.js',
  'experimental-worker.js',
  'gcode.js',
  'gcode-worker.js',
  'serial.js',
];

try {
  for (const source of rendererFiles) {
    const destination = join(staging, source);
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(root, source), destination, { recursive: true });
  }
  await rm(output, { recursive: true, force: true });
  await rename(staging, output);
  console.log('Built the Layer Depot desktop renderer in dist/');
} finally {
  await rm(staging, { recursive: true, force: true });
}
