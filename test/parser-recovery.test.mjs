import test from 'node:test';
import assert from 'node:assert/strict';
import { structural } from '../src/structural.mjs';

test('structural recovers valid JS/JSX/TS/TSX definitions on Tree-sitter grammar quirks while keeping real syntax errors fatal', async () => {
  const graph = await structural({
    'src/app/layout.jsx': [
      'import { Provider } from "./provider";',
      'export default function Layout({ children }) {',
      '  return <a href="https://fonts.example/css?a=1&b=2"><Provider>{children}</Provider></a>;',
      '}',
    ].join('\n'),
    'src/app/test.mock.ts': [
      'import { helper } from "./helper";',
      'export async function mockLoader(fn: () => Promise<typeof import("./helper")>) {',
      '  return { ...await fn(), helper };',
      '}',
    ].join('\n'),
    'src/broken.ts': 'export function broken( { return 1; }',
  });

  // Valid JSX/TS files recovered cleanly into informational diagnostics
  const layoutRec = graph.diagnostics.filter((d) => d.file === 'src/app/layout.jsx');
  const mockRec = graph.diagnostics.filter((d) => d.file === 'src/app/test.mock.ts');
  for (const d of [...layoutRec, ...mockRec]) {
    assert.equal(d.kind, 'recovered');
    assert.equal(d.severity, 'info');
  }
  assert.ok(graph.nodes.some((n) => n.id === 'function:src/app/layout.jsx:Layout'), 'recovered Layout declaration');
  assert.ok(graph.nodes.some((n) => n.id === 'function:src/app/test.mock.ts:mockLoader'), 'recovered mockLoader declaration');

  // Truly malformed syntax keeps an error diagnostic (never hidden)
  const brokenDiags = graph.diagnostics.filter((d) => d.file === 'src/broken.ts');
  assert.ok(brokenDiags.length > 0 && brokenDiags.every((d) => d.kind !== 'recovered'));
});
