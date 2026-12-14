// Regression tests for ST-15 in src/config-editor.mjs: BOM tolerance,
// comment-only configs, advisory locking, concurrent-edit merge, stale temp
// sweep, and durable atomic writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseJsonConfig, computeJsonConfigEdit, writeConfigAtomic, withConfigLock, mergeJsonConfigTexts,
} from '../src/config-editor.mjs';

const CONFIG_EDITOR_PATH = fileURLToPath(new URL('../src/config-editor.mjs', import.meta.url));

const tempDir = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-config-editor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

test('ST-15: BOM-prefixed JSON parses cleanly', () => {
  const parsed = parseJsonConfig('\uFEFF{"a":1}', { allowComments: true });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value, { a: 1 });
  const plain = parseJsonConfig('\uFEFF{"a":1}');
  assert.equal(plain.ok, true);
});

test('ST-15: comment-only JSONC is accepted as an empty config and editable', () => {
  const parsed = parseJsonConfig('// header\n/* block */\n', { allowComments: true });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value, {});
  assert.equal(parsed.empty, true);
  const edit = computeJsonConfigEdit({
    currentText: '// header\n', containerPath: ['mcpServers'], entryKey: 'weavex',
    entryValue: { command: 'weavex' }, allowComments: true,
  });
  assert.equal(edit.ok, true);
  assert.deepEqual(JSON.parse(edit.nextText).mcpServers.weavex, { command: 'weavex' });
  // Without allowComments, comment-only text is still invalid JSON.
  assert.equal(parseJsonConfig('// header\n').ok, false);
});

test('ST-15: baseText merge preserves disjoint concurrent edits and honors deletions', (t) => {
  const root = tempDir(t);
  const target = join(root, 'mcp.json');
  writeFileSync(target, JSON.stringify({ mcpServers: { existing: { command: 'x' } } }, null, 2));
  const base = readFileSync(target, 'utf8');
  const editA = computeJsonConfigEdit({ currentText: base, containerPath: ['mcpServers'], entryKey: 'serverA', entryValue: { command: 'a' }, allowComments: true });
  const editB = computeJsonConfigEdit({ currentText: base, containerPath: ['mcpServers'], entryKey: 'serverB', entryValue: { command: 'b' }, allowComments: true });
  writeConfigAtomic(target, editA.nextText, { createBackup: false });
  writeConfigAtomic(target, editB.nextText, { createBackup: false, baseText: base });
  const merged = JSON.parse(readFileSync(target, 'utf8'));
  assert.ok(merged.mcpServers.serverA, 'concurrent disjoint edit must not be lost');
  assert.ok(merged.mcpServers.serverB);
  assert.ok(merged.mcpServers.existing);

  // Deletion with a fresh base is honored.
  const current = readFileSync(target, 'utf8');
  const removal = computeJsonConfigEdit({ currentText: current, containerPath: ['mcpServers'], entryKey: 'serverA', entryValue: null, allowComments: true });
  writeConfigAtomic(target, removal.nextText, { createBackup: false, baseText: current });
  assert.ok(!JSON.parse(readFileSync(target, 'utf8')).mcpServers.serverA);

  // Conflicting edit to the same key keeps ours (documented last-writer rule).
  const b2 = readFileSync(target, 'utf8');
  const ours = JSON.stringify({ ...JSON.parse(b2), mcpServers: { ...JSON.parse(b2).mcpServers, serverB: { command: 'ours' } } }, null, 2);
  const theirs = JSON.stringify({ ...JSON.parse(b2), mcpServers: { ...JSON.parse(b2).mcpServers, serverB: { command: 'theirs' } } }, null, 2);
  writeFileSync(target, theirs);
  writeConfigAtomic(target, ours, { createBackup: false, baseText: b2 });
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).mcpServers.serverB.command, 'ours');
});

test('ST-15: JSONC with comments is never silently merged (comments preserved by overwrite)', () => {
  const base = '{\n  // keep me\n  "a": 1\n}\n';
  const theirs = '{\n  // keep me\n  "a": 1, "b": 2\n}\n';
  const ours = '{\n  // keep me\n  "a": 9\n}\n';
  assert.equal(mergeJsonConfigTexts(base, theirs, ours), null, 'commented text must not be merged into clean JSON');
  const clean = mergeJsonConfigTexts('{"a":1}', '{"a":1,"b":2}', '{"a":1,"c":3}');
  assert.deepEqual(JSON.parse(clean), { a: 1, b: 2, c: 3 });
});

