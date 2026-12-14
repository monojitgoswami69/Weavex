import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

// Cycle-H regression suite: H-AS-01 — the per-file task table must keep SEPARATE
// namespaces for function-name keys (DELAY path resolves function objects) and
// registered custom name= keys (BEAT path resolves task names). A shared namespace
// lets a custom name= clobber another task's function-name key (delay mis-target)
// and lets a bare beat name alphabetical-pick a function whose real registered name
// is module.func (beat mis-target). All D/E/F/G controls must keep passing.

const STRUCTURAL = { analysisMode: 'structural' };
const AUTO = { analysisMode: 'auto' };
const MODES = [STRUCTURAL, AUTO];

const enqueues = (g) => g.edges.filter((e) => e.label === 'enqueues').map((e) => `${e.source} -> ${e.target}`);
const enqueueEdges = (g) => g.edges.filter((e) => e.label === 'enqueues');
const triggers = (g) => g.edges.filter((e) => e.label === 'triggers').map((e) => `${e.source} -> ${e.target}`);
const jobNodes = (g) => g.nodes.filter((n) => n.type === 'job').map((n) => n.id);

const svcRoot = {
  'pyproject.toml': '[project]\nname="svc"\nversion="0.1.0"\n',
  'svc/__init__.py': '',
};

// ---- Manifestation A: DELAY resolves the function object, not a custom name= ------

// `add` is the function object; `legacy_add` merely owns the registered name "add".
const tasksAddFirst = 'from celery import Celery\napp = Celery("svc")\n\n@app.task\ndef add(x, y):\n    return x + y\n\n@app.task(name="add")\ndef legacy_add(x, y):\n    return x + y\n';
const tasksLegacyFirst = 'from celery import Celery\napp = Celery("svc")\n\n@app.task(name="add")\ndef legacy_add(x, y):\n    return x + y\n\n@app.task\ndef add(x, y):\n    return x + y\n';
const ADD_JOB = 'job:celery:svc/tasks.py:add';
const LEGACY_JOB = 'job:celery:svc/tasks.py:legacy_add';

for (const mode of MODES) {
  test(`H-AS-01 A: bare-import .delay targets the function add, not custom-name legacy_add (${mode.analysisMode})`, async () => {
    const g = await analyze({
      ...svcRoot,
      'svc/tasks.py': tasksAddFirst,
      'svc/views.py': 'from svc.tasks import add\n\ndef enqueue():\n    return add.delay(1, 2)\n',
    }, null, null, mode);
    assert.ok(enqueues(g).includes(`function:svc/views.py:enqueue -> ${ADD_JOB}`),
      `expected function-object add: ${enqueues(g).join(', ')}`);
    assert.ok(!enqueues(g).includes(`function:svc/views.py:enqueue -> ${LEGACY_JOB}`),
      `mis-targeted custom-name legacy_add: ${enqueues(g).join(', ')}`);
    assert.equal(enqueueEdges(g).find((e) => e.target === ADD_JOB).provenance, 'RESOLVED');
  });
}

