import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePython, pythonImportModel } from '../src/python.mjs';
import { analyze } from '../src/analyze.mjs';

const edgesWith = (graph, label) => graph.edges.filter((edge) => edge.label === label);
const apps = { applications: [{ id: 'app:.', root: '', kind: 'library', pythonRoots: ['', 'src'] }], ownerByFile: {} };

// Fix #7: src-layout self-package mapping. The project's own package name (declared via
// pyproject/setup.py/setup.cfg source roots) resolves to the local src tree from any file,
// instead of being modeled as an external package. Precision is preserved: no global
// name matching, and unrelated multi-root ambiguity is untouched.

test('pythonImportModel seeds package-name to src-root from declared source roots', () => {
  const files = {
    'src/mypkg/__init__.py': '',
    'src/mypkg/sub.py': 'def thing():\n    return 1\n',
    'tests/test_x.py': 'import mypkg\n',
  };
  const model = pythonImportModel(files, apps);
  assert.deepEqual(model.selfPackages, { mypkg: ['src'] });
  assert.deepEqual(model.plan.selfPackages, { mypkg: ['src'] });
});

test('absolute self-imports resolve to the src tree from outside the package', async () => {
  const files = {
    'src/mypkg/__init__.py': 'from .sub import thing\n',
    'src/mypkg/sub.py': 'def thing():\n    return 1\n',
    'tests/test_x.py': 'import mypkg\nfrom mypkg.sub import thing\ndef t():\n    thing()\n',
  };
  const graph = await analyzePython(files, { applications: apps });
  const imports = edgesWith(graph, 'imports');
  assert.ok(imports.some((e) => e.source === 'file:tests/test_x.py' && e.target === 'file:src/mypkg/__init__.py' && e.file === 'tests/test_x.py' && e.line === 1),
    `import mypkg should resolve to src/mypkg/__init__.py: ${JSON.stringify(imports)}`);
  assert.ok(imports.some((e) => e.source === 'file:tests/test_x.py' && e.target === 'file:src/mypkg/sub.py' && e.line === 2),
    `from mypkg.sub import thing should resolve to src/mypkg/sub.py: ${JSON.stringify(imports)}`);
  assert.equal(graph.unresolved.filter((u) => u.kind === 'import' && (u.name === 'mypkg' || u.name.startsWith('mypkg.'))).length, 0);
});

test('full analyze with pyproject src layout resolves self-imports', async () => {
  const graph = await analyze({
    'pyproject.toml': '[project]\nname = "mypkg"\n[tool.setuptools.packages.find]\nwhere = ["src"]\n',
    'src/mypkg/__init__.py': 'from .sub import thing\n',
    'src/mypkg/sub.py': 'def thing():\n    return 1\n',
    'tests/test_x.py': 'import mypkg\nfrom mypkg.sub import thing\ndef t():\n    thing()\n',
  }, null, null, { analysisMode: 'full' });
  const imports = edgesWith(graph, 'imports');
  assert.ok(imports.some((e) => e.source === 'file:tests/test_x.py' && e.target === 'file:src/mypkg/__init__.py'),
    `pyproject src layout should resolve import mypkg: ${JSON.stringify(imports)}`);
  assert.ok(imports.some((e) => e.source === 'file:tests/test_x.py' && e.target === 'file:src/mypkg/sub.py'),
    `pyproject src layout should resolve from mypkg.sub: ${JSON.stringify(imports)}`);
});

test('precision: a deep same-named fixture file does not steal the self-package import', async () => {
  const files = {
    'src/flask/__init__.py': 'class Blueprint:\n    pass\n',
    'tests/test_apps/cliapp/inner1/inner2/flask.py': 'Blueprint = None\n',
    'examples/tutorial/flaskr/auth.py': 'from flask import Blueprint\n',
  };
  const graph = await analyzePython(files, { applications: apps });
  const imports = edgesWith(graph, 'imports').filter((e) => e.source === 'file:examples/tutorial/flaskr/auth.py');
  assert.ok(imports.some((e) => e.target === 'file:src/flask/__init__.py'),
    `self-package import must resolve to src/flask: ${JSON.stringify(imports)}`);
  assert.ok(!imports.some((e) => e.target.includes('inner2/flask.py')), 'mis-resolved to the fixture flask.py');
});

test('a non-package module name is not force-mapped (multi-root ambiguity preserved)', async () => {
  const files = {
    'pyproject.toml': '[project]\nname = "multi"\n[tool.setuptools.packages.find]\nwhere = ["src"]\n',
    'shared.py': 'VALUE = 1\n',
    'src/shared.py': 'VALUE = 2\n',
    'src/consumer.py': 'import shared\n',
  };
  const model = pythonImportModel(files, { applications: [{ id: 'app:.', root: '', kind: 'library', pythonRoots: ['', 'src'] }], ownerByFile: {} });
  assert.deepEqual(model.selfPackages, {}, 'a bare module (no package dir) must not become a self-package');
  const graph = await analyze(files, null, null, { analysisMode: 'full' });
  assert.ok(!edgesWith(graph, 'imports').some((e) => e.source === 'file:src/consumer.py'), 'ambiguous import must not be guessed');
  const ambig = graph.unresolved.find((u) => u.kind === 'import' && u.file === 'src/consumer.py' && u.name === 'shared');
  assert.ok(ambig, 'ambiguous multi-root import should be reported');
  assert.equal(ambig.reason, 'ambiguous');
});