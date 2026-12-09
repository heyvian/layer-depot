import { ToolpathViewport } from './viewport.js';
import { createSampleMesh, meshToStl, parseMesh, sliceMesh } from './slicer.js';
import { planExperimentalAsync } from './experimental.js';
import { inspectPrinterStartup, parseGcodeAsync } from './gcode.js';
import { PrinterSerial } from './serial.js';
import { BuddyControls } from './buddy-controls.js';

const iconPaths = {
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5M3 16l9 5 9-5"/>',
  wave: '<path d="M2 12h3c3 0 3-6 7-6s4 12 7 12h3M2 16h3"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.2 9a2.8 2.8 0 0 1 5.6.2c0 1.7-2.8 2.3-2.8 4M12 17h.01"/>',
  usb: '<path d="M12 21V3m-3 3 3-3 3 3M12 16l-5-4v-2m5 4 5-4V8"/><circle cx="7" cy="8" r="1.5"/><path d="M15.5 5h3v3h-3z"/><circle cx="12" cy="21" r="1"/>',
  cube: '<path d="M21 8v8a2 2 0 0 1-1 1.7l-7 4a2 2 0 0 1-2 0l-7-4A2 2 0 0 1 3 16V8a2 2 0 0 1 1-1.7l7-4a2 2 0 0 1 2 0l7 4A2 2 0 0 1 21 8Z"/><path d="m3.3 7.2 8.7 5 8.7-5M12 22v-9.8"/>',
  upload: '<path d="M12 16V4M8 8l4-4 4 4M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4"/>',
  top: '<path d="M5 5h14v14H5zM9 14l3-4 3 4"/>',
  focus: '<path d="M8 4H4v4m12-4h4v4m0 8v4h-4M4 16v4h4"/><circle cx="12" cy="12" r="3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  play: '<path d="m8 5 12 7-12 7Z" fill="currentColor" stroke="none"/>',
  pause: '<path d="M9 5v14M15 5v14" stroke-width="3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  spool: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="2.6"/><path d="m17.7 17.7 3.3 3.3"/>',
  reset: '<path d="M4 11a8 8 0 1 1 2.3 6M4 5v6h6"/>',
  printer: '<path d="M4 3h16v18H4zM4 16h16M9 19h6M12 3v5m-3 1h6l-2 3h-2z"/>',
  heat: '<path d="M10 14.4V5a2 2 0 1 1 4 0v9.4a4 4 0 1 1-4 0ZM12 10v7"/>',
  sliders: '<path d="M4 6h16M4 12h16M4 18h16M9 4v4m6 2v4m-5 2v4"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  slice: '<path d="M4 7h16M4 12h10M4 17h16m-3-7 3 2-3 2"/>',
  download: '<path d="M12 4v12m-4-4 4 4 4-4M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>',
  send: '<path d="m21 3-6 18-4-8-8-4 18-6ZM11 13 21 3"/>',
  grid: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 9h16M4 15h16M9 4v16M15 4v16"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  external: '<path d="M13 4h7v7m0-7-9 9m7 0v6H5V6h6"/>',
};