test('H-AS-01 A: reversed declaration order still targets the function add (structural)', async () => {
  const g = await analyze({
    ...svcRoot,
    'svc/tasks.py': tasksLegacyFirst,
    'svc/views.py': 'from svc.tasks import add\n\ndef enqueue():\n    return add.delay(1, 2)\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:svc/views.py:enqueue -> ${ADD_JOB}`),
    `expected add regardless of order: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes(`function:svc/views.py:enqueue -> ${LEGACY_JOB}`),
    `mis-targeted legacy_add: ${enqueues(g).join(', ')}`);
});

for (const mode of MODES) {
  test(`H-AS-01 A: module-qualified tasks.add.delay targets the function add (${mode.analysisMode})`, async () => {
    const g = await analyze({
      ...svcRoot,
      'svc/tasks.py': tasksAddFirst,
      'svc/views.py': 'from svc import tasks\n\ndef enqueue():\n    return tasks.add.delay(1, 2)\n',
    }, null, null, mode);
    assert.ok(enqueues(g).includes(`function:svc/views.py:enqueue -> ${ADD_JOB}`),
      `expected module-qualified add: ${enqueues(g).join(', ')}`);
    assert.ok(!enqueues(g).includes(`function:svc/views.py:enqueue -> ${LEGACY_JOB}`),
      `mis-targeted legacy_add: ${enqueues(g).join(', ')}`);
  });
}

// ---- Manifestation B: unqualified BEAT name matches a registered name, not a func --

const beatConfig = 'beat_schedule = {\n    "x": {"task": "add", "schedule": 60},\n}\n';
const funcAdd = 'from celery import shared_task\n\n@shared_task\ndef add():\n    return 1\n';
const customAdd = 'from celery import Celery\napp = Celery("svc")\n\n@app.task(name="add")\ndef legacy_add():\n    return 2\n';

for (const mode of MODES) {
  test(`H-AS-01 B: unqualified beat "add" targets the registered custom name (${mode.analysisMode})`, async () => {
    const g = await analyze({
      ...svcRoot,
      'svc/a_tasks.py': funcAdd,       // registers svc.a_tasks.add (function key "add")
      'svc/z_tasks.py': customAdd,     // registers the NAME "add"
      'svc/celeryconfig.py': beatConfig,
    }, null, null, mode);
    assert.ok(triggers(g).some((t) => t.endsWith('-> job:celery:svc/z_tasks.py:legacy_add')),
      `expected registered-name legacy_add: ${triggers(g).join(', ')}`);
    assert.ok(!triggers(g).some((t) => t.endsWith('-> job:celery:svc/a_tasks.py:add')),
      `alphabetical mis-target a_tasks.add: ${triggers(g).join(', ')}`);
  });
}

test('H-AS-01 B: reversed file order still targets the registered custom name (structural)', async () => {
  const g = await analyze({
    ...svcRoot,
    'svc/a_tasks.py': customAdd,     // custom name "add" in the alphabetically-first file
    'svc/z_tasks.py': funcAdd,       // function key "add" in the alphabetically-last file
    'svc/celeryconfig.py': beatConfig,
  }, null, null, STRUCTURAL);
  assert.ok(triggers(g).some((t) => t.endsWith('-> job:celery:svc/a_tasks.py:legacy_add')),
    `expected registered-name legacy_add: ${triggers(g).join(', ')}`);
  assert.ok(!triggers(g).some((t) => t.endsWith('-> job:celery:svc/z_tasks.py:add')),
    `mis-target function-key add: ${triggers(g).join(', ')}`);
});

test('H-AS-01: qualified beat name is unaffected by a bare custom-name collision (structural)', async () => {
  const g = await analyze({
    ...svcRoot,
    'svc/tasks.py': tasksAddFirst,   // funcName add + custom name "add" on legacy_add
    'svc/celeryconfig.py': 'beat_schedule = {\n    "x": {"task": "svc.tasks.add", "schedule": 60},\n}\n',
  }, null, null, STRUCTURAL);
  assert.ok(triggers(g).some((t) => t.endsWith(`-> ${ADD_JOB}`)),
    `expected qualified default name to map to function add: ${triggers(g).join(', ')}`);
  assert.ok(!triggers(g).some((t) => t.endsWith(`-> ${LEGACY_JOB}`)),
    `qualified ref mis-targeted legacy_add: ${triggers(g).join(', ')}`);
});

// ---- Prior controls kept green -----------------------------------------------------

const crossOwnerBase = () => ({
  'tasklib/pyproject.toml': '[project]\nname = "tasklib"\nversion = "0.1.0"\n',
  'tasklib/__init__.py': '',
  'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
  'backend/requirements.txt': 'celery\nfastapi\n',
  'backend/helpers.py': 'def helper():\n    return 1\n',
  'backend/main.py': 'from fastapi import FastAPI\nimport helpers\n\napp = FastAPI()\n',
});

test('H control: cross-owner library module-qualified enqueues (structural)', async () => {
  const g = await analyze({
    ...crossOwnerBase(),
    'backend/views.py': 'from tasklib import tasks\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'),
    `expected cross-owner enqueues: ${enqueues(g).join(', ')}`);
});

test('H control: module-qualified priority over own same-named task (F-AS-02) (structural)', async () => {
  const g = await analyze({
    ...crossOwnerBase(),
    'backend/views.py': 'from celery import shared_task\nfrom tasklib import tasks\n\n@shared_task\ndef send_email():\n    return "local"\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'),
    `expected imported task: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes('function:backend/views.py:run -> job:celery:backend/views.py:send_email'),
    `own-task override: ${enqueues(g).join(', ')}`);
});

test('H control: qualified custom-name beat full-match + wrong-target collision (F-AS-01) (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import Celery\napp = Celery("x")\n\n@app.task(name="proj.tasks.send_email")\ndef send_email_task():\n    return 1\n\n@app.task\ndef send_email():\n    return 2\n\napp.conf.beat_schedule = {\n    "send": {"task": "proj.tasks.send_email", "schedule": 60},\n}\n',
  }, null, null, STRUCTURAL);
  assert.ok(triggers(g).some((t) => t.endsWith('-> job:celery:tasks.py:send_email_task')),
    `expected exact custom-name target: ${triggers(g).join(', ')}`);
  assert.ok(!triggers(g).some((t) => t.endsWith('-> job:celery:tasks.py:send_email')),
    `mis-targeted sibling: ${triggers(g).join(', ')}`);
});

