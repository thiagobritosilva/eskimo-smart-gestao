import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Proprietários: vendas de cada caixa por dia e por operador. Dados fictícios. */
let app: FastifyInstance;
let owner: { cookie: string; id: string };
let opA: { cookie: string; id: string };
let opB: { cookie: string; id: string };
let t1: string; let t2: string; let prod: string;
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const sell = (op: { cookie: string }, terminalId: string, qty: string, method: string, amount: string) =>
  call(op.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: qty }], payments: [{ methodCode: method, amount }] });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  opA = await asRole(app, 'FUNCIONARIO');
  opB = await asRole(app, 'FUNCIONARIO');
  const central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  prod = (await call(owner.cookie, 'POST', '/products', { internalCode: `REL-${randomUUID().slice(0, 5).toUpperCase()}`, name: 'Picolé Relatório', unitCode: 'UN', salePrice: '5.00' })).json().id;
  await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '50', toLocationId: central, unitCost: '2.00' }] });
  t1 = (await call(opA.cookie, 'POST', '/pos/terminals', {})).json().id;
  t2 = (await call(opB.cookie, 'POST', '/pos/terminals', {})).json().id;
  expect((await call(opA.cookie, 'POST', `/pos/terminals/${t1}/open`, { counted: '50.00' })).statusCode).toBe(201);
  expect((await call(opB.cookie, 'POST', `/pos/terminals/${t2}/open`, { counted: '50.00' })).statusCode).toBe(201);
  expect((await sell(opA, t1, '2', 'dinheiro', '20.00')).statusCode).toBe(201); // troco 10 → dinheiro 10
  expect((await sell(opA, t1, '1', 'pix', '5.00')).statusCode).toBe(201);
  expect((await sell(opB, t2, '3', 'credito', '15.00')).statusCode).toBe(201);
  const c = (await sell(opB, t2, '1', 'debito', '5.00')).json();
  expect((await call(owner.cookie, 'POST', `/pos/sales/${c.id}/cancel`, { reason: 'Teste de cancelamento' })).statusCode).toBe(200);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('Relatórios de vendas dos caixas', () => {
  it('por caixa e dia: formas de pagamento, total e canceladas; filtro por caixa', async () => {
    const r = (await call(owner.cookie, 'GET', `/reports/caixa-dia?from=${today}&to=${today}&terminalId=${t1}`)).json();
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ dia: today, vendas: 2, dinheiro: '10.00', pix: '5.00', total: '15.00', canceladas: 0, ticket: '7.50' });
    const r2 = (await call(owner.cookie, 'GET', `/reports/caixa-dia?from=${today}&to=${today}&terminalId=${t2}`)).json();
    expect(r2.rows[0]).toMatchObject({ vendas: 1, credito: '15.00', total: '15.00', canceladas: 1, canceladas_valor: '5.00' });
  });

  it('por operador e dia, e detalhado; filtro por operador', async () => {
    const r = (await call(owner.cookie, 'GET', `/reports/caixa-operador?from=${today}&to=${today}&operatorId=${opB.id}`)).json();
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ vendas: 1, total: '15.00', canceladas: 1 });
    const d = (await call(owner.cookie, 'GET', `/reports/caixa-vendas?from=${today}&to=${today}&operatorId=${opA.id}`)).json();
    expect(d.rows).toHaveLength(2);
    expect(d.rows.map((x: { pagamento: string }) => x.pagamento).sort()).toEqual(['Dinheiro 10,00', 'Pix 5,00']);
    const xlsx = await call(owner.cookie, 'GET', `/reports/caixa-dia/xlsx?from=${today}&to=${today}`);
    expect(xlsx.statusCode).toBe(200);
    const opts = (await call(owner.cookie, 'GET', '/reports/options/caixa')).json();
    expect(opts.terminals.some((t: { id: string }) => t.id === t1)).toBe(true);
    expect(opts.operators.some((o: { id: string }) => o.id === opA.id)).toBe(true);
    // operador de caixa não acessa relatórios
    expect((await call(opA.cookie, 'GET', `/reports/caixa-dia?from=${today}&to=${today}`)).statusCode).toBe(403);
  });
});
