import { builtinModules } from 'node:module';
import path from 'node:path';
import { makeEvidence, PROVENANCE } from '../schema.mjs';
import { programFor } from '../typescript.mjs';

const DETECTOR = 'workspace';

const NODE_BUILTINS = new Set(builtinModules.map(m => m.replace(/^node:/, '')));

// Common Python 3 stdlib top-level modules (avoid flagging stdlib imports as external packages).
const PYTHON_STDLIB = new Set([
  '__future__', '_thread', 'abc', 'aifc', 'argparse', 'array', 'ast', 'asynchat', 'asyncio',
  'asyncore', 'atexit', 'audioop', 'base64', 'bdb', 'binascii', 'binhex', 'bisect', 'builtins',
  'bz2', 'calendar', 'cgi', 'cgitb', 'chunk', 'cmath', 'cmd', 'code', 'codecs', 'codeop',
  'collections', 'colorsys', 'compileall', 'concurrent', 'configparser', 'contextlib',
  'contextvars', 'copy', 'copyreg', 'cProfile', 'crypt', 'csv', 'ctypes', 'curses',
  'dataclasses', 'datetime', 'dbm', 'decimal', 'difflib', 'dis', 'distutils', 'doctest',
  'email', 'encodings', 'enum', 'errno', 'faulthandler', 'fcntl', 'filecmp', 'fileinput',
  'fnmatch', 'fractions', 'ftplib', 'functools', 'gc', 'getopt', 'getpass', 'gettext', 'glob',
  'graphlib', 'grp', 'gzip', 'hashlib', 'heapq', 'hmac', 'html', 'http', 'imaplib', 'imghdr',
  'imp', 'importlib', 'inspect', 'io', 'ipaddress', 'itertools', 'json', 'keyword', 'lib2to3',
  'linecache', 'locale', 'logging', 'lzma', 'mailbox', 'mailcap', 'marshal', 'math',
  'mimetypes', 'mmap', 'modulefinder', 'multiprocessing', 'netrc', 'nis', 'nntplib', 'numbers',
  'operator', 'optparse', 'os', 'ossaudiodev', 'pathlib', 'pdb', 'pickle', 'pickletools',
  'pipes', 'pkgutil', 'platform', 'plistlib', 'poplib', 'posix', 'posixpath', 'pprint',
  'profile', 'pstats', 'pty', 'pwd', 'py_compile', 'pyclbr', 'pydoc', 'queue', 'quopri',
  'random', 're', 'readline', 'reprlib', 'resource', 'rlcompleter', 'runpy', 'sched',
  'secrets', 'select', 'selectors', 'shelve', 'shlex', 'shutil', 'signal', 'site', 'smtpd',
  'smtplib', 'sndhdr', 'socket', 'socketserver', 'spwd', 'sqlite3', 'ssl', 'stat',
  'statistics', 'string', 'stringprep', 'struct', 'subprocess', 'sunau', 'symtable', 'sys',
  'sysconfig', 'syslog', 'tabnanny', 'tarfile', 'telnetlib', 'tempfile', 'termios', 'test',
  'textwrap', 'threading', 'time', 'timeit', 'tkinter', 'token', 'tokenize', 'tomllib',
  'trace', 'traceback', 'tracemalloc', 'tty', 'turtle', 'turtledove', 'types', 'typing',
  'typing_extensions', 'unicodedata', 'unittest', 'urllib', 'uu', 'uuid', 'venv', 'warnings',
  'wave', 'weakref', 'webbrowser', 'winreg', 'winsound', 'wsgiref', 'xdrlib', 'xml',
  'xmlrpc', 'zipapp', 'zipfile', 'zipimport', 'zlib', 'zoneinfo',
]);

// Map common Python import names to canonical PyPI package names.
const PY_IMPORT_ALIASES = new Map([
  ['pil', 'pillow'],
  ['cv2', 'opencv-python'],
  ['sklearn', 'scikit-learn'],
  ['yaml', 'pyyaml'],
  ['bs4', 'beautifulsoup4'],
  ['dotenv', 'python-dotenv'],
  ['dateutil', 'python-dateutil'],
  ['jose', 'python-jose'],
  ['jwt', 'pyjwt'],
  ['psycopg2', 'psycopg2-binary'],
  ['attr', 'attrs'],
  ['crypto', 'pycryptodome'],
  ['multipart', 'python-multipart'],
  ['serial', 'pyserial'],
  ['wx', 'wxpython'],
  ['dns', 'dnspython'],
  ['magic', 'python-magic'],
  ['git', 'gitpython'],
  ['usb', 'pyusb'],
  ['OpenSSL', 'pyopenssl'],
  ['openssl', 'pyopenssl'],
]);

const DEP_SECTIONS = [
  ['dependencies', 'prod'],
  ['devDependencies', 'dev'],
  ['optionalDependencies', 'optional'],
  ['peerDependencies', 'peer'],
];

