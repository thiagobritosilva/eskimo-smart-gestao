import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { expandCentral } from '../src/modules/stock/freezer-first.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
let central = '';
let fzA = '';
let fzB = '';
const call = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => app.inject({ method, url, payload, headers: { cookie: owner.cookie } });
const bal = async (pid: string, loc: string) => Number((await getPool().query('SELECT coalesce(sum(quantity),0)::text AS q FROM stock_balances WHERE product_id = $1 AND location_id = $2', [pid, loc])).rows[0].q);

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central' LIMIT 1`)).rows[0].id;
  fzA = (await getPool().query(`SELECT id FROM locations WHERE code = 'PROP-06'`)).rows[0].id;
  fzB = (await getPool().query(`SELECT id FROM locations WHERE code = 'PROP-07'`)).rows[0].id;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('estoque central = total dos freezers (saídas)', () => {
  it('a lista de locais com o central vira: freezers na ordem, central por último', async () => {
    const ids = await expandCentral(getPool(), [central]);
    expect(ids.at(-1)).toBe(central);
    expect(ids.length).toBeGreaterThan(20);
    // freezer já listado não se repete; lista sem central não muda
    const withA = await expandCentral(getPool(), [fzA, central]);
    expect(withA[0]).toBe(fzA);
    expect(withA.filter((x) => x === fzA)).toHaveLength(1);
    expect(await expandCentral(getPool(), [fzB, fzA])).toEqual([fzB, fzA]);
  });

  it('baixa a preço de custo no "estoque central" sai dos freezers', async () => {
    const p = await call('POST', '/api/products', { internalCode: `FF-${randomUUID().slice(0, 6)}`, name: 'Picolé só no freezer', unitCode: 'UN', salePrice: '5.00' });
    const pid = p.json().id as string;
    await call('POST', '/api/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [
      { productId: pid, quantity: '3', toLocationId: fzA, unitCost: '2.00' },
      { productId: pid, quantity: '5', toLocationId: fzB, unitCost: '2.00' },
    ] });
    const r = await call('POST', '/api/cost-outs', { idempotencyKey: randomUUID(), kind: 'brinde', purpose: 'doacao', locationId: central, items: [{ productId: pid, quantity: '6' }], beneficiary: 'Instituição Ficticia' });
    expect(r.statusCode, r.body).toBeLessThan(300);
    expect(await bal(pid, fzA) + await bal(pid, fzB)).toBe(2);
    expect(await bal(pid, central)).toBe(0);
    // mais do que existe nos freezers: recusa, sem mexer em nada
    const over = await call('POST', '/api/cost-outs', { idempotencyKey: randomUUID(), kind: 'brinde', purpose: 'doacao', locationId: central, items: [{ productId: pid, quantity: '9' }], beneficiary: 'Instituição Ficticia' });
    expect(over.statusCode).toBe(422);
    expect(over.json().error.message).toMatch(/Saldo insuficiente de "Picolé só no freezer" nos freezers/);
    expect(await bal(pid, fzA) + await bal(pid, fzB)).toBe(2);
  });

  it('opções da venda: o central mostra o total dos freezers', async () => {
    const p = await call('POST', '/api/products', { internalCode: `FF-${randomUUID().slice(0, 6)}`, name: 'Pote opções', unitCode: 'UN', salePrice: '9.00' });
    const pid = p.json().id as string;
    await call('POST', '/api/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: pid, quantity: '4', toLocationId: fzA, unitCost: '3.00' }] });
    const o = await call('GET', '/api/cost-outs/options');
    expect(o.statusCode, o.body).toBe(200);
    const c = o.json().locations.find((l: { kind: string }) => l.kind === 'central');
    expect(Number(c.stock[pid])).toBe(4);
  });
});
