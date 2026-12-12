import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('Drizzle update and insert operations write their real table columns', async () => {
  const graph = await analyze({
    'src/db/schema.ts': `
import { pgTable, text, integer } from 'drizzle-orm/pg-core';
export const invoices = pgTable('invoices', {
  status: text('status').notNull(),
  total: integer('total').notNull(),
});
`,
    'src/data/invoices.ts': `
import { invoices } from '../db/schema';
export async function markPaid(db: any) {
  await db.update(invoices).set({ status: 'paid' });
}
export async function addInvoice(db: any) {
  await db.insert(invoices).values({ status: 'open', total: 10 });
}
`,
  });

  const markPaid = graph.nodes.find((node) => node.type === 'function' && node.name === 'markPaid');
  const addInvoice = graph.nodes.find((node) => node.type === 'function' && node.name === 'addInvoice');
  assert.ok(markPaid, 'update operation has a function scope');
  assert.ok(addInvoice, 'insert operation has a function scope');

  const columnWrites = graph.edges.filter((edge) =>
    edge.label === 'writes_to' && edge.target.startsWith('column:invoices:')
  );
  assert.ok(columnWrites.some((edge) => edge.source === markPaid.id && edge.target === 'column:invoices:status'),
    'Drizzle .set({ status }) writes the status column');
  assert.ok(columnWrites.some((edge) => edge.source === addInvoice.id && edge.target === 'column:invoices:status'),
    'Drizzle .values({ status }) writes the status column');
  assert.ok(columnWrites.some((edge) => edge.source === addInvoice.id && edge.target === 'column:invoices:total'),
    'Drizzle .values({ total }) writes the total column');
});

test('Drizzle column writes do not link unrelated objects or unknown columns', async () => {
  const graph = await analyze({
    'src/db/schema.ts': `
import { pgTable, text } from 'drizzle-orm/pg-core';
export const invoices = pgTable('invoices', { status: text('status') });
`,
    'src/data/invoices.ts': `
import { invoices } from '../db/schema';
export async function updateInvoice(db: any) {
  await db.update(invoices).set({ status: 'paid', missing: 'ignored' });
}
export function unrelatedWrite(unrelated: any) {
  unrelated.status = 'untouched';
}
`,
  });

  const updateInvoice = graph.nodes.find((node) => node.type === 'function' && node.name === 'updateInvoice');
  assert.ok(updateInvoice, 'update operation has a function scope');
  const unrelated = graph.nodes.find(node => node.name === 'unrelatedWrite' && node.type === 'function');
  assert.ok(unrelated);
  assert.ok(!graph.edges.some(edge => edge.source === unrelated.id && edge.label === 'writes_to'
    && edge.target.startsWith('column:')), 'matching property names alone cannot establish writes');
  assert.ok(graph.edges.some((edge) =>
    edge.source === updateInvoice.id && edge.label === 'writes_to' && edge.target === 'column:invoices:status'
  ), 'known Drizzle column is connected');
  assert.ok(!graph.edges.some((edge) =>
    edge.source === updateInvoice.id && edge.target.startsWith('column:') && edge.target !== 'column:invoices:status'
  ), 'unknown and unrelated properties do not become Drizzle column writes');
});
