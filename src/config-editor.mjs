import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

/**
 * Safe, zero-dependency JSON, JSONC (comment-preserving), and TOML (comment/section-preserving)
 * editors with strict validation, timestamped backups, atomic temp+rename writes, and safe permissions.
 */

export function formatBackupTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Strip JS-style comments and trailing commas strictly outside quoted strings so JSONC files
 * can be validated cleanly via JSON.parse.
 */
export function stripJsoncCommentsAndTrailingCommas(input) {
  let out = '';
  let inString = false;
  let escapeNext = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      } else if (ch === '\n' || ch === '\r') {
        out += ch;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === '\\') {
        escapeNext = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    out += ch;
  }

  // Strip trailing commas before `}` or `]` outside quoted strings
  let clean = '';
  inString = false;
  escapeNext = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      clean += ch;
      if (escapeNext) escapeNext = false;
      else if (ch === '\\') escapeNext = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    clean += ch;
  }
  return clean;
}

export function hasJsonComments(input) {
  let inString = false;
  let escapeNext = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      if (escapeNext) escapeNext = false;
      else if (ch === '\\') escapeNext = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '/' && (next === '/' || next === '*')) return true;
  }
  return false;
}

export function parseJsonConfig(rawText, { allowComments = false } = {}) {
  // Strip a UTF-8 BOM so Windows-edited configs parse cleanly (ST-15).
  const text = String(rawText ?? '').replace(/^\uFEFF/, '');
  if (!text.trim()) return { ok: true, value: {}, empty: true };
  try {
    const source = allowComments ? stripJsoncCommentsAndTrailingCommas(text) : text;
    // A comment-only JSONC file is a valid empty config (ST-15).
    if (allowComments && !source.trim()) return { ok: true, value: {}, empty: true };
    const parsed = JSON.parse(source);
    if (!isPlainObject(parsed)) {
      return { ok: false, error: 'Root JSON value must be an object' };
    }
    return { ok: true, value: parsed, empty: false };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Scan raw JSON/JSONC text for a top-level (or nested) `{ ... }` object span and locate direct
 * properties `{ key, keyStart, valStart, valEnd, entryStart, entryEnd }` outside strings/comments.
 */
function scanObjectProperties(text, openBraceIdx) {
  let i = openBraceIdx + 1;
  const props = [];
  const len = text.length;

  const skipWsAndComments = () => {
    while (i < len) {
      const ch = text[i];
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === '/' && text[i + 1] === '/') {
        i += 2;
        while (i < len && text[i] !== '\n' && text[i] !== '\r') i++;
        continue;
      }
      if (ch === '/' && text[i + 1] === '*') {
        i += 2;
        while (i < len && !(text[i] === '*' && text[i + 1] === '/')) i++;
        i += 2;
        continue;
      }
      break;
    }
  };

  const skipString = () => {
    const start = i;
    i++; // opening quote
    while (i < len) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '"') { i++; break; }
      i++;
    }
    return JSON.parse(text.slice(start, i));
  };

  const skipValue = () => {
    skipWsAndComments();
    const ch = text[i];
    if (ch === '"') { skipString(); return; }
    if (ch === '{' || ch === '[') {
      const open = ch;
      const close = ch === '{' ? '}' : ']';
      let depth = 1;
      i++;
      while (i < len && depth > 0) {
        const c = text[i];
        if (c === '"') { skipString(); continue; }
        if (c === '/' && text[i + 1] === '/') {
          i += 2;
          while (i < len && text[i] !== '\n' && text[i] !== '\r') i++;
          continue;
        }
        if (c === '/' && text[i + 1] === '*') {
          i += 2;
          while (i < len && !(text[i] === '*' && text[i + 1] === '/')) i++;
          i += 2;
          continue;
        }
        if (c === open) depth++;
        else if (c === close) depth--;
        i++;
      }
      return;
    }
    while (i < len && !/[\s,}\]]/.test(text[i])) i++;
  };

  skipWsAndComments();
  while (i < len && text[i] !== '}') {
    if (text[i] === ',') { i++; skipWsAndComments(); continue; }
    if (text[i] !== '"') break;
    const keyStart = i;
    const key = skipString();
    skipWsAndComments();
    if (text[i] !== ':') break;
    i++;
    skipWsAndComments();
    const valStart = i;
    skipValue();
    const valEnd = i;
    let entryStart = keyStart;
    // Include leading indentation on the same line if removal needs clean line cleanup
    let ls = keyStart;
    while (ls > 0 && (text[ls - 1] === ' ' || text[ls - 1] === '\t')) ls--;
    if (ls === 0 || text[ls - 1] === '\n' || text[ls - 1] === '\r') entryStart = ls;

    props.push({ key, keyStart, valStart, valEnd, entryStart, entryEnd: valEnd });
    skipWsAndComments();
    if (text[i] === ',') i++;
    skipWsAndComments();
  }
  return { closeBraceIdx: i, props };
}

function findRootBrace(text) {
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '{') return i;
    break;
  }
  return -1;
}

function formatIndentedBlock(value, baseIndent) {
  const raw = JSON.stringify(value, null, 2);
  const lines = raw.split('\n');
  return lines.map((line, idx) => (idx === 0 ? line : `${baseIndent}${line}`)).join('\n');
}

function lineIndentAt(text, pos) {
  let i = pos;
  while (i > 0 && text[i - 1] !== '\n' && text[i - 1] !== '\r') i--;
  const match = /^([ \t]*)/.exec(text.slice(i, pos));
  return match ? match[1] : '  ';
}

