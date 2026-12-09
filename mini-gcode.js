export const MINI_BED_SIZE = 180;
export const MINI_Z_MAX = 180;
export const DEFAULT_MINI_STARTUP = Object.freeze({ bedLeveling: true, purgeLine: false, profileChecks: true });
export const MINI_PURGE = Object.freeze({ y: -2, startX: 170, middleX: 110, endX: 40, z: 0.2, radius: 1, clearanceZ: 3 });

const probeTemperature = 170;
const zFeedrate = speed => Number.isFinite(speed) ? Math.max(1, Math.floor(Math.min(12, speed) * 60)) : 720;

export function normalizeMiniStartup(options = {}) {
  const startup = { ...DEFAULT_MINI_STARTUP };
  for (const key of Object.keys(startup)) {
    const value = options?.[key];
    if (value == null) continue;
    if (typeof value !== 'boolean') throw new Error('MINI+ startup options must be on or off.');
    startup[key] = value;
  }
  return startup;
}

export function miniStart({ nozzleTemp = 215, bedTemp = 60, nozzleDiameter = 0.4, startup, zSpeed = 12 } = {}) {
  const { bedLeveling, purgeLine, profileChecks } = normalizeMiniStartup(startup);
  const profileHeader = profileChecks ? ['M862.3 P "MINI"', `M862.1 P${nozzleDiameter}`] : [];
  const { startX, middleX, endX, y, z, clearanceZ } = MINI_PURGE;
  // Original Prusa's front-edge purge sits outside the print area, within MINI travel limits.
  const purge = purgeLine ? [
    '; MINI+ front-edge purge',
    `G1 Z${clearanceZ} F${zFeedrate(zSpeed)}`,
    `G1 X${startX} Y${y} F2400`,
    `G1 Z${z} F${zFeedrate(zSpeed)}`,
    `G1 X${middleX} E8 F900`,
    `G1 X${endX} E10 F700`,
    `G1 Z${clearanceZ} F${zFeedrate(zSpeed)}`,
    'G92 E0',
  ] : [];
  return [
    ...profileHeader,
    'G21',
    'G90',
    'M83',
    'M107',
    `M104 S${probeTemperature}`,
    `M140 S${bedTemp}`,
    ...(bedLeveling ? [`M109 R${probeTemperature}`] : []),
    `M190 S${bedTemp}`,
    'G28',
    bedLeveling ? 'G29' : 'M420 S0',
    `M109 ${bedLeveling ? 'S' : 'R'}${nozzleTemp}`,
    'G92 E0',
    ...purge,
  ];
}

export function miniEnd({ z, zSpeed = 12 } = {}) {
  const lift = Number.isFinite(z) && z < MINI_Z_MAX
    ? [`G1 Z${Math.min(MINI_Z_MAX, z + 2).toFixed(3)} F${zFeedrate(zSpeed)}`]
    : [];
  return [
    'G1 E-1 F2100',
    ...lift,
    'M400',
    'M104 S0',
    'M140 S0',
    'M107',
    'M84',
  ];
}
