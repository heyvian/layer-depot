const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('layerformDesktop', {
  serial: {
    onPorts: callback => subscribe('layerform:serial-ports', callback),
    selectPort: (requestId, portId) => ipcRenderer.invoke('layerform:serial-select', requestId, portId),
    cancel: requestId => ipcRenderer.invoke('layerform:serial-cancel', requestId),
  },
  orca: {
    detect: () => ipcRenderer.invoke('layerform:orca-detect'),
    setBounds: bounds => ipcRenderer.invoke('layerform:orca-ui-bounds', bounds),
    onState: callback => subscribe('layerform:orca-ui-state', callback),
    jobReviewed: () => ipcRenderer.invoke('layerform:orca-job-reviewed'),
    slice: (bytes, name) => ipcRenderer.invoke('layerform:orca-slice', bytes, name),
  },
  onGcode(callback) {
    const unsubscribe = subscribe('layerform:import-gcode', callback);
    ipcRenderer.invoke('layerform:renderer-ready').catch(() => callback({ error: 'Desktop file access could not initialize.' }));
    return unsubscribe;
  },
});
