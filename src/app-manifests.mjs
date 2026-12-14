/**
 * Static, dependency-free parsers for the manifests and service definitions that
 * application discovery reads. Nothing here executes repository code; every parser
 * returns null (or an empty result) for input it cannot understand instead of throwing.
 */

import ts from 'typescript';

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Parse JSON, tolerating comments and trailing commas the way tsconfig files allow. */
export function parseJsonLenient(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    const value = JSON.parse(text);
    return isPlainObject(value) ? value : null;
  } catch {
    // Fall through to the lenient parser.
  }
  try {
    const { config } = ts.parseConfigFileTextToJson('manifest.json', text);
    return isPlainObject(config) ? config : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// TOML subset: tables, array tables, dotted/quoted keys, arrays, inline tables,
// basic/literal/multi-line strings, numbers, booleans and dates.

function stripTomlComment(text) {
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && quote === '"' && text.startsWith('"""', i - 2) === false) {
        out += text[++i] ?? '';
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else if (ch === '#') {
      break;
    } else {
      out += ch;
    }
  }
  return out;
}

/** True when a TOML value ends outside every string, array and table. */
function tomlValueComplete(text) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      // A backslash escapes the next character in basic strings (single- and multi-line),
      // so `\"` must NOT close the string. Handle escapes BEFORE the close check — the
      // previous escape branch was dead code nested inside the startsWith(quote) guard.
      if (quote[0] === '"' && ch === '\\') { i++; continue; }
      if (text.startsWith(quote, i)) {
        // Multi-line strings close on a doubled delimiter.
        if (quote.length === 3) {
          if (text.startsWith(quote, i + 3)) i += 2;
          quote = null;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      if (quote.length === 3) i += 2;
    } else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
    else if (ch === '#') break;
  }
  return !quote && depth <= 0;
}

function splitTomlKey(text) {
  const keys = [];
  let current = '';
  let quote = null;
  for (const ch of text.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '.') {
      keys.push(current.trim());
      current = '';
    } else current += ch;
  }
  keys.push(current.trim());
  return keys.filter(Boolean);
}

function splitTopLevel(text, separator) {
  const parts = [];
  let current = '';
  let quote = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"') current += text[++i] ?? '';
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
    else if (ch === separator && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function parseTomlScalar(text) {
  const value = text.trim();
  if (!value) return '';
  if (value.startsWith('"""') || value.startsWith("'''")) {
    const delimiter = value.slice(0, 3);
    const end = value.lastIndexOf(delimiter);
    const body = end > 2 ? value.slice(3, end) : value.slice(3);
    return body.replace(/^\r?\n/, '');
  }
  if (value[0] === '"' || value[0] === "'") {
    const end = value.lastIndexOf(value[0]);
    const body = end > 0 ? value.slice(1, end) : value.slice(1);
    if (value[0] === '"') {
      try { return JSON.parse(`"${body.replace(/\\(?!["\\/bfnrtu])/g, '\\\\')}"`); } catch { return body; }
    }
    return body;
  }
  if (value[0] === '[') {
    const inner = value.slice(1, value.lastIndexOf(']') > 0 ? value.lastIndexOf(']') : value.length);
    return splitTopLevel(inner, ',').map(parseTomlScalar);
  }
  if (value[0] === '{') {
    const inner = value.slice(1, value.lastIndexOf('}') > 0 ? value.lastIndexOf('}') : value.length);
    const out = {};
    for (const pair of splitTopLevel(inner, ',')) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const [key, ...rest] = splitTomlKey(pair.slice(0, eq));
      if (key) out[key] = parseTomlScalar(rest.length ? `${rest.join('.')}=${pair.slice(eq + 1)}` : pair.slice(eq + 1));
    }
    return out;
  }
  const clean = stripTomlComment(value).trim();
  if (clean === 'true') return true;
  if (clean === 'false') return false;
  if (/^[+-]?\d+(?:_\d+)*(?:\.\d+)?$/.test(clean)) return Number(clean.replaceAll('_', ''));
  return clean;
}

function tomlTable(root, keys, array) {
  let node = root;
  keys.forEach((key, index) => {
    const last = index === keys.length - 1;
    if (node[key] === undefined || typeof node[key] !== 'object') node[key] = last && array ? [] : {};
    if (last && array) {
      node[key].push({});
      node = node[key].at(-1);
    } else if (Array.isArray(node[key])) {
      node = node[key].at(-1);
    } else {
      node = node[key];
    }
  });
  return node;
}

function setTomlValue(table, keys, value) {
  let node = table;
  keys.slice(0, -1).forEach((key) => {
    if (!isPlainObject(node[key])) node[key] = {};
    node = node[key];
  });
  const leaf = keys.at(-1);
  if (leaf) node[leaf] = value;
}

/** Parse the subset of TOML used by pyproject.toml. Unknown syntax is skipped. */
export function parseTomlSubset(text) {
  const root = {};
  let table = root;
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i]).trim();
    if (!line) continue;
    const arrayHeader = line.match(/^\[\[([^\]]+)\]\]$/);
    if (arrayHeader) {
      table = tomlTable(root, splitTomlKey(arrayHeader[1]), true);
      continue;
    }
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) {
      table = tomlTable(root, splitTomlKey(header[1]), false);
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const keys = splitTomlKey(line.slice(0, eq));
    let valueText = line.slice(eq + 1).trim();
    while (!tomlValueComplete(valueText) && i + 1 < lines.length) {
      valueText += `\n${stripTomlComment(lines[++i]).trim()}`;
    }
    if (keys.length) setTomlValue(table, keys, parseTomlScalar(valueText));
  }
  return root;
}

