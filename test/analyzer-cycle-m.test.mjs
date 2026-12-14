import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

// Cycle-M regression suite: a SHARED root cause — consumers reading entry-level
// imp.resolvedFile instead of per-name n.resolvedFile for a multi-name from-import of
// SUBMODULES (`from pkg import tasks, other`). structural-python sets entry.resolvedFile
// to the PACKAGE when >1 member resolves, while each names[].resolvedFile correctly
// points to the MEMBER module. Two sites fixed to mirror backend-python.mjs:47
// (`n.resolvedFile ?? imp.resolvedFile`, symbol `n.resolvedFile ? '*' : n.name`):
//   M-AN-01 async.mjs pyImportBindings  -> wrong enqueues target + missed beat trigger.
//   M-AN-02 semantics.mjs importedFilesFor -> missed decorated_by (module-alias decorator).
// All D/E/F/G/H/I/J/K controls stay green.

const STRUCTURAL = { analysisMode: 'structural' };
const AUTO = { analysisMode: 'auto' };
const MODES = [STRUCTURAL, AUTO];

const enqueues = (g) => g.edges.filter((e) => e.label === 'enqueues').map((e) => `${e.source} -> ${e.target}`);
const triggers = (g) => g.edges.filter((e) => e.label === 'triggers').map((e) => `${e.source} -> ${e.target}`);
const decorated = (g) => g.edges.filter((e) => e.label === 'decorated_by').map((e) => `${e.source} -> ${e.target}`);
const schedNodes = (g) => g.nodes.filter((n) => n.type === 'scheduled_task');
const jobNodes = (g) => g.nodes.filter((n) => n.type === 'job').map((n) => n.id);

const PKG = {
  'pkg/__init__.py': '',
  'pkg/tasks.py': 'from celery import Celery\napp=Celery("t")\n@app.task\ndef send_email(x): return x',
  'pkg/other.py': 'from celery import Celery\napp=Celery("o")\n@app.task\ndef send_email(x): return x+1',
};
const TASKS_JOB = 'job:celery:pkg/tasks.py:send_email';
const OTHER_JOB = 'job:celery:pkg/other.py:send_email';

// ---- M-AN-01: multi-name from-of-module enqueues bind the MEMBER module -------------

for (const mode of MODES) {
  test(`M-AN-01: multi-name from-of-module enqueues target tasks, not other (${mode.analysisMode})`, async () => {
    const g = await analyze({ ...PKG, 'caller.py': 'from pkg import tasks, other\ndef run():\n    tasks.send_email.delay(1)' }, null, undefined, mode);
    assert.ok(enqueues(g).includes(`function:caller.py:run -> ${TASKS_JOB}`), `expected tasks target: ${enqueues(g).join(', ')}`);
    assert.ok(!enqueues(g).includes(`function:caller.py:run -> ${OTHER_JOB}`), `mis-bound to other: ${enqueues(g).join(', ')}`);
  });
}

test('M-AN-01: 3-module collision picks the qualified module z, not alphabetical a (structural)', async () => {
  const g = await analyze({
    'pkg/__init__.py': '',
    'pkg/z.py': 'from celery import shared_task\n@shared_task\ndef job(): return 1',
    'pkg/a.py': 'from celery import shared_task\n@shared_task\ndef job(): return 2',
    'caller.py': 'from pkg import z, a\ndef run():\n    z.job.delay()',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:caller.py:run -> job:celery:pkg/z.py:job'), `expected z: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).some((e) => e.endsWith('job:celery:pkg/a.py:job')), `alphabetical mis-bind to a: ${enqueues(g).join(', ')}`);
});

test('M-AN-01: aliased multi-name (tasks as t, other as o) binds t to tasks (structural)', async () => {
  const g = await analyze({ ...PKG, 'caller.py': 'from pkg import tasks as t, other as o\ndef run():\n    t.send_email.delay(1)' }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${TASKS_JOB}`), `expected tasks via alias: ${enqueues(g).join(', ')}`);
});

test('M-AN-01: relative multi-name (from . import tasks, other) binds tasks (structural)', async () => {
  const g = await analyze({ ...PKG, 'pkg/caller.py': 'from . import tasks, other\ndef run():\n    tasks.send_email.delay(1)' }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:pkg/caller.py:run -> ${TASKS_JOB}`), `expected tasks via relative: ${enqueues(g).join(', ')}`);
});

test('M-AN-01: mixed module+symbol (from pkg import tasks, helper) binds tasks module (structural)', async () => {
  const g = await analyze({ ...PKG, 'pkg/__init__.py': 'def helper(): return 0', 'caller.py': 'from pkg import tasks, helper\ndef run():\n    tasks.send_email.delay(1)' }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${TASKS_JOB}`), `expected tasks: ${enqueues(g).join(', ')}`);
});

test('M-AN-01 control: single-name from-of-module still correct (structural)', async () => {
  const g = await analyze({ ...PKG, 'caller.py': 'from pkg import tasks\ndef run():\n    tasks.send_email.delay(1)' }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${TASKS_JOB}`), `expected tasks: ${enqueues(g).join(', ')}`);
});

