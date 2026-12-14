import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

// Cycle-I regression suite: Python scheduler LINE-SCANNER gaps (pre-existing).
//  I-AS-01 — a stacked MULTILINE second decorator must not block task registration;
//            the def-search skips full decorator spans, not just single @-lines.
//  I-AS-02 — beat_schedule scanning is bounded by brace depth, not a 40-line window,
//            so large schedules (>10 standard entries) are not truncated.
//  I-AS-03 — APScheduler @scheduled_job decorators may span multiple lines.
// All D/E/F/G/H controls must keep passing.

const STRUCTURAL = { analysisMode: 'structural' };
const AUTO = { analysisMode: 'auto' };
const MODES = [STRUCTURAL, AUTO];

const jobNodes = (g) => g.nodes.filter((n) => n.type === 'job').map((n) => n.id);
const schedNodes = (g) => g.nodes.filter((n) => n.type === 'scheduled_task');
const enqueues = (g) => g.edges.filter((e) => e.label === 'enqueues').map((e) => `${e.source} -> ${e.target}`);
const triggers = (g) => g.edges.filter((e) => e.label === 'triggers').map((e) => `${e.source} -> ${e.target}`);

// ---- I-AS-01: stacked multiline second decorator -----------------------------------

const stackedMultiline = () => ({
  'tasks.py': 'from celery import shared_task\nfrom tenacity import retry\n\n@shared_task\n@retry(\n    stop_max_attempt_number=3,\n    wait_fixed=1000,\n)\ndef important_task():\n    return 1\n\ndef run():\n    return important_task.delay()\n',
});

for (const mode of MODES) {
  test(`I-AS-01: stacked multiline second decorator still registers the task (${mode.analysisMode})`, async () => {
    const g = await analyze(stackedMultiline(), null, null, mode);
    assert.ok(jobNodes(g).includes('job:celery:tasks.py:important_task'),
      `expected job node: ${jobNodes(g).join(', ')}`);
    assert.ok(enqueues(g).includes('function:tasks.py:run -> job:celery:tasks.py:important_task'),
      `expected enqueue edge: ${enqueues(g).join(', ')}`);
  });
}

test('I-AS-01: reverse order (multiline @retry before @shared_task) registers (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import shared_task\nfrom tenacity import retry\n\n@retry(\n    stop_max_attempt_number=3,\n    wait_fixed=1000,\n)\n@shared_task\ndef important_task():\n    return 1\n\ndef run():\n    return important_task.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(jobNodes(g).includes('job:celery:tasks.py:important_task'), `expected job: ${jobNodes(g).join(', ')}`);
  assert.ok(enqueues(g).includes('function:tasks.py:run -> job:celery:tasks.py:important_task'), `expected enqueue: ${enqueues(g).join(', ')}`);
});

test('I-AS-01 control: single-line stacked @retry registers (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import shared_task\nfrom tenacity import retry\n\n@shared_task\n@retry(stop_max_attempt_number=3)\ndef important_task():\n    return 1\n\ndef run():\n    return important_task.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(jobNodes(g).includes('job:celery:tasks.py:important_task'), `expected job: ${jobNodes(g).join(', ')}`);
  assert.ok(enqueues(g).includes('function:tasks.py:run -> job:celery:tasks.py:important_task'), `expected enqueue: ${enqueues(g).join(', ')}`);
});

test('I-AS-01: custom-name stacked multiline task feeds the beat trigger (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import shared_task\nfrom tenacity import retry\n\n@shared_task(name="proj.important")\n@retry(\n    stop_max_attempt_number=3,\n)\ndef important_task():\n    return 1\n\nbeat_schedule = {\n    "x": {"task": "proj.important", "schedule": 60},\n}\n',
  }, null, null, STRUCTURAL);
  assert.ok(jobNodes(g).includes('job:celery:tasks.py:important_task'), `expected job: ${jobNodes(g).join(', ')}`);
  assert.ok(triggers(g).some((t) => t.endsWith('-> job:celery:tasks.py:important_task')),
    `expected beat trigger: ${triggers(g).join(', ')}`);
});

// ---- I-AS-02: beat_schedule beyond a 40-line window --------------------------------

function beatFixture(n) {
  let tasks = 'from celery import shared_task\n';
  for (let k = 0; k < n; k++) tasks += `\n@shared_task\ndef t${k}():\n    return 1\n`;
  let beat = '\nbeat_schedule = {\n';
  for (let k = 0; k < n; k++) beat += `    "t${k}": {\n        "task": "tasks.t${k}",\n        "schedule": 60,\n    },\n`;
  beat += '}\n';
  return { 'tasks.py': tasks + beat };
}

for (const mode of MODES) {
  for (const n of [12, 15]) {
    test(`I-AS-02: ${n} beat entries all scanned (${mode.analysisMode})`, async () => {
      const g = await analyze(beatFixture(n), null, null, mode);
      assert.equal(schedNodes(g).length, n, `expected ${n} scheduled_task nodes`);
      assert.equal(g.edges.filter((e) => e.label === 'triggers').length, n, `expected ${n} triggers edges`);
      // The last entry (beyond the old 40-line window) must be present.
      assert.ok(schedNodes(g).some((s) => s.name === `t${n - 1}`), `missing last entry t${n - 1}`);
    });
  }
}