// ---------------------------------------------------------------------------
// YAML subset for Compose files and workspace lists: block mappings and sequences,
// flow collections, quoted scalars, block scalars, anchors, aliases and merge keys.

function stripYamlComment(text) {
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      break;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseFlowScalar(text) {
  const value = text.trim();
  if (!value) return null;
  if (value[0] === '[') {
    const inner = value.slice(1, value.lastIndexOf(']') > 0 ? value.lastIndexOf(']') : value.length);
    return splitTopLevel(inner, ',').map(parseFlowScalar);
  }
  if (value[0] === '{') {
    const inner = value.slice(1, value.lastIndexOf('}') > 0 ? value.lastIndexOf('}') : value.length);
    const out = {};
    for (const pair of splitTopLevel(inner, ',')) {
      const colon = pair.search(/:\s|\:$|:(?=$)/);
      const keyText = colon >= 0 ? pair.slice(0, colon) : pair;
      const key = parseFlowScalar(keyText);
      if (key !== null && typeof key !== 'object') out[String(key)] = colon >= 0 ? parseFlowScalar(pair.slice(colon + 1)) : null;
    }
    return out;
  }
  if (value[0] === '"' || value[0] === "'") {
    const end = value.lastIndexOf(value[0]);
    const body = end > 0 ? value.slice(1, end) : value.slice(1);
    if (value[0] === '"') {
      try { return JSON.parse(`"${body}"`); } catch { return body; }
    }
    return body.replace(/''/g, "'");
  }
  if (/^(?:true|True|TRUE|yes|on)$/.test(value)) return true;
  if (/^(?:false|False|FALSE|no|off)$/.test(value)) return false;
  if (/^(?:null|Null|NULL|~)$/.test(value)) return null;
  if (/^[+-]?\d+$/.test(value)) return Number(value);
  if (/^[+-]?\d+\.\d+$/.test(value)) return Number(value);
  return value;
}

/** Parse a small YAML subset. Returns null when the document is not a block mapping. */
export function parseYamlSubset(text) {
  const lines = [];
  for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const content = stripYamlComment(raw).replace(/\t/g, '  ');
    if (!content.trim()) continue;
    lines.push({ indent: content.match(/^ */)[0].length, text: content.trim() });
  }
  const anchors = new Map();
  let pos = 0;

  const resolveScalar = (raw) => {
    let text = raw.trim();
    const anchor = text.match(/^&([\w-]+)\s*/);
    if (anchor) {
      text = text.slice(anchor[0].length).trim();
      if (!text) {
        const node = parseNode(lines[pos]?.indent ?? 0);
        if (node !== undefined) anchors.set(anchor[1], node);
        return node;
      }
      const node = resolveScalar(text);
      anchors.set(anchor[1], node);
      return node;
    }
    const alias = text.match(/^\*([\w-]+)$/);
    if (alias) return anchors.get(alias[1]) ?? null;
    return parseFlowScalar(text);
  };

  const keyOf = (text) => {
    const match = text.match(/^("(?:[^"]|"")*"|'(?:[^']|'')*'|[^:#]+?)\s*:(?:\s+(.*))?$/);
    if (!match) return null;
    return { key: parseFlowScalar(match[1]), rest: (match[2] ?? '').trim() };
  };

  const parseSeq = (indent) => {
    const out = [];
    while (pos < lines.length && lines[pos].indent === indent && (lines[pos].text === '-' || lines[pos].text.startsWith('- '))) {
      const rest = lines[pos].text === '-' ? '' : lines[pos].text.slice(2).trim();
      if (!rest) {
        pos++;
        const child = parseNode(indent + 1);
        out.push(child === undefined ? null : child);
        continue;
      }
      const inlineKey = keyOf(rest);
      if (inlineKey && inlineKey.key !== null && typeof inlineKey.key !== 'object' &&
          (inlineKey.rest || lines[pos + 1]?.indent > indent + 1)) {
        // A mapping that starts on the dash line continues on the following, more-indented lines.
        lines[pos] = { indent: indent + 2, text: rest };
        out.push(parseMap(indent + 2));
        continue;
      }
      pos++;
      out.push(resolveScalar(rest));
    }
    return out;
  };

  const parseMap = (indent) => {
    const out = {};
    while (pos < lines.length && lines[pos].indent === indent && !lines[pos].text.startsWith('- ')) {
      const { text } = lines[pos];
      const parsed = keyOf(text);
      if (!parsed || parsed.key === null || typeof parsed.key === 'object') {
        pos++;
        continue;
      }
      let rest = parsed.rest;
      pos++;
      let value;
      if (/^[|>][-+]?$/.test(rest)) {
        const folded = rest[0] === '>';
        const body = [];
        while (pos < lines.length && lines[pos].indent > indent) {
          body.push(lines[pos].text);
          pos++;
        }
        value = body.join(folded ? ' ' : '\n');
      } else if (rest === '') {
        const child = lines[pos]?.indent > indent ? parseNode(lines[pos].indent) : undefined;
        value = child === undefined ? null : child;
      } else {
        value = resolveScalar(rest);
      }
      if (parsed.key === '<<' && isPlainObject(value)) Object.assign(out, value);
      else out[String(parsed.key)] = value;
    }
    return out;
  };

  const parseNode = (indent) => {
    const line = lines[pos];
    if (!line || line.indent < indent) return undefined;
    if (line.text === '-' || line.text.startsWith('- ')) return parseSeq(line.indent);
    if (keyOf(line.text)) return parseMap(line.indent);
    pos++;
    return resolveScalar(line.text);
  };

  const root = parseNode(0);
  return isPlainObject(root) ? root : null;
}

