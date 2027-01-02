import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { PASSWORD, asRole, setupApp } from './helpers.js';

/**
 * Caixa: "Alugar carrinho" = venda a cliente com NF-e (produtos + aluguel na mesma nota, cliente completo com CEP),
 * entrada paga agora (50% hoje / 50% na retirada), perfil Estoquista com Carrinhos/Vendas a clientes/Vendas externas e
 * cancelamento com a senha do Proprietário digitada no caixa do operador. Dados FICTÍCIOS.
 */
const CPF = '64291837500';
let app: FastifyInstance;
let owner: { id: string; cookie: string };
let operador: { id: string; cookie: string };
let terminalId: string;
let prod: string;
let acc: string;
let bank: string; // Pix/cartão entram no banco, nunca na gaveta do caixa
let carts: string[] = [];
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  operador = await asRole(app, 'FUNCIONARIO');
  const central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  const p = await call(owner.cookie, 'POST', '/products', { internalCode: `CNF-${randomUUID().slice(0, 6)}`, name: 'Picolé Ficticio Nota Aluguel', unitCode: 'UN', salePrice: '4.00' });
  expect(p.statusCode, p.body).toBe(201);
  prod = p.json().id;
  await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '80', toLocationId: central, unitCost: '1.50' }] });
  const t = await call(owner.cookie, 'POST', '/pos/terminals', { name: 'Caixa aluguel NF-e', locationIds: [central], openingCash: '0.00' });
  expect(t.statusCode, t.body).toBe(201);
  terminalId = t.json().id;
  expect((await call(operador.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '0.00' })).statusCode).toBe(201);
  acc = (await getPool().query(`SELECT cash_account_id FROM pos_terminals WHERE id = $1`, [terminalId])).rows[0].cash_account_id;
  const b = await call(owner.cookie, 'POST', '/finance/accounts', { kind: 'banco', name: `Banco Ficticio ${randomUUID().slice(0, 6)}`, bankName: 'Banco', openingBalance: '0.00', openingDate: '2026-01-01' });
  expect(b.statusCode, b.body).toBe(201);
  bank = b.json().id;
  carts = (await getPool().query(`SELECT c.location_id AS id FROM carts c JOIN locations l ON l.id = c.location_id WHERE c.status = 'operando' ORDER BY l.code`)).rows.map((r) => r.id);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('caixa: aluguel de carrinho pela venda a cliente com NF-e', () => {
  let clientId: string;

  it('operador do caixa cadastra o cliente completo (com CEP) e vende produtos + aluguel na mesma NF-e', async () => {
    const c = await call(operador.cookie, 'POST', '/wholesale/clients', {
      name: 'Cliente Ficticia Nota Carrinho', document: '642.918.375-00', street: 'Rua Ficticia 10', streetNumber: '5', district: 'Vila Teste',
      city: 'Brasília', uf: 'DF', cep: '72000-444', phone: '(61) 90000-4444',
    });
    expect(c.statusCode, c.body).toBe(200);
    clientId = c.json().id;
    expect((await getPool().query('SELECT document, cep FROM ext_clients WHERE id = $1', [clientId])).rows[0]).toEqual({ document: CPF, cep: '72000444' });
    expect((await call(operador.cookie, 'GET', '/wholesale/options')).statusCode).toBe(200);

    // 20 picolés × 4,00 = 80,00 + aluguel 119,00 nas outras despesas da NF-e = 199,00; 50% agora (pix, no caixa) e 50% na retirada
    const v = await call(operador.cookie, 'POST', '/wholesale/sales', {
      idempotencyKey: randomUUID(), clientId, items: [{ productId: prod, quantity: '20' }], delivered: false, emitNfe: false,
      cartRental: { cartId: carts[3], startedOn: '2035-05-10', expectedReturn: '2035-05-11', amount: '119.00', inNfe: true },
      payment: { mode: 'prazo', methodCode: 'pix', installments: [{ dueDate: today(), amount: '99.50' }, { dueDate: '2035-05-10', amount: '99.50' }], downPayment: { accountId: bank, methodCode: 'pix' } },
    });
    expect(v.statusCode, v.body).toBe(200);
    expect(v.json()).toMatchObject({ client_id: clientId, net_amount: '199.00' });
    const sale = (await getPool().query(`SELECT other_amount::text, document_model FROM sales WHERE id = $1`, [v.json().id])).rows[0];
    expect(sale).toEqual({ other_amount: '119.00', document_model: 'NFE' }); // o carrinho vai na nota (vOutro)
    const inst = (await getPool().query(
      `SELECT i.amount::text, i.due_date::text, i.settled::text FROM financial_installments i JOIN financial_titles t ON t.id = i.title_id
       WHERE t.source_id = $1 ORDER BY i.number`, [v.json().id])).rows;
    expect(inst).toEqual([{ amount: '99.50', due_date: today(), settled: '99.50' }, { amount: '99.50', due_date: '2035-05-10', settled: '0.00' }]);
    const rent = (await getPool().query('SELECT amount::text, title_id FROM cart_rentals WHERE sale_id = $1', [v.json().id])).rows[0];
    expect(rent).toMatchObject({ amount: '119.00', title_id: null }); // sem conta a receber separada: está na venda
  });

  it('pelo caixa, sem carrinho, a venda com NF-e é recusada (só Proprietário/Gerente/Estoquista vendem a clientes)', async () => {
    const v = await call(operador.cookie, 'POST', '/wholesale/sales', {
      idempotencyKey: randomUUID(), clientId, items: [{ productId: prod, quantity: '1' }], delivered: false, emitNfe: false,
      payment: { mode: 'avista', methodCode: 'pix', accountId: acc },
    });
    expect(v.statusCode).toBe(403);
    expect(v.json().error.message).toMatch(/aluguel de carrinho/);
    expect((await call(operador.cookie, 'GET', '/wholesale/sales')).statusCode).toBe(403); // a lista geral continua restrita
  });

  it('entrada exige a 1ª parcela hoje e mais uma parcela', async () => {
    const v = await call(owner.cookie, 'POST', '/wholesale/sales', {
      idempotencyKey: randomUUID(), clientId, items: [{ productId: prod, quantity: '2' }], delivered: false, emitNfe: false,
      payment: { mode: 'prazo', methodCode: 'pix', installments: [{ dueDate: '2035-06-01', amount: '8.00' }], downPayment: { accountId: bank, methodCode: 'pix' } },
    });
    expect(v.statusCode).toBe(400);
    expect(v.json().error.message).toMatch(/Entrada/);
  });
});

