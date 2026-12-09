const EPSILON = 1e-7
const LAYER_TOLERANCE = 0.015
const MAX_PREVIEW_POINTS = 300_000
const MAX_POINTS_PER_PATH = 4096
const LAYER_MARKER = /^(?:LAYER_CHANGE\b|CHANGE_LAYER\b|LAYER\s*:\s*-?\d+\b)/i
const EXPLICIT_LAYERS = /(?:^|[\r\n])[^\S\r\n]*;[^\S\r\n]*(?:LAYER_CHANGE\b|CHANGE_LAYER\b|LAYER\s*:\s*-?\d+\b)/i
const COMMAND = /^([GMT])\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))/i
const WORD = /([A-Z])\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))/gi
const COORDINATES = ['X', 'Y', 'Z']
const PLANES = {
  G17: [0, 1, 2],
  G18: [2, 0, 1],
  G19: [1, 2, 0],
}
const CENTER_WORDS = ['I', 'J', 'K']
const UNSUPPORTED_MOTION = /^(?:G5(?:\.\d+)?|G6|G7|G33|G38(?:\.\d+)?|G53|G5[4-9](?:\.\d+)?|G6[89]|G92\.1)$/u

function normalizedRole(role) {
  if (/non[ -]?planar|experimental|wavy/i.test(role)) return 'experimental'
  if (/solid|skin|bridge|gap fill|support|top surface|bottom surface|wipe tower|prime tower/i.test(role)) return 'solid'
  if (/infill|\bfill\b/i.test(role)) return 'infill'
  return 'perimeter'
}

function metadataDuration(comment) {
  const curaTime = /^TIME\s*:\s*(\d+(?:\.\d+)?)\s*$/i.exec(comment)
  if (curaTime) return Number(curaTime[1])

  const estimate = /^(?:estimated printing time(?:\s*\(normal mode\))?|total estimated time)\s*[=:]\s*(.+)/i.exec(comment)
  if (!estimate) return undefined

  const duration = /^(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+(?:\.\d+)?)s\s*)?$/i.exec(estimate[1].trim())
  if (!duration?.[0]) return undefined
  const [, days = 0, hours = 0, minutes = 0, seconds = 0] = duration
  return days * 86_400 + hours * 3600 + minutes * 60 + Number(seconds)
}

function metadataFilament(comment) {
  const prusaLength = /^filament used\s*\[mm\]\s*=\s*([\d.,\s]+)$/i.exec(comment)
  if (prusaLength) {
    return prusaLength[1].split(',').reduce((total, entry) => total + Number(entry.trim()), 0)
  }
  const curaLength = /^filament used\s*:\s*(\d+(?:\.\d+)?)\s*(mm|m)\s*$/i.exec(comment)
  if (curaLength) return Number(curaLength[1]) * (curaLength[2].toLowerCase() === 'm' ? 1000 : 1)
  return undefined
}

function arcSweep(startAngle, endAngle, clockwise) {
  let sweep = endAngle - startAngle
  if (clockwise && sweep >= -EPSILON) sweep -= 2 * Math.PI
  if (!clockwise && sweep <= EPSILON) sweep += 2 * Math.PI
  return sweep
}

function radiusCenter(start, end, u, v, radiusWord, clockwise) {
  const deltaU = end[u] - start[u]
  const deltaV = end[v] - start[v]
  const chord = Math.hypot(deltaU, deltaV)
  const radius = Math.abs(radiusWord)
  if (chord <= EPSILON || radius + EPSILON < chord / 2) return undefined

  const side = clockwise === (radiusWord > 0) ? -1 : 1
  const height = Math.sqrt(Math.max(0, radius ** 2 - (chord / 2) ** 2))
  return [
    (start[u] + end[u]) / 2 - side * deltaV / chord * height,
    (start[v] + end[v]) / 2 + side * deltaU / chord * height,
  ]
}

