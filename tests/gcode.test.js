import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inspectPrinterStartup, parseGcode, parseGcodeAsync } from '../gcode.js'

test('uses Cura layer, role, time and filament comments and keeps startup in the first layer', () => {
  const result = parseGcode(`
    ;TIME:125
    ;Filament used: 0.012m
    G90
    M82
    G1 Z0.28 F1200
    G1 Y18 E1
    G92 E0
    ;LAYER:0
    G1 Z0.2
    ;TYPE:WALL-OUTER
    G1 X12 E0.4
    G1 Y22 E0.7
    ;TYPE:SKIN
    G1 X0 E1.1
    ;LAYER:1
    G1 Z0.4
    ;TYPE:FILL
    G1 X8 E1.5
  `)
  assert.deepEqual(result.layers.map(({ z }) => z), [0.2, 0.4])
  assert.equal(result.stats.layerCount, 2)
  assert.equal(result.stats.printTimeSeconds, 125)
  assert.equal(result.stats.filamentMm, 12)
  assert.equal(result.stats.extrusionMm, 54)
  assert.deepEqual(result.layers[0].paths.map(({ type }) => type), ['travel', 'perimeter', 'travel', 'perimeter', 'solid'])
  assert.deepEqual(result.layers[1].paths.map(({ type }) => type), ['travel', 'infill'])
  assert.equal(result.paths.at(-1), result.layers[1].paths.at(-1))
})

test('uses Prusa and Orca layer changes and normal printing estimate', () => {
  const result = parseGcode(`
    G21
    M83
    ;LAYER_CHANGE
    ;Z:0.3
    G1 Z0.3 F600
    ;TYPE:External perimeter
    G1 X10 E1 F1200
    ; CHANGE_LAYER
    ; Z:0.5
    G1 Z0.5
    ; FEATURE: Internal infill
    G1 Y10 E1
    ; estimated printing time (normal mode) = 1h 2m 3s
    ; estimated printing time (silent mode) = 2h 5s
    ; filament used [mm] = 1.6, 0.4
  `)
  assert.equal(result.stats.printTimeSeconds, 3723)
  assert.equal(result.stats.filamentMm, 2)
  assert.deepEqual(result.layers.map(({ z }) => z), [0.3, 0.5])
  assert.deepEqual(result.paths.map(({ type }) => type), ['travel', 'perimeter', 'travel', 'infill'])
})

test('tracks axis offsets, inch units, and independent extruder mode on Marlin', () => {
  const result = parseGcode(`
    N1G20*1
    N2g90*2
    M83
    G0X1Z.01F60 (one inch per second)
    G92 X0
    G1X.5E.04
    G91
    G1Y.25E.04
    M82
    G92 E0
    G1X-.25E.02
    G4 P500
  `)
  const deposition = result.paths.find(({ type }) => type === 'perimeter')
  assert.deepEqual(deposition.points[0], [25.4, 0, 0.254])
  assert.ok(Math.abs(deposition.points.at(-1)[0] - 31.75) < 1e-9)
  assert.ok(Math.abs(deposition.points.at(-1)[1] - 6.35) < 1e-9)
  assert.ok(Math.abs(result.stats.filamentMm - 2.54) < 1e-9)
  assert.ok(Math.abs(result.stats.printTimeSeconds - 2.50005) < 0.0001)
})

test('infers printed layers without mistaking Z-hop travel for deposition', () => {
  const result = parseGcode(`
    M83
    G1 Z0.2 F1200
    G1 X10 E0.2
    G1 E-0.8
    G1 Z0.6
    G1 Y15
    G1 Z0.2
    G1 E0.8
    G1 X0 E0.2
    G1 Z0.4
    G1 Y0 E0.2
  `)
  assert.equal(result.stats.layerCount, 2)
  assert.deepEqual(result.layers.map(({ z }) => z), [0.2, 0.4])
  assert.ok(Math.abs(result.stats.filamentMm - 0.6) < 1e-9)
})

test('previews circular and helical arcs and estimates their path lengths', () => {
  const result = parseGcode(`
    G0 X10 Z0.2 F600
    M83
    ; TYPE:Non-planar
    G3 X0 Y10 Z0.7 I-10 J0 E2
    G2 X0 Y10 I0 J-10 E3
    G2 X10 Y0 R10 E2
  `)
  const deposition = result.paths.find(({ type }) => type === 'experimental')
  assert.equal(result.stats.layerCount, 1)
  assert.equal(result.stats.filamentMm, 7)
  assert.ok(Math.abs(result.stats.extrusionMm - (2.5 * Math.PI * 10 + Math.hypot(Math.PI * 5, 0.5))) < 1e-9)
  assert.ok(deposition.points.length > 100)
  assert.deepEqual(deposition.points.at(-1), [10, 0, 0.7])
})

