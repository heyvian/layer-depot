import ClipperLib from './vendor/clipper.js';
import { DEFAULT_MINI_STARTUP, miniEnd, miniStart, MINI_BED_SIZE, MINI_Z_MAX, normalizeMiniStartup } from './mini-gcode.js';
import { meshFromTriangles } from './mesh.js';

const { Clipper, ClipperOffset, ClipType, PolyType, PolyFillType, JoinType, EndType } = ClipperLib;
const SCALE = 1000;
const MAX_PATH_POINTS = 1_500_000;
const MIN_DISTANCE = 0.0005;

export const DEFAULT_SLICE_SETTINGS = Object.freeze({
  nozzleDiameter: 0.4,
  layerHeight: 0.2,
  printSpeed: 45,
  travelSpeed: 120,
  nozzleTemp: 215,
  bedTemp: 60,
  filamentDiameter: 1.75,
  wallCount: 3,
  infillDensity: 15,
  topLayers: 4,
  bottomLayers: 4,
  infillPattern: 'rectilinear',
  brimWidth: 0,
  startup: DEFAULT_MINI_STARTUP,
});

const ranges = {
  nozzleDiameter: ['Nozzle diameter', 0.25, 0.8],
  layerHeight: ['Layer height', 0.05, 0.64],
  printSpeed: ['Print speed', 5, 180],
  travelSpeed: ['Travel speed', 5, 180],
  nozzleTemp: ['Nozzle temperature', 170, 280],
  bedTemp: ['Bed temperature', 0, 100],
  filamentDiameter: ['Filament diameter', 1.6, 1.9],
  wallCount: ['Walls', 1, 8, true],
  infillDensity: ['Infill density', 0, 100],
  topLayers: ['Top solid layers', 0, 20, true],
  bottomLayers: ['Bottom solid layers', 0, 20, true],
  brimWidth: ['Brim width', 0, 15],
};

function settingsFor(input) {
  const settings = { ...DEFAULT_SLICE_SETTINGS, startup: normalizeMiniStartup(input.startup) };
  for (const [key, [name, lower, upper, integer]] of Object.entries(ranges)) {
    if (input[key] == null) continue;
    const value = typeof input[key] === 'string' && input[key].trim() !== '' ? Number(input[key]) : input[key];
    if (!Number.isFinite(value) || value < lower || value > upper || (integer && !Number.isInteger(value))) {
      throw new Error(`${name} must be ${integer ? 'a whole number ' : ''}between ${lower} and ${upper}.`);
    }
    settings[key] = value;
  }
  if (settings.layerHeight > settings.nozzleDiameter * 0.8) {
    throw new Error('Layer height must be at most 80% of the nozzle diameter.');
  }
  if (input.infillPattern != null) {
    if (!['rectilinear', 'grid'].includes(input.infillPattern)) throw new Error('Choose rectilinear or grid infill.');
    settings.infillPattern = input.infillPattern;
  }
  return settings;
}

function clip(subject, other, type, fill = PolyFillType.pftNonZero) {
  if (!subject.length || (type === ClipType.ctIntersection && !other.length)) return [];
  if (type === ClipType.ctDifference && !other.length) return subject;
  const clipper = new Clipper(Clipper.ioStrictlySimple);
  clipper.AddPaths(subject, PolyType.ptSubject, true);
  if (other.length) clipper.AddPaths(other, PolyType.ptClip, true);
  const result = [];
  clipper.Execute(type, result, fill, PolyFillType.pftNonZero);
  return result;
}

function offset(polygons, distance) {
  if (!polygons.length) return [];
  const offsetter = new ClipperOffset(2, 0.015 * SCALE);
  offsetter.AddPaths(polygons, JoinType.jtMiter, EndType.etClosedPolygon);
  const result = [];
  offsetter.Execute(result, Math.round(distance * SCALE));
  return result;
}

function pointAtHeight(data, a, b, z) {
  const t = (z - data[a + 2]) / (data[b + 2] - data[a + 2]);
  return {
    X: Math.round((data[a] + t * (data[b] - data[a])) * SCALE),
    Y: Math.round((data[a + 1] + t * (data[b + 1] - data[a + 1])) * SCALE),
  };
}