// ---------------------------------------------------------------------------
// Process and deployment definitions.

/** Join backslash continuations of a Dockerfile and return launch metadata only. */
export function parseDockerfileLaunch(text) {
  const instructions = [];
  let buffer = '';
  for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.endsWith('\\')) {
      buffer += `${line.slice(0, -1)} `;
      continue;
    }
    instructions.push(`${buffer}${line}`.trim());
    buffer = '';
  }
  const exposed = new Set();
  let command = null;
  let entrypoint = null;
  for (const instruction of instructions) {
    const match = instruction.match(/^([A-Za-z]+)\s+(.*)$/);
    if (!match) continue;
    const name = match[1].toUpperCase();
    const rest = match[2].trim();
    if (name === 'EXPOSE') {
      for (const token of rest.split(/\s+/)) {
        const port = Number.parseInt(token, 10);
        if (Number.isInteger(port) && port > 0 && port < 65536) exposed.add(port);
      }
    } else if (name === 'CMD' && command === null) command = rest;
    else if (name === 'ENTRYPOINT' && entrypoint === null) entrypoint = rest;
    // ENV and ARG values are deliberately never read.
  }
  return { command, entrypoint, exposed: [...exposed] };
}

/** Extract the launch-relevant parts of Docker Compose service definitions. */
export function parseComposeLaunch(text) {
  const document = parseYamlSubset(text);
  const services = document?.services;
  if (!isPlainObject(services)) return [];
  const out = [];
  for (const [name, service] of Object.entries(services)) {
    if (!isPlainObject(service)) continue;
    const build = isPlainObject(service.build) ? service.build : { context: typeof service.build === 'string' ? service.build : null };
    const portBindings = [];
    const ports = (Array.isArray(service.ports) ? service.ports : []).map((entry) => {
      if (typeof entry === 'number') {
        portBindings.push({ host: null, published: null, container: entry });
        return entry;
      }
      if (isPlainObject(entry)) {
        const container = Number(entry.target ?? entry.container ?? entry.published);
        const published = entry.published != null ? Number(entry.published) : null;
        if (Number.isInteger(container) && container > 0 && container < 65536) {
          portBindings.push({
            host: null,
            published: Number.isInteger(published) && published > 0 && published < 65536 ? published : null,
            container,
          });
        }
        return container;
      }
      if (typeof entry === 'string') {
        const cleaned = entry.split('/')[0].trim();
        const parts = cleaned.split(':');
        const container = Number.parseInt(parts.at(-1), 10);
        const published = parts.length >= 2 ? Number.parseInt(parts.at(-2), 10) : null;
        if (Number.isInteger(container) && container > 0 && container < 65536) {
          portBindings.push({
            host: parts.length >= 3 ? parts[0] : null,
            published: Number.isInteger(published) && published > 0 && published < 65536 ? published : null,
            container,
          });
        }
        return container;
      }
      return NaN;
    }).filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
    out.push({
      name,
      buildContext: typeof build.context === 'string' ? build.context : null,
      dockerfile: typeof build.dockerfile === 'string' ? build.dockerfile : null,
      command: Array.isArray(service.command) ? service.command.filter((part) => typeof part === 'string').join(' ') : (typeof service.command === 'string' ? service.command : null),
      ports,
      portBindings,
    });
  }
  return out;
}