test('M-AN-01 control: dotted import pkg.tasks still correct (structural)', async () => {
  const g = await analyze({ ...PKG, 'caller.py': 'import pkg.tasks\ndef run():\n    pkg.tasks.send_email.delay(1)' }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${TASKS_JOB}`), `expected tasks via dotted: ${enqueues(g).join(', ')}`);
});

// ---- M-AN-01: multi-name beat trigger binds the member module ----------------------

for (const mode of MODES) {
  test(`M-AN-01: multi-name beat schedule emits the triggers edge (${mode.analysisMode})`, async () => {
    const g = await analyze({ ...PKG, 'cfg.py': 'from pkg import tasks, other\napp.conf.beat_schedule = {"e": {"task": "tasks.send_email", "schedule": 60}}' }, null, undefined, mode);
    assert.equal(schedNodes(g).length, 1, `expected one scheduled_task: ${schedNodes(g).map((s) => s.id).join(', ')}`);
    assert.ok(triggers(g).some((t) => t.endsWith(`-> ${TASKS_JOB}`)), `expected beat trigger to tasks: ${triggers(g).join(', ')}`);
  });
}

test('M-AN-01 control: single-name beat schedule emits the triggers edge (structural)', async () => {
  const g = await analyze({ ...PKG, 'cfg.py': 'from pkg import tasks\napp.conf.beat_schedule = {"e": {"task": "tasks.send_email", "schedule": 60}}' }, null, undefined, STRUCTURAL);
  assert.ok(triggers(g).some((t) => t.endsWith(`-> ${TASKS_JOB}`)), `expected beat trigger: ${triggers(g).join(', ')}`);
});

// ---- M-AN-02: multi-name module-alias decorator definition -------------------------

const DECO_PKG = {
  'pkg/__init__.py': '',
  'pkg/deco.py': 'def retry(f): return f',
  'pkg/other.py': 'def retry(f): return f',
};
const DECO_EDGE = 'function:caller.py:handler -> decorator:pkg/deco.py:retry';

for (const mode of MODES) {
  test(`M-AN-02: multi-name module-alias decorator resolves decorated_by (${mode.analysisMode})`, async () => {
    const g = await analyze({ ...DECO_PKG, 'caller.py': 'from pkg import deco, other\n@deco.retry\ndef handler(): pass' }, null, undefined, mode);
    assert.ok(decorated(g).includes(DECO_EDGE), `expected decorated_by to deco: ${decorated(g).join(', ')}`);
    assert.ok(!decorated(g).some((e) => e.endsWith('decorator:pkg/other.py:retry')), `mis-bound to other: ${decorated(g).join(', ')}`);
  });
}

test('M-AN-02 control: single-name module-alias decorator still correct (structural)', async () => {
  const g = await analyze({ ...DECO_PKG, 'caller.py': 'from pkg import deco\n@deco.retry\ndef handler(): pass' }, null, undefined, STRUCTURAL);
  assert.ok(decorated(g).includes(DECO_EDGE), `expected decorated_by: ${decorated(g).join(', ')}`);
});

test('M-AN-02 control: direct symbol decorator import still correct (structural)', async () => {
  const g = await analyze({ ...DECO_PKG, 'caller.py': 'from pkg.deco import retry\n@retry\ndef handler(): pass' }, null, undefined, STRUCTURAL);
  assert.ok(decorated(g).includes(DECO_EDGE), `expected decorated_by via symbol import: ${decorated(g).join(', ')}`);
});

// ---- Prior controls kept green -----------------------------------------------------

test('M control: module-qualified priority over own same-named task (F-AS-02) (structural)', async () => {
  const g = await analyze({
    ...PKG,
    'caller.py': 'from celery import shared_task\nfrom pkg import tasks\n@shared_task\ndef send_email(): return 0\ndef run():\n    tasks.send_email.delay()',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${TASKS_JOB}`), `expected imported tasks: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).some((e) => e.endsWith('job:celery:caller.py:send_email')), `own-task override: ${enqueues(g).join(', ')}`);
});

test('M control: namespace separation — delay function vs custom-name collision (H) (structural)', async () => {
  const g = await analyze({
    'pyproject.toml': '[project]\nname="svc"\n',
    'svc/__init__.py': '',
    'svc/tasks.py': 'from celery import Celery\napp = Celery("svc")\n\n@app.task\ndef add(x, y):\n    return x + y\n\n@app.task(name="add")\ndef legacy_add(x, y):\n    return x + y\n',
    'svc/views.py': 'from svc.tasks import add\n\ndef enqueue():\n    return add.delay(1, 2)\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:svc/views.py:enqueue -> job:celery:svc/tasks.py:add'), `expected function add: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes('function:svc/views.py:enqueue -> job:celery:svc/tasks.py:legacy_add'), `mis-targeted legacy_add: ${enqueues(g).join(', ')}`);
});

