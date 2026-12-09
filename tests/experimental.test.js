import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzePaths,
  buildExperimentalGcode,
  generateSupportedWavePaths,
  generateSurfacePaths,
  generateWavyPaths,
  parsePaths,
  planExperimentalAsync,
} from '../experimental.js';

test('imports multiline and named CSV paths while rejecting incomplete XYZ data', () => {
  assert.deepEqual(parsePaths('X,Y,Z\n20,22,0.24\n21,22,0.24\n\n22,24,0.24\n23,24,0.24'), [
    [[20, 22, 0.24], [21, 22, 0.24]],
    [[22, 24, 0.24], [23, 24, 0.24]],
  ]);
  assert.deepEqual(parsePaths('path,x,y,z\na,1,2,3\nb,2,4,6\na,4,5,6\nb,8,10,12', 'csv'), [
    [[1, 2, 3], [4, 5, 6]],
    [[2, 4, 6], [8, 10, 12]],
  ]);
  assert.throws(() => parsePaths('20,22,0.24\n21,,0.24'), /Line 2/);
  assert.throws(() => parsePaths('[[1,2,3],[1,2,3]]'), /distinct/);
});

test('samples 3D cubic and quadratic segments and preserves curve endpoints', () => {
  const [curve] = parsePaths(JSON.stringify({
    start: { x: 20, y: 21, z: 0.24 },
    segments: [
      { type: 'cubic', control1: [22, 22, 1.5], control2: [25, 22, 1.5], to: [27, 21, 0.24] },
      { type: 'quadratic', control: [30, 22, 0.6], to: [33, 21, 0.24] },
      { type: 'line', to: [35, 21, 0.24] },
    ],
  }));
  assert.deepEqual(curve[0], [20, 21, 0.24]);
  assert.deepEqual(curve.at(-1), [35, 21, 0.24]);
  assert.ok(curve.some(([x, , z]) => x > 22 && x < 25 && z > 1));
  assert.ok(curve.some(([x, , z]) => x > 28 && x < 32 && z > 0.35));
});

test('generates an on-bed wavy G-code job with relative extrusion, lifted travel and shutdown', () => {
  const result = buildExperimentalGcode(generateWavyPaths());
  assert.equal(result.stats.pathCount, 7);
  assert.equal(result.stats.collisionCount, 0);
  assert.ok(result.bounds.max[2] > result.bounds.min[2]);
  assert.equal(result.previewPaths.filter(path => path.type === 'travel').length, 6);
  assert.ok(result.moves.some(move => move.kind === 'travel' && move.to[2] > result.bounds.max[2]));
  assert.match(result.gcode, /M83\n/);
  assert.match(result.gcode, /G28\nG29\n/);
  assert.match(result.gcode, /G1 X[^\n]+ Y[^\n]+ Z[^\n]+ E0\.[0-9]+ F[0-9]+\n/);
  assert.match(result.gcode, /M400\nM104 S0\nM140 S0\n/);
});

test('builds a solid coupon with a planar base, supported wavy layers and variable extrusion', async () => {
  const settings = { source: 'supported-wave', width: 28, depth: 10, layers: 5, layerHeight: 0.24 };
  const paths = generateSupportedWavePaths(settings);
  const [first, second, ...upper] = paths;
  assert.equal(paths.length, 5);
  assert.ok(first.every(point => point[2] === 0.24));
  assert.ok(upper.at(-1).some(point => point[2] === 1.28));
  assert.ok(upper.at(-1).some(point => point[2] === 1.12));
  assert.ok(second.every((point, index) => point[0] === first[index][0] && point[1] === first[index][1]));

  const detailed = buildExperimentalGcode(paths, settings);
  const ratios = detailed.moves.filter(move => move.kind === 'extrusion' && move.pathIndex === 4)
    .map(move => move.filament / move.length);
  assert.ok(Math.max(...ratios) - Math.min(...ratios) > 0.005);
  const result = await planExperimentalAsync({ settings });
  assert.equal(result.stats.pathCount, 5);
  assert.deepEqual(result.collisions, []);
  assert.equal(result.gcode, detailed.gcode);
  assert.throws(() => generateSupportedWavePaths({ ...settings, layers: 2, amplitude: 0.1 }), /add coupon layers/);

  const steep = await planExperimentalAsync({ settings: { ...settings, width: 10, depth: 4, waves: 8 } });
  assert.ok(steep.collisions.some(collision => collision.tool === 'Nozzle tip'));
  assert.equal(steep.stats.collisionCount, 100);
  assert.equal(steep.stats.collisionScanCapped, true);
  assert.equal(steep.gcode, '');
});

