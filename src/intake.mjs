import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { LruCache } from './cache.mjs';

export const SOURCE_EXTENSIONS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.py',
  '.go', '.java', '.rs', '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.hh',
]);

export const EXTRA_EXTENSIONS = new Set([
  '.prisma', '.sql', '.graphql', '.gql', '.md', '.yml', '.yaml', '.toml', '.tf',
]);

export const SAFE_BASENAMES = new Set([
  'package.json', 'tsconfig.json', 'jsconfig.json', 'pyproject.toml',
  'pnpm-workspace.yaml', 'requirements.txt', 'Dockerfile', 'Makefile', 'Containerfile',
  'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml',
  'go.mod', 'Cargo.toml',
]);

// Process, deployment and workspace definitions that describe how a repository is
// built and run. Only commands, ports and paths are ever derived from them.
export const DEFINITION_BASENAMES = new Set([
  'Procfile', 'vercel.json', 'now.json', 'netlify.toml', 'fly.toml', 'render.yaml',
  'railway.json', 'railway.toml', 'app.yaml', 'serverless.yml', 'serverless.yaml',
  'turbo.json', 'nx.json', 'lerna.json', 'rush.json',
]);

export const SKIP_DIRS = new Set([
  '.git', '.weavex', 'node_modules', 'vendor', 'dist', 'build', 'coverage',
  '.next', '.turbo', '.output', 'out', 'generated', '__generated__',
  '__pycache__', '.venv', 'venv', '.pytest_cache', '.mypy_cache',
]);

export const MAX_EXTRA_BYTES = 512 * 1024;

// Sensitive files that must NEVER be read during worktree or historical intake.
// Note: ordinary source files (e.g. `src/lib/credentials.ts`) ARE allowed so their
// structural/call graph is preserved; `.env*` files (except `.env.example`/`.env.sample`),
// private keys, certs, service-account JSONs, and secret config files are excluded.
const ENV_VARIANT_RE = /^\.env(?:rc)?(?:\.|$)/i;
const ENV_SAFE_SAMPLE_RE = /^\.env\.(?:example|sample|template)$/i;
const SECRET_DATA_RE = new RegExp([
  '\\.(?:pem|key|p12|pfx|crt|cer|der|jks|keystore|truststore|sqlite\\w*|db|weavex|tfvars|secret|secrets)$',
  '^id_(?:rsa|dsa|ecdsa|ed25519)(?:\\.pub)?$',
  '^(?:npmrc|pypirc|netrc|\\.(?:npmrc|pypirc|netrc|dockercfg))$',
  '^.*(?:service[-_]?account|firebase[-_]?adminsdk).*\\.json$',
  '^(?:credentials|secrets|auth|tokens)(?:\\.[a-z0-9_-]+)?\\.(?:json|ya?ml|toml|ini|conf)$',
  '^secrets?\\.(?:ya?ml|json|toml|ini)$',
].join('|'), 'i');