function removePropertyInObjectText(text, openBraceIdx, targetKey) {
  const { closeBraceIdx, props } = scanObjectProperties(text, openBraceIdx);
  const idx = props.findIndex((p) => p.key === targetKey);
  if (idx < 0) return { changed: false, text };

  const prop = props[idx];
  const afterVal = text.slice(prop.valEnd, closeBraceIdx);
  const commaMatch = /^[ \t]*(?:\/\/[^\r\n]*)?,?/.exec(afterVal);
  // Check specifically for trailing comma right after value (before newline/comment)
  const directComma = /^([ \t]*),/.exec(text.slice(prop.valEnd, closeBraceIdx));
  if (props.length === 1) {
    // Only property inside object
    let removeEnd = prop.valEnd;
    if (directComma) removeEnd += directComma[0].length;
    if (text[removeEnd] === '\r') removeEnd++;
    if (text[removeEnd] === '\n') removeEnd++;
    return {
      changed: true,
      text: text.slice(0, prop.entryStart) + text.slice(removeEnd),
    };
  }
  if (idx < props.length - 1) {
    let removeEnd = prop.valEnd;
    if (directComma) removeEnd += directComma[0].length;
    while (removeEnd < closeBraceIdx && (text[removeEnd] === ' ' || text[removeEnd] === '\t')) removeEnd++;
    if (text[removeEnd] === '\r') removeEnd++;
    if (text[removeEnd] === '\n') removeEnd++;
    return {
      changed: true,
      text: text.slice(0, prop.entryStart) + text.slice(removeEnd),
    };
  }
  // Last property when earlier properties exist: also strip trailing comma after previous property
  const prev = props[idx - 1];
  let prevCommaPos = -1;
  for (let k = prev.valEnd; k < prop.keyStart; k++) {
    if (text[k] === ',') { prevCommaPos = k; break; }
  }
  let removeEnd = prop.valEnd;
  if (directComma) removeEnd += directComma[0].length;
  while (removeEnd < closeBraceIdx && (text[removeEnd] === ' ' || text[removeEnd] === '\t')) removeEnd++;
  if (text[removeEnd] === '\r') removeEnd++;
  if (text[removeEnd] === '\n') removeEnd++;
  if (prevCommaPos >= 0) {
    return {
      changed: true,
      text: text.slice(0, prevCommaPos) + text.slice(prevCommaPos + 1, prop.entryStart) + text.slice(removeEnd),
    };
  }
  return {
    changed: true,
    text: text.slice(0, prop.entryStart) + text.slice(removeEnd),
  };
}

function upsertPropertyInObjectText(text, openBraceIdx, targetKey, entryValue) {
  const { closeBraceIdx, props } = scanObjectProperties(text, openBraceIdx);
  const existing = props.find((p) => p.key === targetKey);
  if (existing) {
    const indent = lineIndentAt(text, existing.keyStart);
    const replacement = formatIndentedBlock(entryValue, indent);
    return text.slice(0, existing.valStart) + replacement + text.slice(existing.valEnd);
  }
  const outerIndent = lineIndentAt(text, openBraceIdx);
  const childIndent = outerIndent + '  ';
  const entryText = `${childIndent}${JSON.stringify(targetKey)}: ${formatIndentedBlock(entryValue, childIndent)}`;
  if (!props.length) {
    const inner = text.slice(openBraceIdx + 1, closeBraceIdx);
    const trimmedInner = inner.replace(/\s+$/, '');
    const beforeClose = trimmedInner ? `${trimmedInner}\n` : '\n';
    return `${text.slice(0, openBraceIdx + 1)}${beforeClose}${entryText}\n${outerIndent}${text.slice(closeBraceIdx)}`;
  }
  const last = props.at(-1);
  // Check whether last property already has a trailing comma
  let scan = last.valEnd;
  let hasComma = false;
  while (scan < closeBraceIdx) {
    const ch = text[scan];
    if (ch === ',') { hasComma = true; break; }
    if (ch === '/' && text[scan + 1] === '/') {
      while (scan < closeBraceIdx && text[scan] !== '\n') scan++;
      continue;
    }
    if (ch === '/' && text[scan + 1] === '*') {
      scan += 2;
      while (scan < closeBraceIdx && !(text[scan] === '*' && text[scan + 1] === '/')) scan++;
      scan += 2;
      continue;
    }
    if (!/\s/.test(ch)) break;
    scan++;
  }
  let insertAt = hasComma ? scan + 1 : last.valEnd;
  let prefix = hasComma ? text.slice(0, insertAt) : `${text.slice(0, insertAt)},`;
  // Keep any same-line trailing comment attached to the previous property before inserting the new entry.
  const restBeforeClose = text.slice(insertAt, closeBraceIdx);
  const sameLineMatch = /^[ \t]*(?:\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)[ \t]*(?:\r?\n)?/.exec(restBeforeClose);
  let consumed = 0;
  if (sameLineMatch) {
    prefix += sameLineMatch[0];
    consumed = sameLineMatch[0].length;
  }
  const mid = restBeforeClose.slice(consumed);
  const needsNewlineBefore = !prefix.endsWith('\n') && !mid.startsWith('\n') && !mid.startsWith('\r\n');
  const tail = mid.trim().length ? mid : '';
  return `${prefix}${needsNewlineBefore ? '\n' : ''}${entryText}\n${outerIndent}${tail}${text.slice(closeBraceIdx)}`;
}

/**
 * Edit a JSON/JSONC file cleanly, preserving comments and unrelated keys when JSONC comments exist,
 * and refusing to touch malformed files or mismatched container types.
 */
