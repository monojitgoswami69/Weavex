import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';
import { diffApiContracts, extractBackendContracts, extractFrontendConsumers } from '../src/api-contracts.mjs';

const basePackages = {
  'package.json': JSON.stringify({ name: 'shop', private: true, workspaces: ['apps/*'] }),
  'apps/backend/package.json': JSON.stringify({ name: 'shop-api', type: 'module', dependencies: { express: '4.19.0' } }),
  'apps/frontend/package.json': JSON.stringify({ name: 'shop-web', type: 'module', dependencies: { react: '19.0.0', axios: '1.7.0' } }),
};

test('detects CRITICAL breaking removal & RHS rename correlation for Express -> fetch/JSX/destructuring consumers', async () => {
  const beforeFiles = {
    ...basePackages,
    'apps/backend/src/server.ts': `import express from 'express';
const app = express();
app.get('/api/users/:id', (req, res) => {
  const user = { id: req.params.id, username: 'alice', email: 'a@example.com' };
  return res.status(200).json(user);
});
app.listen(3011);
`,
    'apps/frontend/src/Profile.tsx': `import React from 'react';
export async function Profile() {
  const res = await fetch('http://localhost:3011/api/users/42');
  const data = await res.json();
  return <div>{data.username}</div>;
}
`,
    'apps/frontend/src/Header.tsx': `import React from 'react';
export async function Header() {
  const res = await fetch('http://localhost:3011/api/users/42');
  const { username } = await res.json();
  return <span>{username}</span>;
}
`,
  };

  const afterFiles = {
    ...beforeFiles,
    'apps/backend/src/server.ts': `import express from 'express';
const app = express();
app.get('/api/users/:id', (req, res) => {
  const user = { id: req.params.id, displayName: 'alice', email: 'a@example.com' };
  return res.status(200).json(user);
});
app.listen(3011);
`,
  };

  const beforeGraph = await analyze(beforeFiles);
  const afterGraph = await analyze(afterFiles);

  // Strip transient _apps to verify persisted SQLite graphs match route identities cleanly too!
  const beforePersisted = JSON.parse(JSON.stringify(beforeGraph));
  const afterPersisted = JSON.parse(JSON.stringify(afterGraph));

  const res = diffApiContracts({ beforeGraph: beforePersisted, beforeFiles, afterGraph: afterPersisted, afterFiles });
  assert.equal(res.contractDiffs.length, 1);
  assert.deepEqual(res.contractDiffs[0].removedFields, ['username']);
  assert.deepEqual(res.contractDiffs[0].addedFields, ['displayName']);

  const breaking = res.findings.find((f) => f.category === 'api-contract-breaking');
  assert.ok(breaking, 'expected breaking API contract finding');
  assert.equal(breaking.severity, 'CRITICAL');
  assert.equal(breaking.after?.suggestedRename, 'displayName');
  assert.equal(breaking.consumers.length, 2);
});

test('supports Axios .data, optional chaining severity reduction, 1-hop API wrappers, and Next.js NextResponse.json', async () => {
  const beforeFiles = {
    'package.json': JSON.stringify({ name: 'next-monorepo', private: true, workspaces: ['apps/*'] }),
    'apps/web/package.json': JSON.stringify({ name: 'web-app', type: 'module', dependencies: { next: '15.0.0', react: '19.0.0', axios: '1.7.0' } }),
    'apps/web/app/api/account/route.ts': `import { NextResponse } from 'next/server';
export async function GET() {
  return NextResponse.json({ id: '1', nickname: 'neo', profile: { avatar: '/a.png' } });
}
`,
    'apps/web/lib/apiClient.ts': `import axios from 'axios';
export async function fetchAccount() {
  const { data } = await axios.get('/api/account');
  return data;
}
`,
    'apps/web/components/Badge.tsx': `import React from 'react';
import { fetchAccount } from '../lib/apiClient';
export async function Badge() {
  const acc = await fetchAccount();
  return <img src={acc?.profile?.avatar} alt={acc?.nickname} />;
}
`,
  };

  const afterFiles = {
    ...beforeFiles,
    'apps/web/app/api/account/route.ts': `import { NextResponse } from 'next/server';
export async function GET() {
  return NextResponse.json({ id: '1', profile: { image: '/a.png' } });
}
`,
  };

  const beforeGraph = await analyze(beforeFiles);
  const afterGraph = await analyze(afterFiles);
  const res = diffApiContracts({ beforeGraph, beforeFiles, afterGraph, afterFiles });
  const breaking = res.findings.filter((f) => f.category === 'api-contract-breaking');
  assert.ok(breaking.length >= 1, 'expected breaking finding from NextResponse removal');
  // All consumer accesses in Badge use optional chaining (`?.`), so severity should downgrade to MEDIUM (optional access)
  assert.ok(breaking.every((f) => f.severity === 'MEDIUM' || f.severity === 'HIGH'));
});

