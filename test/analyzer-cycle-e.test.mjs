import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

// Cycle-E regression suite: E-AS-01 — the D-AS-01 Celery fix over-corrected and
// dropped legitimate cross-owner enqueues (module-qualified calls and beat string
// refs) while fabricating a phantom `job:celery:<name>` when the caller imported
// celery. Resolution must go through the caller's module import binding regardless
// of owner, and name-only refs must honor import legitimacy (own app + shared/
// enclosing/library code), never a sibling application. The D-AS-01 anti-fabrication
// control (two apps, same task name, unimported bare name) must keep passing.

const STRUCTURAL = { analysisMode: 'structural' };
const AUTO = { analysisMode: 'auto' };
const MODES = [STRUCTURAL, AUTO];

const enqueues = (g) => g.edges.filter((e) => e.label === 'enqueues').map((e) => `${e.source} -> ${e.target}`);
const enqueueEdges = (g) => g.edges.filter((e) => e.label === 'enqueues');
const triggers = (g) => g.edges.filter((e) => e.label === 'triggers').map((e) => `${e.source} -> ${e.target}`);
const jobNodes = (g) => g.nodes.filter((n) => n.type === 'job').map((n) => n.id);

// backend (app:backend) legitimately imports tasklib (app:tasklib, a library package).
const base = () => ({
  'tasklib/pyproject.toml': '[project]\nname = "tasklib"\nversion = "0.1.0"\n',
  'tasklib/__init__.py': '',
  'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
  'backend/requirements.txt': 'celery\nfastapi\n',
  'backend/helpers.py': 'def helper():\n    return 1\n',
  'backend/main.py': 'from fastapi import FastAPI\nimport helpers\n\napp = FastAPI()\n\n@app.get("/health")\ndef health():\n    return {"ok": True}\n',
});
const REAL_JOB = 'job:celery:tasklib/tasks.py:send_email';
const ENQUEUE_EDGE = `function:backend/views.py:run -> ${REAL_JOB}`;

for (const mode of MODES) {
  test(`E-AS-01: module-qualified from-import module cross-owner enqueues (${mode.analysisMode})`, async () => {
    const g = await analyze({
      ...base(),
      'backend/views.py': 'from tasklib import tasks\n\ndef run():\n    return tasks.send_email.delay()\n',
    }, null, null, mode);
    assert.ok(enqueues(g).includes(ENQUEUE_EDGE),
      `expected cross-owner enqueues via module binding: ${enqueues(g).join(', ')}`);
    const edge = enqueueEdges(g).find((e) => e.target === REAL_JOB);
    assert.equal(edge.provenance, 'RESOLVED');
  });

  test(`E-AS-01: import dotted module-qualified cross-owner enqueues (${mode.analysisMode})`, async () => {
    const g = await analyze({
      ...base(),
      'backend/views.py': 'import tasklib.tasks\n\ndef run():\n    return tasklib.tasks.send_email.delay()\n',
    }, null, null, mode);
    assert.ok(enqueues(g).includes(ENQUEUE_EDGE),
      `expected cross-owner enqueues via dotted import: ${enqueues(g).join(', ')}`);
  });

  test(`E-AS-01: beat_schedule string ref cross-owner triggers (${mode.analysisMode})`, async () => {
    const g = await analyze({
      ...base(),
      'backend/views.py': 'from celery import Celery\n\napp = Celery("backend")\napp.conf.beat_schedule = {\n    "send": {"task": "tasklib.tasks.send_email", "schedule": 60},\n}\n',
    }, null, null, mode);
    assert.ok(triggers(g).some((t) => t.endsWith(`-> ${REAL_JOB}`)),
      `expected beat triggers to the real cross-owner job: ${triggers(g).join(', ')}`);
  });
}