const SOURCE_EXT_RE = /\.(js|jsx|mjs|cjs|ts|tsx|mts|cts|py)$/i;
const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const WELL_KNOWN_ENTRIES = /^(?:(?:[^/]+\/)*(?:src\/)?(?:index|main|server)\.(?:ts|tsx|js|jsx|mjs|cjs)|(?:[^/]+\/)*(?:app|main|manage|wsgi|asgi)\.py)$/i;
const SERVICE_DIR_RE = /^(?:apps|services)\/[^/]+$/;
const SERVER_ENTRY_RE = /^(?:server|app|main)\.(?:ts|js|mjs|cjs|py)$/i;
const NEXT_CONFIG_RE = /^next\.config\.(?:js|mjs|cjs|ts)$/i;
const SUBSYSTEM_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '__pycache__', '.next', '.turbo', 'out']);
const MAX_SUBSYSTEMS = 40;
const MIN_SUBSYSTEM_FILES = 2;

const cleanPath = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
const dirOf = (p) => {
  const d = path.posix.dirname(p);
  return d === '.' ? '' : d;
};
const baseOf = (p) => path.posix.basename(p);
const isSourceFile = (p) => SOURCE_EXT_RE.test(p);
const joinRel = (dir, rel) => cleanPath(dir ? path.posix.join(dir, rel) : rel);

function parseJsonSafe(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parsePnpmWorkspaceYaml(text) {
  const patterns = [];
  let inPackages = false;
  let baseIndent = -1;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const stripped = rawLine.replace(/#.*$/, '');
    if (!stripped.trim()) continue;
    const indent = rawLine.search(/\S/);
    if (/^packages\s*:/.test(stripped.trim())) {
      inPackages = true;
      baseIndent = indent;
      continue;
    }
    if (inPackages) {
      if (indent <= baseIndent && !stripped.trim().startsWith('-')) {
        inPackages = false;
        continue;
      }
      const match = stripped.trim().match(/^-\s*['"]?([^'"]+?)['"]?\s*$/);
      if (match && match[1]) patterns.push(match[1].trim());
    }
  }
  return patterns;
}

function globToRegex(pattern) {
  const cleaned = cleanPath(pattern);
  const escaped = cleaned
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]+');
  return new RegExp(`^${escaped}$`);
}

function expandWorkspacePatterns(patterns, allDirs) {
  const positives = [];
  const negatives = [];
  for (const raw of patterns) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('!')) {
      negatives.push(globToRegex(trimmed.slice(1)));
    } else {
      positives.push(globToRegex(trimmed));
    }
  }
  const matched = new Set();
  for (const dir of allDirs) {
    if (!dir) continue;
    if (positives.some(re => re.test(dir)) && !negatives.some(re => re.test(dir))) {
      matched.add(dir);
    }
  }
  return [...matched].sort();
}

function normalizePyName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/[-_.]+/g, '-');
}

function parsePyDepSpec(raw) {
  const cleaned = String(raw ?? '').split('#')[0].split(';')[0].trim();
  if (!cleaned || cleaned.startsWith('-') || cleaned.startsWith('http:') || cleaned.startsWith('https:') || cleaned.startsWith('git+')) {
    return null;
  }
  const match = cleaned.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(.*)$/);
  if (!match) return null;
  const name = match[1];
  const version = match[2]?.trim() || null;
  return { name, version };
}

function parsePyprojectToml(text) {
  const result = { name: null, version: null, dependencies: [], devDependencies: [] };
  let section = '';
  let inArray = null; // 'deps' | 'devDeps' | null
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (inArray) {
      const endIdx = line.indexOf(']');
      const body = endIdx >= 0 ? line.slice(0, endIdx) : line;
      for (const m of body.matchAll(/["']([^"']+)["']/g)) {
        const spec = parsePyDepSpec(m[1]);
        if (spec) {
          if (inArray === 'devDeps') result.devDependencies.push(spec);
          else result.dependencies.push(spec);
        }
      }
      if (endIdx >= 0) inArray = null;
      continue;
    }

    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      section = secMatch[1].trim();
      continue;
    }

    if (section === 'project' || section === 'tool.poetry') {
      const nameMatch = line.match(/^name\s*=\s*["']([^"']+)["']/);
      if (nameMatch && !result.name) result.name = nameMatch[1].trim();
      const verMatch = line.match(/^version\s*=\s*["']([^"']+)["']/);
      if (verMatch && !result.version) result.version = verMatch[1].trim();
    }

    if (section === 'project' && /^dependencies\s*=\s*\[/.test(line)) {
      const after = line.slice(line.indexOf('[') + 1);
      const endIdx = after.indexOf(']');
      const body = endIdx >= 0 ? after.slice(0, endIdx) : after;
      for (const m of body.matchAll(/["']([^"']+)["']/g)) {
        const spec = parsePyDepSpec(m[1]);
        if (spec) result.dependencies.push(spec);
      }
      if (endIdx < 0) inArray = 'deps';
      continue;
    }

    if (section === 'project.optional-dependencies' || section === 'dependency-groups') {
      if (/^[A-Za-z0-9_.-]+\s*=\s*\[/.test(line)) {
        const after = line.slice(line.indexOf('[') + 1);
        const endIdx = after.indexOf(']');
        const body = endIdx >= 0 ? after.slice(0, endIdx) : after;
        for (const m of body.matchAll(/["']([^"']+)["']/g)) {
          const spec = parsePyDepSpec(m[1]);
          if (spec) result.devDependencies.push(spec);
        }
        if (endIdx < 0) inArray = 'devDeps';
        continue;
      }
    }

    if (section === 'tool.poetry.dependencies' || /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(section)) {
      const kv = line.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*=\s*(.+)$/);
      if (kv && kv[1].toLowerCase() !== 'python') {
        const name = kv[1];
        const verStr = kv[2].match(/["']([^"']+)["']/);
        const spec = { name, version: verStr ? verStr[1] : null };
        if (section === 'tool.poetry.dependencies') result.dependencies.push(spec);
        else result.devDependencies.push(spec);
      }
    }
  }
  return result;
}