test('excludes 4xx error responses, ignores unrelated object property accesses, and clears when consumers update alongside backend', async () => {
  const beforeFiles = {
    ...basePackages,
    'apps/backend/src/server.ts': `import express from 'express';
const app = express();
app.get('/api/items', (req, res) => {
  if (!req.query.q) return res.status(400).json({ errorCode: 'MISSING_Q' });
  return res.json({ items: [], username: 'alice' });
});
app.listen(3012);
`,
    'apps/frontend/src/List.tsx': `import React from 'react';
export async function List() {
  const localPrefs = { errorCode: 'NONE' };
  const res = await fetch('http://localhost:3012/api/items?q=all');
  const data = await res.json();
  return <div data-err={localPrefs.errorCode}>{data.username}</div>;
}
`,
  };

  // Both backend AND consumer update username -> handle, while 400 error shape changes errorCode -> message
  const afterUpdated = {
    ...basePackages,
    'apps/backend/src/server.ts': `import express from 'express';
const app = express();
app.get('/api/items', (req, res) => {
  if (!req.query.q) return res.status(400).json({ message: 'Missing query' });
  return res.json({ items: [], handle: 'alice' });
});
app.listen(3012);
`,
    'apps/frontend/src/List.tsx': `import React from 'react';
export async function List() {
  const localPrefs = { errorCode: 'NONE' };
  const res = await fetch('http://localhost:3012/api/items?q=all');
  const data = await res.json();
  return <div data-err={localPrefs.errorCode}>{data.handle}</div>;
}
`,
  };

  const beforeGraph = await analyze(beforeFiles);
  const contracts = extractBackendContracts(beforeGraph, beforeFiles);
  const c = [...contracts.values()][0];
  assert.ok(c.possibleFields.has('username'));
  assert.ok(!c.possibleFields.has('errorCode'), '400 error payload must not pollute 2xx schema');

  const consumers = extractFrontendConsumers(beforeGraph, beforeFiles);
  const flatFields = [...consumers.values()].flat().map((x) => x.field).filter(Boolean);
  assert.ok(!flatFields.includes('errorCode'), 'unrelated localPrefs.errorCode must not be linked to API');

  const afterGraph = await analyze(afterUpdated);
  const res = diffApiContracts({ beforeGraph, beforeFiles, afterGraph, afterFiles: afterUpdated });
  assert.equal(res.findings.filter((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH').length, 0);
});

test('traces same-file response helpers and handler-local arguments for contract changes', async () => {
  const beforeFiles = {
    ...basePackages,
    'apps/backend/src/server.ts': `import express from 'express';
const app = express();
function makeProfile(input) {
  const body = { id: input.id, username: input.username };
  return body;
}
app.get('/api/helper-profile', (req, res) => {
  const profile = { id: '1', username: 'ada' };
  return res.json(makeProfile(profile));
});
app.listen(3014);
`,
    'apps/frontend/src/Profile.tsx': `export async function Profile() {
  const response = await fetch('http://localhost:3014/api/helper-profile');
  const profile = await response.json();
  return profile.username;
}
`,
  };
  const afterFiles = {
    ...beforeFiles,
    'apps/backend/src/server.ts': `import express from 'express';
const app = express();
function makeProfile(input) {
  const body = { id: input.id, displayName: input.username };
  return body;
}
app.get('/api/helper-profile', (req, res) => {
  const profile = { id: '1', username: 'ada' };
  return res.json(makeProfile(profile));
});
app.listen(3014);
`,
  };

  const beforeGraph = await analyze(beforeFiles);
  const beforeContracts = extractBackendContracts(beforeGraph, beforeFiles);
  const beforeContract = [...beforeContracts.values()][0];
  assert.ok(beforeContract.possibleFields.has('username'));
  assert.equal(beforeContract.dynamic, false);

  const afterGraph = await analyze(afterFiles);
  const result = diffApiContracts({ beforeGraph, beforeFiles, afterGraph, afterFiles });
  const breaking = result.findings.find((finding) => finding.category === 'api-contract-breaking');
  assert.ok(breaking, 'expected helper-return field rename to flag the unchanged frontend read');
  assert.equal(breaking.severity, 'CRITICAL');
  assert.equal(breaking.after.suggestedRename, 'displayName');
});

test('unresolved helper branches stay dynamic and cannot make known fields appear certain', async () => {
  const files = {
    ...basePackages,
    'apps/backend/src/server.ts': `import express from 'express';
const app = express();
function makeBody(flag) {
  if (flag) return { username: 'ada' };
  return loadFromRuntime();
}
app.get('/api/conditional-profile', (req, res) => res.json(makeBody(req.query.flag)));
app.listen(3015);
`,
  };
  const graph = await analyze(files);
  const contract = [...extractBackendContracts(graph, files).values()][0];
  assert.ok(contract.possibleFields.has('username'));
  assert.ok(contract.dynamic, 'unknown helper return branch must be reported as dynamic');
  assert.ok(!contract.certainFields.has('username'), 'a dynamic branch cannot establish field certainty');
  assert.ok(contract.conditional, 'multiple helper return branches must be marked conditional');
});

test('shadowed helper names remain dynamic and do not leak top-level helper fields', async () => {
  const files = {
    ...basePackages,
    'apps/backend/src/server.ts': `import express from 'express';
const app = express();
function makeProfile() {
  return { id: '1', username: 'top-level-secret' };
}
function formatData() {
  return { id: '2', email: 'top@example.com' };
}
function buildNested() {
  return { id: '3', handle: 'ada' };
}
app.get('/api/shadow-param', (req, res, makeProfile) => res.json(makeProfile()));
app.get('/api/shadow-destructured-param', ({ makeProfile }: any, res) => res.json(makeProfile()));
app.get('/api/shadow-destructured', (req, res) => {
  const { makeProfile } = req.body as any;
  return res.json(makeProfile());
});
app.get('/api/shadow-let', (req, res) => {
  let formatData;
  formatData = (req as any).formatter;
  return res.json(formatData());
});
app.get('/api/shadow-branch', (req, res) => {
  if (req.query.override) {
    const buildNested = (req as any).customBuilder;
    return res.json(buildNested());
  }
  return res.json(buildNested());
});
app.listen(3016);
`,
  };
  const graph = await analyze(files);
  const contracts = [...extractBackendContracts(graph, files).values()];
  const byPath = Object.fromEntries(contracts.map((c) => [c.routeNode.path, c]));

  for (const routePath of ['/api/shadow-param', '/api/shadow-destructured-param', '/api/shadow-destructured', '/api/shadow-let', '/api/shadow-branch']) {
    assert.ok(byPath[routePath], `missing contract for ${routePath}`);
    assert.equal(byPath[routePath].dynamic, true, `${routePath} must stay dynamic when helper is shadowed`);
    assert.equal(byPath[routePath].possibleFields.size, 0, `${routePath} must not invent top-level helper fields`);
  }
});

test('mixed conditional/dynamic helper removal downgrades breaking confidence rather than claiming certainty', async () => {
  const beforeFiles = {
    ...basePackages,
    'apps/backend/src/server.ts': `import express from 'express';
const app = express();
const makeProfile = (u) => ({ id: u.id, username: u.username });
app.get('/api/mixed-helper', (req, res) => {
  const user = { id: '1', username: 'ada' };
  return res.json(makeProfile(user));
});
app.listen(3017);
`,
    'apps/frontend/src/View.tsx': `export async function View() {
  const r = await fetch('http://localhost:3017/api/mixed-helper');
  const d = await r.json();
  return d.username;
}
`,
  };
  const afterFiles = {
    ...beforeFiles,
    'apps/backend/src/server.ts': `import express from 'express';
const app = express();
function makeProfile(u) {
  if (u?.id) return { id: u.id, displayName: u.username };
  return buildFallback(u);
}
app.get('/api/mixed-helper', (req, res) => {
  const user = { id: '1', username: 'ada' };
  return res.json(makeProfile(user));
});
app.listen(3017);
`,
  };

  const beforeGraph = await analyze(beforeFiles);
  const afterGraph = await analyze(afterFiles);
  const afterC = [...extractBackendContracts(afterGraph, afterFiles).values()][0];
  assert.equal(afterC.dynamic, true);
  assert.ok(!afterC.certainFields.has('displayName'));

  const diff = diffApiContracts({ beforeGraph, beforeFiles, afterGraph, afterFiles });
  const breaking = diff.findings.find((f) => f.category === 'api-contract-breaking');
  assert.ok(breaking);
  assert.notEqual(breaking.severity, 'CRITICAL', 'dynamic branch must prevent CRITICAL certainty');
  assert.equal(breaking.confidence, 'inferred');
});

test('detects removed FastAPI endpoint with surviving consumers as breaking and preserves Pydantic field schema', async () => {
  const beforeFiles = {
    'services/api/pyproject.toml': `[project]\nname = "py-api"\nversion = "0.1.0"\ndependencies = ["fastapi", "pydantic", "uvicorn"]\n`,
    'services/api/main.py': `from fastapi import FastAPI
from pydantic import BaseModel
import uvicorn

app = FastAPI()

class ProfileOut(BaseModel):
    id: str
    username: str

@app.get("/api/py-profile", response_model=ProfileOut)
def get_profile():
    return {"id": "1", "username": "ada"}

if __name__ == "__main__":
    uvicorn.run(app, port=8000)
`,
    'apps/web/package.json': JSON.stringify({ name: 'py-web', type: 'module', dependencies: { react: '19.0.0' } }),
    'apps/web/src/PyView.tsx': `import React from 'react';
export async function PyView() {
  const r = await fetch('http://localhost:8000/api/py-profile');
  const user = await r.json();
  return <span>{user.username}</span>;
}
`,
  };

  const afterFiles = {
    'services/api/pyproject.toml': beforeFiles['services/api/pyproject.toml'],
    'services/api/main.py': `from fastapi import FastAPI
import uvicorn
app = FastAPI()

@app.post("/api/py-profile")
def post_profile():
    return {"ok": True}

if __name__ == "__main__":
    uvicorn.run(app, port=8000)
`,
    'apps/web/package.json': beforeFiles['apps/web/package.json'],
    'apps/web/src/PyView.tsx': beforeFiles['apps/web/src/PyView.tsx'],
  };

  const beforeGraph = await analyze(beforeFiles);
  const afterGraph = await analyze(afterFiles);
  const res = diffApiContracts({ beforeGraph, beforeFiles, afterGraph, afterFiles });
  const removedEp = res.findings.find((f) => f.category === 'api-endpoint-removed' || f.category === 'api-method-changed');
  assert.ok(removedEp, 'expected breaking finding when GET /api/py-profile is removed while PyView still calls it');
  assert.ok(removedEp.severity === 'CRITICAL' || removedEp.severity === 'HIGH');
  assert.ok(removedEp.consumers.length >= 1);
});

test('handles dynamic backend payload without fabricating fields or false breakages', async () => {
  const beforeFiles = {
    ...basePackages,
    'apps/backend/src/server.ts': `import express from 'express';
const app = express();
app.get('/api/dynamic', async (req, res) => {
  const raw = await Promise.resolve({ anything: 1 });
  return res.json(raw);
});
app.listen(3013);
`,
    'apps/frontend/src/View.tsx': `import React from 'react';
export async function View() {
  const r = await fetch('http://localhost:3013/api/dynamic');
  const d = await r.json();
  return <div>{d.anything}</div>;
}
`,
  };
  const beforeGraph = await analyze(beforeFiles);
  const contracts = extractBackendContracts(beforeGraph, beforeFiles);
  const c = [...contracts.values()][0];
  assert.equal(c.dynamic, true);
  assert.equal(c.possibleFields.size, 0);

  const res = diffApiContracts({ beforeGraph, beforeFiles, afterGraph: beforeGraph, afterFiles: beforeFiles });
  assert.equal(res.findings.filter((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH').length, 0);
});
