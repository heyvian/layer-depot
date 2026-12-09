import test from 'node:test';
import assert from 'node:assert/strict';
import { createSampleMesh, meshFromTriangles, meshToStl, parseMesh, sliceMesh } from '../slicer.js';
import { miniEnd, miniStart } from '../mini-gcode.js';

function cuboid(x, y, z, side, height) {
  const p = [
    [x, y, z], [x + side, y, z], [x + side, y + side, z], [x, y + side, z],
    [x, y, z + height], [x + side, y, z + height], [x + side, y + side, z + height], [x, y + side, z + height],
  ];
  return [
    [0, 3, 2, 1], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7], [4, 5, 6, 7],
  ].flatMap(([a, b, c, d]) => [p[a], p[b], p[c], p[a], p[c], p[d]].flat());
}

test('binary STL round trips and mesh imports move to the MINI build plate', async () => {
  const mesh = meshFromTriangles(cuboid(-25, 35, 20, 10, 4), 'Model.stl');
  const buffer = meshToStl(mesh);
  assert.equal(buffer.byteLength, 684);
  assert.equal(new DataView(buffer).getFloat32(92, true), -1);
  const model = await parseMesh(new File([buffer], mesh.name));
  assert.deepEqual(model.bounds, { min: [85, 85, 0], max: [95, 95, 4] });

  const fixed = await parseMesh(new File([buffer], mesh.name), { autoCenter: false });
  assert.deepEqual(fixed.bounds, { min: [-25, 35, 0], max: [-15, 45, 4] });

  // Binary STL can legally have a header that starts with "solid".
  new Uint8Array(buffer, 0, 5).set(new TextEncoder().encode('solid'));
  assert.equal((await parseMesh(new File([buffer], 'solid-binary.stl'))).triangles.length, 108);
});

test('ASCII STL and concave OBJ faces parse into triangles', async () => {
  const raw = cuboid(0, 0, 0, 10, 2);
  const facets = [];
  for (let index = 0; index < raw.length; index += 9) {
    const points = [0, 3, 6].map(offset => 'vertex ' + raw.slice(index + offset, index + offset + 3).join(' '));
    facets.push('facet normal 0 0 0\nouter loop\n' + points.join('\n') + '\nendloop\nendfacet');
  }
  const stl = 'solid cube\n' + facets.join('\n') + '\nendsolid cube\n';
  const asciiMesh = await parseMesh(new File([stl], 'ascii.stl'));
  assert.equal(asciiMesh.triangles.length, raw.length);

  const obj = [
    'v 0 0 0', 'v 10 0 0', 'v 10 10 1', 'v 5 4 1', 'v 0 10 1',
    'f -5/-5 -4/-4 -3/-3 -2/-2 -1/-1',
  ].join('\n');
  const objMesh = await parseMesh(new File([obj], 'concave.obj'));
  assert.equal(objMesh.triangles.length, 27);
  assert.deepEqual(objMesh.bounds, { min: [85, 85, 0], max: [95, 95, 1] });
});

test('slices walls, bottom, sparse infill and top into bounded relative-extrusion G-code', async () => {
  const mesh = meshFromTriangles(cuboid(70, 70, 0, 20, 2), 'Cube.stl');
  const progress = [];
  const result = await sliceMesh(mesh, {
    layerHeight: 0.2, wallCount: 2, topLayers: 2, bottomLayers: 2, infillDensity: 20,
  }, { onProgress: value => progress.push(value) });
  assert.equal(result.stats.layerCount, 10);
  assert.ok(result.stats.filamentMm > 0);
  assert.ok(result.stats.printTimeSeconds > 0);
  assert.equal(result.warnings.length, 0);
  assert.equal(progress[0], 0);
  assert.equal(progress.at(-1), 1);
  assert.equal(result.paths.find(path => path.type === 'perimeter').layer, 1);
  assert.equal(result.layers.filter(layer => layer.paths.some(path => path.type === 'solid')).length, 4);
  assert.equal(result.layers.filter(layer => layer.paths.some(path => path.type === 'infill')).length, 6);
  assert.ok(result.paths.every(path => path.points.every(([x, y, z]) => [x, y, z].every(value => value >= 0 && value <= 180))));
  assert.match(result.gcode, /M862\.3 P "MINI"\nM862\.1 P0\.4/);
  assert.match(result.gcode, /M83\n[\s\S]*M109 R170\nM190 S60\nG28\nG29\nM109 S215/);
  assert.match(result.gcode, /G1 X[0-9.]+ Y[0-9.]+ Z[0-9.]+ E0\.\d+ F1320/);
  assert.match(result.gcode, /M400\nM104 S0\nM140 S0\nM107\nM84\n$/);
});