export function computeJsonConfigEdit({
  currentText,
  containerPath,
  entryKey,
  entryValue, // null/undefined removes the key
  allowComments = false,
  scaffold = {},
}) {
  const parsed = parseJsonConfig(currentText, { allowComments });
  if (!parsed.ok) {
    return { ok: false, error: `Malformed JSON${allowComments ? 'C' : ''}: ${parsed.error}` };
  }

  const rootObj = parsed.value;
  // Walk/validate container path (e.g. ['mcpServers'] or ['servers'] or ['mcp'])
  let cur = rootObj;
  for (const seg of containerPath) {
    if (cur[seg] !== undefined && !isPlainObject(cur[seg])) {
      return { ok: false, error: `Expected "${containerPath.join('.')}" to be an object` };
    }
    cur = cur[seg] ?? {};
  }

  const removing = entryValue == null;
  const currentEntry = cur[entryKey];
  if (removing && currentEntry === undefined) {
    return { ok: true, changed: false, nextText: currentText ?? '' };
  }
  if (!removing && currentEntry !== undefined && JSON.stringify(currentEntry) === JSON.stringify(entryValue)) {
    return { ok: true, changed: false, nextText: currentText ?? '' };
  }

  if (currentText && hasJsonComments(currentText) && !parsed.empty) {
    // Comment-preserving minimal splice for JSONC
    const rootBrace = findRootBrace(currentText);
    if (rootBrace < 0) return { ok: false, error: 'Could not locate root JSON object' };
    let containerBrace = rootBrace;
    let working = currentText;
    for (let s = 0; s < containerPath.length; s++) {
      const seg = containerPath[s];
      const scanned = scanObjectProperties(working, containerBrace);
      const found = scanned.props.find((p) => p.key === seg);
      if (!found) {
        if (removing) return { ok: true, changed: false, nextText: currentText };
        let nested = { [entryKey]: entryValue };
        for (let r = containerPath.length - 1; r > s; r--) nested = { [containerPath[r]]: nested };
        working = upsertPropertyInObjectText(working, containerBrace, seg, nested);
        containerBrace = -1;
        break;
      }
      containerBrace = found.valStart;
    }
    if (containerBrace >= 0) {
      if (removing) {
        const res = removePropertyInObjectText(working, containerBrace, entryKey);
        working = res.text;
      } else {
        working = upsertPropertyInObjectText(working, containerBrace, entryKey, entryValue);
      }
    }
    if (!working.endsWith('\n')) working += '\n';
    const verify = parseJsonConfig(working, { allowComments });
    if (!verify.ok) return { ok: false, error: `Refused invalid JSONC result: ${verify.error}` };
    return { ok: true, changed: working !== currentText, nextText: working };
  }

  // Standard clean JSON rewrite (preserves all unrelated keys in order)
  const nextObj = parsed.empty ? structuredClone(scaffold) : structuredClone(rootObj);
  let targetContainer = nextObj;
  for (const seg of containerPath) {
    if (!isPlainObject(targetContainer[seg])) {
      if (removing) return { ok: true, changed: false, nextText: currentText ?? '' };
      targetContainer[seg] = {};
    }
    targetContainer = targetContainer[seg];
  }
  if (removing) {
    delete targetContainer[entryKey];
  } else {
    targetContainer[entryKey] = structuredClone(entryValue);
  }
  const nextText = JSON.stringify(nextObj, null, 2) + '\n';
  return { ok: true, changed: nextText !== (currentText ?? ''), nextText };
}

/**
 * Quote-aware TOML line scanner shared by validation and header parsing (C-CFG-01).
 * Tracks multiline strings and bracket depth across lines, strips trailing `#`
 * comments outside quotes, and reports per-line syntax errors. `bracketDepth`
 * in each state is the depth AFTER processing that line.
 */
/**
 * Escape-aware search for the closing `"""` of a multiline basic string starting
 * at `from`. A `"""` preceded by an odd number of consecutive backslashes is
 * escaped content, not a close: each backslash consumes exactly the next char,
 * so pairing consecutive backslashes yields the correct parity (F-CFG-01).
 * Multiline literal strings (`'''`) have no escapes and use indexOf instead.
 */
function findTomlBasicStringClose(line, from) {
  let j = from;
  while (j < line.length) {
    if (line[j] === '\\') { j += 2; continue; }
    if (line[j] === '"' && line[j + 1] === '"' && line[j + 2] === '"') return j;
    j++;
  }
  return -1;
}

function scanTomlLines(rawText) {
  const text = String(rawText ?? '');
  const lines = text.split(/\r?\n/);
  let inMultiline = null; // `'''` or `"""`
  let bracketDepth = 0;
  const states = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (inMultiline) {
      // Escape-aware close for basic strings; literal strings have no escapes.
      const closed = inMultiline === '"""'
        ? findTomlBasicStringClose(line, 0) >= 0
        : line.includes(inMultiline);
      if (closed) inMultiline = null;
      states.push({ idx, clean: '', skipped: true, bracketDepth, inMultiline, error: null });
      continue;
    }

    let trimmed = '';
    // Strip trailing # comment outside quotes cleanly
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inSingle) {
        trimmed += ch;
        if (ch === '\'') inSingle = false;
        continue;
      }
      if (inDouble) {
        trimmed += ch;
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inDouble = false;
        continue;
      }
      if (ch === '#' && bracketDepth === 0) break;
      if (ch === '#' && bracketDepth > 0) break;
      if (ch === '\'' && line.slice(i, i + 3) === '\'\'\'') {
        const closeSameLine = line.indexOf('\'\'\'', i + 3);
        if (closeSameLine >= 0) {
          trimmed += line.slice(i, closeSameLine + 3);
          i = closeSameLine + 2;
          continue;
        }
        inMultiline = '\'\'\'';
        i += 2;
        trimmed += '\'\'\'';
        continue;
      }
      if (ch === '"' && line.slice(i, i + 3) === '"""') {
        const closeSameLine = findTomlBasicStringClose(line, i + 3);
        if (closeSameLine >= 0) {
          trimmed += line.slice(i, closeSameLine + 3);
          i = closeSameLine + 2;
          continue;
        }
        inMultiline = '"""';
        i += 2;
        trimmed += '"""';
        continue;
      }
      if (ch === '\'') inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (ch === '[' || ch === '{') bracketDepth++;
      else if (ch === ']' || ch === '}') bracketDepth--;
      trimmed += ch;
    }

    const error = (inSingle || inDouble || bracketDepth < 0)
      ? `Malformed TOML syntax on line ${idx + 1}`
      : null;
    states.push({ idx, clean: trimmed.trim(), skipped: false, bracketDepth, inMultiline, error });
  }

  return { states, final: { inMultiline, bracketDepth } };
}

/**
 * Validate basic TOML syntax safely without executing anything.
 * Rejects unclosed quotes, unclosed inline arrays/tables, invalid table headers,
 * lines lacking `=` inside sections, and conflicting `[mcp_servers]` non-table assignments.
 */
