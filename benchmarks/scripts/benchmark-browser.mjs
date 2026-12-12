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

function buildSyntheticGraph(nodeCount) {
  const nodes = [];
  const edges = [];
  const files = {};
  const svcCount = Math.max(2, Math.min(12, Math.floor(Math.sqrt(nodeCount) / 8)));
  const dirsPerSvc = 4;

  nodes.push({ id: 'repo:root', name: 'synth-app', type: 'repository' });
  for (let s = 0; s < svcCount; s++) {
    nodes.push({ id: `service:svc-${s}`, name: `svc-${s}`, type: 'service', metadata: { path: `svc-${s}` } });
    nodes.push({ id: `database:db-${s}`, name: `db-${s}`, type: 'database' });
    nodes.push({ id: `table:tbl_${s}`, name: `tbl_${s}`, type: 'table' });
    edges.push({ source: `service:svc-${s}`, target: `database:db-${s}`, label: 'depends_on', provenance: 'EXTRACTED' });
    edges.push({ source: `database:db-${s}`, target: `table:tbl_${s}`, label: 'contains', provenance: 'EXTRACTED' });
  }

  const fileCount = Math.max(10, Math.floor(nodeCount * 0.22));
  for (let f = 0; f < fileCount; f++) {
    const s = f % svcCount;
    const d = f % dirsPerSvc;
    const file = `svc-${s}/dir-${d}/mod_${f}.ts`;
    files[file] = `h${f}`;
    const fid = `file:${file}`;
    nodes.push({ id: fid, name: `mod_${f}.ts`, type: 'file', file, line: 1, endLine: 40 });
    edges.push({ source: `service:svc-${s}`, target: fid, label: 'belongs_to', provenance: 'EXTRACTED' });
    if (f > svcCount) {
      const targetFile = `svc-${s}/dir-${d}/mod_${Math.max(0, f - svcCount)}.ts`;
      edges.push({ source: fid, target: `file:${targetFile}`, label: 'imports', provenance: 'RESOLVED' });
    }
  }

  // Fill remaining nodes with functions, routes, components, and multi-edge relationships
  let i = 0;
  while (nodes.length < nodeCount) {
    const fIdx = i % fileCount;
    const s = fIdx % svcCount;
    const d = fIdx % dirsPerSvc;
    const file = `svc-${s}/dir-${d}/mod_${fIdx}.ts`;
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
      const prevFile = `svc-${prevF % svcCount}/dir-${prevF % dirsPerSvc}/mod_${prevF}.ts`;
      const prevId = (i - 1) % 15 === 0
        ? `route:${prevFile}:GET:%2Fapi%2Fs${prevF % svcCount}%2Fr${i - 1}`
        : `${(i - 1) % 7 === 0 ? 'interface' : 'function'}:${prevFile}:sym_${i - 1}`;
      edges.push({ source: id, target: prevId, label: kind === 'route' ? 'handles' : 'calls', provenance: 'RESOLVED' });
      // Multi-edge between same source/target pair on 15% of links
      if (i % 6 === 0) {
        edges.push({ source: id, target: prevId, label: 'uses_type', provenance: 'RESOLVED' });
      }
    }
    if (i % 19 === 0) {
      edges.push({ source: id, target: `table:tbl_${s}`, label: i % 38 === 0 ? 'reads_from' : 'writes_to', provenance: 'RESOLVED' });
    }
    i++;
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

    // Wait for worker layout & Sigma draw to finish ("showing X/Y nodes")
    const painted = () => page.evaluate(() => new Promise(done =>
      requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    await page.waitForFunction(() => /showing [1-9]/.test(document.body.innerText), null, { timeout: 25000 });
    await painted();
    const readyMs = Math.round(performance.now() - tStart);


    // Measure GPU/renderer info
    const gpuInfo = await page.evaluate(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
      return dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'unknown';
    });

    if (captureShots) {
      await page.screenshot({ path: path.join(screenshotDir, `${label}-overview-dark.png`) });
      // Switch to Modules view
      await page.locator('select').first().selectOption('modules');
      await page.waitForTimeout(700);
      await page.screenshot({ path: path.join(screenshotDir, `${label}-modules-dark.png`) });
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
        const intervals = ts.slice(1).map((t, i) => t - ts[i]).sort((a,b) => a - b);
        return { samples: intervals.length, p95Ms: intervals[Math.ceil(intervals.length * .95) - 1],
          longestMs: intervals.at(-1), over50Ms: intervals.filter(ms => ms > 50).length };
      });
    };
    const panFrames = await sampleFrames(async () => {
      await page.mouse.move(700, 450);
      await page.mouse.down();
      await page.mouse.move(540, 360, { steps: 12 });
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
      selectMs = Math.round(performance.now() - tSel);
      if (captureShots) {
        await page.waitForTimeout(400);
        await page.screenshot({ path: path.join(screenshotDir, `${label}-selected.png`) });
      }
      const brBtn = page.locator('button:has-text("Blast Radius")');
      if (await brBtn.count()) {
        const tImp = performance.now();
        await brBtn.click();
        await painted();
        impactMs = Math.round(performance.now() - tImp);
        if (captureShots) {
          await page.screenshot({ path: path.join(screenshotDir, `${label}-impact.png`) });
        }
      }
    }

    if (captureShots) {
      // Light theme screenshot
      await page.locator('button[title="Toggle theme"]').click();
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(screenshotDir, `${label}-light.png`) });
    }

    const heapMB = await page.evaluate(() => {
      const m = (performance).memory;
      return m ? Math.round(m.usedJSHeapSize / 1024 / 1024) : null;
    });

    console.log(JSON.stringify({
      label,
      nodes: graph.nodes.length,
      edges: graph.edges.length,
      canvasMs,
      readyMs,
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
  for (const size of [1000, 5000, 10000, 25000, 50000]) {
    await benchmarkGraph(`synth-${size}`, buildSyntheticGraph(size), size === 5000);
  }

  // Optional real repo rendering benchmarks (NestJS / Django)
  const realRepos = (process.env.WEAVEX_RENDER_REPOS ?? '').split(',').map(s => s.trim()).filter(Boolean);
  for (const repo of realRepos) {
    if (!existsSync(repo)) continue;
    const raw = execFileSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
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
