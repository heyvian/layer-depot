import { createHash } from 'node:crypto';

const repository = 'OrcaSlicer/OrcaSlicer';
const gitApi = `https://api.github.com/repos/${repository}/git`;
const profileRoot = 'resources/profiles';

async function request(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Could not read OrcaSlicer release source (HTTP ${response.status}).`);
  return response;
}

async function sourceCommit(tag) {
  let { object } = await (await request(`${gitApi}/ref/tags/${tag}`)).json();
  if (object?.type === 'tag') {
    ({ object } = await (await request(`${gitApi}/tags/${object.sha}`)).json());
  }
  if (object?.type !== 'commit' || !/^[0-9a-f]{40}$/.test(object.sha)) {
    throw new Error(`Could not verify the source commit for OrcaSlicer ${tag}.`);
  }
  return object.sha;
}

export async function readMiniSourcePresets(tag, expectedCommit) {
  const commit = await sourceCommit(tag);
  if (expectedCommit && commit !== expectedCommit) {
    throw new Error(`The OrcaSlicer ${tag} source tag does not match the pinned commit.`);
  }
  const tree = await (await request(`${gitApi}/trees/${commit}?recursive=1`)).json();
  if (tree.truncated) throw new Error('The OrcaSlicer source preset index was truncated.');
  const blobs = new Map(tree.tree.filter(({ path, type }) => type === 'blob' && path.startsWith(`${profileRoot}/`))
    .map(({ path, sha }) => [path, sha]));

  async function sourceJson(filename) {
    const sha = blobs.get(filename);
    if (!sha) throw new Error(`OrcaSlicer release source does not provide ${filename}.`);
    const encoded = filename.split('/').map(encodeURIComponent).join('/');
    const response = await request(`https://raw.githubusercontent.com/${repository}/${commit}/${encoded}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const value = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (sha !== value) throw new Error(`The OrcaSlicer source preset failed verification: ${filename}.`);
    return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  }

  const manifests = new Map();
  function manifest(vendor) {
    if (!manifests.has(vendor)) manifests.set(vendor, sourceJson(`${profileRoot}/${vendor}.json`));
    return manifests.get(vendor);
  }

  async function resolve(kind, name, vendor = 'Prusa', ancestors = []) {
    const nameKey = `${vendor}/${name}`;
    if (ancestors.includes(nameKey)) throw new Error(`Circular OrcaSlicer preset inheritance: ${name}.`);
    const parents = [...ancestors, nameKey];
    const index = await manifest(vendor);
    const entry = index[`${kind}_list`]?.find(preset => preset.name === name);
    if (!entry && vendor === 'Prusa' && kind === 'filament') {
      return resolve(kind, name, 'OrcaFilamentLibrary', parents);
    }
    if (!entry || !/^[\w .@%+()\-]+\/[\w .@%+()\-]+\.json$/u.test(entry.sub_path)) {
      throw new Error(`OrcaSlicer ${kind} preset is unavailable: ${name}.`);
    }
    const preset = await sourceJson(`${profileRoot}/${vendor}/${entry.sub_path}`);
    if (preset.type !== kind || preset.name !== name) throw new Error(`Invalid OrcaSlicer ${kind} preset: ${name}.`);
    const parent = preset.inherits ? await resolve(kind, preset.inherits, vendor, parents) : {};
    const includes = Array.isArray(preset.include) ? preset.include : [preset.include].filter(Boolean);
    const templates = await Promise.all(includes.map(template => resolve(kind, template, vendor, parents)));
    const config = Object.assign({}, parent, ...templates, preset, { inherits: '', from: 'system' });
    delete config.include;
    return config;
  }

  const machine = await resolve('machine', 'Prusa MINI 0.4 nozzle');
  const [process, filament] = await Promise.all([
    resolve('process', machine.default_print_profile),
    resolve('filament', machine.default_filament_profile?.[0]),
  ]);
  return { commit, presets: { machine, process, filament } };
}
