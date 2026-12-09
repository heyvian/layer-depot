import { MINI_PURGE, miniEnd, miniStart, normalizeMiniStartup } from "./mini-gcode.js";

const MAX_POINTS = 100_000;
const MAX_COLLISION_MARKS = 100;
const EPSILON = 1e-8;
const AXIS_NAMES = ["X", "Y", "Z"];
const BUILD_VOLUME = [180, 180, 180];

const lerp = (a, b, t) => a.map((value, axis) => value + (b[axis] - value) * t);
const distance = (a, b) => Math.hypot(...a.map((value, axis) => b[axis] - value));
const roundCoordinate = value => Number(value.toFixed(4));

function numericOption(options, name, fallback, min, max) {
  const value = Number(options[name] ?? fallback);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}.`);
  }
  return value;
}

function point(value) {
  const coords = value && (Array.isArray(value) ? value : [value.x, value.y, value.z]);
  if (!coords || coords.length !== 3 || !coords.every(Number.isFinite)) {
    throw new Error("Each path point needs three finite X, Y, and Z coordinates in millimeters.");
  }
  return coords.map(roundCoordinate);
}

function pointLike(value) {
  return Array.isArray(value) ? typeof value[0] === "number" : value && "x" in Object(value);
}

function normalizePaths(paths) {
  if (!Array.isArray(paths) || !paths.length) {
    throw new Error("Add at least one path with two distinct XYZ points.");
  }
  let pointCount = 0;
  return paths.map((path, index) => {
    if (!Array.isArray(path)) throw new Error(`Path ${index + 1} needs an array of points.`);
    pointCount += path.length;
    if (pointCount > MAX_POINTS) {
      throw new Error(`A job can contain up to ${MAX_POINTS.toLocaleString()} path points.`);
    }
    const distinct = [];
    for (const coordinate of path) {
      const xyz = point(coordinate);
      if (!distinct.length || distance(xyz, distinct.at(-1)) > EPSILON) distinct.push(xyz);
    }
    if (distinct.length < 2) throw new Error(`Path ${index + 1} needs two distinct XYZ points.`);
    return distinct;
  });
}

function distanceToChord(value, start, end) {
  const delta = end.map((axis, index) => axis - start[index]);
  const squaredLength = delta.reduce((total, axis) => total + axis * axis, 0);
  if (squaredLength < EPSILON) return distance(value, start);
  const projection = value.reduce((total, axis, index) => total + (axis - start[index]) * delta[index], 0);
  return distance(value, lerp(start, end, Math.max(0, Math.min(1, projection / squaredLength))));
}

function flattenCurve(start, control1, control2, end, output, depth = 0) {
  if (output.length >= MAX_POINTS) throw new Error("This curve has too many points.");
  if (Math.max(distanceToChord(control1, start, end), distanceToChord(control2, start, end)) <= 0.05
    && distance(start, end) <= 1) {
    output.push(end);
    return;
  }
  if (depth >= 16) throw new Error("This curve exceeds the supported size or precision.");
  const first = lerp(start, control1, 0.5);
  const middle = lerp(control1, control2, 0.5);
  const last = lerp(control2, end, 0.5);
  const left = lerp(first, middle, 0.5);
  const right = lerp(middle, last, 0.5);
  const center = lerp(left, right, 0.5);
  flattenCurve(start, first, left, center, output, depth + 1);
  flattenCurve(center, right, last, end, output, depth + 1);
}

function decodeJsonPath(path) {
  if (Array.isArray(path)) return path;
  if (Array.isArray(path?.points)) return path.points;
  if (!Array.isArray(path?.segments)) {
    throw new Error("Each JSON path needs points or a start point and curve segments.");
  }
  const vertices = [point(path.start)];
  for (const segment of path.segments) {
    const start = vertices.at(-1);
    const end = point(segment?.to);
    switch (segment.type) {
      case "line":
        vertices.push(end);
        break;
      case "quadratic": {
        const control = point(segment.control);
        flattenCurve(start, lerp(start, control, 2 / 3), lerp(end, control, 2 / 3), end, vertices);
        break;
      }
      case "cubic":
        flattenCurve(start, point(segment.control1), point(segment.control2), end, vertices);
        break;
      default:
        throw new Error("Curve segments must be line, quadratic, or cubic.");
    }
  }
  return vertices;
}

function parseJsonPaths(text) {
  let source;
  try {
    source = JSON.parse(text);
  } catch {
    throw new Error("The path file contains invalid JSON.");
  }
  if (Array.isArray(source?.paths)) return source.paths.map(decodeJsonPath);
  if (!Array.isArray(source)) return [decodeJsonPath(source)];
  return pointLike(source[0]) ? [source] : source.map(decodeJsonPath);
}

function parseCsvPaths(text) {
  const paths = [];
  let current = [];
  let identified = null;
  const byPath = new Map();
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (current.length) paths.push(current);
      current = [];
      continue;
    }
    if (trimmed.startsWith("#")) continue;
    const values = (trimmed.includes(",") ? trimmed.split(",") : trimmed.split(/\s+/))
      .map(value => value.trim());
    if (identified === null) {
      const header = values.join(",").toLowerCase();
      identified = header === "path,x,y,z";
      if (identified || header === "x,y,z") continue;
    }
    const coordinates = identified ? values.slice(1) : values;
    if (coordinates.length !== 3 || coordinates.some(value => !value || !Number.isFinite(Number(value)))) {
      throw new Error(`Line ${index + 1} must specify X, Y, and Z in millimeters.`);
    }
    if (!identified) {
      current.push(coordinates.map(Number));
      continue;
    }
    const label = values[0];
    if (!label) throw new Error(`Line ${index + 1} needs a path identifier.`);
    if (!byPath.has(label)) byPath.set(label, []);
    byPath.get(label).push(coordinates.map(Number));
  }
  if (current.length) paths.push(current);
  return identified ? Array.from(byPath.values()) : paths;
}

export function parsePaths(text, format = "auto") {
  const source = text.trim().replace(/^\uFEFF/, "");
  if (!source) throw new Error("Paste or upload a path file first.");
  const parser = format.toLowerCase();
  if (parser === "json" || (parser === "auto" && (source.startsWith("{") || source.startsWith("[")))) {
    return normalizePaths(parseJsonPaths(source));
  }
  if (parser === "csv" || parser === "auto") return normalizePaths(parseCsvPaths(source));
  throw new Error("Path files must be JSON or CSV.");
}

export function generateWavyPaths(options = {}) {
  const width = numericOption(options, "width", 70, 1, 180);
  const depth = numericOption(options, "depth", 55, 0, 180);
  const centerX = numericOption(options, "centerX", 90, 0, 180);
  const centerY = numericOption(options, "centerY", 90, 0, 180);
  const baseZ = numericOption(options, "baseZ", 0.24, 0.025, 180);
  const amplitude = numericOption(options, "amplitude", 0.04, 0, 40);
  const lateral = numericOption(options, "lateralAmplitude", 2.3, 0, 30);
  const waves = numericOption(options, "waves", 2, 0, 50);
  const rows = Math.round(numericOption(options, "rows", 7, 1, 250));
  const samples = Math.round(numericOption(options, "pointsPerRow", Math.max(81, waves * 20), 2, 2_000));
  if (rows * samples > MAX_POINTS) throw new Error("Use fewer rows or points per row.");
  const paths = [];
  for (let row = 0; row < rows; row++) {
    const path = [];
    const y = rows === 1 ? centerY : centerY - depth / 2 + depth * row / (rows - 1);
    for (let sample = 0; sample < samples; sample++) {
      const t = sample / (samples - 1);
      const phase = 2 * Math.PI * waves * t - row * 0.65;
      path.push([
        centerX - width / 2 + t * width,
        y + lateral * Math.sin(phase),
        baseZ + amplitude * Math.cos(phase),
      ]);
    }
    paths.push(row % 2 === 0 ? path : path.reverse());
  }
  return normalizePaths(paths);
}

export function generateSupportedWavePaths(options = {}) {
  const { layerHeight, lineWidth } = experimentalProfile(options);
  const width = numericOption(options, "width", 28, 2, 175);
  const depth = numericOption(options, "depth", 10, 2, 100);
  const centerX = numericOption(options, "centerX", 90, 0, 180);
  const centerY = numericOption(options, "centerY", 90, 0, 180);
  const baseZ = numericOption(options, "baseZ", layerHeight, Math.max(0.025, layerHeight * 0.6), layerHeight * 1.35);
  const waves = numericOption(options, "waves", 2, 0, 30);
  const layers = Math.round(numericOption(options, "layers", 5, 2, 30));
  const maxAmplitude = 0.18 * (layers - 1) * layerHeight;
  const amplitude = numericOption(options, "amplitude", Math.min(0.08, maxAmplitude), 0, 40);
  if (amplitude > maxAmplitude + EPSILON) {
    throw new Error(`For the selected layer height, reduce the wave height to ${maxAmplitude.toFixed(3)} mm or add coupon layers.`);
  }
  const rasterWidth = width - lineWidth;
  const rasterDepth = depth - lineWidth;
  if (rasterWidth <= 0 || rasterDepth <= 0) throw new Error("The coupon must be wider and deeper than one extrusion.");
  const rows = Math.ceil(rasterDepth / lineWidth) + 1;
  const samples = Math.max(Math.ceil(rasterWidth / 0.85) + 1, Math.ceil(waves * 20) + 1);
  if (layers * rows * samples > MAX_POINTS) throw new Error("Reduce the coupon dimensions or the number of layers.");
  const paths = [];
  const wave = Array.from({ length: samples }, (_, sample) => {
    const t = sample / (samples - 1);
    return [centerX + rasterWidth * (t - 0.5), Math.sin(t * 2 * Math.PI * waves)];
  });
  for (let layer = 0; layer < layers; layer++) {
    const path = [];
    const plane = baseZ + layer * layerHeight;
    const magnitude = amplitude * layer / (layers - 1);
    for (let row = 0; row < rows; row++) {
      const y = centerY + rasterDepth * (row / (rows - 1) - 0.5);
      for (let sample = 0; sample < samples; sample++) {
        const [x, waveZ] = wave[row % 2 === 0 ? sample : samples - sample - 1];
        path.push([x, y, plane + waveZ * magnitude]);
      }
    }
    paths.push(path);
  }
  return normalizePaths(paths);
}

function sectionAtY(vertices, index, rowY) {
  const points = [];
  for (let edge = 0; edge < 3; edge++) {
    const start = index + edge * 3;
    const end = index + ((edge + 1) % 3) * 3;
    const startY = vertices[start + 1];
    const endY = vertices[end + 1];
    const deltaY = endY - startY;
    if (Math.abs(deltaY) < EPSILON) continue;
    const t = (rowY - startY) / deltaY;
    if (t < -EPSILON || t > 1 + EPSILON) continue;
    points.push([
      vertices[start] + (vertices[end] - vertices[start]) * t,
      vertices[start + 2] + (vertices[end + 2] - vertices[start + 2]) * t,
    ]);
  }
  if (points.length < 2) return null;
  points.sort((a, b) => a[0] - b[0]);
  const [startX, startZ] = points[0];
  const [endX, endZ] = points.at(-1);
  if (endX - startX < EPSILON) return null;
  return { startX, endX, startZ, endZ };
}

function rowSections(vertices, minY, maxY, rowCount, spacing) {
  const rows = Array.from({ length: rowCount }, () => []);
  let checks = 0;
  for (let index = 0; index < vertices.length; index += 9) {
    const triangleMinY = Math.min(vertices[index + 1], vertices[index + 4], vertices[index + 7]);
    const triangleMaxY = Math.max(vertices[index + 1], vertices[index + 4], vertices[index + 7]);
    const first = Math.max(0, Math.ceil((triangleMinY - minY) / spacing - EPSILON));
    const last = Math.min(rowCount - 1, Math.floor((triangleMaxY - minY) / spacing + EPSILON));
    checks += Math.max(0, last - first + 1);
    if (checks > 400_000) throw new Error("The surface is too detailed for this row spacing. Use a coarser mesh or spacing.");
    for (let row = first; row <= last; row++) {
      const y = Math.min(maxY, minY + row * spacing);
      const section = sectionAtY(vertices, index, y);
      if (section) rows[row].push(section);
    }
  }
  return rows;
}

function coveredIntervals(sections) {
  const intervals = [];
  for (const { startX, endX } of sections) {
    const previous = intervals.at(-1);
    if (previous && startX <= previous[1] + EPSILON) {
      previous[1] = Math.max(previous[1], endX);
    } else {
      intervals.push([startX, endX]);
    }
  }
  return intervals;
}

/** Generate a conformal skin from the upper envelope of a triangulated mesh. */
export function generateSurfacePaths(mesh, options = {}) {
  const vertices = mesh?.triangles;
  const min = mesh?.bounds?.min;
  const max = mesh?.bounds?.max;
  if (!vertices?.length || !min || !max || vertices.length % 9 !== 0) {
    throw new Error("Load a triangulated model to generate surface paths.");
  }
  const centerX = numericOption(options, "centerX", 90, 0, 180);
  const centerY = numericOption(options, "centerY", 90, 0, 180);
  const baseZ = numericOption(options, "baseZ", 0, 0, 180);
  const offset = numericOption(options, "offset", options.layerHeight ?? 0.24, 0.025, 10);
  const rowSpacing = numericOption(options, "rowSpacing", 0.9, 0.1, 40);
  const sampleDistance = numericOption(options, "sampleDistance", 0.65, 0.1, 4);
  const maxSlope = numericOption(options, "maxSurfaceSlope", 0.6, 0.01, 10);
  const width = max[0] - min[0];
  const depth = max[1] - min[1];
  const height = max[2] - min[2];
  if (!(width > 0 && depth > 0 && height >= 0) || width > 180 || depth > 180 || height + baseZ + offset > 180) {
    throw new Error("The placed mesh and surface offset must fit the MINI+ build volume.");
  }
  const rowCount = Math.max(1, Math.ceil(depth / rowSpacing));
  const spacing = depth / rowCount;
  const firstY = min[1] + spacing / 2;
  const rows = rowSections(vertices, firstY, max[1], rowCount, spacing);
  const shift = [centerX - (min[0] + max[0]) / 2, centerY - (min[1] + max[1]) / 2, baseZ + offset - min[2]];
  const paths = [];
  let samples = 0;
  let comparisons = 0;
  for (const [row, sections] of rows.entries()) {
    sections.sort((a, b) => a.startX - b.startX);
    let active = [];
    let next = 0;
    const rowPaths = [];
    for (const [startX, endX] of coveredIntervals(sections)) {
      let path = [];
      const steps = Math.max(1, Math.ceil((endX - startX) / sampleDistance));
      samples += steps + 1;
      if (samples > MAX_POINTS) throw new Error("Use a coarser row spacing or sample distance.");
      for (let step = 0; step <= steps; step++) {
        const x = startX + (endX - startX) * step / steps;
        while (next < sections.length && sections[next].startX <= x + EPSILON) active.push(sections[next++]);
        active = active.filter(section => section.endX >= x - EPSILON);
        comparisons += active.length;
        if (comparisons > 5_000_000) throw new Error("Use a simpler mesh or a coarser sample distance.");
        let highest = -Infinity;
        for (const section of active) {
          const t = (x - section.startX) / (section.endX - section.startX);
          highest = Math.max(highest, section.startZ + (section.endZ - section.startZ) * t);
        }
        if (!Number.isFinite(highest)) {
          if (path.length > 1) rowPaths.push(path);
          path = [];
          continue;
        }
        const xyz = [x + shift[0], firstY + row * spacing + shift[1], highest + shift[2]];
        const previous = path.at(-1);
        if (previous && Math.abs(xyz[2] - previous[2]) > maxSlope * (xyz[0] - previous[0]) + EPSILON) {
          if (path.length > 1) rowPaths.push(path);
          path = [];
        }
        path.push(xyz);
      }
      if (path.length > 1) rowPaths.push(path);
    }
    if (row % 2) {
      rowPaths.reverse();
      for (const path of rowPaths) path.reverse();
    }
    paths.push(...rowPaths);
  }
  if (!paths.length) throw new Error("No continuous top surface matches the selected slope limit.");
  return normalizePaths(paths);
}

function experimentalProfile(options) {
  const nozzleDiameter = numericOption(options, "nozzleDiameter", 0.4, 0.15, 1.2);
  const lineWidth = numericOption(options, "lineWidth", nozzleDiameter * 1.125, nozzleDiameter * 0.75, nozzleDiameter * 2);
  const layerHeight = numericOption(options, "layerHeight", 0.24, 0.025, 1.2);
  if (layerHeight > lineWidth) throw new Error("Layer height must fit inside the extrusion width.");
  const nozzleClearance = numericOption(options, "nozzleClearance", 0.15, 0, 5);
  const bodyStart = 5.5;
  const bodyHeight = numericOption(options, "bodyHeight", 20, bodyStart + 0.1, 100);
  const bodyRadius = numericOption(options, "bodyRadius", 14, 1, 50);
  const bands = [
    { tool: "Nozzle tip", low: 0.035, high: 0.65, radius: Math.max(0.45, nozzleDiameter / 2 + 0.15) },
    { tool: "Nozzle cone", low: 0.65, high: 2.6, radius: 2.0 },
    { tool: "Nozzle hex", low: 2.6, high: bodyStart, radius: 4.1 },
    { tool: "Print-head body", low: bodyStart, high: bodyHeight, radius: bodyRadius },
  ].map(band => ({
    ...band,
    radius: band.radius + lineWidth / 2 + nozzleClearance,
  }));
  return {
    nozzleDiameter,
    layerHeight,
    lineWidth,
    startup: normalizeMiniStartup(options.startup),
    nozzleTemp: numericOption(options, "nozzleTemp", 215, 170, 280),
    bedTemp: numericOption(options, "bedTemp", 60, 0, 100),
    printSpeed: numericOption(options, "printSpeed", 24, 1, 180),
    travelSpeed: numericOption(options, "travelSpeed", 110, 1, 180),
    maxZSpeed: numericOption(options, "maxZSpeed", 12, 1, 12),
    maxVolumetricSpeed: numericOption(options, "maxVolumetricSpeed", 8, 0.5, 40),
    filamentDiameter: numericOption(options, "filamentDiameter", 1.75, 1, 3.5),
    flowMultiplier: numericOption(options, "flowMultiplier", 1, 0.1, 2),
    retractDistance: numericOption(options, "retractDistance", 1, 0, 8),
    lift: numericOption(options, "lift", 2, 0.2, 15),
    surfaceOverlay: options.surfaceOverlay === true,
    supportedWave: options.source === "supported-wave",
    localBeadDistance: Math.max(0.62, lineWidth * 1.3),
    bands,
    overlap: {
      tool: "Extrusion overlap",
      low: layerHeight * 0.2,
      high: -layerHeight * 0.2,
      extrusionEnvelope: true,
      radius: lineWidth * 0.42,
    },
  };
}

function clipPolygon(polygon, offset, headSlope, depositSlope) {
  const output = [];
  for (let index = 0; index < polygon.length; index++) {
    const first = polygon[index];
    const second = polygon[(index + 1) % polygon.length];
    const firstSide = offset + first[0] * headSlope + first[1] * depositSlope;
    const secondSide = offset + second[0] * headSlope + second[1] * depositSlope;
    if (firstSide >= 0) output.push(first);
    if ((firstSide < 0) !== (secondSide < 0)) {
      output.push(lerp(first, second, firstSide / (firstSide - secondSide)));
    }
  }
  return output;
}

function bandCollision(move, deposit, band, localBeadDistance) {
  // Clip the unit square of positions along the two segments to their simultaneous Z overlap.
  const deltaZ = deposit.from[2] - move.from[2];
  const headZ = move.from[2] - move.to[2];
  const depositZ = deposit.to[2] - deposit.from[2];
  const movingBead = band.extrusionEnvelope ? move.bead : [0, 0];
  const low = deltaZ - band.low + movingBead[0];
  const lowAlongMove = headZ + movingBead[1] - movingBead[0];
  const high = band.high - deltaZ + deposit.bead[0];
  const highAlongDeposit = -depositZ + deposit.bead[1] - deposit.bead[0];
  if (low + Math.max(0, lowAlongMove) + Math.max(0, depositZ) < -EPSILON
    || high + Math.max(0, -headZ) + Math.max(0, highAlongDeposit) < -EPSILON) return null;

  for (let axis = 0; axis < 2; axis++) {
    if (move.min[axis] - deposit.max[axis] > band.radius
      || deposit.min[axis] - move.max[axis] > band.radius) return null;
  }

  const sameChain = move.chain !== null && move.chain === deposit.chain;
  const arcGap = move.arc - deposit.arc - localBeadDistance;
  if (sameChain && arcGap + move.length < -EPSILON) return null;
  const wraps = sameChain && move.pathIndex === deposit.pathIndex && move.loopLength > 0;
  const wrapGap = wraps ? move.loopLength - (move.arc - deposit.arc) - localBeadDistance : 0;
  let polygon = [[0, 0], [1, 0], [1, 1], [0, 1]];
  polygon = clipPolygon(polygon, low, lowAlongMove, depositZ);
  polygon = clipPolygon(polygon, high, -headZ, highAlongDeposit);
  if (sameChain) polygon = clipPolygon(polygon, arcGap, move.length, -deposit.length);
  if (wraps) polygon = clipPolygon(polygon, wrapGap, -move.length, deposit.length);
  if (!polygon.length) return null;

  const [x, y] = move.from.map((value, index) => value - deposit.from[index]);
  const [dx, dy] = move.to.map((value, index) => value - move.from[index]);
  const [ex, ey] = deposit.from.map((value, index) => value - deposit.to[index]);
  const position = ([t, u]) => [x + dx * t + ex * u, y + dy * t + ey * u];

  // The closest radial approach is on an edge of the clipped polygon or an XY crossing inside it.
  const determinant = dx * ey - dy * ex;
  if (Math.abs(determinant) > EPSILON) {
    const t = (ex * y - x * ey) / determinant;
    const u = (x * dy - dx * y) / determinant;
    const overlaps = low + lowAlongMove * t + depositZ * u >= 0 && high - headZ * t + highAlongDeposit * u >= 0;
    const behind = !sameChain || arcGap + move.length * t - deposit.length * u >= 0;
    const beforeSeam = !wraps || wrapGap - move.length * t + deposit.length * u >= 0;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1 && overlaps && behind && beforeSeam) {
      return [t, u];
    }
  }

  let closest = null;
  let nearestSquared = band.radius ** 2;
  for (let index = 0; index < polygon.length; index++) {
    const first = polygon[index];
    const second = polygon[(index + 1) % polygon.length];
    const [px, py] = position(first);
    const [qx, qy] = position(second);
    const vx = qx - px;
    const vy = qy - py;
    const lengthSquared = vx ** 2 + vy ** 2;
    const fraction = lengthSquared > EPSILON ? Math.min(1, Math.max(0, -(px * vx + py * vy) / lengthSquared)) : 0;
    const squared = (px + fraction * vx) ** 2 + (py + fraction * vy) ** 2;
    if (squared < nearestSquared) {
      nearestSquared = squared;
      closest = lerp(first, second, fraction);
    }
  }
  return closest;
}

function measuredMove(from, to, meta) {
  return {
    from, to,
    length: distance(from, to),
    min: from.map((value, axis) => Math.min(value, to[axis])),
    max: from.map((value, axis) => Math.max(value, to[axis])),
    ...meta,
  };
}

function beadHeights(path, previousPath, profile) {
  if (!profile.supportedWave) return path.map(() => profile.layerHeight);
  if (previousPath && path.length !== previousPath.length) {
    throw new Error("Every coupon layer needs matching raster points.");
  }
  return path.map((xyz, index) => {
    const previous = previousPath?.[index] ?? [xyz[0], xyz[1], 0];
    const height = xyz[2] - previous[2];
    if (xyz[0] !== previous[0] || xyz[1] !== previous[1] || height <= 0 || height > profile.lineWidth) {
      throw new Error("Every coupon point needs a corresponding supported layer below it.");
    }
    return height;
  });
}

function movePlan(paths, profile) {
  const moves = [];
  const previewPaths = [];
  let previous = null;
  let printedZ = 0;
  let chain = 0;
  let arc = 0;
  const append = (from, to, metadata) => {
    const move = measuredMove(from, to, { ...metadata, index: moves.length });
    if (move.length > EPSILON) moves.push(move);
    return move.length;
  };

  for (const [pathIndex, path] of paths.entries()) {
    const first = path[0];
    const last = path.at(-1);
    const loopLength = distance(first, last) <= EPSILON
      ? path.slice(1).reduce((length, end, index) => length + distance(path[index], end), 0)
      : 0;
    const heights = beadHeights(path, paths[pathIndex - 1], profile);
    if (previous && distance(first, previous) > EPSILON) {
      const safeZ = Math.min(BUILD_VOLUME[2], Math.max(printedZ, first[2]) + profile.lift);
      const travel = [previous, [previous[0], previous[1], safeZ], [first[0], first[1], safeZ], first];
      for (let index = 1; index < travel.length; index++) {
        append(travel[index - 1], travel[index], { kind: "travel", pathIndex, chain: null, arc: 0 });
      }
      previewPaths.push({ points: travel, type: "travel" });
      chain++;
      arc = 0;
    }
    previewPaths.push({ points: path, type: "experimental" });
    for (let index = 1; index < path.length; index++) {
      arc += append(path[index - 1], path[index], {
        kind: "extrusion", pathIndex, chain, arc, loopLength, bead: [heights[index - 1], heights[index]],
      });
      printedZ = Math.max(printedZ, path[index - 1][2], path[index][2]);
    }
    previous = last;
  }

  if (previous[2] < BUILD_VOLUME[2]) {
    const end = [previous[0], previous[1], Math.min(BUILD_VOLUME[2], previous[2] + 2)];
    append(previous, end, { kind: "shutdown", pathIndex: paths.length - 1, chain: null, arc: 0 });
  }
  return { moves, previewPaths };
}

function locateDeposits(moves, profile) {
  const collisionMoves = [];
  const buckets = new Map();
  const cellSize = 3;
  let cellsVisited = 0;
  const query = (move, radius, startZ, endZ, callback) => {
    const first = [move.min[0] - radius, move.min[1] - radius, startZ].map(value => Math.floor(value / cellSize));
    const last = [move.max[0] + radius, move.max[1] + radius, endZ].map(value => Math.floor(value / cellSize));
    for (let x = first[0]; x <= last[0]; x++) {
      for (let y = first[1]; y <= last[1]; y++) {
        for (let z = first[2]; z <= last[2]; z++) {
          if (++cellsVisited > 8_000_000) {
            throw new Error("This job exceeds the collision check limit. Use simpler paths or smaller print sections.");
          }
          if (callback(`${x},${y},${z}`)) return;
        }
      }
    }
  };

  let examined = 0;
  let insertionCount = 0;
  let printedMin = Infinity;
  let printedMax = -Infinity;
  let greatestBead = 0;
  for (const move of moves) {
    if (collisionMoves.length >= MAX_COLLISION_MARKS) return { collisions: collisionMoves, collisionScanCapped: true };
    const extrusion = move.kind === "extrusion";
    const bands = extrusion ? [profile.overlap, ...profile.bands] : profile.bands;
    const evaluate = (deposit, band) => {
      const parameters = bandCollision(move, deposit, band, profile.localBeadDistance);
      if (!parameters) return false;
      const [t, u] = parameters;
      collisionMoves.push({
        moveIndex: move.index,
        priorMoveIndex: deposit.index,
        pathIndex: move.pathIndex,
        point: lerp(move.from, move.to, t),
        materialPoint: lerp(deposit.from, deposit.to, u),
        kind: extrusion ? "extrusion" : "travel",
        tool: band.tool,
      });
      return true;
    };
    const recorded = collisionMoves.length;
    for (const band of bands) {
      if (extrusion && evaluate(move, band)) break;
      const movingDepth = band.extrusionEnvelope ? Math.max(...move.bead) : 0;
      const firstZ = move.min[2] + band.low - movingDepth;
      const lastZ = move.max[2] + band.high + greatestBead;
      if (firstZ > printedMax || lastZ < printedMin) continue;
      const seen = new Set();
      query(move, band.radius, Math.max(firstZ, printedMin), Math.min(lastZ, printedMax), key => {
        for (const deposit of buckets.get(key) ?? []) {
          if (seen.has(deposit.index)) continue;
          seen.add(deposit.index);
          if (deposit.max[2] < firstZ || deposit.min[2] > lastZ) continue;
          if (++examined > 2_000_000) {
            throw new Error("This job exceeds the collision check limit. Use simpler paths or smaller print sections.");
          }
          if (evaluate(deposit, band)) return true;
        }
        return false;
      });
      if (collisionMoves.length > recorded) break;
    }
    if (extrusion) {
      printedMin = Math.min(printedMin, move.min[2]);
      printedMax = Math.max(printedMax, move.max[2]);
      greatestBead = Math.max(greatestBead, ...move.bead);
      query(move, 0, move.min[2], move.max[2], key => {
        if (++insertionCount > 100_000) {
          throw new Error("This job exceeds the collision index limit. Use simpler paths or smaller print sections.");
        }
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(move);
        return false;
      });
    }
  }
  return { collisions: collisionMoves, collisionScanCapped: false };
}

function pathBounds(paths, lineWidth) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  paths.forEach((path, index) => {
    for (const xyz of path) {
      xyz.forEach((value, axis) => {
        min[axis] = Math.min(min[axis], value);
        max[axis] = Math.max(max[axis], value);
        const margin = axis === 2 ? 0 : lineWidth / 2;
        const lower = axis === 2 ? 0.025 : margin;
        const upper = BUILD_VOLUME[axis] - margin;
        if (value < lower || value > upper) {
          throw new Error(`Path ${index + 1} exceeds the MINI+ printable range on ${AXIS_NAMES[axis]} (${lower.toFixed(3)}–${upper.toFixed(3)} mm).`);
        }
      });
    }
  });
  return { min, max };
}

function checkPurgeClearance(bounds, profile) {
  if (!profile.startup.purgeLine) return;
  const { endX, startX, y, z, radius } = MINI_PURGE;
  const toolRadius = Math.max(profile.lineWidth / 2, ...profile.bands
    .filter(band => bounds.min[2] + band.low <= z)
    .map(band => band.radius - profile.lineWidth / 2));
  const reach = radius + toolRadius;
  if (bounds.max[0] >= endX - reach && bounds.min[0] <= startX + reach && bounds.min[1] <= y + reach) {
    throw new Error(`The paths enter the front-edge purge clearance (Y ${(y + reach).toFixed(2)} mm). Move the paths back or turn off the purge line.`);
  }
}

function kinematics(move, profile) {
  const dz = Math.abs(move.to[2] - move.from[2]);
  const verticalLimit = dz > EPSILON ? (profile.maxZSpeed * move.length) / dz : Infinity;
  if (move.kind !== "extrusion") return { speed: Math.min(profile.travelSpeed, verticalLimit), filament: 0 };
  const [from, to] = move.bead;
  const averageHeight = (from + to) / 2;
  const meanSquareHeight = (from ** 2 + from * to + to ** 2) / 3;
  const shape = Math.PI / 4 - 1;
  const beadArea = profile.lineWidth * averageHeight + shape * meanSquareHeight;
  const peak = Math.max(from, to);
  const peakArea = profile.lineWidth * peak + shape * peak ** 2;
  const filamentArea = Math.PI * (profile.filamentDiameter / 2) ** 2;
  const flowArea = beadArea * profile.flowMultiplier;
  const flowLimit = profile.maxVolumetricSpeed / (peakArea * profile.flowMultiplier);
  return {
    speed: Math.min(profile.printSpeed, flowLimit, verticalLimit),
    filament: move.length * flowArea / filamentArea,
  };
}

export function analyzePaths(input, options = {}) {
  const profile = experimentalProfile(options);
  const paths = normalizePaths(input);
  const bounds = pathBounds(paths, profile.lineWidth);
  checkPurgeClearance(bounds, profile);
  const { moves, previewPaths } = movePlan(paths, profile);
  const { collisions, collisionScanCapped } = locateDeposits(moves, profile);
  const warnings = [];
  const stats = {
    pathCount: paths.length, collisionCount: collisions.length, collisionScanCapped,
    filamentMm: 0, timeSeconds: 0, distanceMm: 0,
  };
  for (const move of moves) {
    Object.assign(move, kinematics(move, profile));
    stats.filamentMm += move.filament;
    stats.timeSeconds += move.length / move.speed;
    if (move.kind === "extrusion") stats.distanceMm += move.length;
  }
  if (profile.surfaceOverlay) {
    warnings.push("This surface skin requires a matching, supported substrate and a separate alignment and homing workflow.");
  } else if (paths[0][0][2] > profile.layerHeight + 0.2) {
    warnings.push("The first path starts above the bed. Make sure it has a matching substrate.");
  }
  if (bounds.min[2] < profile.layerHeight * 0.55) {
    warnings.push("Some points are close to the bed for the selected layer height. Check first-layer clearance.");
  }
  if (collisions.length) {
    warnings.push("Adjust the flagged paths or verify the toolhead dimensions before printing.");
    if (collisionScanCapped) warnings.push(`The collision check stopped after flagging ${MAX_COLLISION_MARKS} moves.`);
  }
  return { paths, moves, previewPaths, warnings, stats, collisions, bounds, profile };
}

function moveCommand(to, speed, filament = 0) {
  const xyz = to.map((value, axis) => AXIS_NAMES[axis] + roundCoordinate(value)).join(" ");
  const e = filament > 0 ? ` E${filament.toFixed(8)}` : "";
  return `G1 ${xyz}${e} F${Math.max(1, Math.floor(speed * 60))}`;
}

export function buildExperimentalGcode(paths, options = {}) {
  const result = analyzePaths(paths, options);
  if (result.collisions.length || result.profile.surfaceOverlay) return { ...result, gcode: "" };

  const { profile, moves } = result;
  const first = result.paths[0][0];
  const last = result.paths.at(-1).at(-1);
  const purgeClearance = profile.startup.purgeLine ? MINI_PURGE.clearanceZ : 0;
  const startZ = Math.min(BUILD_VOLUME[2], Math.max(first[2] + profile.lift, purgeClearance));
  const commands = [
    "; Layerform experimental XYZ toolpaths for Original Prusa MINI+",
    "; Tool envelope is approximate. Check paths and first-layer clearance at the printer.",
    ...miniStart({ ...profile, zSpeed: profile.maxZSpeed }),
    `G1 Z${roundCoordinate(startZ)} F${Math.floor(profile.maxZSpeed * 60)}`,
    moveCommand([first[0], first[1], startZ], profile.travelSpeed),
    moveCommand(first, profile.maxZSpeed),
  ];
  let retracted = false;
  for (const move of moves) {
    if (move.kind === "shutdown") continue;
    const travel = move.kind === "travel";
    if (profile.retractDistance > 0 && travel !== retracted) {
      commands.push(`G1 E${travel ? "-" : ""}${profile.retractDistance} F1500`);
      retracted = travel;
    }
    commands.push(moveCommand(move.to, move.speed, move.filament));
  }
  commands.push(...miniEnd({ z: last[2], zSpeed: profile.maxZSpeed }));
  return { ...result, gcode: commands.join("\n") + "\n" };
}

export function planExperimental({ mesh, settings = {} } = {}) {
  const { source = "wave" } = settings;
  let paths;
  switch (source) {
    case "wave":
      paths = generateWavyPaths(settings);
      break;
    case "supported-wave":
      paths = generateSupportedWavePaths(settings);
      break;
    case "surface":
      paths = generateSurfacePaths(mesh, settings);
      break;
    case "import":
      paths = parsePaths(settings.points ?? "");
      break;
    default:
      throw new Error("Choose a Path Lab source.");
  }
  const result = buildExperimentalGcode(paths, { ...settings, surfaceOverlay: source === "surface" });
  const { gcode, previewPaths, stats, warnings, collisions, bounds } = result;
  return { gcode, previewPaths, stats, warnings, collisions, bounds };
}

export async function planExperimentalAsync({ mesh, settings } = {}, { signal } = {}) {
  signal?.throwIfAborted();
  const input = { mesh: settings?.source === "surface" ? mesh : undefined, settings };
  if (typeof Worker === "undefined") return planExperimental(input);

  const worker = new Worker(new URL("./experimental-worker.js", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    const finish = (callback, value) => {
      worker.terminate();
      signal?.removeEventListener("abort", abort);
      callback(value);
    };
    const abort = () => finish(reject, signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.error) finish(reject, new Error(data.error));
      else finish(resolve, data.result);
    };
    worker.onerror = event => finish(reject, new Error(event.message || "The Path Lab worker could not start."));
    worker.onmessageerror = () => finish(reject, new Error("The Path Lab worker returned an invalid result."));
    try {
      worker.postMessage(input);
    } catch (error) {
      finish(reject, error);
    }
  });
}
