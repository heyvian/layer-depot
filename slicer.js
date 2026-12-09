export { createSampleMesh, meshFromTriangles, meshToStl, parseMesh, placeMesh } from './mesh.js';
export { DEFAULT_SLICE_SETTINGS } from './slicer-core.js';
import { sliceMeshSync } from './slicer-core.js';

export async function sliceMesh(mesh, settings = {}, { onProgress = () => {}, signal } = {}) {
  signal?.throwIfAborted();
  if (typeof Worker === 'undefined') return sliceMeshSync(mesh, settings, onProgress);
  const worker = new Worker(new URL('./slicer-worker.js', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    const finish = (callback, value) => {
      worker.terminate();
      signal?.removeEventListener('abort', abort);
      callback(value);
    };
    const abort = () => finish(reject, signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.progress != null) onProgress(data.progress);
      else if (data.error) finish(reject, new Error(data.error));
      else finish(resolve, data.result);
    };
    worker.onerror = event => finish(reject, new Error(event.message || 'The slicer worker could not start.'));
    worker.onmessageerror = () => finish(reject, new Error('The slicer worker returned an invalid result.'));
    try {
      worker.postMessage({ mesh, settings });
    } catch (error) {
      finish(reject, error);
    }
  });
}