function parseRequirementsTxt(text) {
  const deps = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const spec = parsePyDepSpec(rawLine);
    if (spec) deps.push(spec);
  }
  return deps;
}

function extractJsPkgName(specifier) {
  if (!specifier || typeof specifier !== 'string') return null;
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#')) return null;
  if (/^(?:node|data|http|https|file|virtual|bun):/i.test(specifier)) return null;
  const parts = specifier.split('/');
  const pkgName = specifier.startsWith('@')
    ? (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null)
    : parts[0];
  if (!pkgName) return null;
  if (NODE_BUILTINS.has(pkgName) || NODE_BUILTINS.has(pkgName.split('/')[0])) return null;
  return pkgName;
}

function extractPyPkgName(specifier) {
  if (!specifier || typeof specifier !== 'string' || specifier.startsWith('.')) return null;
  const top = specifier.split('.')[0].trim();
  if (!top || PYTHON_STDLIB.has(top) || PYTHON_STDLIB.has(top.toLowerCase())) return null;
  return top;
}

function collectExportTargets(exportsField, out = []) {
  if (!exportsField) return out;
  if (typeof exportsField === 'string') {
    out.push(exportsField);
  } else if (Array.isArray(exportsField)) {
    for (const item of exportsField) collectExportTargets(item, out);
  } else if (typeof exportsField === 'object') {
    for (const value of Object.values(exportsField)) collectExportTargets(value, out);
  }
  return out;
}

function resolveFileCandidate(baseDir, relPath, fileSet) {
  if (!relPath || typeof relPath !== 'string') return null;
  const candidate = joinRel(baseDir, relPath);
  if (fileSet.has(candidate)) return candidate;
  for (const ext of JS_EXTS) {
    if (fileSet.has(candidate + ext)) return candidate + ext;
  }
  for (const ext of JS_EXTS) {
    const idx = `${candidate}/index${ext}`;
    if (fileSet.has(idx)) return idx;
  }
  return null;
}

function resolvePackageEntry(pkgInfo, subpath, fileSet) {
  if (subpath && pkgInfo.exports && typeof pkgInfo.exports === 'object' && !Array.isArray(pkgInfo.exports)) {
    const key = `./${subpath}`;
    const entry = pkgInfo.exports[key];
    if (entry) {
      const targets = collectExportTargets(entry, []);
      for (const t of targets) {
        const resolved = resolveFileCandidate(pkgInfo.dir, t, fileSet);
        if (resolved) return resolved;
      }
    }
  }
  if (!subpath) {
    if (pkgInfo.exports) {
      const rootExp = (typeof pkgInfo.exports === 'object' && !Array.isArray(pkgInfo.exports))
        ? (pkgInfo.exports['.'] ?? pkgInfo.exports.import ?? pkgInfo.exports.default ?? pkgInfo.exports.require)
        : pkgInfo.exports;
      for (const t of collectExportTargets(rootExp, [])) {
        const resolved = resolveFileCandidate(pkgInfo.dir, t, fileSet);
        if (resolved) return resolved;
      }
    }
    for (const field of [pkgInfo.main, pkgInfo.module, 'src/index.ts', 'src/index.js', 'index.ts', 'index.js']) {
      if (!field || typeof field !== 'string') continue;
      const resolved = resolveFileCandidate(pkgInfo.dir, field, fileSet);
      if (resolved) return resolved;
    }
  } else {
    for (const prefix of ['', 'src/']) {
      const resolved = resolveFileCandidate(pkgInfo.dir, `${prefix}${subpath}`, fileSet);
      if (resolved) return resolved;
    }
  }
  return null;
}

