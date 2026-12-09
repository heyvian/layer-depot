import { MINI_BED_SIZE } from './mini-gcode.js';

const MAX_TRIANGLES = 1_500_000;
const MAX_FILE_BYTES = 80 * 1024 * 1024;

export async function parseMesh(file, { autoCenter = true } = {}) {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new Error('Choose an STL or OBJ mesh file.');
  }
  if (file.size > MAX_FILE_BYTES) throw new Error('The browser slicer accepts mesh files up to 80 MB.');
  const name = file.name || 'Imported mesh.stl';
  const buffer = await file.arrayBuffer();
  if (buffer.byteLength > MAX_FILE_BYTES) throw new Error('The browser slicer accepts mesh files up to 80 MB.');
  const triangles = /\.obj$/i.test(name) ? readObj(new TextDecoder().decode(buffer)) : readStl(buffer);
  return placeMesh(meshFromTriangles(triangles, name), { autoCenter });
}

export function meshFromTriangles(triangles, name = 'Untitled mesh') {
  if (!triangles?.length || triangles.length % 9 || triangles.length / 9 > MAX_TRIANGLES) {
    throw new Error('The mesh must contain between 1 and 1,500,000 complete triangles.');
  }
  const data = triangles instanceof Float32Array ? triangles : Float32Array.from(triangles);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < data.length; i += 3) {
    for (let axis = 0; axis < 3; axis += 1) {
      const value = data[i + axis];
      if (!Number.isFinite(value) || Math.abs(value) > 1e6) throw new Error('The mesh contains an invalid coordinate.');
      min[axis] = Math.min(min[axis], value);
      max[axis] = Math.max(max[axis], value);
    }
  }
  if (min.some((value, axis) => max[axis] - value < 0.001)) {
    throw new Error('The mesh must have measurable width, depth and height.');
  }
  return { name, triangles: data, bounds: { min, max } };
}

export function placeMesh(mesh, { autoCenter = true } = {}) {
  const { min, max } = mesh.bounds;
  const offset = [
    autoCenter ? (MINI_BED_SIZE - min[0] - max[0]) / 2 : 0,
    autoCenter ? (MINI_BED_SIZE - min[1] - max[1]) / 2 : 0,
    -min[2],
  ];
  if (offset.every(value => value === 0)) return mesh;
  const triangles = mesh.triangles.map((value, index) => value + offset[index % 3]);
  return meshFromTriangles(triangles, mesh.name);
}

function readStl(buffer) {
  const data = new DataView(buffer);
  const header = new TextDecoder().decode(buffer.slice(0, 80)).trimStart();
  if (buffer.byteLength >= 84) {
    const count = data.getUint32(80, true);
    const expectedLength = 84 + count * 50;
    if (expectedLength === buffer.byteLength || (!/^solid\b/i.test(header) && expectedLength <= buffer.byteLength)) {
      if (!count || count > MAX_TRIANGLES) throw new Error('The binary STL has an invalid triangle count.');
      const triangles = new Float32Array(count * 9);
      for (let i = 0; i < count; i += 1) {
        const start = 84 + i * 50 + 12;
        for (let value = 0; value < 9; value += 1) triangles[i * 9 + value] = data.getFloat32(start + value * 4, true);
      }
      return triangles;
    }
  }
  if (!/^solid\b/i.test(header)) throw new Error('The STL file is incomplete or uses an unsupported encoding.');
  const points = [];
  let vertices = 0;
  let insideFacet = false;
  for (const line of new TextDecoder().decode(buffer).split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/);
    if (tokens[0].toLowerCase() === 'facet') {
      if (insideFacet) throw new Error('The ASCII STL contains an incomplete facet.');
      insideFacet = true;
      vertices = 0;
    } else if (tokens[0].toLowerCase() === 'vertex') {
      if (!insideFacet || tokens.length !== 4) throw new Error('The ASCII STL contains an invalid vertex.');
      vertices += 1;
      points.push(...tokens.slice(1).map(Number));
      if (points.length > MAX_TRIANGLES * 9) throw new Error('The STL exceeds the browser triangle limit.');
    } else if (tokens[0].toLowerCase() === 'endfacet') {
      if (!insideFacet || vertices !== 3) throw new Error('The ASCII STL contains an incomplete facet.');
      insideFacet = false;
    }
  }
  if (insideFacet) throw new Error('The ASCII STL contains an incomplete facet.');
  return points;
}

function projectedFace(points) {
  const normal = [0, 0, 0];
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index];
    const next = points[(index + 1) % points.length];
    for (let axis = 0; axis < 3; axis += 1) {
      const a = (axis + 1) % 3;
      const b = (axis + 2) % 3;
      normal[axis] += (current[a] - next[a]) * (current[b] + next[b]);
    }
  }
  const dominant = normal.reduce((best, value, index) => Math.abs(value) > Math.abs(normal[best]) ? index : best, 0);
  if (Math.abs(normal[dominant]) < 1e-10) throw new Error('The OBJ contains a degenerate face.');
  return { points: points.map(point => [point[(dominant + 1) % 3], point[(dominant + 2) % 3]]), direction: Math.sign(normal[dominant]) };
}

const turn = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

