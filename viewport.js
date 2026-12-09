const BED_SIZE = 180;
const BED_THICKNESS = 1.7;
const ISO_YAW = -0.61;
const ISO_ELEVATION = 0.67;
const MAX_MESH_FACES = 60_000;

const materials = {
  perimeter: ['#ca633c', '#df7545', '#ea8151', '#f88f59', '#fb9c68'],
  infill: ['#e47643', '#ed8251', '#f18a56'],
  solid: ['#ef935f', '#f79c66', '#ffa972'],
  experimental: ['#7655c4', '#8c6bd5', '#a083e3', '#b198ec'],
  travel: ['#5e9cb6'],
};

const finitePoint = (point) => {
  const coordinates = Array.isArray(point) || ArrayBuffer.isView(point)
    ? [point[0], point[1], point[2]]
    : [point?.x, point?.y, point?.z];
  return coordinates.every(Number.isFinite) ? coordinates : null;
};

function newBounds() {
  return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}

function includePoint(bounds, point) {
  for (let axis = 0; axis < 3; axis++) {
    bounds.min[axis] = Math.min(bounds.min[axis], point[axis]);
    bounds.max[axis] = Math.max(bounds.max[axis], point[axis]);
  }
}

function boundsCorners(bounds) {
  const { min, max } = bounds;
  if (min?.length !== 3 || max?.length !== 3) return [];
  if (!min.every(Number.isFinite) || !max.every(Number.isFinite)) return [];
  return [
    [min[0], min[1], min[2]], [max[0], min[1], min[2]], [max[0], max[1], min[2]], [min[0], max[1], min[2]],
    [min[0], min[1], max[2]], [max[0], min[1], max[2]], [max[0], max[1], max[2]], [min[0], max[1], max[2]],
  ];
}

function bedCorners(z = 0) {
  return [[0, 0, z], [BED_SIZE, 0, z], [BED_SIZE, BED_SIZE, z], [0, BED_SIZE, z]];
}

function polygon(context, points) {
  context.beginPath();
  context.moveTo(points[0][0], points[0][1]);
  for (let index = 1; index < points.length; index++) {
    context.lineTo(points[index][0], points[index][1]);
  }
  context.closePath();
}

function paintLine(context, start, end) {
  context.moveTo(start[0], start[1]);
  context.lineTo(end[0], end[1]);
}

function layerFor(path, mappedLayers) {
  return mappedLayers.get(path) ?? (Number.isInteger(path.layer) && path.layer > 0 ? path.layer : null);
}

function normalizeToolpaths(paths, layers) {
  const mappedLayers = new Map();
  if (Array.isArray(layers)) {
    layers.forEach((layer, index) => {
      for (const path of layer?.paths ?? []) mappedLayers.set(path, index + 1);
    });
  }

  const allBounds = newBounds();
  const printBounds = newBounds();
  const normalized = [];
  const heights = new Set();
  for (const path of paths ?? []) {
    const points = Array.from(path.points ?? [], finitePoint);
    if (points.length < 2) continue;
    const type = Object.hasOwn(materials, path.type) ? path.type : 'perimeter';
    const layer = layerFor(path, mappedLayers);
    let z = Infinity;
    let validPoints = 0;
    for (const point of points) {
      if (!point) continue;
      validPoints++;
      includePoint(allBounds, point);
      if (type !== 'travel') includePoint(printBounds, point);
      z = Math.min(z, point[2]);
    }
    if (validPoints < 2) continue;
    const height = Math.round(z * 10_000) / 10_000;
    if (layer === null && type !== 'travel') heights.add(height);
    normalized.push({
      points, type, layer, height,
      width: Number.isFinite(path.width) && path.width > 0 ? path.width : type === 'experimental' ? 0.52 : 0.46,
    });
  }

  const sortedHeights = [...heights].sort((a, b) => a - b);
  const heightLayers = new Map(sortedHeights.map((height, index) => [height, index + 1]));
  let layerCount = Array.isArray(layers) ? layers.length : Number.isInteger(layers) ? layers : 0;
  for (const path of normalized) {
    path.layer ??= heightLayers.get(path.height) ?? 1;
    layerCount = Math.max(layerCount, path.layer);
  }
  return { paths: normalized, bounds: Number.isFinite(printBounds.min[0]) ? printBounds : allBounds, layerCount };
}

