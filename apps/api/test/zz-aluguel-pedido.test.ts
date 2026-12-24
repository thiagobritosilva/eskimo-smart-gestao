import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/**
 * Aluguel começado na tela Carrinhos: frete no aluguel avulso e "Lançar no caixa" com o cadastro completo do cliente
 * (produtos + aluguel + frete num só pagamento). Dados FICTÍCIOS.
 */
const CNPJ = '61357924000134';
let app: FastifyInstance;
let owner: { cookie: string };
let operador: { cookie: string };
let terminalId: string;
let prod: string;
let carts: string[] = [];
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  operador = await asRole(app, 'FUNCIONARIO');
  const central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  const p = await call(owner.cookie, 'POST', '/products', { internalCode: `ALP-${randomUUID().slice(0, 6)}`, name: 'Picolé Ficticio Pedido', unitCode: 'UN', salePrice: '5.00' });
  expect(p.statusCode, p.body).toBe(201);
  prod = p.json().id;
  await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '50', toLocationId: central, unitCost: '2.00' }] });
  const t = await call(owner.cookie, 'POST', '/pos/terminals', { name: 'Caixa pedido carrinho', locationIds: [central], openingCash: '0.00' });
  expect(t.statusCode, t.body).toBe(201);
  terminalId = t.json().id;
  expect((await call(operador.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '0.00' })).statusCode).toBe(201);
  carts = (await getPool().query(`SELECT c.location_id AS id FROM carts c JOIN locations l ON l.id = c.location_id WHERE c.status = 'operando' ORDER BY l.code`)).rows.map((r) => r.id);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('aluguel da tela Carrinhos com frete e pedido no caixa', () => {
  it('aluguel avulso com frete: conta a receber = aluguel + frete; frete gravado no aluguel', async () => {
    const r = await call(owner.cookie, 'POST', `/carts/${carts[0]}/rentals`, {
      idempotencyKey: randomUUID(), startedOn: '2033-01-10', expectedReturn: '2033-01-11', renterName: 'Cliente Frete Ficticio',
      amount: '80.00', delivered: true, freight: '15.00', createReceivable: true,
    });
    expect(r.statusCode, r.body).toBe(201);
    const row = (await getPool().query(`SELECT r.freight_amount::text, r.delivered, t.total_amount::text, t.description
      FROM cart_rentals r JOIN financial_titles t ON t.id = r.title_id WHERE r.id = $1`, [r.json().id])).rows[0];
    expect(row).toMatchObject({ freight_amount: '15.00', delivered: true, total_amount: '95.00', description: expect.stringMatching(/\+ frete/) });
    // sem frete marcado, o valor do frete é ignorado
    const r2 = await call(owner.cookie, 'POST', `/carts/${carts[0]}/rentals`, {
      idempotencyKey: randomUUID(), startedOn: '2033-01-20', renterName: 'Cliente Sem Frete Ficticio', amount: '80.00', delivered: false, freight: '15.00',
    });
    expect(r2.statusCode, r2.body).toBe(201);
    expect((await getPool().query('SELECT freight_amount::text, delivered FROM cart_rentals WHERE id = $1', [r2.json().id])).rows[0]).toEqual({ freight_amount: '0.00', delivered: false });
  });

  it('lançado no caixa: produtos + aluguel + frete; empresa cadastrada com razão social, fantasia, e-mail e endereço', async () => {
    const r = await call(operador.cookie, 'POST', '/pos/sales', {
      terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '10' }],
      payments: [{ methodCode: 'dinheiro', amount: '170.00' }],
      customerName: 'Gelados Ficticios Eventos Ltda', customerDocument: CNPJ,
      cartRental: {
        cartId: carts[1], startedOn: '2033-02-05', expectedReturn: '2033-02-06', amount: '100.00', delivered: true, freight: '20.00',
        renterPhone: '(61) 90000-7777', renterAddress: 'Quadra Ficticia 3, 7 — Vila Teste — Brasília/DF',
        clientDetails: { tradeName: 'Gelados Ficticios', legalName: 'Gelados Ficticios Eventos Ltda', email: 'eventos@ficticio.test', street: 'Quadra Ficticia 3', streetNumber: '7', district: 'Vila Teste', city: 'Brasília', uf: 'DF', cep: '72000-222' },
      },
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().net_amount).toBe('50.00');
    expect(r.json().cartRental).toMatchObject({ amount: '100.00', freight_amount: '20.00', delivered: true });
    const c = (await getPool().query('SELECT * FROM ext_clients WHERE document = $1', [CNPJ])).rows[0];
    expect(c).toMatchObject({ name: 'Gelados Ficticios', legal_name: 'Gelados Ficticios Eventos Ltda', person_type: 'PJ', email: 'eventos@ficticio.test',
      street: 'Quadra Ficticia 3', street_number: '7', district: 'Vila Teste', city: 'Brasília', uf: 'DF', cep: '72000222', ibge_code: '5300108', phone: '(61) 90000-7777' });
    expect((await getPool().query('SELECT client_id FROM sales WHERE id = $1', [r.json().id])).rows[0].client_id).toBe(c.id);
  });
});