test('E-AS-01: no phantom job when the caller imports celery (structural)', async () => {
  const g = await analyze({
    ...base(),
    'backend/views.py': 'from celery import Celery\nfrom tasklib import tasks\n\napp = Celery("backend")\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes(ENQUEUE_EDGE), `expected real job linked: ${enqueues(g).join(', ')}`);
  assert.ok(!jobNodes(g).includes('job:celery:send_email'),
    `phantom job fabricated: ${jobNodes(g).join(', ')}`);
  assert.ok(!enqueues(g).includes('function:backend/views.py:run -> job:celery:send_email'),
    `phantom enqueues edge: ${enqueues(g).join(', ')}`);
  // Every enqueues edge points at the real, file-scoped job.
  for (const e of enqueueEdges(g)) assert.equal(e.target, REAL_JOB);
});

test('E-AS-01 control: direct from-import of the task still resolves (structural)', async () => {
  const g = await analyze({
    ...base(),
    'backend/views.py': 'from tasklib.tasks import send_email\n\ndef run():\n    return send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes(ENQUEUE_EDGE), `expected direct import control: ${enqueues(g).join(', ')}`);
});

test('E-AS-01 control: aliased module import resolves cross-owner (structural)', async () => {
  const g = await analyze({
    ...base(),
    'backend/views.py': 'from tasklib import tasks as t\n\ndef run():\n    return t.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes(ENQUEUE_EDGE), `expected aliased module control: ${enqueues(g).join(', ')}`);
});

test('E-AS-01 control: same-file task .delay resolves (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import Celery\napp = Celery("x")\n\n@app.task\ndef send_email():\n    return 1\n\ndef run():\n    return send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:tasks.py:run -> job:celery:tasks.py:send_email'),
    `expected same-file control: ${enqueues(g).join(', ')}`);
});

test('E-AS-01 negative: two-app same-name unimported bare name never fabricates (structural)', async () => {
  const g = await analyze({
    'appa/package.json': JSON.stringify({ name: 'appa' }),
    'appa/caller.py': 'def run():\n    return send_email.delay()\n',
    'appb/package.json': JSON.stringify({ name: 'appb' }),
    'appb/tasks.py': 'from celery import Celery\napp = Celery("appb")\n\n@app.task\ndef send_email():\n    return "b"\n',
  }, null, null, STRUCTURAL);
  assert.ok(!enqueues(g).includes('function:appa/caller.py:run -> job:celery:appb/tasks.py:send_email'),
    `fabricated cross-app edge on unimported name: ${enqueues(g).join(', ')}`);
  assert.ok(!jobNodes(g).includes('job:celery:send_email'),
    `phantom job fabricated: ${jobNodes(g).join(', ')}`);
});

test('E-AS-01 negative: a sibling-app task is not reachable via a bare unimported name (structural)', async () => {
  // backend may import tasklib (library) but NOT backend2, a sibling SERVICE app.
  const g = await analyze({
    ...base(),
    'backend/views.py': 'def run():\n    return send_email.delay()\n',
    'backend2/pyproject.toml': '[project]\nname = "backend2"\n',
    'backend2/requirements.txt': 'fastapi\n',
    'backend2/main.py': 'from fastapi import FastAPI\n\napp = FastAPI()\n',
    'backend2/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 2\n',
  }, null, null, STRUCTURAL);
  assert.ok(!enqueues(g).includes('function:backend/views.py:run -> job:celery:backend2/tasks.py:send_email'),
    `fabricated sibling-app edge: ${enqueues(g).join(', ')}`);
});

test('E-AS-01 determinism: incremental analyze matches a clean rebuild (structural)', async () => {
  const files = {
    ...base(),
    'backend/views.py': 'from tasklib import tasks\n\ndef run():\n    return tasks.send_email.delay()\n',
  };
  const strip = (graph) => ({
    nodes: [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id)),
    edges: [...graph.edges].sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.label.localeCompare(b.label)),
    unresolved: [...(graph.unresolved ?? [])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  });
  const g1 = await analyze(files, null, null, STRUCTURAL);
  const inc = await analyze(files, g1, null, STRUCTURAL);
  const clean = await analyze(files, null, null, STRUCTURAL);
  assert.deepEqual(strip(inc), strip(clean));
});