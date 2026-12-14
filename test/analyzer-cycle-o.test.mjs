import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

// Cycle-O regression suite: O-AN-01 — the re-export follow in resolveCeleryFunction was
// SINGLE-HOP in both the bare-name and module-qualified branches. For a NESTED package
// facade (pkg/__init__ -> pkg/sub/__init__ -> defining module) the one-hop follow landed
// on an intermediate re-export with no funcs definition, then fell through to the
// alphabetical pickJob and enqueued to an unrelated same-named task under collision.
// Fix: a transitive, cycle-safe (visited-set + hop-cap) followReexport used by BOTH
// branches. Generalizes N-AN-01's single hop to N hops. Multi-line defs throughout.

const STRUCTURAL = { analysisMode: 'structural' };
const AUTO = { analysisMode: 'auto' };
const MODES = [STRUCTURAL, AUTO];

const enqueues = (g) => g.edges.filter((e) => e.label === 'enqueues').map((e) => `${e.source} -> ${e.target}`);
const jobNodes = (g) => g.nodes.filter((n) => n.type === 'job').map((n) => n.id);

const TASK_DEF = 'from celery import Celery\napp = Celery("t")\n@app.task\ndef send_email(x):\n    return x\n';
const OTHER_DEF = 'from celery import Celery\napp = Celery("o")\n@app.task\ndef send_email(x):\n    return x + 1\n';
const NESTED = {
  'pkg/__init__.py': 'from .sub import send_email\n',
  'pkg/sub/__init__.py': 'from .tasks import send_email\n',
  'pkg/sub/tasks.py': TASK_DEF,
  'pkg/other.py': OTHER_DEF,
};
const SUB_TASKS = 'job:celery:pkg/sub/tasks.py:send_email';
const OTHER = 'job:celery:pkg/other.py:send_email';

// ---- O-AN-01: nested facade depth-2 under collision --------------------------------

for (const mode of MODES) {
  test(`O-AN-01: depth-2 nested facade bare delay resolves to defining module (${mode.analysisMode})`, async () => {
    const g = await analyze({ ...NESTED, 'caller.py': 'from pkg import send_email\ndef run():\n    send_email.delay(1)\n' }, null, undefined, mode);
    assert.ok(enqueues(g).includes(`function:caller.py:run -> ${SUB_TASKS}`), `expected sub/tasks: ${enqueues(g).join(', ')}`);
    assert.ok(!enqueues(g).includes(`function:caller.py:run -> ${OTHER}`), `alphabetical mis-bind to other: ${enqueues(g).join(', ')}`);
  });
}

test('O-AN-01: depth-2 bare apply_async resolves to defining module (structural)', async () => {
  const g = await analyze({ ...NESTED, 'caller.py': 'from pkg import send_email\ndef run():\n    send_email.apply_async(args=[1])\n' }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${SUB_TASKS}`), `expected sub/tasks: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes(`function:caller.py:run -> ${OTHER}`), `mis-bind to other: ${enqueues(g).join(', ')}`);
});

test('O-AN-01: depth-2 module-qualified resolves to defining module (structural)', async () => {
  const g = await analyze({ ...NESTED, 'caller.py': 'import pkg\ndef run():\n    pkg.send_email.delay(1)\n' }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${SUB_TASKS}`), `expected sub/tasks via qualified: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes(`function:caller.py:run -> ${OTHER}`), `mis-bind to other: ${enqueues(g).join(', ')}`);
});

test('O-AN-01: depth-3 chain resolves to the deepest defining module (structural)', async () => {
  const g = await analyze({
    'pkg/__init__.py': 'from .sub import send_email\n',
    'pkg/sub/__init__.py': 'from .deep import send_email\n',
    'pkg/sub/deep/__init__.py': 'from .tasks import send_email\n',
    'pkg/sub/deep/tasks.py': TASK_DEF,
    'pkg/other.py': OTHER_DEF,
    'caller.py': 'from pkg import send_email\ndef run():\n    send_email.delay(1)\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:caller.py:run -> job:celery:pkg/sub/deep/tasks.py:send_email'), `expected deep/tasks: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes(`function:caller.py:run -> ${OTHER}`), `mis-bind to other: ${enqueues(g).join(', ')}`);
});

test('O-AN-01: chain genuinely targeting a later-sorting module follows it, not alphabetical (structural)', async () => {
  const g = await analyze({
    'pkg/__init__.py': 'from .sub import send_email\n',
    'pkg/sub/__init__.py': 'from .zreal import send_email\n',
    'pkg/sub/zreal.py': TASK_DEF,
    'pkg/sub/atasks.py': OTHER_DEF, // sorts before zreal; alphabetical would wrongly pick it
    'caller.py': 'from pkg import send_email\ndef run():\n    send_email.delay(1)\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:caller.py:run -> job:celery:pkg/sub/zreal.py:send_email'), `expected zreal via chain: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes('function:caller.py:run -> job:celery:pkg/sub/atasks.py:send_email'), `alphabetical mis-bind to atasks: ${enqueues(g).join(', ')}`);
});

