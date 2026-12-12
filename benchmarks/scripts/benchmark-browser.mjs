#!/usr/bin/env node
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { initStore, openStore } from '../../src/store.mjs';
import { validateAndReconcile } from '../../src/schema.mjs';
import { startServer } from '../../src/server.mjs';
import { analyze } from '../../src/analyze.mjs';
import { isEligibleFile, isSourceCodeFile, MAX_EXTRA_BYTES } from '../../src/intake.mjs';

const require = createRequire(import.meta.url);

function findPlaywright() {
  try {
    return require('playwright');
  } catch {}
  const npxRoot = path.join(process.env.HOME ?? '', '.npm', '_npx');
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      const candidate = path.join(npxRoot, entry, 'node_modules', 'playwright');
      if (existsSync(candidate)) return require(candidate);
    }
  }
  throw new Error('Playwright not found. Install playwright or run `npx playwright install chromium`.');
}

// Synthetic repository in the application model: services with routes, tables and
// caches, one shared library, a worker process beside the first service, test files
// and cross-service requests, so the service-aware Explorer is exercised at scale.
function buildSyntheticGraph(nodeCount) {
  const nodes = [];
  const edges = [];
  const files = {};
  const svcCount = Math.max(2, Math.min(12, Math.floor(Math.sqrt(nodeCount) / 8)));
  const dirsPerSvc = 4;
  // The last unit is a shared library when there is more than one service.
  const library = svcCount > 2 ? svcCount - 1 : -1;
  const isLibrary = (s) => s === library;
  const isTest = (f) => f % 9 === 4;
  const filePath = (f) => `svc-${f % svcCount}/dir-${f % dirsPerSvc}/mod_${f}${isTest(f) ? '.test' : ''}.ts`;
  const serviceOf = (file) => Number(file.split('/')[0].slice(4));
  const add = (node) => { nodes.push(node); return node; };
  const link = (source, target, label, extra = {}) => edges.push({ source, target, label, provenance: 'RESOLVED', ...extra });
  const fileCount = Math.max(10, Math.floor(nodeCount * 0.22));

  add({ id: 'repo:root', name: 'synth-app', type: 'repository' });
  const services = [];
  for (let s = 0; s < svcCount; s++) {
    const id = `app:svc-${s}`;
    add({
      id,
      name: `svc-${s}`,
      type: 'application',
      metadata: {
        kind: isLibrary(s) ? 'library' : 'service',
        appType: isLibrary(s) ? 'library' : 'api',
        framework: isLibrary(s) ? null : 'fastify',
        frameworks: isLibrary(s) ? [] : ['fastify'],
        language: 'typescript',
        runtime: isLibrary(s) ? 'unknown' : 'node',
        root: `svc-${s}`,
        path: `svc-${s}`,
        primary: true,
        manifest: `svc-${s}/package.json`,
        compilerConfig: `svc-${s}/tsconfig.json`,
        entryPoints: [],
        ports: isLibrary(s) ? [] : [3000 + s],
        deployments: [],
        confidence: 1,
        evidence: [],
        pythonRoots: [],
        workspace: null,
        buildCommand: 'build',
        startCommand: isLibrary(s) ? null : 'start',
        devCommand: isLibrary(s) ? null : 'dev',
      },
    });
    link('repo:root', id, 'contains', { provenance: 'EXTRACTED' });
    if (isLibrary(s)) continue;
    services.push(s);
    add({ id: `database:db-${s}`, name: `db-${s}`, type: 'database' });
    add({ id: `table:tbl_${s}`, name: `tbl_${s}`, type: 'table' });
    add({ id: `cache:cache-${s}`, name: `cache-${s}`, type: 'cache' });
    link(`database:db-${s}`, `table:tbl_${s}`, 'contains', { provenance: 'EXTRACTED' });
  }
  // A worker process that shares the first service's code base.
  const workerId = 'app:svc-0#worker:workers/queue_0.ts';
  add({
    id: workerId,
    name: 'queue_0 worker',
    type: 'application',
    metadata: { kind: 'worker', appType: 'worker', framework: 'bullmq', frameworks: ['bullmq'], language: 'typescript', runtime: 'node', root: 'svc-0', path: 'svc-0', primary: false, manifest: 'svc-0/package.json', entryPoints: [{ file: filePath(3), role: 'worker' }], ports: [], deployments: [], confidence: 0.85, evidence: [], pythonRoots: [], workspace: null },
  });
  link('repo:root', workerId, 'contains', { provenance: 'INFERRED' });

  const dirs = new Set();
  const libraryImports = new Map();
  for (let f = 0; f < fileCount; f++) {
    const s = f % svcCount;
    const file = filePath(f);
    files[file] = `h${f}`;
    const fid = `file:${file}`;
    const dir = `svc-${s}/dir-${f % dirsPerSvc}`;
    const dirId = `dir:${dir}`;
    if (!dirs.has(dir)) {
      dirs.add(dir);
      add({ id: dirId, name: `dir-${f % dirsPerSvc}`, type: 'directory', metadata: { path: dir, application: `app:svc-${s}` } });
      link(`app:svc-${s}`, dirId, 'contains', { provenance: 'EXTRACTED' });
    }
    add({
      id: fid,
      name: file.split('/').at(-1),
      type: 'file',
      file,
      line: 1,
      endLine: 40,
      metadata: { context: { category: isTest(f) ? 'test' : 'production', runtime: isLibrary(s) ? 'universal' : 'server' } },
    });
    link(`app:svc-${s}`, fid, 'belongs_to', { provenance: 'EXTRACTED' });
    link(dirId, fid, 'contains', { provenance: 'EXTRACTED' });
    if (s === 0 && f % 11 === 3) link(workerId, fid, 'belongs_to', { provenance: 'INFERRED' });
    // Imports stay inside a service, or go from a service to the shared library.
    if (f > svcCount) link(fid, `file:${filePath(f - svcCount)}`, 'imports');
    if (!isLibrary(s) && library >= 0 && f % 5 === 1) {
      const target = filePath(library + svcCount * (f % Math.max(1, Math.floor(fileCount / svcCount))));
      link(fid, `file:${target}`, 'imports');
      libraryImports.set(s, (libraryImports.get(s) ?? 0) + 1);
    }
  }

  // Fill remaining nodes with functions, routes, interfaces, and multi-edge relationships
  let i = 0;
  while (nodes.length < nodeCount) {
    const fIdx = i % fileCount;
    const s = fIdx % svcCount;
    const file = filePath(fIdx);
    const fid = `file:${file}`;
    const kind = i % 15 === 0 ? 'route' : i % 7 === 0 ? 'interface' : 'function';
    const id = kind === 'route'
      ? `route:${file}:GET:%2Fapi%2Fs${s}%2Fr${i}`
      : `${kind}:${file}:sym_${i}`;
    nodes.push({
      id,
      name: kind === 'route' ? `GET /api/s${s}/r${i}` : `sym_${i}`,
      type: kind,
      file,
      line: (i % 35) + 1,
      endLine: (i % 35) + 4,
      ...(kind === 'route' ? { method: 'GET', path: `/api/s${s}/r${i}` } : {}),
    });
    edges.push({ source: fid, target: id, label: 'contains', provenance: 'EXTRACTED' });
    if (i > 0) {
      const prevF = (i - 1) % fileCount;
      const prevFile = filePath(prevF);
      const prevId = (i - 1) % 15 === 0
        ? `route:${prevFile}:GET:%2Fapi%2Fs${prevF % svcCount}%2Fr${i - 1}`
        : `${(i - 1) % 7 === 0 ? 'interface' : 'function'}:${prevFile}:sym_${i - 1}`;
      edges.push({ source: id, target: prevId, label: kind === 'route' ? 'handles' : 'calls', provenance: 'RESOLVED' });
      // Multi-edge between same source/target pair on 15% of links
      if (i % 6 === 0) {
        edges.push({ source: id, target: prevId, label: 'uses_type', provenance: 'RESOLVED' });
      }
    }
    if (i % 19 === 0 && !isLibrary(s)) {
      edges.push({ source: id, target: `table:tbl_${s}`, label: i % 38 === 0 ? 'reads_from' : 'writes_to', provenance: 'RESOLVED' });
    }
    i++;
  }

  // Application relationships as the pipeline derives them: every service exposes
  // its routes, depends on the shared library and calls the next service.
  const routesByService = new Map();
  for (const node of nodes) {
    if (node.type !== 'route') continue;
    const s = serviceOf(node.file);
    if (!routesByService.has(s)) routesByService.set(s, []);
    routesByService.get(s).push(node.id);
    link(`app:svc-${s}`, node.id, 'exposes', { provenance: 'EXTRACTED' });
  }
  const calls = new Map();
  for (const node of nodes) {
    // Requests come from production functions, never from routes, tests or the library.
    if (node.type !== 'function' || node.file.includes('.test.') || isLibrary(serviceOf(node.file))) continue;
    const serial = Number(node.id.split('sym_')[1] ?? -1);
    if (serial % 23 !== 0) continue;
    const source = serviceOf(node.file);
    const target = services[(services.indexOf(source) + 1) % services.length];
    const routes = routesByService.get(target) ?? [];
    if (!routes.length || target === source) continue;
    link(node.id, routes[serial % routes.length], 'requests', { provenance: 'INFERRED', metadata: { resolution: 'confirmed' } });
    calls.set(`${source} ${target}`, (calls.get(`${source} ${target}`) ?? 0) + 1);
  }
  for (const [key, count] of calls) {
    const [source, target] = key.split(' ');
    link(`app:svc-${source}`, `app:svc-${target}`, 'calls_service', { provenance: 'INFERRED', metadata: { count } });
  }
  for (const [source, count] of libraryImports) {
    link(`app:svc-${source}`, `app:svc-${library}`, 'depends_on', { provenance: 'INFERRED', metadata: { via: 'imports', count } });
  }

  return validateAndReconcile({ nodes, edges, files, unresolved: [], diagnostics: [] });
}