function normalizeFaces(mesh) {
  const source = mesh?.triangles ?? [];
  const flat = ArrayBuffer.isView(source) || typeof source[0] === 'number';
  const count = flat ? Math.floor(source.length / 9) : source.length;
  const step = Math.max(1, Math.ceil(count / MAX_MESH_FACES));
  const bounds = newBounds();
  const faces = [];

  for (let index = 0; index < count; index += step) {
    const start = index * 9;
    const face = flat
      ? [0, 3, 6].map((offset) => finitePoint([source[start + offset], source[start + offset + 1], source[start + offset + 2]]))
      : Array.from(source[index], finitePoint);
    if (face.length !== 3 || face.some((point) => !point)) continue;

    const [first, second, third] = face;
    const edgeA = second.map((coordinate, axis) => coordinate - first[axis]);
    const edgeB = third.map((coordinate, axis) => coordinate - first[axis]);
    const normal = [
      edgeA[1] * edgeB[2] - edgeA[2] * edgeB[1],
      edgeA[2] * edgeB[0] - edgeA[0] * edgeB[2],
      edgeA[0] * edgeB[1] - edgeA[1] * edgeB[0],
    ];
    const length = Math.hypot(...normal);
    if (length < 1e-10) continue;
    const directions = normal.map((value) => value / length);
    faces.push({ face, directions });
    for (const point of face) includePoint(bounds, point);
  }
  if (boundsCorners(mesh?.bounds ?? bounds).length) return { faces, bounds: mesh?.bounds ?? bounds };
  return { faces, bounds };
}

export class ToolpathViewport {
  constructor(canvas) {
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
    this.paths = [];
    this.faces = [];
    this.markers = [];
    this.bounds = newBounds();
    this.layerCount = 0;
    this.layer = 0;
    this.visibility = new Map(Object.keys(materials).map((type) => [type, type !== 'travel']));
    this.yaw = ISO_YAW;
    this.elevation = ISO_ELEVATION;
    this.view = 'iso';
    this.zoomFactor = 1;
    this.pan = [0, 0];
    this.pointers = new Map();
    this.frame = null;
    this.handlers = {
      pointerdown: (event) => this.startDrag(event),
      pointermove: (event) => this.drag(event),
      pointerup: (event) => this.finishDrag(event),
      pointercancel: (event) => this.finishDrag(event),
      lostpointercapture: (event) => this.finishDrag(event),
      contextmenu: (event) => event.preventDefault(),
      wheel: (event) => {
        event.preventDefault();
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
        const delta = Math.max(-200, Math.min(200, event.deltaY * unit));
        this.zoom(Math.exp(-delta * 0.002));
      },
    };
    for (const [type, listener] of Object.entries(this.handlers)) {
      canvas.addEventListener(type, listener, { passive: false });
    }
    this.resizeObserver = new ResizeObserver(() => this.invalidate());
    this.resizeObserver.observe(canvas);
    this.invalidate();
  }

  setToolpaths(paths, { layers, fit = true, markers = [] } = {}) {
    const normalized = normalizeToolpaths(paths, layers);
    this.paths = normalized.paths;
    this.faces = [];
    this.markers = markers.map(({ point, layer }) => ({ point: finitePoint(point), layer }))
      .filter((marker) => marker.point);
    this.bounds = normalized.bounds;
    this.layerCount = normalized.layerCount;
    this.layer = this.layerCount;
    if (fit) this.fit();
    else this.invalidate();
  }

  setMesh(mesh, { fit = true } = {}) {
    const normalized = normalizeFaces(mesh);
    this.faces = normalized.faces;
    this.paths = [];
    this.markers = [];
    this.bounds = normalized.bounds;
    this.layerCount = 0;
    this.layer = 0;
    if (fit) this.fit();
    else this.invalidate();
  }

  clear() {
    this.setToolpaths([]);
  }

