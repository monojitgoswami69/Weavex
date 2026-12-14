import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

// Cycle-N regression suite: two A/B-confirmed PRE-EXISTING HIGH findings.
//  N-AN-01 — resolveCeleryFunction BARE-NAME path did not follow a task re-exported
//            through a package __init__; on a same-name collision it fell through to the
//            alphabetical pickJob and enqueued to the WRONG task. Now mirrors the
//            module-qualified branch (follow the re-export binding before fallback).
//  N-HT-01 — Python HTTP calls were silently dropped for a BARE from-imported verb
//            (from requests import get -> get(...)) and IMPORT-ALIASED modules
//            (import httpx as hx -> hx.get / import requests as r -> r.get). Now the
//            import bindings map these to canonical requests/httpx receivers.
// All D/E/F/G/H/I/J/K/M controls stay green. Multi-line defs used throughout.

const STRUCTURAL = { analysisMode: 'structural' };
const AUTO = { analysisMode: 'auto' };
const MODES = [STRUCTURAL, AUTO];

const enqueues = (g) => g.edges.filter((e) => e.label === 'enqueues').map((e) => `${e.source} -> ${e.target}`);
const jobNodes = (g) => g.nodes.filter((n) => n.type === 'job').map((n) => n.id);
const reqEdges = (g) => g.edges.filter((e) => e.label === 'requests' && e.file === 'client.py').map((e) => `${e.source} -> ${e.target}`);
const httpUnresolved = (g) => (g.unresolved ?? []).filter((u) => u.kind === 'http-request' && u.file === 'client.py');

// ---- N-AN-01: bare-name re-export through package __init__ -------------------------

const REEXPORT_PKG = {
  'pkg/__init__.py': 'from .tasks import send_email\n',
  'pkg/tasks.py': 'from celery import Celery\napp = Celery("t")\n@app.task\ndef send_email(x):\n    return x\n',
  'pkg/other.py': 'from celery import Celery\napp = Celery("o")\n@app.task\ndef send_email(x):\n    return x + 1\n',
};
const TASKS_JOB = 'job:celery:pkg/tasks.py:send_email';
const OTHER_JOB = 'job:celery:pkg/other.py:send_email';

for (const mode of MODES) {
  test(`N-AN-01: bare-name re-export through __init__ targets tasks, not other (${mode.analysisMode})`, async () => {
    const g = await analyze({ ...REEXPORT_PKG, 'caller.py': 'from pkg import send_email\ndef run():\n    send_email.delay(1)\n' }, null, undefined, mode);
    assert.ok(enqueues(g).includes(`function:caller.py:run -> ${TASKS_JOB}`), `expected tasks via re-export: ${enqueues(g).join(', ')}`);
    assert.ok(!enqueues(g).includes(`function:caller.py:run -> ${OTHER_JOB}`), `alphabetical mis-bind to other: ${enqueues(g).join(', ')}`);
  });
}

