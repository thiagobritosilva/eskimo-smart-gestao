import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/**
 * Fechamento do caixa REVISADO depois de uma correção: o fechamento da hora não muda (histórico), mas o relatório mostra
 * o esperado e a diferença revisados. Pix/cartão não entram na gaveta; Pix lançado na gaveta por engano vai para o banco.
 * Dados FICTÍCIOS.
 */
let app: FastifyInstance;
let owner: { id: string; cookie: string };
let op: { id: string; cookie: string };
let prod: string;
let central: string;
let bank: string;
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const balance = async (id: string) => (await getPool().query('SELECT balance::text AS b FROM financial_account_balances WHERE account_id = $1', [id])).rows[0].b;

async function newTerminal(name: string) {
  const t = await call(owner.cookie, 'POST', '/pos/terminals', { name, locationIds: [central], openingCash: '100.00' });
  expect(t.statusCode, t.body).toBe(201);
  const id = t.json().id as string;
  expect((await call(op.cookie, 'POST', `/pos/terminals/${id}/open`, { counted: '100.00' })).statusCode).toBe(201);
  const cash = (await getPool().query('SELECT cash_account_id FROM pos_terminals WHERE id = $1', [id])).rows[0].cash_account_id as string;
  return { id, cash };
}

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  op = await asRole(app, 'FUNCIONARIO');
  central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  const p = await call(owner.cookie, 'POST', '/products', { internalCode: `FRV-${randomUUID().slice(0, 6)}`, name: 'Picolé Ficticio Revisao', unitCode: 'UN', salePrice: '1.00' });
  prod = p.json().id;
  await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '900', toLocationId: central, unitCost: '0.50' }] });
  const b = await call(owner.cookie, 'POST', '/finance/accounts', { kind: 'banco', name: `Banco Revisao ${randomUUID().slice(0, 6)}`, bankName: 'Banco', openingBalance: '0.00', openingDate: '2026-01-01' });
  expect(b.statusCode, b.body).toBe(201);
  bank = b.json().id;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('fechamento revisado', () => {
  it('venda registrada em dinheiro e paga no crédito, corrigida depois do fechamento: a falta some do relatório', async () => {
    const { id } = await newTerminal('Caixa revisao pagamento');
    const sale = async (qty: string) => (await call(op.cookie, 'POST', '/pos/sales', { terminalId: id, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: qty }], payments: [{ methodCode: 'dinheiro', amount: `${qty}.00` }] })).json().id as string;
    const errada = await sale('204');
    await sale('83');
    // a gaveta tem 100 + 83; os 204 foram no cartão
    const c = await call(op.cookie, 'POST', `/pos/terminals/${id}/close`, { counted: '183.00' });
    expect(c.json()).toMatchObject({ expected: '387.00', counted: '183.00', difference: '-204.00' });
    const sid = c.json().sessionId;
    let rep = (await call(owner.cookie, 'GET', `/pos/sessions/${sid}/report`)).json();
    expect(rep.revised).toMatchObject({ expected: '387.00', difference: '-204.00', changed: false });

    const pay = (await getPool().query('SELECT id FROM sale_payments WHERE sale_id = $1', [errada])).rows[0].id;
    const fx = await call(owner.cookie, 'POST', `/pos/sales/${errada}/payment-correction`, { paymentId: pay, toMethod: 'credito', reason: 'Venda foi no crédito, lançada no dinheiro' });
    expect(fx.statusCode, fx.body).toBe(200);
    rep = (await call(owner.cookie, 'GET', `/pos/sessions/${sid}/report`)).json();
    // o fechamento da hora continua registrado; o revisado confere: 100 + 83 = 183
    expect(rep.session).toMatchObject({ closing_expected: '387.00', difference: '-204.00' });
    expect(rep.revised).toMatchObject({ expected: '183.00', counted: '183.00', difference: '0.00', changed: true, corrections: '-204.00' });
    expect(rep.receipts).toEqual([]); // o dinheiro da venda corrigida não aparece como "recebido na gaveta"
    expect(rep.lateCorrections).toEqual([expect.objectContaining({ amount: '204.00', to_name: expect.stringMatching(/cr[ée]dito/i) })]);
  });

  it('Pix não entra na gaveta; Pix lançado na gaveta por engano vai para o banco e o fechamento se ajusta', async () => {
    const { id, cash } = await newTerminal('Caixa revisao pix');
    const cat = (await getPool().query(`SELECT id FROM financial_categories WHERE kind = 'receita' AND is_active ORDER BY created_at LIMIT 1`)).rows[0].id;
    const title = await call(owner.cookie, 'POST', '/finance/titles', { direction: 'receber', description: 'Aluguel carrinho ficticio', categoryId: cat, paymentMethodCode: 'pix', competenceDate: today(), totalAmount: '300.97', plan: { count: 1, firstDueDate: today() }, idempotencyKey: randomUUID() });
    expect(title.statusCode, title.body).toBe(201);
    const inst = (await getPool().query('SELECT id FROM financial_installments WHERE title_id = $1', [title.json().id])).rows[0].id;
    // regra nova: Pix na gaveta do caixa é recusado
    const blocked = await call(owner.cookie, 'POST', `/finance/installments/${inst}/settle`, { accountId: cash, principal: '300.97', paymentMethodCode: 'pix', idempotencyKey: randomUUID() });
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json().error.message).toMatch(/gaveta de dinheiro/);
    // lançamento antigo (antes da regra): o recebimento caiu na gaveta
    const wrong = await call(owner.cookie, 'POST', `/finance/installments/${inst}/settle`, { accountId: cash, principal: '300.97', paymentMethodCode: 'dinheiro', idempotencyKey: randomUUID() });
    expect(wrong.statusCode, wrong.body).toBe(201);
    await call(op.cookie, 'POST', '/pos/sales', { terminalId: id, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '46' }], payments: [{ methodCode: 'dinheiro', amount: '46.00' }] });
    const c = await call(op.cookie, 'POST', `/pos/terminals/${id}/close`, { counted: '146.00' });
    expect(c.json()).toMatchObject({ expected: '446.97', counted: '146.00', difference: '-300.97' });
    const sid = c.json().sessionId;
    let rep = (await call(owner.cookie, 'GET', `/pos/sessions/${sid}/report`)).json();
    expect(rep.receipts).toEqual([expect.objectContaining({ amount: '300.97', reversed: false })]);
    // correção de contagem feita (errada) para zerar a falta
    expect((await call(owner.cookie, 'POST', `/finance/cash-sessions/${sid}/recount`, { counted: '446.97', reason: 'ALUGUEL CARRINHO entrou no caixa' })).statusCode).toBe(200);
    const cashBefore = await balance(cash);

    expect((await call(op.cookie, 'POST', `/finance/cash-sessions/${sid}/move-receipt`, { transactionId: wrong.json().id, accountId: bank, reason: 'Foi Pix no banco' })).statusCode).toBe(403);
    expect((await call(owner.cookie, 'POST', `/finance/cash-sessions/${sid}/move-receipt`, { transactionId: wrong.json().id, accountId: cash, reason: 'Foi Pix no banco' })).statusCode).toBe(422);
    const mv = await call(owner.cookie, 'POST', `/finance/cash-sessions/${sid}/move-receipt`, { transactionId: wrong.json().id, accountId: bank, reason: 'Foi Pix no banco, não dinheiro' });
    expect(mv.statusCode, mv.body).toBe(200);
    expect(await balance(bank)).toBe('300.97');
    expect(await balance(cash)).toBe(cashBefore); // sessão fechada: a gaveta de hoje não muda
    rep = (await call(owner.cookie, 'GET', `/pos/sessions/${sid}/report`)).json();
    expect(rep.receipts[0]).toMatchObject({ reversed: true, moved: expect.objectContaining({ reason: 'Foi Pix no banco, não dinheiro' }) });
    // esperado revisado 146,50; a contagem corrigida (447,47) agora sobra: o Proprietário refaz a contagem
    expect(rep.revised).toMatchObject({ expected: '146.00', counted: '446.97', difference: '300.97' });
    const rc = await call(owner.cookie, 'POST', `/finance/cash-sessions/${sid}/recount`, { counted: '146.00', reason: 'A correção anterior era o Pix do aluguel' });
    expect(rc.statusCode, rc.body).toBe(200);
    expect(rc.json()).toMatchObject({ previousCounted: '446.97', newCounted: '146.00', finalDifference: '0.00' });
    rep = (await call(owner.cookie, 'GET', `/pos/sessions/${sid}/report`)).json();
    expect(rep.revised).toMatchObject({ expected: '146.00', counted: '146.00', difference: '0.00' });
    expect(rep.recounts).toHaveLength(2);
    // a gaveta volta ao real (sem os 300,97 fantasmas) e o recebimento fica quitado no banco
    expect(Number(await balance(cash))).toBeCloseTo(Number(cashBefore) - 300.97, 2);
    expect((await getPool().query('SELECT status FROM financial_titles WHERE id = $1', [title.json().id])).rows[0].status).toBe('quitado');
    // não move duas vezes; recontagem bloqueada com o caixa aberto
    expect((await call(owner.cookie, 'POST', `/finance/cash-sessions/${sid}/move-receipt`, { transactionId: wrong.json().id, accountId: bank, reason: 'de novo' })).statusCode).toBe(409);
    expect((await call(op.cookie, 'POST', `/pos/terminals/${id}/open`, { counted: '100.00' })).statusCode).toBe(201);
    const blockedOpen = await call(owner.cookie, 'POST', `/finance/cash-sessions/${sid}/recount`, { counted: '150.00', reason: 'Tentativa com o caixa aberto' });
    expect(blockedOpen.statusCode).toBe(422);
  });
});
