import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Caixa: venda de produtos com aluguel de carrinho (fora da NFC-e), termo e cancelamento. Dados fictícios. */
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
const DAY = '2032-05-10';

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  operador = await asRole(app, 'FUNCIONARIO');
  const central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  const p = await call(owner.cookie, 'POST', '/products', { internalCode: `CCR-${randomUUID().slice(0, 6)}`, name: 'Picolé Ficticio Carrinho', unitCode: 'UN', salePrice: '4.00' });
  expect(p.statusCode, p.body).toBe(201);
  prod = p.json().id;
  await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '100', toLocationId: central, unitCost: '2.00' }] });
  const t = await call(owner.cookie, 'POST', '/pos/terminals', { name: 'Caixa carrinho', locationIds: [central], openingCash: '0.00' });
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

describe('caixa: venda com aluguel de carrinho', () => {
  it('o operador do caixa vê os carrinhos livres no período', async () => {
    const r = await call(operador.cookie, 'GET', `/pos/carts/availability?from=${DAY}&to=${DAY}`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().find((c: { id: string }) => c.id === cart.id)).toMatchObject({ conflict: null });
  });

  it('exige locatário identificado (nome e CPF/CNPJ)', async () => {
    const r = await sale({ cartRental: { cartId: cart.id, startedOn: DAY, amount: '50.00', methodCode: 'dinheiro' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toMatch(/CPF\/CNPJ do locatário/);
  });

  let saleId: string;
  it('vende os produtos e aluga o carrinho: aluguel em dinheiro entra no caixa, fora da NFC-e', async () => {
    const before = Number(await balance());
    const r = await sale({
      customerName: 'Fulano Ficticio', customerDocument: '529.982.247-25',
      cartRental: { cartId: cart.id, startedOn: DAY, expectedReturn: '2032-05-11', amount: '50.00', methodCode: 'dinheiro', renterPhone: '(61) 90000-0000', renterAddress: 'Rua Ficticia, 10 — Brasília/DF' },
    });
    expect(r.statusCode, r.body).toBe(201);
    saleId = r.json().id;
    // venda (NFC-e) só com os produtos
    expect(r.json().net_amount).toBe('120.00');
    expect(r.json().cartRental).toMatchObject({ cart_code: cart.code, started_on: DAY, expected_return: '2032-05-11', amount: '50.00', renter_name: 'Fulano Ficticio', renter_document: '52998224725', renter_phone: '(61) 90000-0000', renter_address: 'Rua Ficticia, 10 — Brasília/DF', method_code: 'dinheiro', title_status: 'quitado', cancelled: false });
    // gaveta: venda 120 + aluguel 50
    expect(Number(await balance()) - before).toBe(170);
    const t = (await getPool().query(`SELECT t.total_amount::text, c.name FROM cart_rentals r JOIN financial_titles t ON t.id = r.title_id JOIN financial_categories c ON c.id = t.category_id WHERE r.sale_id = $1`, [saleId])).rows[0];
    expect(t).toEqual({ total_amount: '50.00', name: expect.stringMatching(/aluguel de carrinhos/i) });
    const a = (await getPool().query(`SELECT metadata FROM audit_log WHERE action = 'pos.sale' AND entity_id = $1`, [saleId])).rows[0];
    expect(a.metadata.cartRental).toMatchObject({ cart: cart.code, amount: '50.00' });
  });

  it('não aluga o mesmo carrinho em dias sobrepostos; pix fica a receber', async () => {
    const clash = await sale({ customerName: 'Beltrano Ficticio', customerDocument: '11144477735', cartRental: { cartId: cart.id, startedOn: '2032-05-11', amount: '40.00', methodCode: 'pix' } });
    expect(clash.statusCode).toBe(422);
    expect(clash.json().error.message).toMatch(/já está reservado/);
    const ok = await sale({ customerName: 'Beltrano Ficticio', customerDocument: '11144477735', cartRental: { cartId: cart.id, startedOn: '2032-05-12', amount: '40.00', methodCode: 'pix' } });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json().cartRental).toMatchObject({ method_code: 'pix', expected_return: '2032-05-12' });
    expect(ok.json().cartRental.title_status).not.toBe('quitado');
  });

  it('cancelar a venda (Proprietário) estorna o aluguel e libera o carrinho', async () => {
    const before = Number(await balance());
    const c = await call(owner.cookie, 'POST', `/pos/sales/${saleId}/cancel`, { reason: 'Cliente desistiu (teste)' });
    expect(c.statusCode, c.body).toBeLessThan(300);
    expect(Number(await balance()) - before).toBe(-170);
    const r = (await getPool().query(`SELECT r.cancelled_at IS NOT NULL AS cancelled, t.status FROM cart_rentals r JOIN financial_titles t ON t.id = r.title_id WHERE r.sale_id = $1`, [saleId])).rows[0];
    expect(r).toEqual({ cancelled: true, status: 'cancelado' });
    const free = await call(operador.cookie, 'GET', `/pos/carts/availability?from=${DAY}&to=${DAY}`);
    expect(free.json().find((x: { id: string }) => x.id === cart.id).conflict).toBeNull();
  });
});
