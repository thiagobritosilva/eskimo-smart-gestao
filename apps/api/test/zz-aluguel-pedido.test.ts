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
        clientDetails: { tradeName: 'Gelados Ficticios', legalName: 'Gelados Ficticios Eventos Ltda', ieIndicator: '1', ie: '07.123.456/001-89', email: 'eventos@ficticio.test', street: 'Quadra Ficticia 3', streetNumber: '7', district: 'Vila Teste', city: 'Brasília', uf: 'DF', cep: '72000-222' },
      },
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().net_amount).toBe('50.00');
    expect(r.json().cartRental).toMatchObject({ amount: '100.00', freight_amount: '20.00', delivered: true });
    const c = (await getPool().query('SELECT * FROM ext_clients WHERE document = $1', [CNPJ])).rows[0];
    expect(c).toMatchObject({ name: 'Gelados Ficticios', legal_name: 'Gelados Ficticios Eventos Ltda', person_type: 'PJ', email: 'eventos@ficticio.test',
      street: 'Quadra Ficticia 3', street_number: '7', district: 'Vila Teste', city: 'Brasília', uf: 'DF', cep: '72000222', ibge_code: '5300108', phone: '(61) 90000-7777',
      ie_indicator: '1', ie: '0712345600189' });
    expect((await getPool().query('SELECT client_id FROM sales WHERE id = $1', [r.json().id])).rows[0].client_id).toBe(c.id);
  });

  it('Lançar pedido e faturar: cadastra o cliente (CPF obrigatório) e a venda a cliente sai com aluguel e frete', async () => {
    const CPF = '97531864282';
    const sem = await call(owner.cookie, 'POST', '/carts/clients/register', { renterName: 'Sem Documento Ficticio' });
    expect(sem.statusCode).toBe(400);
    expect(sem.json().error.message).toMatch(/informe o CPF ou o CNPJ/);
    const reg = await call(operador.cookie, 'POST', '/carts/clients/register', {
      renterName: 'Pedro Ficticio Pedido', renterDocument: '975.318.642-82', renterPhone: '(61) 90000-8888', renterLegalName: 'Pedro Ficticio Pedido',
      renterEmail: 'pedro@ficticio.test', renterStreet: 'Rua Pedido 1', renterNumber: '2', renterDistrict: 'Vila Pedido', renterUf: 'DF', renterCep: '72000333', cartCode: 'CARR-07',
    });
    expect(reg.statusCode, reg.body).toBe(200);
    const clientId = reg.json().clientId;
    expect((await getPool().query('SELECT name, document, email, street, city, uf FROM ext_clients WHERE id = $1', [clientId])).rows[0])
      .toEqual({ name: 'Pedro Ficticio Pedido', document: CPF, email: 'pedro@ficticio.test', street: 'Rua Pedido 1', city: 'Brasília', uf: 'DF' });
    // de novo com o mesmo CPF: não duplica, devolve o mesmo cadastro
    const again = await call(owner.cookie, 'POST', '/carts/clients/register', { renterName: 'Pedro Ficticio Pedido', renterDocument: CPF });
    expect(again.json().clientId).toBe(clientId);
    // a venda a cliente com o pré-preenchimento da tela (aluguel + frete), sem emitir a NF-e no teste
    const acc = (await getPool().query(`SELECT id FROM financial_accounts WHERE is_active ORDER BY created_at LIMIT 1`)).rows[0].id;
    const v = await call(owner.cookie, 'POST', '/wholesale/sales', {
      idempotencyKey: randomUUID(), clientId, items: [{ productId: prod, quantity: '6' }], delivered: true, freight: '12.00', emitNfe: false,
      cartRental: { cartId: carts[2], startedOn: '2033-03-01', expectedReturn: '2033-03-02', amount: '70.00', inNfe: false },
      payment: { mode: 'avista', methodCode: 'pix', accountId: acc },
    });
    expect(v.statusCode, v.body).toBe(200);
    expect(v.json()).toMatchObject({ client_id: clientId, net_amount: '42.00' }); // 6 × 5,00 + frete 12,00 (na NF-e)
    const rent = (await getPool().query('SELECT renter_name, amount::text, sale_id FROM cart_rentals WHERE sale_id = $1', [v.json().id])).rows[0];
    expect(rent).toMatchObject({ renter_name: 'Pedro Ficticio Pedido', amount: '70.00' });
  });

  it('aluguel de cortesia (valor 0): reserva registrada sem conta a receber — avulso, no caixa e no pedido', async () => {
    // avulso, com "lançar conta a receber" marcado: não há o que receber
    const r = await call(owner.cookie, 'POST', `/carts/${carts[0]}/rentals`, {
      idempotencyKey: randomUUID(), startedOn: '2033-04-10', renterName: 'Brinde Ficticio', amount: '0', createReceivable: true,
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().titleId).toBeNull();
    expect((await getPool().query('SELECT amount::text, title_id FROM cart_rentals WHERE id = $1', [r.json().id])).rows[0]).toEqual({ amount: '0.00', title_id: null });
    // cortesia do aluguel, mas com frete cobrado: a conta a receber é só o frete
    const f = await call(owner.cookie, 'POST', `/carts/${carts[0]}/rentals`, {
      idempotencyKey: randomUUID(), startedOn: '2033-04-12', renterName: 'Brinde Frete Ficticio', amount: '0', delivered: true, freight: '25.00', createReceivable: true,
    });
    expect(f.statusCode, f.body).toBe(201);
    expect((await getPool().query('SELECT total_amount::text FROM financial_titles WHERE id = $1', [f.json().titleId])).rows[0].total_amount).toBe('25.00');
    // valor negativo continua recusado
    expect((await call(owner.cookie, 'POST', `/carts/${carts[0]}/rentals`, { idempotencyKey: randomUUID(), startedOn: '2033-04-14', renterName: 'X Ficticio', amount: '-1' })).statusCode).toBe(400);

    // no caixa: cliente paga só os produtos; aluguel de cortesia fica registrado com o termo
    const pos = await call(operador.cookie, 'POST', '/pos/sales', {
      terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '2' }], payments: [{ methodCode: 'pix', amount: '10.00' }],
      customerName: 'Cliente Brinde Caixa Ficticio', customerDocument: '13579246828', cartRental: { cartId: carts[1], startedOn: '2033-04-20', amount: '0' },
    });
    expect(pos.statusCode, pos.body).toBe(201);
    const pr = (await getPool().query('SELECT amount::text, title_id, notes FROM cart_rentals WHERE sale_id = $1', [pos.json().id])).rows[0];
    expect(pr).toMatchObject({ amount: '0.00', title_id: null, notes: expect.stringMatching(/cortesia/) });

    // no pedido (Vendas a clientes), fora da NF-e
    const acc = (await getPool().query(`SELECT id FROM financial_accounts WHERE is_active ORDER BY created_at LIMIT 1`)).rows[0].id;
    const clientId = (await getPool().query('SELECT id FROM ext_clients WHERE document = $1', ['97531864282'])).rows[0].id;
    const v = await call(owner.cookie, 'POST', '/wholesale/sales', {
      idempotencyKey: randomUUID(), clientId, items: [{ productId: prod, quantity: '4' }], delivered: false, emitNfe: false,
      cartRental: { cartId: carts[2], startedOn: '2033-04-25', amount: '0', inNfe: false }, payment: { mode: 'avista', methodCode: 'pix', accountId: acc },
    });
    expect(v.statusCode, v.body).toBe(200);
    expect((await getPool().query('SELECT amount::text, title_id FROM cart_rentals WHERE sale_id = $1', [v.json().id])).rows[0]).toEqual({ amount: '0.00', title_id: null });
  });

  it('pessoa física pode se identificar pelo RG (aluguel avulso e caixa); a NF-e continua exigindo CPF', async () => {
    const r = await call(owner.cookie, 'POST', `/carts/${carts[0]}/rentals`, {
      idempotencyKey: randomUUID(), startedOn: '2033-05-10', renterName: 'Locatário RG Ficticio', renterRg: ' 1.234.567 ssp/df ', amount: '50.00',
    });
    expect(r.statusCode, r.body).toBe(201);
    expect((await getPool().query('SELECT renter_document, renter_rg FROM cart_rentals WHERE id = $1', [r.json().id])).rows[0]).toEqual({ renter_document: null, renter_rg: '1.234.567 SSP/DF' });
    // RG sem número é recusado
    expect((await call(owner.cookie, 'POST', `/carts/${carts[0]}/rentals`, { idempotencyKey: randomUUID(), startedOn: '2033-05-12', renterName: 'X Ficticio', renterRg: 'SSP' })).statusCode).toBe(400);

    // caixa: nome + RG, sem CPF (a NFC-e sai sem CPF); o termo traz o RG
    const pos = await call(operador.cookie, 'POST', '/pos/sales', {
      terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '1' }], payments: [{ methodCode: 'pix', amount: '45.00' }],
      customerName: 'Locatária RG Caixa Ficticia', cartRental: { cartId: carts[1], startedOn: '2033-05-20', amount: '40.00', renterRg: '7654321 SSP/GO' },
    });
    expect(pos.statusCode, pos.body).toBe(201);
    expect(pos.json().cartRental).toMatchObject({ renter_rg: '7654321 SSP/GO', renter_document: null });
    // sem CPF e sem RG: recusado
    const no = await call(operador.cookie, 'POST', '/pos/sales', {
      terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '1' }], payments: [{ methodCode: 'pix', amount: '45.00' }],
      customerName: 'Sem Documento Ficticio', cartRental: { cartId: carts[1], startedOn: '2033-05-25', amount: '40.00' },
    });
    expect(no.statusCode).toBe(400);
    expect(no.json().error.message).toMatch(/RG/);
    // cliente do cadastro com CPF ganha o RG (só se estava vazio)
    const cpf = '24681357928';
    await call(owner.cookie, 'POST', `/carts/${carts[2]}/rentals`, { idempotencyKey: randomUUID(), startedOn: '2033-05-28', renterName: 'Cliente CPF RG Ficticio', renterDocument: cpf, renterRg: '1112223 SSP/DF' });
    expect((await getPool().query('SELECT rg FROM ext_clients WHERE document = $1', [cpf])).rows[0].rg).toBe('1112223 SSP/DF');
  });
});
