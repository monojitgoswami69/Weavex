import test from 'node:test';
import assert from 'node:assert/strict';
import { createFormatter, wrapToWidth } from '../src/term.mjs';

const vis = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

test('CW-13: wrapToWidth hard-wraps long plain lines at the visible width', () => {
  const line = 'x'.repeat(100);
  const out = wrapToWidth(line, 40);
  assert.ok(out.length >= 3);
  for (const l of out) assert.ok(vis(l).length <= 40);
  assert.equal(out.map(vis).join(''), line);
});

test('CW-13: wrapToWidth preserves leading indent on continuation lines', () => {
  const line = `  ${'y'.repeat(80)}`;
  const out = wrapToWidth(line, 30);
  assert.ok(out.length >= 2);
  for (const l of out.slice(1)) assert.ok(l.startsWith('  '));
  for (const l of out) assert.ok(vis(l).length <= 30);
});

test('CW-13: wrapToWidth keeps ANSI codes balanced (reset + re-apply)', () => {
  const line = `\x1b[2m${'z'.repeat(80)}\x1b[0m`;
  const out = wrapToWidth(line, 30);
  for (const l of out) assert.ok(vis(l).length <= 30);
  assert.ok(out[0].endsWith('\x1b[0m'), 'broken line ends with reset');
  assert.ok(out[1].startsWith('\x1b[2m'), 'continuation re-applies dim');
  assert.equal(out.map(vis).join(''), 'z'.repeat(80));
});

test('CW-13: short lines and unknown/zero width are unchanged', () => {
  assert.deepEqual(wrapToWidth('short', 40), ['short']);
  assert.deepEqual(wrapToWidth('x'.repeat(100), 0), ['x'.repeat(100)]);
  assert.deepEqual(wrapToWidth('x'.repeat(100), undefined), ['x'.repeat(100)]);
});

test('CW-13: formatter wraps only when columns are known; non-TTY default unchanged', () => {
  const long = 'p'.repeat(120);
  let captured = '';
  const f1 = createFormatter({ stream: { write() {} }, write: (c) => { captured += c; }, color: false, unicode: false });
  f1.print(long);
  assert.equal(captured, `\n${long}\n`, 'no columns -> single unwrapped line');

  let wrapped = '';
  const f2 = createFormatter({ stream: { columns: 40, write() {} }, write: (c) => { wrapped += c; }, color: false, unicode: false });
  f2.print(long);
  const lines = wrapped.split('\n').filter((l) => l.length > 0);
  assert.ok(lines.length >= 3);
  for (const l of lines) assert.ok(l.length <= 40);
  assert.equal(lines.join(''), long);
});