export function validateTomlSyntax(rawText) {
  const { states, final } = scanTomlLines(rawText);
  for (const st of states) {
    if (st.skipped) continue;
    if (st.error) return { ok: false, error: st.error };
    const clean = st.clean;
    if (!clean) continue;

    if (st.bracketDepth === 0 && clean.startsWith('[')) {
      const match = /^\[{1,2}\s*[A-Za-z0-9_.-]+(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"[^"]+"|'[^']+'))*\s*\]{1,2}$/.test(clean);
      if (!match) {
        return { ok: false, error: `Invalid TOML table header on line ${st.idx + 1}: ${clean}` };
      }
      continue;
    }

    if (st.bracketDepth > 0) continue;
    // Top-level or table key = value assignment (if closing bracket ended earlier on this line)
    if (clean.endsWith(']') || clean.endsWith('}')) {
      if (clean.includes('=') || /^[A-Za-z0-9_.\-"']+\s*=/.test(clean) || st.bracketDepth === 0) {
        // Either closing a multi-line array/inline-table or single-line assignment
        continue;
      }
    }
    if (!/^(?:[A-Za-z0-9_-]+|"[^"]+"|'[^']+')\s*(?:\.\s*(?:[A-Za-z0-9_-]+|"[^"]+"|'[^']+'))*\s*=\s*.+$/.test(clean)) {
      return { ok: false, error: `Invalid TOML entry on line ${st.idx + 1}: ${clean}` };
    }
  }

  if (final.inMultiline || final.bracketDepth !== 0) {
    return { ok: false, error: 'Unclosed TOML string or bracket' };
  }
  return { ok: true };
}

/**
 * Unescape a TOML basic-string key segment. Unknown/invalid escapes are kept
 * verbatim so the header still parses as a section boundary: treating it as a
 * non-header line would let edits overshoot into unrelated tables (C-CFG-01).
 */
function unescapeTomlBasicKey(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = raw[i + 1];
    switch (next) {
      case 'b': out += '\b'; i++; continue;
      case 't': out += '\t'; i++; continue;
      case 'n': out += '\n'; i++; continue;
      case 'f': out += '\f'; i++; continue;
      case 'r': out += '\r'; i++; continue;
      case '"': out += '"'; i++; continue;
      case '\\': out += '\\'; i++; continue;
      default: break;
    }
    if (next === 'u' || next === 'U') {
      const len = next === 'u' ? 4 : 8;
      const hex = raw.slice(i + 2, i + 2 + len);
      if (hex.length === len && /^[0-9a-fA-F]+$/.test(hex)) {
        const code = parseInt(hex, 16);
        if (code <= 0x10FFFF && !(code >= 0xD800 && code <= 0xDFFF)) {
          out += String.fromCodePoint(code);
          i += 1 + len;
          continue;
        }
      }
    }
    out += ch + (next ?? '');
    if (next !== undefined) i++;
  }
  return out;
}

/**
 * Parse a TOML table header line into canonical (unquoted) key segments.
 * Quote-aware: `#` inside quoted keys is not a comment, quoted keys may contain
 * `[`, `]`, or whitespace, and quoted segments are unquoted so that
 * `[mcp_servers."weavex"]` compares equal to `[mcp_servers.weavex]`.
 * Returns `{ keys, arrayTable }`, or null when the line is not a table header.
 */
function parseTomlHeaderKeys(line) {
  const { states } = scanTomlLines(line);
  const st = states[0];
  if (!st || st.skipped || st.error) return null;
  const clean = st.clean;
  const arrayTable = clean.startsWith('[[') && clean.endsWith(']]');
  if (!arrayTable && !(clean.startsWith('[') && clean.endsWith(']'))) return null;
  const inner = clean.slice(arrayTable ? 2 : 1, arrayTable ? -2 : -1);
  const keys = splitTomlKeyPath(inner);
  return keys ? { keys, arrayTable } : null;
}

/**
 * Tokenize a dotted TOML key path into canonical (unquoted) segments. Shared by
 * table headers and dotted-key assignments so both recognize quoted keys and
 * compare canonically (D-CFG-01). Returns null on malformed input.
 */
function splitTomlKeyPath(inner) {
  const keys = [];
  let i = 0;
  const n = inner.length;
  const skipWs = () => { while (i < n && /\s/.test(inner[i])) i++; };
  for (;;) {
    skipWs();
    if (i >= n) return null;
    const ch = inner[i];
    let key;
    if (ch === '"') {
      let j = i + 1;
      let raw = '';
      while (j < n) {
        const c = inner[j];
        if (c === '\\' && j + 1 < n) { raw += c + inner[j + 1]; j += 2; continue; }
        if (c === '"') break;
        raw += c;
        j++;
      }
      if (j >= n) return null; // unclosed quoted key
      key = unescapeTomlBasicKey(raw);
      i = j + 1;
    } else if (ch === '\'') {
      const j = inner.indexOf('\'', i + 1);
      if (j < 0) return null;
      key = inner.slice(i + 1, j);
      i = j + 1;
    } else if (/[A-Za-z0-9_-]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_-]/.test(inner[j])) j++;
      key = inner.slice(i, j);
      i = j;
    } else {
      return null;
    }
    keys.push(key);
    skipWs();
    if (i >= n) break;
    if (inner[i] !== '.') return null;
    i++;
  }
  return keys.length ? keys : null;
}

/**
 * Return the canonical path of a duplicated/conflicting TOML table declaration,
 * or null. Repeated `[[array]]` tables are legal; re-declaring a `[table]`
 * (including via a quoted key that canonicalizes to the same path) is invalid
 * TOML that validateTomlSyntax alone does not catch (C-CFG-01).
 * Also flags a `[table]` header that re-declares a table created implicitly by
 * dotted keys or an inline table, or extends an inline table (D-CFG-01).
 */