function buildContours(data, indices, z) {
  const pointByKey = new Map();
  const endpoints = new Map();
  const segments = [];
  const seen = new Set();
  for (const start of indices) {
    const hits = [];
    for (let edge = 0; edge < 3; edge += 1) {
      const a = start + edge * 3;
      const b = start + ((edge + 1) % 3) * 3;
      if ((data[a + 2] > z) !== (data[b + 2] > z)) hits.push(pointAtHeight(data, a, b, z));
    }
    if (hits.length !== 2) continue;
    const keys = hits.map(point => `${point.X},${point.Y}`);
    if (keys[0] === keys[1]) continue;
    const segmentKey = keys.slice().sort().join(':');
    if (seen.has(segmentKey)) continue;
    seen.add(segmentKey);
    const segment = { keys, used: false };
    segments.push(segment);
    for (let index = 0; index < 2; index += 1) {
      const key = keys[index];
      pointByKey.set(key, hits[index]);
      if (!endpoints.has(key)) endpoints.set(key, []);
      endpoints.get(key).push(segment);
    }
  }

  const otherEnd = (segment, key) => segment.keys[segment.keys[0] === key ? 1 : 0];
  const closed = [];
  let open = 0;
  for (const first of segments) {
    if (first.used) continue;
    const [start, next] = first.keys;
    first.used = true;
    const trail = [pointByKey.get(start), pointByKey.get(next)];
    let key = next;
    while (key !== start) {
      const candidates = endpoints.get(key).filter(segment => !segment.used);
      if (candidates.length === 0) break;
      const current = pointByKey.get(key);
      const previous = trail.at(-2);
      const continuation = segment => {
        const point = pointByKey.get(otherEnd(segment, key));
        const dx = point.X - current.X;
        const dy = point.Y - current.Y;
        return ((current.X - previous.X) * dx + (current.Y - previous.Y) * dy) / Math.hypot(dx, dy);
      };
      const segment = candidates.reduce((best, candidate) => continuation(candidate) > continuation(best) ? candidate : best);
      segment.used = true;
      key = otherEnd(segment, key);
      if (key !== start) trail.push(pointByKey.get(key));
    }
    if (key === start && trail.length >= 3) closed.push(trail);
    else open += 1;
  }
  const polygons = clip(closed, [], ClipType.ctUnion, PolyFillType.pftEvenOdd);
  return { polygons: Clipper.CleanPolygons(polygons, 0.012 * SCALE).filter(path => path.length > 2), open };
}

function intersectLayers(data, height, step, onProgress) {
  const starts = [];
  const bottom = new Float32Array(data.length / 9);
  const top = new Float32Array(data.length / 9);
  for (let point = 0; point < data.length; point += 9) {
    const z1 = data[point + 2];
    const z2 = data[point + 5];
    const z3 = data[point + 8];
    const min = Math.min(z1, z2, z3);
    const max = Math.max(z1, z2, z3);
    if (max === min) continue;
    bottom[point / 9] = min;
    top[point / 9] = max;
    starts.push(point);
  }
  starts.sort((a, b) => bottom[a / 9] - bottom[b / 9]);
  const count = Math.ceil(height / step - 1e-5);
  const heights = Array.from({ length: count }, (_, index) => index === count - 1 ? height : (index + 1) * step);
  if (count > 1 && heights.at(-1) - heights.at(-2) < step * 0.4) {
    heights[count - 2] = (heights[count - 2] - step + height) / 2;
  }
  const active = new Set();
  let cursor = 0;
  let previousZ = 0;
  return heights.map((z, index) => {
    const sampleZ = (z + previousZ) / 2 + 1e-8;
    const layerHeight = z - previousZ;
    previousZ = z;
    while (cursor < starts.length && bottom[starts[cursor] / 9] < sampleZ) {
      const point = starts[cursor++];
      if (top[point / 9] > sampleZ) active.add(point);
    }
    for (const point of active) {
      if (top[point / 9] <= sampleZ) active.delete(point);
    }
    const contours = buildContours(data, active, sampleZ);
    if (index % 10 === 0) onProgress(index / count * 0.4);
    return { ...contours, z, layerHeight };
  });
}

