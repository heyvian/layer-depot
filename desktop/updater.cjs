const fs = require('node:fs/promises');
const { constants, createReadStream, createWriteStream } = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const repository = 'heyvian/layer-depot';
const releasesApi = `https://api.github.com/repos/${repository}/releases?per_page=30`;
const releasesPage = `https://github.com/${repository}/releases`;
const releasesDownload = `https://github.com/${repository}/releases/download/`;
const redirectHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const maxReleaseBytes = 600_000_000;
const digestPattern = /^sha256:([a-f0-9]{64})$/;
const releaseTagPattern = /^v(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;

function parseVersion(version) {
  if (typeof version !== 'string') return null;
  const match = releaseTagPattern.exec(version.startsWith('v') ? version : `v${version}`);
  return match?.slice(1).map(Number) ?? null;
}

function compareVersion(a, b) {
  for (let part = 0; part < 3; part += 1) {
    if (a[part] !== b[part]) return a[part] - b[part];
  }
  return 0;
}

function selectRelease(releases, currentVersion) {
  const current = parseVersion(currentVersion);
  if (!current || !Array.isArray(releases)) throw new Error('GitHub returned an invalid release list.');
  const candidates = releases.flatMap(release => {
    if (!release || release.draft || !releaseTagPattern.test(release.tag_name)) return [];
    const version = parseVersion(release.tag_name);
    if (compareVersion(version, current) <= 0) return [];
    const versionText = version.join('.');
    const filename = `Layer-Depot-${versionText}-x64-Portable.exe`;
    const asset = release.assets?.find(item => item.name === filename);
    return asset ? [{ tag: release.tag_name, version, versionText, filename, asset }] : [];
  });
  candidates.sort((a, b) => compareVersion(b.version, a.version));
  const available = candidates[0];
  if (!available) return null;
  const { tag, versionText, filename, asset } = available;
  const sha256 = digestPattern.exec(asset.digest ?? '')?.[1];
  const url = `${releasesDownload}${tag}/${filename}`;
  if (!sha256 || url !== asset.browser_download_url || !Number.isSafeInteger(asset.size)
      || asset.size < 128 || asset.size > maxReleaseBytes) {
    throw new Error(`Release ${tag} does not have a verifiable Windows portable executable.`);
  }
  return { tag, version: versionText, filename, bytes: asset.size, sha256, url, releaseUrl: `${releasesPage}/tag/${tag}` };
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function assertPortablePe(file) {
  const handle = await fs.open(file, 'r');
  try {
    const header = Buffer.alloc(64);
    await handle.read(header, 0, 64, 0);
    const table = Buffer.alloc(24);
    const tableOffset = header.readUInt32LE(0x3c);
    if (tableOffset < 64 || tableOffset > 1024 * 1024) throw new Error('The portable executable is invalid.');
    await handle.read(table, 0, table.length, tableOffset);
    // NSIS wraps the Windows x64 app in a 32-bit executable.
    const machine = table.readUInt16LE(4);
    if (header.readUInt16LE(0) !== 0x5a4d || table.readUInt32LE(0) !== 0x4550
        || (machine !== 0x14c && machine !== 0x8664) || (table.readUInt16LE(22) & 0x2000) !== 0) {
      throw new Error('The update is not a Windows portable executable.');
    }
  } finally {
    await handle.close();
  }
}

async function verifyPackage(file, update) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size !== update.bytes
      || await hashFile(file) !== update.sha256) throw new Error('The downloaded update did not match its GitHub checksum.');
  await assertPortablePe(file);
}

function allowedRedirect(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password
    && redirectHosts.has(url.hostname);
}