test('H control: package re-export .delay resolves to the defining module (G-AS-01) (structural)', async () => {
  const g = await analyze({
    'proj/pyproject.toml': '[project]\nname="proj"\n',
    'proj/__init__.py': '',
    'proj/tasks/__init__.py': 'from .emails import send_email\n',
    'proj/tasks/emails.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
    'proj/views.py': 'from proj import tasks\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:proj/views.py:run -> job:celery:proj/tasks/emails.py:send_email'),
    `expected re-export edge: ${enqueues(g).join(', ')}`);
});

test('H control: multiline decorator registers job + enqueue (G-AS-03) (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import shared_task\n\n@shared_task(\n    bind=True,\n    autoretry_for=(Exception,),\n    retry_kwargs={"max_retries": 5},\n)\ndef retrying_task(self):\n    return 1\n\ndef run():\n    return retrying_task.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(jobNodes(g).includes('job:celery:tasks.py:retrying_task'), `expected multiline job: ${jobNodes(g).join(', ')}`);
  assert.ok(enqueues(g).includes('function:tasks.py:run -> job:celery:tasks.py:retrying_task'), `expected multiline enqueue: ${enqueues(g).join(', ')}`);
});

test('H control: beat default-name module qualifier mapping (G-AS-04) (structural)', async () => {
  const g = await analyze({
    'proj/pyproject.toml': '[project]\nname="proj"\n',
    'proj/__init__.py': '',
    'proj/tasks_a.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return "a"\n',
    'proj/tasks_b.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return "b"\n',
    'proj/celeryconfig.py': 'beat_schedule = {\n    "x": {"task": "proj.tasks_b.send_email", "schedule": 60},\n}\n',
  }, null, null, STRUCTURAL);
  assert.ok(triggers(g).some((t) => t.endsWith('-> job:celery:proj/tasks_b.py:send_email')),
    `expected tasks_b target: ${triggers(g).join(', ')}`);
  assert.ok(!triggers(g).some((t) => t.endsWith('-> job:celery:proj/tasks_a.py:send_email')),
    `alphabetical mis-target: ${triggers(g).join(', ')}`);
});

test('H control: no phantom job when the caller imports celery (structural)', async () => {
  const g = await analyze({
    ...crossOwnerBase(),
    'backend/views.py': 'from celery import Celery\nfrom tasklib import tasks\n\napp = Celery("backend")\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'),
    `expected real job: ${enqueues(g).join(', ')}`);
  assert.ok(!jobNodes(g).includes('job:celery:send_email'), `phantom job: ${jobNodes(g).join(', ')}`);
});

test('H negative: two-app same-name unimported bare name never fabricates (structural)', async () => {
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

test('H negative: a sibling-service task is not reachable via a bare unimported name (structural)', async () => {
  const g = await analyze({
    ...crossOwnerBase(),
    'backend/views.py': 'def run():\n    return send_email.delay()\n',
    'backend2/pyproject.toml': '[project]\nname = "backend2"\n',
    'backend2/requirements.txt': 'fastapi\n',
    'backend2/main.py': 'from fastapi import FastAPI\n\napp = FastAPI()\n',
    'backend2/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 2\n',
  }, null, null, STRUCTURAL);
  assert.ok(!enqueues(g).includes('function:backend/views.py:run -> job:celery:backend2/tasks.py:send_email'),
    `fabricated sibling-service edge: ${enqueues(g).join(', ')}`);
});

test('H determinism: incremental analyze matches a clean rebuild (structural)', async () => {
  const files = {
    ...svcRoot,
    'svc/tasks.py': tasksAddFirst,
    'svc/views.py': 'from svc.tasks import add\n\ndef enqueue():\n    return add.delay(1, 2)\n',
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