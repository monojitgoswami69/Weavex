import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverApplications, ownerOf, boundaryRootOf, isTestPath, safeCommand } from '../src/applications.mjs';

const model = (files) => discoverApplications(files);
const ids = (graph) => graph.applications.map((app) => app.id);
const app = (graph, id) => graph.applications.find((item) => item.id === id) ?? assert.fail(`missing application ${id}`);
const pkg = (data) => JSON.stringify(data);

/** The multi-application repository used throughout this file. */
function platformRepository() {
  return {
    'package.json': pkg({
      name: 'platform', private: true,
      scripts: { dev: 'next dev', build: 'next build', start: 'next start', 'worker:email': 'node workers/email-worker/index.js' },
      workspaces: ['packages/*'],
      dependencies: { next: '16.0.0', react: '19.0.0' },
    }),
    'src/app/layout.tsx': 'export default function RootLayout({ children }) { return children; }',
    'src/app/page.tsx': 'export default function Page() { return null; }',
    'src/lib/util.ts': 'export const answer = 42;',
    'frontend/package.json': pkg({
      name: 'frontend',
      scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
      dependencies: { react: '19.0.0', vite: '6.0.0', '@platform/shared': '1.0.0' },
    }),
    'frontend/vite.config.ts': "import { defineConfig } from 'vite';\nexport default defineConfig({});",
    'frontend/src/main.tsx': "import { createRoot } from 'react-dom/client';\n",
    'admin-dashboard/package.json': pkg({
      name: 'admin-dashboard',
      scripts: { dev: 'next dev', build: 'next build', start: 'next start' },
      dependencies: { next: '16.0.0' },
    }),
    'admin-dashboard/src/app/page.tsx': 'export default function Admin() { return null; }',
    'backend/pyproject.toml': '[project]\nname = "backend"\ndependencies = ["fastapi", "uvicorn"]\n',
    'backend/main.py': 'from fastapi import FastAPI\nfrom routes import users\napp = FastAPI()\napp.include_router(users.router)\n',
    'backend/routes/__init__.py': '',
    'backend/routes/users.py': 'from fastapi import APIRouter\nrouter = APIRouter()\n',
    'workers/email-worker/index.js': "import { Worker } from 'bullmq';\nnew Worker('email', async (job) => { await job.data; });\n",
    'workers/document-worker/index.js': "import { Worker } from 'bullmq';\nnew Worker('documents', async (job) => {});\n",
    'workers/indexing-worker/index.js': "import { parentPort } from 'worker_threads';\nparentPort.on('message', async (task) => {});\n",
    ...Object.fromEntries(['authentication', 'payments', 'notifications'].flatMap((service) => [
      [`services/${service}/main.py`, 'from fastapi import FastAPI\nimport config\nimport database\napp = FastAPI()\n'],
      [`services/${service}/config.py`, 'DEBUG = False\n'],
      [`services/${service}/database.py`, 'ENGINE = None\n'],
      [`services/${service}/services/__init__.py`, ''],
      [`services/${service}/services/auth.py`, ''],
      [`services/${service}/routes/__init__.py`, ''],
      [`services/${service}/routes/users.py`, ''],
    ])),
    'packages/shared/package.json': pkg({ name: '@platform/shared', main: 'src/index.ts' }),
    'packages/shared/src/index.ts': 'export const shared = true;\n',
    'packages/database/package.json': pkg({ name: '@platform/database', private: true, main: 'src/index.ts' }),
    'packages/database/src/index.ts': 'export const db = {};\n',
    'docker-compose.yml': [
      'services:', '  api:', '    build: ./backend', '    ports:', '      - "8000:8000"',
      '  auth:', '    build: ./services/authentication', '    ports:', '      - 9001',
    ].join('\n'),
    'infra/main.tf': 'resource "null_resource" "x" {}\n',
    '.github/workflows/ci.yml': 'on: [push]\njobs:\n  build:\n    runs-on: ubuntu-latest\n',
  };
}