async function fetchAsset(update, fetchImpl = fetch, signal = AbortSignal.timeout(5 * 60 * 1000)) {
  const expectedUrl = `${releasesDownload}${update.tag}/${update.filename}`;
  if (update.url !== expectedUrl) throw new Error('The update URL does not match the Layer Depot GitHub release.');
  let url = new URL(update.url);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = await fetchImpl(url, {
      redirect: 'manual', signal, headers: { 'User-Agent': 'Layer-Depot-Updater' },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('GitHub returned an invalid update redirect.');
      url = new URL(location, url);
      if (!allowedRedirect(url)) throw new Error('GitHub redirected the update to an unexpected host.');
    } else if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`GitHub could not supply the update (HTTP ${response.status}).`);
    } else {
      return response;
    }
  }
  throw new Error('GitHub returned too many update redirects.');
}

async function downloadPackage(update, file, { fetchImpl, onProgress = () => {} } = {}) {
  const temporary = `${file}.partial`;
  await fs.rm(temporary, { force: true });
  const response = await fetchAsset(update, fetchImpl);
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) !== update.bytes) {
    await response.body.cancel();
    throw new Error('The update size did not match its GitHub release.');
  }
  let bytes = 0;
  let lastProgress = -1;
  const hash = createHash('sha256');
  const verify = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > update.bytes) return callback(new Error('The update exceeded the expected size.'));
      hash.update(chunk);
      const progress = Math.floor(100 * bytes / update.bytes);
      if (progress >= lastProgress + 5 || progress === 100) {
        lastProgress = progress;
        onProgress(progress);
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    if (bytes !== update.bytes || hash.digest('hex') !== update.sha256) {
      throw new Error('The downloaded update did not match its GitHub checksum.');
    }
    await assertPortablePe(temporary);
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function confirmPortable(file, directory) {
  const source = await fs.lstat(file);
  if (!source.isFile() || source.isSymbolicLink()) throw new Error('The current portable executable could not be verified.');
  const [physicalDirectory, physicalFile] = await Promise.all([fs.realpath(directory), fs.realpath(file)]);
  if (path.dirname(physicalFile).toLowerCase() !== physicalDirectory.toLowerCase()) {
    throw new Error('The current executable is outside its portable folder.');
  }
  await assertPortablePe(physicalFile);
  await fs.access(physicalDirectory, constants.W_OK);
  return physicalFile;
}

function startSwapHelper(helper, planFile) {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, '-PlanPath', planFile,
    ], { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function updateMessage(error) {
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'The update connection timed out.';
  if (error.code === 'EACCES' || error.code === 'EPERM') return 'Layer Depot could not write to its current folder.';
  return error.message || 'The update could not be completed.';
}

function createUpdater({
  currentVersion, portableFile, workDirectory, onState = () => {}, canApply = () => true,
} = {}) {
  const directory = process.env.PORTABLE_EXECUTABLE_DIR;
  const portable = process.platform === 'win32' && process.arch === 'x64'
    && typeof portableFile === 'string' && path.isAbsolute(portableFile) && /\.exe$/i.test(portableFile)
    && ['Layer Depot', 'layer-depot'].includes(process.env.PORTABLE_EXECUTABLE_APP_FILENAME)
    && typeof directory === 'string' && path.isAbsolute(directory)
    && path.dirname(portableFile).toLowerCase() === path.resolve(directory).toLowerCase();
  const root = path.join(workDirectory, 'updates');
  let state = portable ? { phase: 'idle' } : { phase: 'unsupported', message: 'Auto updates are available in the Windows x64 portable app.' };
  let working = false;
  let update;
  let stagedFile;
  let timer;
  let checksEnabled = false;
  let lastResultRead = false;
  let previousFailure;

  function report(phase, fields = {}) {
    state = {
      phase,
      ...(update ? { version: update.version, tag: update.tag, releaseUrl: update.releaseUrl } : {}),
      ...(previousFailure ? { previousFailure } : {}),
      ...fields,
    };
    onState({ ...state });
    return { ...state };
  }

  async function run(action) {
    if (!portable || working || state.phase === 'applying') return { ...state };
    working = true;
    try {
      return await action();
    } catch (error) {
      return report('error', { message: updateMessage(error) });
    } finally {
      working = false;
    }
  }

  async function readPreviousResult() {
    if (lastResultRead) return;
    lastResultRead = true;
    try {
      const result = JSON.parse(await fs.readFile(path.join(root, 'last-result.json'), 'utf8'));
      if (result.status === 'failed' && typeof result.message === 'string') previousFailure = result.message.slice(0, 500);
    } catch {
      // A new workspace has no prior result.
    }
  }

  async function check() {
    return run(async () => {
      await readPreviousResult();
      report('checking');
      const response = await fetch(releasesApi, {
        redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { 'User-Agent': 'Layer-Depot-Updater', Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Could not check GitHub releases (HTTP ${response.status}).`);
      }
      const available = selectRelease(await response.json(), currentVersion);
      if (available?.sha256 !== update?.sha256) stagedFile = undefined;
      update = available;
      if (!update) return report('up-to-date');
      return report(stagedFile ? 'ready' : 'available');
    });
  }

  async function download() {
    return run(async () => {
      if (!update) return { ...state };
      if (stagedFile) return report('ready');
      report('downloading', { progress: 0 });
      await fs.mkdir(root, { recursive: true });
      const file = path.join(root, `${update.tag}-${update.sha256}-Portable.exe`);
      try {
        await verifyPackage(file, update);
      } catch (error) {
        if (error.code !== 'ENOENT') await fs.rm(file, { force: true });
        await downloadPackage(update, file, { onProgress: progress => report('downloading', { progress }) });
      }
      stagedFile = file;
      return report('ready');
    });
  }

  async function apply({ relaunch = false } = {}) {
    return run(async () => {
      if (!stagedFile || !update) return { ...state };
      if (!await canApply()) return report('ready', { message: 'Finish the current print before updating.' });
      const destination = await confirmPortable(portableFile, directory);
      await verifyPackage(stagedFile, update);
      const originalSha256 = await hashFile(destination);
      const applyDirectory = await fs.mkdtemp(path.join(root, 'apply-'));
      const helper = path.join(applyDirectory, 'ApplyUpdate.ps1');
      const planFile = path.join(applyDirectory, 'plan.json');
      try {
        await fs.writeFile(helper, await fs.readFile(path.join(__dirname, 'ApplyUpdate.ps1')), { flag: 'wx', mode: 0o600 });
        await fs.writeFile(planFile, JSON.stringify({
          applicationPid: process.pid,
          launcherPid: process.ppid,
          destination,
          originalSha256,
          source: stagedFile,
          sha256: update.sha256,
          version: update.version,
          relaunch: relaunch === true,
          resultPath: path.join(root, 'last-result.json'),
        }), { flag: 'wx', mode: 0o600 });
        if (!await canApply()) {
          await fs.rm(applyDirectory, { recursive: true, force: true });
          return report('ready', { message: 'Finish the current print before updating.' });
        }
        report('applying');
        await startSwapHelper(helper, planFile);
        return { ...state };
      } catch (error) {
        await fs.rm(applyDirectory, { recursive: true, force: true });
        throw error;
      }
    });
  }

  function startChecks({ initialDelayMs = 2_000, intervalMs = 6 * 60 * 60 * 1_000 } = {}) {
    if (!portable || checksEnabled) return;
    checksEnabled = true;
    async function tick() {
      if (!checksEnabled) return;
      if (state.phase !== 'ready') {
        const result = await check();
        if (result.phase === 'available') await download();
      }
      if (checksEnabled) timer = setTimeout(tick, intervalMs).unref();
    }
    timer = setTimeout(tick, initialDelayMs).unref();
  }

  function stopChecks() {
    checksEnabled = false;
    clearTimeout(timer);
  }

  return { get status() { return { ...state }; }, check, download, apply, startChecks, stopChecks };
}

module.exports = { createUpdater, selectRelease, downloadPackage };
