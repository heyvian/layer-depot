import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import extract from 'extract-zip';
import { readMiniSourcePresets } from './orca-source-presets.mjs';

const upstream = 'https://github.com/OrcaSlicer/OrcaSlicer';
const releaseApi = 'https://api.github.com/repos/OrcaSlicer/OrcaSlicer/releases/latest';
const pinned = {
  tag: 'v2.5.3',
  asset: 'OrcaSlicer_Windows_V2.5.3_x64_portable.zip',
  bytes: 202093883,
  sha256: 'b584b648c650e317fa506490317a57f38d1cf9b71d94656c717ce8ed395ea5e2',
  presetSourceCommit: '40c05129f566f3aef354ef4f9a6b3761fc678365',
};
const staging = process.env.LAYERFORM_ORCA_BUILD_DIR
  ? path.resolve(process.env.LAYERFORM_ORCA_BUILD_DIR) : fileURLToPath(new URL('../build/', import.meta.url));
const destination = path.join(staging, 'orca-runtime');
const manifestFile = 'LAYERFORM-ORCA.json';
const loosePresets = 'resources/profiles/Prusa.json';
const packagedPresets = 'resources/profiles/Prusa.opc';
const expandedPresets = 'LAYERFORM-PRUSA-PRESETS.json';

async function latestRelease() {
  const response = await fetch(releaseApi, {
    headers: { accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Could not read the latest stable OrcaSlicer release (HTTP ${response.status}).`);
  const release = await response.json();
  if (release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(release.tag_name)) {
    throw new Error('The latest OrcaSlicer release is not a stable version.');
  }
  const matches = release.assets.filter(({ name }) => /^OrcaSlicer_Windows_.*_portable\.zip$/i.test(name));
  const x64 = matches.filter(({ name }) => /(?:_|-)(?:x64|amd64|x86[_-]64)(?:_|-)/i.test(name));
  const legacy = matches.filter(({ name }) => /^OrcaSlicer_Windows_V\d+\.\d+\.\d+_portable\.zip$/i.test(name));
  const eligible = x64.length ? x64 : legacy;
  const asset = eligible.length === 1 && eligible[0];
  const sha256 = /^sha256:([a-f0-9]{64})$/.exec(asset?.digest ?? '')?.[1];
  if (!asset || !sha256 || !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > 600_000_000) {
    throw new Error('GitHub did not provide a supported Windows x64 portable asset with a SHA-256 digest.');
  }
  if (release.tag_name === pinned.tag && sha256 === pinned.sha256
      && asset.name === pinned.asset && asset.size === pinned.bytes) return pinned;
  return { tag: release.tag_name, asset: asset.name, bytes: asset.size, sha256 };
}

async function fileExists(directory, filename) {
  try {
    return (await stat(path.join(directory, filename))).isFile();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

async function assertX64(directory, filename) {
  const file = await open(path.join(directory, filename), 'r');
  try {
    const header = Buffer.alloc(64);
    await file.read(header, 0, 64, 0);
    const table = Buffer.alloc(6);
    await file.read(table, 0, 6, header.readUInt32LE(0x3c));
    if (header.readUInt16LE(0) !== 0x5a4d || table.readUInt32LE(0) !== 0x4550 || table.readUInt16LE(4) !== 0x8664) {
      throw new Error(`${filename} is not a Windows x64 Portable Executable.`);
    }
  } finally {
    await file.close();
  }
}

async function assertFiles(directory) {
  await Promise.all(['orca-slicer.exe', 'OrcaSlicer.dll'].map(filename => assertX64(directory, filename)));
  if (!await fileExists(directory, 'LICENSE.txt')) throw new Error('OrcaSlicer upstream license is missing.');
  if (await fileExists(directory, loosePresets)) return;
  if (!await fileExists(directory, packagedPresets) || !await fileExists(directory, expandedPresets)) {
    throw new Error('OrcaSlicer MINI presets are missing.');
  }
  const presets = JSON.parse(await readFile(path.join(directory, expandedPresets), 'utf8'));
  if (presets.machine?.type !== 'machine' || presets.machine.name !== 'Prusa MINI 0.4 nozzle'
      || presets.process?.type !== 'process' || presets.process.name !== presets.machine.default_print_profile
      || presets.filament?.type !== 'filament' || presets.filament.name !== presets.machine.default_filament_profile?.[0]) {
    throw new Error('OrcaSlicer MINI preset copies could not be verified.');
  }
}

async function alreadyStaged(version) {
  try {
    const manifest = JSON.parse(await readFile(path.join(destination, manifestFile), 'utf8'));
    if (manifest.sha256 !== version.sha256 || manifest.releaseUrl !== `${upstream}/releases/tag/${version.tag}`
        || (version.presetSourceCommit && manifest.presetSourceCommit !== version.presetSourceCommit)) return null;
    await assertFiles(destination);
    return manifest;
  } catch {
    return null;
  }
}

async function downloadArchive(url, filename, expectedBytes) {
  const response = await fetch(url, { signal: AbortSignal.timeout(240_000) });
  if (!response.ok || !response.body) throw new Error(`Could not download OrcaSlicer (HTTP ${response.status}).`);
  let received = 0;
  const stream = Readable.fromWeb(response.body);
  await pipeline(stream, async function* (chunks) {
    for await (const chunk of chunks) {
      received += chunk.length;
      if (received > expectedBytes) throw new Error('OrcaSlicer download is larger than its official asset.');
      yield chunk;
    }
  }, createWriteStream(filename));
}

async function verifyArchive(filename, expected) {
  if ((await stat(filename)).size !== expected.bytes) {
    throw new Error(`The OrcaSlicer archive is a different size from the official ${expected.tag} release.`);
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  if (hash.digest('hex') !== expected.sha256) {
    throw new Error(`The OrcaSlicer archive checksum does not match the official ${expected.tag} release.`);
  }
}

async function stage(version) {
  const manifest = {
    ...version,
    version: version.tag.slice(1),
    architecture: 'win32-x64',
    license: 'AGPL-3.0',
    releaseUrl: `${upstream}/releases/tag/${version.tag}`,
    assetUrl: `${upstream}/releases/download/${version.tag}/${encodeURIComponent(version.asset)}`,
    sourceUrl: `${upstream}/archive/refs/tags/${version.tag}.tar.gz`,
    sourceTreeUrl: `${upstream}/tree/${version.tag}`,
  };
  const existing = await alreadyStaged(version);
  if (existing) return existing;

  await mkdir(staging, { recursive: true });
  const temporary = await mkdtemp(path.join(staging, '.orca-'));
  const archive = process.env.LAYERFORM_ORCA_ARCHIVE || path.join(temporary, 'orca.zip');
  const runtime = path.join(temporary, 'runtime');
  try {
    if (!process.env.LAYERFORM_ORCA_ARCHIVE) await downloadArchive(manifest.assetUrl, archive, version.bytes);
    await verifyArchive(archive, version);
    await extract(archive, { dir: runtime });
    if (!await fileExists(runtime, loosePresets) && await fileExists(runtime, packagedPresets)) {
      const { commit, presets } = await readMiniSourcePresets(version.tag, version.presetSourceCommit);
      manifest.presetSourceCommit = commit;
      await writeFile(path.join(runtime, expandedPresets), `${JSON.stringify(presets, null, 2)}\n`);
    }
    await assertFiles(runtime);
    await writeFile(path.join(runtime, manifestFile), `${JSON.stringify(manifest, null, 2)}\n`);
    await writeFile(path.join(runtime, 'LAYERFORM-ORCA-NOTICE.txt'), [
      `OrcaSlicer ${manifest.version} for Windows x64`,
      '',
      'Layer Depot distributes the unmodified official OrcaSlicer executable, runtime libraries, and presets.',
      'OrcaSlicer is distributed under the GNU Affero General Public License version 3.',
      'The upstream license is included in LICENSE.txt.',
      '',
      `The exact release and binary distribution: ${manifest.releaseUrl}`,
      `Corresponding source archive: ${manifest.sourceUrl}`,
      `Corresponding source repository tree with build scripts and dependency information: ${manifest.sourceTreeUrl}`,
      ...(manifest.presetSourceCommit ? [
        `Expanded MINI preset copies were derived from the release’s corresponding source commit ${manifest.presetSourceCommit}.`,
      ] : []),
      '',
    ].join('\n'));
    await rm(destination, { recursive: true, force: true });
    await rename(runtime, destination);
    return manifest;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--latest')) {
    throw new Error('Usage: node scripts/bundle-orca.mjs [--latest]');
  }
  const release = await stage(args.includes('--latest') ? await latestRelease() : pinned);
  console.log(`OrcaSlicer ${release.version} staged and verified at ${destination}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
