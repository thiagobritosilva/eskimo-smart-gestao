import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

// Roda por ÚLTIMO (zzz): liga a chave global "estoque central como principal".
let app: FastifyInstance;
let owner: { cookie: string; id: string };
let ger: { cookie: string; id: string };
let est: { cookie: string; id: string };
let central = '';
let fz1 = '';
let fz2 = '';
let pid = '';
let pid2 = '';
let terminal = '';
const call = (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, payload, headers: { cookie } });
const bal = async (p: string, loc: string) => Number((await getPool().query('SELECT coalesce(sum(quantity),0)::text AS q FROM stock_balances WHERE product_id = $1 AND location_id = $2', [p, loc])).rows[0].q);
const product = async (name: string) => {
  const r = await call(owner.cookie, 'POST', '/api/products', { internalCode: `CP-${randomUUID().slice(0, 6)}`, name, unitCode: 'UN', salePrice: '5.00' });
  return r.json().id as string;
};
const entry = (p: string, loc: string, q: string) =>
  call(owner.cookie, 'POST', '/api/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: p, quantity: q, toLocationId: loc, unitCost: '2.00' }] });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  ger = await asRole(app, 'GERENTE');
  est = await asRole(app, 'ESTOQUISTA');
  central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central' LIMIT 1`)).rows[0].id;
  fz1 = (await getPool().query(`SELECT id FROM locations WHERE code = 'PROP-08'`)).rows[0].id;
  fz2 = (await getPool().query(`SELECT id FROM locations WHERE code = 'PROP-09'`)).rows[0].id;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('estoque central como estoque principal (freezers só organização)', () => {
  it('antes: modo desligado e prévia do que está nos freezers', async () => {
    pid = await product('Picolé unifica A');
    pid2 = await product('Pote unifica B');
    expect((await entry(pid, fz1, '10')).statusCode).toBe(201);
    expect((await entry(pid, central, '5')).statusCode).toBe(201);
    expect((await entry(pid2, fz2, '4')).statusCode).toBe(201);
    const t = await call(owner.cookie, 'POST', '/api/pos/terminals', { code: `CP${randomUUID().slice(0, 4)}`, name: 'Caixa freezer', locationIds: [fz1, central], openingCash: '0.00' });
    expect(t.statusCode, t.body).toBeLessThan(300);
    terminal = t.json().id ?? t.json().terminal?.id;
    const m = await call(est.cookie, 'GET', '/api/stock/mode');
    expect(m.statusCode).toBe(200);
    expect(m.json().centralMain).toBe(false);
    expect(m.json().freezers.find((f: { id: string }) => f.id === fz1)).toBeTruthy();
  });

  it('só o proprietário unifica; transfere tudo para o central, grava o mapa e ajusta os caixas', async () => {
    expect((await call(ger.cookie, 'POST', '/api/stock/unify-central', { idempotencyKey: randomUUID() })).statusCode).toBe(403);
    const r = await call(owner.cookie, 'POST', '/api/stock/unify-central', { idempotencyKey: randomUUID() });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ alreadyUnified: false });
    expect(r.json().movement.number).toBeTruthy();
    expect(await bal(pid, central)).toBe(15);
    expect(await bal(pid, fz1)).toBe(0);
    expect(await bal(pid2, central)).toBe(4);
    expect(await bal(pid2, fz2)).toBe(0);
    const mv = (await getPool().query(`SELECT movement_type, reference_doc FROM stock_movements WHERE id = $1`, [r.json().movement.id])).rows[0];
    expect(mv).toMatchObject({ movement_type: 'transferencia', reference_doc: 'UNIFICA-CENTRAL' });
    // nenhum freezer sobrou com saldo
    const left = (await getPool().query(`SELECT coalesce(sum(b.quantity - b.reserved_qty),0)::text AS q FROM stock_balances b JOIN locations l ON l.id = b.location_id WHERE l.kind = 'freezer'`)).rows[0].q;
    expect(Number(left)).toBe(0);
    // mapa = o que estava em cada freezer
    const map = (await call(est.cookie, 'GET', `/api/freezers/${fz1}/map`)).json();
    expect(map.find((x: { product_id: string }) => x.product_id === pid)).toMatchObject({ quantity: '10.000' });
    // caixa passa a dar baixa no central
    const locs = (await getPool().query('SELECT location_ids FROM pos_terminals WHERE id = $1', [terminal])).rows[0].location_ids;
    expect(locs).toEqual([central]);
    const mode = (await call(est.cookie, 'GET', '/api/stock/mode')).json();
    expect(mode).toMatchObject({ centralMain: true, movementNumber: r.json().movement.number });
    expect(mode.freezers).toEqual([]);
    const audit = (await getPool().query(`SELECT 1 FROM audit_log WHERE action = 'stock.central_main_on'`)).rowCount;
    expect(audit).toBe(1);
    // de novo: nada muda
    const again = await call(owner.cookie, 'POST', '/api/stock/unify-central', { idempotencyKey: randomUUID() });
    expect(again.json()).toMatchObject({ alreadyUnified: true });
  });

  it('depois: freezer não recebe lançamento; contagem e zerar o central ficam bloqueados', async () => {
    const e = await entry(pid, fz1, '3');
    expect(e.statusCode).toBe(422);
    expect(e.json().error.message).toMatch(/freezers são só organização/);
    const tr = await call(owner.cookie, 'POST', '/api/stock/movements', { idempotencyKey: randomUUID(), type: 'transferencia', lines: [{ productId: pid, quantity: '1', fromLocationId: central, toLocationId: fz1 }] });
    expect(tr.statusCode).toBe(422);
    const sq = await call(est.cookie, 'POST', '/api/stock/set-quantity', { productId: pid, locationId: fz1, countedQty: '8', reason: 'contagem do freezer', idempotencyKey: randomUUID(), zeroCentral: true });
    expect(sq.statusCode).toBe(422);
    expect(await bal(pid, central)).toBe(15); // o central nunca é zerado pela contagem do freezer
    expect((await call(est.cookie, 'POST', '/api/inventory-counts', { locationId: fz1 })).statusCode).toBe(422);
    expect((await call(est.cookie, 'POST', '/api/stock/central-zero', { productIds: [pid], reason: 'teste de bloqueio', idempotencyKey: randomUUID() })).statusCode).toBe(422);
    const pend = (await call(est.cookie, 'GET', '/api/stock/central-pending')).json();
    expect(pend).toMatchObject({ centralMain: true, items: [] });
    // entrada e correção no central continuam normais
    expect((await entry(pid, central, '2')).statusCode).toBe(201);
    expect(await bal(pid, central)).toBe(17);
  });

  it('mapa do freezer: atualizar não mexe no estoque e fica auditado', async () => {
    const r = await call(est.cookie, 'PUT', `/api/freezers/${fz1}/map`, { productId: pid, quantity: '7' });
    expect(r.statusCode, r.body).toBe(200);
    expect((await call(est.cookie, 'PUT', `/api/freezers/${central}/map`, { productId: pid, quantity: '1' })).statusCode).toBe(400);
    expect((await call(est.cookie, 'PUT', `/api/freezers/${fz1}/map`, { productId: pid, quantity: '1.5' })).statusCode).toBe(400);
    const map = (await call(est.cookie, 'GET', `/api/freezers/${fz1}/map`)).json();
    expect(map.find((x: { product_id: string }) => x.product_id === pid).quantity).toBe('7.000');
    expect(await bal(pid, central)).toBe(17);
    expect(await bal(pid, fz1)).toBe(0);
    const tot = (await call(est.cookie, 'GET', '/api/freezers/map-totals')).json();
    expect(tot.find((x: { location_id: string }) => x.location_id === fz1).products).toBeGreaterThan(0);
    const a = (await getPool().query(`SELECT after FROM audit_log WHERE action = 'freezer_map.set' ORDER BY id DESC LIMIT 1`)).rows[0].after;
    expect(a).toMatchObject({ quantity: '7' });
  });
});
