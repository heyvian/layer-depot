const prusaVendorId = 0x2c99;
const portOrder = new Intl.Collator(undefined, { numeric: true });
const portsChannel = 'layerform:serial-ports';
const selectChannel = 'layerform:serial-select';
const cancelChannel = 'layerform:serial-cancel';

function installSerialChooser({ window, appURL, ipc = require('electron').ipcMain }) {
  const contents = window.webContents;
  const session = contents.session;
  const app = new URL(appURL);
  let nextRequest = 0;
  let pending;

  // Node reports a null origin for custom schemes even when Chromium treats
  // the scheme as standard. Compare its URL components explicitly.
  function matchesApp(value, requirePath) {
    try {
      const url = new URL(value);
      return url.protocol === app.protocol && url.host === app.host && !url.username && !url.password
        && (!requirePath || url.pathname === app.pathname);
    } catch {
      return false;
    }
  }

  function trustedContents(candidate) {
    return candidate === contents && !contents.isDestroyed() && matchesApp(contents.getURL(), true);
  }

  function trustedSender(event) {
    return trustedContents(event.sender) && event.senderFrame?.parent === null
      && matchesApp(event.senderFrame.url, true);
  }

  function answer(portId) {
    if (!pending) return false;
    const { callback } = pending;
    pending = undefined;
    callback(portId);
    return true;
  }

  function cancelPending() {
    answer('');
  }

  function publishPorts() {
    const ports = [...pending.ports.values()].map(port => {
      const portName = port.portName;
      const displayName = port.displayName;
      const name = displayName && portName && !displayName.includes(portName)
        ? `${displayName} (${portName})` : displayName || portName || 'Serial device';
      return { id: port.portId, portName, name, vendorId: port.vendorId, productId: port.productId, serialNumber: port.serialNumber };
    });
    ports.sort((a, b) => Number(Number(b.vendorId) === prusaVendorId) - Number(Number(a.vendorId) === prusaVendorId)
      || portOrder.compare(a.portName ?? a.name, b.portName ?? b.name));
    contents.send(portsChannel, { requestId: pending.requestId, ports });
  }

  function choose(event, portList, candidate, callback) {
    event.preventDefault();
    if (!trustedContents(candidate)) {
      callback('');
      return;
    }
    cancelPending();
    pending = { requestId: ++nextRequest, callback, ports: new Map(portList.map(port => [port.portId, port])) };
    publishPorts();
  }

  function portAdded(_event, port, candidate) {
    if (!pending || !trustedContents(candidate)) return;
    pending.ports.set(port.portId, port);
    publishPorts();
  }

  function portRemoved(_event, port, candidate) {
    if (!pending || !trustedContents(candidate)) return;
    if (pending.ports.delete(port.portId)) publishPorts();
  }

  session.setPermissionCheckHandler((candidate, permission, origin, details) => permission === 'serial'
    && details?.isMainFrame === true && trustedContents(candidate)
    && matchesApp(origin, false) && matchesApp(details.requestingUrl, true));
  session.setPermissionRequestHandler((candidate, permission, callback, details) => {
    callback(permission === 'serial' && details?.isMainFrame === true && trustedContents(candidate)
      && matchesApp(details.requestingUrl, true));
  });
  // Electron's default device handler grants access only to ports selected in
  // the chooser and keeps those grants in memory.
  session.on('select-serial-port', choose);
  session.on('serial-port-added', portAdded);
  session.on('serial-port-removed', portRemoved);

  ipc.handle(selectChannel, (event, requestId, portId) => Boolean(trustedSender(event)
    && pending && pending.requestId === requestId && pending.ports.has(portId) && answer(portId)));
  ipc.handle(cancelChannel, (event, requestId) => Boolean(trustedSender(event)
    && pending && pending.requestId === requestId && answer('')));

  contents.on('did-start-loading', cancelPending);
  contents.on('render-process-gone', cancelPending);
  contents.once('destroyed', () => {
    cancelPending();
    session.off('select-serial-port', choose);
    session.off('serial-port-added', portAdded);
    session.off('serial-port-removed', portRemoved);
    session.setPermissionCheckHandler(() => false);
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ipc.removeHandler(selectChannel);
    ipc.removeHandler(cancelChannel);
  });
}

module.exports = { installSerialChooser };
