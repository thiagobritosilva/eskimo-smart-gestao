import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
let est: { cookie: string; id: string };
let func: { cookie: string; id: string };
let central = '';
let fz1 = '';
let fz2 = '';
const call = (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, payload, headers: { cookie } });
const bal = async (pid: string, loc: string) => Number((await getPool().query('SELECT coalesce(sum(quantity),0)::text AS q FROM stock_balances WHERE product_id = $1 AND location_id = $2', [pid, loc])).rows[0].q);
const product = async (name: string, centralQty: string) => {
  const p = await call(owner.cookie, 'POST', '/api/products', { internalCode: `ZC-${randomUUID().slice(0, 6)}`, name, unitCode: 'UN', salePrice: '5.00' });
  const pid = p.json().id as string;
  await call(owner.cookie, 'POST', '/api/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: pid, quantity: centralQty, toLocationId: central, unitCost: '2.00' }] });
  return pid;
};

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  est = await asRole(app, 'ESTOQUISTA');
  func = await asRole(app, 'FUNCIONARIO');
  central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central' LIMIT 1`)).rows[0].id;
  fz1 = (await getPool().query(`SELECT id FROM locations WHERE code = 'PROP-08'`)).rows[0].id;
  fz2 = (await getPool().query(`SELECT id FROM locations WHERE code = 'PROP-09'`)).rows[0].id;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('estoque central baseado no freezer', () => {
  it('corrigir no freezer com zeroCentral zera o central do produto (mesmo sem diferença no freezer)', async () => {
    const pid = await product('Picolé zera central', '40');
    const r = await call(est.cookie, 'POST', '/api/stock/set-quantity', { productId: pid, locationId: fz1, countedQty: '12', reason: 'contagem do freezer', idempotencyKey: randomUUID(), zeroCentral: true });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ changed: true, difference: '12', centralZeroed: '40.000' });
    expect(await bal(pid, fz1)).toBe(12);
    expect(await bal(pid, central)).toBe(0);
    const mv = (await getPool().query(`SELECT movement_type, reason, reference_doc FROM stock_movements WHERE reference_doc = 'ZERA-CENTRAL' ORDER BY number DESC LIMIT 1`)).rows[0];
    expect(mv.movement_type).toBe('ajuste_inventario');
    expect(mv.reason).toMatch(/Estoque central zerado — Estoque passa a ser o contado em .* \(12\)\. contagem do freezer/);

    // sem a opção o central fica como está
    const pid2 = await product('Picolé mantém central', '5');
    await call(est.cookie, 'POST', '/api/stock/set-quantity', { productId: pid2, locationId: fz1, countedQty: '3', reason: 'contagem do freezer', idempotencyKey: randomUUID() });
    expect(await bal(pid2, central)).toBe(5);
    // freezer já certo (diferença 0) mas central com saldo: zera só o central
    await call(est.cookie, 'POST', '/api/stock/set-quantity', { productId: pid2, locationId: fz1, countedQty: '3', reason: 'conferido de novo', idempotencyKey: randomUUID(), zeroCentral: true });
    expect(await bal(pid2, central)).toBe(0);
    expect(await bal(pid2, fz1)).toBe(3);
  });

  it('contagem completa do freezer finalizada com zeroCentral zera o central dos contados', async () => {
    const a = await product('Pote contagem A', '20');
    const b = await product('Pote não contado B', '8');
    const open = await call(est.cookie, 'POST', '/api/inventory-counts', { locationId: fz2 });
    expect(open.statusCode, open.body).toBe(201);
    const id = open.json().id;
    await call(est.cookie, 'PUT', `/api/inventory-counts/${id}/lines`, { lines: [{ productId: a, countedQty: '6' }] });
    const fin = await call(est.cookie, 'POST', `/api/inventory-counts/${id}/finalize`, { zeroCentral: true });
    expect(fin.statusCode, fin.body).toBe(200);
    expect(fin.json().centralZeroed).toBe(1);
    expect(await bal(a, fz2)).toBe(6);
    expect(await bal(a, central)).toBe(0);
    expect(await bal(b, central)).toBe(8); // não contado: continua, e aparece na lista de pendentes

    const pend = await call(est.cookie, 'GET', '/api/stock/central-pending');
    expect(pend.statusCode).toBe(200);
    const ids = pend.json().items.map((i: { id: string }) => i.id);
    expect(ids).toContain(b);
    expect(ids).not.toContain(a);

    // pergunta respondida: zerar os pendentes escolhidos
    expect((await call(func.cookie, 'POST', '/api/stock/central-zero', { productIds: [b], reason: 'não está em nenhum freezer', idempotencyKey: randomUUID() })).statusCode).toBe(403);
    expect((await call(est.cookie, 'POST', '/api/stock/central-zero', { productIds: [b], reason: 'ok', idempotencyKey: randomUUID() })).statusCode).toBe(400);
    const key = randomUUID();
    const z = await call(est.cookie, 'POST', '/api/stock/central-zero', { productIds: [b, a], reason: 'não está em nenhum freezer', idempotencyKey: key });
    expect(z.statusCode, z.body).toBe(200);
    expect(z.json().zeroed).toBe(1);
    expect(await bal(b, central)).toBe(0);
    const again = await call(est.cookie, 'POST', '/api/stock/central-zero', { productIds: [b], reason: 'não está em nenhum freezer', idempotencyKey: key });
    expect(again.json().zeroed).toBe(0);
  });

  it('entrada no freezer (página do freezer) com zeroCentral zera o central dos produtos lançados', async () => {
    const pid = await product('Picolé entrada freezer', '30');
    const other = await product('Picolé fora da entrada', '9');
    const r = await call(est.cookie, 'POST', '/api/stock/movements', {
      idempotencyKey: randomUUID(), type: 'entrada_compra', zeroCentral: true,
      lines: [{ productId: pid, quantity: '10', toLocationId: fz1, unitCost: '2.00' }],
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().centralZeroed).toBe(1);
    expect(await bal(pid, fz1)).toBe(10);
    expect(await bal(pid, central)).toBe(0);
    expect(await bal(other, central)).toBe(9);
    // sem a opção, nada muda no central
    await call(est.cookie, 'POST', '/api/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_compra', lines: [{ productId: other, quantity: '2', toLocationId: fz1, unitCost: '2.00' }] });
    expect(await bal(other, central)).toBe(9);
    // quem não tem permissão de ajuste não zera o central
    const f = await call(func.cookie, 'POST', '/api/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_compra', zeroCentral: true, lines: [{ productId: other, quantity: '1', toLocationId: fz1, unitCost: '2.00' }] });
    expect(f.statusCode).toBe(403);
    expect(await bal(other, central)).toBe(9);
  });

  it('o estoque central aparece como o total dos freezers (cartão e lista por produto)', async () => {
    const pid = await product('Picolé total freezers', '1');
    await call(est.cookie, 'POST', '/api/stock/set-quantity', { productId: pid, locationId: fz1, countedQty: '4', reason: 'contagem do freezer', idempotencyKey: randomUUID(), zeroCentral: true });
    await call(est.cookie, 'POST', '/api/stock/set-quantity', { productId: pid, locationId: fz2, countedQty: '6', reason: 'contagem do freezer', idempotencyKey: randomUUID(), zeroCentral: true });
    const tot = await call(est.cookie, 'GET', '/api/stock/freezer-totals');
    expect(tot.statusCode).toBe(200);
    const row = tot.json().find((r: { product_id: string }) => r.product_id === pid);
    expect(row.quantity).toBe('10.000');
    expect(row.freezers).toBe('PROP-08: 4 · PROP-09: 6');
    expect(row.cost_value).toBeUndefined(); // estoquista não vê custo
    const locs = await call(owner.cookie, 'GET', '/api/locations');
    const c = locs.json().find((l: { kind: string }) => l.kind === 'central');
    expect(c.freezers_total.freezers_count).toBeGreaterThan(0);
    expect(Number(c.freezers_total.total_qty)).toBeGreaterThanOrEqual(10);
    expect(c.freezers_total.cost_value).toBeDefined();
    const le = await call(est.cookie, 'GET', '/api/locations');
    expect(le.json().find((l: { kind: string }) => l.kind === 'central').freezers_total.cost_value).toBeUndefined();
  });

  it('produto que fica só no estoque central (ex.: bebida): fora do aviso, nunca zerado e somado ao total exibido', async () => {
    const beb = await product('Refrigerante lata teste', '24');
    const pend0 = (await call(est.cookie, 'GET', '/api/stock/central-pending')).json();
    expect(pend0.items.map((i: { id: string }) => i.id)).toContain(beb);

    expect((await call(func.cookie, 'POST', '/api/stock/central-only', { productId: beb, centralOnly: true })).statusCode).toBe(403);
    const m = await call(est.cookie, 'POST', '/api/stock/central-only', { productId: beb, centralOnly: true });
    expect(m.statusCode, m.body).toBe(200);
    expect(m.json()).toEqual({ id: beb, centralOnly: true });
    const aud = (await getPool().query(`SELECT action FROM audit_log WHERE entity_id = $1 AND action LIKE 'product.central_only%'`, [beb])).rows;
    expect(aud.map((a) => a.action)).toEqual(['product.central_only_on']);

    const pend = (await call(est.cookie, 'GET', '/api/stock/central-pending')).json();
    expect(pend.items.map((i: { id: string }) => i.id)).not.toContain(beb);
    expect(pend.centralOnly.find((i: { id: string }) => i.id === beb)).toMatchObject({ central_qty: '24.000' });

    // nem pelo atalho "zerar", nem por correção em freezer com zeroCentral
    const z = await call(est.cookie, 'POST', '/api/stock/central-zero', { productIds: [beb], reason: 'teste de proteção', idempotencyKey: randomUUID() });
    expect(z.json().zeroed).toBe(0);
    await call(est.cookie, 'POST', '/api/stock/set-quantity', { productId: beb, locationId: fz1, countedQty: '2', reason: 'levou 2 para o freezer', idempotencyKey: randomUUID(), zeroCentral: true });
    expect(await bal(beb, central)).toBe(24);

    // entra no "estoque central" exibido (total dos freezers + produtos só do central)
    const row = (await call(est.cookie, 'GET', '/api/stock/freezer-totals')).json().find((r: { product_id: string }) => r.product_id === beb);
    expect(row).toMatchObject({ quantity: '26.000', central_only: true });

    // cadastro do produto mostra e aceita a marcação; desmarcar volta ao aviso
    expect((await call(owner.cookie, 'GET', `/api/products/${beb}`)).json().central_only).toBe(true);
    const off = await call(owner.cookie, 'PATCH', `/api/products/${beb}`, { centralOnly: false });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().central_only).toBe(false);
    const pend2 = (await call(est.cookie, 'GET', '/api/stock/central-pending')).json();
    expect(pend2.items.map((i: { id: string }) => i.id)).toContain(beb);
    const p2 = await call(owner.cookie, 'POST', '/api/products', { internalCode: `ZC-${randomUUID().slice(0, 6)}`, name: 'Água teste', unitCode: 'UN', centralOnly: true });
    expect(p2.json().central_only).toBe(true);
  });
});