function asPoint(x, y, z) {
  return [Math.round(x) / SCALE, Math.round(y) / SCALE, Math.round(z * SCALE) / SCALE];
}

function toLoop(polygon, z) {
  return [...polygon, polygon[0]].map(point => asPoint(point.X, point.Y, z));
}

function hatch(polygons, pitchMm, angle, z, phase = 0.5) {
  const spacing = pitchMm * SCALE;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  let minimumY = Infinity;
  let maximumY = -Infinity;
  const rings = polygons.map(polygon => polygon.map(({ X, Y }) => {
    const y = Y * cosine - X * sine;
    minimumY = Math.min(minimumY, y);
    maximumY = Math.max(maximumY, y);
    return [X * cosine + Y * sine, y];
  }));
  if (!rings.length) return [];
  const lines = [];
  const start = Math.ceil(minimumY / spacing - phase);
  const end = Math.floor(maximumY / spacing - phase);
  for (let row = start; row <= end; row += 1) {
    const y = (row + phase) * spacing;
    const hits = [];
    for (const ring of rings) {
      for (let index = 0, previous = ring.at(-1); index < ring.length; previous = ring[index++]) {
        const current = ring[index];
        if ((previous[1] > y) === (current[1] > y)) continue;
        const ratio = (y - previous[1]) / (current[1] - previous[1]);
        hits.push(previous[0] + ratio * (current[0] - previous[0]));
      }
    }
    hits.sort((a, b) => a - b);
    const segments = [];
    for (let hit = 0; hit + 1 < hits.length; hit += 2) {
      if (hits[hit + 1] - hits[hit] <= 0.2 * SCALE) continue;
      segments.push(hits.slice(hit, hit + 2).map(x => asPoint(x * cosine - y * sine, x * sine + y * cosine, z)));
    }
    if (row % 2 !== 0) {
      segments.reverse();
      for (const points of segments) points.reverse();
    }
    lines.push(...segments);
  }
  return lines;
}

function areaOf(polygons) {
  return polygons.reduce((area, polygon) => area + Clipper.Area(polygon), 0) / (SCALE * SCALE);
}

function solidRegions(interior, layers, index, count, direction) {
  if (!count || !interior.length) return [];
  let occupied = interior;
  for (let step = 1; step <= count && occupied.length; step += 1) {
    const neighbour = layers[index + step * direction];
    occupied = clip(occupied, neighbour?.polygons ?? [], ClipType.ctIntersection);
  }
  return clip(interior, occupied, ClipType.ctDifference);
}

