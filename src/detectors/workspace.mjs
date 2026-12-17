import { builtinModules } from 'node:module';
import path from 'node:path';
import { makeEvidence, PROVENANCE } from '../schema.mjs';
import { syntaxProgramFor } from '../typescript.mjs';
import { applicationModel, boundaryRootOf, evidenceExclusion, ownerOf } from '../applications.mjs';
import { parseJsonLenient, parsePythonManifest, parseRequirements } from '../app-manifests.mjs';

const DETECTOR = 'workspace';

const WELL_KNOWN_ENTRIES = /^(?:(?:[^/]+\/)*(?:src\/)?(?:index|main|server)\.(?:ts|tsx|js|jsx|mjs|cjs)|(?:[^/]+\/)*(?:app|main|manage|wsgi|asgi)\.py)$/i;
const SUBSYSTEM_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '__pycache__', '.next', '.turbo', 'out']);
const MAX_SUBSYSTEMS_PER_APPLICATION = 16;
const MIN_SUBSYSTEM_FILES = 2;
const SOURCE_DIR_NAMES = new Set(['src', 'source']);
const MAX_REACHABLE_FILES = 5000;
const ROUTE_TYPES = new Set(['route', 'endpoint', 'webhook', 'server_action', 'graphql_operation']);
const FRAMEWORK_CONFIG_RE = /^(?:next|vite|nuxt|svelte|astro|remix|vue)\.config\.[cm]?[jt]s$/;

