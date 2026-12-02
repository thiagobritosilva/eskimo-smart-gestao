import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, PASSWORD, setupApp } from './helpers.js';

/** Caixa: pedido iFood com produtos bipados e "desconto sócios" para degustação. Dados fictícios. */
let app: FastifyInstance;
let owner: { cookie: string; id: string };
let op: { cookie: string; id: string };
let terminalId: string;
let prod: string;
let central: string;
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const stock = async () => Number((await getPool().query('SELECT coalesce(sum(quantity), 0)::text AS q FROM stock_balances WHERE product_id = $1', [prod])).rows[0].q);

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  op = await asRole(app, 'FUNCIONARIO');
  central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  const r = await call(owner.cookie, 'POST', '/products', { internalCode: `CXE-${randomUUID().slice(0, 5).toUpperCase()}`, name: 'Pote Extras Teste', unitCode: 'UN', salePrice: '12.00' });
  prod = r.json().id;
  await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '40', toLocationId: central, unitCost: '4.50' }] });
  terminalId = (await call(op.cookie, 'POST', '/pos/terminals', {})).json().id;
  expect((await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '50.00' })).statusCode).toBe(201);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('Caixa — extras', () => {
  it('pedido iFood com os produtos bipados (sem cardápio): baixa o estoque e entra no turno do caixa', async () => {
    const before = await stock();
    const r = await call(owner.cookie, 'POST', '/ifood/orders', {
      orderCode: `T${Date.now()}`, soldAt: new Date().toISOString(), idempotencyKey: randomUUID(),
      items: [{ productId: prod, quantity: '3', unitPrice: '14.90' }], fees: { commission: '5.00', paymentFee: '1.00' },
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ itemsAmount: '44.70', stockStatus: 'alocada' });
    expect(await stock()).toBe(before - 3);
    const it = (await getPool().query(`SELECT description, quantity::text, gross_amount::text FROM sale_items WHERE sale_id = $1`, [r.json().saleId])).rows[0];
    expect(it).toMatchObject({ description: 'Pote Extras Teste', quantity: '3.000', gross_amount: '44.70' });
    // item precisa ser do cardápio OU produto
    expect((await call(owner.cookie, 'POST', '/ifood/orders', { orderCode: `X${Date.now()}`, soldAt: new Date().toISOString(), idempotencyKey: randomUUID(), items: [{ quantity: '1', unitPrice: '1.00' }], fees: { commission: '0', paymentFee: '0' } })).statusCode).toBe(400);
  });

  it('desconto sócios → retirada para degustação: baixa a custo, sem venda nem nota, autorização de uso único', async () => {
    const before = await stock();
    const a = (await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/owner-discount`, { ownerId: owner.id, password: PASSWORD })).json();
    const t = await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/owner-discount/${a.authorizationId}/tasting`, { items: [{ productId: prod, quantity: '2' }] });
    expect(t.statusCode, t.body).toBe(200);
    expect(t.json()).toMatchObject({ kind: 'brinde', purpose: 'degustacao', total_cost: '9.00', sale_id: null, beneficiary: 'Clientes da loja' });
    expect(t.json().notes).toMatch(/Caixa .* autorizado por/);
    expect(await stock()).toBe(before - 2);
    const used = (await getPool().query('SELECT used_cost_out_id FROM pos_owner_authorizations WHERE id = $1', [a.authorizationId])).rows[0];
    expect(used.used_cost_out_id).toBe(t.json().id);
    // não reaproveita a autorização (nem para venda)
    expect((await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/owner-discount/${a.authorizationId}/tasting`, { items: [{ productId: prod, quantity: '1' }] })).statusCode).toBe(422);
    expect((await call(op.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '1' }], payments: [{ methodCode: 'dinheiro', amount: '12.00' }], ownerAuthorizationId: a.authorizationId })).statusCode).toBe(422);
  });
});
