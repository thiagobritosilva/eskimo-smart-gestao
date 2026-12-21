import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Venda do caixa sem saldo: baixa assim mesmo, o estoque fica negativo e a entrada da nota regulariza. */
let app: FastifyInstance;
let owner: { cookie: string; id: string };
let operador: { cookie: string; id: string };
let central: string;
let terminalId: string;
let pA: string; // sem estoque nenhum
let pB: string; // 3 no estoque
const tag = String(Math.floor(1000 + Math.random() * 9000));
interface Req { method: 'GET' | 'POST' | 'PUT' | 'PATCH'; url: string; payload?: unknown }
const call = (cookie: string, r: Req) => app.inject({ method: r.method, url: r.url, payload: r.payload as Record<string, unknown>, headers: { cookie } });
const stockAt = async (id: string, loc = central) => Number((await getPool().query('SELECT coalesce(sum(quantity),0) AS q FROM stock_balances WHERE product_id = $1 AND location_id = $2', [id, loc])).rows[0].q);
const sell = (items: { productId: string; quantity: string }[], amount: string) =>
  call(operador.cookie, { method: 'POST', url: '/api/pos/sales', payload: { terminalId, idempotencyKey: randomUUID(), items, payments: [{ methodCode: 'dinheiro', amount }] } });
const move = (payload: Record<string, unknown>) => call(owner.cookie, { method: 'POST', url: '/api/stock/movements', payload: { idempotencyKey: randomUUID(), ...payload } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  operador = await asRole(app, 'FUNCIONARIO');
  central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central' ORDER BY sort_order LIMIT 1`)).rows[0].id;
  const mk = async (code: string, qty?: string) => {
    const r = await call(owner.cookie, { method: 'POST', url: '/api/products', payload: { internalCode: `NEG${tag}${code}`, name: `Picolé negativo ${code} ${tag}`, unitCode: 'UN', costPrice: '2.00', salePrice: '5.00' } });
    expect(r.statusCode, r.body).toBe(201);
    if (qty) expect((await move({ type: 'entrada_inicial', lines: [{ productId: r.json().id, quantity: qty, toLocationId: central, unitCost: '2.00' }] })).statusCode).toBe(201);
    return r.json().id as string;
  };
  pA = await mk('A');
  pB = await mk('B', '3');
  const t = await call(owner.cookie, { method: 'POST', url: '/api/pos/terminals', payload: { code: `n${tag}`, name: `Caixa neg ${tag}`, locationIds: [central], openingCash: '50.00' } });
  expect(t.statusCode, t.body).toBe(201);
  terminalId = t.json().id;
  expect((await call(operador.cookie, { method: 'POST', url: `/api/pos/terminals/${terminalId}/open`, payload: { counted: '50.00' } })).statusCode).toBe(201);
});
afterAll(async () => {
  await call(owner.cookie, { method: 'PATCH', url: `/api/pos/terminals/${terminalId}`, payload: { isActive: false } });
  await app.close();
  await closePool();
});

describe('caixa: venda sem saldo deixa o estoque negativo', () => {
  it('produto sem estoque e produto com saldo menor que o vendido: a venda passa e a baixa acontece (negativo no central)', async () => {
    const s = await sell([{ productId: pA, quantity: '2' }, { productId: pB, quantity: '5' }], '35.00');
    expect(s.statusCode, s.body).toBe(201);
    expect(s.json()).toMatchObject({ status: 'concluida', stock_status: 'alocada' });
    expect(await stockAt(pA)).toBe(-2);
    expect(await stockAt(pB)).toBe(-2);
    const mv = (await getPool().query('SELECT m.reason, sum(l.quantity)::text AS q FROM sales s JOIN stock_movements m ON m.id = s.stock_movement_id JOIN stock_movement_lines l ON l.movement_id = m.id WHERE s.id = $1 GROUP BY m.reason', [s.json().id])).rows[0];
    expect(mv.q).toBe('7.000'); // a movimentação registra tudo o que saiu
    expect(mv.reason).toMatch(new RegExp(`vendido sem saldo.*negativo A ${tag}: 2.*negativo B ${tag}: 2`));
    // integridade: saldo materializado = soma das movimentações
    expect((await getPool().query('SELECT count(*)::int AS n FROM stock_integrity_check WHERE product_id = ANY($1)', [[pA, pB]])).rows[0].n).toBe(0);
  });

  it('negativo aparece no estoque e nas notificações; outras saídas continuam bloqueadas sem saldo', async () => {
    const bal = (await call(owner.cookie, { method: 'GET', url: `/api/stock/balances?productId=${pA}` })).json();
    expect(bal).toEqual([expect.objectContaining({ product_id: pA, quantity: '-2.000' })]);
    const al = (await call(owner.cookie, { method: 'GET', url: '/api/alerts' })).json();
    const g = (al.groups ?? al).find((x: { key: string }) => x.key === 'stock_negative');
    expect(g.rows.map((r: { id: string }) => r.id)).toEqual(expect.arrayContaining([pA, pB]));
    const perda = await move({ type: 'perda', reason: 'teste', lines: [{ productId: pA, quantity: '1', fromLocationId: central }] });
    expect(perda.statusCode).toBe(422);
    expect(perda.json().error.message).toMatch(/Saldo insuficiente/);
  });

  it('entrada da nota regulariza: soma no saldo negativo; custo médio passa a ser o da entrada', async () => {
    expect((await move({ type: 'entrada_compra', lines: [{ productId: pA, quantity: '10', toLocationId: central, unitCost: '2.40' }] })).statusCode).toBe(201);
    expect(await stockAt(pA)).toBe(8);
    expect((await getPool().query('SELECT avg_cost::text FROM products WHERE id = $1', [pA])).rows[0].avg_cost).toBe('2.4000');
    expect((await getPool().query('SELECT count(*)::int AS n FROM stock_balances WHERE product_id = $1', [pA])).rows[0].n).toBe(1);
    // vende de novo com saldo: baixa normal
    const s = await sell([{ productId: pA, quantity: '3' }], '15.00');
    expect(s.json()).toMatchObject({ stock_status: 'alocada' });
    expect(await stockAt(pA)).toBe(5);
  });

  it('cancelamento da venda que deixou negativo devolve o estoque (volta a zero no B)', async () => {
    const s = await sell([{ productId: pB, quantity: '1' }], '5.00');
    expect(await stockAt(pB)).toBe(-3);
    const c = await call(owner.cookie, { method: 'POST', url: `/api/pos/sales/${s.json().id}/cancel`, payload: { reason: 'teste de estorno' } });
    expect(c.statusCode, c.body).toBe(200);
    expect(await stockAt(pB)).toBe(-2);
    expect((await getPool().query('SELECT count(*)::int AS n FROM stock_integrity_check WHERE product_id = $1', [pB])).rows[0].n).toBe(0);
  });

  it('correção pela contagem ("contei X") parte do saldo negativo e acerta o estoque', async () => {
    expect(await stockAt(pB)).toBe(-2);
    const r = await call(owner.cookie, { method: 'POST', url: '/api/stock/set-quantity', payload: { productId: pB, locationId: central, countedQty: '4', reason: 'contagem do freezer', idempotencyKey: randomUUID() } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ system: '-2', counted: '4', difference: '6' });
    expect(await stockAt(pB)).toBe(4);
  });
});
