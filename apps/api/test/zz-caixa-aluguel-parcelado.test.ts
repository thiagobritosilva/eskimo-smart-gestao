import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Caixa: aluguel de carrinho com pagamento em partes (parte hoje, restante na entrega). Dados fictícios. */
let app: FastifyInstance;
let owner: { cookie: string; id: string };
let operador: { cookie: string; id: string };
let terminalId: string;
let cashAccountId: string;
let prod: string;
let cart: { id: string; code: string };
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const balance = async () => (await getPool().query('SELECT balance::text FROM financial_account_balances WHERE account_id = $1', [cashAccountId])).rows[0].balance;
const DAY = '2034-03-10';

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  operador = await asRole(app, 'FUNCIONARIO');
  const central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  const p = await call(owner.cookie, 'POST', '/products', { internalCode: `CCP-${randomUUID().slice(0, 6)}`, name: 'Picolé Ficticio Carrinho', unitCode: 'UN', salePrice: '4.00' });
  expect(p.statusCode, p.body).toBe(201);
  prod = p.json().id;
  await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '100', toLocationId: central, unitCost: '2.00' }] });
  const t = await call(owner.cookie, 'POST', '/pos/terminals', { name: 'Caixa carrinho parcelado', locationIds: [central], openingCash: '0.00' });
  expect(t.statusCode, t.body).toBe(201);
  terminalId = t.json().id;
  cashAccountId = (await getPool().query('SELECT cash_account_id FROM pos_terminals WHERE id = $1', [terminalId])).rows[0].cash_account_id;
  expect((await call(operador.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '0.00' })).statusCode).toBe(201);
  cart = (await getPool().query(`SELECT l.id, l.code FROM locations l JOIN carts c ON c.location_id = l.id WHERE c.status = 'operando' ORDER BY l.sort_order LIMIT 1`)).rows[0];
  expect(cart).toBeTruthy();
});
afterAll(async () => { await app.close(); await closePool(); });

const sale = (extra: Record<string, unknown>) => call(operador.cookie, 'POST', '/pos/sales', {
  terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '30' }], payments: [{ methodCode: 'dinheiro', amount: '120.00' }], ...extra,
});