function findDuplicateTomlTable(rawText) {
  const text = String(rawText ?? '');
  const lines = text.split(/\r?\n/);
  const { states } = scanTomlLines(text);
  const seen = new Map(); // explicit canonical path -> 'table' | 'array'
  const dottedCreated = new Set(); // paths created as intermediates of dotted keys
  const inlinePaths = new Set(); // paths assigned a (closed) inline table
  const pathStr = (keys) => JSON.stringify(keys);
  const hasInlinePrefix = (keys) => {
    for (let i = 1; i < keys.length; i++) if (inlinePaths.has(pathStr(keys.slice(0, i)))) return true;
    return false;
  };
  let context = [];
  for (let i = 0; i < lines.length; i++) {
    const st = states[i];
    if (st.skipped || st.error) continue;
    const depthBefore = i > 0 ? states[i - 1].bracketDepth : 0;
    const multilineBefore = i > 0 ? states[i - 1].inMultiline : null;
    if (depthBefore !== 0 || multilineBefore) continue;
    const header = tomlHeaderAt(states, i);
    if (header) {
      context = header.keys;
      const path = pathStr(header.keys);
      const kind = header.arrayTable ? 'array' : 'table';
      const prev = seen.get(path);
      if (prev !== undefined && (prev === 'table' || kind === 'table')) return header.keys.join('.');
      if (dottedCreated.has(path) || inlinePaths.has(path) || hasInlinePrefix(header.keys)) return header.keys.join('.');
      if (prev === undefined) seen.set(path, kind);
      continue;
    }
    const asg = parseTomlAssignment(st.clean);
    if (!asg) continue;
    let end = i;
    while (end + 1 < lines.length && (states[end].bracketDepth > 0 || states[end].inMultiline)) end++;
    const full = [...context, ...asg.keys];
    if (asg.inline) inlinePaths.add(pathStr(full));
    for (let k = 1; k < asg.keys.length; k++) dottedCreated.add(pathStr([...context, ...asg.keys.slice(0, k)]));
    i = end;
  }
  return null;
}

/**
 * Header keys at line `i`, honoring multiline values: a table header only exists
 * at bracket depth 0 outside multiline strings (the validator's own rule), so
 * continuation lines like `["nested"]` inside a multiline array are not headers.
 */
function tomlHeaderAt(states, i) {
  const st = states[i];
  if (!st || st.skipped || st.error || st.bracketDepth !== 0 || !st.clean.startsWith('[')) return null;
  return parseTomlHeaderKeys(st.clean);
}

/**
 * Parse a comment-stripped TOML assignment (`key.path = value`) into canonical
 * key segments plus the raw value text. Quote-aware: `=` inside a quoted key is
 * not the separator. Returns null when the line is not an assignment.
 */
function parseTomlAssignment(clean) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let eq = -1;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inSingle) { if (ch === '\'') inSingle = false; continue; }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '\'') inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '=') { eq = i; break; }
  }
  if (eq < 0) return null;
  const keys = splitTomlKeyPath(clean.slice(0, eq).trim());
  if (!keys) return null;
  const valueText = clean.slice(eq + 1).trim();
  return { keys, valueText, inline: valueText.startsWith('{') };
}

/**
 * Collect explicit headers and top-level assignments (with multiline-value spans)
 * in document order, resolving each assignment's full canonical key path against
 * its current table context. Implicit tables created by dotted keys / inline
 * tables are derived from these assignments (D-CFG-01).
 */
function collectTomlDefinitions(rawText) {
  const text = String(rawText ?? '');
  const lines = text.split(/\r?\n/);
  const { states } = scanTomlLines(text);
  const headers = [];
  const assignments = [];
  let context = [];
  for (let i = 0; i < lines.length; i++) {
    const st = states[i];
    if (st.skipped || st.error) continue;
    const depthBefore = i > 0 ? states[i - 1].bracketDepth : 0;
    const multilineBefore = i > 0 ? states[i - 1].inMultiline : null;
    if (depthBefore !== 0 || multilineBefore) continue; // continuation of a multiline value
    const header = tomlHeaderAt(states, i);
    if (header) {
      context = header.keys;
      headers.push({ idx: i, keys: header.keys, arrayTable: header.arrayTable });
      continue;
    }
    const asg = parseTomlAssignment(st.clean);
    if (!asg) continue;
    let end = i;
    while (end + 1 < lines.length && (states[end].bracketDepth > 0 || states[end].inMultiline)) end++;
    const valueLines = [asg.valueText];
    for (let k = i + 1; k <= end; k++) valueLines.push(states[k].clean);
    assignments.push({
      startLine: i,
      endLine: end + 1,
      context: [...context],
      keys: [...context, ...asg.keys],
      relKeys: asg.keys,
      inline: asg.inline,
      valueText: valueLines.join('\n').trim(),
    });
    i = end;
  }
  return { lines, states, headers, assignments };
}

/**
 * Best-effort split of a single-line-oriented TOML inline table into its
 * top-level `key = value` pairs (quote/bracket aware). Used only to read
 * command/args/enabled from an implicit inline-table server entry.
 */
function parseTomlInlineTable(valueText) {
  const out = {};
  if (!valueText.startsWith('{')) return out;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  const parts = [];
  let cur = '';
  for (let i = 1; i < valueText.length; i++) {
    const ch = valueText[i];
    if (inSingle) { cur += ch; if (ch === '\'') inSingle = false; continue; }
    if (inDouble) {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '\'') { inSingle = true; cur += ch; continue; }
    if (ch === '"') { inDouble = true; cur += ch; continue; }
    if (ch === '{' || ch === '[') { depth++; cur += ch; continue; }
    if (ch === '}' || ch === ']') {
      if (ch === '}' && depth === 0) { if (cur.trim()) parts.push(cur); break; }
      depth--; cur += ch; continue;
    }
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  for (const part of parts) {
    const asg = parseTomlAssignment(part.trim());
    if (asg && asg.keys.length === 1) out[asg.keys[0]] = asg.valueText;
  }
  return out;
}

function applyTomlEntryValues(entry, cmdVal, argsVal, enVal) {
  if (cmdVal !== undefined) {
    const m = /^\s*("(?:[^"\\]|\\.)*")/.exec(cmdVal);
    if (m) { try { entry.command = JSON.parse(m[1]); } catch {} }
  }
  if (argsVal !== undefined) {
    const m = /^\s*(\[[\s\S]*\])/.exec(argsVal);
    if (m) { try { entry.args = JSON.parse(m[1]); } catch {} }
  }
  if (enVal !== undefined) {
    const m = /^\s*(true|false)\b/.exec(enVal);
    if (m) entry.enabled = m[1] === 'true';
  }
}