test('M control: module re-export .delay resolves to the defining module (G-AS-01) (structural)', async () => {
  const g = await analyze({
    'pkg/__init__.py': '',
    'pkg/tasks.py': 'from celery import shared_task\n@shared_task\ndef send_email(): return 1',
    'pkg/facade.py': 'from pkg.tasks import send_email',
    'caller.py': 'from pkg import facade\ndef run():\n    facade.send_email.delay()',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:caller.py:run -> job:celery:pkg/tasks.py:send_email'), `expected defining module via re-export: ${enqueues(g).join(', ')}`);
});

test('M control: cross-owner library module-qualified enqueues (structural)', async () => {
  const g = await analyze({
    'tasklib/pyproject.toml': '[project]\nname = "tasklib"\n',
    'tasklib/__init__.py': '',
    'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
    'backend/requirements.txt': 'celery\nfastapi\n',
    'backend/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    'backend/views.py': 'from tasklib import tasks\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'), `expected cross-owner enqueues: ${enqueues(g).join(', ')}`);
});

test('M control: no phantom job when the caller imports celery (structural)', async () => {
  const g = await analyze({
    'tasklib/pyproject.toml': '[project]\nname = "tasklib"\n',
    'tasklib/__init__.py': '',
    'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
    'backend/requirements.txt': 'celery\nfastapi\n',
    'backend/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    'backend/views.py': 'from celery import Celery\nfrom tasklib import tasks\n\napp = Celery("backend")\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'), `expected real job: ${enqueues(g).join(', ')}`);
  assert.ok(!jobNodes(g).includes('job:celery:send_email'), `phantom job: ${jobNodes(g).join(', ')}`);
});

test('M control: stacked multiline second decorator registers (I-AS-01) (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import shared_task\nfrom tenacity import retry\n\n@shared_task\n@retry(\n    stop_max_attempt_number=3,\n    wait_fixed=1000,\n)\ndef important_task():\n    return 1\n\ndef run():\n    return important_task.delay()\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(jobNodes(g).includes('job:celery:tasks.py:important_task'), `expected job: ${jobNodes(g).join(', ')}`);
  assert.ok(enqueues(g).includes('function:tasks.py:run -> job:celery:tasks.py:important_task'), `expected enqueue: ${enqueues(g).join(', ')}`);
});

test('M control: string-faithful sanitizer — triple escaped-close keeps both beat entries (K) (structural)', async () => {
  const g = await analyze({
    'tasks.py': [
      'from celery import shared_task', '@shared_task', 'def a():', '    return 1',
      '@shared_task', 'def b():', '    return 2',
      'beat_schedule = {', '    "ja": {', '        "task": "tasks.a",', '        "schedule": 60,',
      "        \"args\": ('''x\\'''' ,),", '    },',
      '    "jb": {', '        "task": "tasks.b",', '        "schedule": 30,', '    },', '}',
    ].join('\n'),
  }, null, undefined, STRUCTURAL);
  assert.equal(schedNodes(g).length, 2, `expected both entries: ${schedNodes(g).map((s) => s.id).join(', ')}`);
  assert.equal(triggers(g).length, 2, `expected both triggers: ${triggers(g).join(', ')}`);
});

test('M control: quote-aware beat scanner — raw { in string yields no phantom (J) (structural)', async () => {
  const filler = Array.from({ length: 55 }, (_, k) => `# filler ${k}`).join('\n');
  const g = await analyze({
    'tasks.py': [
      'from celery import shared_task', '@shared_task', 'def a():', '    return 1', '',
      'beat_schedule = {', '    "ja": {', '        "task": "tasks.a",', '        "schedule": 60,',
      '        args=(r"\\{",)', '    },', '}', filler, 'ROUTING = {', '    "task": "tasks.a",', '}',
    ].join('\n'),
  }, null, undefined, STRUCTURAL);
  assert.equal(schedNodes(g).length, 1, `expected only the real entry: ${schedNodes(g).map((s) => s.id).join(', ')}`);
  assert.equal(triggers(g).length, 1, `expected only the real trigger: ${triggers(g).join(', ')}`);
});

test('M determinism: incremental analyze matches a clean rebuild (structural)', async () => {
  const files = { ...PKG, 'caller.py': 'from pkg import tasks, other\ndef run():\n    tasks.send_email.delay(1)' };
  const strip = (graph) => ({
    nodes: [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id)),
    edges: [...graph.edges].sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.label.localeCompare(b.label)),
    unresolved: [...(graph.unresolved ?? [])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  });
  const g1 = await analyze(files, null, undefined, STRUCTURAL);
  const inc = await analyze(files, g1, undefined, STRUCTURAL);
  const clean = await analyze(files, null, undefined, STRUCTURAL);
  assert.deepEqual(strip(inc), strip(clean));
});