test('applies MINI startup options and emits an opt-in, warmed front-edge purge', async () => {
  const mesh = meshFromTriangles(cuboid(70, 70, 0, 10, 1));
  const { gcode } = await sliceMesh(mesh, {
    nozzleDiameter: 0.6,
    nozzleTemp: 235,
    bedTemp: 85,
    startup: { bedLeveling: false, purgeLine: true, profileChecks: false },
  });
  assert.doesNotMatch(gcode, /M862|G29|M109 R170/);
  assert.match(gcode, /M190 S85\nG28\nM420 S0\nM109 R235\nG92 E0/);
  assert.match(gcode, /G1 Z3 F720\nG1 X170 Y-2 F2400\nG1 Z0\.2 F720\nG1 X110 E8 F900\nG1 X40 E10 F700\nG1 Z3 F720\nG92 E0/);
  assert.ok(miniStart({ nozzleDiameter: 0.6 }).includes('M862.1 P0.6'));
  assert.ok(miniStart({ startup: { purgeLine: true }, zSpeed: 5 }).includes('G1 Z3 F300'));
  assert.ok(miniEnd({ z: 179, zSpeed: 30 }).includes('G1 Z180.000 F720'));
  await assert.rejects(sliceMesh(mesh, { startup: { bedLeveling: 'off' } }), /must be on or off/);
});

test('keeps infill out of the calibration model through-hole', async () => {
  const result = await sliceMesh(createSampleMesh(), { layerHeight: 0.3, wallCount: 2, topLayers: 1, bottomLayers: 1 });
  assert.equal(result.stats.layerCount, 60);
  for (const { type, points } of result.layers[20].paths) {
    if (type === 'travel') continue;
    for (let index = 1; index < points.length; index += 1) {
      const [x, y] = points[index - 1];
      const dx = points[index][0] - x;
      const dy = points[index][1] - y;
      const along = Math.max(0, Math.min(1, ((90 - x) * dx + (90 - y) * dy) / (dx * dx + dy * dy)));
      assert.ok(Math.hypot(x + along * dx - 90, y + along * dy - 90) > 8.49);
    }
  }
});

test('warns about unsupported geometry and skips brim loops that leave the bed', async () => {
  const lower = cuboid(5, 5, 0, 10, 1);
  const upper = cuboid(0.2, 0.2, 1, 20, 1);
  const model = meshFromTriangles([...lower, ...upper]);
  const result = await sliceMesh(model);
  assert.match(result.warnings[0], /Potential unsupported overhangs/);

  const edge = meshFromTriangles(cuboid(0.1, 20, 0, 10, 1));
  const edgeResult = await sliceMesh(edge, { brimWidth: 3 });
  assert.match(edgeResult.warnings[0], /Brim loops outside the build plate/);
});

test('refuses malformed meshes, out-of-bounds prints, and invalid settings', async () => {
  await assert.rejects(parseMesh(new File(['solid invalid\nfacet normal 0 0 0\n'], 'invalid.stl')), /incomplete facet/);
  await assert.rejects(sliceMesh(meshFromTriangles(cuboid(175, 0, 0, 10, 2))), /does not fit/);
  await assert.rejects(sliceMesh(createSampleMesh(), { nozzleDiameter: 0.25, layerHeight: 0.3 }), /80%/);
  await assert.rejects(sliceMesh(createSampleMesh(), { layerHeight: ' ' }), /Layer height/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(sliceMesh(createSampleMesh(), {}, { signal: controller.signal }), { name: 'AbortError' });
});
