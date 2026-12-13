#!/usr/bin/env node
import { createRequire } from 'node:module';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
function findPlaywright() {
  try { return require('playwright'); } catch {}
  const npxRoot = path.join(process.env.HOME ?? '', '.npm', '_npx');
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      const candidate = path.join(npxRoot, entry, 'node_modules', 'playwright');
      if (existsSync(candidate)) return require(candidate);
    }
  }
  throw new Error('Playwright not found');
}

const args = process.argv.slice(2);
const shotIdx = args.indexOf('--screenshots-dir');
const outDir = shotIdx >= 0 && args[shotIdx + 1] ? path.resolve(args[shotIdx + 1]) : null;
if (outDir) mkdirSync(outDir, { recursive: true });

const cwd = process.cwd();
const CLI = path.join(cwd, 'src', 'cli.mjs');
const env = {
  ...process.env,
  WEAVEX_AI_URL: '',
  WEAVEX_AI_KEY: '',
  WEAVEX_AI_MODEL: '',
};

const runWeavex = (repoRoot, ...cliArgs) =>
  spawnSync(process.execPath, [CLI, ...cliArgs], { cwd: repoRoot, env, encoding: 'utf8', timeout: 30_000 });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const proc = spawn('npm', ['run', 'demo:guard', '--', '--no-open'], { cwd, env });
let stdoutLog = '';
let stderrLog = '';
proc.stdout.setEncoding('utf8');
proc.stderr.setEncoding('utf8');
proc.stdout.on('data', (d) => { stdoutLog += d; });
proc.stderr.on('data', (d) => { stderrLog += d; });

const until = async (needle, timeoutMs = 30_000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (stdoutLog.includes(needle)) return;
    if (proc.exitCode !== null) throw new Error(`Demo exited (${proc.exitCode}) before "${needle}".\n${stdoutLog}\n${stderrLog}`);
    await wait(50);
  }
  throw new Error(`Timed out waiting for "${needle}". Tail:\n${stdoutLog.slice(-600)}`);
};

const stageReport = {};
let browser;
let demoRoot;