function generateToolpaths(layers, settings, onProgress) {
  const width = settings.nozzleDiameter * 1.1;
  let unsupportedLayers = 0;
  let thinLayers = 0;
  let clippedBrim = false;
  let count = 0;
  const result = layers.map((layer, index) => {
    const { polygons, z, layerHeight } = layer;
    const paths = [];
    const push = (points, type) => {
      count += points.length;
      if (count > MAX_PATH_POINTS) throw new Error('This job exceeds the browser toolpath limit. Slice it with a desktop engine.');
      paths.push({ points, type });
    };
    if (index === 0 && settings.brimWidth > 0) {
      const outside = polygons.filter(Clipper.Orientation);
      const brimLoops = Math.ceil(settings.brimWidth / width);
      for (let loop = brimLoops - 1; loop >= 0; loop -= 1) {
        for (const polygon of offset(outside, (loop + 0.5) * width)) {
          if (polygon.some(({ X, Y }) => X < 0 || Y < 0 || X > MINI_BED_SIZE * SCALE || Y > MINI_BED_SIZE * SCALE)) {
            clippedBrim = true;
          } else {
            push(toLoop(polygon, z), 'perimeter');
          }
        }
      }
    }
    if (index > 0 && polygons.length) {
      const support = offset(layers[index - 1].polygons, Math.max(layerHeight * 1.1, width / 2));
      if (areaOf(clip(polygons, support, ClipType.ctDifference)) > 3) unsupportedLayers += 1;
    }

    let wallPaths = 0;
    for (let wall = settings.wallCount - 1; wall >= 0; wall -= 1) {
      for (const polygon of offset(polygons, -(wall + 0.5) * width)) {
        push(toLoop(polygon, z), 'perimeter');
        wallPaths += 1;
      }
    }
    if (polygons.length > 0 && wallPaths === 0) thinLayers += 1;

    const interior = offset(polygons, -(settings.wallCount + 0.35) * width);
    const bottom = solidRegions(interior, layers, index, settings.bottomLayers, -1);
    const top = solidRegions(interior, layers, index, settings.topLayers, 1);
    const solid = clip([...bottom, ...top], [], ClipType.ctUnion);
    const sparse = clip(interior, solid, ClipType.ctDifference);
    const angle = index % 2 === 0 ? Math.PI / 4 : -Math.PI / 4;
    for (const points of hatch(solid, width, angle, z)) push(points, 'solid');
    if (settings.infillDensity > 0) {
      const fillFraction = settings.infillDensity / 100;
      if (settings.infillDensity === 100 || settings.infillPattern === 'rectilinear') {
        for (const points of hatch(sparse, width / fillFraction, angle, z)) {
          push(points, settings.infillDensity === 100 ? 'solid' : 'infill');
        }
      } else {
        const pitch = 2 * width / fillFraction;
        for (const points of hatch(sparse, pitch, Math.PI / 4, z)) push(points, 'infill');
        for (const points of hatch(sparse, pitch, -Math.PI / 4, z)) push(points, 'infill');
      }
    }
    if (index % 10 === 0) onProgress(0.4 + index / layers.length * 0.4);
    return { paths, z, layerHeight };
  });
  return { layers: result, width, unsupportedLayers, thinLayers, clippedBrim };
}

const axes = point => `X${point[0].toFixed(3)} Y${point[1].toFixed(3)} Z${point[2].toFixed(3)}`;
const length3d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const feature = { perimeter: 'Perimeter', solid: 'Solid infill', infill: 'Internal infill' };