  setLayer(layer) {
    if (!Number.isFinite(Number(layer))) return;
    this.layer = Math.min(this.layerCount, Math.max(0, Math.round(Number(layer))));
    this.invalidate();
  }

  setVisibility(type, visible) {
    if (!this.visibility.has(type)) return;
    this.visibility.set(type, Boolean(visible));
    this.invalidate();
  }

  setView(view) {
    this.view = view === 'top' ? 'top' : 'iso';
    this.yaw = this.view === 'top' ? 0 : ISO_YAW;
    this.elevation = this.view === 'top' ? Math.PI / 2 : ISO_ELEVATION;
    this.fit();
  }

  zoom(factor) {
    if (!Number.isFinite(factor) || factor <= 0) return;
    this.zoomFactor = Math.max(0.3, Math.min(14, this.zoomFactor * factor));
    this.invalidate();
  }

  reset() {
    this.setView('iso');
  }

  fit() {
    this.zoomFactor = 1;
    this.pan = [0, 0];
    this.invalidate();
  }

  destroy() {
    this.resizeObserver.disconnect();
    cancelAnimationFrame(this.frame);
    this.frame = null;
    for (const [type, listener] of Object.entries(this.handlers)) {
      this.canvas.removeEventListener(type, listener);
    }
  }

  startDrag(event) {
    if (event.button > 2) return;
    event.preventDefault();
    this.canvas.setPointerCapture(event.pointerId);
    this.pointers.set(event.pointerId, [event.clientX, event.clientY, event.button]);
    this.canvas.style.cursor = 'grabbing';
  }

  drag(event) {
    const previous = this.pointers.get(event.pointerId);
    if (!previous) return;
    const [previousX, previousY, button] = previous;
    const dx = event.clientX - previousX;
    const dy = event.clientY - previousY;
    const otherFinger = [...this.pointers.entries()].find(([id]) => id !== event.pointerId)?.[1];
    this.pointers.set(event.pointerId, [event.clientX, event.clientY, button]);
    if (otherFinger) {
      const [secondX, secondY] = otherFinger;
      const previousDistance = Math.hypot(previousX - secondX, previousY - secondY);
      const nextDistance = Math.hypot(event.clientX - secondX, event.clientY - secondY);
      if (previousDistance > 4) this.zoom(nextDistance / previousDistance);
      this.pan[0] += dx / 2;
      this.pan[1] += dy / 2;
    } else if (button !== 0 || event.shiftKey || event.altKey || this.view === 'top') {
      this.pan[0] += dx;
      this.pan[1] += dy;
    } else {
      this.yaw += dx * 0.009;
      this.elevation = Math.min(Math.PI / 2, Math.max(0.13, this.elevation + dy * 0.007));
    }
    this.invalidate();
  }

  finishDrag(event) {
    this.pointers.delete(event.pointerId);
    if (!this.pointers.size) this.canvas.style.removeProperty('cursor');
  }