const GENERATED_NAMES_RE = /(?:\.min\.[^.]+|\.generated\.[^.]+|\.g\.[^.]+|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;

/** Parse optional `.weavexignore` patterns from repository root. */
export function loadIgnoreRules(root) {
  const ignoreFile = path.join(path.resolve(root), '.weavexignore');
  if (!existsSync(ignoreFile)) return [];
  try {
    return readFileSync(ignoreFile, 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('#'))
      .map(pattern => {
        const clean = pattern.replace(/^\//, '');
        const regexStr = '^' + clean
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*\*/g, '.*')
          .replace(/\*/g, '[^/]*')
          .replace(/\?/g, '[^/]') + '(?:$|/)';
        return new RegExp(regexStr);
      });
  } catch {
    return [];
  }
}

/**
 * Unified repository file selection policy shared across worktree sync,
 * live watch, initial indexing, and historical Git tree snapshots.
 */
export function isEligibleFile(relPath, extraIgnoreRules = []) {
  const clean = String(relPath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean || clean.startsWith('/') || clean.split('/').includes('..')) return false;

  const parts = clean.split('/');
  if (parts.some(part => SKIP_DIRS.has(part) || part.startsWith('.weavex'))) return false;

  const base = parts.at(-1);

  // Exclude all .env* and .envrc* variants (even `.envrc.ts` or `.env.local.js`)
  // while permitting `.env.example` / `.env.sample` / `.env.template` for key names only.
  if (ENV_VARIANT_RE.test(base) && !ENV_SAFE_SAMPLE_RE.test(base)) return false;

  // Exclude private keys, certs, DBs, credential/secret data files
  if (SECRET_DATA_RE.test(base)) return false;

  // Exclude generated bundles and lockfiles
  if (GENERATED_NAMES_RE.test(base)) return false;

  // Apply project-level .weavexignore rules if configured
  if (extraIgnoreRules.some(re => re.test(clean))) return false;

  if (ENV_SAFE_SAMPLE_RE.test(base)) return true;
  if (
    SAFE_BASENAMES.has(base) ||
    DEFINITION_BASENAMES.has(base) ||
    /^requirements[-_].+\.txt$/i.test(base) ||
    /^Dockerfile\./i.test(base) ||
    /\.Dockerfile$/i.test(base) ||
    /^tsconfig\..+\.json$/i.test(base)
  ) {
    return true;
  }

  const ext = path.posix.extname(base).toLowerCase();
  if (SOURCE_EXTENSIONS.has(ext)) return true;
  if (EXTRA_EXTENSIONS.has(ext)) {
    if (ext === '.yml' || ext === '.yaml') {
      return /(?:^\.github\/workflows\/|compose|docker-compose|k8s|kubernetes|helm|deploy)/i.test(clean);
    }
    return true;
  }
  return false;
}

export function isSourceCodeFile(relPath) {
  return SOURCE_EXTENSIONS.has(path.posix.extname(String(relPath)).toLowerCase());
}

// Single-entry memo: sync() fingerprints the same cached files map repeatedly.
let fingerprintMemo = null;

export function fingerprintTree(head, files) {
  const headKey = String(head ?? 'UNBORN');
  if (fingerprintMemo && fingerprintMemo.head === headKey && fingerprintMemo.files === files) {
    return fingerprintMemo.key;
  }
  const hash = createHash('sha256');
  hash.update(headKey);
  for (const relPath of Object.keys(files).sort()) {
    hash.update('\0').update(relPath).update('\0').update(files[relPath]);
  }
  const key = hash.digest('hex');
  fingerprintMemo = { head: headKey, files, key };
  return key;
}

export function runGit(root, args, options = {}) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: options.encoding ?? 'buffer',
    maxBuffer: 128 * 1024 * 1024,
    input: options.input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/**
 * Async git for background pollers: never blocks the HTTP/event loop (ST-03).
 * Bounded by maxBuffer and a kill timeout so a wedged git cannot hang a watcher.
 */
export function runGitAsync(root, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', args, { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    const errChunks = [];
    let bytes = 0;
    let settled = false;
    const maxBuffer = 128 * 1024 * 1024;
    const finish = (fn, arg) => { if (!settled) { settled = true; clearTimeout(timer); fn(arg); } };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(reject, new Error(`git ${args[0] ?? ''} timed out`));
    }, options.timeout ?? 15000);
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBuffer) {
        try { child.kill('SIGKILL'); } catch {}
        finish(reject, new Error('git output exceeded maxBuffer'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    child.on('error', (error) => finish(reject, error));
    child.on('close', (code) => {
      if (code !== 0) {
        const error = new Error(`git ${args[0] ?? ''} exited ${code}: ${Buffer.concat(errChunks).toString('utf8').trim()}`);
        error.code = code;
        finish(reject, error);
        return;
      }
      const buf = Buffer.concat(chunks);
      finish(resolvePromise, options.encoding === 'utf8' ? buf.toString('utf8') : buf);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? undefined);
  });
}

// Stat-keyed worktree content cache (ST-03): unchanged files are never re-read.
// Bounded LRU so a long-running watcher/MCP serving many roots cannot grow unbounded.
const worktreeFileCache = new LruCache(16);

/** Evict cached intake state for a root (or all roots) when a watcher closes. */
export function clearIntakeCache(root) {
  if (root === undefined) {
    worktreeFileCache.clear();
    fingerprintMemo = null;
    return;
  }
  worktreeFileCache.delete(path.resolve(root));
  // The memo may reference the evicted root's files map; drop it conservatively.
  fingerprintMemo = null;
}

export function readEligibleWorktreeFiles(root) {
  const absRoot = path.resolve(root);
  const ignoreRules = loadIgnoreRules(absRoot);
  const raw = runGit(absRoot, ['ls-files', '-co', '--exclude-standard', '-z']);
  const paths = raw.toString('utf8')
    .split('\0')
    .filter(Boolean)
    .filter(rel => isEligibleFile(rel, ignoreRules))
    .sort();

  // Fast path: identical eligible path list + identical per-file stat fingerprints
  // (mtime, ctime, size, inode) means contents cannot have changed; reuse the map.
  const pathsKey = paths.join('\0');
  const prior = worktreeFileCache.get(absRoot);
  const stats = new Map();
  let reusable = prior !== undefined && prior.pathsKey === pathsKey;
  for (const relPath of paths) {
    const absolute = path.resolve(absRoot, relPath);
    if (!absolute.startsWith(`${absRoot}${path.sep}`)) continue;
    try {
      const stat = lstatSync(absolute);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      if (!isSourceCodeFile(relPath) && stat.size > MAX_EXTRA_BYTES) continue;
      const signature = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
      stats.set(relPath, signature);
      if (reusable && prior.stats.get(relPath) !== signature) reusable = false;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      reusable = false;
    }
  }
  if (reusable && prior.stats.size === stats.size) return prior.files;

  const files = Object.create(null);
  for (const relPath of paths) {
    const absolute = path.resolve(absRoot, relPath);
    if (!absolute.startsWith(`${absRoot}${path.sep}`)) continue;
    try {
      const stat = lstatSync(absolute);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      if (!isSourceCodeFile(relPath) && stat.size > MAX_EXTRA_BYTES) continue;
      files[relPath] = readFileSync(absolute, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  worktreeFileCache.set(absRoot, { pathsKey, stats, files });
  return files;
}