test('reports unsupported movements and handles file errors', async () => {
  const result = await parseGcodeAsync(`
    G1 X10 F1200
    T1
    G5 X20 Y20
    G2 X20 Y20
  `)
  assert.equal(result.stats.layerCount, 1)
  assert.match(result.warnings.join(' '), /multiple tools/)
  assert.match(result.warnings.join(' '), /G5/)
  assert.match(result.warnings.join(' '), /arcs could not be resolved/)
  assert.throws(() => parseGcode('; just a comment'), /recognized G-code/)
  await assert.rejects(parseGcodeAsync(' '), /empty/)
  await assert.rejects(parseGcodeAsync('G28', { signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('accepts carriage-return and Windows line endings', () => {
  const result = parseGcode('M83\r\n;LAYER_CHANGE\rG1 Z0.2\rG1 X10 E0.2\r\n;LAYER_CHANGE\r\nG1 Z0.4\rG1 Y10 E0.2')
  assert.deepEqual(result.layers.map(({ z }) => z), [0.2, 0.4])
})

test('caps display geometry while keeping complete print statistics', () => {
  const count = 301_000
  const result = parseGcode('M83\nG1 Z0.2 F1200\n' + 'G91\n'.concat('G1 X1 E0.01\n'.repeat(count)))
  assert.ok(result.paths.reduce((total, { points }) => total + points.length, 0) <= 300_000)
  assert.equal(result.stats.totalMoves, count + 1)
  assert.equal(result.stats.extrusionMm, count)
  assert.match(result.warnings.join(' '), /shortened/)
})

test('reports the MINI startup before the first purge move and ignores shutdown commands', () => {
  const gcode = `
    M862.3 P "MINI"
    M862.1 P0.4 A0 F0
    G90
    M83
    M104 S170
    M140 S60
    M109 R170
    M190 S60
    G28
    G29 ; probe and enable the mesh
    M104 S215
    G92 E0
    G1 X0 Y-2 Z3 F2400
    M109 S215
    G1 X10 Z0.2 F1000
    G1 X70 E8 F900
    M104 S0
    M140 S0
    M420 S0
  `
  const expected = {
    model: 'MINI',
    isMini: true,
    nozzleDiameter: 0.4,
    homed: true,
    homedAxes: ['X', 'Y', 'Z'],
    leveling: 'fresh-mesh',
    nozzleTemp: 215,
    nozzleWaited: true,
    bedTemp: 60,
    bedWaited: true,
    hasDeposition: true,
  }
  assert.deepEqual(inspectPrinterStartup(gcode), expected)
  assert.deepEqual(parseGcode(gcode).startup, expected)
})

test('distinguishes newly probed, loaded, inactive and unspecified leveling', () => {
  assert.equal(inspectPrinterStartup('G28\nG29 P1 X0 Y0\nG29 P3.2\nG29 A').leveling, 'fresh-mesh')
  assert.equal(inspectPrinterStartup('G29 P1 X0 Y0\nG29 P3.2').leveling, 'probe-only')
  assert.equal(inspectPrinterStartup('G28\nG29 P1 X0 Y0\nM420 S1').leveling, 'fresh-mesh')
  assert.equal(inspectPrinterStartup('G28\nG29 L0\nG29 A').leveling, 'existing-mesh')
  assert.equal(inspectPrinterStartup('G28\nM420 L0 S1').leveling, 'existing-mesh')
  assert.equal(inspectPrinterStartup('G28\nG29\nG28 O').leveling, 'fresh-mesh')
  assert.equal(inspectPrinterStartup('G28\nG29\nG28 Z').leveling, 'disabled')
  assert.equal(inspectPrinterStartup('G28\nG29\nG29 D').leveling, 'disabled')
  assert.equal(inspectPrinterStartup('G28\nG29 P1 X0').leveling, 'disabled')
  assert.equal(inspectPrinterStartup('G29 T\nM420 V').leveling, 'unspecified')
})

test('retains machine incompatibility and tracks homing axes and thermal waits', () => {
  const startup = inspectPrinterStartup(`
    M862.3 Q
    M862.3 P"MK4"
    M862.3 P"MINI"
    G28 X Y
    M190 R60
    M140 S65
    M109 S200
    M104 S200
    G91
    G1 E-0.8
    G1 X1 E0.8
    G28 Z
    G1 E1
    G1 X1 E1
  `)
  assert.equal(startup.model, 'MK4')
  assert.equal(startup.isMini, false)
  assert.equal(startup.homed, true)
  assert.deepEqual(startup.homedAxes, ['X', 'Y', 'Z'])
  assert.equal(startup.nozzleWaited, true)
  assert.equal(startup.bedTemp, 65)
  assert.equal(startup.bedWaited, false)
  assert.equal(startup.hasDeposition, true)
  assert.deepEqual(inspectPrinterStartup('G28 X').homedAxes, ['X'])
})