test('discovers every independently runnable unit of a polyglot repository', () => {
  const graph = model(platformRepository());
  assert.deepEqual(ids(graph), [
    'app:.', 'app:.#worker:workers/email-worker/index.js',
    'app:admin-dashboard', 'app:backend', 'app:frontend',
    'app:packages/database', 'app:packages/shared',
    'app:services/authentication', 'app:services/notifications', 'app:services/payments',
    'app:workers/document-worker', 'app:workers/indexing-worker',
  ]);

  const root = app(graph, 'app:.');
  assert.equal(root.name, 'platform');
  assert.equal(root.metadata.kind, 'application');
  assert.equal(root.metadata.framework, 'nextjs');
  assert.equal(root.metadata.language, 'typescript');
  assert.equal(root.metadata.startCommand, 'start');
  assert.equal(root.metadata.devCommand, 'dev');
  assert.equal(root.metadata.buildCommand, 'build');
  assert.equal(root.metadata.workspace, 'workspace:.');
  assert.equal(root.metadata.confidence, 1);

  // A single package may start several processes.
  const emailWorker = app(graph, 'app:.#worker:workers/email-worker/index.js');
  assert.equal(emailWorker.metadata.kind, 'worker');
  assert.equal(emailWorker.metadata.primary, false);
  assert.equal(emailWorker.metadata.manifest, 'package.json');
  assert.deepEqual(emailWorker.metadata.entryPoints, [
    { file: 'workers/email-worker/index.js', role: 'worker:email', command: 'node workers/email-worker/index.js' },
  ]);

  assert.equal(app(graph, 'app:frontend').metadata.framework, 'vite');
  assert.deepEqual(app(graph, 'app:frontend').metadata.entryPoints.map((entry) => entry.file), ['frontend/src/main.tsx']);
  assert.equal(app(graph, 'app:admin-dashboard').metadata.framework, 'nextjs');

  const backend = app(graph, 'app:backend');
  assert.equal(backend.metadata.kind, 'service');
  assert.equal(backend.metadata.framework, 'fastapi');
  assert.equal(backend.metadata.language, 'python');
  assert.deepEqual(backend.metadata.pythonRoots, ['backend']);
  assert.deepEqual(backend.metadata.deployments, [{ file: 'docker-compose.yml', kind: 'compose', name: 'api' }]);

  for (const service of ['authentication', 'notifications', 'payments']) {
    const unit = app(graph, `app:services/${service}`);
    assert.equal(unit.metadata.kind, 'service');
    assert.deepEqual(unit.metadata.pythonRoots, [`services/${service}`]);
    assert.deepEqual(unit.metadata.deployments.map((item) => item.name), service === 'authentication' ? ['auth'] : []);
  }

  for (const library of ['database', 'shared']) {
    const unit = app(graph, `app:packages/${library}`);
    assert.equal(unit.metadata.kind, 'library');
    assert.equal(unit.metadata.workspace, 'workspace:.');
  }
  for (const worker of ['document-worker', 'indexing-worker']) {
    assert.equal(app(graph, `app:workers/${worker}`).metadata.kind, 'worker');
  }

  assert.deepEqual(graph.workspaces, [{
    id: 'workspace:.', name: 'platform', root: '', tools: ['npm'], files: ['package.json'],
    members: ['packages/database', 'packages/shared'],
  }]);
  assert.deepEqual(graph.internalDependencies, [{ name: '@platform/shared', source: 'app:frontend', target: 'app:packages/shared' }]);
});

