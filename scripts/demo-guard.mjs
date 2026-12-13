import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { analyzeChangeReport, formatChangeReportText } from '../src/change-intelligence.mjs';
import { installGuard } from '../src/git-guard.mjs';
import { answerQuestion, startServer } from '../src/server.mjs';
import { initStore, openStore } from '../src/store.mjs';
import { history, sync } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';

const flags = process.argv.slice(2);
const auto = flags.includes('--auto');
const noOpen = flags.includes('--no-open') || auto;
const jsonOut = flags.includes('--json');

const root = mkdtempSync(join(tmpdir(), 'weavex-guard-demo-'));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const write = (file, data) => {
  const full = join(root, file);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
};

function setupDemoRepo() {
  git('init', '-q');
  write('package.json', { name: 'weavex-guard-demo', private: true, workspaces: ['apps/*'] });

  write('apps/backend/package.json', {
    name: 'users-api',
    type: 'module',
    scripts: { start: 'node src/server.ts' },
    dependencies: { express: '4.19.0' },
  });
  write('apps/frontend/package.json', {
    name: 'web-portal',
    type: 'module',
    scripts: { dev: 'vite', test: 'node --test' },
    dependencies: { react: '19.0.0', vite: '6.0.0' },
  });
  write('apps/worker/package.json', {
    name: 'notify-worker',
    type: 'module',
    scripts: { worker: 'node src/notifications.ts' },
  });

  write('apps/backend/src/users.mjs', `export function getUserProfile(id) {
  return { id: String(id), username: 'alice', email: 'alice@example.com' };
}
`);
  write('apps/backend/src/server.ts', `import express from 'express';
import { getUserProfile } from './users.mjs';

const app = express();
app.get('/api/users/:id', (req, res) => {
  const profile = getUserProfile(req.params.id);
  return res.json({ id: profile.id, username: profile.username, email: profile.email });
});
app.listen(3002);
`);
  write('apps/frontend/src/profileViewModel.mjs', `export function formatProfileHeadline(user) {
  if (!user || typeof user.username !== 'string' || !user.username) {
    throw new Error('Expected user.username from /api/users/:id');
  }
  return \`@\${user.username}\`;
}
`);
  write('apps/frontend/src/ProfilePage.tsx', `import React from 'react';
import { formatProfileHeadline } from './profileViewModel.mjs';

export async function ProfilePage() {
  const res = await fetch('http://localhost:3002/api/users/42');
  const data = await res.json();
  return <main><h1>{data.username}</h1><p>{formatProfileHeadline(data)}</p></main>;
}
`);
  write('apps/frontend/src/UserCard.tsx', `import React from 'react';

export async function UserCard() {
  const res = await fetch('http://localhost:3002/api/users/42');
  const user = await res.json();
  return <span>@{user.username}</span>;
}
`);
  write('apps/frontend/src/AccountSettings.tsx', `import React from 'react';

export async function AccountSettings() {
  const res = await fetch('http://localhost:3002/api/users/42');
  const { username } = await res.json();
  return <label>Handle: {username}</label>;
}
`);
  write('apps/worker/src/notifications.ts', `import { getUserProfile } from '../../backend/src/users.mjs';

export async function sendWelcomeDigest(userId: string) {
  const profile = getUserProfile(userId);
  return \`Welcome \${profile.username}\`;
}
`);
  write('tests/users.test.mjs', `import test from 'node:test';
import assert from 'node:assert/strict';
import { getUserProfile } from '../apps/backend/src/users.mjs';

test('returns user profile with expected contract field', () => {
  const p = getUserProfile('42');
  assert.equal(p.username, 'alice');
});
`);
  write('tests/profile.test.mjs', `import test from 'node:test';
import assert from 'node:assert/strict';
import { getUserProfile } from '../apps/backend/src/users.mjs';
import { formatProfileHeadline } from '../apps/frontend/src/profileViewModel.mjs';

test('formats profile response for frontend headline', () => {
  const headline = formatProfileHeadline(getUserProfile('42'));
  assert.equal(headline, '@alice');
});
`);

  git('add', '.');
  git('-c', 'user.name=Weavex Demo', '-c', 'user.email=demo@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'feat: initial user profile API & consumers');

  write('apps/backend/src/users.mjs', `export function getUserProfile(id) {
  return { id: String(id), username: 'alice', email: 'alice@example.com', role: 'member' };
}
`);
  git('add', 'apps/backend/src/users.mjs');
  git('-c', 'user.name=Weavex Demo', '-c', 'user.email=demo@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'feat: include role in user profile');
}

let store;
let server;
try {
  setupDemoRepo();
  initStore(root);
  store = openStore(root);
  await history(root, store, createWorktreeAnalyzer({ store }), 5);
  await sync(root, store, createWorktreeAnalyzer({ store }));
  installGuard(root, { strict: true });

  const rl = auto ? null : createInterface({ input: process.stdin, output: process.stdout });
  const wait = (msg) => auto
    ? Promise.resolve()
    : new Promise((res) => rl.question(`\nPress Enter to ${msg}... `, () => res()));

  server = await startServer({ root, store, port: 0, openBrowser: !noOpen });
  if (!jsonOut) {
    console.log(`\n[Stage 1] Clean baseline initialized at ${root}`);
    console.log(`Explorer running at ${server.url}`);
  }
  await wait('introduce breaking backend API change (username -> name)');

  // Stage 2: Introduce breaking API contract change
  write('apps/backend/src/users.mjs', `export function getUserProfile(id) {
  return { id: String(id), name: 'alice', email: 'alice@example.com', role: 'member' };
}
`);
  write('apps/backend/src/server.ts', `import express from 'express';
import { getUserProfile } from './users.mjs';

const app = express();
app.get('/api/users/:id', (req, res) => {
  const profile = getUserProfile(req.params.id);
  return res.json({ id: profile.id, name: profile.name, email: profile.email });
});
app.listen(3002);
`);

  const worktreeReport = await analyzeChangeReport({ root, store, base: 'HEAD', target: 'WORKTREE' });
  const aiResult = await answerQuestion(
    { question: 'What did I just break?', revision: 'WORKTREE' },
    {
      loadRevision: (rev) => store.load(rev),
      listRevisions: () => store.list(),
      getChangeReport: async () => worktreeReport,
    },
  );
  if (!jsonOut) {
    console.log('\n[Stage 2] Live Change Radar detected breaking contract change:');
    console.log(formatChangeReportText(worktreeReport, { explain: true }));
    console.log('\n[Stage 2b] Weavex AI grounded response:');
    console.log(aiResult.answer);
  }
  await wait('stage backend files and run Weavex Guard check --staged');

  // Stage 3: Stage partial backend changes & test staged analyzer
  git('add', 'apps/backend/src/users.mjs', 'apps/backend/src/server.ts');
  const stagedReport = await analyzeChangeReport({ root, store, base: 'HEAD', target: 'INDEX' });
  if (!jsonOut) {
    console.log(`\n[Stage 3] Staged pre-commit check: breakingChanges=${stagedReport.summary.breakingChanges}`);
  }
  await wait('repair all stale frontend, worker & test consumers and stage repairs');

  // Stage 4: Repair consumers and tests, AND stage repairs cleanly
  write('apps/frontend/src/profileViewModel.mjs', `export function formatProfileHeadline(user) {
  if (!user || typeof user.name !== 'string' || !user.name) {
    throw new Error('Expected user.name from /api/users/:id');
  }
  return \`@\${user.name}\`;
}
`);
  write('apps/frontend/src/ProfilePage.tsx', `import React from 'react';
import { formatProfileHeadline } from './profileViewModel.mjs';

export async function ProfilePage() {
  const res = await fetch('http://localhost:3002/api/users/42');
  const data = await res.json();
  return <main><h1>{data.name}</h1><p>{formatProfileHeadline(data)}</p></main>;
}
`);
  write('apps/frontend/src/UserCard.tsx', `import React from 'react';

export async function UserCard() {
  const res = await fetch('http://localhost:3002/api/users/42');
  const user = await res.json();
  return <span>@{user.name}</span>;
}
`);
  write('apps/frontend/src/AccountSettings.tsx', `import React from 'react';

export async function AccountSettings() {
  const res = await fetch('http://localhost:3002/api/users/42');
  const { name } = await res.json();
  return <label>Handle: {name}</label>;
}
`);
  write('apps/worker/src/notifications.ts', `import { getUserProfile } from '../../backend/src/users.mjs';

export async function sendWelcomeDigest(userId: string) {
  const profile = getUserProfile(userId);
  return \`Welcome \${profile.name}\`;
}
`);
  write('tests/users.test.mjs', `import test from 'node:test';
import assert from 'node:assert/strict';
import { getUserProfile } from '../apps/backend/src/users.mjs';

test('returns user profile with expected contract field', () => {
  const p = getUserProfile('42');
  assert.equal(p.name, 'alice');
});
`);
  write('tests/profile.test.mjs', `import test from 'node:test';
import assert from 'node:assert/strict';
import { getUserProfile } from '../apps/backend/src/users.mjs';
import { formatProfileHeadline } from '../apps/frontend/src/profileViewModel.mjs';

test('formats profile response for frontend headline', () => {
  const headline = formatProfileHeadline(getUserProfile('42'));
  assert.equal(headline, '@alice');
});
`);

  git('add', 'apps', 'tests');

  const repairedWorktree = await analyzeChangeReport({ root, store, base: 'HEAD', target: 'WORKTREE' });
  const repairedStaged = await analyzeChangeReport({ root, store, base: 'HEAD', target: 'INDEX' });
  if (!jsonOut) {
    console.log('\n[Stage 4] Previous incompatibility resolved. No blocking changes detected.');
    console.log(
      `Worktree: ${repairedWorktree.summary.filesChanged} files changed · ` +
      `${repairedWorktree.summary.breakingChanges} blocking · ` +
      `${repairedWorktree.affectedTests?.totalFiles ?? 0} relevant test(s) identified`,
    );
    console.log(
      `Staged (INDEX): ${repairedStaged.summary.filesChanged} files staged · ` +
      `${repairedStaged.summary.breakingChanges} blocking`,
    );
  }
  if (jsonOut) {
    console.log(JSON.stringify({
      worktreeBreaking: worktreeReport.summary.breakingChanges,
      stagedBreaking: stagedReport.summary.breakingChanges,
      repairedWorktreeBreaking: repairedWorktree.summary.breakingChanges,
      repairedStagedBreaking: repairedStaged.summary.breakingChanges,
      aiMode: aiResult.mode,
      affectedTests: repairedWorktree.affectedTests?.totalFiles ?? 0,
      testCommands: repairedWorktree.affectedTests?.commands ?? [],
    }, null, 2));
  }
  await wait('exit demo');
  rl?.close();
} finally {
  await server?.close();
  store?.close();
  rmSync(root, { recursive: true, force: true });
}