function drawIcons(root = document) {
  for (const icon of root.querySelectorAll('[data-icon]')) {
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${iconPaths[icon.dataset.icon] ?? ''}</svg>`;
  }
}

const find = (id) => document.getElementById(id);
const desktop = window.layerformDesktop;
const preview = new ToolpathViewport(find('plate'));
const printer = new PrinterSerial();
const defaults = {
  slice: {
    engine: 'browser', nozzleDiameter: 0.4, layerHeight: 0.2, wallCount: 2, infillDensity: 20,
    nozzleTemp: 215, bedTemp: 60, printSpeed: 45, travelSpeed: 120, topLayers: 4,
    bottomLayers: 4, infillPattern: 'rectilinear', brimWidth: 0, filamentDiameter: 1.75,
    bedLeveling: true, purgeLine: false, profileChecks: true,
  },
  lab: {
    source: 'wave', width: 70, depth: 60, baseZ: 0.24, amplitude: 0.08, waves: 2, rows: 12,
    conformalWidth: 28, conformalDepth: 10, conformalAmplitude: 0.08, layers: 5,
    offset: 0.2, rowSpacing: 0.9, points: '', nozzleDiameter: 0.4, layerHeight: 0.24,
    nozzleTemp: 215, bedTemp: 60, filamentDiameter: 1.75, printSpeed: 18, travelSpeed: 80,
    bodyRadius: 14, bodyHeight: 20, nozzleClearance: 0.15,
    bedLeveling: true, purgeLine: false, profileChecks: true,
  },
};
const workspaces = {
  slice: { settings: { ...defaults.slice }, mesh: null, file: null, source: 'mesh', result: null, name: '', view: 'toolpaths', stale: false, visibility: { perimeter: true, infill: true, experimental: true, travel: false } },
  lab: { settings: { ...defaults.lab }, mesh: null, source: 'path', result: null, name: '', view: 'toolpaths', stale: false, visibility: { perimeter: true, infill: true, experimental: true, travel: false } },
};
let mode = 'slice';
let orca = null;
let operation = null;
let queuedFile = null;
let camera = 'iso';
let playback = null;
let toastTimer = null;
let orcaBoundsFrame = 0;
const active = () => workspaces[mode] ?? workspaces.slice;

const number = (key, title, min, max, step, unit = '') => {
  const settings = active().settings;
  const inputClass = unit ? 'has-unit' + (unit.length > 3 ? ' wide-unit' : '') : '';
  return `<label class="field"><span class="field-label">${title}</span>
    <input type="number" name="${key}" data-setting="${key}" class="${inputClass}" min="${min}" max="${max}" step="${step}" value="${settings[key]}" required>
    ${unit ? `<span class="unit">${unit}</span>` : ''}</label>`;
};
const select = (key, title, options, full = false) => (
  `<label class="field${full ? ' full' : ''}"><span class="field-label">${title}</span>
    <select data-setting="${key}">${options.map(([value, label]) =>
      `<option value="${value}" ${String(active().settings[key]) === String(value) ? 'selected' : ''}>${label}</option>`).join('')}</select></label>`
);
const fields = (...items) => `<div class="fields">${items.join('')}</div>`;
const details = (title, icon, content) => `<details class="settings-details"><summary><i data-icon="${icon}"></i>${title}<i class="accordion-arrow" data-icon="chevron"></i></summary>${content}</details>`;
const temperatures = () => fields(number('nozzleTemp', 'Nozzle temperature', 170, 280, 1, '°C'), number('bedTemp', 'Bed temperature', 0, 100, 1, '°C'));
const startupOption = (key, label, description) => `<label class="check-field">
  <input type="checkbox" data-setting="${key}" ${active().settings[key] ? 'checked' : ''}>
  <span><span class="field-label">${label}</span><span class="field-note">${description}</span></span>
</label>`;
const startupOptions = () => details('Printer startup', 'printer',
  `<div class="startup-options">${startupOption('bedLeveling', 'Auto bed leveling', 'Probe a fresh mesh after homing.')}
  ${startupOption('profileChecks', 'MINI+ profile checks', 'Include printer and nozzle checks in generated G-code.')}
  ${startupOption('purgeLine', 'Purge line', 'Prime the nozzle along the front edge before printing.')}</div>`);
const speedFields = () => [
  number('printSpeed', 'Print speed', 1, 180, 1, 'mm/s'),
  number('travelSpeed', 'Travel speed', 1, 180, 1, 'mm/s'),
  number('filamentDiameter', 'Filament diameter', 1.5, 3, 0.01, 'mm'),
];
const machine = (sub) => `<div class="machine"><span class="machine-icon"><i data-icon="printer"></i></span><div><span class="machine-name">Prusa MINI+</span><span class="machine-detail">${sub}</span></div></div>`;

function renderSettings() {
  const { settings, source } = active();
  const body = find('settings-body');
  if (mode === 'slice' && source === 'gcode') {
    body.innerHTML = machine('180 × 180 mm build plate') + '<div id="startup-report"></div>';
    showStartup(find('startup-report'), active().result?.startup);
  } else if (mode === 'slice') {
    const engines = select('engine', 'Slicing engine', [['browser', 'Quick slicer'], ['orca', 'OrcaSlicer']], true);
    let parameters;
    if (settings.engine === 'orca') {
      const orcaMessage = orca?.profile
        ? 'Raw meshes use the installed MINI 0.4 mm preset. OrcaSlicer projects use their saved profiles.'
        : orca?.ready
          ? 'OrcaSlicer is installed. Use a MINI+ project with saved settings for native slicing.'
          : 'Open the packaged Windows app to use the built-in OrcaSlicer engine.';
      parameters = `<section class="settings-section engine-note"><p class="field-note">${orcaMessage}</p></section><div id="startup-report"></div>`;
    } else {
      parameters = `<section class="settings-section"><h3>Layers &amp; infill</h3>` + fields(
        number('layerHeight', 'Layer height', 0.05, 0.6, 0.01, 'mm'),
        select('nozzleDiameter', 'Nozzle diameter', [[0.25, '0.25 mm'], [0.4, '0.4 mm'], [0.6, '0.6 mm'], [0.8, '0.8 mm']]),
        number('wallCount', 'Wall loops', 1, 8, 1),
        number('infillDensity', 'Infill density', 0, 100, 1, '%'),
      ) + '</section>'
        + details('Temperature', 'heat', temperatures())
        + startupOptions()
        + details('Advanced settings', 'sliders', fields(
          ...speedFields(),
          number('brimWidth', 'Brim width', 0, 15, 0.1, 'mm'),
          number('topLayers', 'Top layers', 0, 12, 1),
          number('bottomLayers', 'Bottom layers', 0, 12, 1),
          select('infillPattern', 'Infill pattern', [['rectilinear', 'Rectilinear'], ['grid', 'Grid']], true),
        ));
    }
    body.innerHTML = machine('Single extruder · 180 × 180 mm plate') + fields(engines) + parameters;
    if (settings.engine === 'orca' && active().result?.engine === 'orca' && !active().stale) {
      showStartup(find('startup-report'), active().result.startup);
    }
  } else {
    const sources = select('source', 'Path source', [['wave', 'Wavy raster'], ['supported-wave', 'Conformal layers'], ['import', 'XYZ paths or Bézier curves'], ['surface', 'Mesh surface follow']], true);
    let parameters;
    if (settings.source === 'wave') {
      parameters = fields(
        number('width', 'Width', 1, 175, 0.1, 'mm'), number('depth', 'Depth', 1, 175, 0.1, 'mm'),
        number('baseZ', 'Base Z', 0.05, 179, 0.01, 'mm'), number('amplitude', 'Wave height', 0, 40, 0.01, 'mm'),
        number('waves', 'Cycles', 0, 30, 0.1), number('rows', 'Rows', 1, 250, 1),
      );
    } else if (settings.source === 'supported-wave') {
      parameters = fields(
        number('conformalWidth', 'Width', 2, 120, 0.1, 'mm'), number('conformalDepth', 'Depth', 2, 80, 0.1, 'mm'),
        number('conformalAmplitude', 'Wave height', 0, 10, 0.01, 'mm'), number('layers', 'Layers', 2, 30, 1),
        number('waves', 'Cycles', 0, 30, 0.1), number('baseZ', 'First layer Z', 0.05, 2, 0.01, 'mm'),
      );
    } else if (settings.source === 'surface') {
      parameters = fields(number('offset', 'Vertical offset', 0.05, 10, 0.01, 'mm'), number('rowSpacing', 'Row spacing', 0.25, 30, 0.05, 'mm'))
        + '<p class="field-note" style="margin-top: 8px">Import a mesh to preview a path over an existing surface.</p>';
    } else {
      parameters = fields('<label class="field full"><span class="field-label">Path data</span><textarea data-setting="points" rows="5" spellcheck="false" placeholder="60,85,0.24&#10;90,85,0.31&#10;120,85,0.24"></textarea></label>')
        + '<p class="field-note" style="margin-top: 8px">Use JSON or XYZ CSV in millimeters. A blank line starts a new CSV path.</p>';
    }
    body.innerHTML = machine('XYZ motion · fixed vertical toolhead') + fields(sources)
      + `<section class="settings-section"><h3>Path parameters</h3>${parameters}</section>`
      + startupOptions()
      + details('Toolhead clearance', 'focus', fields(number('bodyRadius', 'Body radius', 1, 45, 0.1, 'mm'), number('bodyHeight', 'Body height', 5.6, 100, 0.1, 'mm'), number('nozzleClearance', 'Clearance margin', 0, 5, 0.01, 'mm')))
      + details('Extrusion & temperature', 'sliders', fields(
        number('nozzleDiameter', 'Nozzle diameter', 0.25, 0.8, 0.01, 'mm'),
        number('layerHeight', 'Bead height', 0.07, 0.5, 0.01, 'mm'),
        number('nozzleTemp', 'Nozzle temperature', 170, 280, 1, '°C'),
        number('bedTemp', 'Bed temperature', 0, 100, 1, '°C'), ...speedFields(),
      ));
    const textarea = body.querySelector('textarea');
    if (textarea) textarea.value = settings.points;
  }
  drawIcons(body);
  updateControls();
}

function showStartup(container, startup) {
  container.replaceChildren();
  if (!startup) return;
  const title = document.createElement('h3');
  title.textContent = 'G-code startup';
  const leveling = {
    'fresh-mesh': 'Fresh mesh',
    'existing-mesh': 'Uses stored mesh',
    'probe-only': 'Probes without enabling a mesh',
    disabled: 'Off',
    unspecified: 'No command found',
  };
  const rows = [
    ['Homing', startup.homed ? 'Included' : 'No full homing found'],
    ['Bed leveling', leveling[startup.leveling] ?? 'No command found'],
    ['Printer check', startup.model || 'No model check found'],
    ['Nozzle', Number.isFinite(startup.nozzleTemp) ? `${startup.nozzleTemp} °C` : 'No target found'],
    ['Bed', Number.isFinite(startup.bedTemp) ? `${startup.bedTemp} °C` : 'No target found'],
  ];
  if (Number.isFinite(startup.nozzleDiameter)) rows.splice(3, 0, ['Nozzle check', `${startup.nozzleDiameter} mm`]);
  const list = document.createElement('dl');
  for (const [label, value] of rows) {
    const name = document.createElement('dt');
    const reading = document.createElement('dd');
    name.textContent = label;
    reading.textContent = value;
    list.append(name, reading);
  }
  container.classList.add('startup-report');
  container.append(title, list);
}

function showToast(message) {
  const toast = find('toast');
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}

function showFeedback(headline = '', messages = [], tone = '') {
  const feedback = find('job-feedback');
  feedback.replaceChildren();
  feedback.hidden = !headline && !messages.length;
  feedback.dataset.tone = tone;
  if (headline) {
    const heading = document.createElement('strong');
    heading.textContent = headline;
    feedback.append(heading);
  }
  if (messages.length) {
    const list = document.createElement('ul');
    for (const message of messages.slice(0, 8)) {
      const item = document.createElement('li');
      item.textContent = message;
      list.append(item);
    }
    feedback.append(list);
  }
}

function showJobFeedback() {
  const { result, stale, error } = active();
  if (error) return showFeedback(error, [], 'error');
  if (stale) return showFeedback('Settings changed. Generate a new job to export or stream.');
  if (!result) return showFeedback();
  const collisions = result.collisions?.length || 0;
  if (collisions) {
    const point = result.collisions[0].point;
    const location = point?.map((value) => value.toFixed(2)).join(', ');
    const message = location ? [`First flagged position (X, Y, Z) at ${location} mm.`] : [];
    const count = result.stats?.collisionScanCapped ? `At least ${collisions}` : collisions;
    return showFeedback(`${count} potential ${collisions === 1 ? 'collision' : 'collisions'}`, [...message, ...(result.warnings ?? [])], 'error');
  }
  if (result.startup?.isMini === false) {
    return showFeedback('This G-code declares a different printer model.', ['Reslice for the Prusa MINI+ before streaming.'], 'error');
  }
  const warnings = result.warnings ?? [];
  if (warnings.length) return showFeedback(mode === 'lab' ? 'Path analysis' : 'Slicing notes', warnings);
  showFeedback();
}

function updateControls() {
  const job = active();
  const working = Boolean(operation);
  const label = mode === 'lab' ? 'Generate toolpaths' : 'Slice model';
  find('run-label').textContent = operation?.workspace === job ? operation.label : label;
  find('run').disabled = working || (mode === 'slice' && (job.source !== 'mesh' || (!job.mesh && !job.file)))
    || (mode === 'lab' && job.settings.source === 'surface' && !job.mesh);
  find('run').hidden = mode === 'slice' && job.source === 'gcode';
  find('sample').disabled = working;
  find('import').disabled = working;
  find('reset-settings').disabled = working;
  find('settings-body').inert = working;
  const exportable = Boolean(job.result?.gcode && !job.stale && !working);
  find('export').disabled = !exportable;
  find('stream').disabled = !exportable || printer.busy || job.result?.startup?.isMini === false;
  find('export-paths').hidden = mode !== 'lab' || !job.result?.paths?.some(({ type }) => type === 'experimental');
  find('export-paths').disabled = working || job.stale;
  const choices = find('preview-tabs').querySelectorAll('[data-preview]');
  choices[0].disabled = !job.mesh;
  choices[1].disabled = !job.result?.paths?.length;
  for (const choice of choices) {
    choice.setAttribute('aria-pressed', String(choice.dataset.preview === job.view));
  }
}

function showLayer(value) {
  const job = active();
  const layers = job.result?.layers ?? [];
  const count = job.view === 'toolpaths' ? layers.length : 0;
  const layer = Math.min(count, Math.max(count ? 1 : 0, Number(value)));
  find('layer-slider').min = count ? 1 : 0;
  find('layer-slider').max = Math.max(1, count);
  find('layer-slider').value = layer;
  find('layer-slider').disabled = count < 2;
  find('layer-slider').style.setProperty('--layer-progress', count > 1 ? `${100 * (layer - 1) / (count - 1)}%` : count ? '100%' : '0%');
  find('layer-current').textContent = layer;
  find('layer-total').textContent = ` / ${count}`;
  const z = layers[layer - 1]?.z;
  find('layer-z').textContent = Number.isFinite(z) ? `Z ${z.toFixed(2)} mm` : '—';
  find('play').disabled = count < 2;
  if (count) preview.setLayer(layer);
  job.layer = layer;
}

function showMetrics() {
  const stats = active().result?.stats;
  const seconds = stats?.printTimeSeconds ?? stats?.timeSeconds;
  const mins = Number.isFinite(seconds) ? Math.max(seconds > 0 ? 1 : 0, Math.round(seconds / 60)) : null;
  find('metric-time').textContent = mins === null ? '—' : mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
  find('metric-filament').textContent = Number.isFinite(stats?.filamentMm) ? `${(stats.filamentMm / 1000).toFixed(2)} m` : '—';
  find('metric-layer-label').textContent = mode === 'lab' ? 'Paths' : 'Layers';
  find('metric-layers').textContent = (mode === 'lab' ? stats?.pathCount : stats?.layerCount) ?? '—';
}

function updateLegend() {
  const { visibility, view } = active();
  find('legend').hidden = view === 'model';
  for (const button of find('legend').querySelectorAll('[data-visibility]')) {
    const type = button.dataset.visibility;
    button.hidden = mode === 'lab' ? type === 'perimeter' || type === 'infill' : type === 'experimental';
    button.setAttribute('aria-pressed', String(visibility[type]));
    preview.setVisibility(type, visibility[type]);
    if (type === 'infill') preview.setVisibility('solid', visibility[type]);
  }
}

function renderPreview(fit = true) {
  const job = active();
  stopPlayback();
  if (job.view === 'model' && job.mesh) {
    preview.setMesh(job.mesh, { fit });
  } else if (job.result?.paths?.length) {
    job.view = 'toolpaths';
    const markers = job.result.collisions?.map((collision) => ({ ...collision, layer: collision.pathIndex + 1 }));
    preview.setToolpaths(job.result.paths, { layers: job.result.layers, markers, fit });
  } else if (job.mesh) {
    job.view = 'model';
    preview.setMesh(job.mesh, { fit });
  } else {
    preview.clear();
    if (fit) preview.fit();
  }
  const fileLabel = find('file-label');
  fileLabel.textContent = job.name || 'No file loaded';
  fileLabel.title = fileLabel.textContent;
  updateLegend();
  showLayer(job.layer || (job.result?.layers?.length ?? 0));
  showMetrics();
  updateControls();
  showJobFeedback();
}

function updateMode(next) {
  if (mode === next) return;
  mode = next;
  const native = mode === 'orca';
  find('orca-workspace').hidden = !native;
  find('print-workspace').hidden = native;
  refreshOrcaBounds();
  const lab = mode === 'lab';
  for (const button of find('mode-tabs').querySelectorAll('[data-mode]')) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === next));
  }
  if (native) {
    stopPlayback();
    return;
  }
  find('page-title').textContent = lab ? 'Path Lab' : 'Print workspace';
  find('page-description').textContent = lab ? 'Generate or import 3D extrusion paths and check toolhead clearance.' : 'Slice models, preview toolpaths, and print over USB.';
  find('settings-title').textContent = lab ? 'Path settings' : 'Print settings';
  find('layer-prefix').textContent = lab ? 'Path' : 'Layer';
  find('layer-slider').setAttribute('aria-label', lab ? 'Visible toolpath' : 'Visible print layer');
  find('settings-subtitle').textContent = lab ? 'Non-planar toolpaths for the MINI+' : 'Prusa MINI+ profile';
  find('sample-label').textContent = lab ? 'Wavy sample' : 'Sample model';
  find('import-label').textContent = lab ? 'Import paths or mesh' : 'Import file';
  find('run').querySelector('i').dataset.icon = lab ? 'wave' : 'slice';
  drawIcons(find('run'));
  renderSettings();
  renderPreview();
  if (!operation && !active().result && !active().name && !queuedFile) void loadSample({ quick: true });
}

function showOrcaState({ type, message }) {
  if (type === 'request-close') {
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
    updateMode('orca');
    refreshOrcaBounds();
    return;
  }
  if (type === 'close-canceled') return;
  find('orca-loading').hidden = type === 'ready';
  find('orca-stage-title').textContent = type === 'starting' ? 'Opening OrcaSlicer' : 'OrcaSlicer workspace';
  find('orca-stage-description').textContent = message
    || (type === 'starting' ? 'Loading the built-in slicer and MINI+ USB profile.' : 'Switch tabs and return to reopen the workspace.');
}

function refreshOrcaBounds() {
  if (!desktop?.orca.setBounds || orcaBoundsFrame) return;
  orcaBoundsFrame = requestAnimationFrame(() => {
    orcaBoundsFrame = 0;
    const visible = mode === 'orca' && !document.querySelector('dialog[open]');
    const element = find('orca-stage').getBoundingClientRect();
    const rect = visible && element.width && element.height
      ? { x: element.x, y: element.y, width: element.width, height: element.height }
      : null;
    desktop.orca.setBounds(rect).then(showOrcaState).catch((error) => showOrcaState({ type: 'error', message: desktopError(error) }));
  });
}

function setNotice(message = '') {
  const notice = find('viewport-notice');
  notice.textContent = message;
  notice.hidden = !message;
}

function makeExperimentalPreview(result) {
  const paths = result.previewPaths ?? [];
  // A non-planar pass has a moving Z. Each discrete extrusion path is one preview step.
  let layer = 1;
  const layers = [];
  const layered = paths.map((path) => {
    const displayPath = { ...path, layer };
    if (path.type !== 'travel') {
      layers.push({ z: path.points.at(-1)?.[2] });
      layer += 1;
    }
    return displayPath;
  });
  return {
    ...result,
    paths: layered,
    layers,
  };
}

function applyResult(job, result) {
  job.result = { ...result, startup: result.startup ?? (result.gcode ? inspectPrinterStartup(result.gcode) : null) };
  job.view = 'toolpaths';
  job.layer = result.layers?.length ?? 0;
  job.stale = false;
  job.error = '';
}

function validateSettings() {
  const inputs = find('settings-body').querySelectorAll('input[type="number"]');
  for (const input of inputs) {
    if (input.validity.valid) continue;
    if (input.closest('details')) input.closest('details').open = true;
    input.reportValidity();
    return false;
  }
  return true;
}

async function runJob() {
  const job = active();
  if (operation || !validateSettings()) return;
  const isLab = job === workspaces.lab;
  const { bedLeveling, purgeLine, profileChecks, ...profile } = job.settings;
  const settings = { ...profile, startup: { bedLeveling, purgeLine, profileChecks } };
  job.error = '';
  operation = { workspace: job, label: isLab ? 'Analyzing paths…' : 'Slicing…' };
  updateControls();
  showFeedback();
  try {
    let result;
    if (isLab) {
      if (settings.source === 'supported-wave') {
        settings.width = settings.conformalWidth;
        settings.depth = settings.conformalDepth;
        settings.amplitude = settings.conformalAmplitude;
      }
      result = makeExperimentalPreview(await planExperimentalAsync({ mesh: job.mesh, settings }));
      job.name = settings.source === 'wave' ? 'Wavy raster'
        : settings.source === 'supported-wave' ? 'Conformal layers'
        : settings.source === 'surface' ? `Surface · ${job.mesh?.name ?? 'mesh'}` : job.file?.name ?? 'Custom paths';
    } else if (settings.engine === 'orca') {
      if (!orca?.ready) throw new Error('The built-in OrcaSlicer engine is unavailable.');
      const model = job.file ?? new File([meshToStl(job.mesh)], 'calibration-puck.stl', { type: 'model/stl' });
      if (model.size > 100 * 1024 * 1024) throw new Error('Choose a model under 100 MB.');
      const { gcode } = await desktop.orca.slice(new Uint8Array(await model.arrayBuffer()), model.name);
      result = { ...(await parseGcodeAsync(gcode)), gcode, engine: 'orca' };
    } else {
      if (!job.mesh) throw new Error('A 3MF project requires the OrcaSlicer companion.');
      result = { ...(await sliceMesh(job.mesh, settings, {
        onProgress(value) {
          if (active() !== job) return;
          operation.label = `Slicing… ${Math.round(value * 100)}%`;
          updateControls();
        },
      })), engine: 'browser' };
    }
    applyResult(job, result);
  } catch (error) {
    job.error = desktopError(error) || 'Job generation failed.';
  } finally {
    operation = null;
    if (active() === job) {
      if (resultUsesOrca(job)) renderSettings();
      renderPreview();
    } else {
      updateControls();
      if (mode === 'lab' && !active().name && !queuedFile) void loadSample();
    }
    openQueuedFile();
  }
}

function resultUsesOrca(job) {
  return mode === 'slice' && job.settings.engine === 'orca' && job.source === 'mesh';
}

async function loadSample({ quick = false } = {}) {
  if (operation) return;
  const job = active();
  job.stale = false;
  job.error = '';
  job.file = null;
  job.result = null;
  if (mode === 'lab') {
    job.settings = { ...defaults.lab };
    job.mesh = null;
    job.name = 'Wavy raster';
  } else {
    job.mesh = createSampleMesh();
    job.settings = { ...defaults.slice, engine: !quick && orca?.ready ? 'orca' : 'browser' };
    job.engineSet = false;
    job.source = 'mesh';
    job.name = job.mesh.name || 'Calibration puck';
    job.view = 'model';
  }
  renderSettings();
  renderPreview();
  await runJob();
}

async function importFile(file) {
  if (!file || operation) return;
  const job = active();
  const isLab = mode === 'lab';
  const suffix = file.name.split('.').at(-1).toLowerCase();
  const meshFile = ['stl', 'obj'].includes(suffix);
  const gcodeFile = ['gcode', 'gco', 'gc'].includes(suffix);
  const pathFile = ['json', 'csv', 'txt'].includes(suffix);
  if (!(meshFile || (isLab ? pathFile : gcodeFile || suffix === '3mf'))) {
    showFeedback(isLab ? 'Choose an STL, OBJ, JSON or XYZ CSV file.' : 'Choose an STL, OBJ, 3MF or G-code file.', [], 'error');
    return;
  }
  operation = { workspace: job, label: 'Opening file…' };
  updateControls();
  setNotice('Opening file…');
  try {
    if (gcodeFile) {
      if (file.size > 128 * 1024 * 1024) throw new Error('Choose a plain G-code file under 128 MB.');
      const gcode = await file.text();
      const result = await parseGcodeAsync(gcode);
      job.source = 'gcode';
      job.mesh = null;
      job.name = file.name;
      applyResult(job, { ...result, gcode });
    } else if (pathFile) {
      const contents = await file.text();
      job.settings.source = 'import';
      job.settings.points = contents;
      job.name = file.name;
      job.result = null;
      job.view = 'toolpaths';
      job.error = '';
      job.stale = false;
    } else {
      const mesh = meshFile ? await parseMesh(file) : null;
      job.mesh = mesh;
      job.name = file.name;
      job.result = null;
      job.view = mesh ? 'model' : 'toolpaths';
      job.error = '';
      job.stale = false;
      if (isLab) job.settings.source = 'surface';
      else {
        job.source = 'mesh';
        if (suffix === '3mf' || (orca?.ready && !job.engineSet)) job.settings.engine = 'orca';
      }
    }
    job.file = file;
  } catch (error) {
    job.error = error.message || 'File could not be opened.';
  } finally {
    operation = null;
    setNotice();
    if (active() === job) {
      renderSettings();
      renderPreview();
    } else updateControls();
  }
  if (isLab && pathFile && !job.error && active() === job) await runJob();
  openQueuedFile();
}

function handleSetting(event) {
  const { setting } = event.target.dataset;
  if (!setting) return;
  const job = active();
  const values = job.settings;
  const value = event.target.type === 'checkbox' ? event.target.checked
    : event.target.type === 'number' ? event.target.valueAsNumber : event.target.value;
  values[setting] = setting === 'nozzleDiameter' ? Number(value) : value;
  if (setting === 'engine') job.engineSet = true;
  job.stale = Boolean(job.result);
  job.error = '';
  if (setting === 'source' || setting === 'engine') renderSettings();
  updateControls();
  showJobFeedback();
}

function stopPlayback() {
  clearInterval(playback);
  playback = null;
  const play = find('play');
  play.title = 'Play layers';
  play.setAttribute('aria-label', 'Play layers');
  play.querySelector('i').dataset.icon = 'play';
  drawIcons(play);
}

function togglePlayback() {
  if (playback) return stopPlayback();
  const count = active().result?.layers?.length ?? 0;
  if (count < 2) return;
  if (active().layer >= count) showLayer(1);
  const play = find('play');
  play.title = 'Pause layers';
  play.setAttribute('aria-label', 'Pause layers');
  play.querySelector('i').dataset.icon = 'pause';
  drawIcons(play);
  playback = setInterval(() => {
    const step = Math.max(1, Math.floor(count / 140));
    showLayer(active().layer + step);
    if (active().layer >= count) stopPlayback();
  }, 65);
}

function toggleView() {
  camera = camera === 'iso' ? 'top' : 'iso';
  preview.setView(camera);
  find('view-indicator').querySelector('span').textContent = camera === 'iso' ? '3D VIEW' : 'TOP VIEW';
  const view = find('view-toggle');
  const name = camera === 'iso' ? 'Switch to top view' : 'Switch to 3D view';
  view.title = name;
  view.setAttribute('aria-label', name);
  view.querySelector('i').dataset.icon = camera === 'iso' ? 'top' : 'cube';
  drawIcons(view);
}

function download(contents, type, extension) {
  const job = active();
  const blob = new Blob([contents], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const name = (job.name || 'layer-depot').replace(/\.(stl|obj|3mf|gcode|gco|gc|json|csv|txt)$/i, '');
  link.download = `${name.replace(/[^\p{L}\p{N}._ -]/gu, '-').trim() || 'layer-depot'}.${extension}`;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportJob() {
  const job = active();
  if (!job.result?.gcode || job.stale) return;
  download(job.result.gcode, 'text/plain', 'gcode');
}

function exportPaths() {
  const job = active();
  if (!job.result || job.stale || mode !== 'lab') return;
  const paths = job.result.paths.filter(({ type }) => type === 'experimental').map(({ points }) => points);
  download(JSON.stringify({ paths }, null, 2), 'application/json', 'json');
}

function desktopError(error) {
  return String(error?.message ?? error ?? '').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

function openQueuedFile() {
  if (!queuedFile || operation) return;
  const file = queuedFile;
  updateMode('slice');
  queuedFile = null;
  void importFile(file).finally(() => desktop?.orca.jobReviewed?.());
}

function setSerialStatus(message) {
  find('serial-status').textContent = message;
}

let selectedJob = null;
let portRequest = null;
let printerTarget = 'usb';
const buddy = new BuddyControls(desktop?.buddy, {
  job: () => selectedJob,
  onSent(job) {
    if (selectedJob === job) selectedJob = null;
    showPrintReview();
    showToast('G-code sent to the Android phone.');
  },
  onChange: refreshConnection,
});

function refreshConnection() {
  const { connected, busy, phase } = printer;
  const usingPhone = printerTarget === 'buddy';
  const targetConnected = usingPhone ? buddy.online : connected;
  const targetBusy = usingPhone ? buddy.printing || Boolean(buddy.working) : busy;
  find('connection').classList.toggle('is-connected', targetConnected);
  find('connection').classList.toggle('is-busy', targetBusy);
  const footer = find('footer-status');
  footer.classList.toggle('is-connected', targetConnected);
  footer.classList.toggle('is-busy', targetBusy);
  const footerMessages = {
    connecting: 'Connecting over USB', streaming: 'Streaming over USB',
    paused: 'Print paused on the MINI+', stopping: 'Sending emergency stop', disconnecting: 'Disconnecting USB',
    connected: 'Prusa MINI+ connected', disconnected: 'USB disconnected',
  };
  if (usingPhone) {
    find('connection-label').textContent = buddy.online && buddy.printing ? 'Printing via Android'
      : buddy.online ? 'Android paired' : 'Connect printer';
    footer.lastChild.textContent = buddy.online ? (buddy.printing ? 'Printing via Android USB'
      : buddy.status.usbConnected ? 'MINI+ connected via Android' : 'Android paired') : 'Android disconnected';
  } else {
    find('connection-label').textContent = phase === 'streaming' ? 'Printing' : phase === 'paused' ? 'Paused' : connected ? 'USB connected' : 'Connect printer';
    footer.lastChild.textContent = footerMessages[phase] ?? 'USB active';
  }
}

function refreshSerial() {
  const { connected, busy, phase } = printer;
  refreshConnection();
  find('serial-connect').hidden = connected;
  find('serial-connect').disabled = busy || !PrinterSerial.supported;
  find('serial-disconnect').hidden = !connected;
  find('serial-disconnect').disabled = busy;
  find('serial-stop').hidden = phase !== 'streaming' && phase !== 'paused' && phase !== 'stopping';
  find('serial-stop').disabled = phase === 'stopping';
  find('serial-start').hidden = !selectedJob || !connected || busy;
  if (phase === 'connecting') setSerialStatus('Identifying the printer at 115200 baud…');
  if (phase === 'paused') setSerialStatus('Paused on the MINI+. Use its display to resume or cancel the job.');
  if (phase === 'streaming') setSerialStatus('Streaming to the MINI+. Keep this page open and the computer awake.');
  updateControls();
}

function showPrintReview() {
  const startupReport = find('stream-startup');
  startupReport.hidden = !selectedJob?.startup;
  if (!startupReport.hidden) showStartup(startupReport, selectedJob.startup);
  buddy.render();
}

function changePrinterTarget(target) {
  if (target !== 'usb' && target !== 'buddy') return;
  printerTarget = target;
  find('serial-panel').hidden = target !== 'usb';
  find('buddy-panel').hidden = target !== 'buddy';
  for (const button of find('connection-targets').querySelectorAll('[data-printer-target]')) {
    button.setAttribute('aria-pressed', String(button.dataset.printerTarget === target));
  }
  refreshConnection();
  buddy.render();
}

function openPrinter() {
  if (!PrinterSerial.supported) setSerialStatus('USB printing is available in the Layer Depot Windows app.');
  else if (printer.connected && !printer.busy) {
    setSerialStatus(selectedJob
      ? `Ready to print ${selectedJob.name}. Verify the MINI+ is idle and the plate is clear.`
      : 'MINI+ identified. Choose Stream job from the workspace to print the active G-code.');
  }
  showPrintReview();
  refreshSerial();
  const dialog = find('printer-dialog');
  if (!dialog.open) {
    dialog.showModal();
    refreshOrcaBounds();
  }
}

async function connectPrinter() {
  find('serial-progress').hidden = true;
  try {
    await printer.connect();
    openPrinter();
    showToast('Prusa MINI+ connected.');
  } catch (error) {
    setSerialStatus(error.message);
  }
}

function queuePrint() {
  const { result, stale, name } = active();
  if (!result?.gcode || stale || printer.busy || result.startup?.isMini === false) return;
  selectedJob = { gcode: result.gcode, startup: result.startup, name };
  openPrinter();
}

async function streamJob() {
  if (!selectedJob || !printer.connected || printer.busy) return;
  const { gcode } = selectedJob;
  selectedJob = null;
  find('stream-startup').hidden = true;
  find('serial-progress').hidden = false;
  find('stream-progress').value = 0;
  find('stream-status').textContent = 'Preparing the serial job…';
  try {
    await desktop?.updates?.usbPrinting(true);
    await printer.stream(gcode);
    find('stream-progress').value = 100;
    find('stream-status').textContent = 'All commands acknowledged and printer motion finished.';
    setSerialStatus('Streaming finished.');
    showToast('Streaming finished.');
  } catch (error) {
    find('stream-status').textContent = 'Streaming ended before completion.';
    setSerialStatus(desktopError(error));
  } finally {
    await desktop?.updates?.usbPrinting(false).catch(() => {});
  }
  refreshSerial();
}

function showPorts({ requestId, ports }) {
  if (!find('printer-dialog').open) {
    void desktop.serial.cancel(requestId);
    return;
  }
  portRequest = requestId;
  const select = find('serial-ports');
  const selected = select.value;
  select.replaceChildren();
  for (const port of ports) select.append(new Option(port.name, port.id));
  if (ports.some((port) => port.id === selected)) select.value = selected;
  select.disabled = !ports.length;
  find('serial-choose').disabled = !ports.length;
  find('serial-picker-hint').textContent = ports.length
    ? 'Choose the COM port that belongs to the MINI+.'
    : 'No serial devices are visible. Check the micro-USB data cable and reconnect the printer.';
  find('serial-picker').hidden = false;
}

function closePortPicker() {
  portRequest = null;
  find('serial-picker').hidden = true;
}

drawIcons();
find('settings-body').addEventListener('input', handleSetting);
find('mode-tabs').addEventListener('click', (event) => {
  const button = event.target.closest('[data-mode]');
  if (button) updateMode(button.dataset.mode);
});
find('preview-tabs').addEventListener('click', (event) => {
  const button = event.target.closest('[data-preview]');
  if (!button || button.disabled) return;
  active().view = button.dataset.preview;
  renderPreview();
});
find('legend').addEventListener('click', (event) => {
  const button = event.target.closest('[data-visibility]');
  if (!button) return;
  const type = button.dataset.visibility;
  const visibility = active().visibility;
  visibility[type] = !visibility[type];
  updateLegend();
});
find('reset-settings').addEventListener('click', () => {
  const job = active();
  const keepsSource = mode === 'lab' ? { source: job.settings.source, points: job.settings.points } : { engine: job.settings.engine };
  job.settings = { ...defaults[mode], ...keepsSource };
  job.stale = Boolean(job.result) && job.source !== 'gcode';
  job.error = '';
  renderSettings();
  showJobFeedback();
});
find('sample').addEventListener('click', loadSample);
find('import').addEventListener('click', () => {
  const input = find('file');
  input.accept = mode === 'lab' ? '.stl,.obj,.json,.csv,.txt' : '.stl,.obj,.3mf,.gcode,.gco,.gc';
  input.click();
});
find('file').addEventListener('change', (event) => {
  importFile(event.target.files[0]);
  event.target.value = '';
});

const dropZone = find('drop-zone');
let dragLevel = 0;
dropZone.addEventListener('dragenter', (event) => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  dragLevel += 1;
  find('drop-overlay').hidden = false;
});
dropZone.addEventListener('dragover', (event) => {
  if (event.dataTransfer.types.includes('Files')) event.preventDefault();
});
dropZone.addEventListener('dragleave', () => {
  dragLevel = Math.max(0, dragLevel - 1);
  if (!dragLevel) find('drop-overlay').hidden = true;
});
dropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  dragLevel = 0;
  find('drop-overlay').hidden = true;
  importFile(event.dataTransfer.files[0]);
});
window.addEventListener('dragover', (event) => {
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
});
window.addEventListener('drop', (event) => {
  if (event.dataTransfer?.files.length) event.preventDefault();
});

find('run').addEventListener('click', runJob);
find('export').addEventListener('click', exportJob);
find('export-paths').addEventListener('click', exportPaths);
find('stream').addEventListener('click', queuePrint);
find('serial-start').addEventListener('click', streamJob);
find('view-toggle').addEventListener('click', toggleView);
find('fit-view').addEventListener('click', () => preview.fit());
find('zoom-in').addEventListener('click', () => preview.zoom(1.2));
find('zoom-out').addEventListener('click', () => preview.zoom(1 / 1.2));
find('play').addEventListener('click', togglePlayback);
find('layer-slider').addEventListener('input', (event) => {
  stopPlayback();
  showLayer(event.target.value);
});

function openHelp() {
  find('help-dialog').showModal();
  refreshOrcaBounds();
}

find('help').addEventListener('click', openHelp);
find('update-notice').addEventListener('click', openHelp);
const updates = desktop?.updates;
if (updates) {
  find('update-settings').hidden = false;
  function updateStatus(status) {
    const { phase, version, progress, message, previousFailure } = status;
    const messages = {
      idle: 'The portable app checks for updates automatically.',
      checking: 'Checking GitHub for updates…',
      'up-to-date': 'Layer Depot is up to date.',
      available: `Layer Depot ${version} is available.`,
      downloading: `Downloading Layer Depot ${version}… ${progress ?? 0}%`,
      ready: `Layer Depot ${version} will install after this app closes.`,
      applying: 'Preparing to install the update…',
    };
    find('update-status').textContent = message || previousFailure || messages[phase] || 'Update status unavailable.';
    find('update-check').hidden = phase === 'unsupported' || phase === 'ready' || phase === 'applying';
    find('update-check').disabled = phase === 'checking' || phase === 'downloading';
    find('update-notice').hidden = phase !== 'ready';
    find('update-restart').hidden = phase !== 'ready';
  }
  updates.onState(updateStatus);
  updates.status().then(updateStatus).catch((error) => showToast(desktopError(error)));
  find('update-check').addEventListener('click', () => {
    updates.check().then(updateStatus).catch((error) => showToast(desktopError(error)));
  });
  find('update-restart').addEventListener('click', () => {
    updates.restart().catch((error) => showToast(desktopError(error)));
  });
}
find('connection').addEventListener('click', openPrinter);
find('connection-targets').addEventListener('click', (event) => {
  const button = event.target.closest('[data-printer-target]');
  if (button) changePrinterTarget(button.dataset.printerTarget);
});
for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}
find('serial-connect').addEventListener('click', connectPrinter);
desktop?.serial.onPorts(showPorts);
find('serial-choose').addEventListener('click', async () => {
  const request = portRequest;
  if (request !== null && await desktop.serial.selectPort(request, find('serial-ports').value)) closePortPicker();
});
find('serial-cancel').addEventListener('click', () => {
  if (portRequest !== null) void desktop.serial.cancel(portRequest);
  closePortPicker();
});
find('printer-dialog').addEventListener('close', () => {
  selectedJob = null;
  if (portRequest !== null) void desktop.serial.cancel(portRequest);
  closePortPicker();
  refreshOrcaBounds();
});
find('help-dialog').addEventListener('close', refreshOrcaBounds);
find('serial-disconnect').addEventListener('click', async () => {
  await printer.disconnect();
  setSerialStatus('USB disconnected.');
});
find('serial-stop').addEventListener('click', async () => {
  try {
    await printer.emergencyStop();
    setSerialStatus('Emergency stop sent. Use the printer’s controls if motion continues.');
  } catch (error) {
    setSerialStatus(error.message);
  }
});
const logLines = [];
let logRefresh = null;
printer.addEventListener('log', ({ detail }) => {
  logLines.push(`${detail.direction === 'in' ? '←' : '→'} ${detail.line}`);
  if (logLines.length > 40) logLines.shift();
  if (logRefresh) return;
  logRefresh = setTimeout(() => {
    logRefresh = null;
    const log = find('serial-log');
    log.textContent = logLines.join('\n');
    log.scrollTop = log.scrollHeight;
  }, 100);
});
let progressRefresh = null;
let serialProgress = null;
printer.addEventListener('progress', ({ detail }) => {
  serialProgress = detail;
  if (progressRefresh) return;
  progressRefresh = setTimeout(() => {
    progressRefresh = null;
    const output = find('stream-status');
    if (printer.phase !== 'streaming' && printer.phase !== 'paused') {
      if (output.textContent.startsWith('All commands')) find('stream-progress').value = 100;
      return;
    }
    const { sent, total } = serialProgress;
    find('stream-progress').value = (sent / total) * 100;
    output.textContent = sent < total ? `${sent.toLocaleString()} of ${total.toLocaleString()} commands acknowledged`
      : 'All commands acknowledged. Waiting for printer motion to finish…';
  }, 100);
});
printer.addEventListener('state', refreshSerial);
window.addEventListener('beforeunload', (event) => {
  if (printer.phase === 'streaming' || printer.phase === 'paused') {
    event.preventDefault();
    event.returnValue = '';
  }
});

refreshSerial();
desktop?.orca.onState?.(showOrcaState);
if (desktop?.orca.setBounds) {
  new ResizeObserver(refreshOrcaBounds).observe(find('orca-stage'));
  updateMode('orca');
} else {
  find('mode-tabs').querySelector('[data-mode="orca"]').hidden = true;
  void loadSample({ quick: true });
}
desktop?.onGcode(({ name, bytes, error }) => {
  if (error) return showToast(error);
  queuedFile = new File([bytes], name, { type: 'text/plain' });
  openQueuedFile();
});
desktop?.orca.detect().then((info) => {
  orca = info;
  if (info.appVersion && info.version) {
    find('app-versions').textContent = `Layer Depot ${info.appVersion} · OrcaSlicer ${info.version}`;
  }
  if (mode === 'slice' && active().settings.engine === 'orca') renderSettings();
}).catch((error) => showToast(desktopError(error)));
