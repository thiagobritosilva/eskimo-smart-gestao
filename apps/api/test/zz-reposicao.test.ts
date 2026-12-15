import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { productKind } from '../src/modules/stock/reorder.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
let estoquista: { cookie: string; id: string };
const tag = randomUUID().slice(0, 6);
const loc: Record<string, string> = {};
const call = (cookie: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, payload, headers: { cookie } });

async function product(name: string, extra: Record<string, unknown>, qty?: string) {
  const p = await call(owner.cookie, 'POST', '/api/products', { internalCode: `RP-${randomUUID().slice(0, 6)}`, name: `${name} ${tag}`, unitCode: 'UN', costPrice: '1.00', ...extra });
  expect(p.statusCode, p.body).toBe(201);
  if (qty) {
    const m = await call(owner.cookie, 'POST', '/api/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: p.json().id, quantity: qty, toLocationId: loc['CENTRAL'], unitCost: '1.00' }] });
    expect(m.statusCode, m.body).toBe(201);
  }
  return p.json().id as string;
}
type Row = { product_id: string; status: string; kind: string; min_used: string | null; min_source: string | null; suggested_qty: string; stock_qty: string; last_unit_price: string | null; reference_cost: string | null };
const report = async (cookie = owner.cookie) => {
  const r = await call(cookie, 'GET', '/api/stock/reorder');
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { settings: { picole: number; sorvete: number; nearPercent: number }; rows: Row[]; summary: Record<string, number> };
};
const row = (rows: Row[], id: string) => rows.find((r) => r.product_id === id)!;

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  estoquista = await asRole(app, 'ESTOQUISTA');
  for (const r of (await getPool().query('SELECT id, code FROM locations')).rows) loc[r.code] = r.id;
  await getPool().query(`DELETE FROM app_settings WHERE key = 'stock.reorder'`);
});
afterAll(async () => {
  await getPool().query(`DELETE FROM app_settings WHERE key = 'stock.reorder'`);
  await app.close();
  await closePool();
});

describe('relatório de reposição (inventário + alerta de compra)', () => {
  it('classifica picolé e sorvete pelo nome ou categoria', () => {
    expect(productKind('PICOLE TESTE MORANGO', null)).toBe('picole');
    expect(productKind('Picolé Chocolate', null)).toBe('picole');
    expect(productKind('Qualquer', 'Picolés de fruta')).toBe('picole');
    expect(productKind('POTE 2L FLOCOS', null)).toBe('sorvete');
    expect(productKind('Sorvete massa creme', null)).toBe('sorvete');
    expect(productKind('Casquinha', null)).toBe('outro');
  });

  it('picolé < 300 e sorvete < 10 viram alerta; perto do mínimo; mínimo próprio maior prevalece; caixa fechada', async () => {
    const pic250 = await product('PICOLE TESTE A', { qtyPerBox: '24' }, '250');
    const pic330 = await product('PICOLE TESTE B', {}, '330');
    const pic400 = await product('PICOLE TESTE C', { minStock: '400' }, '350');
    const pic0 = await product('PICOLE TESTE D', {});
    const pote5 = await product('POTE TESTE 2L', {}, '5');
    const pote20 = await product('POTE TESTE 1L', {}, '20');
    const outro = await product('COLHER TESTE', {}, '3');

    const r = await report();
    expect(r.settings).toEqual({ picole: 300, sorvete: 10, nearPercent: 20 });
    // 250 < 300 → comprar; alvo 600 − 250 = 350 → 15 caixas de 24 = 360
    expect(row(r.rows, pic250)).toMatchObject({ kind: 'picole', status: 'comprar', min_used: '300.000', min_source: 'regra', suggested_qty: '360.000' });
    expect(row(r.rows, pic330)).toMatchObject({ status: 'perto', min_used: '300.000' }); // 330 < 360
    expect(row(r.rows, pic400)).toMatchObject({ status: 'comprar', min_used: '400.000', min_source: 'cadastro' });
    expect(row(r.rows, pic0)).toMatchObject({ status: 'falta', stock_qty: '0' });
    expect(row(r.rows, pote5)).toMatchObject({ kind: 'sorvete', status: 'comprar', min_used: '10.000', suggested_qty: '15.000' });
    expect(row(r.rows, pote20)).toMatchObject({ kind: 'sorvete', status: 'ok' });
    expect(row(r.rows, outro)).toMatchObject({ kind: 'outro', status: 'sem_minimo', min_used: null });
    // ordem: falta, comprar, perto, ok, sem mínimo
    const order = ['falta', 'comprar', 'perto', 'ok', 'sem_minimo'];
    const idx = r.rows.map((x) => order.indexOf(x.status));
    expect(idx).toEqual([...idx].sort((a, b) => a - b));

    // a sugestão de compra (Compras) usa a mesma regra
    const sug = (await call(owner.cookie, 'GET', '/api/purchases/suggestions')).json() as { product_id: string }[];
    expect(sug.some((x) => x.product_id === pic250)).toBe(true);
    expect(sug.some((x) => x.product_id === pote5)).toBe(true);
    expect(sug.some((x) => x.product_id === pic330)).toBe(false);

    // estoquista vê o relatório, mas não o custo
    const e = await report(estoquista.cookie);
    expect(row(e.rows, pic250)).toMatchObject({ last_unit_price: null, reference_cost: null });
  });

  it('regra ajustável (auditada) e planilha Excel', async () => {
    const pic = await product('PICOLE TESTE E', {}, '250');
    const bad = await call(owner.cookie, 'PUT', '/api/stock/reorder/settings', { picole: -1, sorvete: 10, nearPercent: 20 });
    expect(bad.statusCode).toBe(400);
    const ok = await call(owner.cookie, 'PUT', '/api/stock/reorder/settings', { picole: 200, sorvete: 8, nearPercent: 10 });
    expect(ok.statusCode, ok.body).toBe(200);
    const r = await report();
    expect(r.settings).toEqual({ picole: 200, sorvete: 8, nearPercent: 10 });
    expect(row(r.rows, pic)).toMatchObject({ status: 'ok', min_used: '200.000' }); // 250 ≥ 220
    const aud = await getPool().query(`SELECT 1 FROM audit_log WHERE entity_id = 'stock.reorder'`);
    expect(aud.rowCount).toBeGreaterThan(0);

    const x = await call(owner.cookie, 'GET', '/api/stock/reorder/xlsx');
    expect(x.statusCode).toBe(200);
    expect(x.headers['content-type']).toContain('spreadsheetml');
    expect(x.rawPayload.subarray(0, 2).toString()).toBe('PK');
  });
});