test('ST-15: stale crash-litter temp files are swept; fresh temp files are kept', (t) => {
  const root = tempDir(t);
  const target = join(root, 'mcp.json');
  writeFileSync(target, '{}');
  const stale = join(root, '.mcp.json.weavex-tmp-99999-deadbeef');
  const fresh = join(root, '.mcp.json.weavex-tmp-11111-live');
  writeFileSync(stale, 'stale');
  writeFileSync(fresh, 'fresh');
  const old = Date.now() / 1000 - 120;
  utimesSync(stale, old, old);
  writeConfigAtomic(target, '{"ok":true}', { createBackup: false });
  assert.ok(!existsSync(stale), 'stale tmp swept');
  assert.ok(existsSync(fresh), 'fresh tmp (possible live writer) kept');
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { ok: true });
});

test('ST-15: advisory lock serializes cross-process writers and is released', async (t) => {
  const root = tempDir(t);
  const target = join(root, 'mcp.json');
  writeFileSync(target, '{}');
  const holderCode = `
    import { withConfigLock } from ${JSON.stringify(CONFIG_EDITOR_PATH)};
    withConfigLock(${JSON.stringify(target)}, () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', holderCode], { stdio: 'ignore' });
  // Wait until the child actually holds the lock (startup time varies under load).
  const lockPath = `${target}.weavex-lock`;
  const deadline = Date.now() + 10000;
  while (!existsSync(lockPath) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(existsSync(lockPath), 'child must acquire the lock');
  const started = Date.now();
  writeConfigAtomic(target, '{"written":true}', { createBackup: false });
  const waited = Date.now() - started;
  await new Promise((r) => child.on('exit', r));
  assert.ok(waited >= 100, `write must wait for the lock holder (waited ${waited}ms)`);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { written: true });
  assert.ok(!readdirSync(root).some((f) => f.endsWith('.weavex-lock')), 'lock released after write');
});

test('ST-15: stale lock from a crashed holder is taken over', (t) => {
  const root = tempDir(t);
  const target = join(root, 'mcp.json');
  writeFileSync(target, '{}');
  const lockPath = `${target}.weavex-lock`;
  writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: 'crashed' }));
  const old = Date.now() / 1000 - 60;
  utimesSync(lockPath, old, old);
  writeConfigAtomic(target, '{"recovered":true}', { createBackup: false });
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { recovered: true });
  assert.ok(!existsSync(lockPath));
});

test('ST-15: withConfigLock makes read-edit-write cycles atomic against interleaving', (t) => {
  const root = tempDir(t);
  const target = join(root, 'mcp.json');
  writeFileSync(target, JSON.stringify({ mcpServers: {} }, null, 2));
  const cycle = (key) => withConfigLock(target, () => {
    const currentText = readFileSync(target, 'utf8');
    const edit = computeJsonConfigEdit({ currentText, containerPath: ['mcpServers'], entryKey: key, entryValue: { command: key }, allowComments: true });
    writeConfigAtomic(target, edit.nextText, { createBackup: false, baseText: currentText });
  });
  cycle('one');
  cycle('two');
  const final = JSON.parse(readFileSync(target, 'utf8'));
  assert.ok(final.mcpServers.one && final.mcpServers.two);
});

test('ST-15: atomic write keeps backup, permissions, and valid content (existing contract)', (t) => {
  const root = tempDir(t);
  const target = join(root, 'settings.json');
  writeFileSync(target, '{"old":true}');
  const res = writeConfigAtomic(target, '{"new":true}', { scope: 'user' });
  assert.ok(res.backupPath && existsSync(res.backupPath));
  assert.equal(readFileSync(res.backupPath, 'utf8'), '{"old":true}');
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { new: true });
  assert.ok(!readdirSync(root).some((f) => f.includes('.weavex-tmp-')), 'no tmp litter after successful write');
});