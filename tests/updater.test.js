import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import updater from '../desktop/updater.cjs';

const { createUpdater, selectRelease, downloadPackage } = updater;
const downloadRoot = 'https://github.com/heyvian/layer-depot/releases/download/';
const bytes = Buffer.alloc(256);
bytes.writeUInt16LE(0x5a4d, 0);
bytes.writeUInt32LE(64, 0x3c);
bytes.writeUInt32LE(0x4550, 64);
bytes.writeUInt16LE(0x8664, 68);
const checksum = createHash('sha256').update(bytes).digest('hex');

function release(version, changes = {}) {
  const filename = `Layer-Depot-${version}-x64-Portable.exe`;
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease: true,
    assets: [{
      name: filename,
      browser_download_url: `${downloadRoot}v${version}/${filename}`,
      digest: `sha256:${checksum}`,
      size: bytes.length,
    }],
    ...changes,
  };
}

async function workspace(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'layer-depot-updater-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('chooses the highest newer numeric release tag with a Windows portable executable', () => {
  const result = selectRelease([
    release('0.2.9'), release('0.2.10'), release('0.3.0', { assets: [] }),
    release('0.4.0', { draft: true }), release('0.5.0-preview.1'), release('0.1.1'),
  ], '0.1.1');
  assert.equal(result.version, '0.2.10');
  assert.equal(result.releaseUrl, 'https://github.com/heyvian/layer-depot/releases/tag/v0.2.10');
  assert.equal(selectRelease([release('0.1.1')], '0.1.1'), null);
});

test('requires the exact GitHub release URL and an SHA-256 digest', () => {
  const candidate = release('0.2.0');
  for (const asset of [
    { ...candidate.assets[0], digest: null },
    { ...candidate.assets[0], digest: 'sha1:0a' },
    { ...candidate.assets[0], size: 600_000_001 },
    { ...candidate.assets[0], browser_download_url: 'https://unexpected.example/Layer-Depot-0.2.0-x64-Portable.exe' },
  ]) {
    assert.throws(() => selectRelease([{ ...candidate, assets: [asset] }], '0.1.0'), /verifiable/);
  }
});

test('follows a GitHub asset redirect and stages the verified Windows portable wrapper', async t => {
  const directory = await workspace(t);
  const wrapper = Buffer.from(bytes);
  wrapper.writeUInt16LE(0x14c, 68);
  const result = {
    ...selectRelease([release('0.2.0')], '0.1.0'),
    sha256: createHash('sha256').update(wrapper).digest('hex'),
  };
  const file = path.join(directory, 'staged.exe');
  const requested = [];
  const progress = [];
  await downloadPackage(result, file, {
    onProgress: value => progress.push(value),
    fetchImpl: async (url, options) => {
      requested.push(url.hostname);
      assert.equal(options.redirect, 'manual');
      return requested.length === 1
        ? new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/staged.exe' } })
        : new Response(wrapper, { status: 200, headers: { 'content-length': wrapper.length } });
    },
  });
  assert.deepEqual(requested, ['github.com', 'release-assets.githubusercontent.com']);
  assert.deepEqual(await fs.readFile(file), wrapper);
  assert.equal(progress.at(-1), 100);
  assert.deepEqual(await fs.readdir(directory), ['staged.exe']);
});

test('rejects unexpected redirects, corrupted bytes, and non-PE files without leaving partials', async t => {
  const directory = await workspace(t);
  const result = selectRelease([release('0.2.0')], '0.1.0');
  const file = path.join(directory, 'staged.exe');
  await assert.rejects(downloadPackage(result, file, {
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://bad.example/asset' } }),
  }), /unexpected host/);
  const invalid = Buffer.alloc(bytes.length);
  await assert.rejects(downloadPackage(result, file, { fetchImpl: async () => new Response(invalid) }), /checksum/);
  const invalidExpected = { ...result, sha256: createHash('sha256').update(invalid).digest('hex') };
  await assert.rejects(downloadPackage(invalidExpected, file, { fetchImpl: async () => new Response(invalid) }), /portable executable is invalid/);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('keeps automatic replacement disabled outside the packaged Windows portable app', async t => {
  const directory = await workspace(t);
  const service = createUpdater({ currentVersion: '0.1.0', workDirectory: directory });
  assert.equal(service.status.phase, 'unsupported');
  assert.equal((await service.check()).phase, 'unsupported');
  assert.equal((await service.apply()).phase, 'unsupported');
});