describe('perfil Estoquista e cancelamento com a senha do Proprietário', () => {
  it('Estoquista tem Carrinhos, Vendas a clientes e Vendas externas', async () => {
    const est = await asRole(app, 'ESTOQUISTA');
    expect((await call(est.cookie, 'GET', '/wholesale/sales')).statusCode).toBe(200);
    const perms = (await getPool().query(
      `SELECT p.code FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id WHERE r.code = 'ESTOQUISTA'`)).rows.map((r) => r.code);
    expect(perms).toEqual(expect.arrayContaining(['wholesale.manage', 'external.operate', 'carts.rent', 'stock.view', 'pos.operate']));
  });

  it('operador cancela venda do caixa só com a senha do Proprietário; auditoria guarda quem pediu e quem autorizou', async () => {
    const s = await call(operador.cookie, 'POST', '/pos/sales', {
      terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '2' }], payments: [{ methodCode: 'dinheiro', amount: '8.00' }],
    });
    expect(s.statusCode, s.body).toBe(201);
    const id = s.json().id;
    const sem = await call(operador.cookie, 'POST', `/pos/sales/${id}/cancel`, { reason: 'Cliente desistiu' });
    expect(sem.statusCode).toBe(403);
    const errada = await call(operador.cookie, 'POST', `/pos/sales/${id}/cancel`, { reason: 'Cliente desistiu', ownerId: owner.id, ownerPassword: 'senha-errada' });
    expect(errada.statusCode).toBe(422);
    expect(errada.json().error.message).toMatch(/Senha do Proprietário incorreta/);
    expect((await getPool().query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'pos.owner_password_denied' AND entity_id = $1`, [owner.id])).rows[0].n).toBeGreaterThan(0);
    // outro operador não serve como "Proprietário"
    const outro = await call(operador.cookie, 'POST', `/pos/sales/${id}/cancel`, { reason: 'Cliente desistiu', ownerId: operador.id, ownerPassword: PASSWORD });
    expect(outro.statusCode).toBe(400);
    const ok = await call(operador.cookie, 'POST', `/pos/sales/${id}/cancel`, { reason: 'Cliente desistiu', ownerId: owner.id, ownerPassword: PASSWORD });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await getPool().query('SELECT status, cancelled_by FROM sales WHERE id = $1', [id])).rows[0]).toEqual({ status: 'cancelada', cancelled_by: owner.id });
    const a = (await getPool().query(`SELECT user_id, metadata FROM audit_log WHERE action = 'pos.sale_cancelled' AND entity_id = $1`, [id])).rows[0];
    expect(a.user_id).toBe(operador.id); // sessão logada continua a do operador
    expect(a.metadata).toMatchObject({ authorizedByOwner: owner.id, requestedBy: operador.id, viaPassword: true, reason: 'Cliente desistiu' });
  });
});

describe('tela Carrinhos: venda ligada ao aluguel', () => {
  it('card do carrinho traz o total da venda do caixa (produtos) para somar ao aluguel e abrir a impressão', async () => {
    // carrinho novo só deste teste (os outros podem ter aluguel aberto de outros arquivos de teste)
    const nc = await call(owner.cookie, 'POST', '/carts', { ownership: 'proprio', notes: 'Carrinho ficticio do teste do card' });
    expect(nc.statusCode, nc.body).toBe(201);
    const cart = nc.json().id ?? nc.json().location_id;
    const s = await call(operador.cookie, 'POST', '/pos/sales', {
      terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '10' }], payments: [{ methodCode: 'dinheiro', amount: '159.00' }],
      customerName: 'Cliente Ficticia Card', customerDocument: CPF,
      cartRental: { cartId: cart, startedOn: today(), expectedReturn: today(), amount: '119.00', renterPhone: '(61) 90000-1212', renterAddress: 'Rua Ficticia 1, Brasília/DF' },
    });
    expect(s.statusCode, s.body).toBe(201);
    const list = await call(owner.cookie, 'GET', '/carts');
    expect(list.statusCode).toBe(200);
    const c = list.json().find((x: { id: string }) => x.id === cart);
    expect(c.open_rental).toMatchObject({ sale_id: s.json().id, sale_model: 'CAIXA', sale_total: '40.00', amount: '119.00' }); // 10 × 4,00 + aluguel 119,00 = 159,00
    const r = await call(operador.cookie, 'GET', `/pos/sales/${s.json().id}`);
    expect(r.json().cartRental).toMatchObject({ amount: '119.00', cart_code: expect.any(String) });
  });

  it('aluguel que ficou a pagar: baixa com a forma real (débito) e o comprovante passa a mostrar o pago', async () => {
    const nc = await call(owner.cookie, 'POST', '/carts', { ownership: 'proprio', notes: 'Carrinho ficticio baixa aluguel' });
    const cart = nc.json().id;
    const s = await call(operador.cookie, 'POST', '/pos/sales', {
      terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '5' }], payments: [{ methodCode: 'debito', amount: '20.00' }],
      customerName: 'Cliente Ficticia Baixa', customerDocument: CPF,
      cartRental: { cartId: cart, startedOn: today(), expectedReturn: today(), amount: '119.00', renterPhone: '(61) 90000-1313', renterAddress: 'Rua Ficticia 2, Brasília/DF',
        remaining: [{ dueDate: today(), amount: '119.00', methodCode: 'debito' }] },
    });
    expect(s.statusCode, s.body).toBe(201);
    const before = (await call(owner.cookie, 'GET', `/pos/sales/${s.json().id}`)).json().cartRental.installments;
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ amount: '119.00', settled: '0.00', paid_method: null, id: expect.any(String) });
    const st = await call(owner.cookie, 'POST', `/finance/installments/${before[0].id}/settle`, { accountId: bank, principal: '119.00', paymentMethodCode: 'debito', idempotencyKey: randomUUID() });
    expect(st.statusCode, st.body).toBeLessThan(300);
    const after = (await call(owner.cookie, 'GET', `/pos/sales/${s.json().id}`)).json().cartRental.installments[0];
    expect(after).toMatchObject({ settled: '119.00', paid_method: expect.stringMatching(/d[ée]bito/i) });
  });

  it('caixa: aluguel pago no débito junto com os produtos conta como pago pelo cliente (repasse da operadora a receber)', async () => {
    const nc = await call(owner.cookie, 'POST', '/carts', { ownership: 'proprio', notes: 'Carrinho ficticio debito' });
    const s = await call(operador.cookie, 'POST', '/pos/sales', {
      terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '5' }], payments: [{ methodCode: 'debito', amount: '139.00' }],
      customerName: 'Cliente Ficticia Debito', customerDocument: CPF,
      cartRental: { cartId: nc.json().id, startedOn: today(), expectedReturn: today(), amount: '119.00', renterPhone: '(61) 90000-1414', renterAddress: 'Rua Ficticia 3, Brasília/DF' },
    });
    expect(s.statusCode, s.body).toBe(201);
    const k = (await call(owner.cookie, 'GET', `/pos/sales/${s.json().id}`)).json().cartRental;
    expect(k).toMatchObject({ paid_at_pos: '119.00', paid_at_pos_method_name: expect.stringMatching(/d[ée]bito/i) });
    expect(k.installments).toEqual([expect.objectContaining({ amount: '119.00', settled: '0.00' })]); // repasse da operadora ainda a receber
  });
});
