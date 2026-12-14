import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const ANALYSIS_MODES = Object.freeze(['auto', 'structural', 'full']);
const PROBE_TTL_MS = 1500;

/**
 * Single source of truth for resolving analysis mode.
 * Precedence: explicit option (`--analysis`) > `WEAVEX_ANALYSIS_MODE` > `'auto'`.
 */
export function resolveAnalysisMode(explicit = undefined) {
  const hasExplicit = explicit !== undefined && explicit !== null;
  const raw = hasExplicit
    ? explicit
    : (process.env.WEAVEX_ANALYSIS_MODE?.trim() ? process.env.WEAVEX_ANALYSIS_MODE : 'auto');
  const normalized = String(raw).trim().toLowerCase();
  if (normalized && ANALYSIS_MODES.includes(normalized)) return normalized;
  throw new Error(`Invalid analysis mode "${raw}". Expected one of: ${ANALYSIS_MODES.join(', ')}`);
}

const runtimeProbeCache = new Map();

// Module availability is stable for the process lifetime; probe once by actually
// loading the modules (CW-08: no hardcoded true). require() caches make repeats free.
let moduleCapsCache = null;

function probeModule(specifier, check) {
  try {
    const entry = require.resolve(specifier);
    if (!existsSync(entry)) return false;
    return Boolean(check(require(specifier)));
  } catch {
    return false;
  }
}

function probeModuleCapabilities() {
  if (moduleCapsCache) return moduleCapsCache;
  const treeSitter = probeModule('web-tree-sitter', (m) => typeof m?.Parser === 'function' && typeof m?.Language === 'function')
    && probeModule('tree-sitter-wasms/package.json', () => true);
  const typescript = probeModule('typescript', (m) => typeof m?.createProgram === 'function' && typeof m?.version === 'string');
  moduleCapsCache = { treeSitter, typescript };
  return moduleCapsCache;
}

export function clearRuntimeProbeCache() {
  runtimeProbeCache.clear();
  moduleCapsCache = null;
}

/**
 * Safely probe whether a compatible Python >= 3.8 interpreter and bundled Pyright
 * language server are available locally, without executing analyzed repo code.
 */
export function detectRuntimeCapabilities({ pythonBin = undefined, bypassCache = false } = {}) {
  const overrideBin = pythonBin ?? (process.env.WEAVEX_PYTHON_BIN?.trim() || null);
  const pyrightDisabled = process.env.WEAVEX_DISABLE_PYRIGHT === '1';
  const cacheKey = `${overrideBin ?? ''}\0${process.env.PATH ?? ''}\0${pyrightDisabled ? '1' : '0'}`;
  const now = Date.now();
  if (!bypassCache) {
    const hit = runtimeProbeCache.get(cacheKey);
    if (hit && now - hit.at < PROBE_TTL_MS) return hit.caps;
  }

  let resolvedPython = null;
  let pythonVersion = null;
  let pythonUnavailableReason = null;

  const candidates = overrideBin ? [overrideBin] : ['python3', 'python'];
  for (const bin of candidates) {
    try {
      const res = spawnSync(bin, ['--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 3000,
      });
      if (!res.error && res.status === 0) {
        const versionText = `${res.stdout ?? ''} ${res.stderr ?? ''}`.trim();
        const match = /\bPython\s+(\d+)\.(\d+)(?:\.(\d+))?\b/i.exec(versionText);
        if (!match) {
          pythonUnavailableReason = `Invalid Python --version output "${versionText.slice(0, 80)}"`;
          continue;
        }
        const major = Number(match[1]);
        const minor = Number(match[2]);
        if (major > 3 || (major === 3 && minor >= 8)) {
          resolvedPython = bin;
          pythonVersion = `Python ${match[1]}.${match[2]}${match[3] ? `.${match[3]}` : ''}`;
          break;
        }
        pythonUnavailableReason = `Found ${versionText}, requires Python >= 3.8`;
      } else if (res.error) {
        pythonUnavailableReason = res.error.code === 'ENOENT'
          ? 'Python interpreter (python3/python) not found on PATH'
          : res.error.message;
      } else {
        pythonUnavailableReason = `Python probe exited with status ${res.status}`;
      }
    } catch (err) {
      pythonUnavailableReason = err?.message ?? 'Python runtime probe failed';
    }
  }

  let pyrightPath = null;
  if (!pyrightDisabled) {
    try {
      pyrightPath = require.resolve('pyright/langserver.index.js');
    } catch {
      pyrightPath = null;
    }
  }

  const moduleCaps = probeModuleCapabilities();
  const caps = {
    treeSitter: moduleCaps.treeSitter,
    typescript: moduleCaps.typescript,
    pythonAvailable: Boolean(resolvedPython),
    pythonBin: resolvedPython,
    pythonVersion,
    pythonUnavailableReason: resolvedPython ? null : (pythonUnavailableReason ?? 'Python interpreter unavailable'),
    pyrightDisabled,
    pyrightAvailable: Boolean(resolvedPython && pyrightPath),
    pyrightInstalled: Boolean(pyrightPath),
    pyrightPath,
  };
  if (!bypassCache) runtimeProbeCache.set(cacheKey, { at: now, caps });
  return caps;
}

/**
 * Compute a lightweight deterministic capability & mode compatibility key
 * scoped to the file types actually present in the repository.
 * Avoids probing Python for JS-only repositories or `structural` mode.
 */
export function computeAnalysisCapability(files, {
  analysisMode = undefined,
  pythonBin = undefined,
  pipelineVersion = null,
  bypassCache = false,
} = {}) {
  const mode = resolveAnalysisMode(analysisMode);
  const paths = Object.keys(files ?? {});
  const hasPython = paths.some((p) => /\.py$/i.test(p));
  const hasJs = paths.some((p) => /\.(?:[cm]?[jt]sx?)$/i.test(p) && !/\.d\.ts$/i.test(p));

  const runtime = (mode !== 'structural' && hasPython)
    ? detectRuntimeCapabilities({ pythonBin, bypassCache })
    : null;

  const keyPayload = {
    v: pipelineVersion ?? null,
    mode,
    hasPython,
    hasJs,
    ...(runtime ? {
      pythonAvailable: runtime.pythonAvailable,
      pythonBin: runtime.pythonBin,
      pythonVersion: runtime.pythonVersion,
      pyrightDisabled: runtime.pyrightDisabled,
      pyrightAvailable: runtime.pyrightAvailable,
    } : {}),
  };

  const capabilityKey = createHash('sha256').update(JSON.stringify(keyPayload)).digest('hex');
  return { mode, hasPython, hasJs, capabilityKey, runtime };
}
