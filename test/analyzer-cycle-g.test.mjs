import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

// Cycle-G regression suite: CLEAN SEPARATION of the two Celery resolution semantics.
//  DELAY path (.delay/.apply_async) denotes FUNCTION OBJECTS → resolve by function
//    name only (never a custom name= key); module-qualified binds the module prefix,
//    follows re-exports, and never resolves to the caller's own same-named task.
//  BEAT path (beat_schedule string) denotes a TASK NAME → exact full custom name=
//    key first, then default `module.funcName` mapped to THAT module's file (respect
//    the qualifier, no alphabetical pick, no own-task override).
//  G-AS-01 re-export fall-through, G-AS-02 function-name-only delay, G-AS-03 multiline
//  decorators, G-AS-04 beat module-qualifier mapping. All D/E/F controls kept green.

const STRUCTURAL = { analysisMode: 'structural' };
const AUTO = { analysisMode: 'auto' };
const MODES = [STRUCTURAL, AUTO];

const enqueues = (g) => g.edges.filter((e) => e.label === 'enqueues').map((e) => `${e.source} -> ${e.target}`);
const enqueueEdges = (g) => g.edges.filter((e) => e.label === 'enqueues');
const triggers = (g) => g.edges.filter((e) => e.label === 'triggers').map((e) => `${e.source} -> ${e.target}`);
const jobNodes = (g) => g.nodes.filter((n) => n.type === 'job').map((n) => n.id);

const projBase = () => ({
  'proj/pyproject.toml': '[project]\nname="proj"\nversion="0.1.0"\n',
  'proj/__init__.py': '',
  'proj/tasks/emails.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
});

// ---- G-AS-01: re-export fall-through (delay path) ----------------------------------

const reexportPackage = () => ({
  ...projBase(),
  'proj/tasks/__init__.py': 'from .emails import send_email\n',
  'proj/views.py': 'from proj import tasks\n\ndef run():\n    return tasks.send_email.delay()\n',
});

for (const mode of MODES) {
  test(`G-AS-01: package re-export .delay resolves to the defining module (${mode.analysisMode})`, async () => {
    const g = await analyze(reexportPackage(), null, null, mode);
    assert.ok(enqueues(g).includes('function:proj/views.py:run -> job:celery:proj/tasks/emails.py:send_email'),
      `expected re-export enqueues edge: ${enqueues(g).join(', ')}`);
    assert.equal(enqueueEdges(g).find((e) => e.target.endsWith('emails.py:send_email')).provenance, 'RESOLVED');
  });
}

test('G-AS-01: star re-export .delay resolves via allows-gated function search (structural)', async () => {
  const g = await analyze({
    ...projBase(),
    'proj/tasks/__init__.py': 'from .emails import *\n',
    'proj/views.py': 'from proj import tasks\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:proj/views.py:run -> job:celery:proj/tasks/emails.py:send_email'),
    `expected star re-export edge: ${enqueues(g).join(', ')}`);
});

const flatCrossOwner = () => ({
  'tasklib/pyproject.toml': '[project]\nname="tasklib"\nversion="0.1.0"\n',
  'tasklib/__init__.py': '',
  'tasklib/emails.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
  'tasklib/tasks.py': 'from .emails import send_email\n',
  'backend/requirements.txt': 'celery\nfastapi\n',
  'backend/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
  'backend/views.py': 'from tasklib import tasks\n\ndef run():\n    return tasks.send_email.apply_async()\n',
});

for (const mode of MODES) {
  test(`G-AS-01: flat cross-owner re-export .apply_async resolves (${mode.analysisMode})`, async () => {
    const g = await analyze(flatCrossOwner(), null, null, mode);
    assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/emails.py:send_email'),
      `expected cross-owner re-export apply_async edge: ${enqueues(g).join(', ')}`);
  });
}

// ---- G-AS-02: delay resolves by FUNCTION name, never a custom name= key ------------

const customKeyCollision = () => ({
  'proj/pyproject.toml': '[project]\nname="proj"\nversion="0.1.0"\n',
  'proj/__init__.py': '',
  'proj/tasks.py': 'from celery import Celery\napp=Celery("x")\n\n@app.task(name="tasks.bar")\ndef foo():\n    return 1\n\n@app.task\ndef bar():\n    return 2\n',
  'proj/views.py': 'from proj import tasks\n\ndef run():\n    return tasks.bar.delay()\n',
});

for (const mode of MODES) {
  test(`G-AS-02: module-qualified .delay uses the function name, not a custom name= key (${mode.analysisMode})`, async () => {
    const g = await analyze(customKeyCollision(), null, null, mode);
    assert.ok(enqueues(g).includes('function:proj/views.py:run -> job:celery:proj/tasks.py:bar'),
      `expected function-name target bar: ${enqueues(g).join(', ')}`);
    assert.ok(!enqueues(g).includes('function:proj/views.py:run -> job:celery:proj/tasks.py:foo'),
      `mis-targeted the custom-name task foo: ${enqueues(g).join(', ')}`);
  });
}

