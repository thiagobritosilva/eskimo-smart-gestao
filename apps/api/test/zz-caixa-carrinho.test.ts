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
  it('valor final = produtos + aluguel + frete num só pagamento; aluguel e frete fora da NFC-e; cliente cadastrado sozinho', async () => {
    const before = Number(await balance());
    const rent = { cartId: cart.id, startedOn: DAY, expectedReturn: '2032-05-11', amount: '50.00', freight: '10.00', delivered: true, renterPhone: '(61) 90000-0000', renterAddress: 'Rua Ficticia, 10 — Brasília/DF' };
    // só o valor dos produtos não basta: falta o aluguel com o frete
    const short = await sale({ customerName: 'Fulano Ficticio', customerDocument: '731.806.452-53', cartRental: rent });
    expect(short.statusCode).toBe(422);
    expect(short.json().error.message).toMatch(/Falta receber R\$ 60,00 \(produtos R\$ 120,00 \+ aluguel\/frete R\$ 60,00\)/);
    const r = await sale({ customerName: 'Fulano Ficticio', customerDocument: '731.806.452-53', cartRental: rent, payments: [{ methodCode: 'dinheiro', amount: '200.00' }] });
    expect(r.statusCode, r.body).toBe(201);
    saleId = r.json().id;
    // venda (NFC-e) só com os produtos; troco calculado sobre o total (120 + 50 + 10 = 180 → troco 20)
    expect(r.json().net_amount).toBe('120.00');
    expect(r.json().payments).toEqual([expect.objectContaining({ method_code: 'dinheiro', amount: '120.00', change_amount: '20.00' })]);
    expect(r.json().cartRental).toMatchObject({ cart_code: cart.code, started_on: DAY, expected_return: '2032-05-11', amount: '50.00', freight_amount: '10.00', delivered: true, renter_name: 'Fulano Ficticio', renter_document: '73180645253', renter_phone: '(61) 90000-0000', renter_address: 'Rua Ficticia, 10 — Brasília/DF', method_code: 'dinheiro', title_status: 'quitado', cancelled: false });
    // gaveta: produtos 120 + aluguel 50 + frete 10
    expect(Number(await balance()) - before).toBe(180);
    const t = (await getPool().query(`SELECT t.total_amount::text, c.name FROM cart_rentals r JOIN financial_titles t ON t.id = r.title_id JOIN financial_categories c ON c.id = t.category_id WHERE r.sale_id = $1`, [saleId])).rows[0];
    expect(t).toEqual({ total_amount: '60.00', name: expect.stringMatching(/aluguel de carrinhos/i) });
    // cliente cadastrado automaticamente e ligado ao aluguel e à venda
    const cl = (await getPool().query(`SELECT c.id, c.name, c.document, c.person_type, c.phone, c.address, s.client_id = c.id AS on_sale
      FROM cart_rentals r JOIN ext_clients c ON c.id = r.client_id JOIN sales s ON s.id = r.sale_id WHERE r.sale_id = $1`, [saleId])).rows[0];
    expect(cl).toMatchObject({ name: 'Fulano Ficticio', document: '73180645253', person_type: 'PF', phone: '(61) 90000-0000', address: 'Rua Ficticia, 10 — Brasília/DF', on_sale: true });
    expect((await getPool().query(`SELECT 1 FROM audit_log WHERE action = 'wholesale.client_created' AND entity_id = $1`, [cl.id])).rowCount).toBe(1);
    const a = (await getPool().query(`SELECT metadata FROM audit_log WHERE action = 'pos.sale' AND entity_id = $1`, [saleId])).rows[0];
    expect(a.metadata.cartRental).toMatchObject({ cart: cart.code, amount: '50.00', freight: '10.00' });
  });

  it('não aluga o mesmo carrinho em dias sobrepostos; pix fica a receber; cliente já cadastrado não duplica', async () => {
    const pay = [{ methodCode: 'pix', amount: '160.00' }];
    const clash = await sale({ customerName: 'Beltrano Ficticio', customerDocument: '26471983573', payments: pay, cartRental: { cartId: cart.id, startedOn: '2032-05-11', amount: '40.00' } });
    expect(clash.statusCode).toBe(422);
    expect(clash.json().error.message).toMatch(/já está reservado/);
    const ok = await sale({ customerName: 'Beltrano Ficticio', customerDocument: '26471983573', payments: pay, cartRental: { cartId: cart.id, startedOn: '2032-05-12', amount: '40.00' } });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json().cartRental).toMatchObject({ method_code: 'pix', expected_return: '2032-05-12', freight_amount: '0.00', delivered: false });
    expect(ok.json().cartRental.title_status).not.toBe('quitado');
    expect(ok.json().payments).toEqual([expect.objectContaining({ method_code: 'pix', amount: '120.00' })]);
    const again = await sale({ customerName: 'Beltrano F.', customerDocument: '264.719.835-73', payments: pay, cartRental: { cartId: cart.id, startedOn: '2032-05-20', amount: '40.00' } });
    expect(again.statusCode, again.body).toBe(201);
    expect((await getPool().query(`SELECT count(*)::int AS n FROM ext_clients WHERE document = '26471983573'`)).rows[0].n).toBe(1);
  });

  it('pagamento dividido: uma forma cobre o aluguel inteiro; se nenhuma cobre, recusa', async () => {
    const ok = await sale({ customerName: 'Ciclano Ficticio', customerDocument: '91827364564', cartRental: { cartId: cart.id, startedOn: '2032-06-01', amount: '50.00' },
      payments: [{ methodCode: 'pix', amount: '100.00' }, { methodCode: 'dinheiro', amount: '70.00' }] });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json().cartRental).toMatchObject({ method_code: 'dinheiro', title_status: 'quitado' });
    const no = await sale({ customerName: 'Ciclano Ficticio', customerDocument: '91827364564', cartRental: { cartId: cart.id, startedOn: '2032-06-10', amount: '50.00' },
      payments: [{ methodCode: 'pix', amount: '45.00' }, { methodCode: 'debito', amount: '45.00' }, { methodCode: 'credito', amount: '35.00' }, { methodCode: 'dinheiro', amount: '45.00' }] });
    expect(no.statusCode).toBe(422);
    expect(no.json().error.message).toMatch(/uma das formas precisa cobrir o aluguel/);
  });

  it('busca de cliente cadastrado no caixa (operador, por nome ou CPF/CNPJ) e cadastro automático na venda e no pedido', async () => {
    // o locatário do aluguel acima já aparece na busca
    const byName = await call(operador.cookie, 'GET', '/pos/clients?q=fulano%20fict');
    expect(byName.statusCode, byName.body).toBe(200);
    expect(byName.json()[0]).toMatchObject({ name: 'Fulano Ficticio', document: '73180645253', person_type: 'PF', phone: '(61) 90000-0000' });
    expect((await call(operador.cookie, 'GET', '/pos/clients?q=731.806')).json().map((c: { document: string }) => c.document)).toContain('73180645253');
    expect((await call(operador.cookie, 'GET', '/pos/clients?q=a')).json()).toEqual([]);
    // venda comum com cliente PJ identificado (CNPJ na nota): cadastra e liga a venda
    const v = await sale({ customerName: 'Sorveteria Ficticia Ltda', customerDocument: '11.222.333/0001-81', customerPhone: '(61) 3000-0000' });
    expect(v.statusCode, v.body).toBe(201);
    const c = (await getPool().query(`SELECT c.name, c.person_type, c.phone, s.client_id = c.id AS linked FROM sales s JOIN ext_clients c ON c.id = s.client_id WHERE s.id = $1`, [v.json().id])).rows[0];
    expect(c).toEqual({ name: 'Sorveteria Ficticia Ltda', person_type: 'PJ', phone: '(61) 3000-0000', linked: true });
    // cliente já cadastrado escolhido na busca: não duplica
    const again = await sale({ customerName: 'Sorveteria Ficticia Ltda', customerDocument: '11222333000181' });
    expect(again.statusCode).toBe(201);
    expect((await getPool().query(`SELECT count(*)::int AS n FROM ext_clients WHERE document = '11222333000181'`)).rows[0].n).toBe(1);
    // só o CPF na nota (sem nome) ou documento inválido: a venda vale, mas não cadastra
    expect((await sale({ customerDocument: '91827364564' })).statusCode).toBe(201);
    expect((await sale({ customerName: 'Fulano Invalido', customerDocument: '12345678900' })).statusCode).toBe(201);
    expect((await getPool().query(`SELECT count(*)::int AS n FROM ext_clients WHERE document IN ('12345678900') OR name = 'Fulano Invalido'`)).rows[0].n).toBe(0);
    // pedido pago com cliente identificado também cadastra
    const central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
    await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '200', toLocationId: central, unitCost: '2.00' }] });
    const o = await call(operador.cookie, 'POST', '/pos/orders', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '2' }], customerName: 'Pedido Ficticio Silva', customerDocument: '264.719.835-73', customerPhone: '(61) 98888-0000' });
    expect(o.statusCode, o.body).toBe(201);
    expect((await getPool().query(`SELECT count(*)::int AS n FROM ext_clients WHERE document = '26471983573'`)).rows[0].n).toBe(1);
  });

  it('cancelar a venda (Proprietário) estorna o aluguel e libera o carrinho', async () => {
    const before = Number(await balance());
    const c = await call(owner.cookie, 'POST', `/pos/sales/${saleId}/cancel`, { reason: 'Cliente desistiu (teste)' });
    expect(c.statusCode, c.body).toBeLessThan(300);
    expect(Number(await balance()) - before).toBe(-180);
    const r = (await getPool().query(`SELECT r.cancelled_at IS NOT NULL AS cancelled, t.status FROM cart_rentals r JOIN financial_titles t ON t.id = r.title_id WHERE r.sale_id = $1`, [saleId])).rows[0];
    expect(r).toEqual({ cancelled: true, status: 'cancelado' });
    const free = await call(operador.cookie, 'GET', `/pos/carts/availability?from=${DAY}&to=${DAY}`);
    expect(free.json().find((x: { id: string }) => x.id === cart.id).conflict).toBeNull();
  });
});