/** Parse a Heroku-style Procfile into process types and commands. */
export function parseProcfile(text) {
  const out = [];
  for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const match = raw.match(/^([A-Za-z0-9_-]+):\s*(.+)$/);
    if (match && !raw.trim().startsWith('#')) out.push({ name: match[1], command: match[2].trim() });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Python packaging metadata.

const cleanRequirement = (raw) => {
  const spec = String(raw ?? '').split('#')[0].split(';')[0].split('\\')[0].trim();
  const match = spec.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?(?![+\w.-]*@)/);
  return match ? match[1] : null;
};

/** Names declared in a requirements file, normalized like PyPI names. */
export function parseRequirements(text) {
  const names = new Set();
  for (const line of String(text ?? '').replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    // Requirement lines may chain flags; only the first token can name a package.
    const first = line.trim().split(/\s+/).find((token) => !token.startsWith('-'));
    const name = first ? cleanRequirement(first) : null;
    if (name && !/^https?:|^git\+|^file:/.test(name)) names.add(name);
  }
  return [...names];
}

/** Flatten the dependency metadata of pyproject.toml / setup.py / setup.cfg. */
export function parsePythonManifest(kind, text) {
  const out = { name: null, version: null, dependencies: new Set(), scripts: [], packageRoots: [], packaged: false };
  if (kind === 'pyproject') {
    const data = parseTomlSubset(text);
    const project = isPlainObject(data.project) ? data.project : {};
    const poetry = isPlainObject(data.tool?.poetry) ? data.tool.poetry : {};
    out.name = [project.name, poetry.name, data.tool?.flit?.metadata?.module, data.tool?.pdm?.name]
      .find((value) => typeof value === 'string' && value.trim()) ?? null;
    out.version = [project.version, poetry.version].find((value) => typeof value === 'string') ?? null;
    for (const spec of [...(Array.isArray(project.dependencies) ? project.dependencies : [])]) {
      const name = cleanRequirement(spec);
      if (name) out.dependencies.add(name);
    }
    for (const key of Object.keys(isPlainObject(poetry.dependencies) ? poetry.dependencies : {})) {
      if (key.toLowerCase() !== 'python') out.dependencies.add(key);
    }
    for (const value of Object.values({ ...(isPlainObject(project.optionalDependencies) ? project.optionalDependencies : {}),
      ...(isPlainObject(data.project?.['optional-dependencies']) ? data.project['optional-dependencies'] : {}),
      ...(isPlainObject(data['dependency-groups']) ? data['dependency-groups'] : {}) })) {
      for (const spec of (Array.isArray(value) ? value : [])) {
        const name = cleanRequirement(spec);
        if (name) out.dependencies.add(name);
      }
    }
    const scriptTables = [project.scripts, project['gui-scripts'], poetry.scripts];
    for (const table of scriptTables) {
      if (!isPlainObject(table)) continue;
      for (const [script, target] of Object.entries(table)) {
        if (typeof target === 'string') out.scripts.push({ name: script, target });
      }
    }
    const setuptools = data.tool?.setuptools;
    const findWhere = setuptools?.packages?.find?.where;
    for (const where of [...(Array.isArray(findWhere) ? findWhere : typeof findWhere === 'string' ? [findWhere] : [])]) {
      if (typeof where === 'string') out.packageRoots.push(where);
    }
    for (const pkg of [...(Array.isArray(poetry.packages) ? poetry.packages : []), ...(Array.isArray(data.tool?.hatch?.build?.targets?.wheel?.packages) ? data.tool.hatch.build.targets.wheel.packages : [])]) {
      const include = isPlainObject(pkg) ? pkg.include : pkg;
      const from = isPlainObject(pkg) ? pkg.from : null;
      if (typeof include === 'string') out.packageRoots.push(typeof from === 'string' ? from : '.');
    }
    if (setuptools?.['package-dir'] && isPlainObject(setuptools['package-dir'])) {
      const root = setuptools['package-dir'][''] ?? setuptools['package-dir'].root;
      if (typeof root === 'string') out.packageRoots.push(root);
    }
    out.packaged = Boolean(data['build-system']) || Boolean(poetry.name) || Boolean(project.name);
  } else if (kind === 'setup.py') {
    const source = String(text ?? '');
    out.name = source.match(/\bname\s*=\s*['"]([^'"]+)['"]/)?.[1] ?? null;
    out.version = source.match(/\bversion\s*=\s*['"]([^'"]+)['"]/)?.[1] ?? null;
    out.packaged = true;
    const requirements = source.match(/install_requires\s*=\s*\[([\s\S]*?)\]/);
    if (requirements) for (const spec of requirements[1].matchAll(/['"]([^'"]+)['"]/g)) {
      const name = cleanRequirement(spec[1]);
      if (name) out.dependencies.add(name);
    }
    for (const [name, target] of source.matchAll(/['"]([\w.-]+)['"]\s*:\s*['"]([\w.]+:[\w.]+)['"]/g)) out.scripts.push({ name, target });
    const packageDir = source.match(/package_dir\s*=\s*\{[^}]*['"]['"]\s*:\s*['"]([^'"]+)['"]/);
    if (packageDir) out.packageRoots.push(packageDir[1]);
  } else if (kind === 'setup.cfg') {
    let section = '';
    for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      const header = line.match(/^\[([^\]]+)\]$/);
      if (header) {
        section = header[1].trim();
        continue;
      }
      const pair = line.match(/^([\w.-]+)\s*=\s*(.*)$/);
      if (!pair) continue;
      const [, key, value] = pair;
      if (section === 'metadata' && key === 'name') out.name = value.trim();
      if (section === 'metadata' && key === 'version') out.version = value.trim();
      if (section === 'options' && key === 'install_requires') {
        for (const spec of value.split(/\s+/)) {
          const name = cleanRequirement(spec);
          if (name) out.dependencies.add(name);
        }
      }
      if (section === 'options' && key === 'package_dir' && /^=\s*\S+/.test(value)) out.packageRoots.push(value.slice(1).trim());
      if (section.startsWith('options.entry_points') && /^[\w.-]+\s*=\s*[\w.]+:[\w.]+/.test(line)) {
        out.scripts.push({ name: key, target: value.trim() });
      }
    }
    out.packaged = true;
  }
  return { ...out, dependencies: [...out.dependencies] };
}

/** Names of workspace member globs declared in package.json or pnpm-workspace.yaml. */
export function parseWorkspacePatterns(packageJson, pnpmWorkspace) {
  const patterns = [];
  const workspaces = packageJson?.workspaces;
  if (Array.isArray(workspaces)) patterns.push(...workspaces);
  else if (Array.isArray(workspaces?.packages)) patterns.push(...workspaces.packages);
  const yaml = pnpmWorkspace ? parseYamlSubset(pnpmWorkspace) : null;
  if (Array.isArray(yaml?.packages)) patterns.push(...yaml.packages);
  return patterns.filter((pattern) => typeof pattern === 'string' && pattern.trim()).map((pattern) => pattern.trim());
}
