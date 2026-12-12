import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('testing detector emits substitutes edges for vi.mock factories, spyOn.mockImplementation, __mocks__, moduleNameMapper, and DI test overrides', async () => {
  const files = {
    'package.json': JSON.stringify({ name: 'sub-app', type: 'module', devDependencies: { vitest: '2.0.0' } }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
    'src/mailer.ts': 'export const mailer = { sendEmail(to: string) { return to; } };\n',
    'src/db.ts': 'export function queryDb() { return []; }\n',
    'src/clock.ts': 'export function now() { return 1; }\n',
    'src/__mocks__/clock.ts': 'export function now() { return 999; }\n',
    'src/repo.ts': 'export class RealRepo {}\n',
    'src/fake-db.ts': 'export function queryDb() { return ["fake"]; }\n',
    'jest.config.js': 'module.exports = { moduleNameMapper: { "^@/db$": "<rootDir>/src/fake-db.ts" } };\n',
    'tests/mailer.test.ts': [
      'import { vi, it } from "vitest";',
      'import { mailer } from "../src/mailer";',
      'import { RealRepo } from "../src/repo";',
      'vi.mock("@/mailer", () => ({ mailer: { sendEmail: () => "ok" } }));',
      'const container = { register(_a: any, _b: any) {} };',
      'class FakeRepo {}',
      'it("substitutes deps", () => {',
      '  vi.spyOn(mailer, "sendEmail").mockImplementation(() => "mocked");',
      '  container.register(RealRepo, FakeRepo);',
      '});',
    ].join('\n'),
  };

  const graph = await analyze(files);
  const subs = graph.edges.filter((e) => e.label === 'substitutes');

  assert.ok(subs.some((e) => e.source === 'mock:tests/mailer.test.ts:@/mailer' && e.target === 'file:src/mailer.ts'), 'vi.mock with tsconfig alias and factory');
  assert.ok(subs.some((e) => e.source === 'test_suite:tests/mailer.test.ts' && e.target === 'function:src/mailer.ts:sendEmail'), 'spyOn.mockImplementation');
  assert.ok(subs.some((e) => e.source === 'file:src/__mocks__/clock.ts' && e.target === 'file:src/clock.ts'), 'manual __mocks__ directory');
  assert.ok(subs.some((e) => e.source === 'file:src/fake-db.ts' && e.target === 'file:src/db.ts'), 'jest moduleNameMapper alias');
  assert.ok(subs.some((e) => e.source === 'class:tests/mailer.test.ts:FakeRepo' && e.target === 'class:src/repo.ts:RealRepo'), 'DI container.register override');
});