test('O-AN-01: self-referential re-export cycle does not hang and still resolves (structural)', async () => {
  const g = await analyze({
    'pkg/__init__.py': 'from .sub import send_email\n',
    'pkg/sub/__init__.py': 'from pkg import send_email\n', // circular facade
    'pkg/sub/tasks.py': TASK_DEF,
    'caller.py': 'from pkg import send_email\ndef run():\n    send_email.delay(1)\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${SUB_TASKS}`), `expected sub/tasks despite cycle: ${enqueues(g).join(', ')}`);
});

test('O-AN-01 control: no-collision nested facade resolves correctly (structural)', async () => {
  const g = await analyze({
    'pkg/__init__.py': 'from .sub import send_email\n',
    'pkg/sub/__init__.py': 'from .tasks import send_email\n',
    'pkg/sub/tasks.py': TASK_DEF,
    'caller.py': 'from pkg import send_email\ndef run():\n    send_email.delay(1)\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${SUB_TASKS}`), `expected sub/tasks: ${enqueues(g).join(', ')}`);
});

test('O-AN-01 control: single-hop re-export (N-AN-01) still correct (structural)', async () => {
  const g = await analyze({
    'pkg/__init__.py': 'from .tasks import send_email\n',
    'pkg/tasks.py': TASK_DEF,
    'pkg/other.py': OTHER_DEF,
    'caller.py': 'from pkg import send_email\ndef run():\n    send_email.delay(1)\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:caller.py:run -> job:celery:pkg/tasks.py:send_email'), `expected tasks: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes(`function:caller.py:run -> ${OTHER}`), `mis-bind to other: ${enqueues(g).join(', ')}`);
});

test('O-AN-01: cross-owner nested facade resolves to defining module (structural)', async () => {
  const g = await analyze({
    'tasklib/pyproject.toml': '[project]\nname = "tasklib"\n',
    'tasklib/__init__.py': 'from .sub import send_email\n',
    'tasklib/sub/__init__.py': 'from .tasks import send_email\n',
    'tasklib/sub/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
    'tasklib/other.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 2\n',
    'backend/requirements.txt': 'celery\nfastapi\n',
    'backend/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    'backend/views.py': 'from tasklib import send_email\n\ndef run():\n    return send_email.delay()\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/sub/tasks.py:send_email'), `expected tasklib/sub/tasks: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/other.py:send_email'), `mis-bind to tasklib/other: ${enqueues(g).join(', ')}`);
});

// ---- Prior controls kept green -----------------------------------------------------

test('O control: module-qualified priority over own same-named task (structural)', async () => {
  const g = await analyze({
    'pkg/__init__.py': '',
    'pkg/tasks.py': 'from celery import shared_task\n@shared_task\ndef send_email():\n    return 1\n',
    'caller.py': 'from celery import shared_task\nfrom pkg import tasks\n@shared_task\ndef send_email():\n    return 0\ndef run():\n    tasks.send_email.delay()\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:caller.py:run -> job:celery:pkg/tasks.py:send_email'), `expected imported tasks: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).some((e) => e.endsWith('job:celery:caller.py:send_email')), `own-task override: ${enqueues(g).join(', ')}`);
});

test('O control: {funcs,names} namespace separation — delay vs custom-name collision (structural)', async () => {
  const g = await analyze({
    'pyproject.toml': '[project]\nname="svc"\n',
    'svc/__init__.py': '',
    'svc/tasks.py': 'from celery import Celery\napp = Celery("svc")\n\n@app.task\ndef add(x, y):\n    return x + y\n\n@app.task(name="add")\ndef legacy_add(x, y):\n    return x + y\n',
    'svc/views.py': 'from svc.tasks import add\n\ndef enqueue():\n    return add.delay(1, 2)\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:svc/views.py:enqueue -> job:celery:svc/tasks.py:add'), `expected function add: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes('function:svc/views.py:enqueue -> job:celery:svc/tasks.py:legacy_add'), `mis-targeted legacy_add: ${enqueues(g).join(', ')}`);
});

test('O control: no phantom job when the caller imports celery (structural)', async () => {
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

test('O determinism: incremental analyze matches a clean rebuild (structural)', async () => {
  const files = { ...NESTED, 'caller.py': 'from pkg import send_email\ndef run():\n    send_email.delay(1)\n' };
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