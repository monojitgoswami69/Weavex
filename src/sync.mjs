import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, watch as watchFs } from 'node:fs';
import path from 'node:path';

const cached = new Map();
const SOURCE_EXTENSIONS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.py',
]);
const EXTRA_EXTENSIONS = new Set([
  '.prisma', '.sql', '.graphql', '.gql', '.md', '.yml', '.yaml', '.toml', '.tf',
]);
const SAFE_BASENAMES = new Set([
  'package.json', 'tsconfig.json', 'jsconfig.json', 'pyproject.toml',
  'pnpm-workspace.yaml', 'requirements.txt', 'Dockerfile', 'Makefile',
  'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml',
]);
const SECRET_PATTERNS = /(?:^\.env(?:\.|$)|\.(?:pem|key|p12|pfx|crt|cer|der|jks|sqlite\w*|db|weavex)$|^id_(?:rsa|dsa|ecdsa|ed25519)|^credentials.*\.json$|^secrets.*\.json$|\.npmrc$|\.pypirc$)/i;
const SKIP_DIRS = new Set([
  '.git', '.weavex', 'node_modules', 'vendor', 'dist', 'build', 'coverage',
  '.next', '.turbo', '.output', 'out', 'generated', '__generated__',
  '__pycache__', '.venv', 'venv', '.pytest_cache', '.mypy_cache',
]);
const GENERATED_NAMES = /(?:\.min\.[^.]+|\.generated\.[^.]+|\.g\.[^.]+|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;
const MAX_EXTRA_BYTES = 512 * 1024;

function git(root, args, options = {}) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: options.encoding ?? 'buffer',
    maxBuffer: 128 * 1024 * 1024,
    input: options.input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function headRevision(root) {
  try {
    return git(root, ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'UNBORN';
  }
}

function statusSignature(root) {
  try {
    const raw = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    return raw.toString('utf8').split('\0').filter(Boolean).filter((record) => {
      const relPath = record.slice(3);
      return !relPath.split('/').some((part) => part === '.weavex' || part.startsWith('.weavex'));
    }).join('\0');
  } catch {
    return '';
  }
}

function ignoredWatchPath(filename) {
  if (!filename) return false;
  const value = filename.toString();
  return value.split(/[\\/]/).some((part) => part === '.git' || part === '.weavex' || part.startsWith('.weavex'));
}

function isSource(relPath) {
  const parts = relPath.split('/');
  if (parts.some((part) => SKIP_DIRS.has(part) || part.startsWith('.weavex'))) return false;
  const base = parts.at(-1);
  // Strict privacy guard: never read .env files, keys, credentials, or lockfiles.
  if (SECRET_PATTERNS.test(base)) return false;
  if (GENERATED_NAMES.test(base)) return false;
  if (SAFE_BASENAMES.has(base) || /^requirements[-_].+\.txt$/i.test(base) || /^Dockerfile\./i.test(base) || /^tsconfig\..+\.json$/i.test(base)) return true;
  const ext = path.posix.extname(base).toLowerCase();
  if (SOURCE_EXTENSIONS.has(ext)) return true;
  if (EXTRA_EXTENSIONS.has(ext)) {
    // Include CI workflows, k8s/compose YAML, Prisma, SQL, GraphQL, Terraform, and project docs
    if (ext === '.yml' || ext === '.yaml') {
      return /(?:^\.github\/workflows\/|compose|docker-compose|k8s|kubernetes|helm|deploy)/i.test(relPath);
    }
    return true;
  }
  return false;
}

function candidates(root) {
  const raw = git(root, ['ls-files', '-co', '--exclude-standard', '-z']);
  return raw.toString('utf8').split('\0').filter(Boolean).filter(isSource).sort();
}

function readWorkingFiles(root) {
  const files = Object.create(null);
  for (const relPath of candidates(root)) {
    const absolute = path.resolve(root, relPath);
    if (!absolute.startsWith(`${path.resolve(root)}${path.sep}`)) continue;
    try {
      const stat = lstatSync(absolute);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const ext = path.posix.extname(relPath).toLowerCase();
      if (!SOURCE_EXTENSIONS.has(ext) && stat.size > MAX_EXTRA_BYTES) continue;
      files[relPath] = readFileSync(absolute, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  return files;
}

function fingerprint(head, files) {
  const hash = createHash('sha256');
  hash.update(head);
  for (const relPath of Object.keys(files).sort()) {
    hash.update('\0').update(relPath).update('\0').update(files[relPath]);
  }
  return hash.digest('hex');
}

function loadPrevious(store, revision) {
  try {
    return store.load(revision);
  } catch {
    return undefined;
  }
}

/** Analyze the current tracked and non-ignored untracked worktree. */
export async function sync(root, store, analyze, onStructure) {
  const absRoot = path.resolve(root);
  const head = headRevision(absRoot);
  const files = readWorkingFiles(absRoot);
  const key = fingerprint(head, files);
  const prior = cached.get(absRoot);
  if (prior?.key === key) return prior.graph;
  const graph = await analyze(files, prior?.graph ?? store.load('WORKTREE'), onStructure);
  store.save('WORKTREE', graph);
  cached.set(absRoot, { key, graph });
  return graph;
}

function treeFiles(root, revision) {
  const raw = git(root, ['ls-tree', '-r', '-z', '--full-tree', revision]);
  const entries = [];
  for (const record of raw.toString('utf8').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, objectId] = record.slice(0, tab).split(' ');
    const relPath = record.slice(tab + 1);
    if (type === 'blob' && mode !== '120000' && isSource(relPath)) entries.push([relPath, objectId]);
  }
  const contents = entries.length
    ? git(root, ['cat-file', '--batch'], { input: Buffer.from(`${entries.map(([, oid]) => oid).join('\n')}\n`) })
    : Buffer.alloc(0);
  const files = Object.create(null);
  let offset = 0;
  for (const [relPath] of entries) {
    const headerEnd = contents.indexOf(10, offset);
    if (headerEnd < 0) throw new Error('Invalid git cat-file batch response');
    const header = contents.toString('ascii', offset, headerEnd).split(' ');
    const size = Number(header[2]);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid git cat-file object size');
    const start = headerEnd + 1;
    files[relPath] = contents.toString('utf8', start, start + size);
    offset = start + size + 1;
  }
  return files;
}

/** Watch the worktree and HEAD. Changes are debounced and idle snapshots are skipped. */
export async function watch(root, store, analyze, onUpdate) {
  const absRoot = path.resolve(root);
  let closed = false;
  let running;
  let pending = false;
  let timer;
  const notify = (graph) => {
    if (!closed) onUpdate(graph);
  };
  const refresh = () => {
    if (closed) return;
    if (running) {
      pending = true;
      return;
    }
    const before = cached.get(absRoot)?.key;
    running = sync(absRoot, store, analyze, notify)
      .then(graph => {
        if (cached.get(absRoot)?.key !== before) notify(graph);
      })
      .catch(error => console.error('weavex: refresh failed:', error.message))
      .finally(() => {
        running = undefined;
        if (pending && !closed) {
          pending = false;
          refresh();
        }
      });
  };
  notify(await sync(absRoot, store, analyze, notify));
  const schedule = (filename) => {
    if (closed || ignoredWatchPath(filename)) return;
    clearTimeout(timer);
    timer = setTimeout(refresh, 80);
  };
  let fsWatcher;
  try {
    fsWatcher = watchFs(absRoot, { recursive: true }, (_event, filename) => schedule(filename));
    fsWatcher.on('error', () => {});
  } catch {
    try {
      fsWatcher = watchFs(absRoot, (_event, filename) => schedule(filename));
      fsWatcher.on('error', () => {});
    } catch {
      fsWatcher = undefined;
    }
  }
  let observed = `${headRevision(absRoot)}\0${statusSignature(absRoot)}`;
  // Git status and refs are polled cheaply; a slower full scan catches missed FS events.
  const gitPoller = setInterval(() => {
    const next = `${headRevision(absRoot)}\0${statusSignature(absRoot)}`;
    if (next !== observed) {
      observed = next;
      schedule();
    }
  }, 1000);
  const fallbackPoller = setInterval(schedule, 5000);
  return () => {
    closed = true;
    clearTimeout(timer);
    clearInterval(gitPoller);
    clearInterval(fallbackPoller);
    fsWatcher?.close();
    return running;
  };
}

/** Save analyzed snapshots for the newest commits and return their revision IDs. */
export async function history(root, store, analyze, limit = 20) {
  const absRoot = path.resolve(root);
  const count = Math.max(0, Math.floor(Number(limit) || 0));
  if (!count) return [];
  let revisions;
  try {
    revisions = git(absRoot, ['log', `-${count}`, '--format=%H'], { encoding: 'utf8' })
      .split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
  } catch {
    return [];
  }
  let existing = new Set();
  try {
    existing = new Set(store.list());
  } catch {
    // A store without list support simply rebuilds requested snapshots.
  }
  let previous;
  for (const revision of revisions.slice().reverse()) {
    let graph = existing.has(revision) ? loadPrevious(store, revision) : undefined;
    if (!graph || graph.pipelineVersion !== analyze.pipelineVersion) {
      graph = await analyze(treeFiles(absRoot, revision), previous);
      store.save(revision, graph);
    }
    previous = graph;
  }
  return revisions;
}
