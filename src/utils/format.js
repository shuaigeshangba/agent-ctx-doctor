/**
 * Terminal formatting, progress bars, byte/token estimation, and scoring utilities.
 * Zero external dependencies.
 */

const isColorSupported =
  process.env.FORCE_COLOR !== '0' &&
  !process.env.NO_COLOR &&
  (process.stdout.isTTY || process.env.FORCE_COLOR === '1');

const wrap = (open, close) => (str) =>
  isColorSupported ? `\x1b[${open}m${str}\x1b[${close}m` : String(str);

export const ansi = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  red: wrap(31, 39),
  green: wrap(32, 39),
  yellow: wrap(33, 39),
  blue: wrap(34, 39),
  magenta: wrap(35, 39),
  cyan: wrap(36, 39),
  gray: wrap(90, 39),
  bgRed: wrap(41, 49),
  bgGreen: wrap(42, 49),
  bgYellow: wrap(43, 49),
};

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let val = bytes / 1024;
  let unitIdx = 0;
  while (val >= 1024 && unitIdx < units.length - 1) {
    val /= 1024;
    unitIdx++;
  }
  return `${val.toFixed(val >= 100 ? 0 : 1)} ${units[unitIdx]}`;
}

export function estimateTokensFromBytes(bytes, isCodeOrAscii = true) {
  if (!bytes || bytes <= 0) return 0;
  // Empirical average: ~3.6 bytes/token for code/markdown, ~2.8 for mixed CJK/UTF-8
  return Math.ceil(bytes / (isCodeOrAscii ? 3.6 : 3.0));
}

export function estimateTokensFromText(text) {
  if (!text) return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 127) asciiChars++;
    else nonAsciiChars++;
  }
  return Math.ceil(asciiChars / 3.8 + nonAsciiChars * 0.75);
}

export function renderBar(percent, width = 20, { invertColor = false } = {}) {
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
  const filled = Math.round((clamped / 100) * width);
  const empty = Math.max(0, width - filled);
  const rawBar = `${'█'.repeat(filled)}${'░'.repeat(empty)}`;

  let colorFn = ansi.green;
  if (invertColor) {
    // Higher is worse (e.g. CPU load, memory pressure, instruction bloat)
    if (clamped >= 85) colorFn = ansi.red;
    else if (clamped >= 65) colorFn = ansi.yellow;
  } else {
    // Higher is better (e.g. Health score, Signal-to-Noise ratio)
    if (clamped < 55) colorFn = ansi.red;
    else if (clamped < 80) colorFn = ansi.yellow;
  }
  return colorFn(rawBar);
}

export function scoreBadge(score) {
  const rounded = Math.round(Math.max(0, Math.min(100, score)));
  if (rounded >= 80) return ansi.green(ansi.bold(`● HEALTHY (${rounded}/100)`));
  if (rounded >= 55) return ansi.yellow(ansi.bold(`▲ DEGRADED RISK (${rounded}/100)`));
  return ansi.red(ansi.bold(`✖ CRITICAL / HIGH ROT (${rounded}/100)`));
}

export function severityTag(level) {
  switch (level) {
    case 'critical':
      return ansi.red(ansi.bold('[CRITICAL]'));
    case 'warn':
      return ansi.yellow(ansi.bold('[WARN]    '));
    case 'info':
      return ansi.cyan('[INFO]    ');
    default:
      return ansi.green('[OK]      ');
  }
}