test('ownership prefers the nearest boundary and never lets a parent claim nested applications', () => {
  const graph = model(platformRepository());
  const expected = {
    'src/lib/util.ts': 'app:.',
    'workers/email-worker/index.js': 'app:.',
    'frontend/src/main.tsx': 'app:frontend',
    'admin-dashboard/src/app/page.tsx': 'app:admin-dashboard',
    'backend/routes/users.py': 'app:backend',
    'services/authentication/config.py': 'app:services/authentication',
    'services/payments/config.py': 'app:services/payments',
    'services/notifications/routes/users.py': 'app:services/notifications',
    'packages/shared/src/index.ts': 'app:packages/shared',
    'workers/document-worker/index.js': 'app:workers/document-worker',
  };
  for (const [file, owner] of Object.entries(expected)) {
    assert.equal(ownerOf(graph, file), owner, `${file} should belong to ${owner}`);
    assert.equal(boundaryRootOf(graph, file), app(graph, owner).metadata.root);
  }
  // Identically named modules of sibling services are owned by their own service.
  const owners = ['authentication', 'payments', 'notifications'].map((service) => ownerOf(graph, `services/${service}/config.py`));
  assert.equal(new Set(owners).size, 3);
  // Every source file has exactly one container owner.
  assert.equal(Object.values(graph.ownerByFile).every((owner) => typeof owner === 'string'), true);
  assert.equal(Object.keys(graph.ownerByFile).length, Object.keys(platformRepository()).filter((file) => /\.(?:[cm]?[jt]sx?|py)$/.test(file)).length);
});

test('services with identical module names and endpoints stay separate Python roots', () => {
  const graph = model({
    'services/auth/main.py': 'from fastapi import FastAPI\nfrom routes import users\nfrom config import settings\napp = FastAPI()\n',
    'services/auth/config.py': 'URL = "auth"',
    'services/auth/database.py': 'NAME = "auth-db"',
    'services/auth/services/__init__.py': '',
    'services/auth/services/auth.py': '',
    'services/auth/routes/__init__.py': '',
    'services/auth/routes/users.py': '',
    'services/billing/main.py': 'from fastapi import FastAPI\nfrom routes import users\nfrom config import settings\napp = FastAPI()\n',
    'services/billing/config.py': 'URL = "billing"',
    'services/billing/database.py': 'NAME = "billing-db"',
    'services/billing/services/__init__.py': '',
    'services/billing/services/auth.py': '',
    'services/billing/routes/__init__.py': '',
    'services/billing/routes/users.py': '',
  });
  assert.deepEqual(ids(graph), ['app:services/auth', 'app:services/billing']);
  assert.deepEqual(graph.pythonModel.applications.map((unit) => unit.pythonRoots), [['services/auth'], ['services/billing']]);
  assert.equal(graph.pythonModel.ownerByFile['services/auth/routes/users.py'], 'app:services/auth');
  assert.equal(graph.pythonModel.ownerByFile['services/billing/routes/users.py'], 'app:services/billing');
});

test('nested Python roots without manifests, src layouts and workers beside a Django project', () => {
  const graph = model({
    'manage.py': '#!/usr/bin/env python\nimport os\nif __name__ == "__main__":\n    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")\n',
    'config/__init__.py': '',
    'config/settings.py': 'INSTALLED_APPS = []\n',
    'config/urls.py': 'from django.urls import path\nurlpatterns = []\n',
    'celery_app.py': 'from celery import Celery\napp = Celery("project")\n',
    'api/pyproject.toml': '[project]\nname = "api"\ndependencies = ["fastapi"]\n',
    'api/src/api/__init__.py': '',
    'api/src/api/main.py': 'from fastapi import FastAPI\nfrom api.routes import router\napp = FastAPI()\n',
    'api/src/api/routes/__init__.py': '',
    'ml/predict/main.py': 'from fastapi import FastAPI\nimport config\napp = FastAPI()\n',
    'ml/predict/config.py': '',
  });
  assert.deepEqual(ids(graph), ['app:.', 'app:.#worker:celery_app.py', 'app:api', 'app:ml/predict']);
  const django = app(graph, 'app:.');
  assert.equal(django.metadata.kind, 'application');
  assert.equal(django.metadata.framework, 'django');
  assert.deepEqual(django.metadata.entryPoints.map((entry) => entry.file), ['manage.py']);
  assert.equal(app(graph, 'app:.#worker:celery_app.py').metadata.kind, 'worker');
  assert.deepEqual(app(graph, 'app:api').metadata.pythonRoots, ['api', 'api/src']);
  assert.equal(app(graph, 'app:api').metadata.manifest, 'api/pyproject.toml');
  assert.deepEqual(app(graph, 'app:ml/predict').metadata.pythonRoots, ['ml/predict']);
  // Files inside the regular package belong to the project that encloses it.
  assert.equal(ownerOf(graph, 'config/settings.py'), 'app:.');
  assert.equal(ownerOf(graph, 'api/src/api/routes/__init__.py'), 'app:api');
});

