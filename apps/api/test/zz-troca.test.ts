import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Troca depois do pagamento: devolução ao estoque + nova venda paga com crédito de troca. Dados fictícios. */
let app: FastifyInstance;
let owner: { cookie: string; id: string };
let op: { cookie: string; id: string };
let terminalId = '';
let A = '', B = '', C = '';
let original = '';
let originalNumber = '';
const tag = randomUUID().slice(0, 5).toUpperCase();
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const stockOf = async (id: string) => Number((await getPool().query('SELECT coalesce(sum(quantity),0) AS q FROM stock_balances WHERE product_id = $1', [id])).rows[0].q);
const sell = (body: Record<string, unknown>) => call(op.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), ...body });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  op = await asRole(app, 'FUNCIONARIO');
  const central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  const mk = async (code: string, price: string) => {
    const r = await call(owner.cookie, 'POST', '/products', { internalCode: `TR${tag}${code}`, name: `Troca ${code} ${tag}`, unitCode: 'UN', costPrice: '2.00', salePrice: price });
    expect(r.statusCode, r.body).toBe(201);
    const m = await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: r.json().id, quantity: '10', toLocationId: central, unitCost: '2.00' }] });
    expect(m.statusCode, m.body).toBe(201);
    return r.json().id as string;
  };
  A = await mk('A', '5.00'); B = await mk('B', '7.00'); C = await mk('C', '3.00');
  const t = await call(owner.cookie, 'POST', '/pos/terminals', { code: `T${tag.slice(0, 4)}`, name: `Caixa Troca ${tag}`, locationIds: [central], openingCash: '0.00' });
  expect(t.statusCode, t.body).toBe(201);
  terminalId = t.json().id;
  expect((await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '0.00' })).statusCode).toBe(201);
  const s = await sell({ items: [{ productId: A, quantity: '2' }], payments: [{ methodCode: 'dinheiro', amount: '10.00' }] });
  expect(s.statusCode, s.body).toBe(201);
  original = s.json().id; originalNumber = s.json().number;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('Troca depois do pagamento', () => {
  it('busca a venda pelo número e mostra o que pode ser devolvido', async () => {
    const r = await call(op.cookie, 'GET', `/pos/sales-lookup?number=${originalNumber}`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ blocked: null, items: [{ productId: A, sold: '2.000', returnable: '2', unitPrice: '5.00' }] });
  });

  it('devolve 1 A e leva 1 B: crédito R$ 5,00 + Pix R$ 2,00; estoque volta e sai; venda original intacta', async () => {
    const r = await sell({ items: [{ productId: B, quantity: '1' }], payments: [{ methodCode: 'pix', amount: '2.00' }],
      exchange: { originalSaleId: original, returns: [{ productId: A, quantity: '1' }], reason: 'Cliente preferiu outro sabor' } });
    expect(r.statusCode, r.body).toBe(201);
    const d = r.json();
    expect(d.net_amount).toBe('7.00');
    expect(d.payments).toEqual(expect.arrayContaining([expect.objectContaining({ method_code: 'troca', amount: '5.00' }), expect.objectContaining({ method_code: 'pix', amount: '2.00' })]));
    expect(d.exchange).toMatchObject({ original_number: originalNumber, credit_amount: '5.00' });
    expect(await stockOf(A)).toBe(9); // 10 − 2 + 1
    expect(await stockOf(B)).toBe(9);
    const o = (await getPool().query('SELECT status, net_amount::text FROM sales WHERE id = $1', [original])).rows[0];
    expect(o).toEqual({ status: 'concluida', net_amount: '10.00' });
    const mv = (await getPool().query(`SELECT m.movement_type FROM pos_exchanges e JOIN stock_movements m ON m.id = e.return_movement_id WHERE e.new_sale_id = $1`, [d.id])).rows[0];
    expect(mv.movement_type).toBe('devolucao_cliente');
  });

  it('não devolve mais do que sobrou; crédito maior que a nova venda é recusado', async () => {
    const tooMany = await sell({ items: [{ productId: B, quantity: '1' }], payments: [{ methodCode: 'pix', amount: '7.00' }],
      exchange: { originalSaleId: original, returns: [{ productId: A, quantity: '2' }], reason: 'teste' } });
    expect(tooMany.statusCode).toBe(422);
    expect(tooMany.json().error.message).toContain('só 1');
    const smaller = await sell({ items: [{ productId: C, quantity: '1' }], payments: [],
      exchange: { originalSaleId: original, returns: [{ productId: A, quantity: '1' }], reason: 'teste valor menor' } });
    expect(smaller.statusCode).toBe(422);
    expect(smaller.json().error.message).toContain('maior que a nova venda');
  });

  it('troca de mesmo valor sem pagamento adicional; depois nada mais a devolver', async () => {
    const r = await sell({ items: [{ productId: A, quantity: '1' }], payments: [],
      exchange: { originalSaleId: original, returns: [{ productId: A, quantity: '1' }], reason: 'Produto com defeito' } });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().payments).toEqual([expect.objectContaining({ method_code: 'troca', amount: '5.00' })]);
    const left = (await call(op.cookie, 'GET', `/pos/sales/${original}/returnable`)).json();
    expect(left.items[0].returnable).toBe('0');
    expect(left.exchanges).toHaveLength(2);
  });

  it('crédito de troca não pode ser enviado pela tela; venda com troca não é cancelada', async () => {
    const fake = await sell({ items: [{ productId: B, quantity: '1' }], payments: [{ methodCode: 'troca', amount: '7.00' }] });
    expect(fake.statusCode).toBe(400);
    const c = await call(owner.cookie, 'POST', `/pos/sales/${original}/cancel`, { reason: 'Teste de cancelamento' });
    expect(c.statusCode).toBe(422);
    expect(c.json().error.message).toContain('já teve troca');
  });

  it('crédito de troca não vira recebível nem dinheiro na gaveta', async () => {
    const rows = (await getPool().query(
      `SELECT p.method_code, p.settled_title_id, s.consolidated_at IS NOT NULL AS cons FROM sale_payments p JOIN sales s ON s.id = p.sale_id
       JOIN pos_exchanges e ON e.new_sale_id = s.id WHERE p.method_code = 'troca'`,
    )).rows;
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.every((r) => r.settled_title_id === null)).toBe(true);
    // venda só com crédito de troca: nada a consolidar
    expect(rows.some((r) => r.cons)).toBe(true);
  });
});
