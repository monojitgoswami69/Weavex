import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze } from '../src/analyze.mjs';
import { programFor } from '../src/typescript.mjs';
import { validateAndReconcile } from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import { startServer } from '../src/server.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.mjs');

const hasEdge = (graph, source, label, target) =>
  graph.edges.some((e) => e.source === source && e.label === label && e.target === target);

test('Test A: Tree-sitter structural Python produces full base graph without Python binary or mode=structural', async () => {
  const files = {
    'lib.py': [
      'def helper():',
      '    return 42',
      '',
      'class EmailService:',
      '    def format_msg(self, body):',
      '        return body',
      '    def send(self, body):',
      '        return self.format_msg(body)',
    ].join('\n'),
    'routes/items.py': [
      'from fastapi import APIRouter, Depends',
      'from lib import EmailService',
      '',
      'router = APIRouter(prefix="/v1")',
      '',
      'def get_auth():',
      '    return True',
      '',
      '@router.get("/items/{item_id}")',
      'def read_item(item_id: int, ok=Depends(get_auth)):',
      '    svc = EmailService()',
      '    return svc.send(str(item_id))',
    ].join('\n'),
    'main.py': [
      'from lib import helper',
      'from routes.items import router as items_router',
      'from fastapi import FastAPI',
      '',
      'app = FastAPI()',
      'app.include_router(items_router, prefix="/api")',
      '',
      '@app.get("/value")',
      'def value():',
      '    return helper()',
    ].join('\n'),
  };

  for (const opts of [
    { analysisMode: 'structural' },
    { analysisMode: 'auto', pythonBin: '/nonexistent/weavex-python3' },
  ]) {
    const graph = await analyze(files, null, null, opts);
    assert.equal(programFor(graph), opts.analysisMode === 'structural' ? undefined : undefined);
    assert.ok(hasEdge(graph, 'file:main.py', 'imports', 'file:lib.py'), `missing main->lib import in ${JSON.stringify(opts)}`);
    assert.ok(hasEdge(graph, 'file:main.py', 'imports', 'file:routes/items.py'));
    assert.ok(hasEdge(graph, 'function:main.py:value', 'calls', 'function:lib.py:helper'));
    assert.ok(hasEdge(graph, 'function:lib.py:EmailService.send', 'calls', 'function:lib.py:EmailService.format_msg'));
    assert.ok(hasEdge(graph, 'function:routes/items.py:read_item', 'calls', 'function:lib.py:EmailService.send'));
    assert.ok(hasEdge(graph, 'function:routes/items.py:read_item', 'calls', 'function:routes/items.py:get_auth'));

    const valueRoute = graph.nodes.find((n) => n.type === 'route' && n.path === '/value');
    assert.ok(valueRoute, 'Expected FastAPI /value route structurally without Python');
    assert.ok(hasEdge(graph, valueRoute.id, 'handles', 'function:main.py:value'));

    const prefixedRoute = graph.nodes.find((n) => n.type === 'route' && n.path === '/api/v1/items/{item_id}');
    assert.ok(prefixedRoute, 'Expected prefixed APIRouter /api/v1/items/{item_id} structurally without Python');
    assert.ok(hasEdge(graph, prefixedRoute.id, 'handles', 'function:routes/items.py:read_item'));
    assert.ok(hasEdge(graph, 'function:routes/items.py:read_item', 'injects', 'function:routes/items.py:get_auth'));

    assert.equal(graph.analysis.mode, opts.analysisMode);
    if (opts.analysisMode === 'structural') {
      assert.equal(graph.analysis.engines.python, 'skipped');
    } else {
      assert.equal(graph.analysis.engines.python, 'unavailable');
      assert.ok(graph.diagnostics.some((d) => d.kind === 'engine-fallback'));
    }
    validateAndReconcile(graph);
    const ids = new Set(graph.nodes.map((n) => n.id));
    assert.equal(ids.size, graph.nodes.length);
    assert.ok(graph.edges.every((e) => ids.has(e.source) && ids.has(e.target)));
  }
});