describe('caixa: aluguel de carrinho pago em partes', () => {
  const who = { customerName: 'Fulana Parcelada Ficticia', customerDocument: '518.273.649-55' };
  let saleId: string;
  it('50% no Pix hoje e 50% no dia da entrega: uma conta a receber com duas parcelas', async () => {
    const before = Number(await balance());
    const r = await sale({ ...who, payments: [{ methodCode: 'dinheiro', amount: '120.00' }, { methodCode: 'pix', amount: '50.00' }],
      cartRental: { cartId: cart.id, startedOn: DAY, expectedReturn: '2034-03-11', amount: '80.00', freight: '20.00', delivered: true, remaining: [{ dueDate: DAY, amount: '50.00', methodCode: 'pix' }] } });
    expect(r.statusCode, r.body).toBe(201);
    saleId = r.json().id;
    expect(r.json().net_amount).toBe('120.00');
    expect(r.json().payments).toEqual([expect.objectContaining({ method_code: 'dinheiro', amount: '120.00' })]);
    expect(r.json().cartRental).toMatchObject({ method_code: 'pix', title_status: 'aberto' });
    expect(r.json().cartRental.installments.map((i: { due_date: string; amount: string; settled: string }) => [i.amount, i.settled])).toEqual([['50.00', '0.00'], ['50.00', '0.00']]);
    expect(r.json().cartRental.installments[1].due_date).toBe(DAY);
    expect(Number(await balance()) - before).toBe(120); // só os produtos em dinheiro na gaveta
    const t = (await getPool().query('SELECT t.total_amount::text, t.notes FROM cart_rentals r JOIN financial_titles t ON t.id = r.title_id WHERE r.sale_id = $1', [saleId])).rows[0];
    expect(t.total_amount).toBe('100.00');
    expect(t.notes).toMatch(/Restante: R\$ 50,00 em 10\/03\/2034 \(pix\)/);
  });

  it('parte hoje em dinheiro é baixada na gaveta; restante fica a receber', async () => {
    const before = Number(await balance());
    const r = await sale({ ...who, payments: [{ methodCode: 'dinheiro', amount: '150.00' }],
      cartRental: { cartId: cart.id, startedOn: '2034-04-01', amount: '60.00', remaining: [{ dueDate: '2034-04-01', amount: '30.00', methodCode: 'dinheiro' }] } });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().cartRental).toMatchObject({ method_code: 'dinheiro', title_status: 'parcial' });
    expect(r.json().cartRental.installments.map((i: { settled: string }) => i.settled)).toEqual(['30.00', '0.00']);
    expect(Number(await balance()) - before).toBe(150);
  });

  it('tudo para a entrega (nada hoje): a venda cobra só os produtos', async () => {
    const r = await sale({ ...who, payments: [{ methodCode: 'pix', amount: '120.00' }],
      cartRental: { cartId: cart.id, startedOn: '2034-05-01', amount: '70.00', remaining: [{ dueDate: '2034-05-01', amount: '70.00', methodCode: 'pix' }] } });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().cartRental.installments).toEqual([expect.objectContaining({ due_date: '2034-05-01', amount: '70.00', settled: '0.00' })]);
  });

  it('recusa restante maior que o aluguel, data passada ou faltando o pagamento de hoje', async () => {
    const big = await sale({ ...who, payments: [{ methodCode: 'pix', amount: '120.00' }], cartRental: { cartId: cart.id, startedOn: '2034-06-01', amount: '40.00', remaining: [{ dueDate: '2034-06-01', amount: '50.00' }] } });
    expect(big.statusCode).toBe(422);
    expect(big.json().error.message).toMatch(/maior que o aluguel/);
    const past = await sale({ ...who, payments: [{ methodCode: 'pix', amount: '160.00' }], cartRental: { cartId: cart.id, startedOn: '2034-06-01', amount: '40.00', remaining: [{ dueDate: '2020-01-01', amount: '20.00' }] } });
    expect(past.statusCode).toBe(400);
    const short = await sale({ ...who, payments: [{ methodCode: 'pix', amount: '120.00' }], cartRental: { cartId: cart.id, startedOn: '2034-06-01', amount: '40.00', remaining: [{ dueDate: '2034-06-01', amount: '20.00' }] } });
    expect(short.statusCode).toBe(422);
    expect(short.json().error.message).toMatch(/Falta receber R\$ 20,00/);
  });

  it('cancelar a venda (Proprietário) cancela a conta do aluguel com as parcelas', async () => {
    const c = await call(owner.cookie, 'POST', `/pos/sales/${saleId}/cancel`, { reason: 'Cliente desistiu (teste parcelado)' });
    expect(c.statusCode, c.body).toBe(200);
    const r = (await getPool().query('SELECT r.cancelled_at IS NOT NULL AS cancelled, t.status FROM cart_rentals r JOIN financial_titles t ON t.id = r.title_id WHERE r.sale_id = $1', [saleId])).rows[0];
    expect(r).toEqual({ cancelled: true, status: 'cancelado' });
  });

  it('pedido pago com aluguel (caso da operadora): produtos + aluguel no total, 50% hoje e 50% na retirada, aluguel no comprovante do pedido', async () => {
    const o = await call(operador.cookie, 'POST', '/pos/orders', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '10' }], ...who });
    expect(o.statusCode, o.body).toBe(201);
    expect(o.json().total_amount).toBe('40.00');
    // 40 de picolés + 119 de aluguel = 159; hoje 40 + 59,50; restante 59,50 na retirada
    const short = await call(operador.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), orderId: o.json().id, fiscalDeferred: true, items: [{ productId: prod, quantity: '10' }], ...who,
      payments: [{ methodCode: 'pix', amount: '40.00' }], cartRental: { cartId: cart.id, startedOn: '2034-07-01', amount: '119.00', remaining: [{ dueDate: '2034-07-01', amount: '59.50', methodCode: 'pix' }] } });
    expect(short.statusCode).toBe(422);
    expect(short.json().error.message).toMatch(/Falta receber R\$ 59,50/);
    const v = await call(operador.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), orderId: o.json().id, fiscalDeferred: true, items: [{ productId: prod, quantity: '10' }], ...who,
      payments: [{ methodCode: 'pix', amount: '99.50' }], cartRental: { cartId: cart.id, startedOn: '2034-07-01', amount: '119.00', remaining: [{ dueDate: '2034-07-01', amount: '59.50', methodCode: 'pix' }] } });
    expect(v.statusCode, v.body).toBe(201);
    expect(v.json().net_amount).toBe('40.00');
    expect(v.json().cartRental).toMatchObject({ amount: '119.00' });
    const od = (await call(operador.cookie, 'GET', `/pos/orders/${o.json().id}`)).json();
    expect(od.status).toBe('vendido');
    expect(od.cartRental).toMatchObject({ cart_code: cart.code, amount: '119.00', cancelled: false });
    expect(od.cartRental.installments.map((i: { amount: string }) => i.amount)).toEqual(['59.50', '59.50']);
  });

  it('Carrinhos: aluguel com conta a receber em partes (50%/50% ou 2x no boleto); soma tem de bater', async () => {
    const base = { renterName: 'Locataria Ficticia Carrinhos', startedOn: '2034-08-01', amount: '119.00', createReceivable: true };
    const bad = await call(owner.cookie, 'POST', `/carts/${cart.id}/rentals`, { ...base, idempotencyKey: randomUUID(), installments: [{ dueDate: '2034-07-20', amount: '50.00' }, { dueDate: '2034-08-01', amount: '50.00' }] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toMatch(/soma das parcelas/i);
    const ok = await call(owner.cookie, 'POST', `/carts/${cart.id}/rentals`, { ...base, idempotencyKey: randomUUID(), paymentMethodCode: 'boleto', installments: [{ dueDate: '2034-08-01', amount: '59.50' }, { dueDate: '2034-09-01', amount: '59.50' }] });
    expect(ok.statusCode, ok.body).toBe(201);
    const t = (await getPool().query(`SELECT t.payment_method_code, array_agg(i.due_date::text || '=' || i.amount::text ORDER BY i.number) AS inst
      FROM financial_titles t JOIN financial_installments i ON i.title_id = t.id WHERE t.id = $1 GROUP BY t.payment_method_code`, [ok.json().titleId])).rows[0];
    expect(t).toEqual({ payment_method_code: 'boleto', inst: ['2034-08-01=59.50', '2034-09-01=59.50'] });
  });
});