test('the repository root is a Python import root and the declared boundary wins ties', () => {
  const graph = model({
    'pyproject.toml': '[project]\nname = "svc"\ndependencies = ["fastapi"]\n[project.scripts]\nsvc = "svc.main:app"\n',
    'svc/__init__.py': '',
    'svc/main.py': 'from fastapi import FastAPI\nfrom svc import routes\napp = FastAPI()\n',
    'svc/routes.py': '',
  });
  assert.deepEqual(ids(graph), ['app:.']);
  assert.equal(app(graph, 'app:.').metadata.framework, 'fastapi');
  assert.deepEqual(app(graph, 'app:.').metadata.pythonRoots, ['']);
});

test('a package that declares console scripts or a bin is a CLI, not a service', () => {
  const graph = model({
    'tools/importer/package.json': pkg({ name: 'importer', bin: { importer: 'bin/importer.mjs' }, scripts: { build: 'tsc' } }),
    'tools/importer/bin/importer.mjs': '#!/usr/bin/env node\n',
    'tools/importer/src/index.ts': 'export {};',
    'etl/pyproject.toml': '[project]\nname = "etl"\n[project.scripts]\netl = "etl.cli:main"\n',
    'etl/etl/__init__.py': '',
    'etl/etl/cli.py': '',
  });
  assert.deepEqual(ids(graph), ['app:etl', 'app:tools/importer']);
  assert.equal(app(graph, 'app:tools/importer').metadata.kind, 'cli');
  assert.deepEqual(app(graph, 'app:tools/importer').metadata.entryPoints, [{ file: 'tools/importer/bin/importer.mjs', role: 'importer' }]);
  assert.equal(app(graph, 'app:etl').metadata.kind, 'cli');
  assert.deepEqual(app(graph, 'app:etl').metadata.entryPoints, [{ file: 'etl/etl/cli.py', role: 'etl' }]);
});

test('tooling, tests, fixtures and orchestrator manifests never become applications', () => {
  const graph = model({
    'package.json': pkg({ name: 'monorepo', private: true, workspaces: ['apps/*', 'packages/*'], scripts: { build: 'turbo run build', test: 'vitest run' } }),
    'turbo.json': pkg({ tasks: { build: { dependsOn: ['^build'] } } }),
    'scripts/e2e-local.mjs': "import { createServer } from 'node:http';\nconst server = createServer(() => {});\n",
    'scripts/migrate.mjs': "import { Worker } from 'bullmq';\nnew Worker('migrate', async () => {});\n",
    'packages/ui/package.json': pkg({ name: 'ui', main: 'src/index.tsx', dependencies: { react: '19.0.0' } }),
    'packages/ui/src/index.tsx': "import React from 'react';\nexport const Box = () => null;\n",
    'packages/ui/src/__tests__/fixtures/legacy-app/package.json': pkg({ name: 'legacy', scripts: { start: 'node server.js' }, dependencies: { express: '4.19.0' } }),
    'packages/ui/src/__tests__/fixtures/legacy-app/server.js': "const express = require('express');\nconst app = express();\n",
    'apps/site/package.json': pkg({ name: 'site', scripts: { dev: 'vite', build: 'vite build' }, dependencies: { vite: '6.0.0' } }),
    'apps/site/vite.config.ts': "export default {};\n",
    'apps/site/src/main.ts': '',
    'apps/site/src/app/page.tsx': 'export default () => null;\n',
  });
  assert.deepEqual(ids(graph), ['app:apps/site', 'app:packages/ui']);
  // A component folder named app/ inside a Vite application is not a Next.js boundary.
  assert.equal(app(graph, 'app:apps/site').metadata.framework, 'vite');
  assert.deepEqual(graph.workspaces.map((workspace) => workspace.tools), [['npm', 'turbo']]);
  assert.deepEqual(graph.workspaces[0].members, ['apps/site', 'packages/ui']);
  assert.equal(ownerOf(graph, 'scripts/e2e-local.mjs'), null);
  // The fixture package is test input owned by the library that keeps it.
  assert.equal(ownerOf(graph, 'packages/ui/src/__tests__/fixtures/legacy-app/server.js'), 'app:packages/ui');
});

