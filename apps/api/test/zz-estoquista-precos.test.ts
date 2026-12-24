import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
let est: { cookie: string; id: string };
let central = '';
const call = (cookie: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, payload, headers: { cookie } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  est = await asRole(app, 'ESTOQUISTA');
  central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central' ORDER BY sort_order LIMIT 1`)).rows[0].id;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('estoquista: preço, entrada e contagem', () => {
  it('altera o preço de venda (com histórico), mas não o custo', async () => {
    const p = await call(owner.cookie, 'POST', '/api/products', { internalCode: `EST-${randomUUID().slice(0, 6)}`, name: 'Picolé estoquista', unitCode: 'UN', salePrice: '5.00', costPrice: '2.00' });
    expect(p.statusCode, p.body).toBe(201);
    const id = p.json().id;
    const r = await call(est.cookie, 'PATCH', `/api/products/${id}`, { salePrice: '6.50', costPrice: '0.10' });
    expect(r.statusCode, r.body).toBe(200);
    const db = (await getPool().query('SELECT sale_price::text, cost_price::text FROM products WHERE id = $1', [id])).rows[0];
    expect(db).toEqual({ sale_price: '6.50', cost_price: '2.0000' });
    const h = (await getPool().query(`SELECT changed_by FROM product_price_history WHERE product_id = $1 AND field = 'sale_price' ORDER BY id DESC LIMIT 1`, [id])).rows[0];
    expect(h.changed_by).toBe(est.id);
  });

  it('dá entrada por compra e (desde a 0063) lança estoque inicial', async () => {
    const p = await call(owner.cookie, 'POST', '/api/products', { internalCode: `EST-${randomUUID().slice(0, 6)}`, name: 'Pote estoquista', unitCode: 'UN', salePrice: '20.00' });
    const id = p.json().id;
    const buy = await call(est.cookie, 'POST', '/api/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_compra', referenceDoc: 'sem nota', lines: [{ productId: id, quantity: '4', toLocationId: central, unitCost: '8.00' }] });
    expect(buy.statusCode, buy.body).toBe(201);
    const initial = await call(est.cookie, 'POST', '/api/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: id, quantity: '1', toLocationId: central, unitCost: '8.00' }] });
    expect(initial.statusCode, initial.body).toBe(201);
  });
});