function describeArc(start, end, words, state, clockwise) {
  const [u, v, w] = state.plane
  const scale = state.units
  let center
  if (words.R !== undefined) {
    center = radiusCenter(start, end, u, v, words.R * scale, clockwise)
  } else if (words[CENTER_WORDS[u]] !== undefined || words[CENTER_WORDS[v]] !== undefined) {
    center = [u, v].map((axis) => {
      const value = words[CENTER_WORDS[axis]]
      if (value === undefined) return start[axis]
      return value * scale + (state.absoluteArcCenter ? state.offset[axis] : start[axis])
    })
  }
  if (!center) return undefined

  const radius = Math.hypot(start[u] - center[0], start[v] - center[1])
  const endRadius = Math.hypot(end[u] - center[0], end[v] - center[1])
  if (radius <= EPSILON || Math.abs(radius - endRadius) > Math.max(0.05, radius * 0.01)) return undefined

  const startAngle = Math.atan2(start[v] - center[1], start[u] - center[0])
  const endAngle = Math.atan2(end[v] - center[1], end[u] - center[0])
  const sweep = arcSweep(startAngle, endAngle, clockwise)
  const planeLength = Math.abs(sweep * radius)
  const length = Math.hypot(planeLength, end[w] - start[w])
  if (!Number.isFinite(length)) return undefined

  return {
    length,
    steps: Math.min(MAX_POINTS_PER_PATH, Math.max(2, Math.ceil(planeLength / 0.6), Math.ceil(Math.abs(sweep) / (Math.PI / 18)))),
    pointAt(fraction) {
      const angle = startAngle + fraction * sweep
      const point = [0, 0, 0]
      point[u] = center[0] + radius * Math.cos(angle)
      point[v] = center[1] + radius * Math.sin(angle)
      point[w] = start[w] + (end[w] - start[w]) * fraction
      return point
    },
  }
}

function readWords(line) {
  const words = Object.create(null)
  for (const [, letter, raw] of line.matchAll(WORD)) {
    const value = Number(raw)
    if (Number.isFinite(value)) words[letter.toUpperCase()] = value
  }
  return words
}

function samePoint(a, b) {
  return a === b || (
    Math.abs(a[0] - b[0]) < EPSILON &&
    Math.abs(a[1] - b[1]) < EPSILON &&
    Math.abs(a[2] - b[2]) < EPSILON
  )
}

function* gcodeLines(text) {
  const lineBreak = /\r\n?|\n/g
  for (let start = 0; start < text.length;) {
    const newline = lineBreak.exec(text)
    const raw = text.slice(start, newline?.index ?? text.length)
    start = newline ? lineBreak.lastIndex : text.length
    const semicolon = raw.indexOf(';')
    const comment = semicolon < 0 ? '' : raw.slice(semicolon + 1).trim()
    const payload = semicolon < 0 ? raw : raw.slice(0, semicolon)
    const checksum = payload.indexOf('*')
    const machineCode = checksum < 0 ? payload : payload.slice(0, checksum)
    const line = machineCode.replace(/\([^)]*\)/g, '').replace(/^\s*N\s*\d+\s*/i, '').trim()
    yield { line, comment }
  }
}

/**
 * Summarizes the checks and setup commands before the first deposited move.
 * These fields describe commands in the file, including its purge line.
 */
