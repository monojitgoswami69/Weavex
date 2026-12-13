import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { isEligibleFile, isSourceCodeFile, loadIgnoreRules } from './intake.mjs';
import { sanitizeString } from './sanitize.mjs';

const MAX_FILE_BYTES = 512 * 1024;
const MAX_SOURCE_LINES = 60;
const MAX_SOURCE_CHARS = 3_500;
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const SECRET_ASSIGNMENT = /(['"]?\b[\w-]*(?:key|token|password|passwd|pwd|secret|credential|authorization|cookie|session|dsn|connection[_-]?string)[\w-]*\b['"]?(?:\s*:\s*[\w<>.\[\] |?]+\s*=|\s*[:=])\s*)(["'`])(?:\\[\s\S]|(?!\2)[^\\])*\2/gi;

export function sanitizeEnrichmentText(text, providerKey) {
  const redacted = text
    .replace(PRIVATE_KEY_BLOCK, (value) => '[REDACTED]' + value.replace(/[^\n]/g, ''))
    .replace(SECRET_ASSIGNMENT, (match, prefix, quote) => {
      const linePadding = match.slice(prefix.length).replace(/[^\n]/g, '');
      return `${prefix}${quote}[REDACTED]${linePadding}${quote}`;
    });
  return redacted.split('\n')
    .map((line) => sanitizeString(providerKey ? line.replaceAll(providerKey, '[REDACTED]') : line))
    .join('\n');
}

export function createSourceReader(root, providerKey) {
  if (!root) return () => null;
  let repository;
  let ignoreRules;
  try {
    if (!lstatSync(root).isDirectory()) return () => null;
    repository = realpathSync(root);
    try {
      if (!lstatSync(path.join(repository, '.weavexignore')).isFile()) return () => null;
    } catch (error) {
      if (error.code !== 'ENOENT') return () => null;
    }
    ignoreRules = loadIgnoreRules(repository);
  } catch {
    return () => null;
  }

  return (node, files) => {
    const { file, line, endLine } = node;
    if (typeof file !== 'string' || file.includes('\\') || path.posix.normalize(file) !== file) return null;
    if (!isSourceCodeFile(file) || !isEligibleFile(file, ignoreRules) || !Object.hasOwn(files ?? {}, file)) return null;
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(endLine) || line < 1 || endLine < line) return null;
    const absolute = path.join(repository, file);
    let fd;
    try {
      // Comparing the full resolved path rejects symlinked files and parents.
      if (realpathSync(absolute) !== absolute || !lstatSync(absolute).isFile()) return null;
      fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      const current = lstatSync(absolute);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES || stat.ino !== current.ino || stat.dev !== current.dev
        || realpathSync(absolute) !== absolute) return null;

      const bytes = Buffer.alloc(stat.size + 1);
      let count = 0;
      while (count < bytes.length) {
        const read = readSync(fd, bytes, count, bytes.length - count, null);
        if (!read) break;
        count += read;
      }
      if (count !== stat.size) return null;
      const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count));
      if (source.includes('\0') || createHash('sha256').update(source).digest('hex') !== files[file]) return null;

      const lines = source.split(/\r?\n/);
      if (endLine > lines.length) return null;
      // Redact multiline values before selecting lines so a range cannot expose the
      // middle of a secret. Pad redactions to preserve line offsets.
      const sanitized = sanitizeEnrichmentText(source, providerKey).split(/\r?\n/);
      const lastLine = Math.min(endLine, line + MAX_SOURCE_LINES - 1);
      const excerpt = sanitized.slice(line - 1, lastLine).join('\n');
      if (!excerpt.trim()) return null;
      return {
        startLine: line,
        endLine: lastLine,
        text: excerpt.slice(0, MAX_SOURCE_CHARS),
        truncated: lastLine < endLine || excerpt.length > MAX_SOURCE_CHARS,
      };
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
}