test('Test B: multi-service Python structural imports & calls stay isolated per application boundary', async () => {
  const files = {
    'services/alpha/pyproject.toml': '[project]\nname = "alpha"\n',
    'services/alpha/utils.py': 'def ping():\n    return "alpha"\n',
    'services/alpha/main.py': 'from utils import ping\ndef run():\n    return ping()\n',
    'services/beta/pyproject.toml': '[project]\nname = "beta"\n',
    'services/beta/utils.py': 'def ping():\n    return "beta"\n',
    'services/beta/main.py': 'from utils import ping\ndef run():\n    return ping()\n',
  };

  const graph = await analyze(files, null, null, { analysisMode: 'structural' });
  assert.ok(hasEdge(graph, 'file:services/alpha/main.py', 'imports', 'file:services/alpha/utils.py'));
  assert.ok(hasEdge(graph, 'function:services/alpha/main.py:run', 'calls', 'function:services/alpha/utils.py:ping'));
  assert.ok(!hasEdge(graph, 'file:services/alpha/main.py', 'imports', 'file:services/beta/utils.py'));
  assert.ok(!hasEdge(graph, 'function:services/alpha/main.py:run', 'calls', 'function:services/beta/utils.py:ping'));

  assert.ok(hasEdge(graph, 'file:services/beta/main.py', 'imports', 'file:services/beta/utils.py'));
  assert.ok(hasEdge(graph, 'function:services/beta/main.py:run', 'calls', 'function:services/beta/utils.py:ping'));
});

test('Test C: early usable structural preview includes services, routes, handlers, imports, and calls', async () => {
  const files = {
    'web/package.json': JSON.stringify({ name: 'web-ui', dependencies: { next: '15.0.0', react: '19.0.0' } }),
    'web/app/api/ping/route.ts': 'export async function GET() { return new Response("ok"); }\n',
    'api/pyproject.toml': '[project]\nname = "api-svc"\n',
    'api/helpers.py': 'def get_status():\n    return {"ok": True}\n',
    'api/server.py': 'from fastapi import FastAPI\nfrom helpers import get_status\napp = FastAPI()\n@app.get("/health")\ndef health():\n    return get_status()\n',
  };

  let preview = null;
  const finalGraph = await analyze(files, null, (g) => { preview = g; });
  assert.ok(preview, 'onStructure callback must receive preview graph');
  assert.equal(preview.phase, 'structural');
  assert.ok(preview.nodes.some((n) => n.type === 'application' || n.type === 'service'), 'preview must include service/application ownership');
  assert.ok(preview.edges.some((e) => e.label === 'belongs_to'), 'preview must include belongs_to edges');
  assert.ok(preview.nodes.some((n) => n.type === 'route' && n.path === '/health'), 'preview must include Python FastAPI routes');
  assert.ok(preview.nodes.some((n) => n.type === 'route' && n.path === '/api/ping'), 'preview must include Next.js API routes');
  assert.ok(hasEdge(preview, 'function:api/server.py:health', 'calls', 'function:api/helpers.py:get_status'), 'preview must include structural calls');
  assert.equal(finalGraph.phase, 'complete');
});

test('Test D & E: semantic mode upgrades typed Python calls cleanly without dropping structural edges on syntax errors', async () => {
  const files = {
    'channels.py': [
      'class Sms:',
      '    def send(self):',
      '        return "sms"',
      '',
      'class Email:',
      '    def send(self):',
      '        return "email"',
      '',
      'def notify(sender: Sms):',
      '    return sender.send()',
    ].join('\n'),
    'broken.py': 'def ok():\n    return 1\n\ndef oops(:\n    pass\n',
  };

  // Structural mode: does NOT fabricate target across ambiguous multi-class .send() without typed Pyright, keeps no false Email link
  const structGraph = await analyze(files, null, null, { analysisMode: 'structural' });
  assert.ok(!hasEdge(structGraph, 'function:channels.py:notify', 'calls', 'function:channels.py:Email.send'));
  assert.ok(structGraph.nodes.some((n) => n.id === 'function:broken.py:ok'));

  // Auto mode (full Python + Pyright when available): recovers typed param `sender: Sms -> Sms.send`, preserves valid nodes, survives broken.py
  const fullGraph = await analyze(files, null, null, { analysisMode: 'auto' });
  assert.equal(new Set(fullGraph.nodes.map((n) => n.id)).size, fullGraph.nodes.length);
  if (fullGraph.analysis.engines.pyright === 'active') {
    assert.ok(hasEdge(fullGraph, 'function:channels.py:notify', 'calls', 'function:channels.py:Sms.send'));
    assert.ok(!hasEdge(fullGraph, 'function:channels.py:notify', 'calls', 'function:channels.py:Email.send'));
  }
  assert.ok(fullGraph.nodes.some((n) => n.id === 'function:broken.py:ok'));
  assert.ok(fullGraph.diagnostics.some((d) => d.file === 'broken.py'));
});

