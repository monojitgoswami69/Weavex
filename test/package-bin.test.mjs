import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

test('package.json bin mapping is normalized and launcher is executable', (t) => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8'));

  assert.equal(pkg.name, '@monojitgoswami69/weavex');
  assert.equal(pkg.bin?.weavex, 'bin/weavex.js');
  assert.equal(lock.packages?.['']?.bin?.weavex, 'bin/weavex.js');
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('bin/weavex.js'), 'files array must include bin/weavex.js');

  const binPath = join(REPO_ROOT, 'bin', 'weavex.js');
  const binContent = readFileSync(binPath, 'utf8');
  assert.match(binContent, /^#!\/usr\/bin\/env node\r?\n/);
  if (process.platform !== 'win32') {
    const mode = statSync(binPath).mode;
    assert.ok((mode & 0o111) !== 0, 'bin/weavex.js must have executable permission bits');
  }

  // Verify npm pkg fix makes zero changes to package.json (no publish auto-corrections)
  const tmp = mkdtempSync(join(tmpdir(), 'weavex-pkg-fix-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(join(tmp, 'bin'), { recursive: true });
  cpSync(join(REPO_ROOT, 'package.json'), join(tmp, 'package.json'));
  cpSync(binPath, join(tmp, 'bin', 'weavex.js'));
  cpSync(join(REPO_ROOT, 'README.md'), join(tmp, 'README.md'));
  const before = readFileSync(join(tmp, 'package.json'), 'utf8');
  execFileSync('npm', ['pkg', 'fix'], { cwd: tmp, encoding: 'utf8' });
  const after = readFileSync(join(tmp, 'package.json'), 'utf8');
  assert.equal(after, before, 'npm pkg fix must not alter package.json');
});

test('npm pack dry-run includes bin/weavex.js and excludes landing-page and local state', () => {
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: REPO_ROOT, encoding: 'utf8' });
  const [packInfo] = JSON.parse(raw);
  const paths = new Set(packInfo.files.map((f) => f.path));

  assert.ok(paths.has('package.json'));
  assert.ok(paths.has('bin/weavex.js'));
  assert.ok(paths.has('src/cli.mjs'));
  assert.ok(paths.has('explorer/dist/index.html'));

  const binEntry = packInfo.files.find((f) => f.path === 'bin/weavex.js');
  if (process.platform !== 'win32') {
    assert.ok((binEntry.mode & 0o111) !== 0, 'packed bin/weavex.js must retain executable mode');
  }

  for (const p of paths) {
    assert.ok(!p.startsWith('landing-page/'), `unexpected landing-page file in tarball: ${p}`);
    assert.ok(!p.startsWith('.weavex/'), `unexpected .weavex state in tarball: ${p}`);
    assert.ok(!p.startsWith('test/'), `unexpected test file in tarball: ${p}`);
    assert.ok(!p.startsWith('benchmarks/'), `unexpected benchmarks file in tarball: ${p}`);
    assert.ok(!p.startsWith('explorer/src/'), `unexpected explorer/src file in tarball: ${p}`);
    assert.ok(!/\.env($|\.)/i.test(p), `unexpected env file in tarball: ${p}`);
  }
});
