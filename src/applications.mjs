/**
 * Recursive application discovery.
 *
 * Statically derives the independently runnable units of a repository (applications,
 * API services, workers, CLIs and shared libraries), their boundaries and which unit
 * owns every source file. Nothing here executes repository code: evidence comes from
 * manifests, compiler and framework configuration, package scripts, framework
 * initialization in source, and deployment definitions. Nothing is assumed about
 * directory names such as apps/, services/, backend or frontend.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  parseComposeLaunch, parseDockerfileLaunch, parseJsonLenient, parseProcfile, parsePythonManifest,
  parseRequirements, parseWorkspacePatterns,
} from './app-manifests.mjs';

export const APPLICATION_MODEL_VERSION = 2;

const JS_RE = /\.(?:[cm]?[jt]sx?)$/i;
const PY_RE = /\.py$/i;
const SOURCE_RE = /\.(?:[cm]?[jt]sx?|py|go|java|rs|c|h|cpp|cc|cxx|hpp|hh)$/i;
const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const TS_RE = /\.(?:ts|tsx|mts|cts)$/i;
const MAX_EVIDENCE = 16;

// --- path helpers -----------------------------------------------------------
const cleanPath = (value) => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const dirOf = (file) => {
  const dir = path.posix.dirname(file);
  return dir === '.' ? '' : dir;
};
const baseOf = (file) => path.posix.basename(file);
const stemOf = (file) => baseOf(file).replace(/\.[^.]+$/, '');
const isUnder = (root, file) => root === '' || file === root || file.startsWith(`${root}/`);
const relativeTo = (root, file) => (root && file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file);
const rootToken = (root) => root || '.';
const normalizeDir = (dir) => {
  const value = cleanPath(path.posix.normalize(dir));
  return value === '.' ? '' : value;
};
const joinDir = (root, relative) => normalizeDir(path.posix.join(root || '.', relative || '.'));
const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex');
const sortByText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (values) => [...values].sort(sortByText);
function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}
function mapAdd(map, key, value) {
  let set = map.get(key);
  if (!set) map.set(key, set = new Set());
  set.add(value);
}

// --- evidence eligibility ---------------------------------------------------
// Evaluated against the part of a path that lies inside a candidate boundary, so a
// project that itself lives under scripts/ or tools/ is not discarded wholesale.
const TEST_FILE_RE = /\.(?:test|spec|stories)\.[cm]?[jt]sx?$|(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$/i;
const TEST_DIR_RE = /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|__snapshots__|__stubs__|tests?|specs?|e2e|cypress|fixtures?|mocks|test-utils|testUtils|test_utils|testing)(?:\/|$)/i;
const TOOL_DIR_RE = /(?:^|\/)(?:scripts|tools|migrations|\.github|\.gitlab|\.circleci|\.husky|\.changeset|\.storybook|\.vscode|\.pipeline|\.ci|ci)(?:\/|$)/i;
const CONFIG_SOURCE_RE = /(?:^|\/)[\w.-]*\.config\.[cm]?[jt]s$|\.d\.ts$|(?:^|\/)setupTests?\.[cm]?[jt]sx?$|(?:^|\/)next-env\.d\.ts$/i;

/** Why a file is not used as application evidence: 'test', 'tooling', 'config' or null. */
export function evidenceExclusion(file) {
  if (TEST_FILE_RE.test(file) || TEST_DIR_RE.test(file)) return 'test';
  if (TOOL_DIR_RE.test(file)) return 'tooling';
  if (CONFIG_SOURCE_RE.test(file)) return 'config';
  return null;
}
export const isTestPath = (file) => TEST_FILE_RE.test(file) || TEST_DIR_RE.test(file);

// --- framework catalogue ----------------------------------------------------
const JS_PACKAGE_FRAMEWORKS = new Map([
  ['next', ['nextjs', 'frontend']],
  ['react', ['react', 'frontend']], ['react-dom', ['react', 'frontend']],
  ['vite', ['vite', 'frontend']],
  ['remix', ['remix', 'frontend']], ['@remix-run/react', ['remix', 'frontend']],
  ['@remix-run/node', ['remix', 'frontend']], ['@remix-run/serve', ['remix', 'frontend']],
  ['astro', ['astro', 'frontend']], ['gatsby', ['gatsby', 'frontend']],
  ['@sveltejs/kit', ['sveltekit', 'frontend']], ['nuxt', ['nuxt', 'frontend']],
  ['@angular/core', ['angular', 'frontend']], ['vue', ['vue', 'frontend']], ['svelte', ['svelte', 'frontend']],
  ['solid-js', ['solid', 'frontend']], ['preact', ['preact', 'frontend']], ['react-scripts', ['cra', 'frontend']],
  ['electron', ['electron', 'desktop']], ['react-native', ['react-native', 'mobile']], ['expo', ['expo', 'mobile']],
  ['express', ['express', 'server']], ['fastify', ['fastify', 'server']],
  ['@nestjs/common', ['nestjs', 'server']], ['@nestjs/core', ['nestjs', 'server']],
  ['koa', ['koa', 'server']], ['@hapi/hapi', ['hapi', 'server']], ['hapi', ['hapi', 'server']], ['hono', ['hono', 'server']],
  ['restify', ['restify', 'server']], ['polka', ['polka', 'server']], ['@tinyhttp/app', ['tinyhttp', 'server']],
  ['connect', ['connect', 'server']],
  ['bullmq', ['bullmq', 'queue']], ['bull', ['bull', 'queue']], ['bee-queue', ['bee-queue', 'queue']],
  ['agenda', ['agenda', 'queue']], ['kue', ['kue', 'queue']], ['pg-boss', ['pg-boss', 'queue']],
  ['graphile-worker', ['graphile-worker', 'queue']], ['bree', ['bree', 'queue']],
  ['@temporalio/worker', ['temporal', 'queue']], ['@temporalio/client', ['temporal', 'queue']],
  ['worker_threads', ['worker-threads', 'worker']], ['piscina', ['piscina', 'worker']],
  ['wrangler', ['cloudflare-workers', 'worker']], ['@cloudflare/workers-types', ['cloudflare-workers', 'worker']],
  ['cloudflare:workers', ['cloudflare-workers', 'worker']],
]);
const JS_PACKAGE_PREFIX_FRAMEWORKS = [['@fastify/', 'fastify', 'server'], ['@nestjs/', 'nestjs', 'server'], ['@hono/', 'hono', 'server']];
const JS_FRAMEWORK_CATEGORY = new Map([...JS_PACKAGE_FRAMEWORKS].map(([, [id, category]]) => [id, category]));
const PY_MODULE_FRAMEWORKS = new Map([
  ['fastapi', ['fastapi', 'server']], ['starlette', ['starlette', 'server']], ['flask', ['flask', 'server']],
  ['quart', ['quart', 'server']], ['sanic', ['sanic', 'server']], ['litestar', ['litestar', 'server']],
  ['bottle', ['bottle', 'server']], ['pyramid', ['pyramid', 'server']], ['falcon', ['falcon', 'server']],
  ['tornado', ['tornado', 'server']], ['aiohttp', ['aiohttp', 'server']], ['django', ['django', 'server']],
  ['celery', ['celery', 'queue']], ['rq', ['rq', 'queue']], ['dramatiq', ['dramatiq', 'queue']],
  ['huey', ['huey', 'queue']], ['arq', ['arq', 'queue']],
  ['uvicorn', ['uvicorn', 'server-runner']], ['gunicorn', ['gunicorn', 'server-runner']], ['hypercorn', ['hypercorn', 'server-runner']],
  ['click', ['click', 'cli']], ['typer', ['typer', 'cli']],
]);
const PY_FRAMEWORK_CATEGORY = new Map([...PY_MODULE_FRAMEWORKS].map(([id, [, category]]) => [id, category]));
const pyImportName = (specifier) => String(specifier ?? '').split('.')[0].trim().toLowerCase().replace(/-/g, '_');
const pyFrameworkFor = (name) => {
  const id = pyImportName(name);
  return PY_FRAMEWORK_CATEGORY.has(id) ? { id, category: PY_FRAMEWORK_CATEGORY.get(id) } : null;
};
const packageNameOf = (specifier) => {
  const parts = String(specifier).split('/');
  return specifier.startsWith('@') && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
};
function jsFrameworkForPackage(name) {
  if (!name) return null;
  const direct = JS_PACKAGE_FRAMEWORKS.get(name) ?? JS_PACKAGE_FRAMEWORKS.get(name.split('/')[0]);
  if (direct) return { id: direct[0], category: direct[1] };
  const prefix = JS_PACKAGE_PREFIX_FRAMEWORKS.find(([value]) => name.startsWith(value));
  return prefix ? { id: prefix[1], category: prefix[2] } : null;
}
const jsFrameworkForSpecifier = (specifier) => (specifier && !specifier.startsWith('.') && !specifier.startsWith('/')
  ? jsFrameworkForPackage(packageNameOf(specifier)) : null);

