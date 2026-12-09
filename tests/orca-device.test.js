import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import device from '../desktop/orca-device.cjs';

const { configureOrcaDevice } = device;
const url = 'http://127.0.0.1:43100';
const token = 'local-api-key';

async function freshDataDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'layerform-orca-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

async function jsonFrom(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

test('seeds the active MINI+ USB user machine and enables the bundled Prusa MINI presets', async t => {
  const directory = await freshDataDirectory(t);
  const result = await configureOrcaDevice(directory, { url, token, deviceUrl: url + '/device' });
  assert.equal(result.presetPath, path.join(directory, 'user', 'default', 'machine', 'MINI+ USB.json'));
  assert.deepEqual(await jsonFrom(result.presetPath), {
    type: 'machine',
    name: 'MINI+ USB',
    from: 'User',
    version: '2.3.1.0',
    inherits: 'Prusa MINI 0.4 nozzle',
    host_type: 'octoprint',
    print_host: url,
    print_host_webui: url + '/device',
    printhost_authorization_type: 'key',
    printhost_apikey: token,
  });

  const config = await jsonFrom(result.configPath);
  assert.equal(config.app.version_check_url, `${url}/orca/update-check`);
  assert.equal(config.presets.machine, 'MINI+ USB');
  assert.deepEqual(config.models, [{ vendor: 'Prusa', model: 'Prusa MINI', nozzle_diameter: '0.4' }]);
  assert.deepEqual(config.filaments, ['Prusa Generic PLA']);
  assert.deepEqual(config.orca_presets, [{
    machine: 'MINI+ USB', process: '0.20mm Standard @MINI', filament: 'Prusa Generic PLA',
  }]);
});

test('reconfigures the host while keeping native preferences and existing machine edits', async t => {
  const directory = await freshDataDirectory(t);
  const file = path.join(directory, 'OrcaSlicer.conf');
  const existing = {
    app: { version: '2.3.1', preset_folder: 'test-local', language: 'en_US', version_check_url: 'https://check-version.orcaslicer.com/latest' },
    models: [{ vendor: 'Prusa', model: 'Prusa MINI', nozzle_diameter: '0.25;0.6' }],
    filaments: ['Prusa Generic PETG'],
    presets: { machine: 'Prusa MINI 0.6 nozzle' },
  };
  await fs.writeFile(file, JSON.stringify(existing) + '\r\n# MD5 checksum ABCDEF00112233445566778899ABCDEF\r\n');
  const result = await configureOrcaDevice(directory, { url, token });
  assert.equal(result.presetPath, path.join(directory, 'user', 'test-local', 'machine', 'MINI+ USB.json'));
  const first = await jsonFrom(result.presetPath);
  assert.equal(first.print_host_webui, url);
  await fs.writeFile(result.presetPath, JSON.stringify({ ...first, machine_start_gcode: 'G28' }));
  await configureOrcaDevice(directory, { url: 'http://127.0.0.1:43101', token: 'next-local-api-key' });

  const config = await jsonFrom(result.configPath);
  const preset = await jsonFrom(result.presetPath);
  assert.equal(config.app.language, 'en_US');
  assert.equal(config.app.version_check_url, 'http://127.0.0.1:43101/orca/update-check');
  assert.equal(config.models[0].nozzle_diameter, '0.25;0.6;0.4');
  assert.deepEqual(config.filaments, ['Prusa Generic PETG', 'Prusa Generic PLA']);
  assert.equal(config.orca_presets.length, 1);
  assert.equal(preset.machine_start_gcode, 'G28');
  assert.equal(preset.print_host, 'http://127.0.0.1:43101');
  assert.equal(preset.printhost_apikey, 'next-local-api-key');
});

test('seeds the current bundled Orca version and its renamed MINI filament preset', async t => {
  const directory = await freshDataDirectory(t);
  const presetNames = { machine: 'Prusa MINI 0.4 nozzle', process: '0.20mm Standard @MINI', filament: 'Generic PLA @Prusa' };
  const result = await configureOrcaDevice(directory, { url, token, orcaVersion: 'v2.5.3', presetNames });
  const config = await jsonFrom(result.configPath);
  const preset = await jsonFrom(result.presetPath);
  assert.equal(config.app.version, '2.5.3');
  assert.equal(preset.version, '2.5.3');
  assert.equal(preset.inherits, presetNames.machine);
  assert.deepEqual(config.filaments, [presetNames.filament]);
  assert.deepEqual(config.orca_presets, [{ machine: 'MINI+ USB', process: presetNames.process, filament: presetNames.filament }]);

  await fs.writeFile(result.configPath, JSON.stringify({
    ...config, orca_presets: [{ machine: 'MINI+ USB', process: presetNames.process, filament: 'Prusa Generic PLA' }],
  }));
  await configureOrcaDevice(directory, { url, token, orcaVersion: 'v2.5.3', presetNames });
  assert.equal((await jsonFrom(result.configPath)).orca_presets[0].filament, presetNames.filament);
});

test('rejects a nonlocal host, unsafe preset folder, and invalid key', async t => {
  const directory = await freshDataDirectory(t);
  await assert.rejects(configureOrcaDevice(directory, { url: 'http://example.com:43100', token }), /local HTTP/);
  await assert.rejects(configureOrcaDevice(directory, { url, token: 'bad\nkey' }), /key is missing or invalid/);
  const file = path.join(directory, 'OrcaSlicer.conf');
  await fs.writeFile(file, JSON.stringify({ app: { preset_folder: '../another-workspace' } }));
  await assert.rejects(configureOrcaDevice(directory, { url, token }), /invalid preset folder/);
});
