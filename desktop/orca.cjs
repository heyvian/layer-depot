const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { unzipSync } = require('fflate');

const run = promisify(execFile);
const modelExtensions = new Set(['.stl', '.obj', '.3mf']);
const maximumFileSize = 100 * 1024 * 1024;
const maximumSettingsSize = 2 * 1024 * 1024;
const settingsEntry = 'metadata/project_settings.config';
let slicing = false;

async function findExecutable(executablePath, bundledRoot) {
  const candidate = executablePath ? path.resolve(executablePath)
    : bundledRoot && path.join(bundledRoot, 'orca-slicer.exe');
  if (!candidate) return null;
  try {
    await fs.access(candidate, constants.X_OK);
    return (await fs.stat(candidate)).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

async function readSettings(filename) {
  if ((await fs.stat(filename)).size > maximumSettingsSize) {
    throw new Error(`Settings file is too large: ${path.basename(filename)}.`);
  }
  return parseSettings(await fs.readFile(filename, 'utf8'));
}

function parseSettings(text) {
  const config = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Expected an OrcaSlicer settings object.');
  }
  return config;
}

function isMini(model) {
  return typeof model === 'string' && /^(?:original )?(?:prusa )?mini(?:\+| plus)?(?: ?is)?$/i.test(model.trim());
}

function hasPostProcessing({ post_process: scripts }) {
  const values = Array.isArray(scripts) ? scripts : [scripts];
  return values.some(script => String(script ?? '').trim());
}

async function loadPresets(executable) {
  const packaged = path.join(path.dirname(executable), 'LAYERFORM-PRUSA-PRESETS.json');
  const expanded = await readSettings(packaged).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (expanded) return validatePresets(expanded);

  const profiles = path.join(path.dirname(executable), 'resources', 'profiles');
  let directory = profiles;
  let manifest;
  try {
    manifest = await readSettings(path.join(directory, 'Prusa.json'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    directory = path.join(path.dirname(path.dirname(executable)), 'resources', 'profiles');
    manifest = await readSettings(path.join(directory, 'Prusa.json'));
  }
  const load = async (kind, name, ancestors = []) => {
    if (ancestors.includes(name)) throw new Error(`Circular preset inheritance: ${name}.`);
    const entry = manifest[`${kind}_list`]?.find(preset => preset.name === name);
    if (!entry) throw new Error(`OrcaSlicer ${kind} preset is unavailable: ${name}.`);
    const config = await readSettings(path.join(directory, 'Prusa', entry.sub_path));
    if (config.type !== kind || !config.name) throw new Error(`Expected a named ${kind} preset.`);
    const parents = [...ancestors, name];
    const base = config.inherits ? await load(kind, config.inherits, parents) : {};
    const includes = Array.isArray(config.include) ? config.include : [config.include].filter(Boolean);
    const templates = await Promise.all(includes.map(template => load(kind, template, parents)));
    const preset = Object.assign({}, base, ...templates, config, { inherits: '', from: 'system' });
    delete preset.include;
    return preset;
  };
  const machine = await load('machine', 'Prusa MINI 0.4 nozzle');
  const [process, filament] = await Promise.all([
    load('process', machine.default_print_profile),
    load('filament', machine.default_filament_profile?.[0]),
  ]);
  return validatePresets({ machine, process, filament });
}

function validatePresets({ machine, process, filament }) {
  const presets = { machine, process, filament };
  if (Object.entries(presets).some(([kind, config]) => config?.type !== kind || !config.name)
    || !isMini(machine.printer_model) || Object.values(presets).some(hasPostProcessing)) {
    throw new Error('The installed MINI defaults could not be used as local OrcaSlicer presets.');
  }
  return presets;
}

async function detectOrca(executablePath, { bundledRoot } = {}) {
  const executable = await findExecutable(executablePath, bundledRoot);
  if (!executable) return { executable: null, ready: false, profile: null, profileError: null };
  const bundle = bundledRoot && await readSettings(path.join(bundledRoot, 'LAYERFORM-ORCA.json')).catch(() => null);
  const version = bundle ? { version: bundle.version, sourceUrl: bundle.sourceUrl } : {};
  try {
    const presets = await loadPresets(executable);
    const presetNames = Object.fromEntries(Object.entries(presets).map(([kind, config]) => [kind, config.name]));
    return {
      executable, ready: true, presetNames, profile: Object.values(presetNames).join(' / '),
      profileError: null, ...version,
    };
  } catch (error) {
    return { executable, ready: true, profile: null, profileError: error.message, ...version };
  }
}

function projectSettings(bytes) {
  let matched = false;
  const files = unzipSync(bytes, { filter: ({ name, originalSize }) => {
    if (name.toLowerCase() !== settingsEntry) return false;
    if (matched || originalSize > maximumSettingsSize) throw new Error('Invalid 3MF project settings.');
    matched = true;
    return true;
  } });
  if (!matched) return null;
  const project = parseSettings(new TextDecoder('utf-8', { fatal: true }).decode(Object.values(files)[0]));
  if (!isMini(project.printer_model)) {
    throw new Error('Open the project in OrcaSlicer and select a Prusa MINI or MINI+ preset.');
  }
  if (hasPostProcessing(project)) {
    throw new Error('Remove post-processing scripts from the project before slicing it in Layer Depot.');
  }
  return project;
}

async function sliceWithOrca(fileBytes, filename, { executablePath, bundledRoot } = {}) {
  if (!(fileBytes instanceof Uint8Array) && !(fileBytes instanceof ArrayBuffer)) {
    throw new Error('Choose a model file.');
  }
  const bytes = fileBytes instanceof Uint8Array ? fileBytes : new Uint8Array(fileBytes);
  const extension = path.extname(filename ?? '').toLowerCase();
  if (!modelExtensions.has(extension)) throw new Error('Choose a 3MF, STL, or OBJ file.');
  if (bytes.byteLength === 0 || bytes.byteLength > maximumFileSize) {
    throw new Error('Choose a model between 1 byte and 100 MB.');
  }
  if (slicing) throw new Error('OrcaSlicer is already slicing a job.');
  slicing = true;
  let directory;
  try {
    const executable = await findExecutable(executablePath, bundledRoot);
    if (!executable) throw new Error('Layer Depot’s bundled OrcaSlicer engine is missing.');
    const project = extension === '.3mf' ? projectSettings(bytes) : null;
    const presets = project ? null : await loadPresets(executable);
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'layerform-orca-'));
    const dataDir = path.join(directory, 'data');
    const inputName = `model${extension}`;
    await Promise.all([fs.mkdir(dataDir), fs.writeFile(path.join(directory, inputName), bytes)]);
    const args = ['--datadir', dataDir, '--outputdir', directory];
    if (presets) {
      await Promise.all(Object.entries(presets).map(([kind, config]) =>
        fs.writeFile(path.join(directory, `${kind}.json`), JSON.stringify(config))));
      args.push('--load-settings', 'machine.json;process.json', '--load-filaments', 'filament.json', '--arrange', '1');
    }
    args.push('--slice', '1', inputName);
    try {
      await run(executable, args, {
        cwd: directory, timeout: 600_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      });
    } catch (error) {
      if (error.killed) throw new Error('OrcaSlicer reached its 10-minute time limit.');
      const details = [error.stdout, error.stderr].filter(Boolean).join('\n').trim().slice(-1600);
      throw new Error(`OrcaSlicer could not slice plate 1 (${error.code ?? 'unknown error'}).${details ? `\n${details}` : ''}`);
    }
    const output = path.join(directory, 'plate_1.gcode');
    const result = await fs.stat(output).catch(() => null);
    if (!result?.size || result.size > maximumFileSize) {
      throw new Error('OrcaSlicer did not export usable G-code for plate 1.');
    }
    return {
      gcode: await fs.readFile(output, 'utf8'),
      name: `${path.basename(filename, path.extname(filename))}.gcode`,
    };
  } finally {
    slicing = false;
    if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { detectOrca, sliceWithOrca };
