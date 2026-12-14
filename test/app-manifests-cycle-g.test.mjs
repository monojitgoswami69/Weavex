// Cycle-G bonus regression: app-manifests.mjs tomlValueComplete had a DEAD escape branch
// (nested inside the startsWith(quote) close guard), so a backslash-escaped quote in a
// single-line TOML basic string (`description = "5\" monitor"`) prematurely closed the
// string; the trailing quote then re-opened a phantom string that swallowed following
// lines (losing `dependencies` and even a `[tool.poetry]` table header). No graph impact
// (manifest metadata only) but a real parser defect. Fix: handle backslash escapes BEFORE
// the close check for basic strings (single- and multi-line).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTomlSubset } from '../src/app-manifests.mjs';

test('G bonus: escaped quote in a single-line value does not swallow following keys/tables', () => {
  const toml = [
    '[project]',
    'name = "demo"',
    'description = "5\\" monitor"',
    'dependencies = ["celery", "fastapi"]',
    '',
    '[tool.poetry]',
    'name = "poetry-demo"',
    '',
  ].join('\n');
  const data = parseTomlSubset(toml);
  assert.equal(data.project?.name, 'demo');
  assert.deepEqual(data.project?.dependencies, ['celery', 'fastapi'], 'dependencies must survive the escaped quote');
  assert.equal(data.tool?.poetry?.name, 'poetry-demo', 'the following table header must not be swallowed');
});

test('G bonus: even backslashes before the close quote are a real close', () => {
  const toml = '[project]\nname = "demo"\npath = "C:\\\\tmp\\\\"\ndependencies = ["celery"]\n';
  const data = parseTomlSubset(toml);
  assert.deepEqual(data.project?.dependencies, ['celery'], 'an even-backslash close ends the value cleanly');
});

test('G bonus: multiline basic string with an escaped triple quote keeps following tables', () => {
  const toml = [
    '[project]',
    'name = "demo"',
    'description = """a\\"""b"""',
    'dependencies = ["celery"]',
    '[tool.poetry]',
    'name = "poetry-demo"',
    '',
  ].join('\n');
  const data = parseTomlSubset(toml);
  assert.deepEqual(data.project?.dependencies, ['celery']);
  assert.equal(data.tool?.poetry?.name, 'poetry-demo');
});

test('G bonus control: plain single-line value and following table parse normally', () => {
  const toml = '[project]\nname = "demo"\ndescription = "plain"\ndependencies = ["celery"]\n[tool.poetry]\nname = "p"\n';
  const data = parseTomlSubset(toml);
  assert.equal(data.project?.description, 'plain');
  assert.deepEqual(data.project?.dependencies, ['celery']);
  assert.equal(data.tool?.poetry?.name, 'p');
});