test('detects an XY crossing inside two segments and retains preview when export is blocked', () => {
  const paths = [
    [[40, 70, 0.28], [100, 70, 0.28]],
    [[70, 40, 0.21], [70, 100, 0.21]],
  ];
  const result = buildExperimentalGcode(paths);
  const hit = result.collisions.find(collision => collision.kind === 'extrusion' && collision.pathIndex === 1);
  assert.ok(hit);
  assert.deepEqual(hit.point, [70, 70, 0.21]);
  assert.deepEqual(hit.materialPoint, [70, 70, 0.28]);
  assert.equal(result.gcode, '');
  assert.equal(result.previewPaths.length, 3);
});

test('checks body radius separately from the tip and lets a normal closed path join at its seam', () => {
  const paths = [
    [[70, 70, 10], [100, 70, 10]],
    [[70, 78, 0.24], [100, 78, 0.24]],
  ];
  const wide = analyzePaths(paths, { bodyRadius: 12 });
  assert.ok(wide.collisions.some(collision => collision.tool === 'Print-head body'));
  const narrow = analyzePaths(paths, { bodyRadius: 4 });
  assert.equal(narrow.collisions.length, 0);
  const loop = buildExperimentalGcode([[[10, 10, 0.24], [20, 10, 0.24], [20, 20, 0.24], [10, 20, 0.24], [10, 10, 0.24]]]);
  assert.equal(loop.collisions.length, 0);
  assert.ok(loop.gcode);
});

test('caps commanded vertical feed rate and rejects coordinates outside the printable bed', () => {
  const result = buildExperimentalGcode([[[20, 20, 0.24], [20, 20, 1.24]]], { printSpeed: 60 });
  assert.equal(result.moves[0].speed, 12);
  assert.match(result.gcode, /G1 X20 Y20 Z1\.24 E[0-9.]+ F720\n/);
  const slower = buildExperimentalGcode([[[20, 20, 0.24], [20, 20, 1.24]]], { maxZSpeed: 5 });
  assert.match(slower.gcode, /G1 Z3\.240 F300\n/);
  assert.throws(() => analyzePaths([[[0, 20, 0.24], [20, 20, 0.24]]]), /range on X/);
  assert.throws(() => analyzePaths([[[20, 20, 0], [20, 20, 1]]]), /range on Z/);
});

test('emits selected startup checks and keeps the purge approach clear of front-edge paths', () => {
  const paths = [[[70, 20, 0.24], [85, 20, 0.24]]];
  const defaultJob = buildExperimentalGcode(paths, { nozzleDiameter: 0.5 });
  assert.match(defaultJob.gcode, /^M862\.1 P0\.5$/m);
  assert.match(defaultJob.gcode, /^G29$/m);
  assert.doesNotMatch(defaultJob.gcode, /front-edge purge/);
  const configured = buildExperimentalGcode(paths, {
    maxZSpeed: 5,
    startup: { bedLeveling: false, purgeLine: true, profileChecks: false },
  });
  assert.doesNotMatch(configured.gcode, /^G29$|^M862\./m);
  assert.match(configured.gcode, /G28\nM420 S0\n/);
  assert.match(configured.gcode, /G1 X170 Y-2 F2400\nG1 Z0\.2 F300\n/);
  assert.match(configured.gcode, /G1 X70 Y20 Z3 F6600\n/);
  assert.throws(() => buildExperimentalGcode([[[70, 0.3, 0.1], [85, 0.3, 0.1]]], {
    nozzleClearance: 2,
    startup: { purgeLine: true },
  }), /front-edge purge clearance/);
});

test('scans the upper mesh surface, leaves holes unbridged and marks the output as an overlay', () => {
  const triangles = [
    0, 0, 0, 4, 0, 0, 4, 2, 0,
    0, 0, 0, 4, 2, 0, 0, 2, 0,
    0, 0, 1, 4, 0, 2, 4, 2, 2,
    0, 0, 1, 4, 2, 2, 0, 2, 1,
    7, 0, 0, 9, 0, 0, 9, 2, 0,
    7, 0, 0, 9, 2, 0, 7, 2, 0,
  ];
  const paths = generateSurfacePaths({ triangles, bounds: { min: [0, 0, 0], max: [9, 2, 2] } }, {
    centerX: 24.5,
    centerY: 31,
    rowSpacing: 1,
    sampleDistance: 0.5,
    offset: 0.24,
  });
  assert.equal(paths.length, 4);
  assert.deepEqual(paths[0][0], [20, 30.5, 1.24]);
  assert.deepEqual(paths[0].at(-1), [24, 30.5, 2.24]);
  assert.deepEqual(paths[1][0], [27, 30.5, 0.24]);
  assert.deepEqual(paths[1].at(-1), [29, 30.5, 0.24]);
  const model = buildExperimentalGcode(paths, { surfaceOverlay: true });
  assert.ok(model.warnings.some(warning => /supported substrate/.test(warning)));
  assert.equal(model.gcode, '');
});
