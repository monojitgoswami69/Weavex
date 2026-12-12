import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PYRIGHT_LANGSERVER = (() => { try { return require.resolve('pyright/langserver.index.js'); } catch { return null; } })();

const PYTHON_HELPER = String.raw`
import ast, json, os, symtable, sys

files = json.load(sys.stdin)
paths = sorted(p.replace('\\\\', '/').removeprefix('./') for p in files)
sources = {p: str(files[p]) for p in files}
nodes, edges, unresolved, diagnostics, calls = [], [], [], [], []
by_file = {}
root_tables = {}
for p in paths:
    fid = 'file:' + p
    lines = sources[p].splitlines()
    nodes.append({'id': fid, 'name': p.rsplit('/', 1)[-1], 'type': 'file', 'file': p, 'line': 1, 'endLine': max(1, len(lines))})
    try:
        tree = ast.parse(sources[p], filename=p)
        root_tables[p] = symtable.symtable(sources[p], p, 'exec')
        by_file[p] = tree
    except (SyntaxError, ValueError) as e:
        diagnostics.append({'file': p, 'line': getattr(e, 'lineno', None), 'message': str(e)})
        by_file[p] = None

# Collect declarations before resolving references.
for p in paths:
    tree = by_file[p]
    if tree is None: continue
    scope = []
    local = {}
    class_names = []
    class_methods = {}
    scoped_symbols = {}
    declaration_ids = {}
    declaration_counts = {}
    def declaration_id(kind, qualified):
        base = f'{kind}:{p}:{qualified}'
        count = declaration_counts.get(base, 0)
        declaration_counts[base] = count + 1
        return base if count == 0 else f'{base}#{count + 1}'
    scope_tables = {'': root_tables[p]}
    table_stack = [root_tables[p]]
    def child_table(node):
        return next((child for child in table_stack[-1].get_children() if child.get_name() == node.name and child.get_lineno() == node.lineno), None)
    def visit(node):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            name = node.name
            q = '.'.join(scope + [name])
            ident = declaration_id('function', q)
            declaration_ids[id(node)] = ident
            nodes.append({'id': ident, 'name': name, 'type': 'function', 'file': p, 'line': node.lineno, 'endLine': getattr(node, 'end_lineno', node.lineno)})
            scoped_symbols.setdefault('.'.join(scope), {}).setdefault(name, []).append(ident)
            if not scope: local.setdefault(name, []).append(ident)
            if class_names:
                class_methods.setdefault(class_names[-1], {}).setdefault(name, []).append(ident)
            table = child_table(node)
            scope.append(name)
            if table: table_stack.append(table); scope_tables['.'.join(scope)] = table
            for child in node.body: visit(child)
            if table: table_stack.pop()
            scope.pop()
            return
        if isinstance(node, ast.ClassDef):
            name = node.name
            q = '.'.join(scope + [name])
            ident = declaration_id('class', q)
            declaration_ids[id(node)] = ident
            nodes.append({'id': ident, 'name': name, 'type': 'class', 'file': p, 'line': node.lineno, 'endLine': getattr(node, 'end_lineno', node.lineno)})
            scoped_symbols.setdefault('.'.join(scope), {}).setdefault(name, []).append(ident)
            if not scope: local.setdefault(name, []).append(ident)
            class_names.append(name)
            table = child_table(node)
            scope.append(name)
            if table: table_stack.append(table); scope_tables['.'.join(scope)] = table
            for child in node.body: visit(child)
            if table: table_stack.pop()
            scope.pop(); class_names.pop()
            return
        for child in ast.iter_child_nodes(node): visit(child)
    visit(tree)
    by_file[p] = {'tree': tree, 'symbols': local, 'methods': class_methods, 'scopedSymbols': scoped_symbols, 'scopeTables': scope_tables, 'declarationIds': declaration_ids, 'table': root_tables[p]}

# Resolve imports against the supplied Python source tree.
def module_name(p): return p[:-3].replace('/', '.') if p.endswith('.py') else p.replace('/', '.')
def module_candidates(mod):
    if not mod: return []
    base = mod.replace('.', '/')
    return [cand for cand in (base + '.py', base + '/__init__.py') if cand in by_file]
def resolve_module(p, mod, level=0):
    if level:
        # Imports inside __init__.py are relative to that package; imports in
        # ordinary modules are relative to their containing package.
        parts = p.split('/')[:-1]
        package = parts[:max(0, len(parts) - level + 1)]
        mod = '.'.join([x for x in package if x] + ([mod] if mod else []))
    candidates = module_candidates(mod)
    return candidates[0] if candidates else None
def resolve_import_member(target, name):
    # A from-package import binds a real child module when one exists.
    if not target or not target.endswith('/__init__.py'): return None
    package = target[:-len('/__init__.py')]
    for candidate in (package + '/' + name + '.py', package + '/' + name + '/__init__.py'):
        if candidate in by_file: return candidate
    return None

file_ids = {p: 'file:' + p for p in paths}
imports_by_file = {}
for p in paths:
    data = by_file[p]
    if not data or not isinstance(data, dict): continue
    tree = data['tree']; imports = {}
    for n in ast.walk(tree):
        if isinstance(n, ast.Import):
            for a in n.names:
                target = resolve_module(p, a.name)
                if target:
                    edges.append({'source': file_ids[p], 'target': file_ids[target], 'label': 'imports', 'provenance': 'RESOLVED'})
                    imports[a.asname or a.name.split('.')[0]] = (target, '*')
                else: unresolved.append({'file': p, 'line': n.lineno, 'kind': 'import', 'name': a.name})
        elif isinstance(n, ast.ImportFrom):
            target = resolve_module(p, n.module or '', n.level)
            if target:
                imported_modules = []
                for a in n.names:
                    member_module = resolve_import_member(target, a.name) if a.name != '*' else None
                    if member_module:
                        imported_modules.append(member_module)
                        imports[a.asname or a.name] = (member_module, '*')
                    elif a.name != '*': imports[a.asname or a.name] = (target, a.name)
                for imported_target in dict.fromkeys(imported_modules or [target]):
                    edges.append({'source': file_ids[p], 'target': file_ids[imported_target], 'label': 'imports', 'provenance': 'RESOLVED'})
            else: unresolved.append({'file': p, 'line': n.lineno, 'kind': 'import', 'name': '.' * n.level + (n.module or '')})
    imports_by_file[p] = imports

# Record calls, route declarations, and simple lexical/module links.
for p in paths:
    data = by_file[p]
    if not data or not isinstance(data, dict): continue
    tree, symbols, methods = data['tree'], data['symbols'], data['methods']
    scope = []; class_stack=[]; owner_stack=[file_ids[p]]; table_stack=[data['table']]
    def expr_path(n):
        if isinstance(n, ast.Name): return [n.id]
        if isinstance(n, ast.Attribute):
            base = expr_path(n.value)
            return base + [n.attr] if base else None
        return None
    def walk(n):
        if isinstance(n, ast.ClassDef):
            table = next((child for child in table_stack[-1].get_children() if child.get_name() == n.name and child.get_lineno() == n.lineno), None)
            class_stack.append(n.name); scope.append(n.name); owner_stack.append(data['declarationIds'].get(id(n), f'class:{p}:'+'.'.join(scope)))
            if table: table_stack.append(table)
            for ch in n.body: walk(ch)
            if table: table_stack.pop()
            scope.pop(); class_stack.pop(); owner_stack.pop(); return
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
            table = next((child for child in table_stack[-1].get_children() if child.get_name() == n.name and child.get_lineno() == n.lineno), None)
            scope.append(n.name); owner_stack.append(data['declarationIds'].get(id(n), f'function:{p}:'+('.'.join(scope))))
            if table: table_stack.append(table)
            for dec in n.decorator_list:
                dpath = expr_path(dec.func if isinstance(dec, ast.Call) else dec) or []
                if dpath and dpath[-1] in ('get','post','put','delete','patch','route','api_route'):
                    calls.append({'route': True, 'file': p, 'from': owner_stack[-1], 'line': n.lineno})
                    edges.append({'source': file_ids[p], 'target': owner_stack[-1], 'label': 'routes', 'provenance': 'EXTRACTED'})
            for ch in n.body: walk(ch)
            if table: table_stack.pop()
            scope.pop(); owner_stack.pop(); return
        if isinstance(n, ast.Call):
            callee = expr_path(n.func)
            if callee:
                owner = owner_stack[-1]
                symbol = None
                try:
                    entry = table_stack[-1].lookup(callee[0])
                    symbol = {'global': entry.is_global(), 'local': entry.is_local(), 'parameter': entry.is_parameter(), 'free': entry.is_free()}
                except KeyError: pass
                calls.append({'file': p, 'from': owner, 'callee': callee, 'line': n.lineno, 'character': max(0, getattr(n.func, 'end_col_offset', 1)-len(callee[-1].encode('utf-8'))), 'name': callee[-1], 'class': class_stack[-1] if class_stack else None, 'scope': '.'.join(scope), 'symbol': symbol})
        for ch in ast.iter_child_nodes(n): walk(ch)
    walk(tree)

# Resolve local functions, class methods, imported functions, and imported classes.
for c in calls:
    if c.get('route'): continue
    p, callee = c['file'], c['callee']; target = None; provenance='INFERRED'
    data = by_file[p]; symbols = data['symbols']
    if len(callee) == 1:
        name = callee[0]
        symbol = c.get('symbol') or {}
        found = []
        if symbol.get('local') or symbol.get('parameter'):
            found = data['scopedSymbols'].get(c.get('scope', ''), {}).get(name, [])
        elif symbol.get('free'):
            enclosing = c.get('scope', '').split('.')[:-1]
            while enclosing and not found:
                found = data['scopedSymbols'].get('.'.join(enclosing), {}).get(name, [])
                enclosing.pop()
        elif not symbol or symbol.get('global'):
            found = symbols.get(name, [])
            if not found:
                imp = imports_by_file.get(p, {}).get(name)
                if imp:
                    target_data=by_file.get(imp[0]); found=(target_data.get('symbols',{}).get(imp[1],[]) if isinstance(target_data,dict) else [])
                    if len(found)==1: target=found[0]; provenance='RESOLVED'
        if not target and len(found) == 1: target = found[0]
    elif len(callee) == 2:
        if callee[0] in ('self','cls') and c.get('class'):
            found=data['methods'].get(c['class'],{}).get(callee[1],[])
            if len(found)==1: target=found[0]
        imp=imports_by_file.get(p,{}).get(callee[0])
        if not target and imp and imp[1]=='*':
            target_data=by_file.get(imp[0]); found=(target_data.get('symbols',{}).get(callee[1],[]) if isinstance(target_data,dict) else [])
            if len(found)==1: target=found[0]; provenance='RESOLVED'
        if not target and callee[0] in symbols:
            classes=[x for x in symbols[callee[0]] if x.startswith('class:')]
            if len(classes)==1:
                class_name=classes[0].split(':')[-1]
                found=data['methods'].get(class_name,{}).get(callee[1],[])
                if len(found)==1: target=found[0]
    if target: edges.append({'source': c['from'], 'target': target, 'label': 'calls', 'provenance': provenance})
    else:
        unresolved.append({'file': p, 'line': c['line'], 'kind': 'call', 'name': '.'.join(callee), 'from': c['from']})

# symtable validates module-level symbol tables and helps keep syntax failures explicit.
result={'nodes':nodes,'edges':edges,'unresolved':unresolved,'diagnostics':diagnostics,'pyrightQueries':[c for c in calls if not c.get('route') and len(c.get('callee',[])) > 1][:120]}
print(json.dumps(result))
`;