test('Next.js applications are found through router conventions, including nested ones', () => {
  const graph = model({
    'package.json': pkg({ name: 'root-site', scripts: { dev: 'next dev', start: 'next start' }, dependencies: { next: '16.0.0' } }),
    'next.config.mjs': "export default { basePath: '/docs' };\n",
    'src/app/layout.tsx': '',
    'src/app/page.tsx': '',
    'src/app/api/health/route.ts': 'export async function GET() {}',
    'src/components/app/page.tsx': 'export default () => null;\n',
    'experiments/v2/package.json': pkg({ name: 'v2', scripts: { dev: 'next dev' }, dependencies: { next: '16.0.0' } }),
    'experiments/v2/app/page.tsx': '',
    'experiments/v2/tsconfig.json': '{}',
    'mobile/app/page.tsx': '',
  });
  assert.deepEqual(ids(graph), ['app:.', 'app:experiments/v2']);
  const root = app(graph, 'app:.');
  assert.equal(root.metadata.appType, 'fullstack');
  assert.deepEqual(root.metadata.entryPoints.map((entry) => [entry.file, entry.role]), [
    ['src/app/layout.tsx', 'layout'], ['src/app/page.tsx', 'page'],
  ]);
  assert.equal(graph.nextApps[0].basePath, '/docs');
  assert.equal(graph.nextApps[0].appDir, 'src/app');
  assert.equal(app(graph, 'app:experiments/v2').metadata.compilerConfig, 'experiments/v2/tsconfig.json');
  assert.equal(graph.nextApps[1].appDir, 'experiments/v2/app');
  // Router-like folders that are not project directories stay part of their application.
  assert.equal(ownerOf(graph, 'src/components/app/page.tsx'), 'app:.');
  // Without a project directory, a loose app/page.tsx is not a Next.js application of its own.
  assert.equal(ownerOf(graph, 'mobile/app/page.tsx'), 'app:.');
});

test('ports, commands and deployment definitions are read statically and sanitized', () => {
  const graph = model({
    'api/package.json': pkg({
      name: 'api',
      scripts: { build: 'tsc -p tsconfig.json', start: 'node dist/server.js', 'start:dev': 'cross-env NODE_ENV=development PORT=4000 tsx watch src/server.ts', 'release': 'DEPLOY_TOKEN=abc123 node scripts/release.js' },
      dependencies: { express: '4.19.0' },
    }),
    'api/src/server.ts': "import express from 'express';\nconst app = express();\napp.listen(process.env.PORT || 8080);\n",
    'api/scripts/release.js': '',
    'api/Dockerfile': 'FROM node:22\nEXPOSE 8080\nCMD ["node", "dist/server.js"]\n',
    'api/Procfile': 'web: node dist/server.js\n',
    'api/vercel.json': pkg({ builds: [{ src: 'api/package.json', use: '@vercel/node' }] }),
    'jobs/Procfile': 'worker: node index.js\n',
    'jobs/index.js': "import { parentPort } from 'node:worker_threads';\nparentPort.on('message', () => {});\n",
  });
  assert.deepEqual(ids(graph), ['app:api', 'app:jobs']);
  const api = app(graph, 'app:api');
  assert.equal(api.metadata.startCommand, 'start');
  assert.equal(api.metadata.buildCommand, 'build');
  assert.equal(api.metadata.devCommand, 'start:dev');
  assert.deepEqual(api.metadata.ports, [4000, 8080]);
  assert.deepEqual(api.metadata.deployments.map((item) => item.kind), ['dockerfile', 'procfile', 'vercel']);
  assert.ok(api.metadata.evidence.every((item) => !JSON.stringify(item).includes('abc123')));
  const jobs = app(graph, 'app:jobs');
  assert.equal(jobs.metadata.kind, 'worker');
  assert.deepEqual(jobs.metadata.deployments, [{ file: 'jobs/Procfile', kind: 'procfile', name: 'worker' }]);
  assert.equal(safeCommand('DEPLOY_TOKEN=abc123 npm run build --token zzz'), 'DEPLOY_TOKEN=[REDACTED] npm run build --token [REDACTED]');
});