  invalidate() {
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.draw();
    });
  }

  projection(width, height) {
    const cosYaw = Math.cos(this.yaw);
    const sinYaw = Math.sin(this.yaw);
    const cosElevation = Math.cos(this.elevation);
    const sinElevation = Math.sin(this.elevation);
    const raw = ([x, y, z]) => {
      const horizontal = x * cosYaw + y * sinYaw;
      const forward = x * sinYaw - y * cosYaw;
      return [horizontal, forward * sinElevation - z * cosElevation, forward * cosElevation + z * sinElevation];
    };

    const extents = newBounds();
    for (const corner of [...bedCorners(), ...boundsCorners(this.bounds)]) includePoint(extents, raw(corner));

    const innerWidth = width * (width > 440 ? 0.79 : 0.84);
    const innerHeight = height * (this.view === 'top' ? 0.74 : 0.67);
    const fitScale = Math.min(
      innerWidth / (extents.max[0] - extents.min[0]),
      innerHeight / (extents.max[1] - extents.min[1]),
    );

    const scale = fitScale * this.zoomFactor;
    const offsetX = width / 2 + this.pan[0] - (extents.max[0] + extents.min[0]) * scale / 2;
    const offsetY = height * 0.52 + this.pan[1] - (extents.max[1] + extents.min[1]) * scale / 2;
    const project = (point) => {
      const [x, y, depth] = raw(point);
      return [x * scale + offsetX, y * scale + offsetY, depth];
    };
    return { project, scale };
  }

  drawBed(project, scale) {
    const context = this.context;
    const top = bedCorners().map(project);
    const bottom = bedCorners(-BED_THICKNESS).map(project);

    polygon(context, bottom);
    context.shadowColor = '#59441925';
    context.shadowBlur = 18;
    context.shadowOffsetY = 9;
    context.fillStyle = '#e9e5dc';
    context.fill();
    context.shadowColor = 'transparent';
    context.shadowBlur = 0;
    context.shadowOffsetY = 0;

    const sideDepths = top.map((point, index) => [index, point[2] + top[(index + 1) % top.length][2]]);
    sideDepths.sort((first, second) => first[1] - second[1]);
    sideDepths.forEach(([index], rank) => {
      const next = (index + 1) % top.length;
      polygon(context, [top[index], top[next], bottom[next], bottom[index]]);
      context.fillStyle = rank === 3 ? '#d5cfc4' : '#e0dacf';
      context.fill();
    });

    polygon(context, top);
    context.fillStyle = '#faf9f6';
    context.fill();

    for (const strong of [false, true]) {
      context.beginPath();
      for (let position = 10; position < BED_SIZE; position += 10) {
        if ((position % 30 === 0) !== strong) continue;
        paintLine(context, project([position, 0, 0]), project([position, BED_SIZE, 0]));
        paintLine(context, project([0, position, 0]), project([BED_SIZE, position, 0]));
      }
      context.strokeStyle = strong ? '#dedad1' : '#ebe8e1';
      context.lineWidth = strong ? 0.85 : 0.6;
      context.stroke();
    }

    polygon(context, top);
    context.strokeStyle = '#cdc7bb';
    context.lineWidth = 1.05;
    context.stroke();

    if (this.view === 'top' || scale < 1.1) return;
    context.font = '9px "IBM Plex Mono", ui-monospace, SFMono-Regular, Consolas, monospace';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillStyle = '#8c8579';
    for (let position = 30; position < BED_SIZE; position += 30) {
      const [xLabel, xLabelY] = project([position, 0, -BED_THICKNESS]);
      const [yLabelX, yLabel] = project([0, position, -BED_THICKNESS]);
      context.fillText(position, xLabel, xLabelY + 10);
      if (this.yaw <= 0 && this.yaw > -Math.PI / 2) {
        context.fillText(position, yLabelX - 13, yLabel + 5);
      }
    }
  }

  drawMesh(project) {
    const context = this.context;
    const triangles = this.faces.map(({ face, directions }) => {
      const projected = face.map(project);
      const depth = projected[0][2] + projected[1][2] + projected[2][2];
      return { projected, directions, depth };
    });
    triangles.sort((first, second) => first.depth - second.depth);
    context.lineJoin = 'round';
    context.lineWidth = 0.55;
    const hues = ['#b85839', '#cc6844', '#df7851', '#ed885b', '#f59768', '#f9a779', '#ffba8e'];
    for (const { projected, directions: [x, y, z] } of triangles) {
      const light = Math.abs(x * 0.45 - y * 0.28 + z * 0.84);
      const color = hues[Math.min(hues.length - 1, Math.floor(light * hues.length))];
      polygon(context, projected);
      context.fillStyle = color;
      context.strokeStyle = color;
      context.fill();
      context.stroke();
    }
  }

  drawToolpaths(project, scale) {
    const context = this.context;
    const groups = new Map();
    for (const { layer, points, type, width } of this.paths) {
      if (layer > this.layer || !this.visibility.get(type)) continue;
      const palette = materials[type];
      const lineWidth = Math.round(Math.max(0.58, scale * width) * 4) / 4;
      const styleKeys = palette.map((_, shade) => `${type}:${shade}:${lineWidth}`);
      let previous = points[0] ? project(points[0]) : null;
      for (let index = 1; index < points.length; index++) {
        const current = points[index] ? project(points[index]) : null;
        if (!current || !previous) {
          previous = current;
          continue;
        }
        const screenX = current[0] - previous[0];
        const screenY = current[1] - previous[1];
        if (screenX === 0 && screenY === 0) {
          previous = current;
          continue;
        }
        const travel = type === 'travel';
        const depthChange = current[2] - previous[2];
        const angle = Math.abs(screenX) / Math.hypot(screenX, screenY);
        const shade = Math.round(angle * (palette.length - 1));
        const styleKey = styleKeys[shade];
        const parts = travel ? 1 : Math.min(16, Math.max(1, Math.ceil(Math.abs(depthChange) * 0.6)));
        for (let part = 0; part < parts; part++) {
          const from = part / parts;
          const to = (part + 1) / parts;
          const midpointDepth = previous[2] + depthChange * (from + to) / 2;
          const bucket = travel ? Infinity : Math.round(midpointDepth * 1.3);
          let depthGroup = groups.get(bucket);
          if (!depthGroup) {
            depthGroup = new Map();
            groups.set(bucket, depthGroup);
          }
          let stroke = depthGroup.get(styleKey);
          if (!stroke) {
            stroke = { path: new Path2D(), color: palette[shade], width: lineWidth, travel };
            depthGroup.set(styleKey, stroke);
          }
          stroke.path.moveTo(previous[0] + from * screenX, previous[1] + from * screenY);
          stroke.path.lineTo(previous[0] + to * screenX, previous[1] + to * screenY);
        }
        previous = current;
      }
    }

    context.lineCap = 'round';
    context.lineJoin = 'round';
    const ordered = [...groups.keys()].sort((first, second) => first - second);
    for (const depth of ordered) {
      for (const { path, color, width, travel } of groups.get(depth).values()) {
        context.strokeStyle = color;
        context.lineWidth = travel ? 0.8 : width;
        context.globalAlpha = travel ? 0.68 : 1;
        context.setLineDash(travel ? [3, 3] : []);
        context.stroke(path);
      }
    }
    context.globalAlpha = 1;
    context.setLineDash([]);
  }

  drawMarkers(project) {
    const context = this.context;
    const occupied = new Set();
    const visible = this.markers.filter(({ layer }) => layer == null || layer <= this.layer);
    const points = visible.map(({ point }) => project(point)).sort((a, b) => b[2] - a[2]);
    for (const [x, y] of points) {
      const key = `${Math.round(x / 14)}:${Math.round(y / 14)}`;
      if (occupied.has(key)) continue;
      occupied.add(key);
      context.beginPath();
      context.arc(x, y, 6, 0, Math.PI * 2);
      context.fillStyle = '#b94741';
      context.fill();
      context.strokeStyle = '#fff7f1';
      context.lineWidth = 1.25;
      context.stroke();
      context.beginPath();
      context.moveTo(x - 2, y - 2);
      context.lineTo(x + 2, y + 2);
      context.moveTo(x + 2, y - 2);
      context.lineTo(x - 2, y + 2);
      context.stroke();
    }
  }

  draw() {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!width || !height) return;
    const resolution = Math.min(2, window.devicePixelRatio || 1);
    const renderWidth = Math.round(width * resolution);
    const renderHeight = Math.round(height * resolution);
    if (this.canvas.width !== renderWidth) this.canvas.width = renderWidth;
    if (this.canvas.height !== renderHeight) this.canvas.height = renderHeight;

    const context = this.context;
    context.setTransform(resolution, 0, 0, resolution, 0, 0);
    context.clearRect(0, 0, width, height);
    context.fillStyle = '#f6f5f1';
    context.fillRect(0, 0, width, height);

    const { project, scale } = this.projection(width, height);
    this.drawBed(project, scale);
    if (this.paths.length) this.drawToolpaths(project, scale);
    else if (this.faces.length) this.drawMesh(project);
    if (this.layer && this.markers.length) this.drawMarkers(project);
  }
}
