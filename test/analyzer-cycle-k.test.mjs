import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

// Cycle-K regression suite: K-AS-01 — sanitizePythonLines must be STRING-FAITHFUL so the
// J quote-aware beat scanner is not fed a stray open quote. Two sanitizer bugs fixed:
//  (1) escape-unaware triple-close: '''x\'''' (the string x') closed early at the escaped
//      quote, leaving a stray ' in .code; now findTripleClose counts backslash parity.
//  (2) per-line quote reset + #-strip: a backslash-continued single/double-quoted string
//      whose continuation line contains '#' had that '#' treated as a comment, stripping
//      the closing quote; now quote state carries across odd-backslash continuations and
//      '#' inside an open string stays literal.
// A stray quote previously made the carried string state swallow all later brace depth
// and reject every later 'task': key (silent truncation) or flip parity (phantom). All
// J-AS-01 + I/D/E/F/G/H controls stay green.

const STRUCTURAL = { analysisMode: 'structural' };
const AUTO = { analysisMode: 'auto' };
const MODES = [STRUCTURAL, AUTO];

const schedNodes = (g) => g.nodes.filter((n) => n.type === 'scheduled_task');
const triggers = (g) => g.edges.filter((e) => e.label === 'triggers').map((e) => `${e.source} -> ${e.target}`);
const enqueues = (g) => g.edges.filter((e) => e.label === 'enqueues').map((e) => `${e.source} -> ${e.target}`);
const jobNodes = (g) => g.nodes.filter((n) => n.type === 'job').map((n) => n.id);

// Two real tasks (a, b) + a beat schedule whose ja entry carries the given extra arg
// line(s); jb follows. If a stray sanitizer quote corrupts depth/state, jb is lost.
function twoTaskFiles(jaArgLines) {
  return {
    'tasks.py': [
      'from celery import shared_task', '@shared_task', 'def a():', '    return 1',
      '@shared_task', 'def b():', '    return 2',
      'beat_schedule = {',
      '    "ja": {', '        "task": "tasks.a",', '        "schedule": 60,',
      ...jaArgLines,
      '    },',
      '    "jb": {', '        "task": "tasks.b",', '        "schedule": 30,', '    },',
      '}',
    ].join('\n'),
  };
}

function assertBothEntries(g) {
  const tasks = schedNodes(g).map((s) => s.metadata.task).sort();
  assert.deepEqual(tasks, ['tasks.a', 'tasks.b'], `expected both entries: ${JSON.stringify(tasks)}`);
  assert.equal(triggers(g).length, 2, `expected both triggers: ${triggers(g).join(', ')}`);
  assert.ok(triggers(g).some((t) => t.endsWith('-> job:celery:tasks.py:a')), `missing trigger a: ${triggers(g).join(', ')}`);
  assert.ok(triggers(g).some((t) => t.endsWith('-> job:celery:tasks.py:b')), `missing trigger b: ${triggers(g).join(', ')}`);
}

// ---- K-AS-01 (1): escape-aware triple-quote close ----------------------------------

const TRIPLE_SINGLE = ["        \"args\": ('''x\\'''' ,),"]; // '''x\'''' == the string x'
const TRIPLE_DOUBLE = ['        "args": ("""x\\"""",),']; // """x\"""" == the string x"
const TRIPLE_MULTILINE = ["        \"args\": ('''x", "\\'''' ,),"]; // escaped quote, close on next line

for (const mode of MODES) {
  test(`K-AS-01: triple escaped-close single-quote keeps both entries (${mode.analysisMode})`, async () => {
    assertBothEntries(await analyze(twoTaskFiles(TRIPLE_SINGLE), null, null, mode));
  });
}
test('K-AS-01: triple escaped-close double-quote keeps both entries (structural)', async () => {
  assertBothEntries(await analyze(twoTaskFiles(TRIPLE_DOUBLE), null, null, STRUCTURAL));
});
test('K-AS-01: triple escaped-close spanning lines keeps both entries (structural)', async () => {
  assertBothEntries(await analyze(twoTaskFiles(TRIPLE_MULTILINE), null, null, STRUCTURAL));
});

// ---- K-AS-01 (2): backslash-continued string with '#' on the continuation ----------

const CONT_HASH = ["        \"args\": ('hello \\", "# world',),"]; // string == 'hello # world'
for (const mode of MODES) {
  test(`K-AS-01: backslash-continued string with '#' keeps both entries (${mode.analysisMode})`, async () => {
    assertBothEntries(await analyze(twoTaskFiles(CONT_HASH), null, null, mode));
  });
}

// ---- Fabrication control: stray-quote parity + unrelated ROUTING below -------------

test('K-AS-01: no phantom from an unrelated ROUTING mapping below the schedule (structural)', async () => {
  const filler = Array.from({ length: 10 }, (_, k) => `# filler ${k}`).join('\n');
  const files = {
    'tasks.py': [
      'from celery import shared_task', '@shared_task', 'def a():', '    return 1',
      '@shared_task', 'def b():', '    return 2',
      'beat_schedule = {',
      '    "ja": {', '        "task": "tasks.a",', '        "schedule": 60,',
      ...TRIPLE_SINGLE,
      '    },',
      '    "jb": {', '        "task": "tasks.b",', '        "schedule": 30,', '    },',
      '}',
      "NOTE = 'a\\'b'", filler, 'ROUTING = {', '    "task": "tasks.c",', '}',
    ].join('\n'),
  };
  const g = await analyze(files, null, null, STRUCTURAL);
  assertBothEntries(g);
  assert.ok(!schedNodes(g).some((s) => s.metadata.task === 'tasks.c'), `phantom ROUTING entry: ${schedNodes(g).map((s) => s.id).join(', ')}`);
});

