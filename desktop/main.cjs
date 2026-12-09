const { app, BrowserWindow, dialog, ipcMain, protocol, screen } = require('electron');
const fs = require('node:fs/promises');
const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { installSerialChooser } = require('./serial-main.cjs');
const { detectOrca, sliceWithOrca } = require('./orca.cjs');
const { configureOrcaDevice } = require('./orca-device.cjs');
const { openOrcaWorkspace } = require('./orca-window.cjs');
const { startPrintHost } = require('./print-host.cjs');
const { BuddyClient, parsePairingCode } = require('./buddy-client.cjs');
const { createUpdater } = require('./updater.cjs');

const appURL = 'layerform://app/index.html';
const projectRoot = path.join(__dirname, '..');
const staticRoot = path.join(projectRoot, 'dist');
const bundledRoot = app.isPackaged ? path.join(process.resourcesPath, 'orca') : path.join(projectRoot, 'build', 'orca-runtime');
const helper = app.isPackaged ? path.join(process.resourcesPath, 'OrcaWindow.ps1') : path.join(__dirname, 'OrcaWindow.ps1');
const maxFileBytes = 128 * 1024 * 1024;
const smokeTest = process.argv.includes('--smoke-test');
const smokeMarker = smokeTest ? process.env.LAYER_DEPOT_SMOKE_MARKER : undefined;
const contentTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};
let window;
let dataDirectory;
let host;
let setupError;
let workspaceSetup;
let orca;
let workspace;
let workspaceState = { type: 'starting' };
let workspaceBounds;
let closingOrca = false;
let rendererReady = false;
let pendingFile;
let awaitingFileReview = false;
let slicing = false;
let smokeTimer;
let buddyClient;
let startupLog;
let updater;
let usbPrinting = false;
let closeForUpdate = false;
let updateClosePending = false;
let restartAfterUpdate = false;
let workspaceVisible = false;

function traceStartup(message) {
  if (!startupLog) return;
  try { appendFileSync(startupLog, `${new Date().toISOString()} ${message}\n`); } catch {}
}

function startupFailure(title, error) {
  traceStartup(`${title}: ${error.message}`);
  console.error(error);
  if (!smokeTest) dialog.showErrorBox(title, startupLog ? `${error.message}\n\nStartup log: ${startupLog}` : error.message);
  app.exit(1);
}

function pairedBuddy() {
  if (!buddyClient) throw new Error('Pair your Android phone first.');
  return buddyClient;
}

protocol.registerSchemesAsPrivileged([{
  scheme: 'layerform',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}]);

function authorized(event) {
  return window && event.sender === window.webContents && event.senderFrame?.url === appURL
    && event.senderFrame === window.webContents.mainFrame;
}

function setHandler(channel, work) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!authorized(event)) throw new Error('This request must come from the Layer Depot window.');
    return work(...args);
  });
}

async function serveApp(request) {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.host !== 'app') return new Response('', { status: 404 });
  const name = url.pathname.slice(1);
  const type = contentTypes[path.extname(name)];
  if (!type || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\.[a-zA-Z0-9]+$/.test(name)) {
    return new Response('', { status: 404 });
  }
  try {
    return new Response(await fs.readFile(path.join(staticRoot, name)), {
      headers: {
        'Content-Type': type,
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      },
    });
  } catch {
    return new Response('', { status: 404 });
  }
}

function sendPendingFile() {
  if (rendererReady && pendingFile && !awaitingFileReview && window && !window.isDestroyed()) {
    awaitingFileReview = true;
    window.webContents.send('layerform:import-gcode', pendingFile);
  }
}

function inside(val, width) {
  return Math.min(Math.max(val, 0), width);
}

function syncWorkspaceBounds() {
  if (!workspace || !window || !workspaceBounds) return;
  const bounds = window.getContentBounds();
  const { scaleFactor: scale } = screen.getDisplayMatching(bounds);
  const x = inside(workspaceBounds.x, bounds.width);
  const y = inside(workspaceBounds.y, bounds.height);
  workspace.send({
    type: 'bounds',
    x: Math.round(x * scale),
    y: Math.round(y * scale),
    width: Math.round(inside(workspaceBounds.width, bounds.width - x) * scale),
    height: Math.round(inside(workspaceBounds.height, bounds.height - y) * scale),
  });
}

function closeWorkspace() {
  workspace?.close();
  workspace = null;
  workspaceVisible = false;
}

function finishSmoke() {
  if (!smokeTest || !workspaceVisible || !window?.isVisible() || !rendererReady) return;
  clearTimeout(smokeTimer);
  if (smokeMarker) writeFileSync(smokeMarker, 'Layer Depot and OrcaSlicer are visible.\n', 'utf8');
  console.log('Layer Depot loaded and displayed the bundled Orca workspace.');
  closeWorkspace();
  app.quit();
}

