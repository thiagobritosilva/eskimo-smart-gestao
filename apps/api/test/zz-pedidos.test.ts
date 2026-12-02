import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Pedido (pré-venda) no caixa: separa a mercadoria, vira venda com NFC-e quando aprovado. Dados fictícios. */
let app: FastifyInstance;
let owner: { cookie: string; id: string };
let op: { cookie: string; id: string };
let terminalId: string;
let prod: string;
let central: string;
let sep: string;
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const qty = async (loc: string) => Number((await getPool().query('SELECT coalesce(sum(quantity), 0)::text AS q FROM stock_balances WHERE product_id = $1 AND location_id = $2', [prod, loc])).rows[0].q);

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  op = await asRole(app, 'FUNCIONARIO');
  central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  sep = (await getPool().query(`SELECT id FROM locations WHERE kind = 'reserva'`)).rows[0].id;
  prod = (await call(owner.cookie, 'POST', '/products', { internalCode: `PED-${randomUUID().slice(0, 5).toUpperCase()}`, name: 'Picolé Pedido Teste', unitCode: 'UN', salePrice: '3.00' })).json().id;
  await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '20', toLocationId: central, unitCost: '1.00' }] });
  terminalId = (await call(op.cookie, 'POST', '/pos/terminals', {})).json().id;
  expect((await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '50.00' })).statusCode).toBe(201);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('Pedido no caixa (pré-venda)', () => {
  it('separa a mercadoria (sai do estoque do caixa), sem venda nem pagamento; sem saldo não gera', async () => {
    const r = await call(op.cookie, 'POST', '/pos/orders', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '5' }], customerName: 'Cliente Pedido Ficticio' });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ status: 'aberto', total_amount: '15.00', items: [{ quantity: '5.000', unit_price: '3.00' }] });
    expect(await qty(central)).toBe(15);
    expect(await qty(sep)).toBe(5);
    expect((await getPool().query('SELECT count(*)::int AS n FROM sales WHERE pos_order_id = $1', [r.json().id])).rows[0].n).toBe(0);
    const big = await call(op.cookie, 'POST', '/pos/orders', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '50' }] });
    expect(big.statusCode).toBe(422);
    expect(big.json().error.message).toMatch(/Estoque insuficiente/);
  });

  it('aprovado: passa no caixa com o preço do pedido, baixa do "Separado" e não volta a vender', async () => {
    const o = (await call(op.cookie, 'POST', '/pos/orders', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '2' }] })).json();
    await getPool().query('UPDATE products SET sale_price = 9.00 WHERE id = $1', [prod]); // preço mudou depois do pedido
    const before = { c: await qty(central), s: await qty(sep) };
    const v = await call(op.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), orderId: o.id, items: [{ productId: prod, quantity: '2' }], payments: [{ methodCode: 'pix', amount: '6.00' }] });
    expect(v.statusCode, v.body).toBe(201);
    expect(v.json()).toMatchObject({ net_amount: '6.00', stock_status: 'alocada' });
    expect(await qty(central)).toBe(before.c);
    expect(await qty(sep)).toBe(before.s - 2);
    expect((await call(op.cookie, 'GET', `/pos/orders/${o.id}`)).json()).toMatchObject({ status: 'vendido', sale_number: expect.any(String) });
    const again = await call(op.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), orderId: o.id, items: [{ productId: prod, quantity: '2' }], payments: [{ methodCode: 'pix', amount: '6.00' }] });
    expect(again.statusCode).toBe(409);
    // cancelar a venda devolve ao estoque de origem (não fica preso em "Separado")
    const c = await call(owner.cookie, 'POST', `/pos/sales/${v.json().id}/cancel`, { reason: 'Teste cancelamento de pedido' });
    expect(c.statusCode, c.body).toBe(200);
    expect(await qty(central)).toBe(before.c + 2);
    expect(await qty(sep)).toBe(before.s - 2);
  });

  it('não aprovado: cancelar volta ao estoque; pedido é imutável', async () => {
    const o = (await call(op.cookie, 'POST', '/pos/orders', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '3' }] })).json();
    const c0 = await qty(central);
    // somente Proprietário cancela pedido (nem quem fez, nem gerente)
    expect((await call(op.cookie, 'POST', `/pos/orders/${o.id}/cancel`, { reason: 'Cliente não aprovou' })).statusCode).toBe(403);
    expect(await qty(central)).toBe(c0);
    expect((await call(owner.cookie, 'POST', `/pos/orders/${o.id}/cancel`, { reason: 'Cliente não aprovou' })).statusCode).toBe(200);
    expect(await qty(central)).toBe(c0 + 3);
    expect((await call(owner.cookie, 'POST', `/pos/orders/${o.id}/cancel`, { reason: 'De novo' })).statusCode).toBe(409);
    // vendas (e a nota junto) também só o Proprietário cancela
    const v = (await call(op.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '1' }], payments: [{ methodCode: 'pix', amount: '9.00' }] })).json();
    expect((await call(op.cookie, 'POST', `/pos/sales/${v.id}/cancel`, { reason: 'Operador tentando cancelar' })).statusCode).toBe(403);
    await expect(getPool().query(`UPDATE pos_orders SET total_amount = 1 WHERE id = $1`, [o.id])).rejects.toThrow(/imutável/);
    const alerts = (await call(owner.cookie, 'GET', '/alerts')).json();
    const g = (alerts.groups ?? alerts).find((x: { key: string }) => x.key === 'pos_orders_open');
    expect(g?.count ?? 0).toBeGreaterThan(0); // o pedido aberto do 1º teste
  });

  it('pedido aberto entra no Financeiro como previsão de entrada (fluxo previsto), sem título nem DRE', async () => {
    const d = new Date(Date.now() + 5 * 86400000 - 3 * 3600000).toISOString().slice(0, 10);
    const titlesBefore = (await getPool().query('SELECT count(*)::int AS n FROM financial_titles')).rows[0].n;
    const o = await call(op.cookie, 'POST', '/pos/orders', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '1' }], expectedPaymentDate: d });
    expect(o.statusCode, o.body).toBe(201);
    expect(o.json().expected_payment_date).toBe(d);
    expect((await getPool().query('SELECT count(*)::int AS n FROM financial_titles')).rows[0].n).toBe(titlesBefore);
    const f = (await call(owner.cookie, 'GET', '/finance/order-forecast')).json();
    expect(f.some((x: { id: string }) => x.id === o.json().id)).toBe(true);
    const cf = (await call(owner.cookie, 'GET', `/finance/cash-flow?from=${d}&to=${d}&granularity=dia`)).json();
    expect(Number(cf.buckets[0].previstoReceber)).toBeGreaterThanOrEqual(9);
    expect(cf.ordersOpen.count).toBeGreaterThan(0);
    expect((await call(op.cookie, 'POST', '/pos/orders', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '1' }], expectedPaymentDate: '2020-01-01' })).statusCode).toBe(400);
  });

  it('pedido pago entra no fechamento como venda do dia (dinheiro na gaveta, sem furo)', async () => {
    // caixa novo, só com o pedido pago em dinheiro
    const t2 = (await call(op.cookie, 'POST', '/pos/terminals', {})).json().id;
    // fecha o caixa anterior do operador para abrir este
    await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/close`, { counted: '0.00' }).catch(() => null);
    expect((await call(op.cookie, 'POST', `/pos/terminals/${t2}/open`, { counted: '100.00' })).statusCode).toBe(201);
    const o = (await call(op.cookie, 'POST', '/pos/orders', { terminalId: t2, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '2' }] })).json();
    const v = await call(op.cookie, 'POST', '/pos/sales', { terminalId: t2, idempotencyKey: randomUUID(), orderId: o.id, fiscalDeferred: true, items: [{ productId: prod, quantity: '2' }], payments: [{ methodCode: 'dinheiro', amount: '20.00' }] });
    expect(v.statusCode, v.body).toBe(201);
    const chk = (await call(op.cookie, 'GET', `/pos/terminals/${t2}/closing-check`)).json();
    expect(chk.methods.find((m: { code: string }) => m.code === 'dinheiro')).toMatchObject({ amount: '18.00', count: 1 });
    expect(chk.total).toBe('18.00');
    const list = (await call(op.cookie, 'GET', `/pos/terminals/${t2}/sales`)).json();
    expect(list[0]).toMatchObject({ order_number: o.number, fiscal_deferred: true });
    // gaveta: 100 de fundo + 18 do pedido (troco de 2 devolvido) → fecha sem diferença
    const c = await call(op.cookie, 'POST', `/pos/terminals/${t2}/close`, { counted: '118.00' });
    expect(c.statusCode, c.body).toBe(200);
    expect(c.json().difference).toBe('0.00');
  });
});
