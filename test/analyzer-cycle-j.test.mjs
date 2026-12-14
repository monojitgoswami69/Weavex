import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

// Cycle-J regression suite: J-AS-01 — the beat_schedule brace-depth scanner must be
// QUOTE-AWARE. An unbalanced brace inside a Python string literal must not corrupt
// depth: a stray `{` previously kept depth>0 so the (I-AS-02) large-cap scan ran past
// the real schedule and fabricated phantom beat entries; a stray `}` closed depth
// early and silently truncated the rest of the schedule. Both are fixed by ignoring
// braces inside string literals (single/double/triple, raw/byte prefixes, escapes,
// triple state across lines) and by only accepting a 'task': key that starts outside
// a string. I-AS-02 (>10 entries fully scanned) and all prior controls stay green.

const STRUCTURAL = { analysisMode: 'structural' };
const AUTO = { analysisMode: 'auto' };
const MODES = [STRUCTURAL, AUTO];

const schedNodes = (g) => g.nodes.filter((n) => n.type === 'scheduled_task');
const schedIds = (g) => schedNodes(g).map((n) => n.id);
const triggers = (g) => g.edges.filter((e) => e.label === 'triggers').map((e) => `${e.source} -> ${e.target}`);
const enqueues = (g) => g.edges.filter((e) => e.label === 'enqueues').map((e) => `${e.source} -> ${e.target}`);
const jobNodes = (g) => g.nodes.filter((n) => n.type === 'job').map((n) => n.id);

const FILLER = Array.from({ length: 55 }, (_, k) => `# filler comment ${k}`).join('\n');

// A real one-entry schedule whose entry carries `argsLine` (a string with an unbalanced
// brace), followed by 55 filler lines and an unrelated ROUTING mapping that ALSO has a
// 'task': key. If depth is corrupted by the string brace, the scan reaches ROUTING and
// fabricates a second scheduled_task + triggers edge.
function phantomFixture(argsLine) {
  return {
    'tasks.py': [
      'from celery import shared_task', '@shared_task', 'def a():', '    return 1', '',
      'beat_schedule = {', '    "ja": {', '        "task": "tasks.a",', '        "schedule": 60,',
      `        ${argsLine}`, '    },', '}', FILLER, 'ROUTING = {', '    "task": "tasks.a",', '}',
    ].join('\n'),
  };
}

// ---- J-AS-01: unbalanced `{` in a string must NOT fabricate phantom entries ---------

const OPEN_BRACE_VARIANTS = [
  ['raw regex r"\\{"', 'args=(r"\\{",)'],
  ["literal '{'", "args=('{',)"],
  ['JSON/format fragment', 'args=(\'{"x":\',)'],
];

for (const mode of MODES) {
  for (const [label, argsLine] of OPEN_BRACE_VARIANTS) {
    test(`J-AS-01: unbalanced { in string (${label}) yields no phantom beat entry (${mode.analysisMode})`, async () => {
      const g = await analyze(phantomFixture(argsLine), null, null, mode);
      assert.deepEqual(schedIds(g), ['scheduled_task:tasks.py:8:a'],
        `expected only the real entry: ${schedIds(g).join(', ')}`);
      assert.deepEqual(triggers(g), ['scheduled_task:tasks.py:8:a -> job:celery:tasks.py:a'],
        `expected only the real trigger: ${triggers(g).join(', ')}`);
    });
  }
}

// ---- J sibling: unbalanced `}` in a string must NOT truncate the schedule -----------

function truncationFixture(argsLine) {
  return {
    'tasks.py': [
      'from celery import shared_task', '@shared_task', 'def a():', '    return 1', '',
      'beat_schedule = {',
      '    "j1": {', '        "task": "tasks.a",', '        "schedule": 60,', `        ${argsLine}`, '    },',
      '    "j2": {', '        "task": "tasks.a",', '        "schedule": 60,', '    },',
      '}',
    ].join('\n'),
  };
}

