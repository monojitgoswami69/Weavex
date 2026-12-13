import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  EXTRA_EXTENSIONS,
  MAX_EXTRA_BYTES,
  isEligibleFile,
  isSourceCodeFile,
  loadIgnoreRules,
  runGit,
} from './intake.mjs';

const GUARD_START = '# >>> weavex-guard >>>';
const GUARD_END = '# <<< weavex-guard <<<';

function isBinaryBuffer(buf) {
  const sample = buf.subarray(0, 8192);
  return sample.includes(0);
}

/**
 * Inspect `core.hooksPath` configuration source and resolve the hooks directory.
 */
export function resolveHooksInfo(root) {
  const absRoot = path.resolve(root);
  let localHooksPath = null;
  let effectiveHooksPath = null;
  try {
    localHooksPath = runGit(absRoot, ['config', '--local', '--get', 'core.hooksPath'], { encoding: 'utf8' }).trim() || null;
  } catch {}
  try {
    effectiveHooksPath = runGit(absRoot, ['config', '--get', 'core.hooksPath'], { encoding: 'utf8' }).trim() || null;
  } catch {}
  const raw = runGit(absRoot, ['rev-parse', '--git-path', 'hooks'], { encoding: 'utf8' }).trim();
  const hooksDir = path.isAbsolute(raw) ? raw : path.resolve(absRoot, raw);
  const source = localHooksPath ? 'local' : effectiveHooksPath ? 'global' : 'default';
  return { hooksDir, source, configuredPath: effectiveHooksPath };
}

/**
 * Resolve the active Git hooks directory (respecting `core.hooksPath` and worktrees).
 */
export function resolveHooksDir(root) {
  return resolveHooksInfo(root).hooksDir;
}

/**
 * Read exact staged file contents from the Git index (never reading unstaged worktree edits or untracked files).
 * Supports unborn HEAD, spaces/Unicode paths, binary skipping, size caps, renames, and unmerged entries.
 */