const CLI_PACKAGES = new Set(['commander', 'yargs', 'inquirer', 'cac', 'oclif', 'conf', 'meow']);
const QUEUE_CATEGORIES = new Set(['queue', 'worker']);
const FRONTEND_CATEGORIES = new Set(['frontend', 'desktop', 'mobile']);
const STRONG_JS_SERVER = new Set(['express-init', 'fastify-init', 'nest-bootstrap', 'http-server', 'graphql-server', 'fetch-server', 'create-server']);
const JS_SERVER_MODULE_RE = /^(?:node:)?https?$|^http2$|^node:http2$|^@graphql-yoga\/node$|^@hono\/node-server$|^spdy$/;
const JS_INIT_PATTERNS = [
  [/(?:^|[^\w$.])express\s*\(\s*\)/g, 'express-init'],
  [/(?:^|[^\w$.])fastify\s*\(\s*[\w.[]/g, 'fastify-init'],
  [/\bNestFactory\.create(?:ApplicationContext|Microservice)?\s*\(/g, 'nest-bootstrap'],
  [/\b(?:http|https|node:http|node:https|http2|node:http2)\.createServer\s*\(/g, 'http-server'],
  [/\bcreateServer\s*\(/g, 'create-server'],
  [/\bnew\s+(?:ApolloServer|YogaServer|GraphQLServer)\s*\(/g, 'graphql-server'],
  [/\b(?:serve|listen)\s*\(\s*\{\s*fetch\s*:/g, 'fetch-server'],
];
const JS_PORT_PATTERNS = [/\.listen\s*\(\s*(\d{2,5})/g, /\bPORT\s*(?:\|\||\?\?)\s*(\d{2,5})/g, /\bPORT\s*=\s*(\d{2,5})/g, /\bport\s*:\s*(\d{4,5})\b/g];
const PY_WEB_INIT = /^[ \t]*(?:(?:self\.)?[\w.]+(?:\[[^\]]*\])?\s*=\s*)?(FastAPI|Starlette|Flask|Quart|Sanic|Litestar|Bottle)\s*\(/gm;
const PY_CELERY_INIT = /^[ \t]*(?:[\w.]+\s*=\s*)?Celery\s*\(/gm;
const PY_DJANGO_STRONG = [/\bDJANGO_SETTINGS_MODULE\b/, /\bdjango\.setup\s*\(/];
const PY_URLPATTERNS = /\burlpatterns\s*=/;
const PY_PORT_PATTERNS = [
  /^[ \t]*(?:port|PORT|server_port|http_port|app_port)\s*(?::[^=\n]+)?=\s*(?:Field\s*\([^)\n]*?\bdefault\s*=\s*)?(\d{4,5})\b/gm,
  /\buvicorn\.run\s*\([^)\n]{0,120}?\bport\s*=\s*(\d{4,5})\b/g,
  /\.run\s*\(\s*[^)\n]{0,80}?(\d{4,5})\b/g,
];
const PY_MAIN_GUARD = /^if\s+__name__\s*==\s*['"]__main__['"]\s*:/m;
const PY_LOOP_RE = /^\s*while\s+(?:True|1)\s*:/m;
const PY_SLEEP_RE = /\b(?:time\.)?sleep\s*\(/;
const PY_TASK_DECORATOR = /^\s*@(?:[\w.]+\.)?(?:task|shared_task|app_task|dramatiq\.actor|actor|rq\.job|huey\.task|periodic_task|cron)\b/gm;
const NEXT_APP_SPECIAL = new Set(['page', 'layout', 'route', 'loading', 'error', 'not-found', 'global-error', 'template', 'default', 'forbidden', 'unauthorized']);
const NEXT_PAGES_SPECIAL = new Set(['_app', '_document', '_error', '_middleware']);
const JS_ENTRY_NAME_RE = /^(?:index|main|server|app|api|cli|bin|handler|serve|bootstrap|cron|scheduler|consumer|queue|job|workers?|.*[-_.]worker)$/i;
const SRC_DIR_NAMES = new Set(['src', 'source']);

// --- script classification --------------------------------------------------
const TEST_KEY_RE = /(?:^|[:/_-])(?:test|tests|spec|e2e|cypress|playwright|coverage|jest|vitest|mocha|storybook|chromatic)(?:$|[:/_-])/i;
const TOOL_KEY_RE = /(?:^|[:/_-])(?:lint|format|prettier|eslint|oxlint|biome|stylelint|typecheck|check|tsc|clean|deploy|release|publish|version|prepare|install|audit|validate|verify|fix|gen|generate|scaffold|init|setup|doctor|bench|benchmark|scan|migrate|migration|seed|push|pull|introspect|studio|backup|restore|compile|bundle|transpile|reset|drop|snapshot|fonts|icons|tokens|cp|mkdir|rm|copy|rename)(?:$|[:/_-])/i;
const BUILD_KEY_RE = /^build(?:$|[:/_-])/i;
const WORKER_KEY_RE = /(?:^|[:/_-])(?:worker|workers|consumer|consumers|queue|queues|cron|scheduler|job|jobs|mailer|listener|subscriber|processor)(?:$|[:/_-])/i;
const START_KEY_RE = /^(?:start|serve|preview|prod|production|run|launch)(?:$|[:/_-])/i;
const START_DEV_KEY_RE = /^(?:start|serve|run|launch)(?::|[-_])dev(?:$|[:/_-])/i;
const DEV_KEY_RE = /^(?:dev|develop|development|local|watch)(?:$|[:/_-])/i;
const LIFECYCLE_KEY_RE = /^(?:pre|post)(?:install|prepare|publish|version|pack|compile|dev|build|start|serve|test)(?:$|[:/_-])/i;
const WORKER_PATH_RE = /(?:^|\/)(?:workers?|consumers?|jobs?|queues?|cron|schedulers?)(?:[-_./]|$)/i;
const WORKER_PROCESS_TYPES = /(?:^|[-_])(?:worker|queue|cron|scheduler|mailer|consumer|beat|listener)(?:$|[-_])/i;

function scriptKeyClass(key) {
  if (LIFECYCLE_KEY_RE.test(key)) return 'lifecycle';
  if (TEST_KEY_RE.test(key)) return 'test';
  if (TOOL_KEY_RE.test(key)) return 'tool';
  if (BUILD_KEY_RE.test(key)) return 'build';
  if (WORKER_KEY_RE.test(key)) return 'worker';
  if (START_DEV_KEY_RE.test(key)) return 'dev';
  if (START_KEY_RE.test(key)) return 'start';
  if (DEV_KEY_RE.test(key)) return 'dev';
  return 'other';
}

const SEGMENT_SPLIT_RE = /\s*(?:&&|\|\||;|\||\n)\s*/;
function tokenize(text) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch)) {
      if (current) tokens.push(current);
      current = '';
    } else current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

const ORCHESTRATORS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'concurrently', 'npm-run-all', 'run-p', 'run-s', 'turbo', 'lerna', 'nx', 'make']);
const TOOL_RUNNERS = new Set([
  'tsc', 'eslint', 'oxlint', 'biome', 'prettier', 'stylelint', 'vitest', 'jest', 'mocha', 'playwright', 'cypress',
  'drizzle-kit', 'prisma', 'typeorm', 'sequelize', 'knex', 'tailwindcss', 'postcss', 'rollup', 'webpack', 'esbuild',
  'tsup', 'swc', 'babel', 'husky', 'lint-staged', 'changeset', 'release-it', 'semantic-release', 'commitlint',
  'docker', 'terraform', 'aws', 'gcloud', 'vercel', 'netlify', 'fly', 'railway', 'kubectl', 'helm', 'gh', 'rimraf', 'shx',
  'madge', 'dpdm', 'knip', 'depcheck',
]);
const ENV_WRAPPERS = new Set(['cross-env', 'dotenv', 'dotenv-cli', 'with-env', 'oprun']);
const FRAMEWORK_RUNNERS = new Map([
  ['next', 'nextjs'], ['vite', 'vite'], ['remix', 'remix'], ['astro', 'astro'], ['nuxt', 'nuxt'], ['gatsby', 'gatsby'],
  ['svelte-kit', 'sveltekit'], ['ng', 'angular'], ['react-scripts', 'cra'], ['expo', 'expo'], ['wrangler', 'cloudflare-workers'],
  ['nest', 'nestjs'], ['docusaurus', 'docusaurus'], ['vitepress', 'vitepress'], ['electron', 'electron'],
]);
const LANGUAGE_RUNNERS = new Set(['node', 'tsx', 'ts-node', 'babel-node', 'vite-node', 'nodemon', 'deno', 'python', 'uvicorn', 'gunicorn', 'hypercorn', 'celery', 'flask', 'streamlit', 'pm2', 'forever']);
const MODULE_RUNNERS = new Set(['uvicorn', 'gunicorn', 'hypercorn', 'celery', 'flask']);
const VALUE_FLAGS = new Set(['--require', '-r', '--import', '--loader', '--experimental-loader', '--cwd', '-A', '--app', '--root', '--config', '-c', '--filter', '-w', '--workspace', '--prefix', '--schema', '-s', '--load', '-i', '--inspect', '--exec', '-e']);
const PORT_FLAGS = new Set(['-p', '--port']);
const RUNNER_VERBS = new Set(['watch', 'run', 'start', 'restart', 'exec', 'dev']);

/** Strip credential-looking inline assignments from a command before it is persisted. */
export function safeCommand(command) {
  return String(command ?? '')
    .replace(/\b([A-Za-z_][\w]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|PWD|AUTH|CREDENTIAL|PRIVATE)[\w]*)=('[^']*'|"[^"]*"|[^\s]+)/gi, '$1=[REDACTED]')
    .replace(/(--?(?:token|password|passwd|secret|api[-_]?key|apikey|access[-_]?key)[=\s]+)(\S+)/gi, '$1[REDACTED]')
    .slice(0, 200);
}

function extractScriptRefs(tokens) {
  const refs = [];
  let script = null;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === 'run' || token === 'exec' || token === 'execute') continue;
    if (token === 'workspace') {
      refs.push({ workspace: tokens[index + 1] ?? null, script: tokens[index + 2] && !tokens[index + 2].startsWith('-') ? tokens[index + 2] : null });
      index += 2;
      continue;
    }
    if (['-w', '--workspace', '--filter', '-F', '--scope', '--prefix'].includes(token)) {
      const target = tokens[index + 1] ?? '';
      if (target && !target.startsWith('-')) refs.push({ workspace: target, script: null });
      index++;
      continue;
    }
    if (token.startsWith('--filter=') || token.startsWith('--workspace=')) refs.push({ workspace: token.split('=')[1], script: null });
    else if (!token.startsWith('-') && script === null) script = token;
  }
  for (const ref of refs) if (!ref.script) ref.script = script;
  return refs;
}

/**
 * Describe one shell segment of a package script: what runs, which local file it
 * starts when that is statically knowable, and what it preloads.
 */
function analyzeSegment(tokens) {
  const segment = { runner: null, category: 'unknown', framework: null, targetToken: null, ports: [], preloads: [], refs: [], moduleForm: false };
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    const assignment = token.match(/^([A-Za-z_][\w]*)=(.*)$/);
    if (assignment) {
      if (/PORT/.test(assignment[1]) && /^\d{2,5}$/.test(assignment[2])) segment.ports.push(Number(assignment[2]));
      index++;
      continue;
    }
    if (ENV_WRAPPERS.has(token) || token === 'npx' || token === 'dlx' || token === 'bunx') {
      index++;
      continue;
    }
    break;
  }
  const runner = tokens[index++];
  if (!runner) return segment;
  const name = runner.replace(/^\.\//, '').split('/').at(-1);
  segment.runner = name;
  if (ORCHESTRATORS.has(name)) {
    segment.category = 'orchestrator';
    segment.refs = extractScriptRefs(tokens.slice(index));
    return segment;
  }
  if (TOOL_RUNNERS.has(name)) {
    segment.category = 'tool';
    return segment;
  }
  if (FRAMEWORK_RUNNERS.has(name)) {
    segment.category = 'framework';
    segment.framework = FRAMEWORK_RUNNERS.get(name);
    const first = tokens[index];
    if (name === 'electron' && first && !first.startsWith('-')) segment.targetToken = first;
    else segment.subcommand = first && !first.startsWith('-') ? first : null;
    for (let at = index; at < tokens.length; at++) {
      const inline = tokens[at].match(/^--port=(\d+)$/);
      if (inline) segment.ports.push(Number(inline[1]));
      else if (PORT_FLAGS.has(tokens[at])) {
        const port = Number(tokens[at + 1]);
        if (Number.isInteger(port)) segment.ports.push(port);
      }
    }
    return segment;
  }
  if (LANGUAGE_RUNNERS.has(name) || /^python\d+(?:\.\d+)*$/.test(name)) {
    segment.category = 'language';
    segment.moduleForm = MODULE_RUNNERS.has(name);
    if (name === 'bun' && tokens[index] && ['test', 'x', 'install'].includes(tokens[index])) {
      segment.category = 'tool';
      return segment;
    }
    if (name === 'bun' && tokens[index] === 'run') {
      segment.category = 'orchestrator';
      segment.refs = extractScriptRefs(tokens.slice(index + 1));
      return segment;
    }
    while (index < tokens.length) {
      const token = tokens[index];
      if (token === '-m') {
        segment.moduleForm = true;
        segment.targetToken = tokens[index + 1] ?? null;
        break;
      }
      if (token === '--require' || token === '-r' || token === '--import') {
        segment.preloads.push(tokens[index + 1] ?? null);
        index += 2;
        continue;
      }
      if (VALUE_FLAGS.has(token)) {
        if ((name === 'celery' && (token === '-A' || token === '--app')) || (name === 'flask' && token === '--app')) {
          segment.targetToken = tokens[index + 1] ?? null;
          segment.moduleForm = true;
          if (segment.targetToken) break;
        }
        index += 2;
        continue;
      }
      if (PORT_FLAGS.has(token)) {
        const port = Number(tokens[index + 1]);
        if (Number.isInteger(port)) segment.ports.push(port);
        index += 2;
        continue;
      }
      if (token.startsWith('-')) {
        const inline = token.match(/^--port=(\d+)$/);
        if (inline) segment.ports.push(Number(inline[1]));
        index++;
        continue;
      }
      // Runner verbs (nodemon, pm2, deno, bun) precede the file they start.
      if (RUNNER_VERBS.has(token) && !segment.targetToken && !MODULE_RUNNERS.has(name)) {
        index++;
        continue;
      }
      segment.targetToken = token;
      break;
    }
    return segment;
  }
  segment.targetToken = runner;
  return segment;
}

/** Split a script into shell segments and describe each one. */
export function parseScriptCommand(command) {
  const segments = [];
  let cwd = null;
  for (const raw of String(command ?? '').split(SEGMENT_SPLIT_RE)) {
    const tokens = tokenize(raw);
    if (!tokens.length) continue;
    if (tokens[0] === 'cd') {
      cwd = tokens[1] ?? null;
      continue;
    }
    const segment = analyzeSegment(tokens);
    segment.cwd = cwd;
    segments.push(segment);
  }
  return segments;
}

// --- per-file signals -------------------------------------------------------
function collectPorts(text, patterns) {
  const ports = new Set();
  for (const regex of patterns) {
    for (const match of text.matchAll(regex)) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port > 0 && port < 65536) ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

// FW-13: the generic `port:` pattern must not claim a database/cache client connection
// port (e.g. Redis 6379) as the application's own listen port.
const CLIENT_PORT_CONTEXT_RE = /(?:redis|mongo|mysql|postgres|postgre|amqp|memcach|elasticsearch|createClient|createConnection|new\s+(?:Redis|Client|Pool|MongoClient)|\.connect\s*\()/i;
function collectJsPorts(text) {
  const ports = new Set();
  for (let i = 0; i < JS_PORT_PATTERNS.length; i++) {
    for (const match of text.matchAll(JS_PORT_PATTERNS[i])) {
      const port = Number(match[1]);
      if (!Number.isInteger(port) || port <= 0 || port >= 65536) continue;
      if (i === JS_PORT_PATTERNS.length - 1) {
        const before = text.slice(Math.max(0, match.index - 80), match.index);
        if (CLIENT_PORT_CONTEXT_RE.test(before)) continue;
      }
      ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

function jsSignals(text, specifiers) {
  const frameworks = [];
  let queueImport = false;
  let cliImport = false;
  let serverModule = false;
  for (const specifier of specifiers) {
    const framework = jsFrameworkForSpecifier(specifier);
    if (framework) {
      if (!frameworks.includes(framework.id)) frameworks.push(framework.id);
      if (QUEUE_CATEGORIES.has(framework.category)) queueImport = true;
    }
    const name = packageNameOf(specifier);
    if (CLI_PACKAGES.has(name) || name.startsWith('@oclif/')) cliImport = true;
    if (JS_SERVER_MODULE_RE.test(name)) serverModule = true;
  }
  const server = [];
  for (const [regex, kind] of JS_INIT_PATTERNS) {
    for (const match of text.matchAll(regex)) {
      if (kind === 'create-server' && !serverModule) continue;
      if (server.length < 24) server.push({ kind, line: lineAt(text, match.index) });
    }
  }
  // Worker evidence separates consumers from code that merely enqueues jobs: an
  // import of a queue library alone is weak and never qualifies by itself.
  let worker = 0;
  if (queueImport) worker += 1;
  if (/\bparentPort\.on\s*\(\s*['"]message['"]/.test(text)) worker += 2;
  if (/\bprocess\.on\s*\(\s*['"]message['"]/.test(text)) worker += 1;
  if (/^\s*while\s*\(\s*(?:true|1)\s*\)/m.test(text) && /\b(?:sleep|delay|setTimeout|wait)\s*\(/.test(text)) worker += 1;
  if (queueImport && /\.(?:process|work)\s*\(\s*(?:async\s*)?[\w(]/.test(text)) worker += 2;
  if (/\bnew\s+(?:Worker|QueueWorker)\s*\(/.test(text) && (queueImport || /\bworker_threads\b/.test(text))) worker += 2;
  const cli = /^#![^\n]*\b(?:node|bun|deno)\b/.test(text) || cliImport;
  return { frameworks, server, ports: collectJsPorts(text), worker, cli };
}

function pySignals(text, specifiers) {
  const frameworks = [];
  for (const specifier of specifiers) {
    const framework = pyFrameworkFor(specifier);
    if (framework && !frameworks.includes(framework.id)) frameworks.push(framework.id);
  }
  const web = [];
  for (const match of text.matchAll(PY_WEB_INIT)) {
    if (web.length < 24) web.push({ framework: match[1].toLowerCase(), line: lineAt(text, match.index) });
  }
  const celery = [...text.matchAll(PY_CELERY_INIT)].map((match) => lineAt(text, match.index));
  const django = PY_DJANGO_STRONG.some((regex) => regex.test(text)) ? 'strong' : (PY_URLPATTERNS.test(text) ? 'urls' : null);
  return {
    frameworks, web, celery, django,
    ports: collectPorts(text, PY_PORT_PATTERNS),
    taskDecorators: (text.match(PY_TASK_DECORATOR) ?? []).length,
    loop: PY_LOOP_RE.test(text) && PY_SLEEP_RE.test(text),
    mainGuard: PY_MAIN_GUARD.test(text),
  };
}

const JS_IMPORT_RE = /(?:^|[^\w$])(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]|^\s*import\s*\(\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;
const PY_IMPORT_RE = /^[ \t]*(?:from\s+([.\w]+)\s+import\b|import\s+([\w.]+))/gm;

/** Import specifiers of a file, preferring cached structural facts over a text scan. */
function importSpecifiers(file, text, facts) {
  const cached = facts?.[file]?.imports;
  if (Array.isArray(cached) && cached.length) {
    return cached.map((entry) => {
      const specifier = String(entry.specifier ?? '');
      const python = PY_RE.test(file) || entry.python === true;
      return { specifier, python, level: python ? (specifier.match(/^\.+/) ?? [''])[0].length : 0 };
    });
  }
  const out = [];
  if (PY_RE.test(file)) {
    for (const match of text.matchAll(PY_IMPORT_RE)) {
      const specifier = match[1] ?? match[2];
      out.push({ specifier, python: true, level: (specifier.match(/^\.+/) ?? [''])[0].length });
    }
  } else {
    for (const match of text.matchAll(JS_IMPORT_RE)) out.push({ specifier: match[1] ?? match[2] ?? match[3], python: false, level: 0 });
  }
  return out;
}

// --- configuration file kinds ----------------------------------------------
const CONFIG_KINDS = [
  [/^[jt]sconfig(?:\.[^/]+)?\.json$/i, 'compiler'],
  [/^next\.config\.[cm]?[jt]s$/i, 'next'],
  [/^vite\.config\.[cm]?[jt]s$/i, 'vite'],
  [/^(?:nuxt|svelte|astro|remix|vue)\.config\.[cm]?[jt]s$|^angular\.json$/i, 'frontend'],
  [/^Dockerfile$|^Dockerfile\..+$|\.Dockerfile$|^Containerfile$/i, 'dockerfile'],
  [/^(?:docker-)?compose(?:\.[\w-]+)*\.ya?ml$/i, 'compose'],
  [/^procfile$/i, 'procfile'],
  [/^vercel\.json$/i, 'vercel'],
  [/^netlify\.toml$|^now\.json$/i, 'netlify'],
  [/^fly\.toml$/i, 'fly'],
  [/^render\.yaml$/i, 'render'],
  [/^railway\.(?:json|toml)$/i, 'railway'],
  [/^app\.yaml$/i, 'appengine'],
  [/^serverless\.(?:yml|yaml)$/i, 'serverless'],
  [/^ecosystem\.config\.[cm]?[jt]s$/i, 'pm2'],
  [/^pnpm-workspace\.yaml$/i, 'pnpm-workspace'],
  [/^lerna\.json$/i, 'lerna'],
  [/^turbo\.json$/i, 'turbo'],
  [/^nx\.json$/i, 'nx'],
  [/^rush\.json$/i, 'rush'],
];
const configFileKind = (base) => CONFIG_KINDS.find(([regex]) => regex.test(base))?.[1] ?? null;

function dependencyNames(packageJson) {
  const names = new Set();
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = packageJson?.[section];
    if (deps && typeof deps === 'object' && !Array.isArray(deps)) for (const name of Object.keys(deps)) names.add(name);
  }
  return names;
}

function globToRegExp(pattern) {
  let source = '';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '{') {
      const end = pattern.indexOf('}', index);
      const alternatives = pattern.slice(index + 1, end < 0 ? pattern.length : end).split(',').map((part) => part.trim()).filter(Boolean);
      source += `(?:${alternatives.map((part) => globToRegExp(part).source.slice(1, -1)).join('|')})`;
      if (end >= 0) index = end;
    } else if (char === '*') {
      if (pattern[index + 1] === '*') {
        index++;
        if (pattern[index + 1] === '/') {
          index++;
          source += '(?:[^/]+/)*';
        } else source += '.*';
      } else source += '[^/]*';
    } else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

function collectExportTargets(field, out = []) {
  if (typeof field === 'string') out.push(field);
  else if (Array.isArray(field)) for (const item of field) collectExportTargets(item, out);
  else if (field && typeof field === 'object') for (const value of Object.values(field)) collectExportTargets(value, out);
  return out.filter((target) => !target.includes('*'));
}

/** Resolve a script target token to an indexed source file, relative to a directory. */
function resolveEntry(ctx, root, token, moduleForm = false) {
  if (!token || typeof token !== 'string' || token.startsWith('-') || /\s/.test(token)) return null;
  if (moduleForm) {
    const module = token.split(':')[0];
    if (!/^[\w.]+$/.test(module)) return null;
    const base = joinDir(root, module.replace(/\./g, '/'));
    return [`${base}.py`, `${base}/__init__.py`].find((candidate) => ctx.fileSet.has(candidate)) ?? null;
  }
  if (!/^[\w@/.:-]+$/.test(token)) return null;
  const base = joinDir(root, token);
  if (base.startsWith('..')) return null;
  // Entry points are source files; never scripts that resolve to data or manifests.
  const isSource = (candidate) => SOURCE_RE.test(candidate) && ctx.fileSet.has(candidate);
  if (isSource(base)) return base;
  const candidates = [base, ...JS_EXTS.map((ext) => `${base}${ext}`), `${base}.py`,
    ...JS_EXTS.map((ext) => `${base}/index${ext}`)];
  return candidates.find(isSource) ?? null;
}

// ---------------------------------------------------------------------------
// Discovery

function buildContext(files, options) {
  const input = Object.create(null);
  for (const [raw, text] of Object.entries(files ?? {})) {
    const file = cleanPath(raw);
    if (file && !file.startsWith('/') && !file.split('/').includes('..')) input[file] = String(text ?? '');
  }
  const paths = Object.keys(input).sort();
  const fileSet = new Set(paths);
  const facts = options.facts ?? null;
  const childDirs = new Map();
  const childFiles = new Map();
  const allDirs = new Set(['']);
  for (const file of paths) {
    const parts = file.split('/');
    for (let index = 1; index < parts.length; index++) {
      allDirs.add(parts.slice(0, index).join('/'));
      mapAdd(childDirs, parts.slice(0, index - 1).join('/'), parts[index - 1]);
    }
    mapAdd(childFiles, dirOf(file), baseOf(file));
  }
  const jsPaths = paths.filter((file) => JS_RE.test(file));
  const pyPaths = paths.filter((file) => PY_RE.test(file));
  const sourcePaths = paths.filter((file) => SOURCE_RE.test(file));

  // Per-file signals, reused by content hash across incremental analyses.
  const signals = Object.create(null);
  const prior = options.previous?.signals ?? null;
  for (const file of sourcePaths) {
    const digest = options.hashes?.[file] ?? sha256(input[file]);
    if (prior?.[file]?.hash === digest) {
      signals[file] = prior[file];
      continue;
    }
    const text = input[file];
    const specifiers = importSpecifiers(file, text, facts).map((entry) => entry.specifier);
    signals[file] = { hash: digest, ...(PY_RE.test(file) ? pySignals(text, specifiers) : jsSignals(text, specifiers)) };
  }

  // Python package structure: a valid import root is a directory that is not itself a
  // package and is not enclosed by one. The repository root is always a candidate.
  const packageDirs = new Set(pyPaths.filter((file) => baseOf(file) === '__init__.py').map(dirOf));
  const pyModuleDirs = new Set(pyPaths.map(dirOf));
  const enclosedByPackage = (dir) => {
    for (let current = dirOf(dir); current; current = dirOf(current)) if (packageDirs.has(current)) return true;
    return false;
  };
  const isPythonRoot = (dir) => {
    if (dir === '') return true;
    if (packageDirs.has(dir) || enclosedByPackage(dir)) return false;
    return pyModuleDirs.has(dir) || [...(childDirs.get(dir) ?? [])].some((name) => packageDirs.has(`${dir}/${name}`));
  };

  return {
    input, paths, fileSet, facts, childDirs, childFiles, allDirs, jsPaths, pyPaths, sourcePaths, signals,
    packageDirs, isPythonRoot,
    npmManifests: new Map(), pythonManifests: new Map(), configFiles: [],
    workspaces: [], workspaceDeclarations: new Map(),
    boundaries: new Map(), nextRoots: new Map(),
  };
}

function nearest(ctx, dir, has) {
  for (let current = dir; ; current = dirOf(current)) {
    if (has(current)) return current;
    if (!current) return null;
  }
}

function filesIn(ctx, dir, regex) {
  return sorted(ctx.childFiles.get(dir) ?? []).filter((name) => regex.test(name)).map((name) => (dir ? `${dir}/${name}` : name));
}

function evidenceFiles(ctx, root, files) {
  return files.filter((file) => !evidenceExclusion(relativeTo(root, file)));
}

function languageOf(files) {
  return files.some((file) => TS_RE.test(file)) ? 'typescript' : 'javascript';
}

const specifiersOf = (ctx, file) => importSpecifiers(file, ctx.input[file], ctx.facts);

/** Get or create the boundary under construction for a root directory. */
function boundary(ctx, root) {
  let record = ctx.boundaries.get(root);
  if (!record) {
    ctx.boundaries.set(root, record = {
      root, manifest: null, ecosystem: null, name: null, frameworks: new Map(), scripts: [],
      evidence: [], units: [], configs: {}, deps: new Set(), deployments: [], infraPorts: new Set(), internalPorts: new Set(), launch: [],
    });
    for (const entry of ctx.configFiles) {
      if (entry.dir === root && record.configs[entry.kind] === undefined) record.configs[entry.kind] = entry.file;
    }
  }
  return record;
}

function addFramework(record, id, category, via, file) {
  let entry = record.frameworks.get(id);
  if (!entry) record.frameworks.set(id, entry = { id, category, via: new Set(), files: new Set() });
  entry.via.add(via);
  if (file) entry.files.add(file);
}
function addEvidence(record, evidence) {
  if (record.evidence.length >= 40) return;
  if (record.evidence.some((item) => item.file === evidence.file && item.kind === evidence.kind && item.line === evidence.line)) return;
  record.evidence.push(evidence);
}
function addUnit(record, unit) {
  const key = `${unit.role}\0${unit.entryFiles[0]?.file ?? ''}`;
  const existing = record.units.find((item) => `${item.role}\0${item.entryFiles[0]?.file ?? ''}` === key);
  if (existing) {
    for (const entry of unit.entryFiles) if (!existing.entryFiles.some((item) => item.file === entry.file)) existing.entryFiles.push(entry);
    for (const item of unit.evidence) addEvidence(existing, item);
    return existing;
  }
  record.units.push(unit);
  return unit;
}
function makeUnit(record, { role, kind, appType, framework, language, runtime, entryFiles, evidence = [], confidence, name }) {
  return addUnit(record, {
    role, kind, appType, framework, language, runtime, entryFiles, evidence, confidence,
    name: name ?? record.name ?? (baseOf(record.root) || 'application'),
  });
}

const frameworkIdsOf = (record, categories) => [...record.frameworks.values()].filter((entry) => categories.has(entry.category)).map((entry) => entry.id);
function primaryFramework(record, categories) {
  return frameworkIdsOf(record, categories)
    .sort((a, b) => Number(record.frameworks.get(b).via.has('dependency')) - Number(record.frameworks.get(a).via.has('dependency')) || sortByText(a, b))[0] ?? null;
}

/** Derive the identifier of a unit: containers are the boundary, other processes add their entry. */
const unitId = (root, role, entry) => (role === 'primary' ? `app:${rootToken(root)}` : `app:${rootToken(root)}#${role}:${relativeTo(root, entry)}`);

function unitName(role, entry) {
  const stem = stemOf(entry);
  if (role === 'worker') return /worker/i.test(stem) ? stem : `${stem} worker`;
  if (role === 'service') return /(?:service|server|api)/i.test(stem) ? stem : `${stem} service`;
  return stem;
}

// --- manifest registration --------------------------------------------------
function registerManifests(ctx) {
  const candidates = new Map();
  for (const file of ctx.paths) {
    const dir = dirOf(file);
    const base = baseOf(file);
    const lower = base.toLowerCase();
    if (lower === 'package.json') {
      const data = parseJsonLenient(ctx.input[file]);
      if (data) ctx.npmManifests.set(dir, { file, data });
      continue;
    }
    const kind = configFileKind(base);
    if (kind) ctx.configFiles.push({ file, dir, kind });
    if (lower === 'pyproject.toml') mapAdd(candidates, dir, { file, kind: 'pyproject', priority: 3 });
    else if (lower === 'setup.py') mapAdd(candidates, dir, { file, kind: 'setup.py', priority: 2 });
    else if (lower === 'setup.cfg') mapAdd(candidates, dir, { file, kind: 'setup.cfg', priority: 2 });
    else if (/^requirements[^/]*\.txt$/i.test(base)) mapAdd(candidates, dir, { file, kind: 'requirements', priority: 1 });
  }
  for (const [dir, entries] of candidates) {
    const best = [...entries].sort((a, b) => b.priority - a.priority || sortByText(a.file, b.file))[0];
    const requirementsOnly = best.kind === 'requirements';
    const data = requirementsOnly
      ? { name: null, version: null, dependencies: parseRequirements(ctx.input[best.file]), scripts: [], packageRoots: [], packaged: false }
      : parsePythonManifest(best.kind, ctx.input[best.file]);
    ctx.pythonManifests.set(dir, { file: best.file, data, requirementsOnly });
  }
}

function collectWorkspaces(ctx) {
  for (const [dir, { file, data }] of ctx.npmManifests) {
    const patterns = parseWorkspacePatterns(data, null);
    if (patterns.length) declareWorkspace(ctx, dir, 'npm', file, patterns);
  }
  for (const entry of ctx.configFiles) {
    const source = ctx.input[entry.file];
    if (entry.kind === 'pnpm-workspace') {
      const patterns = parseWorkspacePatterns(null, source);
      if (patterns.length) declareWorkspace(ctx, entry.dir, 'pnpm', entry.file, patterns);
    } else if (entry.kind === 'lerna' || entry.kind === 'rush') {
      const data = parseJsonLenient(source);
      declareWorkspace(ctx, entry.dir, entry.kind, entry.file, [...(Array.isArray(data?.packages) ? data.packages : [])].filter((item) => typeof item === 'string'));
    } else if (entry.kind === 'turbo' || entry.kind === 'nx') {
      declareWorkspace(ctx, entry.dir, entry.kind, entry.file, []);
    }
  }
  ctx.workspaces = [...ctx.workspaceDeclarations.values()]
    .filter((declaration) => declaration.patterns.length > 0 || declaration.tools.some((tool) => tool !== 'npm'))
    .sort((a, b) => sortByText(a.root, b.root))
    .map((declaration) => {
      const positives = declaration.patterns.filter((pattern) => !pattern.startsWith('!')).map(globToRegExp);
      const negatives = declaration.patterns.filter((pattern) => pattern.startsWith('!')).map((pattern) => globToRegExp(pattern.slice(1)));
      const members = new Set();
      for (const dir of ctx.allDirs) {
        if (dir && positives.some((regex) => regex.test(dir)) && !negatives.some((regex) => regex.test(dir))) members.add(dir);
      }
      return {
        id: `workspace:${rootToken(declaration.root)}`,
        name: declaration.root ? baseOf(declaration.root) : ctx.npmManifests.get('')?.data.name || 'workspace',
        root: declaration.root,
        tools: sorted(declaration.tools),
        files: sorted(declaration.files),
        members: sorted(members),
      };
    });
}

function declareWorkspace(ctx, root, tool, file, patterns) {
  let declaration = ctx.workspaceDeclarations.get(root);
  if (!declaration) ctx.workspaceDeclarations.set(root, declaration = { root, tools: [], files: [], patterns: [] });
  if (!declaration.tools.includes(tool)) declaration.tools.push(tool);
  declaration.files.push(file);
  declaration.patterns.push(...patterns);
}

// --- scripts ----------------------------------------------------------------
const usableScript = (script) => script.class !== 'lifecycle' && script.class !== 'test' && script.class !== 'tool';

function recordScript(record, key, command) {
  const script = { key, class: scriptKeyClass(key), command, segments: parseScriptCommand(command) };
  record.scripts.push(script);
  return script;
}

function resolveScript(script, ctx, root) {
  script.targets = script.segments
    .map((segment) => resolveEntry(ctx, segment.cwd ? joinDir(root, segment.cwd) : root, segment.targetToken, segment.moduleForm))
    .filter(Boolean);
  script.ports = script.segments.flatMap((segment) => segment.ports);
  script.preloads = script.segments.flatMap((segment) => segment.preloads).filter(Boolean);
  script.refs = script.segments.flatMap((segment) => segment.refs);
  return script;
}

function subunitRole(script, target, signal) {
  if (script.class === 'worker' || WORKER_KEY_RE.test(script.key)) return 'worker';
  if (WORKER_PATH_RE.test(target)) return 'worker';
  if ((signal?.worker ?? 0) >= 2) return 'worker';
  return null;
}

const isEntryFile = (dir, file, hasServerInit = false) => {
  const parts = relativeTo(dir, file).split('/');
  if (parts.length > 2) return false;
  if (parts.length === 2 && !SRC_DIR_NAMES.has(parts[0])) return false;
  // GG-04: a strong server initializer identifies an entry by content, even when the
  // filename (e.g. "my server.js") does not match the conventional entry-name regex.
  return hasServerInit || JS_ENTRY_NAME_RE.test(stemOf(file));
};

// A manifest inside a test or fixture directory describes test input, not a runtime
// boundary: its files belong to the application that owns the fixture directory.
const FIXTURE_DIR_RE = /(?:^|\/)(?:fixtures?|__fixtures__|tests?|__tests__|e2e|test-utils|__mocks__|__snapshots__)(?:\/|$)/i;
const isFixtureManifest = (dir) => FIXTURE_DIR_RE.test(dirOf(dir));

// --- pass 1: declared npm packages ------------------------------------------
/** Register every package manifest with its declared frameworks and resolved scripts. */
function registerNpm(ctx) {
  const npmScope = new Map();
  for (const file of ctx.jsPaths) mapAdd(npmScope, nearest(ctx, dirOf(file), (dir) => ctx.npmManifests.has(dir)), file);
  ctx.jsScope = npmScope;

  for (const [dir, { file, data }] of [...ctx.npmManifests].sort((a, b) => sortByText(a[0], b[0]))) {
    if (isFixtureManifest(dir)) continue;
    const record = boundary(ctx, dir);
    record.manifest = file;
    record.ecosystem = 'npm';
    record.name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : null;
    record.npm = data;
    for (const name of dependencyNames(data)) {
      record.deps.add(name);
      const framework = jsFrameworkForPackage(name);
      if (framework) addFramework(record, framework.id, framework.category, 'dependency', file);
    }
    if (data.scripts && typeof data.scripts === 'object' && !Array.isArray(data.scripts)) {
      for (const [key, command] of Object.entries(data.scripts)) {
        if (typeof command === 'string' && command.trim()) recordScript(record, key, command);
      }
    }
    for (const script of record.scripts) resolveScript(script, ctx, dir);
  }
}

/** Classify every package once nested code-evidence units are known. */
function decideNpmAll(ctx) {
  // Files that belong to a deeper unit discovered from code evidence are not
  // evidence for the package that encloses them.
  const nestedRoots = [...ctx.boundaries].filter(([, record]) => record.units.length > 0).map(([root]) => root);
  for (const [dir] of [...ctx.npmManifests].sort((a, b) => sortByText(a[0], b[0]))) {
    if (isFixtureManifest(dir)) continue;
    const own = (file) => !nestedRoots.some((root) => root !== dir && isUnder(root, file));
    for (const source of evidenceFiles(ctx, dir, [...(ctx.jsScope.get(dir) ?? [])]).filter(own)) {
      for (const id of ctx.signals[source].frameworks) {
        addFramework(boundary(ctx, dir), id, JS_FRAMEWORK_CATEGORY.get(id) ?? 'other', 'import', source);
      }
    }
    decideNpm(ctx, dir, boundary(ctx, dir), own);
  }
}

function binTargets(ctx, record) {
  const out = [];
  const consider = (value, name) => {
    const target = typeof value === 'string' ? resolveEntry(ctx, record.root, value) : null;
    if (target) out.push({ file: target, name });
  };
  const bin = record.npm?.bin;
  if (typeof bin === 'string') consider(bin, stemOf(record.name ?? 'bin'));
  else if (bin && typeof bin === 'object' && !Array.isArray(bin)) for (const [name, value] of Object.entries(bin)) consider(value, name);
  return out;
}

function nextEntryFiles(ctx, dir, next) {
  const entries = [];
  // FW-04: filesIn already returns directory-qualified paths; joining dir again would
  // double-prefix them (e.g. frontend/frontend/middleware.ts).
  for (const file of filesIn(ctx, dir, /^(?:middleware|proxy)\.[cm]?[jt]sx?$/i)) entries.push({ file, role: 'proxy' });
  const routerDir = next?.appDir ?? next?.pagesDir ?? null;
  const srcDir = routerDir && SRC_DIR_NAMES.has(baseOf(dirOf(routerDir))) ? dirOf(dirOf(routerDir)) : null;
  if (srcDir && srcDir !== dir) {
    for (const file of filesIn(ctx, srcDir, /^(?:middleware|proxy)\.[cm]?[jt]sx?$/i)) entries.push({ file, role: 'proxy' });
  }
  if (next?.appDir) {
    for (const file of sorted(ctx.childFiles.get(next.appDir) ?? [])) {
      if (/^(?:layout|page)\./.test(file)) entries.push({ file: `${next.appDir}/${file}`, role: stemOf(file) });
    }
  }
  // FW-15: a pages-router Next app starts from pages/index and pages/_app.
  if (next?.pagesDir) {
    for (const file of sorted(ctx.childFiles.get(next.pagesDir) ?? [])) {
      if (/^(?:index|_app)\./.test(file)) entries.push({ file: `${next.pagesDir}/${file}`, role: stemOf(file) });
    }
  }
  return entries;
}

function decideNpm(ctx, dir, record, own = () => true) {
  const data = record.npm;
  const prod = evidenceFiles(ctx, dir, [...(ctx.jsScope.get(dir) ?? [])]).filter(own);
  const launches = record.scripts.filter(usableScript);
  const startLike = launches.filter((script) => script.class === 'start' || script.class === 'dev');
  const frameworkLaunch = startLike.filter((script) => script.segments.some((segment) => segment.category === 'framework'));
  const targetLaunch = startLike.filter((script) => script.targets.length > 0);
  const serverInits = prod.filter((file) => ctx.signals[file].server.some((item) => STRONG_JS_SERVER.has(item.kind)));
  const serverFrameworks = frameworkIdsOf(record, new Set(['server']));
  const frontendFrameworks = frameworkIdsOf(record, FRONTEND_CATEGORIES);
  const queueFrameworks = frameworkIdsOf(record, new Set(['queue']));
  const next = ctx.nextRoots.get(dir);
  const isNext = record.frameworks.has('nextjs') && Boolean(next || record.configs.next ||
    frameworkLaunch.some((script) => script.segments.some((segment) => segment.framework === 'nextjs')));
  const configFramework = record.configs.next ? 'nextjs' : record.configs.vite ? 'vite' : null;
  const libraryEvidence = Boolean(data.main || data.exports || data.types || ctx.workspaces.some((item) => item.members.includes(dir)));
  const launched = new Set(targetLaunch.flatMap((script) => script.targets));
  const serverEntries = sorted(serverInits).filter((file) => isEntryFile(dir, file, true) || launched.has(file));

  const evidence = [];
  if (next?.files.length) evidence.push({ file: next.files[0], kind: 'router-convention', detail: `Next.js router directory ${next.appDir ?? next.pagesDir}` });
  for (const file of serverEntries.slice(0, 6)) {
    evidence.push({ file, line: ctx.signals[file].server[0].line, kind: 'server-initialization', detail: ctx.signals[file].server.map((item) => item.kind).slice(0, 3).join(', ') });
  }
  for (const script of [...frameworkLaunch, ...targetLaunch].slice(0, 6)) {
    evidence.push({ file: record.manifest, kind: 'script', detail: `${script.key}: ${safeCommand(script.command)}` });
  }
  for (const kind of ['next', 'vite', 'frontend']) {
    if (record.configs[kind]) evidence.push({ file: record.configs[kind], kind: 'framework-config', detail: `${kind} configuration` });
  }

  const language = languageOf(prod);
  if (isNext) {
    makeUnit(record, { role: 'primary', kind: 'application', appType: next?.apiRoutes ? 'fullstack' : 'web-app', framework: 'nextjs',
      language, runtime: 'node', entryFiles: nextEntryFiles(ctx, dir, next), evidence, confidence: 1 });
  } else if (serverFrameworks.length && serverInits.length) {
    makeUnit(record, { role: 'primary', kind: frontendFrameworks.length ? 'application' : 'service', appType: frontendFrameworks.length ? 'fullstack' : 'api',
      framework: primaryFramework(record, new Set(['server'])), language, runtime: 'node',
      entryFiles: [
        ...serverEntries.map((file) => ({ file, role: 'server' })),
        ...targetLaunch.flatMap((script) => script.targets.map((file) => ({ file, role: script.key, command: script.command }))),
      ], evidence, confidence: 0.95 });
  } else if (frontendFrameworks.length && (frameworkLaunch.length || targetLaunch.length || configFramework)) {
    const framework = configFramework ?? primaryFramework(record, FRONTEND_CATEGORIES);
    const entryFiles = targetLaunch.flatMap((script) => script.targets.map((file) => ({ file, role: script.key, command: script.command })));
    if (!entryFiles.length && typeof data.main === 'string' && framework === 'electron') {
      const main = resolveEntry(ctx, dir, data.main);
      if (main) entryFiles.push({ file: main, role: 'main' });
    }
    if (!entryFiles.length) {
      // Bundler applications without a script target start from the conventional
      // browser entry module (index.html is not part of intake).
      for (const name of ['src/main', 'src/index', 'main', 'index', 'App']) {
        const entry = resolveEntry(ctx, dir, name);
        if (entry) {
          entryFiles.push({ file: entry, role: 'entry' });
          break;
        }
      }
    }
    makeUnit(record, { role: 'primary', kind: 'application',
      appType: framework === 'electron' ? 'desktop' : framework === 'react-native' || framework === 'expo' ? 'mobile' : 'web-frontend',
      framework, language, runtime: framework === 'electron' ? 'node' : 'browser', entryFiles, evidence, confidence: 0.9 });
  } else if ((queueFrameworks.length || frameworkIdsOf(record, new Set(['worker'])).length) && targetLaunch.length) {
    makeUnit(record, { role: 'primary', kind: 'worker', appType: 'worker', framework: queueFrameworks[0] ?? null, language, runtime: 'node',
      entryFiles: targetLaunch.flatMap((script) => script.targets.map((file) => ({ file, role: script.key, command: script.command }))), evidence, confidence: 0.85 });
  } else {
    const bins = binTargets(ctx, record);
    const cli = prod.some((file) => ctx.signals[file].cli) && !libraryEvidence;
    if (bins.length || cli) {
      makeUnit(record, { role: 'primary', kind: 'cli', appType: 'cli', framework: null, language, runtime: 'node',
        entryFiles: bins.map(({ file, name }) => ({ file, role: name })), evidence, confidence: 0.9 });
    } else if (libraryEvidence && prod.length > 0) {
      const entryFiles = [];
      for (const [role, target] of [['main', data.main], ...collectExportTargets(data.exports).map((item) => ['exports', item])]) {
        const resolved = typeof target === 'string' ? resolveEntry(ctx, dir, target) : null;
        if (resolved && !entryFiles.some((item) => item.file === resolved)) entryFiles.push({ file: resolved, role });
      }
      makeUnit(record, { role: 'primary', kind: 'library', appType: 'library', framework: primaryFramework(record, FRONTEND_CATEGORIES),
        language, runtime: 'unknown', entryFiles, evidence, confidence: 0.85 });
    }
  }

  // Additional processes started from the same package.
  const primary = record.units.find((unit) => unit.role === 'primary');
  const primaryEntries = new Set(primary?.entryFiles.map((item) => item.file) ?? []);
  const seen = new Set();
  for (const script of launches) {
    for (const target of script.targets) {
      if (seen.has(target)) continue;
      const scriptEvidence = { file: record.manifest, kind: `${subunitRole(script, target, ctx.signals[target]) ?? 'service'}-script`, detail: `${script.key}: ${safeCommand(script.command)}` };
      if (subunitRole(script, target, ctx.signals[target]) === 'worker' && !(primary?.kind === 'worker' && primaryEntries.has(target))) {
        seen.add(target);
        makeUnit(record, { role: 'worker', kind: 'worker', appType: 'worker', framework: queueFrameworks[0] ?? null, language: languageOf([target]), runtime: 'node',
          entryFiles: [{ file: target, role: script.key, command: script.command }], evidence: [scriptEvidence], confidence: 0.85, name: unitName('worker', target) });
      } else if ((script.class === 'start' || script.class === 'dev') && ctx.signals[target].server.length > 0 && !primaryEntries.has(target) &&
                 (!primary || primary.framework === 'nextjs' || !['service', 'application'].includes(primary.kind))) {
        seen.add(target);
        makeUnit(record, { role: 'service', kind: 'service', appType: 'api',
          framework: ctx.signals[target].frameworks.find((id) => record.frameworks.get(id)?.category === 'server') ?? null, language: languageOf([target]), runtime: 'node',
          entryFiles: [{ file: target, role: script.key, command: script.command }],
          evidence: [scriptEvidence, { file: target, line: ctx.signals[target].server[0].line, kind: 'server-initialization', detail: 'server initialization' }],
          confidence: 0.8, name: unitName('service', target) });
      }
    }
  }
  if (primary && primary.kind !== 'cli') {
    for (const { file: target, name } of binTargets(ctx, record)) {
      if (primaryEntries.has(target)) continue;
      makeUnit(record, { role: 'cli', kind: 'cli', appType: 'cli', framework: null, language: languageOf([target]), runtime: 'node',
        entryFiles: [{ file: target, role: name }], evidence: [{ file: record.manifest, kind: 'bin-field', detail: `bin ${name}` }], confidence: 0.9, name });
    }
  }
}

// --- pass 2: Next.js conventions without a package manifest ------------------
function collectNextRoots(ctx) {
  for (const file of ctx.jsPaths) {
    const parts = file.split('/');
    // A router directory belongs to a project: the repository root, a directory that
    // declares a manifest or compiler project, or the src/ folder of such a directory.
    const projectDir = (dir) => dir === '' || ctx.npmManifests.has(dir) || ctx.configFiles.some((entry) => entry.dir === dir && entry.kind === 'compiler');
    let index = -1;
    let root = null;
    for (let at = 0; at + 1 < parts.length; at++) {
      if (parts[at] !== 'app' && parts[at] !== 'pages') continue;
      if (at === 0) {
        index = at;
        root = '';
      } else if (parts[at - 1] === 'src' && projectDir(parts.slice(0, at - 1).join('/'))) {
        index = at;
        root = parts.slice(0, at - 1).join('/');
      } else if (projectDir(parts.slice(0, at).join('/'))) {
        index = at;
        root = parts.slice(0, at).join('/');
      }
      if (index >= 0) break;
    }
    if (index < 0) continue;
    const stem = stemOf(file);
    const special = parts[index] === 'app'
      ? NEXT_APP_SPECIAL.has(stem)
      : /\.(?:[jt]sx?)$/i.test(file) && (!stem.startsWith('_') || NEXT_PAGES_SPECIAL.has(stem));
    if (!special) continue;
    let record = ctx.nextRoots.get(root);
    if (!record) ctx.nextRoots.set(root, record = { root, appDir: null, pagesDir: null, apiRoutes: 0, files: [] });
    if (parts[index] === 'app') {
      record.appDir = parts.slice(0, index + 1).join('/');
      if (stem === 'route') record.apiRoutes++;
    } else {
      record.pagesDir = parts.slice(0, index + 1).join('/');
      if (parts[index + 1] === 'api') record.apiRoutes++;
    }
    // Prefer the shallowest page/layout as representative evidence.
    if (['page', 'layout'].includes(stem) && record.files.length < 4) record.files.push(file);
  }
  for (const record of ctx.nextRoots.values()) record.files.sort((a, b) => a.split('/').length - b.split('/').length || sortByText(a, b));
}

function passNextConventions(ctx) {
  for (const next of [...ctx.nextRoots.values()].sort((a, b) => sortByText(a.root, b.root))) {
    if (ctx.npmManifests.has(next.root)) continue;
    const manifestDir = nearest(ctx, next.root, (dir) => ctx.npmManifests.has(dir));
    const byDependency = manifestDir !== null && [...dependencyNames(ctx.npmManifests.get(manifestDir).data)].some((name) => jsFrameworkForPackage(name)?.id === 'nextjs');
    const byImport = ctx.jsPaths.some((file) => isUnder(next.root, file) && ctx.signals[file].frameworks.includes('nextjs'));
    if (!byDependency && !byImport) continue;
    const record = boundary(ctx, next.root);
    addFramework(record, 'nextjs', 'frontend', 'convention', next.files[0]);
    const prod = evidenceFiles(ctx, next.root, ctx.jsPaths.filter((file) => isUnder(next.root, file)));
    const evidence = [{ file: next.files[0], kind: 'router-convention', detail: `Next.js router directory ${next.appDir ?? next.pagesDir}` }];
    makeUnit(record, { role: 'primary', kind: 'application', appType: next.apiRoutes ? 'fullstack' : 'web-app', framework: 'nextjs',
      language: languageOf(prod), runtime: 'node', entryFiles: nextEntryFiles(ctx, next.root, next), evidence,
      confidence: record.configs.next ? 0.8 : 0.6 });
  }
}

// --- pass 3: JavaScript servers and workers identified by their own code -------
// Directory names that hold source of an enclosing application rather than a
// separately runnable project.
const CODE_DIR_NAMES = new Set([
  'src', 'source', 'lib', 'libs', 'routes', 'api', 'handlers', 'controllers', 'middleware', 'server', 'app', 'pages',
  'public', 'components', 'hooks', 'features', 'modules', 'utils', 'helpers', 'core', 'common', 'config', 'services',
  'internal', 'shared', 'contexts', 'types', 'constants', 'stores', 'commands', 'domains', 'repositories',
]);

/** The nested project directory of an entry file inside a package, when it is one. */
function nestedProjectDir(manifestDir, file, hasStrongServer = false) {
  const dir = dirOf(file);
  const project = SRC_DIR_NAMES.has(baseOf(dir)) ? dirOf(dir) : dir;
  if (project === '' || project === manifestDir) return null;
  const underCodeDir = relativeTo(manifestDir, project).split('/').some((part) => CODE_DIR_NAMES.has(part));
  // FW-12: a directory that itself initializes a server is a separate runnable unit even
  // when it lives under a conventional source directory such as services/.
  if (underCodeDir && !hasStrongServer) return null;
  return project;
}

function projectRootForServer(ctx, file) {
  const root = nearest(ctx, dirOf(file), (dir) => ['compiler', 'dockerfile', 'next', 'vite'].some((kind) => boundary(ctx, dir).configs[kind]));
  if (root !== null) return root;
  const dir = dirOf(file);
  // A server in <project>/src is rooted at the project directory when that
  // directory holds more than the source folder.
  return SRC_DIR_NAMES.has(baseOf(dir)) && (ctx.childDirs.get(dirOf(dir))?.size ?? 0) > 1 ? dirOf(dir) : dir;
}

function passJsCodeEvidence(ctx) {
  const roots = new Map();
  const add = (root, file, role) => {
    let bucket = roots.get(root);
    if (!bucket) roots.set(root, bucket = new Map());
    bucket.set(file, role);
  };
  for (const file of ctx.jsPaths) {
    if (evidenceExclusion(file)) continue;
    const signal = ctx.signals[file];
    const server = signal.server.some((item) => STRONG_JS_SERVER.has(item.kind));
    if (!server && signal.worker < 2) continue;
    const manifestDir = nearest(ctx, dirOf(file), (dir) => ctx.npmManifests.has(dir));
    if (manifestDir === null) {
      add(projectRootForServer(ctx, file), file, server ? 'server' : 'worker');
      continue;
    }
    // Inside a package, an entry-like file in a dedicated nested directory is a
    // separate process unless one of the package's own scripts already starts it.
    const launched = boundary(ctx, manifestDir).scripts.some((script) => usableScript(script) && script.targets.includes(file));
    // GG-04: a strong server initializer is an entry by content even with an unconventional
    // filename (e.g. a space); worker-only files still need an entry-like name.
    if (launched || (!server && !JS_ENTRY_NAME_RE.test(stemOf(file)))) continue;
    const project = nestedProjectDir(manifestDir, file, server);
    if (project !== null && !ctx.npmManifests.has(project)) add(project, file, server ? 'server' : 'worker');
  }
  for (const [root, entries] of [...roots].sort((a, b) => sortByText(a[0], b[0]))) {
    if (ctx.npmManifests.has(root)) continue;
    const record = boundary(ctx, root);
    const ordered = sorted([...entries.keys()]);
    for (const file of ordered) for (const id of ctx.signals[file].frameworks) addFramework(record, id, JS_FRAMEWORK_CATEGORY.get(id) ?? 'other', 'import', file);
    const servers = ordered.filter((file) => entries.get(file) === 'server');
    makeUnit(record, { role: 'primary', kind: servers.length ? 'service' : 'worker', appType: servers.length ? 'api' : 'worker',
      framework: servers.length ? primaryFramework(record, new Set(['server'])) : primaryFramework(record, QUEUE_CATEGORIES),
      language: languageOf(ordered), runtime: 'node', entryFiles: ordered.map((file) => ({ file, role: entries.get(file) })),
      evidence: ordered.slice(0, 6).map((file) => (servers.includes(file)
        ? { file, line: ctx.signals[file].server[0].line, kind: 'server-initialization', detail: ctx.signals[file].server.map((item) => item.kind).slice(0, 3).join(', ') }
        : { file, kind: 'worker-entry', detail: 'background worker entry' })),
      confidence: record.configs.compiler || record.configs.dockerfile ? 0.75 : 0.6 });
  }
}

// --- pass 4: Python applications --------------------------------------------
function pythonRootAncestors(ctx, dir) {
  const roots = [];
  // The file's own directory qualifies when it is not itself a package.
  for (let current = dir; ; current = dirOf(current)) {
    if (ctx.isPythonRoot(current)) roots.push(current);
    if (!current) break;
  }
  return roots;
}

/** Number of local absolute imports of `files` that resolve from a candidate root. */
function pyImportScore(ctx, root, files) {
  let score = 0;
  for (const file of files) {
    for (const entry of importSpecifiers(file, ctx.input[file], ctx.facts)) {
      if (!entry.python || entry.level) continue;
      const base = `${root ? `${root}/` : ''}${entry.specifier.replace(/\./g, '/')}`;
      if (ctx.fileSet.has(`${base}.py`) || ctx.fileSet.has(`${base}/__init__.py`)) score++;
    }
  }
  return score;
}

/** The import root that best explains the imports around a Python file. */
function pyCodeRoot(ctx, file) {
  const roots = pythonRootAncestors(ctx, dirOf(file));
  const local = roots[0] ?? '';
  const files = ctx.pyPaths.filter((candidate) => isUnder(local, candidate) && !isTestPath(candidate));
  let best = local;
  let bestScore = -1;
  for (const root of roots) {
    const score = pyImportScore(ctx, root, files);
    if (score > bestScore) {
      best = root;
      bestScore = score;
    }
  }
  return { root: best, files };
}

function pythonRootsFor(ctx, root, record) {
  const roots = [root];
  for (const relative of ['src', ...(record.pythonManifest?.data.packageRoots ?? [])]) {
    const dir = joinDir(root, relative);
    if (dir && !roots.includes(dir) && ctx.isPythonRoot(dir)) roots.push(dir);
  }
  return sorted(roots);
}

function passPython(ctx) {
  const pythonScope = new Map();
  for (const file of ctx.pyPaths) mapAdd(pythonScope, nearest(ctx, dirOf(file), (dir) => ctx.pythonManifests.has(dir)), file);
  ctx.pyScope = pythonScope;

  for (const [dir, manifest] of ctx.pythonManifests) {
    if (isFixtureManifest(dir)) continue;
    const record = boundary(ctx, dir);
    if (!record.manifest) {
      record.manifest = manifest.file;
      record.ecosystem = 'pypi';
      record.name = manifest.data.name;
    }
    record.pythonManifest = manifest;
    for (const name of manifest.data.dependencies) {
      record.deps.add(name);
      const framework = pyFrameworkFor(name);
      if (framework) addFramework(record, framework.id, framework.category, 'dependency', manifest.file);
    }
  }

  const inits = new Map();
  const initsFor = (root) => {
    let entry = inits.get(root);
    if (!entry) inits.set(root, entry = { web: new Map(), django: new Set(), celery: new Set() });
    return entry;
  };
  for (const file of ctx.pyPaths) {
    if (evidenceExclusion(file)) continue;
    const signal = ctx.signals[file];
    const manage = baseOf(file) === 'manage.py';
    const django = manage || signal.django === 'strong';
    if (!signal.web.length && !signal.celery.length && !django) continue;
    const code = pyCodeRoot(ctx, file);
    const scopeDir = nearest(ctx, dirOf(file), (dir) => ctx.pythonManifests.has(dir));
    // A src/ or declared package layout keeps the manifest directory as the boundary.
    const declaredLayout = scopeDir !== null && code.root !== scopeDir && isUnder(scopeDir, code.root) && pythonRootsFor(ctx, scopeDir, boundary(ctx, scopeDir)).includes(code.root);
    // Otherwise a declared project boundary wins only when it explains the local
    // imports at least as well as the root the code itself implies.
    const root = scopeDir !== null && scopeDir !== code.root && (declaredLayout ||
      pyImportScore(ctx, scopeDir, code.files) > pyImportScore(ctx, code.root, code.files)) ? scopeDir : code.root;
    const entry = initsFor(root);
    for (const item of signal.web) entry.web.set(file, item);
    if (django) entry.django.add(file);
    if (signal.celery.length) entry.celery.add(file);
  }
  for (const [dir, manifest] of ctx.pythonManifests) {
    if (manifest.data.scripts.length) initsFor(dir).cli = manifest.data.scripts;
  }

  for (const root of sorted(inits.keys())) {
    const entry = inits.get(root);
    const record = boundary(ctx, root);
    for (const file of [...entry.web.keys(), ...entry.django, ...entry.celery]) {
      for (const id of ctx.signals[file].frameworks) addFramework(record, id, PY_FRAMEWORK_CATEGORY.get(id) ?? 'other', 'import', file);
    }
    const taken = (file) => record.units.some((unit) => unit.entryFiles.some((item) => item.file === file));
    // A boundary that already has a container (for example a JavaScript application
    // with Python code beside it) hosts the Python unit as a separate process.
    const role = record.units.some((unit) => unit.role === 'primary') ? 'service' : 'primary';
    if (entry.web.size || entry.django.size) {
      const djangoOnly = !entry.web.size;
      const web = [...entry.web].sort((a, b) => sortByText(a[0], b[0]));
      const framework = web[0]?.[1].framework ?? 'django';
      const declared = record.frameworks.get(framework)?.via.has('dependency') ?? false;
      const evidence = [
        ...web.slice(0, 6).map(([file, item]) => ({ file, line: item.line, kind: 'web-initialization', detail: `${item.framework} application` })),
        ...sorted(entry.django).slice(0, 4).map((file) => ({ file, kind: baseOf(file) === 'manage.py' ? 'manage-py' : 'django-settings', detail: 'Django project' })),
      ];
      const confidence = record.pythonManifest && !record.pythonManifest.requirementsOnly ? 0.95 : declared ? 0.9 : 0.75;
      if (djangoOnly || web.length <= 1) {
        makeUnit(record, { role, kind: djangoOnly ? 'application' : 'service', appType: djangoOnly ? 'web-app' : 'api',
          framework, language: 'python', runtime: 'python',
          entryFiles: [
            ...sorted(entry.django).map((file) => ({ file, role: 'project' })),
            ...web.map(([file]) => ({ file, role: 'server' })),
          ], evidence, confidence,
          name: role === 'primary' ? undefined : unitName('service', web[0]?.[0] ?? [...entry.django][0]) });
      } else {
        // FW-11: distinct web-initializer files under one root manifest are separate
        // services, not a single merged application. The first inherits the boundary
        // role; each additional initializer becomes its own service process.
        for (let i = 0; i < web.length; i++) {
          const [file, item] = web[i];
          const unitRole = i === 0 ? role : 'service';
          const fw = item.framework;
          const decl = record.frameworks.get(fw)?.via.has('dependency') ?? false;
          makeUnit(record, { role: unitRole, kind: 'service', appType: 'api', framework: fw, language: 'python', runtime: 'python',
            entryFiles: [
              ...(i === 0 ? sorted(entry.django).map((d) => ({ file: d, role: 'project' })) : []),
              { file, role: 'server' },
            ],
            evidence: [{ file, line: item.line, kind: 'web-initialization', detail: `${item.framework} application` }],
            confidence: record.pythonManifest && !record.pythonManifest.requirementsOnly ? 0.95 : decl ? 0.9 : 0.75,
            name: unitRole === 'primary' ? undefined : unitName('service', file) });
        }
      }
    }
    for (const file of sorted(entry.celery)) {
      if (taken(file)) continue;
      const asPrimary = !record.units.some((unit) => unit.role === 'primary');
      makeUnit(record, { role: asPrimary ? 'primary' : 'worker', kind: 'worker', appType: 'worker', framework: 'celery', language: 'python', runtime: 'python',
        entryFiles: [{ file, role: 'worker' }], evidence: [{ file, line: ctx.signals[file].celery[0], kind: 'celery-application', detail: 'Celery application' }],
        confidence: 0.85, name: asPrimary ? undefined : unitName('worker', file) });
    }
    if (entry.cli?.length && !record.units.length) {
      const entryFiles = entry.cli.map((script) => ({ file: resolveEntry(ctx, root, script.target.split(':')[0], true), role: script.name })).filter((item) => item.file);
      if (entryFiles.length) {
        makeUnit(record, { role: 'primary', kind: 'cli', appType: 'cli', framework: null, language: 'python', runtime: 'python', entryFiles,
          evidence: [{ file: record.pythonManifest.file, kind: 'console-script', detail: entry.cli.map((script) => script.name).join(', ') }], confidence: 0.9 });
      }
    } else if (!record.units.length && record.pythonManifest?.data.packaged && evidenceFiles(ctx, root, ctx.pyPaths.filter((file) => isUnder(root, file))).length) {
      makeUnit(record, { role: 'primary', kind: 'library', appType: 'library', framework: primaryFramework(record, new Set(['server', 'cli'])),
        language: 'python', runtime: 'unknown', entryFiles: [],
        evidence: [{ file: record.pythonManifest.file, kind: 'python-package', detail: 'packaged Python project' }], confidence: 0.7 });
    }
    if (record.units.some((unit) => unit.language === 'python')) record.pythonRoots = pythonRootsFor(ctx, root, record);
  }

  // Packaged Python projects without runtime evidence are shared libraries.
  const pythonUnitRoots = [...ctx.boundaries].filter(([, record]) => record.units.some((unit) => unit.language === 'python')).map(([root]) => root);
  for (const [dir, manifest] of [...ctx.pythonManifests].sort((a, b) => sortByText(a[0], b[0]))) {
    if (isFixtureManifest(dir) || !manifest.data.packaged) continue;
    const record = boundary(ctx, dir);
    if (record.units.length) continue;
    const own = (file) => isUnder(dir, file) && !pythonUnitRoots.some((root) => root !== dir && isUnder(root, file));
    const sources = evidenceFiles(ctx, dir, ctx.pyPaths.filter(own));
    if (!sources.length) continue;
    makeUnit(record, { role: 'primary', kind: 'library', appType: 'library', framework: primaryFramework(record, new Set(['server', 'cli'])),
      language: 'python', runtime: 'unknown', entryFiles: [],
      evidence: [{ file: manifest.file, kind: 'python-package', detail: 'packaged Python project' }], confidence: 0.7 });
    record.pythonRoots = pythonRootsFor(ctx, dir, record);
  }
}

// --- pass 5: deployment and process definitions ------------------------------
function passDeploymentDefinitions(ctx) {
  // Dockerfiles named by a Compose build belong to that service's build context.
  const contextByDockerfile = new Map();
  for (const entry of ctx.configFiles) {
    if (entry.kind !== 'compose') continue;
    for (const service of parseComposeLaunch(ctx.input[entry.file])) {
      if (!service.buildContext || !service.dockerfile) continue;
      contextByDockerfile.set(joinDir(joinDir(entry.dir, service.buildContext), service.dockerfile), joinDir(entry.dir, service.buildContext));
    }
  }

  const boundaryRootFor = (dir) => {
    let best = null;
    for (const root of ctx.boundaries.keys()) if (isUnder(root, dir) && (!best || root.length > best.length)) best = root;
    return best;
  };
  const hasUnits = (root) => root !== null && (ctx.boundaries.get(root)?.units.length ?? 0) > 0;
  const attach = (root, deployment, ports = [], launch = null, internalPorts = []) => {
    if (!hasUnits(root)) return;
    const record = boundary(ctx, root);
    if (!record.deployments.some((item) => item.file === deployment.file && item.name === deployment.name)) record.deployments.push(deployment);
    for (const port of ports) record.infraPorts.add(port);
    for (const port of internalPorts) record.internalPorts.add(port);
    if (launch) record.launch.push(launch);
  };
  const launchFromCommand = (root, command) => {
    for (const segment of parseScriptCommand(command)) {
      if (segment.category === 'tool' || !segment.targetToken) continue;
      const target = resolveEntry(ctx, segment.cwd ? joinDir(root, segment.cwd) : root, segment.targetToken, segment.moduleForm);
      if (target) return { file: target, ports: segment.ports };
    }
    return null;
  };
  // An image or process definition that starts source code is evidence of a runnable
  // unit when nothing else declared one.
  const unitFromLaunch = (root, launch, evidence, kind, confidence) => {
    if (hasUnits(root) || !launch || evidenceExclusion(launch.file)) return;
    const record = boundary(ctx, root);
    for (const id of ctx.signals[launch.file].frameworks) {
      addFramework(record, id, PY_RE.test(launch.file) ? PY_FRAMEWORK_CATEGORY.get(id) ?? 'other' : JS_FRAMEWORK_CATEGORY.get(id) ?? 'other', 'import', launch.file);
    }
    const python = PY_RE.test(launch.file);
    const worker = python
      ? ctx.signals[launch.file].celery.length > 0 || ctx.signals[launch.file].loop
      : ctx.signals[launch.file].worker >= 2;
    makeUnit(record, { role: 'primary', kind: worker ? 'worker' : 'service', appType: worker ? 'worker' : 'api',
      framework: primaryFramework(record, new Set(['server'])), language: python ? 'python' : languageOf([launch.file]), runtime: python ? 'python' : 'node',
      entryFiles: [{ file: launch.file, role: kind }], evidence, confidence });
    if (python) record.pythonRoots = pythonRootsFor(ctx, root, record);
  };

  for (const entry of ctx.configFiles) {
    const source = ctx.input[entry.file];
    if (entry.kind === 'dockerfile') {
      const meta = parseDockerfileLaunch(source);
      const contextDir = contextByDockerfile.get(entry.file) ?? entry.dir;
      const command = [meta.entrypoint, meta.command].filter(Boolean).join(' ').replace(/^\[|\]$/g, '').replace(/","/g, ' ');
      const launch = command ? launchFromCommand(contextDir, command) : null;
      attach(boundaryRootFor(contextDir), { file: entry.file, kind: 'dockerfile', name: null }, meta.exposed, launch);
      unitFromLaunch(normalizeDir(contextDir), launch, [{ file: entry.file, kind: 'dockerfile-command', detail: safeCommand(command) }], 'docker-command', 0.6);
      // A Dockerfile beside already-identified source still corroborates that unit.
      if (launch && !hasUnits(normalizeDir(contextDir))) {
        const record = boundary(ctx, normalizeDir(contextDir));
        if (record.units.length) for (const port of meta.exposed) record.infraPorts.add(port);
      }
    } else if (entry.kind === 'compose') {
      for (const service of parseComposeLaunch(source)) {
        const contextDir = service.buildContext ? joinDir(entry.dir, service.buildContext) : null;
        const launch = service.command ? launchFromCommand(contextDir ?? entry.dir, service.command) : null;
        let root = (contextDir && boundaryRootFor(contextDir)) ?? (launch ? boundaryRootFor(dirOf(launch.file)) : null);
        if (root === null && contextDir && launch) {
          unitFromLaunch(contextDir, launch, [{ file: entry.file, kind: 'compose-command', detail: safeCommand(service.command) }], 'compose-command', 0.55);
          root = boundaryRootFor(contextDir);
        }
        // FW-03: only PUBLISHED host ports are host-visible (localhost matching); the
        // container ports stay internal so they cannot collide with another service's
        // published/listen port.
        const bindings = service.portBindings ?? [];
        const publishedPorts = bindings.filter((b) => b.published != null).map((b) => b.published);
        const containerPorts = bindings.map((b) => b.container);
        attach(root, { file: entry.file, kind: 'compose', name: service.name }, publishedPorts, launch, containerPorts);
      }
    } else if (entry.kind === 'procfile') {
      for (const processType of parseProcfile(source)) {
        const launch = launchFromCommand(entry.dir, processType.command);
        let root = (launch && boundaryRootFor(dirOf(launch.file))) ?? boundaryRootFor(entry.dir);
        if (root === null && launch) {
          const record = boundary(ctx, entry.dir);
          if (!evidenceExclusion(launch.file)) {
            const python = PY_RE.test(launch.file);
            const worker = WORKER_PROCESS_TYPES.test(processType.name);
            makeUnit(record, { role: 'primary', kind: worker ? 'worker' : 'service', appType: worker ? 'worker' : 'api',
              framework: primaryFramework(record, new Set(['server'])), language: python ? 'python' : languageOf([launch.file]), runtime: python ? 'python' : 'node',
              entryFiles: [{ file: launch.file, role: processType.name }],
              evidence: [{ file: entry.file, kind: 'procfile-process', detail: processType.name }], confidence: 0.6 });
          }
          root = boundaryRootFor(entry.dir);
        }
        attach(root, { file: entry.file, kind: 'procfile', name: processType.name }, [], launch);
      }
    } else if (entry.kind === 'pm2') {
      for (const match of source.matchAll(/\bscript\s*:\s*['"]([^'"]+)['"]/g)) {
        const launch = launchFromCommand(entry.dir, `node ${match[1]}`);
        attach(launch ? boundaryRootFor(dirOf(launch.file)) : null, { file: entry.file, kind: 'pm2', name: null }, [], launch);
      }
    } else if (entry.kind === 'vercel') {
      const data = parseJsonLenient(source);
      attach(boundaryRootFor(entry.dir), { file: entry.file, kind: 'vercel', name: null });
      for (const build of [...(Array.isArray(data?.builds) ? data.builds : []), ...(Array.isArray(data?.functions) ? data.functions : [])]) {
        const target = typeof build === 'string' ? build : build?.src;
        if (typeof target !== 'string') continue;
        attach(boundaryRootFor(joinDir(entry.dir, path.posix.dirname(target))), { file: entry.file, kind: 'vercel', name: null });
      }
    } else if (['netlify', 'fly', 'render', 'railway', 'appengine', 'serverless'].includes(entry.kind)) {
      attach(boundaryRootFor(entry.dir), { file: entry.file, kind: entry.kind, name: null });
    }
  }
}

// --- finalize ---------------------------------------------------------------
function finalize(ctx) {
  const applications = [];
  const boundaryList = [];
  const orderedBoundaries = [...ctx.boundaries].filter(([, record]) => record.units.length > 0).sort((a, b) => sortByText(a[0], b[0]));
  for (const [root, record] of orderedBoundaries) {
    record.units.sort((a, b) => sortByText(`${a.role === 'primary' ? 0 : 1}\0${a.entryFiles[0]?.file ?? ''}`, `${b.role === 'primary' ? 0 : 1}\0${b.entryFiles[0]?.file ?? ''}`));
    const workspace = ctx.workspaces.find((item) => isUnder(item.root, root) && (item.root === root || item.members.includes(root))) ?? null;
    const compiler = filesIn(ctx, root, /^[jt]sconfig(?:\.[^/]+)?\.json$/i)[0] ?? null;
    const units = [];
    for (const unit of record.units) {
      const primary = unit.role === 'primary';
      const own = record.scripts.filter((script) => usableScript(script) && script.targets.some((target) => unit.entryFiles.some((item) => item.file === target)));
      // The script that starts this unit by its entry file; containers may also be
      // started through a framework runner or package entry without a file target.
      const commandFor = (canonical) => {
        const classOf = scriptKeyClass(canonical);
        if (primary && record.scripts.some((script) => usableScript(script) && script.key === canonical)) return canonical;
        const direct = own.find((script) => scriptKeyClass(script.key) === classOf);
        if (direct) return direct.key;
        if (!primary) return null;
        return record.scripts.find((script) => usableScript(script) && scriptKeyClass(script.key) === classOf &&
          (script.segments.some((segment) => segment.category === 'framework') || script.targets.length > 0))?.key ?? null;
      };
      const ports = new Set();
      for (const entry of unit.entryFiles) for (const port of ctx.signals[entry.file]?.ports ?? []) ports.add(port);
      for (const script of own) for (const port of script.ports) ports.add(port);
      if (primary) {
        for (const port of record.infraPorts) ports.add(port);
        // FW-14: framework-runner scripts (e.g. `next dev -p 3000`) carry a listen port
        // even though they have no file target and so are not part of `own`.
        for (const script of record.scripts) {
          if (usableScript(script) && (script.class === 'start' || script.class === 'dev') &&
              script.segments.some((segment) => segment.category === 'framework')) {
            for (const port of script.ports) ports.add(port);
          }
        }
        for (const f of filesIn(ctx, root, /^(?:config|settings|main|server|app|index|run)\.(?:[cm]?[jt]s|py)$/i)) {
          for (const port of ctx.signals[f]?.ports ?? []) ports.add(port);
        }
      }
      const evidence = [...unit.evidence, ...(primary ? record.evidence : [])].slice(0, MAX_EVIDENCE);
      const first = unit.entryFiles[0]?.file ?? record.manifest ?? '';
      applications.push({
        id: unitId(root, unit.role, first),
        name: unit.name,
        type: 'application',
        metadata: {
          kind: unit.kind,
          appType: unit.appType,
          framework: unit.framework,
          frameworks: primary ? sorted(record.frameworks.keys()) : unit.framework ? [unit.framework] : [],
          language: unit.language,
          runtime: unit.runtime,
          root,
          workspace: workspace?.id ?? null,
          manifest: record.manifest,
          compilerConfig: compiler,
          entryPoints: unit.entryFiles.slice(0, 24).map((entry) => ({ file: entry.file, role: entry.role, ...(entry.command ? { command: safeCommand(entry.command) } : {}) })),
          buildCommand: commandFor('build'),
          startCommand: commandFor('start'),
          devCommand: commandFor('dev'),
          ports: [...ports].sort((a, b) => a - b),
          ...(primary && record.internalPorts.size ? { internalPorts: [...record.internalPorts].sort((a, b) => a - b) } : {}),
          deployments: primary ? record.deployments.slice(0, 12) : [],
          confidence: Math.round(unit.confidence * 100) / 100,
          evidence,
          pythonRoots: unit.language === 'python' ? record.pythonRoots ?? [root] : [],
          primary,
        },
      });
      units.push(applications.at(-1).id);
    }
    const container = record.units.find((unit) => unit.role === 'primary');
    boundaryList.push({
      root,
      container: container ? unitId(root, 'primary', container.entryFiles[0]?.file ?? record.manifest ?? '') : units.length === 1 ? units[0] : null,
      units,
    });
  }

  const ownerByFile = Object.create(null);
  for (const file of ctx.sourcePaths) {
    let owner = null;
    let ownerRoot = null;
    for (const item of boundaryList) {
      if (isUnder(item.root, file) && (ownerRoot === null || item.root.length > ownerRoot.length)) {
        ownerRoot = item.root;
        owner = item.container;
      }
    }
    ownerByFile[file] = owner;
  }

  const nextApps = applications.filter((app) => app.metadata.framework === 'nextjs' && app.metadata.primary).map((app) => {
    const next = ctx.nextRoots.get(app.metadata.root);
    const config = ctx.configFiles.find((entry) => entry.dir === app.metadata.root && entry.kind === 'next');
    const basePath = config ? ctx.input[config.file].match(/\bbasePath\s*:\s*['"]([^'"]+)['"]/)?.[1] ?? '' : '';
    return { id: app.id, root: app.metadata.root, appDir: next?.appDir ?? null, pagesDir: next?.pagesDir ?? null, basePath };
  });

  // Repository-level scripts that start other applications (package manager and
  // Turborepo/Lerna/Nx style launchers).
  const dirByPackageName = new Map([...ctx.npmManifests].map(([dir, { data }]) => [data.name, dir]).filter(([name]) => typeof name === 'string'));
  const containerAt = (dir) => boundaryList.find((item) => item.root === dir)?.container ?? null;
  const launchers = [];
  for (const [dir, record] of orderedBoundaries) {
    for (const script of record.scripts) {
      for (const ref of script.refs ?? []) {
        if (!ref.workspace) continue;
        const name = ref.workspace.replace(/^\^/, '');
        const targetDir = dirByPackageName.get(name) ?? joinDir(dir, name);
        const target = targetDir !== dir ? containerAt(targetDir) : null;
        if (target) launchers.push({ file: record.manifest, scriptKey: script.key, command: safeCommand(script.command), target, workspace: ref.workspace });
      }
    }
  }

  const model = {
    version: APPLICATION_MODEL_VERSION,
    key: '',
    applications,
    workspaces: ctx.workspaces,
    boundaries: boundaryList,
    nextApps,
    pythonModel: {
      applications: applications.filter((app) => app.metadata.language === 'python').map((app) => ({ id: app.id, root: app.metadata.root, kind: app.metadata.kind, pythonRoots: app.metadata.pythonRoots })),
      ownerByFile: Object.fromEntries(ctx.pyPaths.map((file) => [file, ownerByFile[file] ?? null])),
    },
    ownerByFile,
    // Declared dependencies that point at other packages in the repository.
    internalDependencies: [...ctx.npmManifests].flatMap(([dir, { data }]) => {
      const source = boundaryList.find((item) => item.root === dir)?.container;
      return source ? [...dependencyNames(data)].map((name) => ({ name, source, target: dirByPackageName.get(name) ?? null })).filter((item) => item.target && item.target !== dir) : [];
    }).map((item) => ({ ...item, target: containerAt(item.target) ?? null })).filter((item) => item.target),
    launchers,
    preloads: [...orderedBoundaries].flatMap(([, record]) => record.scripts.filter((script) => script.preloads.length).map((script) => ({ file: record.manifest, scriptKey: script.key, preloads: script.preloads.map((preload) => resolveEntry(ctx, record.root, preload)).filter(Boolean) }))).filter((item) => item.preloads.length),
    signals: ctx.signals,
  };
  model.key = modelKey(model);
  return model;
}

function modelKey(model) {
  return sha256(JSON.stringify({
    v: model.version,
    applications: model.applications.map((app) => [app.id, app.metadata.kind, app.metadata.root, app.metadata.language, app.metadata.pythonRoots, app.metadata.entryPoints.map((entry) => entry.file)]),
    boundaries: model.boundaries.map((item) => [item.root, item.container, item.units]),
    workspaces: model.workspaces.map((item) => [item.id, item.members]),
    nextApps: model.nextApps.map((item) => [item.id, item.appDir, item.pagesDir, item.basePath]),
    owners: Object.entries(model.ownerByFile).filter(([, owner]) => owner),
  }));
}

/** Discover applications, services, workers and libraries from a repository file map. */
export function discoverApplications(files, options = {}) {
  const ctx = buildContext(files, options);
  registerManifests(ctx);
  collectWorkspaces(ctx);
  collectNextRoots(ctx);
  registerNpm(ctx);
  passNextConventions(ctx);
  passJsCodeEvidence(ctx);
  decideNpmAll(ctx);
  passPython(ctx);
  passDeploymentDefinitions(ctx);
  return finalize(ctx);
}

/** The model of an analysis, discovering it from `files` when the graph has none yet. */
export function applicationModel(files, graph) {
  if (graph?._apps) return graph._apps;
  const model = discoverApplications(files, { facts: graph?._fileFacts, hashes: graph?.files, previous: null });
  if (graph) Object.defineProperty(graph, '_apps', { value: model, configurable: true, writable: true });
  return model;
}

/** Container application id owning a file, or null when no application owns it. */
export function ownerOf(model, file) {
  return model?.ownerByFile?.[file] ?? null;
}

/** Root directory of the boundary containing a file, or null outside every boundary. */
export function boundaryRootOf(model, file) {
  let root = null;
  for (const item of model?.boundaries ?? []) {
    if (isUnder(item.root, file) && (root === null || item.root.length > root.length)) root = item.root;
  }
  return root;
}