export function inspectPrinterStartup(text) {
  if (typeof text !== 'string') throw new TypeError('Printer startup requires text G-code.')
  let model = null
  let isMini = null
  let nozzleDiameter = null
  let nozzleTemp = null
  let nozzleWaited = false
  let bedTemp = null
  let bedWaited = false
  const homedAxes = new Set()
  let meshSource = 'existing-mesh'
  let levelingEnabled
  let probePending = false
  let hasDeposition = false
  let units = 1
  let absoluteXYZ = true
  let absoluteE = true
  let extrusion = 0
  let retraction = 0
  let position = [0, 0, 0]

  function markHomed(axes) {
    axes.forEach((axis) => homedAxes.add(axis))
    position = position.map((value, index) => axes.includes(COORDINATES[index]) ? 0 : value)
  }

  for (const { line } of gcodeLines(text)) {
    const match = COMMAND.exec(line)
    if (!match) continue
    const command = match[1].toUpperCase() + Number(match[2])
    const args = line.slice(match[0].length).trim()
    const words = readWords(args)
    switch (command) {
      case 'M862.3': {
        const declaration = /(?:^|\s)P\s*(?:"([^"]+)"|([^\s"]+))/i.exec(args)
        if (!declaration) break
        const candidate = declaration[1] ?? declaration[2]
        const candidateIsMini = /^(?:(?:ORIGINAL[\s-]+)?PRUSA[\s-]+)?MINI(?:\+|[\s-]+PLUS)?$/i.test(candidate)
        if (isMini !== false || !candidateIsMini) {
          model = candidate
          isMini = candidateIsMini
        }
        break
      }
      case 'M862.1':
        if (words.P > 0) nozzleDiameter = words.P
        break
      case 'M104':
      case 'M109': {
        const temperature = command === 'M109' ? words.R ?? words.S : words.S
        if (temperature === undefined) break
        nozzleWaited = temperature > 0 && (command === 'M109' || (nozzleWaited && nozzleTemp === temperature))
        nozzleTemp = temperature
        break
      }
      case 'M140':
      case 'M190': {
        const temperature = command === 'M190' ? words.R ?? words.S : words.S
        if (temperature === undefined) break
        bedWaited = temperature > 0 && (command === 'M190' || (bedWaited && bedTemp === temperature))
        bedTemp = temperature
        break
      }
      case 'G20':
        units = 25.4
        break
      case 'G21':
        units = 1
        break
      case 'G90':
      case 'G91':
        absoluteXYZ = absoluteE = command === 'G90'
        break
      case 'M82':
      case 'M83':
        absoluteE = command === 'M82'
        break
      case 'G92':
        position = position.map((value, axis) => words[COORDINATES[axis]] === undefined ? value : words[COORDINATES[axis]] * units)
        if (words.E !== undefined) extrusion = words.E * units
        break
      case 'G28': {
        const flags = args.toUpperCase()
        const requested = COORDINATES.filter((axis) => flags.includes(axis))
        const axes = requested.length ? requested : COORDINATES
        const preserve = ((flags.includes('O') && words.O !== 0) || (flags.includes('Q') && words.Q !== 0)) &&
          axes.every((axis) => homedAxes.has(axis))
        if (!preserve) {
          markHomed(axes)
          // MINI and MINI+ disable the compensation matrix during normal homing.
          levelingEnabled = false
          probePending = false
        }
        break
      }
      case 'G29': {
        const flags = args.toUpperCase()
        const activate = flags.includes('A')
        const deactivate = flags.includes('D')
        const phase = Math.trunc(words.P)
        const invalidPhase = flags.includes('P') && ![0, 1, 2, 3, 4, 5, 6, 9, 10].includes(phase)
        const incompleteLocation = (words.X === undefined) !== (words.Y === undefined)
        if ((activate && deactivate) || invalidPhase || incompleteLocation) break
        if (!flags) {
          // Buddy translates bare G29 into probing, mesh fill and activation.
          markHomed(COORDINATES)
          meshSource = 'fresh-mesh'
          levelingEnabled = true
          probePending = false
          break
        }
        if (phase === 1) {
          markHomed(COORDINATES)
          meshSource = 'fresh-mesh'
          probePending = levelingEnabled !== true
        }
        if (phase === 0) {
          levelingEnabled = false
          meshSource = 'existing-mesh'
          probePending = false
        }
        if (flags.includes('L')) {
          meshSource = 'existing-mesh'
          probePending = false
        }
        if (activate || deactivate) {
          levelingEnabled = activate
          probePending = false
        }
        break
      }
      case 'M420': {
        const flags = args.toUpperCase()
        if (flags.includes('L')) {
          meshSource = 'existing-mesh'
          probePending = false
        }
        if (flags.includes('S')) {
          levelingEnabled = words.S !== 0
          probePending = false
        }
        break
      }
      case 'G0':
      case 'G1':
      case 'G2':
      case 'G3': {
        const next = position.map((value, axis) => {
          const word = words[COORDINATES[axis]]
          return word === undefined ? value : word * units + (absoluteXYZ ? 0 : value)
        })
        const arc = command === 'G2' || command === 'G3'
        const hasMotion = !samePoint(next, position) ||
          (arc && ['I', 'J', 'K'].some((axis) => Math.abs(words[axis] ?? 0) > EPSILON))
        if (words.E !== undefined) {
          const nextE = words.E * units + (absoluteE ? 0 : extrusion)
          const deltaE = nextE - extrusion
          hasDeposition = hasMotion && deltaE - retraction > EPSILON
          retraction = Math.max(0, retraction - deltaE)
          extrusion = nextE
        }
        position = next
        break
      }
    }
    if (hasDeposition) break
  }

  const leveling = levelingEnabled ? meshSource
    : probePending ? 'probe-only'
    : levelingEnabled === false ? 'disabled' : 'unspecified'
  return {
    model,
    isMini,
    nozzleDiameter,
    homed: homedAxes.size === COORDINATES.length,
    homedAxes: COORDINATES.filter((axis) => homedAxes.has(axis)),
    leveling,
    nozzleTemp,
    nozzleWaited,
    bedTemp,
    bedWaited,
    hasDeposition,
  }
}