test('Test F: structural JS/TS resolves tsconfig paths, Next.js re-exports, Express, and JSX without ts.Program', async () => {
  const files = {
    'package.json': JSON.stringify({ name: 'next-app', dependencies: { next: '15.0.0', react: '19.0.0', express: '4.19.0' } }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } } }),
    'src/features/chat/api.ts': 'export async function handleChat() { return { ok: true }; }\nexport { handleChat as GET };\n',
    'src/app/api/chat/route.ts': "export { GET } from '@/features/chat/api';\n",
    'src/components/Card.tsx': 'export function Card({ title }: { title: string }) { return <div>{title}</div>; }\n',
    'src/app/page.tsx': "import { Card } from '@/components/Card';\nexport default function HomePage() { return <Card title='hi' />; }\n",
  };

  const graph = await analyze(files, null, null, { analysisMode: 'structural' });
  assert.equal(programFor(graph), undefined, 'structural mode must NEVER build ts.Program');
  assert.ok(hasEdge(graph, 'file:src/app/api/chat/route.ts', 'imports', 'file:src/features/chat/api.ts'));
  assert.ok(hasEdge(graph, 'file:src/app/page.tsx', 'imports', 'file:src/components/Card.tsx'));
  assert.ok(hasEdge(graph, 'function:src/app/page.tsx:HomePage', 'renders', 'function:src/components/Card.tsx:Card'));

  const chatRoute = graph.nodes.find((n) => n.type === 'route' && n.path === '/api/chat' && n.method === 'GET');
  assert.ok(chatRoute, 'Expected Next.js GET /api/chat route in structural mode');
  assert.ok(hasEdge(graph, chatRoute.id, 'handles', 'function:src/features/chat/api.ts:handleChat'));
});

test('Test G & H: CLI --analysis flag, doctor, status, cache separation, summary preservation, and /api/health', async () => {
  const repoDir = await mkdtemp(path.join(tmpdir(), 'weavex-hybrid-cli-'));
  let store;
  let server;
  try {
    await mkdir(path.join(repoDir, 'app'), { recursive: true });
    await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'demo-app', version: '1.0.0' }));
    await writeFile(path.join(repoDir, 'app/lib.py'), 'def calc():\n    return 10\n');
    await writeFile(path.join(repoDir, 'app/main.py'), 'from app.lib import calc\ndef run():\n    return calc()\n');
    await execFileAsync('git', ['init'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    await execFileAsync(process.execPath, [CLI_PATH, 'init', repoDir, '--analysis', 'structural']);
    const { stdout: statusOut } = await execFileAsync(process.execPath, [CLI_PATH, 'status', repoDir]);
    assert.match(statusOut, /Analysis mode:\s*structural/);

    const { stdout: doctorOut } = await execFileAsync(process.execPath, [CLI_PATH, 'doctor', repoDir]);
    assert.match(doctorOut, /tree-sitter \(WASM\): available/);
    assert.match(doctorOut, /Last WORKTREE analysis: mode=structural/);

    // Invalid analysis mode should fail cleanly
    await assert.rejects(
      () => execFileAsync(process.execPath, [CLI_PATH, 'sync', repoDir, '--analysis', 'invalid']),
      /Invalid analysis mode/,
    );

    // Seed legacy enrichment metadata in WORKTREE, then switch mode to `auto`: cache separation must re-run auto AND strip legacy fields!
    store = openStore(repoDir);
    const savedStruct = store.load('WORKTREE');
    assert.equal(savedStruct.analysis.mode, 'structural');
    const calcNode = savedStruct.nodes.find((n) => n.id === 'function:app/lib.py:calc');
    assert.ok(calcNode);
    calcNode.summary = 'Returns baseline constant.';
    calcNode.summaryDigest = 'test-digest';
    store.save('WORKTREE', savedStruct);
    store.close();
    store = undefined;

    await execFileAsync(process.execPath, [CLI_PATH, 'sync', repoDir, '--analysis', 'auto']);
    store = openStore(repoDir);
    const savedAuto = store.load('WORKTREE');
    assert.equal(savedAuto.analysis.mode, 'auto');
    const calcAfter = savedAuto.nodes.find((n) => n.id === 'function:app/lib.py:calc');
    assert.ok(calcAfter);
    assert.equal(calcAfter.summary, undefined);

    server = await startServer({ root: repoDir, store, port: 0, openBrowser: false, enableWatch: false });
    const healthRes = await fetch(`${server.url}/api/health`);
    const health = await healthRes.json();
    assert.equal(health.analysis?.mode, 'auto');
    const graphRes = await fetch(`${server.url}/api/graph?revision=WORKTREE`);
    const payload = await graphRes.json();
    assert.equal(payload.analysis?.mode, 'auto');
  } finally {
    if (server) await server.close();
    if (store) store.close();
    await rm(repoDir, { recursive: true, force: true });
  }
});