const timeout = (ms, message) => new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error(message)), ms); timer.unref?.(); });

function runPythonBinary(executable, files, ms = 25000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-I', '-c', PYTHON_HELPER], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    let stdout = '', stderr = '', finished = false;
    const timer = setTimeout(() => { finished = true; child.kill('SIGKILL'); reject(new Error('Python AST analysis timed out')); }, ms);
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; if (stdout.length > 64_000_000) { finished = true; child.kill('SIGKILL'); reject(new Error('Python AST analysis output exceeded 64 MB')); } });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; if (stderr.length > 100_000) child.kill('SIGKILL'); });
    child.on('error', (e) => { if (!finished) { finished = true; clearTimeout(timer); reject(e); } });
    child.stdin.on('error', (e) => { if (!finished && e.code !== 'EPIPE') { finished = true; clearTimeout(timer); child.kill('SIGKILL'); reject(e); } });
    child.on('close', (code) => {
      if (finished) return;
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`Python AST helper exited ${code}: ${stderr.slice(0, 500)}`));
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(new Error(`Invalid Python AST response: ${e.message}`)); }
    });
    child.stdin.end(JSON.stringify(files));
  });
}

async function runPython(files, ms = 25000) {
  try { return await runPythonBinary('python3', files, ms); }
  catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return runPythonBinary('python', files, ms);
  }
}

