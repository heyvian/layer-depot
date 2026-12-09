const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const printerName = 'MINI+ USB';
const defaultPresets = Object.freeze({
  machine: 'Prusa MINI 0.4 nozzle',
  process: '0.20mm Standard @MINI',
  filament: 'Prusa Generic PLA',
});
const defaultVersion = '2.3.1.0';

function loopbackUrl(value, { device = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('The MINI+ print host must use a local HTTP address.');
  }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || !url.port || url.username || url.password || url.search || url.hash || (!device && url.pathname !== '/')) {
    throw new Error('The MINI+ print host must use a local HTTP address.');
  }
  return device && url.pathname !== '/' ? url.href : url.origin;
}

async function readJson(file, { appConfig = false } = {}) {
  try {
    let source = await fs.readFile(file, 'utf8');
    if (appConfig) source = source.replace(/\r?\n# MD5 checksum [a-f0-9]{32}\s*$/i, '');
    const parsed = JSON.parse(source);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected a JSON object.');
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`Could not read the OrcaSlicer configuration in ${path.basename(file)}.`, { cause: error });
  }
}

async function writeJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(temporary, JSON.stringify(value, null, 4) + '\n', { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function configureOrcaDevice(dataDirectory, { url, token, deviceUrl = url, orcaVersion, presetNames } = {}) {
  const host = loopbackUrl(url);
  const webui = loopbackUrl(deviceUrl, { device: true });
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~-]{1,512}$/.test(token)) {
    throw new Error('The MINI+ print host API key is missing or invalid.');
  }
  const { machine: basePrinter, process: processName, filament: filamentName } = { ...defaultPresets, ...presetNames };
  const releaseVersion = /^v?\d+\.\d+\.\d+(?:\.\d+)?$/.test(orcaVersion ?? '') ? orcaVersion.replace(/^v/, '') : defaultVersion;

  const configPath = path.join(dataDirectory, 'OrcaSlicer.conf');
  const config = await readJson(configPath, { appConfig: true });
  const userFolder = config.app?.preset_folder || 'default';
  if (typeof userFolder !== 'string' || !/^[\w-]+$/.test(userFolder)) {
    throw new Error('OrcaSlicer reported an invalid preset folder.');
  }
  const presetPath = path.join(dataDirectory, 'user', userFolder, 'machine', `${printerName}.json`);
  const previous = await readJson(presetPath);

  // Orca builds its send job from the active user machine's host properties.
  // PresetUpdater installs enabled vendor bundles from Orca's bundled resources.
  const models = config.models ?? [];
  const mini = models.find(model => model.vendor === 'Prusa' && model.model === 'Prusa MINI');
  if (mini) {
    const nozzles = new Set(mini.nozzle_diameter.split(';'));
    nozzles.add('0.4');
    mini.nozzle_diameter = [...nozzles].join(';');
  } else {
    models.push({ vendor: 'Prusa', model: 'Prusa MINI', nozzle_diameter: '0.4' });
  }
  const machineSettings = config.orca_presets ?? [];
  const selected = machineSettings.find(preset => preset.machine === printerName);
  if (!selected) {
    machineSettings.push({ machine: printerName, process: processName, filament: filamentName });
  } else if (selected.filament === defaultPresets.filament) {
    selected.filament = filamentName;
  }
  config.models = models;
  config.filaments = [...new Set([...(config.filaments ?? []), filamentName])];
  config.orca_presets = machineSettings;
  // The embedded workspace receives version updates with Layer Depot.
  config.app = { version: releaseVersion, ...config.app, version_check_url: `${host}/orca/update-check` };
  config.presets = { ...config.presets, machine: printerName };

  await writeJson(presetPath, {
    type: 'machine',
    name: printerName,
    from: 'User',
    version: releaseVersion,
    inherits: basePrinter,
    ...previous,
    host_type: 'octoprint',
    print_host: host,
    print_host_webui: webui,
    printhost_authorization_type: 'key',
    printhost_apikey: token,
  });
  await writeJson(configPath, config);
  return { printerName, basePrinter, presetPath, configPath, host, deviceUrl: webui };
}

module.exports = { configureOrcaDevice };