for (const mode of MODES) {
  for (const [label, argsLine] of [["('}',)", "args=('}',)"], ['kwargs tpl "}"', 'kwargs={"tpl": "}"}']]) {
    test(`J sibling: unbalanced } in string (${label}) does not truncate (${mode.analysisMode})`, async () => {
      const g = await analyze(truncationFixture(argsLine), null, null, mode);
      assert.equal(schedNodes(g).length, 2, `expected both entries: ${schedIds(g).join(', ')}`);
      assert.equal(g.edges.filter((e) => e.label === 'triggers').length, 2, `expected both triggers: ${triggers(g).join(', ')}`);
      assert.ok(schedNodes(g).some((s) => s.line === 13), `missing second entry (line 13): ${schedIds(g).join(', ')}`);
    });
  }
}

// ---- Triple-quoted string spanning lines with braces -------------------------------

test('J: triple-quoted value spanning lines with braces keeps the schedule intact (structural)', async () => {
  const g = await analyze({
    'tasks.py': [
      'from celery import shared_task', '@shared_task', 'def a():', '    return 1', '',
      'beat_schedule = {',
      '    "j1": {', '        "task": "tasks.a",', '        "schedule": 60,',
      '        "kwargs": {"msg": """', '            text { with } braces', '        """},', '    },',
      '    "j2": {', '        "task": "tasks.a",', '        "schedule": 60,', '    },',
      '}',
    ].join('\n'),
  }, null, null, STRUCTURAL);
  assert.equal(schedNodes(g).length, 2, `expected both entries: ${schedIds(g).join(', ')}`);
  assert.equal(g.edges.filter((e) => e.label === 'triggers').length, 2, `expected both triggers: ${triggers(g).join(', ')}`);
});

// ---- 'task': embedded in a value string is not an entry key ------------------------

test('J: a \'task\' substring inside a value string is not a phantom entry (structural)', async () => {
  const g = await analyze({
    'tasks.py': [
      'from celery import shared_task', '@shared_task', 'def a():', '    return 1', '',
      'beat_schedule = {',
      '    "j1": {', '        "task": "tasks.a",', '        "schedule": 60,',
      '        "note": "the \'task\': \'fake\' entry",', '    },',
      '}',
    ].join('\n'),
  }, null, null, STRUCTURAL);
  assert.deepEqual(schedIds(g), ['scheduled_task:tasks.py:8:a'], `expected only the real entry: ${schedIds(g).join(', ')}`);
  assert.ok(!schedNodes(g).some((s) => s.name === 'fake'), `phantom 'fake' entry: ${schedIds(g).join(', ')}`);
});

// ---- I-AS-02 preserved: >10 entries fully scanned ----------------------------------

function beatFixture(n) {
  let tasks = 'from celery import shared_task\n';
  for (let k = 0; k < n; k++) tasks += `\n@shared_task\ndef t${k}():\n    return 1\n`;
  let beat = '\nbeat_schedule = {\n';
  for (let k = 0; k < n; k++) beat += `    "t${k}": {\n        "task": "tasks.t${k}",\n        "schedule": 60,\n    },\n`;
  beat += '}\n';
  return { 'tasks.py': tasks + beat };
}

for (const mode of MODES) {
  test(`J control: ${15} beat entries still fully scanned (${mode.analysisMode})`, async () => {
    const g = await analyze(beatFixture(15), null, null, mode);
    assert.equal(schedNodes(g).length, 15, `expected 15 scheduled_task nodes`);
    assert.equal(g.edges.filter((e) => e.label === 'triggers').length, 15, `expected 15 triggers`);
  });
}

// ---- Prior controls kept green -----------------------------------------------------