test('identifiers are stable across unrelated edits and change only with the boundary itself', () => {
  const before = model(platformRepository());
  const keyBefore = before.key;
  const idsBefore = ids(before);

  // An unrelated source edit changes no boundary.
  const edited = platformRepository();
  edited['src/lib/util.ts'] = 'export const answer = 43;\n';
  const afterEdit = model(edited);
  assert.deepEqual(ids(afterEdit), idsBefore);
  assert.equal(afterEdit.key, keyBefore);
  assert.deepEqual(afterEdit.applications.map((item) => item.metadata), before.applications.map((item) => item.metadata));

  // Moving a file between applications changes ownership only.
  const moved = platformRepository();
  moved['frontend/src/util.ts'] = moved['src/lib/util.ts'];
  delete moved['src/lib/util.ts'];
  const afterMove = model(moved);
  assert.deepEqual(ids(afterMove), idsBefore);
  assert.equal(ownerOf(afterMove, 'frontend/src/util.ts'), 'app:frontend');
  assert.notEqual(afterMove.key, keyBefore);

  // Adding and removing an application boundary adds and removes exactly that unit.
  const grown = platformRepository();
  grown['services/audit/main.py'] = 'from fastapi import FastAPI\napp = FastAPI()\n';
  const afterAdd = model(grown);
  assert.deepEqual(ids(afterAdd).filter((id) => !idsBefore.includes(id)), ['app:services/audit']);
  assert.equal(ownerOf(afterAdd, 'services/audit/main.py'), 'app:services/audit');
  assert.deepEqual(ids(model(platformRepository())), idsBefore);

  // Renaming a service directory moves its path-based identifier with it. What is
  // left behind is only a packaged project without runtime evidence: a library.
  const renamed = platformRepository();
  renamed['backend-v2/main.py'] = renamed['backend/main.py'];
  delete renamed['backend/main.py'];
  const afterRename = model(renamed);
  assert.equal(ownerOf(afterRename, 'backend-v2/main.py'), 'app:backend-v2');
  assert.equal(app(afterRename, 'app:backend-v2').metadata.kind, 'service');
  assert.equal(app(afterRename, 'app:backend').metadata.kind, 'library');
});

test('signals are reused by content hash between incremental discoveries', () => {
  const files = platformRepository();
  const first = discoverApplications(files);
  const second = discoverApplications(files, { previous: first });
  assert.equal(second.key, first.key);
  assert.equal(second.signals['backend/main.py'], first.signals['backend/main.py']);
  assert.deepEqual(ids(second), ids(first));
});

test('a boundary with several workers and no primary has no container', () => {
  const graph = model({
    'packages/jobs/package.json': pkg({
      name: 'jobs',
      scripts: { email: 'node workers/email.js', digest: 'node workers/digest.js' },
      dependencies: { bullmq: '5.0.0' },
    }),
    'packages/jobs/workers/email.js': '',
    'packages/jobs/workers/digest.js': '',
    'packages/jobs/lib/retry.ts': '',
  });
  assert.deepEqual(ids(graph), ['app:packages/jobs#worker:workers/digest.js', 'app:packages/jobs#worker:workers/email.js']);
  assert.equal(graph.boundaries[0].container, null);
  assert.equal(ownerOf(graph, 'packages/jobs/lib/retry.ts'), null);
  assert.equal(boundaryRootOf(graph, 'packages/jobs/lib/retry.ts'), 'packages/jobs');
});

test('test helpers and command parsing', () => {
  assert.equal(isTestPath('src/app/api/x.test.ts'), true);
  assert.equal(isTestPath('backend-v1/test_tracking.py'), true);
  assert.equal(isTestPath('src/app/api/latest.ts'), false);
  assert.equal(isTestPath('src/components/contest.tsx'), false);
  assert.equal(safeCommand('node server.js'), 'node server.js');
});