/** Read command/args/enabled from implicit (dotted / inline-table) definitions. */
function extractImplicitTomlEntry(defs) {
  const entry = {};
  for (const def of defs) {
    if (def.kind === 'inline') {
      const tbl = parseTomlInlineTable(def.valueText);
      applyTomlEntryValues(entry, tbl.command, tbl.args, tbl.enabled);
    } else if (def.kind === 'dotted' && def.keys.length === 3) {
      const rel = def.keys[2];
      if (rel === 'command') applyTomlEntryValues(entry, def.valueText, undefined, undefined);
      else if (rel === 'args') applyTomlEntryValues(entry, undefined, def.valueText, undefined);
      else if (rel === 'enabled') applyTomlEntryValues(entry, undefined, undefined, def.valueText);
    }
  }
  return entry;
}

/**
 * Implicit definitions of `mcp_servers.<serverName>` via dotted keys or an inline
 * table, excluding assignments already inside an explicit weavex section/subtable.
 * kind: 'dotted' (weavex.<key> = ...), 'inline' (weavex = { ... }), or 'scalar'
 * (weavex = <non-table>, a conflicting definition that must be refused).
 */
function implicitTomlMcpDefs(assignments, serverName) {
  const defs = [];
  for (const a of assignments) {
    if (!(a.keys[0] === 'mcp_servers' && a.keys[1] === serverName)) continue;
    if (a.context.length >= 2 && a.context[0] === 'mcp_servers' && a.context[1] === serverName) continue;
    const kind = a.keys.length === 2 ? (a.inline ? 'inline' : 'scalar') : 'dotted';
    defs.push({ ...a, kind });
  }
  return defs;
}

/**
 * Defense-in-depth (F-CFG-01): return the canonical path of an UNRELATED explicit
 * table (anything other than mcp_servers.<serverName> and its sub-tables) that
 * exists in `beforeText` but is missing from `afterText`, or null. Lets the editor
 * refuse any edit that would silently drop unrelated data (e.g. a scanner
 * overshoot), even if syntax validation and the duplicate recheck both pass.
 */
export function findDroppedUnrelatedTomlTable(beforeText, afterText, serverName) {
  const isTarget = (keys) => keys.length >= 2 && keys[0] === 'mcp_servers' && keys[1] === serverName;
  const before = collectTomlDefinitions(beforeText).headers.filter((h) => !isTarget(h.keys));
  const after = new Set(collectTomlDefinitions(afterText).headers.map((h) => JSON.stringify(h.keys)));
  for (const h of before) {
    const path = JSON.stringify(h.keys);
    if (!after.has(path)) return h.keys.join('.');
  }
  return null;
}

/**
 * Inspect whether `[mcp_servers.<serverName>]` exists in Codex `config.toml` and extract its lines.
 * Header matching is canonical (quoted and bare key segments compare equal), and
 * quoted headers such as `[projects."/path#frag"]` correctly end the section.
 */
export function parseTomlMcpSection(rawText, serverName = 'weavex') {
  const syntax = validateTomlSyntax(rawText);
  if (!syntax.ok) return { ok: false, error: syntax.error };

  const lines = String(rawText ?? '').split(/\r?\n/);
  const { states } = scanTomlLines(rawText);
  let foundStart = -1;
  let foundEnd = -1;
  const captured = [];

  let activeMatch = false;
  for (let i = 0; i < lines.length; i++) {
    const header = tomlHeaderAt(states, i);
    if (header) {
      if (header.keys.length === 2 && header.keys[0] === 'mcp_servers' && header.keys[1] === serverName) {
        if (foundStart < 0) foundStart = i;
        activeMatch = true;
      } else if (activeMatch) {
        foundEnd = i;
        activeMatch = false;
        break;
      }
    }
    if (activeMatch) {
      captured.push(lines[i]);
    }
  }
  if (activeMatch) foundEnd = lines.length;

  const entry = {};
  for (const line of captured) {
    const cmdM = /^\s*command\s*=\s*("(?:[^"\\]|\\.)*")/.exec(line);
    if (cmdM) entry.command = JSON.parse(cmdM[1]);
    const argsM = /^\s*args\s*=\s*(\[[^\]]*\])/.exec(line);
    if (argsM) {
      try { entry.args = JSON.parse(argsM[1]); } catch {}
    }
    const enM = /^\s*enabled\s*=\s*(true|false)\b/.exec(line);
    if (enM) entry.enabled = enM[1] === 'true';
  }

  const explicitExists = foundStart >= 0;
  // Recognize implicit definitions (dotted keys / inline table) so install does
  // not append a conflicting header and removal does not silently no-op (D-CFG-01).
  const { assignments } = collectTomlDefinitions(rawText);
  const implicitDefs = implicitTomlMcpDefs(assignments, serverName);
  if (!explicitExists && implicitDefs.length) {
    return {
      ok: true,
      exists: true,
      implicit: true,
      // Bounding span of the (possibly non-contiguous) implicit definitions.
      startLine: Math.min(...implicitDefs.map((d) => d.startLine)),
      endLine: Math.max(...implicitDefs.map((d) => d.endLine)),
      entry: extractImplicitTomlEntry(implicitDefs),
      implicitDefs,
    };
  }
  return {
    ok: true,
    exists: explicitExists,
    implicit: false,
    startLine: foundStart,
    endLine: foundEnd,
    entry: explicitExists ? entry : null,
    implicitDefs,
  };
}

export function formatTomlMcpSection(serverName, { command, args, enabled = true }) {
  const lines = [
    `[mcp_servers.${serverName}]`,
    `command = ${JSON.stringify(command)}`,
    `args = [${args.map((a) => JSON.stringify(a)).join(', ')}]`,
  ];
  if (enabled !== undefined) lines.push(`enabled = ${enabled ? 'true' : 'false'}`);
  return lines.join('\n');
}