// ---- G-AS-03: multiline decorators -------------------------------------------------

const multilineTask = () => ({
  'tasks.py': 'from celery import shared_task\n\n@shared_task(\n    bind=True,\n    autoretry_for=(Exception,),\n    retry_kwargs={"max_retries": 5},\n)\ndef retrying_task(self):\n    return 1\n\ndef run():\n    return retrying_task.delay()\n',
});

for (const mode of MODES) {
  test(`G-AS-03: multiline @shared_task registers the job and enqueue (${mode.analysisMode})`, async () => {
    const g = await analyze(multilineTask(), null, null, mode);
    assert.ok(jobNodes(g).includes('job:celery:tasks.py:retrying_task'),
      `expected multiline job node: ${jobNodes(g).join(', ')}`);
    assert.ok(enqueues(g).includes('function:tasks.py:run -> job:celery:tasks.py:retrying_task'),
      `expected multiline enqueue edge: ${enqueues(g).join(', ')}`);
  });
}

test('G-AS-03: multiline @app.task with name= feeds the beat triggers edge (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import Celery\napp = Celery("x")\n\n@app.task(\n    name="proj.tasks.retrying",\n    bind=True,\n    autoretry_for=(Exception,),\n)\ndef retrying_task(self):\n    return 1\n\napp.conf.beat_schedule = {\n    "r": {"task": "proj.tasks.retrying", "schedule": 60},\n}\n',
  }, null, null, STRUCTURAL);
  assert.ok(jobNodes(g).includes('job:celery:tasks.py:retrying_task'), `expected job: ${jobNodes(g).join(', ')}`);
  assert.ok(triggers(g).some((t) => t.endsWith('-> job:celery:tasks.py:retrying_task')),
    `expected multiline name= beat triggers: ${triggers(g).join(', ')}`);
});

test('G-AS-03 control: single-line decorator kwargs still register (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import Celery\napp = Celery("x")\n\n@app.task(name="proj.single", bind=True)\ndef single_task():\n    return 1\n\n@shared_task\ndef plain():\n    return 2\n\ndef run():\n    single_task.delay()\n    plain.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(jobNodes(g).includes('job:celery:tasks.py:single_task'), `expected single-line job: ${jobNodes(g).join(', ')}`);
  assert.ok(jobNodes(g).includes('job:celery:tasks.py:plain'), `expected bare shared_task job: ${jobNodes(g).join(', ')}`);
  assert.ok(enqueues(g).includes('function:tasks.py:run -> job:celery:tasks.py:single_task'), `expected single enqueue: ${enqueues(g).join(', ')}`);
  assert.ok(enqueues(g).includes('function:tasks.py:run -> job:celery:tasks.py:plain'), `expected plain enqueue: ${enqueues(g).join(', ')}`);
});

// ---- G-AS-04: beat default-name module qualifier mapping ---------------------------

const beatDefaultName = () => ({
  'proj/pyproject.toml': '[project]\nname="proj"\nversion="0.1.0"\n',
  'proj/__init__.py': '',
  'proj/tasks_a.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return "a"\n',
  'proj/tasks_b.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return "b"\n',
  'proj/celeryconfig.py': 'beat_schedule = {\n    "x": {"task": "proj.tasks_b.send_email", "schedule": 60},\n}\n',
});

for (const mode of MODES) {
  test(`G-AS-04: beat default name maps the module qualifier, not alphabetical (${mode.analysisMode})`, async () => {
    const g = await analyze(beatDefaultName(), null, null, mode);
    assert.ok(triggers(g).some((t) => t.endsWith('-> job:celery:proj/tasks_b.py:send_email')),
      `expected tasks_b target: ${triggers(g).join(', ')}`);
    assert.ok(!triggers(g).some((t) => t.endsWith('-> job:celery:proj/tasks_a.py:send_email')),
      `alphabetical mis-target tasks_a: ${triggers(g).join(', ')}`);
  });
}

test('G-AS-04 P5: cross-app beat ref never fabricates an edge to the own task (structural)', async () => {
  const g = await analyze({
    'appa/pyproject.toml': '[project]\nname="appa"\n',
    'appa/__init__.py': '',
    'appa/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return "a"\n',
    'appa/celeryconfig.py': 'beat_schedule = {\n    "x": {"task": "appb.tasks.send_email", "schedule": 60},\n}\n',
    'appb/pyproject.toml': '[project]\nname="appb"\n',
    'appb/__init__.py': '',
    'appb/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return "b"\n',
  }, null, null, STRUCTURAL);
  assert.ok(!triggers(g).some((t) => t.endsWith('-> job:celery:appa/tasks.py:send_email')),
    `fabricated own-task beat edge: ${triggers(g).join(', ')}`);
  // Any resolved edge must respect the explicit appb qualifier.
  for (const t of triggers(g)) assert.ok(t.endsWith('-> job:celery:appb/tasks.py:send_email'), `unexpected target: ${t}`);
});