function extractTsImports(program, filePath, cwd) {
  if (!program) return [];
  const abs = path.resolve(cwd, filePath);
  const sf = program.getSourceFile(abs);
  if (!sf) return [];
  const found = [];
  const visit = (node) => {
    if (node.moduleSpecifier && node.moduleSpecifier.text) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      found.push({ specifier: node.moduleSpecifier.text, line: line + 1, python: false });
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return found;
}

/**
 * Detect repository structure, workspaces, internal/external packages, services,
 * subsystems, directories, entry points, and resolve workspace imports.
 *
 * @param {Record<string, string>} files Map of repo-relative file path to text content
 * @param {object} graph Graph object (reads `graph._fileFacts` and TS program if present)
 * @param {import('../schema.mjs').GraphBuilder} builder Shared GraphBuilder to mutate
 * @param {object} [options] Optional settings (`{ repoName }`)
 * @returns {{ workspaces: number, internalPackages: number, externalPackages: number, services: number, entryPoints: number }}
 */
export function detectWorkspace(files, graph, builder, options = {}) {
  const input = Object.create(null);
  const fileSet = new Set();
  for (const [rawPath, content] of Object.entries(files ?? {})) {
    const clean = cleanPath(rawPath);
    if (!clean) continue;
    input[clean] = String(content ?? '');
    fileSet.add(clean);
  }
  const allPaths = Object.keys(input).sort();

  // Collect all known directories containing at least one file.
  const allDirsSet = new Set();
  const sourceDirsSet = new Set();
  const filesByDir = new Map();
  const sourceFiles = [];
  for (const file of allPaths) {
    const d = dirOf(file);
    let cur = d;
    while (cur) {
      allDirsSet.add(cur);
      const parent = dirOf(cur);
      if (parent === cur) break;
      cur = parent;
    }
    let list = filesByDir.get(d);
    if (!list) filesByDir.set(d, list = []);
    list.push(file);
    if (isSourceFile(file)) {
      sourceFiles.push(file);
      if (d) sourceDirsSet.add(d);
    }
  }
  const allDirs = [...allDirsSet].sort();

  // 1. Repository node
  const rootPkg = input['package.json'] ? parseJsonSafe(input['package.json']) : null;
  const repoName = options.repoName || rootPkg?.name || path.basename(process.cwd()) || 'repository';
  const repoId = 'repo:root';
  builder.addNode({
    id: repoId,
    name: repoName,
    type: 'repository',
    metadata: rootPkg ? { version: rootPkg.version ?? null, private: rootPkg.private ?? null } : undefined,
  });

  // 2. Workspaces from package.json & pnpm-workspace.yaml
  const workspacePatterns = [];
  if (rootPkg?.workspaces) {
    if (Array.isArray(rootPkg.workspaces)) workspacePatterns.push(...rootPkg.workspaces);
    else if (Array.isArray(rootPkg.workspaces.packages)) workspacePatterns.push(...rootPkg.workspaces.packages);
  }
  if (input['pnpm-workspace.yaml']) {
    workspacePatterns.push(...parsePnpmWorkspaceYaml(input['pnpm-workspace.yaml']));
  }
  const workspaceDirs = expandWorkspacePatterns(workspacePatterns, allDirs);
  const workspaceIdsByDir = new Map();
  for (const dir of workspaceDirs) {
    const id = `workspace:${dir}`;
    workspaceIdsByDir.set(dir, id);
    builder.addNode({
      id,
      name: baseOf(dir),
      type: 'workspace',
      metadata: { path: dir },
    });
    builder.addEdge({
      source: repoId,
      target: id,
      label: 'contains',
      provenance: PROVENANCE.EXTRACTED,
      detector: DETECTOR,
      evidence: [makeEvidence({
        file: input['pnpm-workspace.yaml'] ? 'pnpm-workspace.yaml' : 'package.json',
        detector: DETECTOR,
        provenance: PROVENANCE.EXTRACTED,
        detail: `Workspace directory ${dir}`,
      })],
    });
  }

  // 3. Internal packages from package.json & pyproject.toml
  const internalPackagesByName = new Map(); // pkgName -> pkgInfo
  const internalPackagesByDir = new Map();  // dir -> pkgInfo
  const rawPackageManifests = []; // { dir, file, ecosystem, data }

  for (const file of allPaths) {
    const base = baseOf(file);
    if (base === 'package.json') {
      const data = parseJsonSafe(input[file]);
      if (!data) continue;
      const dir = dirOf(file);
      rawPackageManifests.push({ dir, file, ecosystem: 'npm', data });
      if (typeof data.name === 'string' && data.name.trim()) {
        const name = data.name.trim();
        const pkgId = `pkg:${name}`;
        const info = {
          id: pkgId,
          name,
          dir,
          file,
          ecosystem: 'npm',
          version: data.version ?? null,
          private: Boolean(data.private),
          main: typeof data.main === 'string' ? data.main : null,
          module: typeof data.module === 'string' ? data.module : null,
          bin: data.bin ?? null,
          exports: data.exports ?? null,
          scripts: data.scripts && typeof data.scripts === 'object' ? Object.keys(data.scripts) : [],
          data,
        };
        builder.addNode({
          id: pkgId,
          name,
          type: 'internal_package',
          file,
          metadata: {
            version: info.version,
            private: info.private,
            main: info.main,
            exports: info.exports,
            scripts: info.scripts,
            ecosystem: 'npm',
            path: dir || '.',
          },
        });
        const ownerId = (dir && workspaceIdsByDir.get(dir)) || repoId;
        builder.addEdge({
          source: ownerId,
          target: pkgId,
          label: 'contains',
          provenance: PROVENANCE.EXTRACTED,
          detector: DETECTOR,
          file,
        });
        internalPackagesByName.set(name, info);
        internalPackagesByDir.set(dir, info);
      }
    } else if (base === 'pyproject.toml') {
      const parsed = parsePyprojectToml(input[file]);
      const dir = dirOf(file);
      rawPackageManifests.push({ dir, file, ecosystem: 'pypi', data: parsed });
      if (parsed.name) {
        const name = parsed.name;
        const pkgId = `pkg:${name}`;
        const info = {
          id: pkgId,
          name,
          dir,
          file,
          ecosystem: 'pypi',
          version: parsed.version,
          private: false,
          main: null,
          module: null,
          bin: null,
          exports: null,
          scripts: [],
          data: parsed,
        };
        builder.addNode({
          id: pkgId,
          name,
          type: 'internal_package',
          file,
          metadata: {
            version: info.version,
            private: false,
            main: null,
            exports: null,
            scripts: [],
            ecosystem: 'pypi',
            path: dir || '.',
          },
        });
        const ownerId = (dir && workspaceIdsByDir.get(dir)) || repoId;
        builder.addEdge({
          source: ownerId,
          target: pkgId,
          label: 'contains',
          provenance: PROVENANCE.EXTRACTED,
          detector: DETECTOR,
          file,
        });
        internalPackagesByName.set(name, info);
        internalPackagesByDir.set(dir, info);
      }
    }
  }

  // 4. Services (apps/*, services/*, dirs with Dockerfile, next.config.*, or server entrypoints)
  const serviceIdsByDir = new Map();
  const candidateServiceDirs = new Map(); // dir -> reason
  for (const dir of allDirs) {
    if (SERVICE_DIR_RE.test(dir)) {
      candidateServiceDirs.set(dir, 'directory-convention');
    }
  }
  for (const file of allPaths) {
    const dir = dirOf(file);
    const base = baseOf(file);
    if (!dir) continue;
    // Skip deeply nested src/ or subdir/ server files if parent is already a service
    if (base === 'Dockerfile' || /^Dockerfile\./.test(base)) {
      if (!candidateServiceDirs.has(dir)) candidateServiceDirs.set(dir, 'Dockerfile');
    } else if (NEXT_CONFIG_RE.test(base)) {
      if (!candidateServiceDirs.has(dir)) candidateServiceDirs.set(dir, 'next.config');
    } else if (SERVER_ENTRY_RE.test(base) && !SUBSYSTEM_SKIP_DIRS.has(baseOf(dir))) {
      // Only treat top-level or workspace/app dir server files (avoid src/server.ts duplicating repo root)
      const parentDir = dirOf(dir);
      if (baseOf(dir) !== 'src' && (workspaceIdsByDir.has(dir) || internalPackagesByDir.has(dir) || !parentDir)) {
        if (!candidateServiceDirs.has(dir)) candidateServiceDirs.set(dir, `entrypoint:${base}`);
      }
    }
  }
  for (const [dir, reason] of [...candidateServiceDirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const svcId = `service:${dir}`;
    serviceIdsByDir.set(dir, svcId);
    const pkg = internalPackagesByDir.get(dir);
    builder.addNode({
      id: svcId,
      name: pkg?.name ?? baseOf(dir),
      type: 'service',
      metadata: { path: dir, reason },
    });
    const ownerId = workspaceIdsByDir.get(dir) || repoId;
    builder.addEdge({
      source: ownerId,
      target: svcId,
      label: 'contains',
      provenance: ownerId === repoId ? PROVENANCE.INFERRED : PROVENANCE.EXTRACTED,
      detector: DETECTOR,
      evidence: [makeEvidence({ detector: DETECTOR, provenance: PROVENANCE.INFERRED, detail: `Service detected via ${reason}` })],
    });
  }

  // 5. Subsystems (top-level architectural directories containing source files, thoughtfully capped)
  const subsystemCounts = new Map(); // dir -> source file count
  for (const file of sourceFiles) {
    const parts = file.split('/');
    if (parts.length < 2) continue;
    if (SUBSYSTEM_SKIP_DIRS.has(parts[0])) continue;
    let subDir = parts[0];
    if (parts[0] === 'src' && parts.length >= 3 && !SUBSYSTEM_SKIP_DIRS.has(parts[1])) {
      subDir = `${parts[0]}/${parts[1]}`;
    } else if ((parts[0] === 'apps' || parts[0] === 'services' || parts[0] === 'packages') && parts.length >= 3) {
      subDir = `${parts[0]}/${parts[1]}`;
    }
    subsystemCounts.set(subDir, (subsystemCounts.get(subDir) ?? 0) + 1);
  }
  const subsystemDirs = [...subsystemCounts.entries()]
    .filter(([, count]) => count >= MIN_SUBSYSTEM_FILES)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_SUBSYSTEMS)
    .map(([dir]) => dir)
    .sort();
  const subsystemIdsByDir = new Map();
  for (const dir of subsystemDirs) {
    const id = `subsystem:${dir}`;
    subsystemIdsByDir.set(dir, id);
    builder.addNode({
      id,
      name: dir,
      type: 'subsystem',
      metadata: { path: dir, fileCount: subsystemCounts.get(dir) },
    });
    builder.addEdge({
      source: repoId,
      target: id,
      label: 'contains',
      provenance: PROVENANCE.INFERRED,
      detector: DETECTOR,
    });
  }

  // 6. Meaningful directories (direct parent dirs of source files, linked with `contains`)
  const createdDirs = new Set();
  const ensureDir = (dir) => {
    if (!dir || createdDirs.has(dir)) return;
    createdDirs.add(dir);
    const id = `dir:${dir}`;
    builder.addNode({
      id,
      name: baseOf(dir),
      type: 'directory',
      metadata: { path: dir },
    });
    const parent = dirOf(dir);
    if (parent) {
      ensureDir(parent);
      builder.addEdge({
        source: `dir:${parent}`,
        target: id,
        label: 'contains',
        provenance: PROVENANCE.EXTRACTED,
        detector: DETECTOR,
      });
    } else {
      builder.addEdge({
        source: repoId,
        target: id,
        label: 'contains',
        provenance: PROVENANCE.EXTRACTED,
        detector: DETECTOR,
      });
    }
  };
  for (const dir of [...sourceDirsSet].sort()) {
    ensureDir(dir);
  }

  // Link source files to their parent directory and owning workspace/service/package/subsystem.
  const findOwner = (file, map) => {
    let cur = dirOf(file);
    while (cur) {
      if (map.has(cur)) return map.get(cur);
      const parent = dirOf(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return map.get('') ?? null;
  };

  for (const file of sourceFiles) {
    const fileId = `file:${file}`;
    if (!builder.hasNode(fileId)) continue;
    const d = dirOf(file);
    if (d) {
      builder.addEdge({
        source: `dir:${d}`,
        target: fileId,
        label: 'contains',
        provenance: PROVENANCE.EXTRACTED,
        detector: DETECTOR,
        file,
      });
    }
    const owner = findOwner(file, serviceIdsByDir)
      ?? findOwner(file, internalPackagesByDir)?.id
      ?? findOwner(file, workspaceIdsByDir)
      ?? findOwner(file, subsystemIdsByDir)
      ?? repoId;
    builder.addEdge({
      source: owner,
      target: fileId,
      label: 'belongs_to',
      provenance: owner === repoId ? PROVENANCE.INFERRED : PROVENANCE.EXTRACTED,
      detector: DETECTOR,
      file,
    });
  }

  // 7. Entry points from package.json fields and well-known files
  const entryPointIds = new Set();
  const addEntryPoint = (file, role, ownerId, manifestFile = null) => {
    if (!file || !fileSet.has(file)) return;
    const id = `entry:${file}`;
    entryPointIds.add(id);
    builder.addNode({
      id,
      name: baseOf(file),
      type: 'entry_point',
      file,
      metadata: { role, path: file },
    });
    builder.addEdge({
      source: ownerId || repoId,
      target: id,
      label: 'contains',
      provenance: manifestFile ? PROVENANCE.EXTRACTED : PROVENANCE.INFERRED,
      detector: DETECTOR,
      file: manifestFile ?? file,
      evidence: [makeEvidence({
        file: manifestFile ?? file,
        detector: DETECTOR,
        provenance: manifestFile ? PROVENANCE.EXTRACTED : PROVENANCE.INFERRED,
        detail: `Entry point (${role}): ${file}`,
      })],
    });
  };

  for (const pkg of internalPackagesByDir.values()) {
    if (pkg.ecosystem !== 'npm') continue;
    if (pkg.main) {
      const r = resolveFileCandidate(pkg.dir, pkg.main, fileSet);
      if (r) addEntryPoint(r, 'main', pkg.id, pkg.file);
    }
    if (pkg.module) {
      const r = resolveFileCandidate(pkg.dir, pkg.module, fileSet);
      if (r) addEntryPoint(r, 'module', pkg.id, pkg.file);
    }
    if (typeof pkg.bin === 'string') {
      const r = resolveFileCandidate(pkg.dir, pkg.bin, fileSet);
      if (r) addEntryPoint(r, 'bin', pkg.id, pkg.file);
    } else if (pkg.bin && typeof pkg.bin === 'object') {
      for (const binPath of Object.values(pkg.bin)) {
        if (typeof binPath === 'string') {
          const r = resolveFileCandidate(pkg.dir, binPath, fileSet);
          if (r) addEntryPoint(r, 'bin', pkg.id, pkg.file);
        }
      }
    }
    if (pkg.exports) {
      for (const expTarget of collectExportTargets(pkg.exports, [])) {
        if (typeof expTarget === 'string' && !expTarget.includes('*')) {
          const r = resolveFileCandidate(pkg.dir, expTarget, fileSet);
          if (r) addEntryPoint(r, 'exports', pkg.id, pkg.file);
        }
      }
    }
  }

  for (const file of sourceFiles) {
    if (WELL_KNOWN_ENTRIES.test(file) && !entryPointIds.has(`entry:${file}`)) {
      const owner = findOwner(file, serviceIdsByDir)
        ?? findOwner(file, internalPackagesByDir)?.id
        ?? findOwner(file, workspaceIdsByDir)
        ?? repoId;
      addEntryPoint(file, 'well-known', owner);
    }
  }

  // 8. External packages & internal package dependencies
  const extPkgNodes = new Map(); // id -> node
  const pyDeclaredLookup = new Map(); // normalizedName -> extPkgId

  const ensureExternalPkg = (ecosystem, name, meta = {}) => {
    const canon = ecosystem === 'pypi' ? normalizePyName(name) : name;
    const id = `extpkg:${ecosystem}:${canon}`;
    let existing = extPkgNodes.get(id);
    if (!existing) {
      existing = builder.addNode({
        id,
        name,
        type: 'external_package',
        metadata: {
          ecosystem,
          kind: meta.kind ?? null,
          declared: Boolean(meta.declared),
          version: meta.version ?? null,
          referenced: Boolean(meta.referenced),
        },
      });
      extPkgNodes.set(id, existing);
      if (ecosystem === 'pypi') pyDeclaredLookup.set(canon, id);
    } else {
      const patch = {};
      if (meta.declared) patch.declared = true;
      if (meta.referenced) patch.referenced = true;
      if (meta.kind && !existing.metadata?.kind) patch.kind = meta.kind;
      if (meta.version && !existing.metadata?.version) patch.version = meta.version;
      if (Object.keys(patch).length) {
        existing.metadata = { ...(existing.metadata ?? {}), ...patch };
      }
    }
    return existing;
  };

  // Declared npm & pyproject.toml dependencies
  for (const manifest of rawPackageManifests) {
    const ownerPkg = internalPackagesByDir.get(manifest.dir);
    const ownerId = ownerPkg?.id ?? repoId;
    if (manifest.ecosystem === 'npm') {
      for (const [section, kind] of DEP_SECTIONS) {
        const deps = manifest.data[section];
        if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue;
        for (const [depName, version] of Object.entries(deps)) {
          if (internalPackagesByName.has(depName)) {
            const targetPkg = internalPackagesByName.get(depName);
            if (targetPkg.id !== ownerId) {
              builder.addEdge({
                source: ownerId,
                target: targetPkg.id,
                label: 'depends_on',
                provenance: PROVENANCE.EXTRACTED,
                detector: DETECTOR,
                file: manifest.file,
                metadata: { depKind: kind, version: typeof version === 'string' ? version : null, internal: true },
              });
            }
          } else {
            const extNode = ensureExternalPkg('npm', depName, {
              kind,
              declared: true,
              version: typeof version === 'string' ? version : null,
              referenced: false,
            });
            builder.addEdge({
              source: ownerId,
              target: extNode.id,
              label: 'depends_on',
              provenance: PROVENANCE.EXTRACTED,
              detector: DETECTOR,
              file: manifest.file,
              metadata: { depKind: kind, version: typeof version === 'string' ? version : null, internal: false },
            });
          }
        }
      }
    } else if (manifest.ecosystem === 'pypi') {
      for (const spec of manifest.data.dependencies) {
        const extNode = ensureExternalPkg('pypi', spec.name, {
          kind: 'prod',
          declared: true,
          version: spec.version,
          referenced: false,
        });
        builder.addEdge({
          source: ownerId,
          target: extNode.id,
          label: 'depends_on',
          provenance: PROVENANCE.EXTRACTED,
          detector: DETECTOR,
          file: manifest.file,
          metadata: { depKind: 'prod', version: spec.version, internal: false },
        });
      }
      for (const spec of manifest.data.devDependencies) {
        const extNode = ensureExternalPkg('pypi', spec.name, {
          kind: 'dev',
          declared: true,
          version: spec.version,
          referenced: false,
        });
        builder.addEdge({
          source: ownerId,
          target: extNode.id,
          label: 'depends_on',
          provenance: PROVENANCE.EXTRACTED,
          detector: DETECTOR,
          file: manifest.file,
          metadata: { depKind: 'dev', version: spec.version, internal: false },
        });
      }
    }
  }

  // Declared requirements*.txt dependencies
  for (const file of allPaths) {
    const base = baseOf(file);
    if (!/^requirements.*\.txt$/i.test(base)) continue;
    const isDev = /dev|test/i.test(base);
    const dir = dirOf(file);
    const ownerId = internalPackagesByDir.get(dir)?.id ?? repoId;
    for (const spec of parseRequirementsTxt(input[file])) {
      const extNode = ensureExternalPkg('pypi', spec.name, {
        kind: isDev ? 'dev' : 'prod',
        declared: true,
        version: spec.version,
        referenced: false,
      });
      builder.addEdge({
        source: ownerId,
        target: extNode.id,
        label: 'depends_on',
        provenance: PROVENANCE.EXTRACTED,
        detector: DETECTOR,
        file,
        metadata: { depKind: isDev ? 'dev' : 'prod', version: spec.version, internal: false },
      });
    }
  }

  // 8b & 9. Referenced external packages and bare workspace package import resolution
  const program = programFor(graph);
  const cwd = process.cwd();
  const fileFacts = graph?._fileFacts ?? {};
  const workspaceNamesSorted = [...internalPackagesByName.keys()].sort((a, b) => b.length - a.length);

  for (const file of sourceFiles) {
    const fileId = `file:${file}`;
    if (!builder.hasNode(fileId)) continue;
    const isPy = file.toLowerCase().endsWith('.py');

    let imports = [];
    if (Array.isArray(fileFacts[file]?.imports) && fileFacts[file].imports.length) {
      imports = fileFacts[file].imports;
    } else if (!isPy && program) {
      imports = extractTsImports(program, file, cwd);
    }

    for (const imp of imports) {
      const specifier = imp?.specifier;
      if (!specifier || typeof specifier !== 'string') continue;
      const line = Number.isInteger(imp.line) && imp.line > 0 ? imp.line : undefined;

      if (imp.python || isPy) {
        const modName = extractPyPkgName(specifier);
        if (!modName) continue;
        // Skip if it matches a local top-level Python module or package in the repo
        const dir = dirOf(file);
        if (fileSet.has(`${modName}.py`) || fileSet.has(`${modName}/__init__.py`) ||
            (dir && (fileSet.has(joinRel(dir, `${modName}.py`)) || fileSet.has(joinRel(dir, `${modName}/__init__.py`))))) {
          continue;
        }
        const lowerMod = modName.toLowerCase();
        const aliasTarget = PY_IMPORT_ALIASES.get(modName) ?? PY_IMPORT_ALIASES.get(lowerMod);
        const normMod = normalizePyName(aliasTarget ?? modName);
        const resolvedId = pyDeclaredLookup.get(normMod) ?? pyDeclaredLookup.get(normalizePyName(modName));
        const extNode = resolvedId
          ? extPkgNodes.get(resolvedId)
          : ensureExternalPkg('pypi', aliasTarget ?? modName, { declared: false, referenced: true });
        if (extNode) {
          extNode.metadata = { ...(extNode.metadata ?? {}), referenced: true };
          builder.addEdge({
            source: fileId,
            target: extNode.id,
            label: 'requires_package',
            provenance: PROVENANCE.EXTRACTED,
            detector: DETECTOR,
            file,
            line,
          });
        }
      } else {
        const pkgName = extractJsPkgName(specifier);
        if (!pkgName) continue;

        // Check if this is a bare workspace package import
        const wsMatch = workspaceNamesSorted.find(name => specifier === name || specifier.startsWith(`${name}/`));
        if (wsMatch) {
          const pkgInfo = internalPackagesByName.get(wsMatch);
          if (pkgInfo && pkgInfo.ecosystem === 'npm') {
            const subpath = specifier === wsMatch ? '' : specifier.slice(wsMatch.length + 1);
            const targetFile = resolvePackageEntry(pkgInfo, subpath, fileSet);
            if (targetFile && targetFile !== file && builder.hasNode(`file:${targetFile}`)) {
              builder.addEdge({
                source: fileId,
                target: `file:${targetFile}`,
                label: 'imports',
                provenance: PROVENANCE.RESOLVED,
                detector: DETECTOR,
                file,
                line,
                evidence: [makeEvidence({
                  file,
                  line,
                  detector: DETECTOR,
                  method: 'workspace-package-resolve',
                  provenance: PROVENANCE.RESOLVED,
                  detail: `Resolved ${specifier} -> ${targetFile}`,
                })],
              });
            }
            builder.addEdge({
              source: fileId,
              target: pkgInfo.id,
              label: 'requires_package',
              provenance: PROVENANCE.EXTRACTED,
              detector: DETECTOR,
              file,
              line,
              metadata: { internal: true },
            });
            continue;
          }
        }

        const extNode = ensureExternalPkg('npm', pkgName, { declared: false, referenced: true });
        builder.addEdge({
          source: fileId,
          target: extNode.id,
          label: 'requires_package',
          provenance: PROVENANCE.EXTRACTED,
          detector: DETECTOR,
          file,
          line,
        });
      }
    }
  }

  return {
    workspaces: workspaceIdsByDir.size,
    internalPackages: internalPackagesByDir.size,
    externalPackages: extPkgNodes.size,
    services: serviceIdsByDir.size,
    entryPoints: entryPointIds.size,
  };
}
