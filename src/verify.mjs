/**
 * The closed verify loop: after an edit, run the deterministic gate + the exact
 * affected tests and return a verdict with proof. This is the agentic
 * "edit -> verify -> proof" workflow — a deterministic verifier an agent (or a
 * developer) can call before claiming a change is safe.
 *
 * Tests are only executed when `runTests` is explicitly true; by default we
 * identify the affected tests and run the breaking-change gate, which is fast and
 * never destructive.
 */
import { spawn } from 'node:child_process';
import { analyzeChangeReport } from './change-intelligence.mjs';

const BREAKING_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM'];

function runCommand(root, command, timeoutMs) {
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(command, { cwd: root, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolvePromise(result); } };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ exitCode: null, timedOut: true, output: (stdout + stderr).slice(-2000) });
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); if (stdout.length > 200000) stdout = stdout.slice(-200000); });
    child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 200000) stderr = stderr.slice(-200000); });
    child.on('error', (e) => finish({ exitCode: null, error: String(e.message), output: (stdout + stderr).slice(-2000) }));
    child.on('close', (code) => finish({ exitCode: code, timedOut: false, output: (stdout + stderr).slice(-2000) }));
  });
}

export async function verifyChange({
  root,
  store = null,
  base = 'HEAD',
  target = 'WORKTREE',
  runTests = false,
  testTimeoutMs = 120000,
  maxTestCommands = 10,
} = {}) {
  const report = await analyzeChangeReport({ root, store, base, target });
  const findings = report.findings ?? [];
  const breaking = findings.filter(f => BREAKING_SEVERITIES.includes(f.severity));
  const affected = report.affectedTests ?? { tests: [], commands: [] };
  const affectedTests = affected.tests ?? [];
  const commands = affected.commands ?? [];

  let testResults = null;
  if (runTests && commands.length) {
    testResults = [];
    for (const command of commands.slice(0, maxTestCommands)) {
      const cmd = typeof command === 'string' ? command : (command.command ?? command.run ?? String(command));
      testResults.push({ command: cmd, ...(await runCommand(root, cmd, testTimeoutMs)) });
    }
  }
  const testsFailed = Boolean(testResults?.some(r => r.exitCode !== 0));
  const testsPassed = Boolean(testResults?.length) && !testsFailed;

  let verdict;
  if (breaking.length) verdict = 'fail';
  else if (testsFailed) verdict = 'fail';
  else if (testsPassed || affectedTests.length === 0) verdict = 'pass';
  else verdict = 'warn'; // no breaking changes, but affected tests were not executed

  const recommendations = [];
  if (breaking.length) recommendations.push(`${breaking.length} breaking change(s) detected — fix or version the contract before committing.`);
  if (testsFailed) recommendations.push('One or more affected test commands failed — inspect the output and fix before committing.');
  if (verdict === 'warn') recommendations.push(`${affectedTests.length} affected test(s) were identified but not run — re-run with runTests=true (or --run) to confirm.`);
  if (verdict === 'pass' && !testsPassed && affectedTests.length === 0) recommendations.push('No breaking changes and no statically linked tests affected — proceed with normal review.');
  if (verdict === 'pass' && testsPassed) recommendations.push('Gate clean and affected tests passed — safe to commit.');

  return {
    base: report.base,
    target: report.target,
    verdict,
    safeToCommit: verdict === 'pass',
    reviewRequired: verdict !== 'pass',
    breakingCount: breaking.length,
    findings: breaking.slice(0, 25),
    affectedTests: {
      count: affectedTests.length,
      tests: affectedTests.slice(0, 25),
      commands,
      executed: Boolean(testResults),
    },
    testResults,
    recommendations,
  };
}