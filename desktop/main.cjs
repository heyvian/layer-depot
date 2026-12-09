const { app, BrowserWindow, dialog, ipcMain, protocol, screen } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { installSerialChooser } = require('./serial-main.cjs');
const { detectOrca, sliceWithOrca } = require('./orca.cjs');
const { configureOrcaDevice } = require('./orca-device.cjs');
const { openOrcaWorkspace } = require('./orca-window.cjs');
const { startPrintHost } = require('./print-host.cjs');

const appURL = 'layerform://app/index.html';
const projectRoot = path.join(__dirname, '..');
const staticRoot = path.join(projectRoot, 'dist');
const bundledRoot = app.isPackaged ? path.join(process.resourcesPath, 'orca') : path.join(projectRoot, 'build', 'orca-runtime');
const helper = app.isPackaged ? path.join(process.resourcesPath, 'OrcaWindow.ps1') : path.join(__dirname, 'OrcaWindow.ps1');
const maxFileBytes = 128 * 1024 * 1024;
const smokeTest = process.argv.includes('--smoke-test');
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
}

function publishWorkspaceState(state) {
  if (state.type !== 'close-canceled') workspaceState = state;
  if (window && !window.isDestroyed()) window.webContents.send('layerform:orca-ui-state', state);
  if (state.type === 'ready') {
    syncWorkspaceBounds();
    workspace?.send({ type: workspaceBounds ? 'show' : 'hide' });
    if (smokeTest) {
      clearTimeout(smokeTimer);
      console.log('Layer Depot loaded the bundled Orca workspace.');
      closeWorkspace();
      app.quit();
    }
  } else if (state.type === 'close-canceled') {
    closingOrca = false;
  } else if (state.type === 'error' || state.type === 'closed') {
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

function setWorkspaceBounds(bounds) {
  if (bounds === null) {
    workspaceBounds = null;
    workspace?.send({ type: 'hide' });
    return workspaceState;
  }
  if (!bounds || !['x', 'y', 'width', 'height'].every((key) => Number.isFinite(bounds[key]))) {
    throw new Error('Invalid Orca workspace bounds.');
  }
  workspaceBounds = bounds;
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
    show: false,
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
      setWorkspaceBounds(null);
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
  window.once('ready-to-show', () => window.show());
  window.on('move', syncWorkspaceBounds);
  window.on('close', (event) => {
    if (!workspace || smokeTest || workspaceState.type !== 'ready') return;
    event.preventDefault();
    closingOrca = true;
    window.webContents.send('layerform:orca-ui-state', { type: 'request-close' });
    workspace.send({ type: 'request-close' });
  });
  window.on('closed', () => {
    closeWorkspace();
    window = null;
  });
  installSerialChooser({ window, appURL });
  window.loadURL(appURL).catch((error) => {
    console.error(error);
    app.exit(1);
  });
}

function installHandlers() {
  setHandler('layerform:renderer-ready', () => {
    rendererReady = true;
    sendPendingFile();
  });
  setHandler('layerform:orca-job-reviewed', () => {
    pendingFile = null;
    awaitingFileReview = false;
  });
  setHandler('layerform:orca-detect', () => ({
    ready: Boolean(orca?.ready),
    profile: orca?.profile,
    version: orca?.version,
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
    await configureOrcaDevice(dataDirectory, { url: host.url, token: host.token });
  } catch (error) {
    setupError = error.message;
  }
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
    await configureWorkspace();
    installHandlers();
    if (smokeTest) smokeTimer = setTimeout(() => app.exit(1), 110_000);
    createWindow();
  }).catch((error) => {
    console.error(error);
    app.exit(1);
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => {
    closeWorkspace();
    void host?.close();
  });
}