/**
 * Reads imported G-code for visualization. The returned paths are a preview of
 * programmed motion in millimetres. Always keep the original bytes for sending.
 */
export function parseGcode(text) {
  if (typeof text !== 'string' || !/\S/.test(text)) throw new Error('The G-code file is empty.')

  const state = {
    position: [0, 0, 0],
    offset: [0, 0, 0],
    units: 1,
    absoluteXYZ: true,
    absoluteE: true,
    absoluteArcCenter: false,
    plane: PLANES.G17,
    extrusion: 0,
    retraction: 0,
    volumetricArea: 0,
    speed: 0,
    role: 'perimeter',
  }
  const paths = []
  const layers = []
  const warnings = new Set()
  const explicitLayers = EXPLICIT_LAYERS.test(text)
  let activeLayer
  let layerHasPrint = false
  let seenLayerMarker = false
  let needLayer = false
  let layerHeightHint
  let lastPath
  let pointCount = 0
  let layerCount = 0
  let commandCount = 0
  let totalMoves = 0
  let extrusionMm = 0
  let travelMm = 0
  let calculatedFilament = 0
  let calculatedDuration = 0
  let durationHint
  let filamentHint

  function readComment(comment) {
    const role = /^(?:TYPE|FEATURE)\s*:\s*(.+)/i.exec(comment)
    if (role) {
      state.role = normalizedRole(role[1])
      return
    }

    if (LAYER_MARKER.test(comment)) {
      if (seenLayerMarker && layerHasPrint) needLayer = true
      if (!seenLayerMarker) layerHasPrint = false
      seenLayerMarker = true
      layerHeightHint = undefined
      return
    }

    const height = /^Z\s*:\s*(-?(?:\d+(?:\.\d*)?|\.\d+))\s*$/i.exec(comment)
    if (height && seenLayerMarker) {
      layerHeightHint = Number(height[1])
      if (activeLayer && !needLayer && !layerHasPrint) activeLayer.z = layerHeightHint
      return
    }

    // Most comments are per-move annotations and contain neither metadata field.
    if (/^(?:time\s*:|estimated printing time|total estimated time)/i.test(comment)) {
      durationHint = metadataDuration(comment) ?? durationHint
    }
    if (/^filament used/i.test(comment)) {
      filamentHint = metadataFilament(comment) ?? filamentHint
    }
  }

  function useLayer(start, end, deposition) {
    const flat = Math.abs(start[2] - end[2]) < LAYER_TOLERANCE
    const planarLayerChanged = !explicitLayers && state.role !== 'experimental' && deposition && flat && layerHasPrint &&
      Math.abs(end[2] - activeLayer.z) >= LAYER_TOLERANCE

    if (!activeLayer || needLayer || planarLayerChanged) {
      activeLayer = { z: layerHeightHint ?? end[2], paths: [] }
      layerCount++
      needLayer = false
      layerHasPrint = false
    }
    if (deposition && !layerHasPrint) {
      activeLayer.z = layerHeightHint ?? Math.min(start[2], end[2])
      layerHasPrint = true
    }
  }

  function addPath(start, end, type, arc) {
    const steps = arc?.steps ?? 1
    const reusable = lastPath && lastPath.layer === layerCount && lastPath.type === type &&
      lastPath.points.length + steps <= MAX_POINTS_PER_PATH && samePoint(lastPath.points.at(-1), start)
    if (pointCount + steps + (reusable ? 0 : 1) > MAX_PREVIEW_POINTS) {
      warnings.add('Toolpath preview was shortened to keep the browser responsive. Export and streaming use the complete file.')
      pointCount = MAX_PREVIEW_POINTS
      return
    }

    if (!reusable) {
      if (!activeLayer.paths.length) layers.push(activeLayer)
      lastPath = { points: [start], type, layer: layerCount }
      paths.push(lastPath)
      activeLayer.paths.push(lastPath)
      pointCount++
    }
    for (let index = 1; index < steps; index++) {
      lastPath.points.push(arc.pointAt(index / steps))
    }
    lastPath.points.push(end)
    pointCount += steps
  }

  function applyMove(command, words) {
    const start = state.position
    const end = start.map((position, axis) => {
      const word = words[COORDINATES[axis]]
      if (word === undefined) return position
      return word * state.units + (state.absoluteXYZ ? state.offset[axis] : position)
    })
    if (!end.every((coordinate) => Number.isFinite(coordinate) && Math.abs(coordinate) <= 1_000_000)) {
      warnings.add('Some moves contain coordinates outside the preview range.')
      return
    }
    state.position = end

    if (words.F > 0) state.speed = words.F * state.units / 60
    let newFilament = 0
    let deltaE = 0
    if (words.E !== undefined) {
      const conversion = state.volumetricArea > 0 ? state.units ** 3 / state.volumetricArea : state.units
      const programmedE = words.E * conversion
      deltaE = state.absoluteE ? programmedE - state.extrusion : programmedE
      state.extrusion += deltaE
      if (deltaE < 0) {
        state.retraction -= deltaE
      } else if (deltaE > 0) {
        const unretract = Math.min(deltaE, state.retraction)
        state.retraction -= unretract
        newFilament = deltaE - unretract
        calculatedFilament += newFilament
      }
    }

    let arc
    if (command === 'G2' || command === 'G3') {
      arc = describeArc(start, end, words, state, command === 'G2')
      if (!arc) warnings.add('Some arcs could not be resolved and are shown as straight moves.')
    }
    const distance = arc?.length ?? Math.hypot(end[0] - start[0], end[1] - start[1], end[2] - start[2])
    if (distance <= EPSILON) {
      if (Math.abs(deltaE) > EPSILON) {
        totalMoves++
        if (state.speed > 0) calculatedDuration += Math.abs(deltaE) / state.speed
      }
      return
    }
    totalMoves++
    if (state.speed > 0) calculatedDuration += distance / state.speed
    const deposition = newFilament > EPSILON
    if (deposition) extrusionMm += distance
    else travelMm += distance
    useLayer(start, end, deposition)
    addPath(start, end, deposition ? state.role : 'travel', arc)
  }

  for (const { line, comment } of gcodeLines(text)) {
    if (comment && !line) readComment(comment)

    const match = COMMAND.exec(line)
    if (!match) continue
    commandCount++
    const command = match[1].toUpperCase() + Number(match[2])
    const args = line.slice(match[0].length)
    const words = readWords(args)

    switch (command) {
      case 'G0':
      case 'G1':
      case 'G2':
      case 'G3':
        applyMove(command, words)
        break
      case 'G4':
        calculatedDuration += Math.max(0, words.S ?? (words.P ?? 0) / 1000)
        break
      case 'G17':
      case 'G18':
      case 'G19':
        state.plane = PLANES[command]
        break
      case 'G20':
        state.units = 25.4
        break
      case 'G21':
        state.units = 1
        break
      case 'G28': {
        const requested = args.toUpperCase()
        const all = !/[XYZ]/.test(requested)
        const previous = state.position
        state.position = previous.map((coordinate, axis) => {
          if (!all && !requested.includes(COORDINATES[axis])) return coordinate
          state.offset[axis] = 0
          return 0
        })
        lastPath = undefined
        break
      }
      case 'G90':
        state.absoluteXYZ = true
        state.absoluteE = true
        break
      case 'G91':
        state.absoluteXYZ = false
        state.absoluteE = false
        break
      case 'G90.1':
        state.absoluteArcCenter = true
        break
      case 'G91.1':
        state.absoluteArcCenter = false
        break
      case 'G92':
        state.offset = state.offset.map((offset, axis) => {
          const word = words[COORDINATES[axis]]
          return word === undefined ? offset : state.position[axis] - word * state.units
        })
        if (words.E !== undefined) {
          const conversion = state.volumetricArea > 0 ? state.units ** 3 / state.volumetricArea : state.units
          state.extrusion = words.E * conversion
        }
        break
      case 'M82':
        state.absoluteE = true
        break
      case 'M83':
        state.absoluteE = false
        break
      case 'M200':
        if (words.S === 0 || words.D === 0) {
          state.volumetricArea = 0
        } else if (words.D > 0) {
          state.volumetricArea = Math.PI * (words.D * state.units / 2) ** 2
        }
        break
      default:
        if (UNSUPPORTED_MOTION.test(command)) warnings.add(`The preview cannot reproduce ${command} motion or coordinate changes.`)
        if (match[1].toUpperCase() === 'T' && Number(match[2]) > 0) {
          warnings.add('This file selects multiple tools. The Prusa MINI+ has one extruder.')
        }
    }

    if (comment && line) readComment(comment)
  }

  if (!commandCount) throw new Error('The file does not contain recognized G-code commands.')
  if (!paths.length) warnings.add('The file has no movements to preview.')
  else if (!extrusionMm) warnings.add('The preview found travel moves but no print extrusion.')

  return {
    paths,
    layers,
    stats: {
      layerCount,
      printTimeSeconds: durationHint ?? calculatedDuration,
      filamentMm: filamentHint ?? calculatedFilament,
      extrusionMm,
      travelMm,
      totalMoves,
    },
    warnings: [...warnings],
    startup: inspectPrinterStartup(text),
  }
}

/** Parses a G-code preview off the main thread in browsers with module workers. */
export function parseGcodeAsync(text, { signal } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason)
  if (typeof Worker === 'undefined') return Promise.resolve().then(() => parseGcode(text))

  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./gcode-worker.js', import.meta.url), { type: 'module' })
    const dispose = () => {
      signal?.removeEventListener('abort', abort)
      worker.terminate()
    }
    const abort = () => {
      dispose()
      reject(signal.reason)
    }

    signal?.addEventListener('abort', abort, { once: true })
    worker.onmessage = ({ data }) => {
      dispose()
      if (data.error) reject(new Error(data.error))
      else resolve(data.result)
    }
    worker.onerror = (error) => {
      dispose()
      reject(new Error(error.message || 'The browser could not load the G-code preview worker.'))
    }
    worker.postMessage(text)
  })
}
