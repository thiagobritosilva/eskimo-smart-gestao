import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Rentabilidade: margem pelo custo gravado na baixa da venda, giro, valor parado e ponto de equilíbrio. Dados fictícios. */
let app: FastifyInstance;
let owner: { cookie: string; id: string };
let op: { cookie: string; id: string };
let terminalId = '';
let sold = '', idle = '';
const tag = randomUUID().slice(0, 6).toUpperCase();
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  op = await asRole(app, 'FUNCIONARIO');
  const central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  const mk = async (code: string, cost: string, price: string, qty: string) => {
    const r = await call(owner.cookie, 'POST', '/products', { internalCode: `RT${tag}${code}`, name: `Rentab ${code} ${tag}`, unitCode: 'UN', costPrice: cost, salePrice: price });
    expect(r.statusCode, r.body).toBe(201);
    const m = await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: r.json().id, quantity: qty, toLocationId: central, unitCost: cost }] });
    expect(m.statusCode, m.body).toBe(201);
    return r.json().id as string;
  };
  sold = await mk('A', '2.00', '5.00', '20');
  idle = await mk('B', '3.00', '6.00', '10');
  const t = await call(owner.cookie, 'POST', '/pos/terminals', { code: `R${tag.slice(0, 4)}`, name: `Caixa Rentab ${tag}`, locationIds: [central], openingCash: '0.00' });
  expect(t.statusCode, t.body).toBe(201);
  terminalId = t.json().id;
  const o = await call(owner.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '0.00' });
  expect(o.statusCode, o.body).toBe(201);
  const s = await call(owner.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: sold, quantity: '4' }], payments: [{ methodCode: 'pix', amount: '20.00' }] });
  expect(s.statusCode, s.body).toBe(201);
  // custo médio muda depois da venda: a margem deve continuar pelo custo gravado na baixa (2,00)
  await getPool().query('UPDATE products SET avg_cost = 9.00 WHERE id = $1', [sold]);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('Rentabilidade', () => {
  it('margem por produto pelo custo histórico da venda; canal Caixa', async () => {
    const r = await call(owner.cookie, 'GET', '/profitability');
    expect(r.statusCode, r.body).toBe(200);
    const d = r.json();
    const p = d.products.find((x: { productId: string }) => x.productId === sold);
    expect(p).toMatchObject({ qty: '4', revenue: '20.00', cmv: '8.00', profit: '12.00', margin_pct: 60, without_cost: false });
    // "margem hoje" = cadastro atual (preço 5,00 × custo médio 9,00), como na lista de Produtos
    expect(p).toMatchObject({ current_sale_price: '5.00', current_margin_pct: -80 });
    expect(d.channels.find((c: { channel: string }) => c.channel === 'Caixa (loja)')).toBeTruthy();
    expect(d.products.find((x: { productId: string }) => x.productId === idle)).toBeUndefined();
    expect(d.breakEven).toMatchObject({ basis: expect.any(String) });
  });

  it('giro e cobertura pelo estoque atual; valor parado conforme dias sem venda', async () => {
    const d = (await call(owner.cookie, 'GET', '/profitability?idleDays=7')).json();
    const t = d.turnover.find((x: { productId: string }) => x.productId === sold);
    expect(t).toMatchObject({ stock_qty: '16.000', qty_sold: '4' });
    expect(t.coverage_days).toBeGreaterThan(0);
    const u = d.turnover.find((x: { productId: string }) => x.productId === idle);
    expect(u).toMatchObject({ stock_value: '30.00', turnover: null, coverage_days: null });
    // recém-chegado, nunca vendido: ainda não é "parado" (conta desde a entrada)
    expect(d.idle.find((x: { productId: string }) => x.productId === idle)).toBeUndefined();
    // simula entrada antiga (só no banco de teste: a trava de imutabilidade é desligada nesta transação)
    const c = await getPool().connect();
    try {
      await c.query('BEGIN'); await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(`UPDATE stock_movements SET occurred_at = now() - interval '20 days' WHERE id IN (
        SELECT movement_id FROM stock_movement_lines WHERE product_id = $1)`, [idle]);
      await c.query('COMMIT');
    } finally { c.release(); }
    const d2 = (await call(owner.cookie, 'GET', '/profitability?idleDays=7')).json();
    expect(d2.idle.find((x: { productId: string }) => x.productId === idle)).toMatchObject({ never_sold: true, stock_value: '30.00', days_idle: 20 });
    expect(Number(d2.summary.idle_value)).toBeGreaterThanOrEqual(30);
  });

  it('venda feita sem saldo (sem custo na baixa): custo estimado pelo custo médio atual, sinalizado', async () => {
    const r = await call(owner.cookie, 'POST', '/products', { internalCode: `RT${tag}C`, name: `Rentab C ${tag}`, unitCode: 'UN', costPrice: '3.77', salePrice: '7.00' });
    expect(r.statusCode, r.body).toBe(201);
    const pid = r.json().id;
    const s = await call(owner.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: pid, quantity: '2' }], payments: [{ methodCode: 'pix', amount: '14.00' }] });
    expect(s.statusCode, s.body).toBe(201);
    const d = (await call(owner.cookie, 'GET', '/profitability')).json();
    const p = d.products.find((x: { productId: string }) => x.productId === pid);
    expect(p).toMatchObject({ revenue: '14.00', cmv: '7.54', profit: '6.46', without_cost: false, estimated_qty: '2', estimated_cost: '7.54' });
    expect(p.margin_pct).toBeCloseTo(46.14, 1);
    expect(d.caveats.some((c: string) => c.includes('estimado pelo custo médio atual'))).toBe(true);
  });

  it('exige permissão de ver custo; período inválido é recusado', async () => {
    expect((await call(op.cookie, 'GET', '/profitability')).statusCode).toBe(403);
    expect((await call(owner.cookie, 'GET', '/profitability?from=2026-12-10&to=2026-01-01')).statusCode).toBe(200); // corrigido para os últimos 30 dias
    expect((await call(owner.cookie, 'GET', '/profitability?from=2020-01-01&to=2026-01-01')).statusCode).toBe(400);
  });
});