test('J control: namespace separation — delay function vs custom-name collision (H) (structural)', async () => {
  const g = await analyze({
    'pyproject.toml': '[project]\nname="svc"\n',
    'svc/__init__.py': '',
    'svc/tasks.py': 'from celery import Celery\napp = Celery("svc")\n\n@app.task\ndef add(x, y):\n    return x + y\n\n@app.task(name="add")\ndef legacy_add(x, y):\n    return x + y\n',
    'svc/views.py': 'from svc.tasks import add\n\ndef enqueue():\n    return add.delay(1, 2)\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:svc/views.py:enqueue -> job:celery:svc/tasks.py:add'), `expected function add: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes('function:svc/views.py:enqueue -> job:celery:svc/tasks.py:legacy_add'), `mis-targeted legacy_add: ${enqueues(g).join(', ')}`);
});

test('J control: stacked multiline second decorator registers (I-AS-01) (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import shared_task\nfrom tenacity import retry\n\n@shared_task\n@retry(\n    stop_max_attempt_number=3,\n    wait_fixed=1000,\n)\ndef important_task():\n    return 1\n\ndef run():\n    return important_task.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(jobNodes(g).includes('job:celery:tasks.py:important_task'), `expected job: ${jobNodes(g).join(', ')}`);
  assert.ok(enqueues(g).includes('function:tasks.py:run -> job:celery:tasks.py:important_task'), `expected enqueue: ${enqueues(g).join(', ')}`);
});

test('J control: multiline APScheduler registers (I-AS-03) (structural)', async () => {
  const g = await analyze({
    'jobs.py': 'from apscheduler.schedulers.background import BackgroundScheduler\nscheduler = BackgroundScheduler()\n\n@scheduler.scheduled_job(\n    "cron",\n    hour=2,\n    minute=30,\n)\ndef nightly():\n    return 1\n',
  }, null, null, STRUCTURAL);
  assert.ok(schedIds(g).includes('scheduled_task:jobs.py:4:nightly'), `expected sched node: ${schedIds(g).join(', ')}`);
  assert.ok(triggers(g).includes('scheduled_task:jobs.py:4:nightly -> function:jobs.py:nightly'), `expected triggers: ${triggers(g).join(', ')}`);
});

test('J control: beat default-name module qualifier mapping (G-AS-04) (structural)', async () => {
  const g = await analyze({
    'proj/pyproject.toml': '[project]\nname="proj"\n',
    'proj/__init__.py': '',
    'proj/tasks_a.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return "a"\n',
    'proj/tasks_b.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return "b"\n',
    'proj/celeryconfig.py': 'beat_schedule = {\n    "x": {"task": "proj.tasks_b.send_email", "schedule": 60},\n}\n',
  }, null, null, STRUCTURAL);
  assert.ok(triggers(g).some((t) => t.endsWith('-> job:celery:proj/tasks_b.py:send_email')), `expected tasks_b: ${triggers(g).join(', ')}`);
  assert.ok(!triggers(g).some((t) => t.endsWith('-> job:celery:proj/tasks_a.py:send_email')), `alphabetical mis-target: ${triggers(g).join(', ')}`);
});

test('J control: cross-owner library module-qualified enqueues (structural)', async () => {
  const g = await analyze({
    'tasklib/pyproject.toml': '[project]\nname = "tasklib"\n',
    'tasklib/__init__.py': '',
    'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
    'backend/requirements.txt': 'celery\nfastapi\n',
    'backend/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    'backend/views.py': 'from tasklib import tasks\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'), `expected cross-owner enqueues: ${enqueues(g).join(', ')}`);
});

test('J control: no phantom job when the caller imports celery (structural)', async () => {
  const g = await analyze({
    'tasklib/pyproject.toml': '[project]\nname = "tasklib"\n',
    'tasklib/__init__.py': '',
    'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
    'backend/requirements.txt': 'celery\nfastapi\n',
    'backend/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    'backend/views.py': 'from celery import Celery\nfrom tasklib import tasks\n\napp = Celery("backend")\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'), `expected real job: ${enqueues(g).join(', ')}`);
  assert.ok(!jobNodes(g).includes('job:celery:send_email'), `phantom job: ${jobNodes(g).join(', ')}`);
});

test('J determinism: incremental analyze matches a clean rebuild (structural)', async () => {
  const files = phantomFixture('args=(r"\\{",)');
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