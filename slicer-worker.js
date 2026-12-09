import { sliceMeshSync } from './slicer-core.js';

self.onmessage = ({ data: { mesh, settings } }) => {
  try {
    const result = sliceMeshSync(mesh, settings, progress => self.postMessage({ progress }));
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