// ---- Cross-file beat (celeryconfig.py) + tasks.py ----------------------------------

test('K-AS-01: cross-file beat schedule keeps both entries (structural)', async () => {
  const files = {
    'tasks.py': 'from celery import shared_task\n\n@shared_task\ndef a():\n    return 1\n\n@shared_task\ndef b():\n    return 2\n',
    'celeryconfig.py': [
      'beat_schedule = {',
      '    "ja": {', '        "task": "tasks.a",', '        "schedule": 60,',
      ...TRIPLE_SINGLE,
      '    },',
      '    "jb": {', '        "task": "tasks.b",', '        "schedule": 30,', '    },',
      '}',
    ].join('\n'),
  };
  const g = await analyze(files, null, null, STRUCTURAL);
  const tasks = schedNodes(g).map((s) => s.metadata.task).sort();
  assert.deepEqual(tasks, ['tasks.a', 'tasks.b'], `expected both cross-file entries: ${JSON.stringify(tasks)}`);
  assert.equal(triggers(g).length, 2, `expected both triggers: ${triggers(g).join(', ')}`);
});

// ---- J-AS-01 quote-aware controls kept green ---------------------------------------

test('K control: unbalanced { in raw string yields no phantom beat entry (structural)', async () => {
  const filler = Array.from({ length: 55 }, (_, k) => `# filler ${k}`).join('\n');
  const g = await analyze({
    'tasks.py': [
      'from celery import shared_task', '@shared_task', 'def a():', '    return 1', '',
      'beat_schedule = {', '    "ja": {', '        "task": "tasks.a",', '        "schedule": 60,',
      '        args=(r"\\{",)', '    },', '}', filler, 'ROUTING = {', '    "task": "tasks.a",', '}',
    ].join('\n'),
  }, null, null, STRUCTURAL);
  assert.equal(schedNodes(g).length, 1, `expected only the real entry: ${schedNodes(g).map((s) => s.id).join(', ')}`);
  assert.equal(triggers(g).length, 1, `expected only the real trigger: ${triggers(g).join(', ')}`);
});

test('K control: nested kwargs dicts keep both entries (structural)', async () => {
  assertBothEntries(await analyze(twoTaskFiles(['        "kwargs": {"tpl": {"x": 1}, "flag": True},']), null, null, STRUCTURAL));
});

test('K control: comment with unbalanced brace inside schedule is ignored (structural)', async () => {
  assertBothEntries(await analyze(twoTaskFiles(['        # a comment with a stray { brace']), null, null, STRUCTURAL));
});

test('K control: a \'task\' substring inside a value string is not a phantom entry (structural)', async () => {
  const g = await analyze(twoTaskFiles(['        "note": "the \'task\': \'fake\' entry"']), null, null, STRUCTURAL);
  assertBothEntries(g);
  assert.ok(!schedNodes(g).some((s) => s.name === 'fake'), `phantom fake entry: ${schedNodes(g).map((s) => s.id).join(', ')}`);
});

test('K control: >10 beat entries still fully scanned (structural)', async () => {
  let tasks = 'from celery import shared_task\n';
  for (let k = 0; k < 15; k++) tasks += `\n@shared_task\ndef t${k}():\n    return 1\n`;
  let beat = '\nbeat_schedule = {\n';
  for (let k = 0; k < 15; k++) beat += `    "t${k}": {\n        "task": "tasks.t${k}",\n        "schedule": 60,\n    },\n`;
  beat += '}\n';
  const g = await analyze({ 'tasks.py': tasks + beat }, null, null, STRUCTURAL);
  assert.equal(schedNodes(g).length, 15, 'expected 15 scheduled_task nodes');
  assert.equal(triggers(g).length, 15, 'expected 15 triggers');
});

// ---- D/E/F/G/H controls kept green -------------------------------------------------

test('K control: namespace separation — delay function vs custom-name collision (H) (structural)', async () => {
  const g = await analyze({
    'pyproject.toml': '[project]\nname="svc"\n',
    'svc/__init__.py': '',
    'svc/tasks.py': 'from celery import Celery\napp = Celery("svc")\n\n@app.task\ndef add(x, y):\n    return x + y\n\n@app.task(name="add")\ndef legacy_add(x, y):\n    return x + y\n',
    'svc/views.py': 'from svc.tasks import add\n\ndef enqueue():\n    return add.delay(1, 2)\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:svc/views.py:enqueue -> job:celery:svc/tasks.py:add'), `expected function add: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes('function:svc/views.py:enqueue -> job:celery:svc/tasks.py:legacy_add'), `mis-targeted legacy_add: ${enqueues(g).join(', ')}`);
});

test('K control: cross-owner library module-qualified enqueues (structural)', async () => {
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

test('K control: no phantom job when the caller imports celery (structural)', async () => {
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

test('K control: beat default-name module qualifier mapping (G-AS-04) (structural)', async () => {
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

test('K determinism: incremental analyze matches a clean rebuild (structural)', async () => {
  const files = twoTaskFiles(TRIPLE_SINGLE);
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