import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Pedido de compra em CX ou UN. Dados FICTÍCIOS. */
let app: FastifyInstance;
let owner: { cookie: string };
const tag = randomUUID().slice(0, 6);
const call = (cookie: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });

beforeAll(async () => { app = await setupApp(); owner = await asRole(app, 'PROPRIETARIO'); });
afterAll(async () => { await app.close(); await closePool(); });

describe('pedido em caixa ou unidade', () => {
  it('CX converte para unidades no estoque; guarda caixas e preço da caixa; grava média no cadastro', async () => {
    const sup = (await call(owner.cookie, 'POST', '/suppliers', { name: `Fornecedor Ficticio ${tag}` })).json().id;
    const mk = async (name: string, qtyPerBox: string | null) => (await call(owner.cookie, 'POST', '/products', { internalCode: `CX-${name}-${tag}`, name: `${name} ficticio`, unitCode: 'UN', salePrice: '5.00', costPrice: '1.00', qtyPerBox })).json().id as string;
    const picole = await mk('Picole', '270');
    const sorvete = await mk('Sorvete', null);
    const avulso = await mk('Avulso', null);

    const r = await call(owner.cookie, 'POST', '/purchase-orders', {
      supplierId: sup, orderUnit: 'CX', idempotencyKey: randomUUID(),
      lines: [
        { productId: picole, orderUnit: 'CX', quantity: '2', unitCost: '540.00', unitsPerBox: '270' },
        { productId: sorvete, orderUnit: 'CX', quantity: '3', unitCost: '160.00', unitsPerBox: '16', saveBoxSize: true },
        { productId: avulso, orderUnit: 'UN', quantity: '10', unitCost: '2.50' },
      ],
    });
    expect(r.statusCode, r.body).toBe(201);
    const o = (await call(owner.cookie, 'GET', `/purchase-orders/${r.json().id}`)).json();
    expect(o.order_unit).toBe('CX');
    const [a, b, c] = o.lines;
    expect(a).toMatchObject({ order_unit: 'CX', order_qty: '2.000', units_per_box: '270.000', quantity: '540.000', unit_cost: '2.0000', line_total: '1080.00' });
    expect(b).toMatchObject({ order_unit: 'CX', quantity: '48.000', unit_cost: '10.0000', line_total: '480.00' });
    expect(c).toMatchObject({ order_unit: 'UN', order_qty: null, quantity: '10.000', line_total: '25.00' });
    const saved = (await getPool().query('SELECT qty_per_box::text AS q FROM products WHERE id = $1', [sorvete])).rows[0].q;
    expect(saved).toBe('16.000');
    const list = (await call(owner.cookie, 'GET', `/purchase-orders?search=${o.number}`)).json().find((x: { id: string }) => x.id === o.id);
    expect(list.goods_estimate).toBe('1585.00');

    // caixa sem unidades por caixa e caixa que gera unidade fracionada são recusadas
    const noUpb = await call(owner.cookie, 'POST', '/purchase-orders', { supplierId: sup, lines: [{ productId: avulso, orderUnit: 'CX', quantity: '1', unitCost: '10' }] });
    expect(noUpb.statusCode).toBe(400);
    const frac = await call(owner.cookie, 'POST', '/purchase-orders', { supplierId: sup, lines: [{ productId: avulso, orderUnit: 'CX', quantity: '1.5', unitCost: '10', unitsPerBox: '5' }] });
    expect(frac.statusCode).toBe(400);
    expect(frac.json().error.message).toMatch(/fracionado/);

    // quem não vê custo não vê o preço da caixa
    const est = await asRole(app, 'ESTOQUISTA');
    const seen = (await call(est.cookie, 'GET', `/purchase-orders/${o.id}`)).json();
    expect(seen.lines[0].order_unit_cost).toBeUndefined();
    expect(seen.lines[0].order_qty).toBe('2.000');

    // recebimento continua em unidades: receber 540 un do picolé quita a linha
    const loc = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central' LIMIT 1`)).rows[0].id;
    const rec = await call(owner.cookie, 'POST', `/purchase-orders/${o.id}/receipts`, {
      idempotencyKey: randomUUID(), invoiceNumber: `NF${tag}`, invoiceAmount: '1080.00', toLocationId: loc,
      lines: [{ orderLineId: a.id, quantity: '540', unitPrice: '2.00' }], payable: { generate: false, reason: 'teste ficticio' },
    });
    expect(rec.statusCode, rec.body).toBe(201);
    const after = (await call(owner.cookie, 'GET', `/purchase-orders/${o.id}`)).json();
    expect(after.lines[0].remaining_qty).toBe('0.000');
  });

  it('grava unidades por caixa em vários produtos de uma vez (auditado); só quem edita produtos', async () => {
    const ids: string[] = [];
    for (const n of ['A', 'B', 'C']) ids.push((await call(owner.cookie, 'POST', '/products', { internalCode: `BX-${n}-${tag}`, name: `Picole lote ${n} ficticio`, unitCode: 'UN', salePrice: '5.00' })).json().id);
    const r = await call(owner.cookie, 'POST', '/products/box-size', { productIds: ids, qtyPerBox: '270' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ changed: 3, total: 3 });
    expect((await call(owner.cookie, 'POST', '/products/box-size', { productIds: ids, qtyPerBox: '270' })).json().changed).toBe(0);
    expect((await call(owner.cookie, 'POST', '/products/box-size', { productIds: [ids[0]], qtyPerBox: '60' })).json().changed).toBe(1);
    const q = (await getPool().query('SELECT qty_per_box::text AS q FROM products WHERE id = ANY($1::uuid[]) ORDER BY internal_code', [ids])).rows.map((x) => x.q);
    expect(q).toEqual(['60.000', '270.000', '270.000']);
    const audits = (await getPool().query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'product.box_size_updated' AND entity_id = $1`, [ids[0]])).rows[0].n;
    expect(audits).toBe(2);
    expect((await call(owner.cookie, 'POST', '/products/box-size', { productIds: ids, qtyPerBox: '0' })).statusCode).toBe(400);
    const func = await asRole(app, 'FUNCIONARIO');
    expect((await call(func.cookie, 'POST', '/products/box-size', { productIds: ids, qtyPerBox: '10' })).statusCode).toBe(403);
  });
});