const { chromium } = findPlaywright();
const screenshotDir = process.env.WEAVEX_SCREENSHOT_DIR || '/private/tmp/weavex-screenshots';
mkdirSync(screenshotDir, { recursive: true });

const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });

async function benchmarkGraph(label, graph, captureShots = false) {
  const tmp = mkdtempSync(path.join(tmpdir(), `weavex-pw-${label}-`));
  try {
    execFileSync('git', ['init', '-q'], { cwd: tmp });
    initStore(tmp);
    const store = openStore(tmp);
    store.save('WORKTREE', graph);
    if (captureShots) {
      // Save a slightly smaller revision snapshot so Diff / Historical UI can be tested too
      const nodes = graph.nodes.slice(0, Math.max(5, graph.nodes.length - 3));
      const ids = new Set(nodes.map(n => n.id));
      const prevGraph = { ...graph, nodes, edges: graph.edges.filter(e => ids.has(e.source) && ids.has(e.target)) };
      store.save('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2', prevGraph);
    }

    const srv = await startServer({ root: tmp, store, port: 0, openBrowser: false, enableWatch: false });
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

    const tStart = performance.now();
    await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('canvas.sigma-nodes, canvas', { timeout: 25000 });
    const canvasMs = Math.round(performance.now() - tStart);

    // Deterministic generation-readiness helper using Explorer telemetry
    const painted = () => page.evaluate(() => new Promise(done =>
      requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const waitRendered = async (expectedLod = null) => {
      await page.waitForFunction((lodName) => {
        const bm = window.__weavexBenchmark;
        if (!bm || !bm.requestedGeneration || bm.renderedGeneration < bm.requestedGeneration) return false;
        if (lodName && bm.activeLod !== lodName) return false;
        return true;
      }, expectedLod, { timeout: 25000 });
      await painted();
      return page.evaluate(() => window.__weavexBenchmark);
    };

    const overviewBm = await waitRendered(null);
    const overviewReadyMs = Math.round(performance.now() - tStart);
    const overviewVisibleNodes = overviewBm?.renderedNodeCount ?? null;

    // Measure GPU/renderer info
    const gpuInfo = await page.evaluate(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
      return dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'unknown';
    });

    if (captureShots) {
      await page.locator('select').first().selectOption('overview');
      await waitRendered('overview');
      await page.screenshot({ path: path.join(screenshotDir, `${label}-overview-dark.png`), timeout: 60000 });
      await page.locator('select').first().selectOption('architecture');
      await waitRendered('architecture');
      await page.screenshot({ path: path.join(screenshotDir, `${label}-subsystems-dark.png`), timeout: 60000 });
      await page.locator('select').first().selectOption('modules');
      await waitRendered('modules');
      await page.screenshot({ path: path.join(screenshotDir, `${label}-modules-dark.png`), timeout: 60000 });
    }

    // Measure browser frame intervals separately from Playwright wall time.
    const sampleFrames = async (action) => {
      await page.evaluate(() => new Promise(ready => {
        window.frameTimes = [];
        const tick = time => {
          window.frameTimes.push(time);
          window.frameHandle = requestAnimationFrame(tick);
          ready();
        };
        requestAnimationFrame(tick);
      }));
      await action();
      await painted();
      return page.evaluate(() => {
        cancelAnimationFrame(window.frameHandle);
        const ts = window.frameTimes;
        const intervals = ts.slice(1).map((t, i) => t - ts[i]).sort((a, b) => a - b);
        const mid = Math.floor(intervals.length / 2);
        return {
          samples: intervals.length,
          medianMs: intervals.length ? Math.round(intervals[mid] * 10) / 10 : 0,
          p95Ms: intervals.length ? Math.round((intervals[Math.ceil(intervals.length * 0.95) - 1] ?? 0) * 10) / 10 : 0,
          longestMs: intervals.length ? Math.round((intervals.at(-1) ?? 0) * 10) / 10 : 0,
          over33Ms: intervals.filter(ms => ms > 33).length,
          over50Ms: intervals.filter(ms => ms > 50).length,
          over100Ms: intervals.filter(ms => ms > 100).length,
        };
      });
    };
    const panFrames = await sampleFrames(async () => {
      await page.mouse.move(700, 450);
      await page.mouse.down();
      await page.mouse.move(540, 360, { steps: 14 });
      await page.mouse.up();
    });
    const zoomFrames = await sampleFrames(async () => {
      for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -60);
    });

    // Measure Search latency
    const tSearch = performance.now();
    const searchInput = page.locator('input[placeholder*="Search"]');
    await searchInput.click();
    const targetQuery = label === 'nest'
      ? 'CatsController'
      : (graph.nodes.find(n => n.type === 'function' || n.type === 'controller')?.name ?? graph.nodes[0].name);
    await searchInput.fill(targetQuery);
    await page.waitForSelector('.search-dropdown .search-item', { timeout: 5000 }).catch(() => {});
    const searchMs = Math.round(performance.now() - tSearch);

    // Select first search hit & measure Blast Radius
    let selectMs = 0;
    let impactMs = 0;
    const hit = page.locator('.search-dropdown .search-item').first();
    if (await hit.count()) {
      const tSel = performance.now();
      await hit.dispatchEvent('mousedown');
      await page.waitForSelector('button:has-text("Blast Radius")', { timeout: 5000 }).catch(() => {});
      await waitRendered(null);
      selectMs = Math.round(performance.now() - tSel);
      if (captureShots) {
        await page.screenshot({ path: path.join(screenshotDir, `${label}-selected.png`) });
      }
      const brBtn = page.locator('button:has-text("Blast Radius")');
      if (await brBtn.count()) {
        const tImp = performance.now();
        await brBtn.click();
        await waitRendered(null);
        impactMs = Math.round(performance.now() - tImp);
        if (captureShots) {
          await page.screenshot({ path: path.join(screenshotDir, `${label}-impact.png`) });
        }
      }
    }

    if (captureShots) {
      await page.locator('button[title="Toggle theme"]').click();
      await painted();
      await page.screenshot({ path: path.join(screenshotDir, `${label}-light.png`) });
    }

    const heapMB = await page.evaluate(() => {
      const m = (performance).memory;
      return m ? Math.round(m.usedJSHeapSize / 1024 / 1024) : null;
    });

    // Measure full-detail (`all` LOD) rendering deterministically via telemetry
    const tDetailStart = performance.now();
    await page.locator('select').first().selectOption('all');
    const detailBm = await waitRendered('all');
    const fullDetailMs = Math.round(performance.now() - tDetailStart);
    const fullDetailVisibleNodes = detailBm?.renderedNodeCount ?? null;

    console.log(JSON.stringify({
      label,
      nodes: graph.nodes.length,
      edges: graph.edges.length,
      canvasMs,
      overviewReadyMs,
      overviewLod: overviewBm?.activeLod,
      overviewVisibleNodes,
      overviewRenderedEdges: overviewBm?.renderedEdgeCount ?? null,
      fullDetailMs,
      fullDetailVisibleNodes,
      fullDetailMatch: fullDetailVisibleNodes === graph.nodes.length,
      panFrames,
      zoomFrames,
      searchMs,
      selectMs,
      impactClickMs: impactMs,
      heapMB,
      errors: errors.length,
      errorSamples: errors.slice(0, 3),
      renderer: gpuInfo,
    }));

    await page.close();
    await srv.close();
    store.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

try {
  console.log('=== Playwright Real-Browser WebGL Benchmarks (Headless SwiftShader) ===');
  if (process.env.WEAVEX_SKIP_SYNTH !== '1') {
    for (const size of [1000, 5000, 10000, 25000, 50000]) {
      await benchmarkGraph(`synth-${size}`, buildSyntheticGraph(size), size === 5000);
    }
  }

  // Optional real repo rendering benchmarks (NestJS / Django)
  const realRepos = (process.env.WEAVEX_RENDER_REPOS ?? '').split(',').map(s => s.trim()).filter(Boolean);
  for (const repo of realRepos) {
    if (!existsSync(repo)) continue;
    const raw = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: repo, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
    const files = Object.create(null);
    for (const rel of raw.toString('utf8').split('\0').filter(Boolean)) {
      if (!isEligibleFile(rel)) continue;
      const abs = path.resolve(repo, rel);
      try {
        const st = (await import('node:fs')).lstatSync(abs);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        if (!isSourceCodeFile(rel) && st.size > MAX_EXTRA_BYTES) continue;
        files[rel] = (await import('node:fs')).readFileSync(abs, 'utf8');
      } catch {}
    }
    const g = await analyze(files);
    await benchmarkGraph(path.basename(repo), g, true);
  }
} finally {
  await browser.close();
}
