import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = '/Users/monojitgoswami/projects/Weavex';
const SCRIPT = join(ROOT, 'benchmarks/scripts/benchmark-memory.mjs');

test('benchmark-memory runs offline (mock) and reports 4 arms with measured vs estimated separation', () => {
  const env = { ...process.env, TERM: 'xterm-256color' };
  delete env.NO_COLOR;
  delete env.GENIFFY_API_KEY; // force deterministic mock mode
  const r = spawnSync(process.execPath, [SCRIPT, '--json'], { cwd: ROOT, env, encoding: 'utf8', timeout: 90000 });
  assert.equal(r.status, 0, `benchmark exited 0 (stderr: ${r.stderr.slice(0, 300)})`);
  const report = JSON.parse(r.stdout);
  assert.equal(report.mode, 'mock-geniffy (deterministic)');
  for (const arm of ['baseline', 'graph', 'geniffy', 'combined']) {
    assert.ok(report.aggregate[arm], `arm ${arm} present`);
  }
  assert.equal(report.aggregate.combined.validatesCurrency, true, 'combined validates currency');
  assert.equal(report.aggregate.baseline.validatesCurrency, false);
  assert.ok(Array.isArray(report.measured) && report.measured.length >= 4);
  assert.ok(Array.isArray(report.estimated) && /estimate/i.test(report.estimated.join(' ')));
  assert.ok(Array.isArray(report.limitations) && report.limitations.length >= 3);
  // On the realistic fixture, targeted retrieval payloads are smaller than whole-repo ingestion.
  assert.ok(report.aggregate.combined.avgEstTokens < report.aggregate.baseline.avgEstTokens, 'combined payload smaller than baseline');
  assert.ok(report.aggregate.graph.avgEstTokens < report.aggregate.baseline.avgEstTokens, 'graph payload smaller than baseline');
  // No secret material in the report.
  assert.ok(!r.stdout.includes('gnf_live_'), 'no API key in report');
});