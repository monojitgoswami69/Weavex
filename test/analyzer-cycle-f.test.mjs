import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

// Cycle-F regression suite for the Celery resolution path (src/detectors/async.mjs):
//  F-AS-01 — beat_schedule `name=` custom-task refs must match the FULL dotted
//            registered task-name key, not just the last segment (which drops the
//            edge when the function is differently named, or mis-targets a same-named
//            sibling function).
//  F-AS-02 — a module-qualified receiver (mod.func.delay) resolves exclusively through
//            the imported module and must never be overridden by the caller's own
//            same-named task.
// All D/E controls (cross-owner library enqueues, sibling-service refusal, two-app
// anti-fabrication, no phantom job, determinism) must keep passing.

const STRUCTURAL = { analysisMode: 'structural' };
const AUTO = { analysisMode: 'auto' };
const MODES = [STRUCTURAL, AUTO];

const triggers = (g) => g.edges.filter((e) => e.label === 'triggers').map((e) => `${e.source} -> ${e.target}`);
const triggerEdges = (g) => g.edges.filter((e) => e.label === 'triggers');
const enqueues = (g) => g.edges.filter((e) => e.label === 'enqueues').map((e) => `${e.source} -> ${e.target}`);
const jobNodes = (g) => g.nodes.filter((n) => n.type === 'job').map((n) => n.id);

// ---- F-AS-01: custom name= beat refs ----------------------------------------------

const customNameBeat = () => ({
  'tasks.py': 'from celery import Celery\napp = Celery("x")\n\n@app.task(name="proj.tasks.send_email")\ndef send_email_task():\n    return 1\n\napp.conf.beat_schedule = {\n    "send": {"task": "proj.tasks.send_email", "schedule": 60},\n}\n',
});

for (const mode of MODES) {
  test(`F-AS-01: beat name= custom ref links the differently-named task (${mode.analysisMode})`, async () => {
    const g = await analyze(customNameBeat(), null, null, mode);
    assert.ok(triggers(g).includes('scheduled_task:tasks.py:9:send_email -> job:celery:tasks.py:send_email_task'),
      `expected full-name beat triggers edge: ${triggers(g).join(', ')}`);
    const edge = triggerEdges(g).find((e) => e.target === 'job:celery:tasks.py:send_email_task');
    assert.equal(edge.provenance, 'RESOLVED');
  });
}

test('F-AS-01: beat name= ref prefers the exact custom name over a same-named sibling task (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import Celery\napp = Celery("x")\n\n@app.task(name="proj.tasks.send_email")\ndef send_email_task():\n    return 1\n\n@app.task\ndef send_email():\n    return 2\n\napp.conf.beat_schedule = {\n    "send": {"task": "proj.tasks.send_email", "schedule": 60},\n}\n',
  }, null, null, STRUCTURAL);
  assert.ok(triggers(g).includes('scheduled_task:tasks.py:13:send_email -> job:celery:tasks.py:send_email_task'),
    `expected exact custom-name target: ${triggers(g).join(', ')}`);
  assert.ok(!triggers(g).some((t) => t.endsWith('-> job:celery:tasks.py:send_email')),
    `mis-targeted the same-named sibling task: ${triggers(g).join(', ')}`);
});

test('F-AS-01: separate beat config file links a custom-name task in another file (structural)', async () => {
  const g = await analyze({
    'backend/requirements.txt': 'celery\nfastapi\n',
    'backend/main.py': 'from fastapi import FastAPI\n\napp = FastAPI()\n',
    'backend/tasks.py': 'from celery import Celery\napp = Celery("backend")\n\n@app.task(name="proj.tasks.send_email")\ndef send_email_task():\n    return 1\n',
    'backend/celeryconfig.py': 'beat_schedule = {\n    "send": {"task": "proj.tasks.send_email", "schedule": 60},\n}\n',
  }, null, null, STRUCTURAL);
  assert.ok(triggers(g).some((t) => t.startsWith('scheduled_task:backend/celeryconfig.py:') && t.endsWith('-> job:celery:backend/tasks.py:send_email_task')),
    `expected cross-file custom-name beat edge: ${triggers(g).join(', ')}`);
});

// Cross-owner: a library task with a custom name referenced by an application's beat.
const crossOwnerBase = () => ({
  'tasklib/pyproject.toml': '[project]\nname = "tasklib"\nversion = "0.1.0"\n',
  'tasklib/__init__.py': '',
  'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task(name="tasklib.tasks.send_email")\ndef send_email_task():\n    return 1\n',
  'backend/requirements.txt': 'celery\nfastapi\n',
  'backend/helpers.py': 'def helper():\n    return 1\n',
  'backend/main.py': 'from fastapi import FastAPI\nimport helpers\n\napp = FastAPI()\n',
});