function lspReader(child) {
  let buffer = Buffer.alloc(0), nextId = 1;
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const sep = buffer.indexOf('\r\n\r\n'); if (sep < 0) break;
      const header = buffer.subarray(0, sep).toString();
      const length = Number(/Content-Length:\s*(\d+)/i.exec(header)?.[1]);
      if (!Number.isFinite(length) || buffer.length < sep + 4 + length) break;
      const body = buffer.subarray(sep + 4, sep + 4 + length).toString(); buffer = buffer.subarray(sep + 4 + length);
      let msg; try { msg = JSON.parse(body); } catch { continue; }
      if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  const send = (msg) => child.stdin.write(`Content-Length: ${Buffer.byteLength(JSON.stringify(msg))}\r\n\r\n${JSON.stringify(msg)}`);
  return {
    notify(method, params) { send({ jsonrpc: '2.0', method, params }); },
    request(method, params, ms = 1800) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('Pyright request timed out')); }, ms);
        pending.set(id, (msg) => { clearTimeout(timer); resolve(msg.result); });
        send({ jsonrpc: '2.0', id, method, params });
      });
    },
  };
}

async function resolveWithPyright(files, facts, overallMs = 12000) {
  const langserver = PYRIGHT_LANGSERVER;
  const root = await mkdtemp(path.join(tmpdir(), 'weavex-python-'));
  let child;
  try {
    for (const [name, source] of Object.entries(files)) {
      const destination = path.resolve(root, name);
      if (!destination.startsWith(root + path.sep)) continue;
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, source, { mode: 0o600 });
    }
    child = spawn(process.execPath, [langserver, '--stdio'], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    const rpc = lspReader(child);
    const rootUri = pathToFileURL(root + path.sep).href;
    await Promise.race([rpc.request('initialize', { processId: process.pid, rootUri, capabilities: { textDocument: { definition: { dynamicRegistration: false } } }, workspaceFolders: [{ uri: rootUri, name: 'virtual-python' }] }, 1800), timeout(overallMs, 'Pyright initialization timed out')]);
    rpc.notify('initialized', {});
    const uriByPath = new Map();
    for (const [name, source] of Object.entries(files)) {
      const destination = path.resolve(root, name);
      if (!destination.startsWith(root + path.sep)) continue;
      const uri = pathToFileURL(destination).href; uriByPath.set(name, uri);
      rpc.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'python', version: 1, text: source } });
    }
    await new Promise((r) => setTimeout(r, 250));
    const queries = facts.pyrightQueries ?? [];
    const results = await Promise.all(queries.map(async (q) => {
      const uri = uriByPath.get(q.file); if (!uri) return null;
      try {
        return { q, locations: await rpc.request('textDocument/definition', { textDocument: { uri }, position: { line: q.line - 1, character: q.character } }, Math.max(2000, Math.min(3000, Math.floor(overallMs / Math.max(1, queries.length))))) };
      } catch (error) { return { q, error }; }
    }));
    const lookupFailures = results.filter((result) => result?.error);
    const nodeByFileLine = new Map(facts.nodes.filter((n) => n.type !== 'file').map((n) => [`${n.file}:${n.line}`, n.id]));
    const out = [];
    for (const r of results) {
      if (!r?.locations) continue;
      const locations = Array.isArray(r.locations) ? r.locations : [r.locations];
      for (const loc of locations) {
        let dest; try { dest = decodeURIComponent(new URL(loc.uri).pathname); } catch { continue; }
        if (!dest.startsWith(root + path.sep)) continue;
        const name = path.relative(root, dest).split(path.sep).join('/');
        const target = nodeByFileLine.get(`${name}:${loc.range?.start?.line + 1}`);
        if (target && target !== r.q.from) out.push({ source: r.q.from, target, label: 'calls', provenance: 'RESOLVED' });
      }
    }
    return { edges: out, failedQueries: lookupFailures.length };
  } finally {
    child?.kill('SIGTERM');
    await rm(root, { recursive: true, force: true });
  }
}