try {
  // Stage A — Startup & Baseline
  await until('Press Enter to introduce');
  demoRoot = stdoutLog.match(/initialized at ([^\n]+)/)?.[1]?.trim();
  const url = stdoutLog.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(demoRoot && url, 'demo:guard must emit initialized repo path and Explorer URL');

  const binWrapDir = path.join(demoRoot, '.weavex-test-bin');
  mkdirSync(binWrapDir, { recursive: true });
  writeFileSync(path.join(binWrapDir, 'weavex'), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
  const hookEnv = { ...env, PATH: `${binWrapDir}:${process.env.PATH}` };

  const baselineTests = spawnSync(process.execPath, ['--test', 'tests/profile.test.mjs', 'tests/users.test.mjs'], {
    cwd: demoRoot, env, encoding: 'utf8',
  });
  assert.equal(baselineTests.status, 0, `baseline tests failed:\n${baselineTests.stdout}\n${baselineTests.stderr}`);

  const { chromium } = findPlaywright();
  const exePath = existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : undefined;
  browser = await chromium.launch({
    headless: true,
    ...(exePath ? { executablePath: exePath } : {}),
    args: ['--enable-unsafe-swiftshader'],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const browserErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') browserErrors.push(m.text()); });
  page.on('pageerror', (e) => browserErrors.push(e.message));

  await page.goto(url, { waitUntil: 'networkidle' });
  await page.locator('canvas').first().waitFor();
  await wait(500);
  const initialHealth = await page.request.get(`${url}/api/health`).then((r) => r.json());
  const initialChanges = await page.request.get(`${url}/api/changes`).then((r) => r.json());
  assert.ok((initialHealth.sync?.nodeCount ?? 0) > 5);
  assert.equal(initialChanges.summary.breakingChanges, 0);
  assert.equal(await page.locator('[aria-label="Live Change Radar"]').count(), 0);
  if (outDir) await page.screenshot({ path: path.join(outDir, '01-baseline.png') });
  stageReport.A_startup = { ok: true, baselineTestsExit: baselineTests.status, nodeCount: initialHealth.sync.nodeCount };

  // Stage B — Introduce Breaking Change via actual Enter key
  proc.stdin.write('\n');
  await until('Press Enter to stage backend');
  const criticalCard = page.locator('[aria-label="Live Change Radar"] .radar-group', { hasText: /CRITICAL/i }).first();
  await criticalCard.waitFor({ timeout: 10_000 });

  const breakingChangesApi = await page.request.get(`${url}/api/changes`).then((r) => r.json());
  assert.equal(breakingChangesApi.summary.breakingChanges, 1);
  const brkFinding = breakingChangesApi.findings.find((f) => f.severity === 'CRITICAL');
  assert.ok(brkFinding);
  const consumerFiles = (brkFinding.consumers ?? []).map((c) => c.file).sort();
  assert.ok(consumerFiles.some((f) => f.includes('ProfilePage.tsx')));
  assert.ok(consumerFiles.some((f) => f.includes('UserCard.tsx')));
  assert.ok(consumerFiles.some((f) => f.includes('AccountSettings.tsx')));

  const breakingTests = spawnSync(process.execPath, ['--test', 'tests/profile.test.mjs', 'tests/users.test.mjs'], {
    cwd: demoRoot, env, encoding: 'utf8',
  });
  assert.notEqual(breakingTests.status, 0, 'suggested tests must fail when API breaks');
  if (outDir) await page.screenshot({ path: path.join(outDir, '02-breaking-radar.png') });
  stageReport.B_breaking = { ok: true, breakingTestsExit: breakingTests.status, consumers: consumerFiles };

  // Stage C — Impact Visualization & Suggested Tests
  await page.locator('[aria-label="Live Change Radar"] button', { hasText: /Show suggested tests/i }).click();
  await page.locator('[aria-label="Live Change Radar"] .radar-tests').waitFor();
  await criticalCard.getByText('View impact').first().click();
  await wait(450);
  if (outDir) await page.screenshot({ path: path.join(outDir, '03-impact.png') });
  stageReport.C_impact = { ok: true };

  // Stage D — Browser Assistant & Terminal Ask Parity
  const assistantRespPromise = page.waitForResponse((r) => r.url().includes('/api/assistant'));
  await criticalCard.getByText(/Explain (?:with AI|finding)/i).first().click();
  const assistantHttp = await assistantRespPromise;
  const browserAiJson = await assistantHttp.json();
  assert.match(browserAiJson.answer, /username/i);
  assert.match(browserAiJson.answer, /ProfilePage\.tsx/i);
  assert.match(browserAiJson.answer, /UserCard\.tsx/i);
  assert.match(browserAiJson.answer, /AccountSettings\.tsx/i);
  await page.locator('.assistant-drawer .chat-turn.assistant').first().waitFor({ timeout: 10_000 });
  const citCount = await page.locator('.assistant-drawer .citation').count();
  if (citCount > 0) {
    await page.locator('.assistant-drawer .citation').first().click();
    await wait(250);
  }
  if (outDir) await page.screenshot({ path: path.join(outDir, '04-explain-ai.png') });

  const cliAskRes = runWeavex(demoRoot, 'ask', 'What did I just break?');
  assert.equal(cliAskRes.status, 0);
  assert.match(cliAskRes.stdout, /username/i);
  assert.match(cliAskRes.stdout, /ProfilePage\.tsx/i);
  assert.match(cliAskRes.stdout, /UserCard\.tsx/i);
  assert.match(cliAskRes.stdout, /AccountSettings\.tsx/i);
  stageReport.D_assistant = { ok: true, browserMode: browserAiJson.mode, parityVerified: true };

  // Stage E & F — Stage breaking changes, strict check fails, commit rejected, staging isolation verified
  proc.stdin.write('\n');
  await until('Press Enter to repair all');

  const stagedStrictBefore = runWeavex(demoRoot, 'check', '--staged', '--strict', demoRoot);
  assert.equal(stagedStrictBefore.status, 1, 'check --staged --strict must return exit 1');
  const stagedTests = JSON.parse(runWeavex(demoRoot, 'test', '--affected', '--staged', '--json', demoRoot).stdout);
  assert.ok(stagedTests.totalFiles >= 2);

  // Genuine rejected commit via strict pre-commit hook!
  const badCommit = spawnSync(
    'git',
    ['-c', 'user.name=Flagship', '-c', 'user.email=f@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-m', 'refactor user response'],
    { cwd: demoRoot, env: hookEnv, encoding: 'utf8' },
  );
  assert.notEqual(badCommit.status, 0, 'strict Git Guard must reject breaking commit');

  // Stage G — Repair & stage via Enter key -> warning clears without browser reload
  proc.stdin.write('\n');
  await until('Press Enter to exit demo');
  await page.locator('[aria-label="Live Change Radar"]').waitFor({ state: 'hidden', timeout: 10_000 }).catch(async () => {
    // Even if panel stays visible with non-breaking changes, CRITICAL group MUST disappear!
    await criticalCard.waitFor({ state: 'hidden', timeout: 10_000 });
  });
  assert.equal(await page.locator('.radar-pill.breaking').count(), 0);

  const worktreeAfter = runWeavex(demoRoot, 'check', '--strict', demoRoot);
  const stagedAfter = runWeavex(demoRoot, 'check', '--staged', '--strict', demoRoot);
  assert.equal(worktreeAfter.status, 0, `expected worktree check exit 0:\n${worktreeAfter.stdout}`);
  assert.equal(stagedAfter.status, 0, `expected staged check exit 0:\n${stagedAfter.stdout}`);

  const repairedAsk = runWeavex(demoRoot, 'ask', 'Is the username incompatibility resolved?');
  assert.equal(repairedAsk.status, 0);
  assert.match(repairedAsk.stdout, /Detected 0 breaking change\(s\)/i);

  const repairedTests = spawnSync(process.execPath, ['--test', 'tests/profile.test.mjs', 'tests/users.test.mjs'], {
    cwd: demoRoot, env, encoding: 'utf8',
  });
  assert.equal(repairedTests.status, 0, `repaired tests must pass:\n${repairedTests.stdout}\n${repairedTests.stderr}`);
  if (outDir) await page.screenshot({ path: path.join(outDir, '05-repaired.png') });
  stageReport.E_G_repair = {
    ok: true,
    rejectedBreakingCommit: true,
    worktreeExitAfter: worktreeAfter.status,
    stagedExitAfter: stagedAfter.status,
    repairedTestsExit: repairedTests.status,
  };

  // Stage H — Genuine repaired commit succeeds & HEAD advances
  const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: demoRoot, encoding: 'utf8' }).trim();
  const goodCommit = spawnSync(
    'git',
    ['-c', 'user.name=Flagship', '-c', 'user.email=f@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-m', 'migrate user response and consumers'],
    { cwd: demoRoot, env: hookEnv, encoding: 'utf8' },
  );
  assert.equal(goodCommit.status, 0, `repaired commit failed:\n${goodCommit.stderr}`);
  const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: demoRoot, encoding: 'utf8' }).trim();
  assert.notEqual(headAfter, headBefore);
  const gitStatus = execFileSync('git', ['status', '--porcelain'], { cwd: demoRoot, encoding: 'utf8' })
    .split('\n')
    .filter((l) => l && !l.includes('.weavex-test-bin'));
  assert.equal(gitStatus.length, 0, `expected clean working tree after commit, got: ${gitStatus.join(', ')}`);
  stageReport.H_commit = { ok: true, headBefore: headBefore.slice(0, 7), headAfter: headAfter.slice(0, 7) };

  // Stage I — Time Machine revision browsing & Return to Live
  await page.locator('button[aria-label="Time Machine"]').click();
  await page.locator('[aria-label="Weavex Time Machine"]').waitFor();
  await page.locator('[title="Previous revision"]').click();
  await page.getByText('Return to Live').first().waitFor();
  if (outDir) await page.screenshot({ path: path.join(outDir, '06-time-machine.png') });
  await page.getByText('Return to Live').first().click();
  await wait(450);
  if (outDir) await page.screenshot({ path: path.join(outDir, '07-live.png') });

  assert.equal(browserErrors.length, 0, `unexpected browser errors: ${browserErrors.join(' | ')}`);
  stageReport.I_timeMachine = { ok: true, browserErrors: 0 };

  // Remove our helper test bin dir before exiting demo
  rmSync(binWrapDir, { recursive: true, force: true });
  proc.stdin.write('\n');
  await new Promise((res) => proc.once('exit', res));
  stageReport.J_cleanup = { ok: true, demoExitCode: proc.exitCode };

  console.log(JSON.stringify({ ok: true, stages: stageReport }, null, 2));
} catch (err) {
  if (outDir && browser?.contexts()?.[0]?.pages()?.[0]) {
    try { await browser.contexts()[0].pages()[0].screenshot({ path: path.join(outDir, 'error.png') }); } catch {}
  }
  throw err;
} finally {
  await browser?.close();
  if (proc.exitCode === null) {
    try { proc.stdin.write('\n'); } catch {}
    try { proc.kill('SIGTERM'); } catch {}
  }
}