function triangulateFace(face, triangles) {
  if (face.length === 3) {
    triangles.push(...face[0], ...face[1], ...face[2]);
    return;
  }
  const { points, direction } = projectedFace(face);
  const indices = points.map((_, index) => index);
  while (indices.length > 3) {
    const ear = indices.findIndex((middle, index) => {
      const previous = indices.at(index - 1);
      const next = indices[(index + 1) % indices.length];
      const a = points[previous];
      const b = points[middle];
      const c = points[next];
      if (direction * turn(a, b, c) <= 1e-10) return false;
      return !indices.some(candidate => {
        if (candidate === previous || candidate === middle || candidate === next) return false;
        const point = points[candidate];
        return [turn(a, b, point), turn(b, c, point), turn(c, a, point)].every(value => direction * value >= -1e-10);
      });
    });
    if (ear === -1) throw new Error('The OBJ contains a face that cannot be triangulated.');
    triangles.push(...face[indices.at(ear - 1)], ...face[indices[ear]], ...face[indices[(ear + 1) % indices.length]]);
    indices.splice(ear, 1);
  }
  triangles.push(...face[indices[0]], ...face[indices[1]], ...face[indices[2]]);
}

function readObj(source) {
  const positions = [];
  const triangles = [];
  for (const line of source.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const [kind, ...values] = line.split('#', 1)[0].trim().split(/\s+/);
    if (kind === 'v') {
      const point = values.slice(0, 3).map(Number);
      if (point.length !== 3 || point.some(value => !Number.isFinite(value))) {
        throw new Error('The OBJ contains an invalid vertex.');
      }
      positions.push(point);
    }
    if (kind === 'f') {
      if (values.length < 3 || values.length > 500) throw new Error('The OBJ contains an invalid face.');
      const face = values.map(value => {
        const index = Number(value.split('/')[0]);
        const position = Number.isInteger(index) && index !== 0
          ? positions[index > 0 ? index - 1 : positions.length + index]
          : null;
        if (!position) throw new Error('The OBJ face references a missing vertex.');
        return position;
      });
      if (face[0] === face.at(-1)) face.pop();
      if (face.length < 3) throw new Error('The OBJ contains an invalid face.');
      triangulateFace(face, triangles);
      if (triangles.length > MAX_TRIANGLES * 9) throw new Error('The OBJ exceeds the browser triangle limit.');
    }
  }
  return triangles;
}

export function createSampleMesh() {
  const rings = [
    [0, 38, 10], [2, 40, 8.5], [6, 40, 8.5], [7, 39, 8.5], [9, 39, 8.5],
    [9.8, 31, 8.5], [13.5, 31, 8.5], [14.3, 25, 8.5], [16.5, 25, 8.5], [18, 24, 10],
  ];
  const sections = 64;
  const vertices = rings.map(([z, outer, inner]) => Array.from({ length: sections }, (_, index) => {
    const angle = index * Math.PI * 2 / sections;
    const scalloped = outer * (1 + 0.055 * Math.cos(angle * 8));
    const point = radius => [90 + Math.cos(angle) * radius, 90 + Math.sin(angle) * radius, z];
    return { outer: point(scalloped), inner: point(inner) };
  }));
  const triangles = [];
  const quad = (a, b, c, d) => triangles.push(...a, ...b, ...c, ...a, ...c, ...d);
  for (let index = 0; index < sections; index += 1) {
    const next = (index + 1) % sections;
    for (let layer = 1; layer < vertices.length; layer += 1) {
      const lower = vertices[layer - 1];
      const upper = vertices[layer];
      quad(lower[index].outer, lower[next].outer, upper[next].outer, upper[index].outer);
      quad(lower[next].inner, lower[index].inner, upper[index].inner, upper[next].inner);
    }
    const bottom = vertices[0];
    const top = vertices.at(-1);
    quad(bottom[next].outer, bottom[index].outer, bottom[index].inner, bottom[next].inner);
    quad(top[index].outer, top[next].outer, top[next].inner, top[index].inner);
  }
  return meshFromTriangles(triangles, 'Calibration puck.stl');
}

export function meshToStl(mesh) {
  const { triangles } = mesh;
  const triangleCount = triangles.length / 9;
  const buffer = new ArrayBuffer(84 + triangleCount * 50);
  const data = new DataView(buffer);
  data.setUint32(80, triangleCount, true);
  for (let index = 0; index < triangleCount; index += 1) {
    const start = index * 9;
    const a = triangles.subarray(start, start + 3);
    const b = triangles.subarray(start + 3, start + 6);
    const c = triangles.subarray(start + 6, start + 9);
    const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const normal = [
      ab[1] * ac[2] - ab[2] * ac[1],
      ab[2] * ac[0] - ab[0] * ac[2],
      ab[0] * ac[1] - ab[1] * ac[0],
    ];
    const magnitude = Math.hypot(...normal) || 1;
    const byteOffset = 84 + index * 50;
    for (let axis = 0; axis < 3; axis += 1) data.setFloat32(byteOffset + axis * 4, normal[axis] / magnitude, true);
    for (let value = 0; value < 9; value += 1) {
      data.setFloat32(byteOffset + 12 + value * 4, triangles[start + value], true);
    }
  }
  return buffer;
}