test('I-AS-02 threshold: n=10 and n=11 are complete (structural)', async () => {
  for (const n of [10, 11]) {
    const g = await analyze(beatFixture(n), null, null, STRUCTURAL);
    assert.equal(schedNodes(g).length, n, `n=${n}: expected ${n} scheduled_task nodes`);
    assert.equal(g.edges.filter((e) => e.label === 'triggers').length, n, `n=${n}: expected ${n} triggers`);
  }
});

// ---- I-AS-03: multiline APScheduler decorator --------------------------------------

const apMultiline = () => ({
  'jobs.py': 'from apscheduler.schedulers.background import BackgroundScheduler\nscheduler = BackgroundScheduler()\n\n@scheduler.scheduled_job(\n    "cron",\n    hour=2,\n    minute=30,\n)\ndef nightly():\n    return 1\n',
});

for (const mode of MODES) {
  test(`I-AS-03: multiline @scheduled_job registers and triggers (${mode.analysisMode})`, async () => {
    const g = await analyze(apMultiline(), null, null, mode);
    const sched = schedNodes(g).find((s) => s.id === 'scheduled_task:jobs.py:4:nightly');
    assert.ok(sched, `expected scheduled_task node: ${schedNodes(g).map((s) => s.id).join(', ')}`);
    assert.equal(sched.metadata.framework, 'apscheduler');
    assert.ok(triggers(g).includes('scheduled_task:jobs.py:4:nightly -> function:jobs.py:nightly'),
      `expected triggers edge: ${triggers(g).join(', ')}`);
  });
}

test('I-AS-03 control: single-line @scheduled_job still works (structural)', async () => {
  const g = await analyze({
    'jobs.py': 'from apscheduler.schedulers.background import BackgroundScheduler\nscheduler = BackgroundScheduler()\n\n@scheduler.scheduled_job("cron", hour=2)\ndef nightly():\n    return 1\n',
  }, null, null, STRUCTURAL);
  assert.ok(schedNodes(g).some((s) => s.id === 'scheduled_task:jobs.py:4:nightly'), `expected sched node`);
  assert.ok(triggers(g).includes('scheduled_task:jobs.py:4:nightly -> function:jobs.py:nightly'), `expected triggers: ${triggers(g).join(', ')}`);
});

// ---- Prior controls kept green -----------------------------------------------------

test('I control: namespace separation — delay function vs custom-name collision (H) (structural)', async () => {
  const g = await analyze({
    'pyproject.toml': '[project]\nname="svc"\n',
    'svc/__init__.py': '',
    'svc/tasks.py': 'from celery import Celery\napp = Celery("svc")\n\n@app.task\ndef add(x, y):\n    return x + y\n\n@app.task(name="add")\ndef legacy_add(x, y):\n    return x + y\n',
    'svc/views.py': 'from svc.tasks import add\n\ndef enqueue():\n    return add.delay(1, 2)\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:svc/views.py:enqueue -> job:celery:svc/tasks.py:add'),
    `expected function add: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes('function:svc/views.py:enqueue -> job:celery:svc/tasks.py:legacy_add'),
    `mis-targeted legacy_add: ${enqueues(g).join(', ')}`);
});

test('I control: cross-owner library module-qualified enqueues (structural)', async () => {
  const g = await analyze({
    'tasklib/pyproject.toml': '[project]\nname = "tasklib"\n',
    'tasklib/__init__.py': '',
    'tasklib/tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email():\n    return 1\n',
    'backend/requirements.txt': 'celery\nfastapi\n',
    'backend/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    'backend/views.py': 'from tasklib import tasks\n\ndef run():\n    return tasks.send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:backend/views.py:run -> job:celery:tasklib/tasks.py:send_email'),
    `expected cross-owner enqueues: ${enqueues(g).join(', ')}`);
});

test('I control: multiline single decorator registers (G-AS-03) (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import shared_task\n\n@shared_task(\n    bind=True,\n    autoretry_for=(Exception,),\n    retry_kwargs={"max_retries": 5},\n)\ndef retrying_task(self):\n    return 1\n\ndef run():\n    return retrying_task.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(jobNodes(g).includes('job:celery:tasks.py:retrying_task'), `expected multiline job: ${jobNodes(g).join(', ')}`);
  assert.ok(enqueues(g).includes('function:tasks.py:run -> job:celery:tasks.py:retrying_task'), `expected enqueue: ${enqueues(g).join(', ')}`);
});

test('I control: beat default-name module qualifier mapping (G-AS-04) (structural)', async () => {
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

test('I control: no phantom job when the caller imports celery (structural)', async () => {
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

test('I determinism: incremental analyze matches a clean rebuild (structural)', async () => {
  const files = stackedMultiline();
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