function writeGcode(inputLayers, width, settings, onProgress, name) {
  const safeName = name.replace(/[^\x20-\x7e]/g, ' ').replaceAll(';', '');
  const lines = ['; Browser Slicer - Prusa MINI+', `; model = ${safeName}`, ...miniStart(settings)];
  const stats = { layerCount: 0, printTimeSeconds: 0, filamentMm: 0, extrusionMm: 0, travelMm: 0, totalMoves: 0 };
  const filamentArea = Math.PI * (settings.filamentDiameter / 2) ** 2;
  const output = [];
  let previous;
  for (const [index, layer] of inputLayers.entries()) {
    if (!layer.paths.length) continue;
    stats.layerCount += 1;
    const paths = [];
    const z = Number(layer.z.toFixed(3));
    const beadArea = layer.layerHeight * (width - layer.layerHeight * (1 - Math.PI / 4));
    const extrusionPerMm = beadArea / filamentArea;
    const printSpeed = Math.min(settings.printSpeed, 8 / beadArea);
    lines.push(';LAYER_CHANGE', `;Z:${z}`, `;HEIGHT:${layer.layerHeight.toFixed(3)}`, `M106 S${index === 0 ? 0 : index === 1 ? 128 : 255}`);
    for (const path of layer.paths) {
      path.layer = stats.layerCount;
      const first = path.points[0];
      if (!previous) {
        const approachZ = Math.min(MINI_Z_MAX, first[2] + 2);
        lines.push(`G1 Z${approachZ.toFixed(3)} F720`, `G1 X${first[0].toFixed(3)} Y${first[1].toFixed(3)} F${Math.round(settings.travelSpeed * 60)}`, `G1 Z${first[2].toFixed(3)} F720`);
      } else if (length3d(previous, first) > MIN_DISTANCE) {
        const travelDistance = Math.hypot(previous[0] - first[0], previous[1] - first[1]);
        const retract = travelDistance > 1.5;
        const lift = Math.min(MINI_Z_MAX, Math.max(previous[2], first[2]) + (retract ? 0.2 : 0));
        const travelPoints = [previous];
        if (retract) lines.push('G1 E-3.2 F4200');
        if (lift > previous[2] + 1e-7) {
          lines.push(`G1 Z${lift.toFixed(3)} F720`);
          travelPoints.push([previous[0], previous[1], lift]);
        }
        if (travelDistance > 0) {
          lines.push(`G1 X${first[0].toFixed(3)} Y${first[1].toFixed(3)} F${Math.round(settings.travelSpeed * 60)}`);
          travelPoints.push([first[0], first[1], lift]);
        }
        if (lift > first[2] + 1e-7) {
          lines.push(`G1 Z${first[2].toFixed(3)} F720`);
          travelPoints.push(first);
        }
        if (retract) lines.push('G1 E3.2 F2400');
        stats.travelMm += travelDistance + (lift - previous[2]) + (lift - first[2]);
        stats.totalMoves += travelPoints.length - 1;
        stats.printTimeSeconds += travelDistance / settings.travelSpeed + (2 * lift - previous[2] - first[2]) / 12;
        if (retract) stats.printTimeSeconds += 3.2 / 70 + 3.2 / 40;
        paths.push({ points: travelPoints, type: 'travel', layer: path.layer });
      }
      paths.push(path);
      const speed = index === 0 ? Math.min(printSpeed, 22) : path.type === 'perimeter' ? printSpeed * 0.75 : printSpeed;
      lines.push(`;TYPE:${feature[path.type]}`);
      for (let point = 1; point < path.points.length; point += 1) {
        const from = path.points[point - 1];
        const to = path.points[point];
        const distance = length3d(from, to);
        if (distance < 1 / SCALE) continue;
        const extrusion = extrusionPerMm * distance;
        lines.push(`G1 ${axes(to)} E${extrusion.toFixed(5)} F${Math.round(speed * 60)}`);
        stats.extrusionMm += distance;
        stats.filamentMm += extrusion;
        stats.totalMoves += 1;
        stats.printTimeSeconds += distance / speed;
      }
      previous = path.points.at(-1);
    }
    output.push({ z, paths });
    if (index % 10 === 0) onProgress(0.8 + index / inputLayers.length * 0.2);
  }
  if (!previous) throw new Error('No printable paths were found. Check the model or use a smaller nozzle.');
  lines.push(...miniEnd({ z: previous[2] }));
  return { gcode: lines.join('\n') + '\n', stats, layers: output, paths: output.flatMap(layer => layer.paths) };
}

export function sliceMeshSync(source, input = {}, onProgress = () => {}) {
  const settings = settingsFor(input);
  const mesh = meshFromTriangles(source?.triangles, source?.name);
  const { min, max } = mesh.bounds;
  if (min[0] < -0.0001 || min[1] < -0.0001 || max[0] > MINI_BED_SIZE + 0.0001 || max[1] > MINI_BED_SIZE + 0.0001) {
    throw new Error('The model does not fit on the 180 × 180 mm MINI+ build plate.');
  }
  if (Math.abs(min[2]) > 0.001 || max[2] > MINI_Z_MAX + 0.0001) {
    throw new Error('The model must sit on the build plate and fit within the 180 mm print height.');
  }
  if (max[2] < 0.04) throw new Error('The model is too short to print on the MINI+.');
  onProgress(0);
  const contours = intersectLayers(mesh.triangles, max[2], settings.layerHeight, onProgress);
  const { layers, width, unsupportedLayers, thinLayers, clippedBrim } = generateToolpaths(contours, settings, onProgress);
  const warnings = [];
  if (contours.some(layer => layer.open)) warnings.push('Open mesh contours were skipped. Repair the mesh before printing this job.');
  if (unsupportedLayers) warnings.push(`Potential unsupported overhangs on ${unsupportedLayers} layers. Use OrcaSlicer if this model needs support material.`);
  if (thinLayers) warnings.push(`Features on ${thinLayers} layers are too narrow for the selected nozzle and were skipped.`);
  if (clippedBrim) warnings.push('Brim loops outside the build plate were skipped.');
  const result = writeGcode(layers, width, settings, onProgress, mesh.name);
  onProgress(1);
  return { ...result, warnings };
}