export function computeTomlMcpEdit({ currentText, serverName = 'weavex', entry = null }) {
  const text = String(currentText ?? '');
  const syntax = validateTomlSyntax(text);
  if (!syntax.ok) {
    return { ok: false, error: `Malformed TOML: ${syntax.error}` };
  }

  // Check conflicting top-level assignment `mcp_servers = ...` (non-table)
  const lines = text ? text.split(/\r?\n/) : [];
  const { states } = scanTomlLines(text);
  let currentHeader = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const h = tomlHeaderAt(states, i);
    if (h) { currentHeader = h; continue; }
    if (!currentHeader && /^\s*mcp_servers\s*=/.test(l)) {
      return { ok: false, error: 'Conflicting non-table "mcp_servers" assignment in TOML' };
    }
  }

  const parsed = parseTomlMcpSection(text, serverName);
  if (!parsed.ok) return { ok: false, error: parsed.error };

  // A non-table scalar assigned to the server key is a conflicting definition:
  // refuse rather than corrupt or silently no-op (D-CFG-01).
  if (parsed.implicitDefs.some((d) => d.kind === 'scalar')) {
    return { ok: false, error: `Refused: "mcp_servers.${serverName}" is assigned a non-table value in TOML` };
  }

  const removing = entry == null;
  if (removing) {
    if (!parsed.exists) return { ok: true, changed: false, nextText: text };
    // Remove explicit sections/sub-tables AND implicit (dotted/inline) definitions.
    const skip = new Set();
    for (const d of parsed.implicitDefs) for (let k = d.startLine; k < d.endLine; k++) skip.add(k);
    let nextLines = [];
    let inTarget = false;
    for (let i = 0; i < lines.length; i++) {
      if (skip.has(i)) continue;
      const l = lines[i];
      const h = tomlHeaderAt(states, i);
      if (h) {
        // Canonical segment match: exact section or any sub-table of it.
        inTarget = h.keys.length >= 2 && h.keys[0] === 'mcp_servers' && h.keys[1] === serverName;
      }
      if (!inTarget) nextLines.push(l);
    }
    const cleaned = nextLines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\s*$/, '');
    const nextText = cleaned ? `${cleaned}\n` : '';
    const dropped = findDroppedUnrelatedTomlTable(text, nextText, serverName);
    if (dropped) return { ok: false, error: `Refused: edit would drop unrelated TOML table [${dropped}]` };
    return { ok: true, changed: nextText !== text, nextText };
  }

  const block = formatTomlMcpSection(serverName, entry);
  if (!parsed.exists) {
    const trimmed = text.replace(/\s*$/, '');
    const nextText = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
    const recheck = validateTomlSyntax(nextText);
    if (!recheck.ok) return { ok: false, error: recheck.error };
    const dup = findDuplicateTomlTable(nextText);
    if (dup) return { ok: false, error: `Refused invalid TOML result: duplicate table [${dup}]` };
    const dropped = findDroppedUnrelatedTomlTable(text, nextText, serverName);
    if (dropped) return { ok: false, error: `Refused: edit would drop unrelated TOML table [${dropped}]` };
    return { ok: true, changed: nextText !== text, nextText };
  }

  // Mixed explicit header + implicit dotted/inline definitions is already-invalid
  // TOML that cannot be safely replaced in place; refuse rather than corrupt.
  if (!parsed.implicit && parsed.implicitDefs.length) {
    return { ok: false, error: `Refused: "mcp_servers.${serverName}" is defined both explicitly and implicitly in TOML` };
  }

  // Idempotent: a semantically identical entry makes no change (explicit or implicit).
  const desiredEnabled = entry.enabled ?? true;
  if (
    parsed.entry?.command === entry.command &&
    JSON.stringify(parsed.entry?.args ?? []) === JSON.stringify(entry.args) &&
    (parsed.entry?.enabled ?? true) === desiredEnabled
  ) {
    return { ok: true, changed: false, nextText: text };
  }

  if (parsed.implicit) {
    // Convert the implicit definition to one explicit section: drop the implicit
    // lines and append a single [mcp_servers.<name>] block. Appending at the end
    // never re-declares an existing table or changes other keys' table context.
    const skip = new Set();
    for (const d of parsed.implicitDefs) for (let k = d.startLine; k < d.endLine; k++) skip.add(k);
    const base = lines.filter((_, i) => !skip.has(i)).join('\n').replace(/\s*$/, '');
    const nextText = base ? `${base}\n\n${block}\n` : `${block}\n`;
    const recheck = validateTomlSyntax(nextText);
    if (!recheck.ok) return { ok: false, error: recheck.error };
    const dup = findDuplicateTomlTable(nextText);
    if (dup) return { ok: false, error: `Refused invalid TOML result: duplicate table [${dup}]` };
    const dropped = findDroppedUnrelatedTomlTable(text, nextText, serverName);
    if (dropped) return { ok: false, error: `Refused: edit would drop unrelated TOML table [${dropped}]` };
    return { ok: true, changed: nextText !== text, nextText };
  }

  // Replace existing explicit section in-place (preserving surrounding comments & tables)
  const before = lines.slice(0, parsed.startLine).join('\n').replace(/\s*$/, '');
  const after = lines.slice(parsed.endLine).join('\n').replace(/^\n+/, '');
  const parts = [before, block, after].filter(Boolean);
  const nextText = `${parts.join('\n\n')}\n`;
  const recheck = validateTomlSyntax(nextText);
  if (!recheck.ok) return { ok: false, error: recheck.error };
  const dup = findDuplicateTomlTable(nextText);
  if (dup) return { ok: false, error: `Refused invalid TOML result: duplicate table [${dup}]` };
  const dropped = findDroppedUnrelatedTomlTable(text, nextText, serverName);
  if (dropped) return { ok: false, error: `Refused: edit would drop unrelated TOML table [${dropped}]` };
  return { ok: true, changed: nextText !== text, nextText };
}

// ---------------------------------------------------------------------------
// Advisory cross-process locking (ST-15). A O_EXCL lock file beside the config
// serializes writers; crashed holders are taken over after LOCK_STALE_MS.
// ---------------------------------------------------------------------------
const LOCK_STALE_MS = 10000;
const LOCK_TIMEOUT_MS = 3000;
const TMP_STALE_MS = 60000;

