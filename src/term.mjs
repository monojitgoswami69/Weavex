/**
 * Restrained terminal formatting and output helpers (ANSI color + symbol fallback).
 *
 * Colors are emitted only when explicitly enabled or writing to an interactive
 * TTY without `NO_COLOR` or `TERM=dumb`. Piped/non-TTY output never contains
 * ANSI escape sequences.
 *
 * Human-readable CLI output emitted through `fmt.print()` / `fmt.blank()` starts
 * with exactly one leading blank line, prevents duplicate blank lines, and
 * always ends with a single newline.
 */

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  boldRed: '\x1b[1;31m',
  boldGreen: '\x1b[1;32m',
  boldYellow: '\x1b[1;33m',
  boldCyan: '\x1b[1;36m',
};

const UNICODE_SYMBOLS = {
  diamond: '◆',
  ok: '✔',
  fail: '✖',
  warn: '⚠',
  info: 'ℹ',
  active: '●',
  inactive: '○',
  arrow: '→',
  dot: '·',
  branch: '├──',
  lastBranch: '└──',
  check: '✓',
};

const ASCII_SYMBOLS = {
  diamond: '*',
  ok: '[OK]',
  fail: '[FAIL]',
  warn: '[WARN]',
  info: '[INFO]',
  active: '*',
  inactive: '-',
  arrow: '->',
  dot: '|',
  branch: '|--',
  lastBranch: '`--',
  check: '+',
};

// CW-13: width-aware wrapping. ANSI SGR sequences are zero-width; continuation
// lines re-apply the active codes and align to the original leading indent.
const SGR_RE = /\x1b\[[0-9;]*m/g;
const visibleLength = (s) => s.replace(SGR_RE, '').length;

export function wrapToWidth(line, width) {
  if (!Number.isInteger(width) || width <= 0 || visibleLength(line) <= width) return [line];
  const indent = (line.match(/^\s*/) || [''])[0];
  const result = [];
  let cur = '';
  let curLen = 0;
  let active = [];
  const flush = () => {
    result.push(active.length ? `${cur}\x1b[0m` : cur);
    cur = indent + active.join('');
    curLen = indent.length;
  };
  let i = 0;
  while (i < line.length) {
    const m = /^\x1b\[[0-9;]*m/.exec(line.slice(i));
    if (m) {
      const code = m[0];
      cur += code;
      if (code === '\x1b[0m') active = [];
      else active.push(code);
      i += code.length;
      continue;
    }
    if (curLen >= width) flush();
    cur += line[i];
    curLen += 1;
    i += 1;
  }
  if (curLen > 0) result.push(active.length ? `${cur}\x1b[0m` : cur);
  return result;
}

export function supportsUnicode({ env = process.env, platform = process.platform } = {}) {
  if (env?.TERM === 'dumb' || env?.WEAVEX_PLAIN) return false;
  const locale = env?.LC_ALL || env?.LC_CTYPE || env?.LANG || '';
  if (/^(?:C|POSIX)(?:\..+)?$/i.test(locale) && !/utf-?8/i.test(locale)) return false;
  if (platform === 'win32') {
    return Boolean(env?.WT_SESSION || env?.TERM_PROGRAM === 'vscode' || env?.ConEmuTask === '{cmd::Cmder}');
  }
  return true;
}

export function shouldUseColor({ stream = process.stdout, env = process.env } = {}) {
  if (!stream?.isTTY) return false;
  if (env?.NO_COLOR) return false;
  if (env?.TERM === 'dumb') return false;
  return true;
}

export function createFormatter({ stream = process.stdout, env = process.env, color, unicode, write } = {}) {
  const useColor = typeof color === 'boolean' ? color : shouldUseColor({ stream, env });
  const useUnicode = typeof unicode === 'boolean' ? unicode : supportsUnicode({ env });
  const wrap = (code) => (text) => {
    const str = String(text);
    return useColor ? `${code}${str}${ANSI.reset}` : str;
  };
  const sym = useUnicode ? UNICODE_SYMBOLS : ASCII_SYMBOLS;
  const writeOut = typeof write === 'function' ? write : (chunk) => stream.write(chunk);
  const wrapWidth = Number.isInteger(stream?.columns) && stream.columns > 0 ? stream.columns : 0;

  let started = false;
  let pendingBlank = false;

  const isBlank = (line) => line.trim().length === 0;

  function print(input) {
    if (input == null) return;
    const rawLines = Array.isArray(input)
      ? input.flatMap((item) => (item == null ? [] : String(item).split(/\r?\n/)))
      : String(input).split(/\r?\n/);

    let startIdx = 0;
    while (startIdx < rawLines.length && isBlank(rawLines[startIdx])) startIdx++;

    let endIdx = rawLines.length;
    while (endIdx > startIdx && isBlank(rawLines[endIdx - 1])) endIdx--;

    if (startIdx >= endIdx) {
      if (started && rawLines.length > 0) pendingBlank = true;
      return;
    }

    const out = [];
    if (!started) {
      out.push('');
      started = true;
      pendingBlank = false;
    } else if (pendingBlank || startIdx > 0) {
      out.push('');
      pendingBlank = false;
    }

    let prevBlank = false;
    for (let i = startIdx; i < endIdx; i++) {
      const line = rawLines[i];
      if (isBlank(line)) {
        if (!prevBlank) out.push('');
        prevBlank = true;
      } else {
        out.push(line);
        prevBlank = false;
      }
    }

    const rendered = wrapWidth ? out.flatMap((line) => wrapToWidth(line, wrapWidth)) : out;
    writeOut(`${rendered.join('\n')}\n`);
  }

  function blank() {
    if (started) pendingBlank = true;
  }

  return {
    useColor,
    useUnicode,
    sym,
    print,
    blank,
    bold: wrap(ANSI.bold),
    dim: wrap(ANSI.dim),
    ok: wrap(ANSI.green),
    okBold: wrap(ANSI.boldGreen),
    warn: wrap(ANSI.yellow),
    warnBold: wrap(ANSI.boldYellow),
    fail: wrap(ANSI.red),
    failBold: wrap(ANSI.boldRed),
    cmd: wrap(ANSI.cyan),
    heading: wrap(ANSI.boldCyan),
    kv(rows, { indent = 2, minWidth = 14 } = {}) {
      const visible = rows.filter(Boolean);
      const width = visible.reduce((max, [label]) => Math.max(max, `${label}:`.length), minWidth);
      const pad = ' '.repeat(indent);
      return visible.map(([label, value]) => {
        const key = `${label}:`.padEnd(width + 2);
        return `${pad}${wrap(ANSI.dim)(key)}${value}`;
      });
    },
  };
}

export function formatCount(value) {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num)) return String(value ?? 0);
  return num.toLocaleString('en-US');
}

export function formatTimestamp(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

export function formatShortDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 10);
  return date.toISOString().slice(0, 10);
}
