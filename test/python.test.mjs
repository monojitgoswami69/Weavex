import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePython } from '../src/python.mjs';

const edgesWith = (graph, label) => graph.edges.filter((edge) => edge.label === label);

test('extracts Python modules, functions, classes, imports, and local calls', async () => {
  const graph = await analyzePython({
    'lib/math.py': 'def add(a, b):\n    return a + b\n',
    'app/main.py': 'from lib.math import add as plus\ndef helper():\n    return plus(1, 2)\ndef run():\n    helper()\n',
  });
  assert.ok(graph.nodes.some((node) => node.id === 'function:lib/math.py:add'));
  assert.ok(graph.nodes.some((node) => node.id === 'function:app/main.py:run'));
  assert.ok(edgesWith(graph, 'imports').some((edge) => edge.source === 'file:app/main.py' && edge.target === 'file:lib/math.py'));
  assert.ok(edgesWith(graph, 'calls').some((edge) => edge.source === 'function:app/main.py:helper' && edge.target === 'function:lib/math.py:add'));
  assert.ok(edgesWith(graph, 'calls').some((edge) => edge.source === 'function:app/main.py:run' && edge.target === 'function:app/main.py:helper'));
  assert.ok(graph.edges.every((edge) => ['RESOLVED', 'EXTRACTED', 'INFERRED'].includes(edge.provenance)));
});

test('extracts FastAPI and Flask route decorators', async () => {
  const graph = await analyzePython({
    'api.py': `@app.get('/items')\ndef list_items():\n    return []\n\n@blueprint.route('/health', methods=['GET'])\ndef health():\n    return 'ok'\n`,
  });
  const routes = edgesWith(graph, 'routes');
  assert.deepEqual(new Set(routes.map((edge) => edge.target)), new Set(['function:api.py:list_items', 'function:api.py:health']));
  assert.ok(routes.every((edge) => edge.source === 'file:api.py' && edge.provenance === 'EXTRACTED'));
});

test('uses Pyright semantic analysis to resolve typed method calls', async () => {
  const graph = await analyzePython({
    'lib/worker.py': `class Worker:\n    def execute(self) -> None:\n        pass\n`,
    'app/main.py': `from lib.worker import Worker\ndef run(worker: Worker) -> None:\n    worker.execute()\n`,
  });
  assert.ok(edgesWith(graph, 'calls').some((edge) => edge.source === 'function:app/main.py:run' && edge.target === 'function:lib/worker.py:Worker.execute' && edge.provenance === 'RESOLVED'));
});

test('returns parse diagnostics without executing source', async () => {
  const graph = await analyzePython({ 'broken.py': 'def nope(:\n    raise RuntimeError()\n' });
  assert.equal(graph.nodes.some((node) => node.type === 'file'), true);
  assert.equal(graph.diagnostics[0].file, 'broken.py');
  assert.ok(graph.diagnostics[0].message);
});


test('uses symtable scope to avoid resolving shadowed names as globals', async () => {
  const graph = await analyzePython({
    'scope.py': `def helper():\n    pass\n\ndef shadowed(helper):\n    helper()\n\ndef outer():\n    def nested():\n        pass\n    def inner():\n        nested()\n`,
  });
  assert.equal(edgesWith(graph, 'calls').some((edge) => edge.source === 'function:scope.py:shadowed' && edge.target === 'function:scope.py:helper'), false);
  assert.ok(graph.unresolved.some((entry) => entry.from === 'function:scope.py:shadowed' && entry.name === 'helper'));
  assert.ok(edgesWith(graph, 'calls').some((edge) => edge.source === 'function:scope.py:outer.inner' && edge.target === 'function:scope.py:outer.nested'));
});


test('resolves relative submodule imports from package initializers', async () => {
  const graph = await analyzePython({
    'pkg/__init__.py': 'from . import worker\ndef run():\n    worker.do()\n',
    'pkg/worker.py': 'def do(): pass\n',
  });
  assert.ok(edgesWith(graph, 'imports').some((edge) => edge.source === 'file:pkg/__init__.py' && edge.target === 'file:pkg/worker.py'));
  assert.ok(edgesWith(graph, 'calls').some((edge) => edge.source === 'function:pkg/__init__.py:run' && edge.target === 'function:pkg/worker.py:do'));
});

test('attributes calls in class bodies to the class declaration', async () => {
  const graph = await analyzePython({
    'views.py': 'def register(): pass\nclass Views:\n    register()\n',
  });
  assert.ok(edgesWith(graph, 'calls').some((edge) => edge.source === 'class:views.py:Views' && edge.target === 'function:views.py:register'));
  assert.ok(graph.edges.every((edge) => !edge.source.startsWith('function:views.py:Views')));
});


test('keeps property getter and setter call ownership distinct', async () => {
  const graph = await analyzePython({
    'properties.py': `class Sample:
    @property
    def value(self):
        return self.read()

    @value.setter
    def value(self, item):
        self.write(item)

    def read(self):
        return 1

    def write(self, item):
        pass
`,
  });
  const valueNodes = graph.nodes.filter((node) => node.name === 'value');
  assert.deepEqual(valueNodes.map((node) => [node.id, node.line]), [
    ['function:properties.py:Sample.value', 3],
    ['function:properties.py:Sample.value#2', 7],
  ]);
  assert.ok(edgesWith(graph, 'calls').some((edge) => edge.source === 'function:properties.py:Sample.value' && edge.target === 'function:properties.py:Sample.read'));
  assert.ok(edgesWith(graph, 'calls').some((edge) => edge.source === 'function:properties.py:Sample.value#2' && edge.target === 'function:properties.py:Sample.write'));
});

test('repeated route handler names retain their own source and package imports skip self', async () => {
  const { analyze } = await import('../src/analyze.mjs');
  const graph = await analyze({ 'app/__init__.py': [
    'from app import views', "@app.get('/a')", 'def handle(): pass',
    "@app.get('/b')", 'def handle(): pass',
  ].join('\n'), 'app/views.py': 'pass' });
  assert.deepEqual(graph.edges.filter(e => e.label === 'imports').map(e => e.target), ['file:app/views.py']);
  assert.deepEqual(graph.edges.filter(e => e.label === 'routes').map(e => e.target),
    ['function:app/__init__.py:handle', 'function:app/__init__.py:handle#2']);
});