const cleanPath = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
const dirOf = (p) => {
  const d = path.posix.dirname(p);
  return d === '.' ? '' : d;
};
const baseOf = (p) => path.posix.basename(p);
const joinRel = (dir, rel) => cleanPath(dir ? path.posix.join(dir, rel) : rel);
const rootToken = (root) => root || '.';
const isUnderDir = (root, file) => root === '' || file === root || file.startsWith(`${root}/`);
const sortByText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Build the repository hierarchy from the discovered application model:
 * Repository → Workspace → Application → Subsystem → Directory → File, with
 * deterministic ownership of every source file, plus packages, entry points and
 * declared dependencies.
 *
 * @param {Record<string, string>} files Map of repo-relative file path to text content
 * @param {object} graph Graph object; receives `graph._apps` when it has no model yet
 * @param {import('../schema.mjs').GraphBuilder} builder Shared GraphBuilder to mutate
 * @param {object} [options] Optional settings (`{ repoName }`)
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
  const sourceFiles = allPaths.filter((file) => SOURCE_EXT_RE.test(file));

  const model = applicationModel(files, graph);
  const appsById = new Map(model.applications.map((app) => [app.id, app]));
  const boundaryByRoot = new Map(model.boundaries.map((item) => [item.root, item]));
  const workspaceFor = (dir) => model.workspaces.find((item) => isUnderDir(item.root, dir) && (item.root === dir || item.members.includes(dir))) ?? null;
  /** What encloses an object rooted at a directory: its workspace, else the repository. */
  const parentOf = (dir) => workspaceFor(dir)?.id ?? 'repo:root';
  /** The container application of the boundary that encloses a path, if any. */
  const containerAt = (file) => {
    const root = boundaryRootOf(model, file);
    return root === null ? null : boundaryByRoot.get(root)?.container ?? null;
  };
  const boundaryCache = new Map();
  const rootFor = (file) => {
    if (!boundaryCache.has(file)) boundaryCache.set(file, boundaryRootOf(model, file));
    return boundaryCache.get(file);
  };

  // 1. Repository
  const rootPkg = input['package.json'] ? parseJsonLenient(input['package.json']) : null;
  const repoName = options.repoName || rootPkg?.name || path.basename(process.cwd()) || 'repository';
  const repoId = 'repo:root';
  builder.addNode({
    id: repoId,
    name: repoName,
    type: 'repository',
    metadata: rootPkg ? { version: rootPkg.version ?? null, private: rootPkg.private ?? null } : undefined,
  });

  // 2. Workspaces: one per directory that declares one
  for (const workspace of model.workspaces) {
    builder.addNode({
      id: workspace.id,
      name: workspace.name,
      type: 'workspace',
      metadata: { path: rootToken(workspace.root), tools: workspace.tools },
    });
    builder.addEdge({
      source: repoId,
      target: workspace.id,
      label: 'contains',
      provenance: PROVENANCE.EXTRACTED,
      detector: DETECTOR,
      file: workspace.files[0],
      evidence: [makeEvidence({
        file: workspace.files[0],
        detector: DETECTOR,
        provenance: PROVENANCE.EXTRACTED,
        detail: `Workspace declared by ${workspace.files.join(', ')}`,
      })],
    });
  }

  // 3. Internal packages from package.json and pyproject.toml. Two packages may
  // share a name; only then does the directory disambiguate the identifier.
  const internalPackagesByName = new Map();
  const internalPackagesByDir = new Map();
  const rawPackageManifests = [];
  const declared = [];
  for (const file of allPaths) {
    const base = baseOf(file);
    const dir = dirOf(file);
    if (base === 'package.json') {
      const data = parseJsonLenient(input[file]);
      if (!data) continue;
      rawPackageManifests.push({ dir, file, ecosystem: 'npm', data });
      if (typeof data.name === 'string' && data.name.trim()) declared.push({ dir, file, ecosystem: 'npm', data, name: data.name.trim() });
    } else if (base === 'pyproject.toml') {
      const data = parsePythonManifest('pyproject', input[file]);
      rawPackageManifests.push({ dir, file, ecosystem: 'pypi', data });
      if (data.name) declared.push({ dir, file, ecosystem: 'pypi', data, name: data.name });
    }
  }
  const nameCounts = new Map();
  for (const manifest of declared) nameCounts.set(manifest.name, (nameCounts.get(manifest.name) ?? 0) + 1);
  for (const manifest of declared) {
    const { dir, file, ecosystem, data, name } = manifest;
    const npm = ecosystem === 'npm';
    const id = nameCounts.get(name) > 1 ? `pkg:${name}@${rootToken(dir)}` : `pkg:${name}`;
    const info = {
      id,
      name,
      dir,
      file,
      ecosystem,
      main: npm && typeof data.main === 'string' ? data.main : null,
      module: npm && typeof data.module === 'string' ? data.module : null,
      bin: npm ? data.bin ?? null : null,
      exports: npm ? data.exports ?? null : null,
    };
    const application = containerAt(`${dir}/`);
    builder.addNode({
      id,
      name,
      type: 'internal_package',
      file,
      metadata: {
        version: data.version ?? null,
        private: npm ? Boolean(data.private) : false,
        main: info.main,
        exports: info.exports,
        scripts: npm && data.scripts && typeof data.scripts === 'object' ? Object.keys(data.scripts) : [],
        ecosystem,
        path: dir || '.',
        application,
      },
    });
    builder.addEdge({
      source: application ?? parentOf(dir),
      target: id,
      label: 'contains',
      provenance: PROVENANCE.EXTRACTED,
      detector: DETECTOR,
      file,
    });
    internalPackagesByName.set(name, info);
    internalPackagesByDir.set(dir, info);
  }

  // 4. Applications, services, workers and libraries
  for (const app of model.applications) {
    const meta = app.metadata;
    builder.addNode({ ...app, metadata: { ...meta, path: rootToken(meta.root) } });
    const declaredUnit = Boolean(meta.manifest);
    const evidence = meta.evidence.slice(0, 4).map((item) => makeEvidence({
      file: item.file,
      line: item.line,
      detector: DETECTOR,
      method: item.kind,
      provenance: declaredUnit ? PROVENANCE.EXTRACTED : PROVENANCE.INFERRED,
      detail: item.detail,
    }));
    builder.addEdge({
      source: parentOf(meta.root),
      target: app.id,
      label: 'contains',
      provenance: declaredUnit ? PROVENANCE.EXTRACTED : PROVENANCE.INFERRED,
      detector: DETECTOR,
      file: meta.manifest ?? meta.evidence[0]?.file,
      evidence: evidence.length ? evidence : undefined,
    });
  }

  // 5. Subsystems: significant source directories inside each application boundary
  const subsystemCounts = new Map();
  for (const file of sourceFiles) {
    if (!file.includes('/')) continue;
    const root = rootFor(file);
    const rel = (root ? file.slice(root.length + 1) : file).split('/');
    // Files directly inside a boundary are not subdivided further.
    if (rel.length < 2) continue;
    let key = rel[0];
    if (SOURCE_DIR_NAMES.has(rel[0]) && rel.length >= 3 && !SUBSYSTEM_SKIP_DIRS.has(rel[1])) key = `${rel[0]}/${rel[1]}`;
    const dir = root ? `${root}/${key}` : key;
    subsystemCounts.set(dir, (subsystemCounts.get(dir) ?? 0) + 1);
  }
  // Rank per boundary so that a large application cannot crowd out the others.
  const grouped = new Map();
  for (const [dir, count] of subsystemCounts) {
    if (count < MIN_SUBSYSTEM_FILES) continue;
    const root = rootFor(dir);
    if (!grouped.has(root)) grouped.set(root, []);
    grouped.get(root).push([dir, count]);
  }
  const subsystemDirs = [];
  for (const [, entries] of [...grouped].sort((a, b) => sortByText(a[0], b[0]))) {
    entries.sort((a, b) => b[1] - a[1] || sortByText(a[0], b[0]));
    for (const [dir] of entries.slice(0, MAX_SUBSYSTEMS_PER_APPLICATION)) subsystemDirs.push(dir);
  }
  subsystemDirs.sort(sortByText);
  const subsystemByDir = new Map();
  for (const dir of subsystemDirs) {
    const id = `subsystem:${dir}`;
    subsystemByDir.set(dir, id);
    const container = containerAt(`${dir}/`);
    builder.addNode({
      id,
      name: dir,
      type: 'subsystem',
      metadata: { path: dir, fileCount: subsystemCounts.get(dir), application: container },
    });
    builder.addEdge({
      source: container && builder.hasNode(container) ? container : parentOf(dir),
      target: id,
      label: 'contains',
      provenance: PROVENANCE.INFERRED,
      detector: DETECTOR,
    });
  }

  // 6. Directories and files. A subsystem takes the place of the directory node at
  // its own level, so Application → Subsystem → Directory → File forms one tree.
  const sourceDirs = new Set(sourceFiles.map(dirOf).filter(Boolean));
  for (const dir of subsystemDirs) sourceDirs.delete(dir);
  // Ancestors of subsystem directories still need directory nodes.
  for (const dir of subsystemDirs) {
    for (let current = dirOf(dir); current; current = dirOf(current)) if (!subsystemByDir.has(current)) sourceDirs.add(current);
  }
  const ensureDir = (dir) => {
    if (!dir) return;
    const id = `dir:${dir}`;
    if (builder.hasNode(id)) return;
    builder.addNode({ id, name: baseOf(dir), type: 'directory', metadata: { path: dir, application: containerAt(`${dir}/`) } });
    // The nearest enclosing thing: a subsystem, a parent directory, or the application.
    let parent = dirOf(dir);
    while (parent && !subsystemByDir.has(parent) && !sourceDirs.has(parent)) parent = dirOf(parent);
    if (parent && subsystemByDir.has(parent)) {
      builder.addEdge({ source: subsystemByDir.get(parent), target: id, label: 'contains', provenance: PROVENANCE.EXTRACTED, detector: DETECTOR });
    } else if (parent && sourceDirs.has(parent)) {
      ensureDir(parent);
      builder.addEdge({ source: `dir:${parent}`, target: id, label: 'contains', provenance: PROVENANCE.EXTRACTED, detector: DETECTOR });
    } else {
      const container = containerAt(`${dir}/`);
      builder.addEdge({
        source: container && builder.hasNode(container) ? container : parentOf(dir),
        target: id,
        label: 'contains',
        provenance: PROVENANCE.EXTRACTED,
        detector: DETECTOR,
      });
    }
  };
  for (const dir of [...sourceDirs].sort(sortByText)) ensureDir(dir);
  for (const file of sourceFiles) {
    const fileId = `file:${file}`;
    if (!builder.hasNode(fileId)) continue;
    const dir = dirOf(file);
    if (subsystemByDir.has(dir)) {
      builder.addEdge({ source: subsystemByDir.get(dir), target: fileId, label: 'contains', provenance: PROVENANCE.EXTRACTED, detector: DETECTOR, file });
    } else if (dir && builder.hasNode(`dir:${dir}`)) {
      builder.addEdge({ source: `dir:${dir}`, target: fileId, label: 'contains', provenance: PROVENANCE.EXTRACTED, detector: DETECTOR, file });
    }
  }

  // 7. Runtime-aware application ownership:
  // Multi-source reachability from each application/worker's declared entry points within its
  // boundary root. A file exclusively reachable from a worker owns ONLY that worker (`belongs_to`),
  // never the root HTTP app. Files reachable from multiple units preserve all runtime owners as shared.
  const imported = new Map();
  for (const edge of builder.edges.values()) {
    if ((edge.label !== 'imports' && edge.label !== 'reexports') ||
        !edge.source.startsWith('file:') || !edge.target.startsWith('file:')) continue;
    if (!imported.has(edge.source)) imported.set(edge.source, []);
    imported.get(edge.source).push(edge.target);
  }
  for (const list of imported.values()) list.sort(sortByText);

  const reachable = (startIds, allowedRoot) => {
    const seen = new Set();
    const queue = [...startIds].sort(sortByText);
    for (let head = 0; head < queue.length && seen.size < MAX_REACHABLE_FILES; head++) {
      const current = queue[head];
      if (seen.has(current)) continue;
      seen.add(current);
      for (const next of imported.get(current) ?? []) {
        if (!seen.has(next) && rootFor(next.slice(5)) === allowedRoot) queue.push(next);
      }
    }
    return seen;
  };

  const reachByFile = new Map(); // fileId -> Set<appId>
  const unitsWithEntriesByRoot = new Map(); // root -> number
  for (const app of [...model.applications].sort((a, b) => sortByText(a.id, b.id))) {
    const entries = (app.metadata.entryPoints ?? []).map((entry) => `file:${entry.file}`).filter((id) => fileSet.has(id.slice(5)));
    if (!entries.length) continue;
    const root = app.metadata.root;
    unitsWithEntriesByRoot.set(root, (unitsWithEntriesByRoot.get(root) ?? 0) + 1);
    const reached = reachable(entries, root);
    for (const fileId of reached) {
      if (!reachByFile.has(fileId)) reachByFile.set(fileId, new Set());
      reachByFile.get(fileId).add(app.id);
    }
  }

  const runtimeOwnersByFile = Object.create(null); // cleanFile -> string[]
  for (const file of sourceFiles) {
    const fileId = `file:${file}`;
    const fileNode = builder.getNode(fileId);
    if (!fileNode) continue;
    const container = ownerOf(model, file);
    const root = rootFor(file);
    const declaredOwner = Boolean(container && appsById.get(container)?.metadata.manifest);
    const reachedUnits = [...(reachByFile.get(fileId) ?? [])].sort((a, b) => {
      const ap = appsById.get(a)?.metadata.primary ? 0 : 1;
      const bp = appsById.get(b)?.metadata.primary ? 0 : 1;
      return ap - bp || sortByText(a, b);
    });

    if (reachedUnits.length > 0) {
      runtimeOwnersByFile[file] = reachedUnits;
      const shared = reachedUnits.length > 1;
      fileNode.metadata = {
        ...(fileNode.metadata ?? {}),
        runtimeOwners: reachedUnits,
        shared,
        container: container ?? null,
      };
      for (const appId of reachedUnits) {
        const unit = appsById.get(appId);
        const isPrimaryUnit = Boolean(unit?.metadata.primary);
        builder.addEdge({
          source: appId,
          target: fileId,
          label: 'belongs_to',
          provenance: isPrimaryUnit && declaredOwner ? PROVENANCE.EXTRACTED : PROVENANCE.INFERRED,
          detector: DETECTOR,
          file,
          metadata: {
            role: 'runtime',
            ...(shared ? { shared: true, owners: reachedUnits } : {}),
          },
          ...(!isPrimaryUnit ? {
            evidence: [makeEvidence({
              file: unit.metadata.entryPoints[0]?.file,
              detector: DETECTOR,
              method: 'import-reachability',
              provenance: PROVENANCE.INFERRED,
              detail: `Reachable from the ${unit.metadata.kind} entry point`,
            })],
          } : {}),
        });
      }
    } else {
      const multiUnitBoundary = root !== null && (unitsWithEntriesByRoot.get(root) ?? 0) > 1;
      const fallbackOwner = container ?? (root === null ? repoId : parentOf(root));
      runtimeOwnersByFile[file] = multiUnitBoundary ? [] : (container ? [container] : []);
      fileNode.metadata = {
        ...(fileNode.metadata ?? {}),
        runtimeOwners: runtimeOwnersByFile[file],
        shared: false,
        ...(container ? { container } : {}),
        ...(multiUnitBoundary ? { unreachedByRuntimeEntries: true } : {}),
      };
      builder.addEdge({
        source: fallbackOwner,
        target: fileId,
        label: 'belongs_to',
        provenance: declaredOwner && !multiUnitBoundary ? PROVENANCE.EXTRACTED : PROVENANCE.INFERRED,
        detector: DETECTOR,
        file,
        ...(multiUnitBoundary ? { metadata: { physicalContainer: true, runtimeReachable: false } } : {}),
      });
    }
  }
  Object.defineProperty(graph, '_runtimeOwnersByFile', {
    value: runtimeOwnersByFile,
    configurable: true,
    writable: true,
  });

  // 8. Entry points from package fields and well-known files
  const entryPointIds = new Set();
  const addEntryPoint = (file, role, ownerId, manifestFile = null) => {
    if (!file || !fileSet.has(file) || entryPointIds.has(`entry:${file}`)) return;
    const id = `entry:${file}`;
    entryPointIds.add(id);
    builder.addNode({ id, name: baseOf(file), type: 'entry_point', file, metadata: { role, path: file } });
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
    const ownerId = containerAt(`${pkg.dir}/`) ?? pkg.id;
    for (const [role, target] of [['main', pkg.main], ['module', pkg.module]]) {
      const resolved = typeof target === 'string' ? resolveFileCandidate(pkg.dir, target, fileSet) : null;
      if (resolved) addEntryPoint(resolved, role, ownerId, pkg.file);
    }
    const bins = typeof pkg.bin === 'string' ? [pkg.bin] : Array.isArray(pkg.bin) ? pkg.bin
      : pkg.bin && typeof pkg.bin === 'object' ? Object.values(pkg.bin) : [];
    for (const binPath of bins) {
      if (typeof binPath !== 'string') continue;
      const resolved = resolveFileCandidate(pkg.dir, binPath, fileSet);
      if (resolved) addEntryPoint(resolved, 'bin', ownerId, pkg.file);
    }
    for (const target of collectExportTargets(pkg.exports, [])) {
      if (typeof target !== 'string' || target.includes('*')) continue;
      const resolved = resolveFileCandidate(pkg.dir, target, fileSet);
      if (resolved) addEntryPoint(resolved, 'exports', ownerId, pkg.file);
    }
  }
  for (const app of model.applications) {
    for (const entry of app.metadata.entryPoints) addEntryPoint(entry.file, entry.role, app.id, app.metadata.manifest);
  }
  for (const file of sourceFiles) {
    if (WELL_KNOWN_ENTRIES.test(file) && !evidenceExclusion(file)) {
      addEntryPoint(file, 'well-known', containerAt(file) ?? (rootFor(file) === null ? repoId : parentOf(rootFor(file))));
    }
  }

  // 9. External packages and declared dependencies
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
      if (Object.keys(patch).length) existing.metadata = { ...(existing.metadata ?? {}), ...patch };
    }
    return existing;
  };

  const dependencyOwner = (dir) => containerAt(`${dir}/`) ?? internalPackagesByDir.get(dir)?.id ?? parentOf(dir);

  // Declared npm & pyproject.toml dependencies
  for (const manifest of rawPackageManifests) {
    const ownerId = dependencyOwner(manifest.dir);
    const manifestFile = manifest.file;
    if (manifest.ecosystem === 'npm') {
      for (const [section, kind] of DEP_SECTIONS) {
        const deps = manifest.data[section];
        if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue;
        for (const [depName, version] of Object.entries(deps)) {
          const spec = { depKind: kind, version: typeof version === 'string' ? version : null };
          if (internalPackagesByName.has(depName)) {
            const targetPkg = internalPackagesByName.get(depName);
            if (targetPkg.id !== ownerId) {
              builder.addEdge({
                source: ownerId,
                target: targetPkg.id,
                label: 'depends_on',
                provenance: PROVENANCE.EXTRACTED,
                detector: DETECTOR,
                file: manifestFile,
                metadata: { ...spec, internal: true },
              });
            }
          } else {
            const extNode = ensureExternalPkg('npm', depName, { kind, declared: true, version: spec.version, referenced: false });
            builder.addEdge({
              source: ownerId,
              target: extNode.id,
              label: 'depends_on',
              provenance: PROVENANCE.EXTRACTED,
              detector: DETECTOR,
              file: manifestFile,
              metadata: { ...spec, internal: false },
            });
          }
        }
      }
    } else {
      for (const name of manifest.data.dependencies) {
        const extNode = ensureExternalPkg('pypi', name, { kind: 'prod', declared: true, referenced: false });
        builder.addEdge({
          source: ownerId,
          target: extNode.id,
          label: 'depends_on',
          provenance: PROVENANCE.EXTRACTED,
          detector: DETECTOR,
          file: manifestFile,
          metadata: { depKind: 'prod', version: null, internal: false },
        });
      }
    }
  }

  // Declared requirements*.txt dependencies
  for (const file of allPaths) {
    const base = baseOf(file);
    if (!/^requirements.*\.txt$/i.test(base)) continue;
    const isDev = /dev|test/i.test(base);
    const ownerId = dependencyOwner(dirOf(file));
    for (const name of parseRequirements(input[file])) {
      const extNode = ensureExternalPkg('pypi', name, { kind: isDev ? 'dev' : 'prod', declared: true, referenced: false });
      builder.addEdge({
        source: ownerId,
        target: extNode.id,
        label: 'depends_on',
        provenance: PROVENANCE.EXTRACTED,
        detector: DETECTOR,
        file,
        metadata: { depKind: isDev ? 'dev' : 'prod', version: null, internal: false },
      });
    }
  }

  // 10. Referenced external packages and bare workspace package import resolution
  const program = syntaxProgramFor(files, graph);
  const cwd = process.cwd();
  const fileFacts = graph?._fileFacts ?? {};
  const pythonMeta = graph?._pythonMeta ?? {};
  const workspaceNamesSorted = [...internalPackagesByName.keys()].sort((a, b) => b.length - a.length);

  const requirePyPackage = (fileId, file, modName, line) => {
    const lowerMod = modName.toLowerCase();
    const aliasTarget = PY_IMPORT_ALIASES.get(modName) ?? PY_IMPORT_ALIASES.get(lowerMod);
    const normMod = normalizePyName(aliasTarget ?? modName);
    const resolvedId = pyDeclaredLookup.get(normMod) ?? pyDeclaredLookup.get(normalizePyName(modName));
    const extNode = resolvedId ? extPkgNodes.get(resolvedId) : ensureExternalPkg('pypi', aliasTarget ?? modName, { declared: false, referenced: true });
    if (!extNode) return;
    extNode.metadata = { ...(extNode.metadata ?? {}), referenced: true };
    builder.addEdge({ source: fileId, target: extNode.id, label: 'requires_package', provenance: PROVENANCE.EXTRACTED, detector: DETECTOR, file, line });
  };

  /** Import roots a Python file may resolve absolute imports against. */
  const pythonRootsFor = (file) => {
    const roots = [''];
    for (const root of appsById.get(ownerOf(model, file))?.metadata.pythonRoots ?? []) if (!roots.includes(root)) roots.push(root);
    return roots;
  };
  const isLocalPythonModule = (roots, modName) => roots.some((root) => (
    fileSet.has(joinRel(root, `${modName}.py`)) || fileSet.has(joinRel(root, `${modName}/__init__.py`))
  ));

  for (const file of sourceFiles) {
    const fileId = `file:${file}`;
    if (!builder.hasNode(fileId)) continue;
    const isPy = file.toLowerCase().endsWith('.py');

    if (isPy && Array.isArray(pythonMeta[file]?.imports) && pythonMeta[file].imports.length) {
      // The Python analysis already resolved project imports: whatever it could not
      // resolve to a project file is a standard-library or third-party module, unless
      // a module of that name exists under one of the file's valid import roots (a
      // broken local import, reported by the analysis itself, not a dependency).
      const roots = pythonRootsFor(file);
      for (const entry of pythonMeta[file].imports) {
        if (entry.level > 0 || entry.resolvedFile || entry.names?.some((name) => name.resolvedFile)) continue;
        const modName = extractPyPkgName(entry.module);
        if (modName && !isLocalPythonModule(roots, modName)) requirePyPackage(fileId, file, modName, entry.line);
      }
      continue;
    }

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

      const langEco = ecosystemForFile(file);
      if (langEco) {
        const pkgName = externalPackageName(langEco, specifier);
        if (pkgName) {
          const extNode = ensureExternalPkg(langEco, pkgName, { declared: false, referenced: true });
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
        continue;
      }

      if (imp.python || isPy) {
        if (specifier.startsWith('.')) continue;
        const modName = extractPyPkgName(specifier);
        if (!modName) continue;
        // Skip names that match a local module beside the file or at the repository root.
        const dir = dirOf(file);
        if (fileSet.has(`${modName}.py`) || fileSet.has(`${modName}/__init__.py`) ||
            (dir && (fileSet.has(joinRel(dir, `${modName}.py`)) || fileSet.has(joinRel(dir, `${modName}/__init__.py`))))) {
          continue;
        }
        requirePyPackage(fileId, file, modName, line);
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
    workspaces: model.workspaces.length,
    internalPackages: internalPackagesByDir.size,
    externalPackages: extPkgNodes.size,
    applications: model.applications.length,
    libraries: model.applications.filter((app) => app.metadata.kind === 'library').length,
    entryPoints: entryPointIds.size,
  };
}

/**
 * Relationships between applications. Runs after every other detector so that
 * routes, configurations and deployment nodes already exist.
 *
 * @param {Record<string, string>} files Map of repo-relative file path to text content
 * @param {object} graph Graph object carrying `graph._apps`
 * @param {import('../schema.mjs').GraphBuilder} builder Shared GraphBuilder to mutate
 */
export function detectApplicationLinks(files, graph, builder) {
  const counts = { dependencies: 0, imports: 0, exposes: 0, configured: 0, runs: 0, executes: 0 };
  const model = applicationModel(files, graph);
  if (!model.applications.length) return counts;
  const appById = new Map(model.applications.map((app) => [app.id, app]));
  const link = (source, target, label, extra) => builder.addEdge({ source, target, label, provenance: PROVENANCE.EXTRACTED, detector: DETECTOR, ...extra });

  // Declared dependencies between repository packages, unless the dependency is a
  // plain package that the package-level edge already describes.
  for (const dependency of model.internalDependencies) {
    if (!appById.has(dependency.source) || !appById.has(dependency.target)) continue;
    const source = appById.get(dependency.source);
    const plainPackage = builder.byName.get(dependency.name)?.some((node) => node.type === 'internal_package' && node.metadata?.application === dependency.target);
    if (plainPackage) continue;
    link(dependency.source, dependency.target, 'depends_on', {
      file: source.metadata.manifest,
      metadata: { internal: true, packageName: dependency.name },
    });
    counts.dependencies++;
  }

  const runtimeOwnersFor = (file) => {
    if (!file) return [];
    const recorded = graph?._runtimeOwnersByFile?.[file];
    if (Array.isArray(recorded)) return recorded;
    const fNode = builder.getNode(`file:${file}`);
    if (Array.isArray(fNode?.metadata?.runtimeOwners)) return fNode.metadata.runtimeOwners;
    const fallback = ownerOf(model, file);
    return fallback ? [fallback] : [];
  };

  // Import reachability across boundaries: a shared library is a dependency, the
  // runtime code of another application is a direct import relationship.
  const imported = new Map();
  for (const existing of builder.edges.values()) {
    if (existing.label !== 'imports') continue;
    const source = builder.getNode(existing.source);
    const target = builder.getNode(existing.target);
    if (!source?.file || !target?.file) continue;
    const fromOwners = runtimeOwnersFor(source.file);
    const toOwners = runtimeOwnersFor(target.file);
    for (const from of fromOwners) {
      for (const to of toOwners) {
        if (!from || !to || from === to || !appById.has(to)) continue;
        const key = `${from}\0${to}`;
        const record = imported.get(key) ?? { count: 0, file: source.file, line: existing.line ?? null };
        record.count++;
        imported.set(key, record);
      }
    }
  }
  for (const [key, record] of [...imported].sort()) {
    const [from, to] = key.split('\0');
    const library = appById.get(to).metadata.kind === 'library';
    link(from, to, library ? 'depends_on' : 'imports_from', {
      file: record.file,
      line: record.line,
      provenance: PROVENANCE.INFERRED,
      metadata: { via: 'imports', count: record.count },
      evidence: [makeEvidence({
        file: record.file,
        line: record.line,
        detector: DETECTOR,
        method: 'import-reachability',
        provenance: PROVENANCE.INFERRED,
        detail: `${record.count} import${record.count === 1 ? '' : 's'} cross the application boundary`,
      })],
    });
    if (library) counts.dependencies++;
    else counts.imports++;
  }

  // Endpoints each application exposes, through its runtime-owning application(s)
  for (const node of builder.nodes.values()) {
    if (!ROUTE_TYPES.has(node.type) || !node.file) continue;
    const rtOwners = runtimeOwnersFor(node.file);
    const owners = rtOwners.length ? rtOwners : (ownerOf(model, node.file) ? [ownerOf(model, node.file)] : []);
    for (const owner of owners) {
      if (!owner || !builder.hasNode(owner)) continue;
      link(owner, node.id, 'exposes', {
        file: node.file,
        line: node.line,
        provenance: PROVENANCE.INFERRED,
        metadata: { framework: node.metadata?.framework ?? null },
        evidence: [makeEvidence({ file: node.file, line: node.line, detector: DETECTOR, method: 'file-ownership', provenance: PROVENANCE.INFERRED, detail: 'Endpoint defined in a file owned by the application' })],
      });
      counts.exposes++;
    }
  }

  const input = Object.create(null);
  for (const [rawPath, content] of Object.entries(files ?? {})) input[cleanPath(rawPath)] = String(content ?? '');
  const pkgByFile = new Map();
  for (const node of builder.nodes.values()) {
    if (node.type === 'internal_package' && node.file && !pkgByFile.has(node.file)) pkgByFile.set(node.file, node.id);
  }

  for (const app of model.applications) {
    const meta = app.metadata;
    const rootPrefix = meta.root ? `${meta.root}/` : '';
    // Compiler and framework configuration of the application directory.
    const configs = new Set([
      ...(meta.compilerConfig ? [meta.compilerConfig] : []),
      ...Object.keys(input).filter((file) => dirOf(file) === meta.root && FRAMEWORK_CONFIG_RE.test(baseOf(file))),
    ].filter((file) => file.startsWith(rootPrefix)));
    for (const file of [...configs].sort(sortByText)) {
      if (!builder.hasNode(`config:${file}`)) continue;
      link(app.id, `config:${file}`, 'configured_by', { file, metadata: { role: /^[jt]sconfig/.test(baseOf(file)) ? 'compiler' : 'framework' } });
      counts.configured++;
    }
    // Containers and Compose services that run this application.
    for (const deployment of meta.deployments) {
      const source = deployment.kind === 'dockerfile' ? `container:${deployment.file}`
        : deployment.kind === 'compose' ? `deploy:${deployment.file}:${deployment.name}` : null;
      if (!source || !builder.hasNode(source)) continue;
      link(source, app.id, 'runs', { file: deployment.file, metadata: { kind: deployment.kind, service: deployment.name } });
      counts.runs++;
    }
  }

  // Repository-level scripts that launch other applications. Build targets name
  // the repository root package directory ".".
  for (const launcher of model.launchers) {
    if (!builder.hasNode(launcher.target)) continue;
    const source = [`build:${dirOf(launcher.file) || '.'}:${launcher.scriptKey}`, pkgByFile.get(launcher.file)].find((id) => id && builder.hasNode(id));
    if (!source) continue;
    link(source, launcher.target, 'executes', { file: launcher.file, metadata: { scriptKey: launcher.scriptKey } });
    counts.executes++;
  }
  return counts;
}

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

const SOURCE_EXT_RE = /\.(js|jsx|mjs|cjs|ts|tsx|mts|cts|py|go|java|rs|c|h|cpp|cc|cxx|hpp|hh)$/i;

// Map a source file's extension to its package ecosystem so external imports are
// labelled correctly (Go stdlib is not an npm package, etc.).
const LANG_ECOSYSTEM = {
  '.go': 'go', '.rs': 'cargo', '.java': 'maven',
  '.c': 'system', '.h': 'system', '.cpp': 'system', '.cc': 'system',
  '.cxx': 'system', '.hpp': 'system', '.hh': 'system',
};
function ecosystemForFile(file) {
  const dot = file.lastIndexOf('.');
  return dot >= 0 ? (LANG_ECOSYSTEM[file.slice(dot).toLowerCase()] ?? null) : null;
}
function externalPackageName(ecosystem, specifier) {
  if (ecosystem === 'go') return specifier.replace(/^"|"$/g, '') || null;
  if (ecosystem === 'cargo') {
    const seg = specifier.split('::')[0];
    if (!seg || ['crate', 'self', 'super', 'std', 'core', 'alloc'].includes(seg)) return null;
    return seg;
  }
  if (ecosystem === 'maven') {
    const parts = specifier.split('.');
    return parts.length >= 2 ? parts.slice(0, -1).join('.') : null;
  }
  if (ecosystem === 'system') {
    const m = specifier.match(/^<(.+)>$/);
    return m ? m[1] : null;
  }
  return null;
}
const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function normalizePyName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/[-_.]+/g, '-');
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
