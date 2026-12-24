import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
let est: { cookie: string; id: string };
let func: { cookie: string; id: string };
let loc = '';
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, payload, headers: { cookie } });
const balance = async (pid: string) => Number((await getPool().query('SELECT coalesce(sum(quantity),0)::text AS q FROM stock_balances WHERE product_id = $1 AND location_id = $2', [pid, loc])).rows[0].q);

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  est = await asRole(app, 'ESTOQUISTA');
  func = await asRole(app, 'FUNCIONARIO');
  loc = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central' ORDER BY sort_order LIMIT 1`)).rows[0].id;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('correção manual de saldo', () => {
  it('estoquista corrige para menos e para mais; só a diferença vira ajuste com motivo', async () => {
    const p = await call(owner.cookie, 'POST', '/api/products', { internalCode: `COR-${randomUUID().slice(0, 6)}`, name: 'Picolé correção', unitCode: 'UN', salePrice: '4.00' });
    const pid = p.json().id;
    await call(owner.cookie, 'POST', '/api/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: pid, quantity: '10', toLocationId: loc, unitCost: '1.50' }] });
    const key = randomUUID();
    const down = await call(est.cookie, 'POST', '/api/stock/set-quantity', { productId: pid, locationId: loc, countedQty: '7', reason: 'sistema antigo estava errado', idempotencyKey: key });
    expect(down.statusCode, down.body).toBe(200);
    expect(down.json()).toMatchObject({ changed: true, system: '10', counted: '7', difference: '-3' });
    expect(await balance(pid)).toBe(7);
    // reenvio com a mesma chave não lança de novo
    const again = await call(est.cookie, 'POST', '/api/stock/set-quantity', { productId: pid, locationId: loc, countedQty: '7', reason: 'sistema antigo estava errado', idempotencyKey: key });
    expect(again.json().changed).toBe(false);
    const up = await call(owner.cookie, 'POST', '/api/stock/set-quantity', { productId: pid, locationId: loc, countedQty: '12', reason: 'achei caixa no fundo do freezer', idempotencyKey: randomUUID() });
    expect(up.json()).toMatchObject({ changed: true, difference: '5' });
    expect(await balance(pid)).toBe(12);
    const mv = (await getPool().query(`SELECT movement_type, reason FROM stock_movements WHERE id = $1`, [up.json().movement.id])).rows[0];
    expect(mv.movement_type).toBe('ajuste_inventario');
    expect(mv.reason).toMatch(/sistema 7, contado 12\. achei caixa/);
  });

  it('valida motivo, unidade inteira e permissão', async () => {
    const p = await call(owner.cookie, 'POST', '/api/products', { internalCode: `COR-${randomUUID().slice(0, 6)}`, name: 'Pote correção', unitCode: 'UN', salePrice: '9.00' });
    const pid = p.json().id;
    const body = { productId: pid, locationId: loc, countedQty: '2', reason: 'ok', idempotencyKey: randomUUID() };
    expect((await call(est.cookie, 'POST', '/api/stock/set-quantity', body)).statusCode).toBe(400);
    expect((await call(est.cookie, 'POST', '/api/stock/set-quantity', { ...body, reason: 'contagem do dia', countedQty: '2.5' })).statusCode).toBe(400);
    expect((await call(func.cookie, 'POST', '/api/stock/set-quantity', { ...body, reason: 'contagem do dia' })).statusCode).toBe(403);
  });
});