// Synchronous sleep without spinning the event loop.
const lockSleep = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

// Reentrant within this process (nested withConfigLock/writeConfigLock calls);
// the lock file still serializes across processes.
const heldLocks = new Map();

function releaseLockDepth(lockPath) {
  const depth = heldLocks.get(lockPath) ?? 0;
  if (depth <= 1) {
    heldLocks.delete(lockPath);
    try { unlinkSync(lockPath); } catch {}
  } else {
    heldLocks.set(lockPath, depth - 1);
  }
}

function acquireConfigLock(targetPath) {
  const lockPath = `${targetPath}.weavex-lock`;
  const depth = heldLocks.get(lockPath) ?? 0;
  if (depth > 0) {
    heldLocks.set(lockPath, depth + 1);
    return () => releaseLockDepth(lockPath);
  }
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
      heldLocks.set(lockPath, 1);
      return () => releaseLockDepth(lockPath);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) { unlinkSync(lockPath); continue; }
      } catch { continue; }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for the Weavex config lock on ${targetPath}`);
      }
      lockSleep(15 + Math.floor(Math.random() * 25));
    }
  }
}

/**
 * Run `fn` while holding the advisory config lock. Callers that read-edit-write
 * a config can wrap the WHOLE cycle so concurrent edits re-read fresh content.
 */
export function withConfigLock(targetPath, fn) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const release = acquireConfigLock(targetPath);
  try { return fn(); } finally { release(); }
}

/** Remove crash-litter temp files from earlier interrupted writes (ST-15). */
function sweepStaleTmpFiles(dir, base, now = new Date()) {
  const prefix = `.${base}.weavex-tmp-`;
  let entries = [];
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isFile() && now.getTime() - st.mtimeMs > TMP_STALE_MS) unlinkSync(full);
    } catch { /* vanished or unreadable: leave alone */ }
  }
}

/**
 * Three-way merge of clean-JSON config texts: `base` is what the caller read,
 * `theirs` is the current disk content, `ours` is the caller's edited text.
 * Disjoint concurrent edits are both preserved; conflicting edits to the same
 * key keep ours. Returns null when a safe merge is impossible (JSONC comments,
 * malformed text) so the caller falls back to a locked overwrite.
 */
export function mergeJsonConfigTexts(baseText, theirsText, oursText) {
  if (hasJsonComments(theirsText) || hasJsonComments(oursText)) return null;
  const base = parseJsonConfig(baseText);
  const theirs = parseJsonConfig(theirsText);
  const ours = parseJsonConfig(oursText);
  if (!base.ok || !theirs.ok || !ours.ok) return null;
  const merged = mergeJsonObjects(base.value, ours.value, theirs.value);
  return JSON.stringify(merged, null, 2) + '\n';
}

function mergeJsonObjects(base, ours, theirs) {
  const out = { ...theirs };
  const baseObj = isPlainObject(base) ? base : {};
  for (const key of Object.keys(ours)) {
    const o = ours[key];
    const b = baseObj[key];
    const t = theirs[key];
    if (JSON.stringify(o) === JSON.stringify(b)) {
      // Ours left this key alone: take whatever theirs did (including deletion).
      if (t === undefined) delete out[key];
      else out[key] = t;
    } else if (isPlainObject(o) && isPlainObject(t) && isPlainObject(b)) {
      out[key] = mergeJsonObjects(b, o, t);
    } else {
      out[key] = o;
    }
  }
  // Keys ours deleted: honor the deletion unless theirs concurrently changed them.
  for (const key of Object.keys(baseObj)) {
    if (!Object.hasOwn(ours, key) && Object.hasOwn(out, key)) {
      if (JSON.stringify(theirs[key]) === JSON.stringify(baseObj[key])) delete out[key];
    }
  }
  return out;
}

/**
 * Safely create a timestamped backup of an existing file and atomically write new contents
 * using a same-directory temp file + rename, under an advisory lock, with fsync
 * of the temp file and directory. Pass `baseText` (the content the edit was
 * computed from) to merge concurrent disjoint edits instead of losing them.
 */
export function writeConfigAtomic(targetPath, content, {
  scope = 'project',
  createBackup = true,
  now = new Date(),
  baseText = undefined,
} = {}) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const release = acquireConfigLock(targetPath);
  try {
    sweepStaleTmpFiles(dir, basename(targetPath), now);

    let nextContent = content;
    if (baseText !== undefined && existsSync(targetPath)) {
      const currentText = readFileSync(targetPath, 'utf8');
      if (currentText !== baseText) {
        const merged = mergeJsonConfigTexts(baseText, currentText, content);
        if (merged !== null) nextContent = merged;
      }
    }

    let existingMode = null;
    let backupPath = null;
    if (existsSync(targetPath)) {
      const st = statSync(targetPath);
      if (!st.isFile()) {
        throw new Error(`Target config path exists and is not a file: ${targetPath}`);
      }
      existingMode = st.mode & 0o777;
      if (createBackup) {
        backupPath = `${targetPath}.bak.${formatBackupTimestamp(now)}`;
        copyFileSync(targetPath, backupPath);
        if (existingMode !== null) {
          try { chmodSync(backupPath, existingMode); } catch {}
        }
      }
    }

    const mode = existingMode ?? (scope === 'user' ? 0o600 : 0o644);
    const tmpFile = join(dir, `.${basename(targetPath)}.weavex-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      writeFileSync(tmpFile, nextContent, { encoding: 'utf8', mode });
      try { chmodSync(tmpFile, mode); } catch {}
      // Durability: flush the temp file before rename, then the directory entry.
      const fd = openSync(tmpFile, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmpFile, targetPath);
      try {
        const dirFd = openSync(dir, 'r');
        try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      } catch { /* directory fsync unsupported on some platforms */ }
    } catch (err) {
      try { unlinkSync(tmpFile); } catch {}
      throw err;
    }

    return { targetPath, backupPath, mode };
  } finally {
    release();
  }
}