export function readStagedFiles(root) {
  const absRoot = path.resolve(root);
  const ignoreRules = loadIgnoreRules(absRoot);
  const rawStage = runGit(absRoot, ['ls-files', '--stage', '-z']);
  const records = rawStage.toString('utf8').split('\0').filter(Boolean);

  const stageByPath = new Map();
  const unmerged = [];
  for (const rec of records) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const header = rec.slice(0, tab);
    const relPath = rec.slice(tab + 1);
    const [mode, oid, stageStr] = header.split(/\s+/);
    const stage = Number(stageStr);
    if (stage > 0) {
      if (!unmerged.includes(relPath)) unmerged.push(relPath);
      if (stage !== 2) continue; // stage 2 ("ours") fallback if needed, still record unmerged diagnostic
    }
    if (!isEligibleFile(relPath, ignoreRules)) continue;
    if (mode === '160000' || mode === '120000') continue; // skip gitlinks/submodules and symlinks
    stageByPath.set(relPath, { oid, mode, relPath });
  }

  // Batch-read all staged object sizes and contents cleanly in one git invocation
  const files = Object.create(null);
  const skipped = [];
  const entries = [...stageByPath.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));

  if (entries.length) {
    const input = entries.map((e) => e.oid).join('\n') + '\n';
    const batch = execFileSync('git', ['cat-file', '--batch'], {
      cwd: absRoot,
      input,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let offset = 0;
    for (const entry of entries) {
      const nl = batch.indexOf(10, offset);
      if (nl < 0) break;
      const line = batch.subarray(offset, nl).toString('utf8');
      offset = nl + 1;
      const parts = line.split(' ');
      if (parts[1] === 'missing') continue;
      const size = Number(parts[2]);
      if (!Number.isFinite(size) || size < 0) continue;
      const contentBuf = batch.subarray(offset, offset + size);
      offset += size + 1; // +1 for trailing LF after object payload

      if (!isSourceCodeFile(entry.relPath) && size > MAX_EXTRA_BYTES) {
        skipped.push({ file: entry.relPath, reason: 'exceeds-size-cap' });
        continue;
      }
      if (isBinaryBuffer(contentBuf)) {
        skipped.push({ file: entry.relPath, reason: 'binary' });
        continue;
      }
      files[entry.relPath] = contentBuf.toString('utf8');
    }
  }

  // Detect staged renames/deletions relative to HEAD
  const stagedRenames = [];
  const stagedDiffs = [];
  let hasHead = true;
  try {
    runGit(absRoot, ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' });
  } catch {
    hasHead = false;
  }

  if (hasHead) {
    const rawDiff = runGit(absRoot, ['diff-index', '--cached', '-M', '--name-status', '-z', 'HEAD']);
    const tokens = rawDiff.toString('utf8').split('\0').filter((t) => t.length > 0);
    for (let i = 0; i < tokens.length; i++) {
      const status = tokens[i];
      if (status.startsWith('R') || status.startsWith('C')) {
        const oldPath = tokens[++i];
        const newPath = tokens[++i];
        if (status.startsWith('R') && oldPath && newPath) {
          stagedRenames.push({ from: oldPath, to: newPath });
        }
        if (newPath) stagedDiffs.push({ status: status[0], file: newPath, previousFile: oldPath });
      } else {
        const p = tokens[++i];
        if (p) stagedDiffs.push({ status, file: p });
      }
    }
  } else {
    for (const p of Object.keys(files)) stagedDiffs.push({ status: 'A', file: p });
  }

  return { files, unmerged, skipped, renames: stagedRenames, diffs: stagedDiffs, hasHead };
}

/**
 * Detect renamed files between two arbitrary Git trees or HEAD->WORKTREE via machine-readable `-z -M`.
 */
export function detectGitRenames(root, base = 'HEAD', target = 'WORKTREE') {
  const absRoot = path.resolve(root);
  try {
    const args = target === 'WORKTREE'
      ? ['diff', '-M', '--name-status', '-z', base]
      : target === 'INDEX'
        ? ['diff-index', '--cached', '-M', '--name-status', '-z', base]
        : ['diff-tree', '-r', '-M', '--name-status', '-z', base, target];
    const raw = runGit(absRoot, args);
    const tokens = raw.toString('utf8').split('\0').filter((t) => t.length > 0);
    const renames = [];
    for (let i = 0; i < tokens.length; i++) {
      const st = tokens[i];
      if (st.startsWith('R')) {
        const from = tokens[++i];
        const to = tokens[++i];
        if (from && to) renames.push({ from, to });
      } else if (st.startsWith('C')) {
        i += 2;
      } else {
        i += 1;
      }
    }
    return renames;
  } catch {
    return [];
  }
}

/**
 * Read non-intrusive commit metadata (SHA, short SHA, subject, author, ISO timestamp) for timeline rendering.
 */
export function readCommitMetadata(root, revisions = []) {
  const absRoot = path.resolve(root);
  const meta = Object.create(null);
  const shas = revisions.filter((r) => typeof r === 'string' && /^[0-9a-f]{7,40}$/i.test(r));
  if (!shas.length) return meta;
  try {
    const out = runGit(
      absRoot,
      ['show', '-s', '--format=%H%x00%h%x00%s%x00%an%x00%cI%x1e', ...shas],
      { encoding: 'utf8' },
    );
    for (const rec of out.split('\x1e')) {
      const clean = rec.trim();
      if (!clean) continue;
      const [sha, shortSha, message, author, timestamp] = clean.split('\0');
      if (sha) {
        meta[sha] = {
          sha,
          shortSha: shortSha ?? sha.slice(0, 7),
          message: message ?? '',
          author: author ?? '',
          timestamp: timestamp ?? '',
        };
      }
    }
  } catch {
    // Best-effort commit metadata only
  }
  return meta;
}

const ORIG_SUFFIX = '.weavex-orig';
const WRAPPER_TAG = '# WEAVEX-GUARD-WRAPPER v2';
const ZERO_OID = '0000000000000000000000000000000000000000';

function isShellHookContent(content) {
  const firstLine = (content.split(/\r?\n/, 1)[0] ?? '').trim();
  if (!firstLine.startsWith('#!')) return true;
  const shebang = firstLine.slice(2).trim();
  return /(?:^|[\s/])(?:sh|bash|dash|ash|zsh|ksh)\b/.test(shebang);
}

function isHookManagerGenerated(content) {
  return /File generated by pre-commit\b|husky\.sh\b|Created by lefthook\b|#!\s*.*\blefthook\b/i.test(content);
}

function isTrackedByGit(absRoot, targetPath) {
  const rel = path.relative(absRoot, targetPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  try {
    runGit(absRoot, ['ls-files', '--error-unmatch', '--', rel.replace(/\\/g, '/')], { encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}

function stripGuardBlock(content) {
  const re = new RegExp(`\\n?${GUARD_START}[\\s\\S]*?${GUARD_END}\\n?`, 'g');
  return content.replace(re, '\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

function buildHookWrapper({ strict = false, mode = 'pre-commit', hasOrig = false } = {}) {
  const strictFlag = strict ? '1' : '0';
  const origFile = `${mode}${ORIG_SUFFIX}`;
  const runOrigPreCommit = hasOrig
    ? [
        `ORIG_HOOK="$HOOK_DIR/${origFile}"`,
        'if [ -e "$ORIG_HOOK" ]; then',
        '  "$ORIG_HOOK" "$@"',
        '  orig_status=$?',
        '  if [ "$orig_status" -ne 0 ]; then',
        '    exit "$orig_status"',
        '  fi',
        'fi',
      ]
    : [];

  if (mode === 'pre-commit') {
    return [
      '#!/bin/sh',
      GUARD_START,
      WRAPPER_TAG,
      'HOOK_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
      ...runOrigPreCommit,
      'if [ "${WEAVEX_GUARD_RUNNING:-0}" = "1" ]; then',
      '  exit 0',
      'fi',
      'if ! command -v weavex >/dev/null 2>&1; then',
      `  if [ "${strictFlag}" = "1" ]; then`,
      '    echo "weavex guard (strict): \\"weavex\\" CLI not found on PATH; blocking commit (exit 2). Install/link weavex or ensure PATH includes it." >&2',
      '    exit 2',
      '  fi',
      '  echo "weavex guard (advisory): \\"weavex\\" CLI not found on PATH; skipping check." >&2',
      '  exit 0',
      'fi',
      `WEAVEX_GUARD_RUNNING=1 weavex check --staged${strict ? ' --strict' : ''}`,
      'weavex_status=$?',
      'if [ "$weavex_status" -eq 1 ]; then',
      '  exit 1',
      'fi',
      'if [ "$weavex_status" -ne 0 ]; then',
      `  if [ "${strictFlag}" = "1" ]; then`,
      '    exit "$weavex_status"',
      '  fi',
      '  echo "weavex guard (advisory): check failed with exit $weavex_status; allowing commit." >&2',
      'fi',
      'exit 0',
      GUARD_END,
      '',
    ].join('\n');
  }

  // pre-push: buffer stdin safely so both original hook and Weavex inspect pushed refs cleanly
  const runOrigPrePush = hasOrig
    ? [
        `ORIG_HOOK="$HOOK_DIR/${origFile}"`,
        'if [ -e "$ORIG_HOOK" ]; then',
        '  printf \'%s\' "$PUSH_INPUT" | "$ORIG_HOOK" "$@"',
        '  orig_status=$?',
        '  if [ "$orig_status" -ne 0 ]; then',
        '    exit "$orig_status"',
        '  fi',
        'fi',
      ]
    : [];

  return [
    '#!/bin/sh',
    GUARD_START,
    WRAPPER_TAG,
    'HOOK_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'PUSH_INPUT=$(cat)',
    'if [ -n "$PUSH_INPUT" ]; then PUSH_INPUT="$PUSH_INPUT',
    '"; fi',
    ...runOrigPrePush,
    'if [ "${WEAVEX_GUARD_RUNNING:-0}" = "1" ]; then',
    '  exit 0',
    'fi',
    'if ! command -v weavex >/dev/null 2>&1; then',
    `  if [ "${strictFlag}" = "1" ]; then`,
    '    echo "weavex guard (strict): \\"weavex\\" CLI not found on PATH; blocking push (exit 2)." >&2',
    '    exit 2',
    '  fi',
    '  echo "weavex guard (advisory): \\"weavex\\" CLI not found on PATH; skipping check." >&2',
    '  exit 0',
    'fi',
    `printf '%s' "$PUSH_INPUT" | WEAVEX_GUARD_RUNNING=1 weavex check --pre-push${strict ? ' --strict' : ''}`,
    'weavex_status=$?',
    'if [ "$weavex_status" -eq 1 ]; then',
    '  exit 1',
    'fi',
    'if [ "$weavex_status" -ne 0 ]; then',
    `  if [ "${strictFlag}" = "1" ]; then`,
    '    exit "$weavex_status"',
    '  fi',
    '  echo "weavex guard (advisory): pre-push check failed with exit $weavex_status; allowing push." >&2',
    'fi',
    'exit 0',
    GUARD_END,
    '',
  ].join('\n');
}

function validateSafeHookIntegration(absRoot, hookPath, hookName) {
  if (isTrackedByGit(absRoot, hookPath)) {
    throw new Error(
      `Refusing to modify Git-tracked hook "${hookPath}". Add this manually instead: WEAVEX_GUARD_RUNNING=1 weavex check --staged --strict`,
    );
  }
  const origPath = `${hookPath}${ORIG_SUFFIX}`;
  if (existsSync(hookPath)) {
    const content = readFileSync(hookPath, 'utf8');
    if (content.includes(GUARD_START)) {
      // Legacy inline hook? Migrate only if shell-compatible; already wrapped wrapper keeps .weavex-orig untouched.
      return { existed: true, isAlreadyWrapped: content.includes(WRAPPER_TAG) || existsSync(origPath), content };
    }
    if (isHookManagerGenerated(content)) {
      throw new Error(
        `Detected hook-manager generated hook at "${hookPath}". Refusing automatic modification; add "WEAVEX_GUARD_RUNNING=1 weavex check --staged --strict" to your hook manager config.`,
      );
    }
    if (!isShellHookContent(content)) {
      const shebang = (content.split(/\r?\n/, 1)[0] ?? '').trim();
      throw new Error(
        `Existing ${hookName} hook "${hookPath}" uses non-shell runtime (${shebang}). Preserving untouched; invoke "WEAVEX_GUARD_RUNNING=1 weavex check --staged --strict" manually.`,
      );
    }
    return { existed: true, isAlreadyWrapped: false, content };
  }
  return { existed: false, isAlreadyWrapped: false, content: '' };
}

function upsertHookFile(absRoot, hookPath, modeName, { strict = false } = {}) {
  const origPath = `${hookPath}${ORIG_SUFFIX}`;
  const info = validateSafeHookIntegration(absRoot, hookPath, modeName);

  let hasOrig = existsSync(origPath);
  if (info.existed && !info.isAlreadyWrapped) {
    let origContent = info.content;
    if (origContent.includes(GUARD_START)) {
      origContent = stripGuardBlock(origContent);
    }
    const meaningfulOrig = origContent.replace(/^#!.*\n?/, '').trim();
    if (meaningfulOrig) {
      let origMode = 0o755;
      try { origMode = statSync(hookPath).mode & 0o777; } catch {}
      writeFileSync(origPath, origContent, 'utf8');
      chmodSync(origPath, origMode || 0o755);
      hasOrig = true;
    }
  }

  const wrapper = buildHookWrapper({ strict, mode: modeName, hasOrig });
  writeFileSync(hookPath, wrapper, 'utf8');
  chmodSync(hookPath, 0o755);
  return { existed: info.existed, hasOrig };
}

/**
 * Parse `git pre-push` stdin ref lines into structured comparisons without reading unstaged worktree content.
 *
 * Returns `{ refs, diagnostics, incomplete }`. `incomplete` is true when at least one ref could
 * NOT be analyzed (missing local commit or missing remote baseline object). Strict callers MUST
 * block/hold on `incomplete` instead of reporting success (GG-09); advisory callers may surface
 * the diagnostics and continue.
 */
export function parsePrePushRefs(root, stdinText = '') {
  const absRoot = path.resolve(root);
  const refs = [];
  const diagnostics = [];

  for (const rawLine of String(stdinText).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [localRef, localSha, remoteRef, remoteSha] = line.split(/\s+/);
    if (!localSha || !remoteSha) continue;

    if (localSha === ZERO_OID) {
      refs.push({ status: 'deleted-ref', localRef, remoteRef });
      continue;
    }

    const hasObj = (oid) => {
      try {
        runGit(absRoot, ['cat-file', '-e', `${oid}^{commit}`], { encoding: 'utf8' });
        return true;
      } catch {
        return false;
      }
    };

    if (!hasObj(localSha)) {
      diagnostics.push({ kind: 'missing-local-commit', localRef, localSha, message: `Local commit ${localSha} not found` });
      continue;
    }

    if (remoteSha !== ZERO_OID) {
      if (!hasObj(remoteSha)) {
        diagnostics.push({
          kind: 'missing-remote-baseline',
          localRef,
          remoteRef,
          remoteSha,
          message: `Remote baseline ${remoteSha.slice(0, 8)} missing locally; incomplete pre-push analysis.`,
        });
        continue;
      }
      refs.push({ status: 'update', localRef, localSha, remoteRef, remoteSha, base: remoteSha, target: localSha });
      continue;
    }

    // New remote branch (`remoteSha === ZERO_OID`): the baseline is where the OUTGOING history
    // (commits reachable from localSha but not from any remote) meets remote-known history.
    // `rev-list --boundary ... --not --remotes` marks exactly those boundary commits with `-`,
    // so a branch with any number of new commits gets the real fork point (GG-03) instead of
    // silently falling back to an empty baseline.
    let baseRev = null;
    try {
      const boundaryOut = runGit(absRoot, ['rev-list', '--boundary', localSha, '--not', '--remotes'], { encoding: 'utf8' });
      const boundaryLine = boundaryOut.split(/\r?\n/).find((l) => l.startsWith('-'));
      if (boundaryLine) baseRev = boundaryLine.slice(1).trim();
    } catch {}
    if (!baseRev) {
      try {
        const mergeBase = runGit(absRoot, ['merge-base', localSha, 'HEAD'], { encoding: 'utf8' }).trim();
        if (mergeBase && mergeBase !== localSha) baseRev = mergeBase;
      } catch {}
    }
    if (!baseRev) {
      refs.push({ status: 'new-branch-unbaselined', localRef, localSha, remoteRef, base: null, target: localSha });
      diagnostics.push({
        kind: 'new-branch-baseline',
        localRef,
        localSha,
        message: `New remote ref ${remoteRef} has no remote baseline object; checking against empty baseline.`,
      });
    } else {
      refs.push({ status: 'new-branch', localRef, localSha, remoteRef, base: baseRev, target: localSha });
    }
  }

  // GG-09: signal incomplete analysis so strict mode can block/hold rather than exit 0.
  const incomplete = diagnostics.some((d) => d.kind === 'missing-remote-baseline' || d.kind === 'missing-local-commit');
  return { refs, diagnostics, incomplete };
}

/**
 * Install Weavex Guard Git hook(s) cleanly without overwriting or silently bypassing user hooks.
 */
export function installGuard(root, { strict = false, prePush = false } = {}) {
  const absRoot = path.resolve(root);
  const { hooksDir, source, configuredPath } = resolveHooksInfo(absRoot);
  if (source === 'global') {
    throw new Error(
      `Refusing to modify globally configured core.hooksPath (${configuredPath}). Set a repository-local path (git config --local core.hooksPath .git/hooks) or run WEAVEX_GUARD_RUNNING=1 weavex check --staged --strict manually.`,
    );
  }
  mkdirSync(hooksDir, { recursive: true });
  const preCommitPath = path.join(hooksDir, 'pre-commit');
  const installed = [];

  const preCommitRes = upsertHookFile(absRoot, preCommitPath, 'pre-commit', { strict });
  installed.push({ hook: 'pre-commit', path: preCommitPath, preservedExisting: preCommitRes.hasOrig });

  if (prePush) {
    const prePushPath = path.join(hooksDir, 'pre-push');
    const prePushRes = upsertHookFile(absRoot, prePushPath, 'pre-push', { strict });
    installed.push({ hook: 'pre-push', path: prePushPath, preservedExisting: prePushRes.hasOrig });
  }

  return { hooksDir, source, strict, hooks: installed };
}

/**
 * Inspect Weavex Guard installation state.
 * Report-only detection of legacy `relio` hook markers (Weavex was renamed from Relio):
 * legacy markers are surfaced, never rewritten or removed.
 */
export function guardStatus(root) {
  const { hooksDir, source } = resolveHooksInfo(root);
  const RELIO_MARKER_RE = /\brelio\b/i;
  const collectRelioMarkers = (texts) => {
    const markers = [];
    for (const t of texts) {
      for (const line of String(t ?? '').split(/\r?\n/)) {
        if (RELIO_MARKER_RE.test(line) && markers.length < 5) markers.push(line.trim());
      }
    }
    return markers;
  };
  const checkHook = (name) => {
    const p = path.join(hooksDir, name);
    const origPath = `${p}${ORIG_SUFFIX}`;
    const hasOrig = existsSync(origPath);
    const legacyRelioOrig = existsSync(`${p}.relio-orig`);
    if (!existsSync(p)) {
      return {
        hook: name,
        path: p,
        installed: false,
        strict: false,
        wrapper: false,
        preservedOriginal: hasOrig,
        hasOtherContent: false,
        legacyRelio: legacyRelioOrig,
        legacyRelioMarkers: [],
      };
    }
    const text = readFileSync(p, 'utf8');
    const hasBlock = text.includes(GUARD_START) && text.includes(GUARD_END);
    const strict = hasBlock && text.includes('--strict');
    const wrapper = hasBlock && text.includes(WRAPPER_TAG);
    const without = wrapper ? '' : stripGuardBlock(text).replace(/^#!.*\n?/, '').trim();
    const origText = hasOrig ? readFileSync(origPath, 'utf8') : '';
    const legacyRelioMarkers = collectRelioMarkers([text, origText]);
    return {
      hook: name,
      path: p,
      installed: hasBlock,
      strict,
      wrapper,
      preservedOriginal: hasOrig,
      hasOtherContent: hasOrig || Boolean(without),
      legacyRelio: legacyRelioMarkers.length > 0 || legacyRelioOrig,
      legacyRelioMarkers,
    };
  };
  const preCommit = checkHook('pre-commit');
  const prePush = checkHook('pre-push');
  return {
    hooksDir,
    source,
    installed: preCommit.installed || prePush.installed,
    strict: preCommit.strict || prePush.strict,
    legacyRelio: preCommit.legacyRelio || prePush.legacyRelio,
    hooks: [preCommit, prePush],
  };
}

/**
 * Remove only Weavex-owned wrappers/blocks and restore any preserved original hooks byte-for-byte with original permissions.
 */
export function uninstallGuard(root) {
  const { hooksDir, source } = resolveHooksInfo(root);
  if (source === 'global') {
    return { hooksDir, source, removed: [] };
  }
  const removed = [];
  for (const name of ['pre-commit', 'pre-push']) {
    const p = path.join(hooksDir, name);
    const origPath = `${p}${ORIG_SUFFIX}`;
    if (!existsSync(p) && !existsSync(origPath)) continue;
    const text = existsSync(p) ? readFileSync(p, 'utf8') : '';
    if (!text.includes(GUARD_START) && !existsSync(origPath)) continue;

    if (existsSync(origPath)) {
      const origContent = readFileSync(origPath, 'utf8');
      let origMode = 0o755;
      try { origMode = statSync(origPath).mode & 0o777; } catch {}
      writeFileSync(p, origContent, 'utf8');
      chmodSync(p, origMode || 0o755);
      rmSync(origPath, { force: true });
      removed.push({ hook: name, path: p, action: 'restored-original-hook' });
    } else if (text.includes(WRAPPER_TAG)) {
      rmSync(p, { force: true });
      removed.push({ hook: name, path: p, action: 'deleted-empty-hook' });
    } else {
      const cleaned = stripGuardBlock(text);
      const remainingCode = cleaned.replace(/^#!.*\n?/, '').trim();
      if (!remainingCode) {
        rmSync(p, { force: true });
        removed.push({ hook: name, path: p, action: 'deleted-empty-hook' });
      } else {
        writeFileSync(p, cleaned, 'utf8');
        chmodSync(p, 0o755);
        removed.push({ hook: name, path: p, action: 'removed-weavex-block-only' });
      }
    }
  }
  return { hooksDir, source, removed };
}