/** Analyze an in-memory set of Python files without importing or executing them. */
export async function analyzePython(files) {
  const input = Object.create(null);
  for (const [rawPath, source] of Object.entries(files ?? {})) {
    const file = String(rawPath).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!file.endsWith('.py')) continue;
    if (file.startsWith('/') || file.split('/').includes('..')) continue;
    input[file] = String(source);
  }
  let facts;
  try { facts = await runPython(input); }
  catch (error) { return { nodes: [], edges: [], unresolved: [], diagnostics: [{ message: error.message }] }; }
  let semanticEdges = [];
  const diagnostics = [...facts.diagnostics];
  if (facts.pyrightQueries?.length && PYRIGHT_LANGSERVER) {
    try {
      const pyright = await Promise.race([resolveWithPyright(input, facts), timeout(13000, 'Pyright timed out')]);
      semanticEdges = pyright.edges;
      if (pyright.failedQueries) diagnostics.push({ message: `Pyright skipped ${pyright.failedQueries} definition queries after lookup timeouts or errors` });
    } catch (error) { diagnostics.push({ message: `Pyright semantic fallback: ${error.message}` }); }
  }
  const edges = new Map();
  for (const edge of [...facts.edges, ...semanticEdges]) edges.set(`${edge.source}\0${edge.target}\0${edge.label}`, edge);
  const nodeById = new Map(facts.nodes.map((node) => [node.id, node]));
  const resolvedCalls = new Set([...edges.values()]
    .filter((edge) => edge.label === 'calls')
    .map((edge) => `${edge.source}\0${nodeById.get(edge.target)?.name ?? ''}`));
  const unresolved = facts.unresolved.filter((entry) => !resolvedCalls.has(`${entry.from}\0${entry.name?.split('.').at(-1) ?? ''}`));
  return { nodes: facts.nodes, edges: [...edges.values()], unresolved, diagnostics };
}