function publishWorkspaceState(state) {
  if (state.type === 'visible') {
    workspaceVisible = true;
    traceStartup('The OrcaSlicer pane is visible.');
    finishSmoke();
    return;
  }
  if (state.type !== 'close-canceled') workspaceState = state;
  if (window && !window.isDestroyed()) window.webContents.send('layerform:orca-ui-state', state);
  if (state.type === 'ready') {
    syncWorkspaceBounds();
    workspace?.send({ type: workspaceBounds ? 'show' : 'hide' });
  } else if (state.type === 'close-canceled') {
    closingOrca = false;
    restartAfterUpdate = false;
  } else if (state.type === 'error' || state.type === 'closed') {
    traceStartup(`OrcaSlicer ${state.type}${state.message ? `: ${state.message}` : ''}`);
    if (state.type === 'closed') {
      closeWorkspace();
      if (closingOrca && window) {
        closingOrca = false;
        window.close();
      }
    }
    if (smokeTest) {
      console.error(state.message ?? 'The Orca workspace closed during setup.');
      closeWorkspace();
      app.exit(1);
    }
  }
}

async function setWorkspaceBounds(bounds) {
  if (bounds === null) {
    workspaceBounds = null;
    workspace?.send({ type: 'hide' });
    return workspaceState;
  }
  if (!bounds || !['x', 'y', 'width', 'height'].every((key) => Number.isFinite(bounds[key]))) {
    throw new Error('Invalid Orca workspace bounds.');
  }
  workspaceBounds = bounds;
  await workspaceSetup;
  if (!workspaceBounds || !window || window.isDestroyed()) return workspaceState;
  if (!workspace) {
    if (setupError || !orca?.executable) {
      publishWorkspaceState({ type: 'error', message: setupError || 'The bundled OrcaSlicer runtime is unavailable.' });
      return workspaceState;
    }
    publishWorkspaceState({ type: 'starting' });
    workspace = openOrcaWorkspace({
      window, dataDirectory, helper, executable: orca.executable, onState: publishWorkspaceState,
    });
  }
  syncWorkspaceBounds();
  workspace.send({ type: 'show' });
  return workspaceState;
}

function createWindow() {
  window = new BrowserWindow({
    title: 'Layer Depot',
    width: 1440,
    height: 940,
    minWidth: 585,
    minHeight: 635,
    backgroundColor: '#f7f6f2',
    autoHideMenuBar: true,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== appURL) event.preventDefault();
  });
  window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      rendererReady = false;
      awaitingFileReview = false;
      void setWorkspaceBounds(null);
    }
  });
  window.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(window, {
      type: 'warning',
      buttons: ['Keep Layer Depot open', 'Close Layer Depot'],
      defaultId: 0,
      cancelId: 0,
      message: 'A print job is streaming.',
      detail: 'Stop the job on the MINI+ before closing Layer Depot, or its heaters and buffered commands may stay active.',
    });
    if (choice === 1) event.preventDefault();
  });
  window.webContents.on('did-finish-load', () => traceStartup('The Windows interface loaded.'));
  window.webContents.on('render-process-gone', (_event, details) => {
    startupFailure('Layer Depot could not display its window', new Error(details.reason));
  });
  window.on('move', syncWorkspaceBounds);
  window.on('close', (event) => {
    if (workspace && !smokeTest && workspaceState.type === 'ready') {
      event.preventDefault();
      closingOrca = true;
      window.webContents.send('layerform:orca-ui-state', { type: 'request-close' });
      workspace.send({ type: 'request-close' });
    } else if (!smokeTest && !usbPrinting && !closeForUpdate
        && (updateClosePending || updater?.status.phase === 'ready')) {
      event.preventDefault();
      if (updateClosePending) return;
      updateClosePending = true;
      updater.apply({ relaunch: restartAfterUpdate }).then((result) => {
        updateClosePending = false;
        if (restartAfterUpdate && result.phase !== 'applying') {
          restartAfterUpdate = false;
          return;
        }
        closeForUpdate = true;
        if (window && !window.isDestroyed()) window.close();
      });
    }
  });
  window.on('closed', () => {
    closeWorkspace();
    window = null;
  });
  installSerialChooser({ window, appURL });
  traceStartup('The application window was created.');
  window.loadURL(appURL).catch((error) => {
    if (window && !window.isDestroyed()) startupFailure('Layer Depot could not open', error);
  });
}