test('G-AS-04 negative: a sibling-service beat ref is refused (structural)', async () => {
  const g = await analyze({
    'tasklib/pyproject.toml': '[project]\nname="tasklib"\n',
    'tasklib/__init__.py': '',
    'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
    'backend/requirements.txt': 'celery\nfastapi\n',
    'backend/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    'backend/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return "local"\n',
    'backend/celeryconfig.py': 'beat_schedule = {\n    "x": {"task": "backend2.tasks.send_email", "schedule": 60},\n}\n',
    'backend2/pyproject.toml': '[project]\nname="backend2"\n',
    'backend2/requirements.txt': 'fastapi\n',
    'backend2/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    'backend2/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 2\n',
  }, null, null, STRUCTURAL);
  assert.ok(!triggers(g).some((t) => t.endsWith('-> job:celery:backend/tasks.py:send_email')),
    `fabricated own-task edge: ${triggers(g).join(', ')}`);
  assert.ok(!triggers(g).some((t) => t.endsWith('-> job:celery:backend2/tasks.py:send_email')),
    `fabricated sibling-service edge: ${triggers(g).join(', ')}`);
});

// ---- D/E/F controls kept green -----------------------------------------------------

const crossOwnerBase = () => ({
  'tasklib/pyproject.toml': '[project]\nname = "tasklib"\nversion = "0.1.0"\n',
  'tasklib/__init__.py': '',
  'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
  'backend/requirements.txt': 'celery\nfastapi\n',
  'backend/helpers.py': 'def helper():\n    return 1\n',
  'backend/main.py': 'from fastapi import FastAPI\nimport helpers\n\napp = FastAPI()\n',
});

test('G control: cross-owner library module-qualified enqueues (structural)', async () => {
  const g = await analyze({
    ...crossOwnerBase(),
    'backend/views.py': 'from tasklib import tasks\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'),
    `expected cross-owner enqueues: ${enqueues(g).join(', ')}`);
});

test('G control: module-qualified priority over own same-named task (F-AS-02) (structural)', async () => {
  const g = await analyze({
    ...crossOwnerBase(),
    'backend/views.py': 'from celery import shared_task\nfrom tasklib import tasks\n\n@shared_task\ndef send_email():\n    return "local"\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'),
    `expected imported task: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes('function:backend/views.py:run -> job:celery:backend/views.py:send_email'),
    `own-task override: ${enqueues(g).join(', ')}`);
});

test('G control: custom name= beat full-match + wrong-target collision (F-AS-01) (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import Celery\napp = Celery("x")\n\n@app.task(name="proj.tasks.send_email")\ndef send_email_task():\n    return 1\n\n@app.task\ndef send_email():\n    return 2\n\napp.conf.beat_schedule = {\n    "send": {"task": "proj.tasks.send_email", "schedule": 60},\n}\n',
  }, null, null, STRUCTURAL);
  assert.ok(triggers(g).some((t) => t.endsWith('-> job:celery:tasks.py:send_email_task')),
    `expected exact custom-name target: ${triggers(g).join(', ')}`);
  assert.ok(!triggers(g).some((t) => t.endsWith('-> job:celery:tasks.py:send_email')),
    `mis-targeted sibling: ${triggers(g).join(', ')}`);
});

test('G control: no phantom job when the caller imports celery (structural)', async () => {
  const g = await analyze({
    ...crossOwnerBase(),
    'backend/views.py': 'from celery import Celery\nfrom tasklib import tasks\n\napp = Celery("backend")\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'),
    `expected real job: ${enqueues(g).join(', ')}`);
  assert.ok(!jobNodes(g).includes('job:celery:send_email'), `phantom job: ${jobNodes(g).join(', ')}`);
});

test('G negative: two-app same-name unimported bare name never fabricates (structural)', async () => {
  const g = await analyze({
    'appa/package.json': JSON.stringify({ name: 'appa' }),
    'appa/caller.py': 'def run():\n    return send_email.delay()\n',
    'appb/package.json': JSON.stringify({ name: 'appb' }),
    'appb/tasks.py': 'from celery import Celery\napp = Celery("appb")\n\n@app.task\ndef send_email():\n    return "b"\n',
  }, null, null, STRUCTURAL);
  assert.ok(!enqueues(g).includes('function:appa/caller.py:run -> job:celery:appb/tasks.py:send_email'),
    `fabricated cross-app edge: ${enqueues(g).join(', ')}`);
  assert.ok(!jobNodes(g).includes('job:celery:send_email'), `phantom job: ${jobNodes(g).join(', ')}`);
});

test('G determinism: incremental analyze matches a clean rebuild (structural)', async () => {
  const files = reexportPackage();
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