test('N-AN-01: re-export genuinely targeting other module follows it (collision correct) (structural)', async () => {
  const g = await analyze({
    ...REEXPORT_PKG,
    'pkg/__init__.py': 'from .other import send_email\n',
    'caller.py': 'from pkg import send_email\ndef run():\n    send_email.delay(1)\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${OTHER_JOB}`), `expected other via re-export: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes(`function:caller.py:run -> ${TASKS_JOB}`), `wrong tasks target: ${enqueues(g).join(', ')}`);
});

test('N-AN-01 control: direct single-name symbol import still correct (structural)', async () => {
  const g = await analyze({ ...REEXPORT_PKG, 'caller.py': 'from pkg.tasks import send_email\ndef run():\n    send_email.delay(1)\n' }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${TASKS_JOB}`), `expected tasks: ${enqueues(g).join(', ')}`);
});

test('N-AN-01 control: module-qualified re-export still correct (G-AS-01) (structural)', async () => {
  const g = await analyze({
    'pkg/__init__.py': '',
    'pkg/tasks.py': 'from celery import shared_task\n@shared_task\ndef send_email():\n    return 1\n',
    'pkg/facade.py': 'from pkg.tasks import send_email',
    'caller.py': 'from pkg import facade\ndef run():\n    facade.send_email.delay()\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${TASKS_JOB}`), `expected defining module via qualified re-export: ${enqueues(g).join(', ')}`);
});

// ---- N-HT-01: bare from-imported verb + import-aliased HTTP modules ----------------

const SVC = {
  'svc/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.get("/api/users")\ndef users():\n    return []\n\nif __name__ == "__main__":\n    import uvicorn\n    uvicorn.run(app, host="0.0.0.0", port=8000)\n',
};
const URL = 'http://localhost:8000/api/users';
const ROUTE = 'route:svc/main.py:GET:%2Fapi%2Fusers';
const HTTP_VARIANTS = [
  ['P5 bare from-imported requests verb', `from requests import get\ndef fetch():\n    return get("${URL}")\n`],
  ['P5b import-aliased httpx', `import httpx as hx\ndef fetch():\n    return hx.get("${URL}")\n`],
  ['P5c import-aliased requests', `import requests as r\ndef fetch():\n    return r.get("${URL}")\n`],
  ['literal requests control', `import requests\ndef fetch():\n    return requests.get("${URL}")\n`],
];

for (const mode of MODES) {
  for (const [label, src] of HTTP_VARIANTS) {
    test(`N-HT-01: ${label} emits the requests edge (${mode.analysisMode})`, async () => {
      const g = await analyze({ ...SVC, 'client.py': src }, null, undefined, mode);
      assert.equal(reqEdges(g).length, 1, `expected one requests edge: ${reqEdges(g).join(', ')}`);
      assert.ok(reqEdges(g).some((e) => e.endsWith(ROUTE)), `expected matched svc route: ${reqEdges(g).join(', ')}`);
    });
  }
}

test('N-HT-01: non-HTTP bare verb does not fabricate a requests edge (structural)', async () => {
  const g = await analyze({ ...SVC, 'client.py': `from mylib import get\ndef fetch():\n    return get("${URL}")\n` }, null, undefined, STRUCTURAL);
  assert.equal(reqEdges(g).length, 0, `fabricated requests edge: ${reqEdges(g).join(', ')}`);
  assert.equal(httpUnresolved(g).length, 0, `fabricated http unresolved: ${JSON.stringify(httpUnresolved(g))}`);
});

test('N-HT-01: bare verb with no HTTP import does not fabricate (structural)', async () => {
  const g = await analyze({ ...SVC, 'client.py': `def fetch():\n    return get("${URL}")\n` }, null, undefined, STRUCTURAL);
  assert.equal(reqEdges(g).length, 0, `fabricated requests edge: ${reqEdges(g).join(', ')}`);
});

// ---- Prior controls kept green -----------------------------------------------------

test('N control: M per-name multi-name from-of-module enqueues (structural)', async () => {
  const g = await analyze({
    'pkg/__init__.py': '',
    'pkg/tasks.py': 'from celery import Celery\napp=Celery("t")\n@app.task\ndef send_email(x):\n    return x\n',
    'pkg/other.py': 'from celery import Celery\napp=Celery("o")\n@app.task\ndef send_email(x):\n    return x+1\n',
    'caller.py': 'from pkg import tasks, other\ndef run():\n    tasks.send_email.delay(1)\n',
  }, null, undefined, STRUCTURAL);
  assert.ok(enqueues(g).includes(`function:caller.py:run -> ${TASKS_JOB}`), `expected tasks: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes(`function:caller.py:run -> ${OTHER_JOB}`), `mis-bound to other: ${enqueues(g).join(', ')}`);
});

test('N control: cross-owner library module-qualified enqueues (structural)', async () => {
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

test('N control: no phantom job when the caller imports celery (structural)', async () => {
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

test('N determinism: incremental analyze matches a clean rebuild (structural)', async () => {
  const files = { ...REEXPORT_PKG, 'caller.py': 'from pkg import send_email\ndef run():\n    send_email.delay(1)\n' };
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