function installHandlers() {
  setHandler('layerform:buddy-pair', async (code) => {
    const client = new BuddyClient(parsePairingCode(code));
    const status = await client.status();
    buddyClient = client;
    return status;
  });
  setHandler('layerform:buddy-status', () => pairedBuddy().status());
  setHandler('layerform:buddy-forget', () => { buddyClient = undefined; });
  setHandler('layerform:buddy-upload', (gcode, name) => pairedBuddy().upload(gcode, name));
  setHandler('layerform:buddy-start', () => pairedBuddy().start());
  setHandler('layerform:buddy-stop', () => pairedBuddy().stop());
  setHandler('layerform:update-status', () => updater.status);
  setHandler('layerform:update-check', async () => {
    const result = await updater.check();
    return result.phase === 'available' ? updater.download() : result;
  });
  setHandler('layerform:update-usb-printing', (isPrinting) => {
    if (isPrinting === true && (closeForUpdate || updateClosePending)) {
      throw new Error('Layer Depot is closing to apply an update.');
    }
    usbPrinting = isPrinting === true;
  });
  setHandler('layerform:update-restart', () => {
    if (usbPrinting) throw new Error('Finish the USB print before restarting.');
    if (updater.status.phase === 'ready') {
      restartAfterUpdate = true;
      window.close();
    }
  });
  setHandler('layerform:renderer-ready', () => {
    rendererReady = true;
    sendPendingFile();
    finishSmoke();
  });
  setHandler('layerform:orca-job-reviewed', () => {
    pendingFile = null;
    awaitingFileReview = false;
  });
  setHandler('layerform:orca-detect', () => ({
    ready: Boolean(orca?.ready),
    profile: orca?.profile,
    version: orca?.version,
    appVersion: app.getVersion(),
  }));
  setHandler('layerform:orca-ui-bounds', setWorkspaceBounds);
  setHandler('layerform:orca-slice', async (bytes, name) => {
    if (!(bytes instanceof Uint8Array) || bytes.length > maxFileBytes || !bytes.length
      || typeof name !== 'string' || path.basename(name) !== name || !/\.(stl|obj|3mf)$/i.test(name)) {
      throw new Error('Choose an STL, OBJ or 3MF model under 128 MB.');
    }
    if (!orca?.ready) throw new Error('The bundled OrcaSlicer runtime is unavailable.');
    if (slicing) throw new Error('OrcaSlicer is already processing a model.');
    slicing = true;
    try {
      return await sliceWithOrca(bytes, name, { bundledRoot });
    } finally {
      slicing = false;
    }
  });
}

async function configureWorkspace() {
  if (process.platform !== 'win32') {
    setupError = 'The native Orca workspace runs on Windows.';
    return;
  }
  try {
    orca = await detectOrca(undefined, { bundledRoot });
    if (!orca.ready) throw new Error('The bundled OrcaSlicer runtime is unavailable.');
    dataDirectory = path.join(app.getPath('userData'), 'Orca');
    host = await startPrintHost({
      onJob(job) {
        if (pendingFile) return false;
        pendingFile = job;
        sendPendingFile();
        return true;
      },
    });
    await configureOrcaDevice(dataDirectory, {
      url: host.url, token: host.token, orcaVersion: orca.version, presetNames: orca.presetNames,
    });
  } catch (error) {
    setupError = error.message;
  }
}

if (smokeMarker && path.isAbsolute(smokeMarker)) {
  const smokeProfile = path.join(path.dirname(smokeMarker), 'profile');
  mkdirSync(smokeProfile, { recursive: true });
  app.setPath('userData', smokeProfile);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
  app.whenReady().then(async () => {
    protocol.handle('layerform', serveApp);
    try {
      const directory = app.getPath('userData');
      mkdirSync(directory, { recursive: true });
      startupLog = path.join(directory, 'startup.log');
      writeFileSync(startupLog, `Layer Depot ${app.getVersion()}\n`, 'utf8');
    } catch {}
    updater = createUpdater({
      currentVersion: app.getVersion(),
      portableFile: process.env.PORTABLE_EXECUTABLE_FILE,
      workDirectory: app.getPath('userData'),
      canApply: () => !usbPrinting,
      onState: (state) => {
        if (window && !window.isDestroyed()) window.webContents.send('layerform:update-state', state);
      },
    });
    installHandlers();
    if (smokeTest) smokeTimer = setTimeout(() => app.exit(1), 110_000);
    workspaceSetup = configureWorkspace();
    createWindow();
    if (!smokeTest) updater.startChecks();
  }).catch((error) => {
    startupFailure('Layer Depot could not start', error);
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => {
    updater?.stopChecks();
    closeWorkspace();
    void host?.close();
  });
}