for (const mode of MODES) {
  test(`F-AS-01: cross-owner library custom-name beat ref resolves (${mode.analysisMode})`, async () => {
    const g = await analyze({
      ...crossOwnerBase(),
      'backend/celeryconfig.py': 'beat_schedule = {\n    "send": {"task": "tasklib.tasks.send_email", "schedule": 60},\n}\n',
    }, null, null, mode);
    assert.ok(triggers(g).some((t) => t.endsWith('-> job:celery:tasklib/tasks.py:send_email_task')),
      `expected cross-owner custom-name beat edge: ${triggers(g).join(', ')}`);
  });
}

// ---- F-AS-02: module-qualified priority over own same-named task ------------------

const moduleOverride = () => ({
  'tasklib/pyproject.toml': '[project]\nname = "tasklib"\nversion = "0.1.0"\n',
  'tasklib/__init__.py': '',
  'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return "lib"\n',
  'backend/requirements.txt': 'celery\nfastapi\n',
  'backend/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
  'backend/views.py': 'from celery import shared_task\nfrom tasklib import tasks\n\n@shared_task\ndef send_email():\n    return "local"\n\ndef run():\n    return tasks.send_email.delay()\n',
});

for (const mode of MODES) {
  test(`F-AS-02: module-qualified .delay beats the caller's own same-named task (${mode.analysisMode})`, async () => {
    const g = await analyze(moduleOverride(), null, null, mode);
    assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'),
      `expected imported module task: ${enqueues(g).join(', ')}`);
    assert.ok(!enqueues(g).includes('function:backend/views.py:run -> job:celery:backend/views.py:send_email'),
      `overrode with the caller's own task: ${enqueues(g).join(', ')}`);
  });
}

test('F-AS-02: a qualified receiver never falls back to the own task when the module lacks it (structural)', async () => {
  const g = await analyze({
    ...moduleOverride(),
    // tasklib has only send_email; the caller defines other_task locally and calls
    // tasks.other_task.delay() — the qualified receiver cannot denote the own task.
    'backend/views.py': 'from celery import shared_task\nfrom tasklib import tasks\n\n@shared_task\ndef other_task():\n    return "local"\n\ndef run():\n    return tasks.other_task.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(!enqueues(g).includes('function:backend/views.py:run -> job:celery:backend/views.py:other_task'),
    `fabricated own-task fallback for a qualified receiver: ${enqueues(g).join(', ')}`);
  assert.equal(enqueues(g).length, 0, `unexpected enqueues: ${enqueues(g).join(', ')}`);
});

// ---- D/E controls kept green -------------------------------------------------------

test('F control: cross-owner library module-qualified enqueues still resolves (structural)', async () => {
  const g = await analyze({
    ...crossOwnerBase(),
    'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
    'backend/views.py': 'from tasklib import tasks\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'),
    `expected cross-owner library enqueues: ${enqueues(g).join(', ')}`);
});

test('F control: no phantom job when the caller imports celery (structural)', async () => {
  const g = await analyze({
    ...crossOwnerBase(),
    'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
    'backend/views.py': 'from celery import Celery\nfrom tasklib import tasks\n\napp = Celery("backend")\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'),
    `expected real job linked: ${enqueues(g).join(', ')}`);
  assert.ok(!jobNodes(g).includes('job:celery:send_email'), `phantom job fabricated: ${jobNodes(g).join(', ')}`);
});

test('F negative: two-app same-name unimported bare name never fabricates (structural)', async () => {
  const g = await analyze({
    'appa/package.json': JSON.stringify({ name: 'appa' }),
    'appa/caller.py': 'def run():\n    return send_email.delay()\n',
    'appb/package.json': JSON.stringify({ name: 'appb' }),
    'appb/tasks.py': 'from celery import Celery\napp = Celery("appb")\n\n@app.task\ndef send_email():\n    return "b"\n',
  }, null, null, STRUCTURAL);
  assert.ok(!enqueues(g).includes('function:appa/caller.py:run -> job:celery:appb/tasks.py:send_email'),
    `fabricated cross-app edge: ${enqueues(g).join(', ')}`);
  assert.ok(!jobNodes(g).includes('job:celery:send_email'), `phantom job fabricated: ${jobNodes(g).join(', ')}`);
});

test('F negative: a sibling-service task is not reachable via a bare unimported name (structural)', async () => {
  const g = await analyze({
    ...crossOwnerBase(),
    'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
    'backend/views.py': 'def run():\n    return send_email.delay()\n',
    'backend2/pyproject.toml': '[project]\nname = "backend2"\n',
    'backend2/requirements.txt': 'fastapi\n',
    'backend2/main.py': 'from fastapi import FastAPI\n\napp = FastAPI()\n',
    'backend2/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 2\n',
  }, null, null, STRUCTURAL);
  assert.ok(!enqueues(g).includes('function:backend/views.py:run -> job:celery:backend2/tasks.py:send_email'),
    `fabricated sibling-service edge: ${enqueues(g).join(', ')}`);
});

test('F determinism: incremental analyze matches a clean rebuild (structural)', async () => {
  const files = moduleOverride();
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