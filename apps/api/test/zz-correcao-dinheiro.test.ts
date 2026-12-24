import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
let op: { cookie: string; id: string };
let prod: string;
interface Req { method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: unknown }
const call = (cookie: string, r: Req) => app.inject({ method: r.method, url: r.url, payload: r.payload as Record<string, unknown>, headers: { cookie } });
const db = () => getPool();

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  op = await asRole(app, 'FUNCIONARIO');
  const central = (await db().query(`SELECT id FROM locations WHERE kind = 'central' ORDER BY sort_order LIMIT 1`)).rows[0].id;
  const p = await call(owner.cookie, { method: 'POST', url: '/api/products', payload: { internalCode: `CD-${randomUUID().slice(0, 6)}`, name: 'Picolé correção', unitCode: 'UN', costPrice: '1.00', salePrice: '12.00' } });
  prod = p.json().id;
  await call(owner.cookie, { method: 'POST', url: '/api/stock/movements', payload: { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '100', toLocationId: central, unitCost: '1.00' }] } });
});
afterAll(async () => { await app.close(); await closePool(); });

async function turno() {
  const t = (await call(owner.cookie, { method: 'POST', url: '/api/pos/terminals', payload: {} })).json();
  expect((await call(op.cookie, { method: 'POST', url: `/api/pos/terminals/${t.id}/open`, payload: { counted: '100.00' } })).statusCode).toBe(201);
  const acc = (await db().query('SELECT cash_account_id FROM pos_terminals WHERE id = $1', [t.id])).rows[0].cash_account_id as string;
  return { t, acc, balance: async () => (await db().query('SELECT balance::text FROM financial_account_balances WHERE account_id = $1', [acc])).rows[0].balance as string };
}
const sale = async (terminalId: string, qty: string, pay: { methodCode: string; amount: string }) => {
  const r = await call(op.cookie, { method: 'POST', url: '/api/pos/sales', payload: { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: qty }], payments: [pay] } });
  expect(r.statusCode, r.body).toBe(201);
  const id = r.json().id as string;
  const p = (await db().query('SELECT id, settled_title_id FROM sale_payments WHERE sale_id = $1', [id])).rows[0];
  return { id, payId: p.id as string, cashTitle: p.settled_title_id as string };
};
const fix = (saleId: string, body: Record<string, unknown>) => call(owner.cookie, { method: 'POST', url: `/api/pos/sales/${saleId}/payment-correction`, payload: body });

describe('correção da forma de pagamento: dinheiro → cartão/Pix', () => {
  it('turno aberto: estorna o dinheiro, cancela a conta "dinheiro", cria a conta a receber do crédito e resolve o comentário', async () => {
    const { t, balance } = await turno();
    const s = await sale(t.id, '12', { methodCode: 'dinheiro', amount: '144.00' });
    expect(await balance()).toBe('244.00');
    const note = (await call(op.cookie, { method: 'POST', url: `/api/pos/sales/${s.id}/notes`, payload: { note: 'Registrei dinheiro mas cliente passou crédito' } })).json();
    // a venda só em dinheiro nasce "consolidada" — mesmo assim a correção é permitida
    expect((await db().query('SELECT consolidated_at FROM sales WHERE id = $1', [s.id])).rows[0].consolidated_at).not.toBeNull();
    // funcionário não corrige
    expect((await call(op.cookie, { method: 'POST', url: `/api/pos/sales/${s.id}/payment-correction`, payload: { paymentId: s.payId, toMethod: 'credito', reason: 'operador tentando' } })).statusCode).toBe(403);

    const r = await fix(s.id, { paymentId: s.payId, toMethod: 'credito', reason: 'Conferido na maquininha', noteId: note.id });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ from: 'dinheiro', to: 'credito', amount: '144.00', closedSession: false });
    expect(await balance()).toBe('100.00'); // a gaveta deixa de esperar os 144
    expect((await db().query('SELECT status FROM financial_titles WHERE id = $1', [s.cashTitle])).rows[0].status).toBe('cancelado');
    const p = (await db().query('SELECT method_code, nfce_code, settled_title_id FROM sale_payments WHERE id = $1', [s.payId])).rows[0];
    expect(p).toMatchObject({ method_code: 'credito', nfce_code: '03' });
    const nt = (await db().query('SELECT direction, status, payment_method_code, total_amount::text FROM financial_titles WHERE id = $1', [p.settled_title_id])).rows[0];
    expect(nt).toMatchObject({ direction: 'receber', status: 'aberto', payment_method_code: 'credito', total_amount: '144.00' });
    expect((await db().query('SELECT resolved_at FROM sale_notes WHERE id = $1', [note.id])).rows[0].resolved_at).not.toBeNull();
    // relatório do turno: dinheiro 0, crédito 144
    const sess = (await db().query('SELECT cash_session_id FROM sales WHERE id = $1', [s.id])).rows[0].cash_session_id;
    const rep = (await call(owner.cookie, { method: 'GET', url: `/api/pos/sessions/${sess}/report` })).json();
    const m = (c: string) => rep.methods.find((x: { code: string }) => x.code === c)?.amount;
    expect([m('dinheiro'), m('credito')]).toEqual(['0', '144.00']);
    // fechamento contando só o fundo: sem quebra
    const close = await call(op.cookie, { method: 'POST', url: `/api/pos/terminals/${t.id}/close`, payload: { counted: '100.00' } });
    expect(close.statusCode, close.body).toBe(200);
    expect((await db().query('SELECT difference::text FROM cash_sessions WHERE id = $1', [sess])).rows[0].difference).toBe('0.00');
    // não corrige de novo (já não é dinheiro) e o cancelamento da venda cancela a conta do crédito
    expect((await fix(s.id, { paymentId: s.payId, toMethod: 'credito', reason: 'de novo' })).statusCode).toBe(422);
    const audit = (await db().query(`SELECT metadata FROM audit_log WHERE action = 'pos.sale_payment_corrected' AND entity_id = $1`, [s.id])).rows[0].metadata;
    expect(audit).toMatchObject({ from: 'dinheiro', to: 'credito', cashReversed: true });
  });

  it('turno já fechado: a quebra do fechamento é compensada e o saldo da gaveta não muda', async () => {
    const { t, balance } = await turno();
    const s = await sale(t.id, '5', { methodCode: 'dinheiro', amount: '60.00' });
    // o operador contou só o que havia (o cliente pagou no cartão): quebra de 60
    await call(op.cookie, { method: 'POST', url: `/api/pos/terminals/${t.id}/close`, payload: { counted: '100.00' } });
    const sess = (await db().query('SELECT cash_session_id FROM sales WHERE id = $1', [s.id])).rows[0].cash_session_id;
    expect((await db().query('SELECT difference::text FROM cash_sessions WHERE id = $1', [sess])).rows[0].difference).toBe('-60.00');
    const before = await balance();
    const r = await fix(s.id, { paymentId: s.payId, toMethod: 'debito', reason: 'Extrato da maquininha confirma débito' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().closedSession).toBe(true);
    expect(await balance()).toBe(before);
    const adj = (await db().query(`SELECT direction, amount::text FROM financial_transactions WHERE cash_session_id = $1 AND kind = 'ajuste_caixa' ORDER BY created_at`, [sess])).rows;
    expect(adj.map((a: { direction: string; amount: string }) => `${a.direction}:${a.amount}`)).toEqual(['saida:60.00', 'entrada:60.00']);
    expect((await db().query('SELECT status FROM financial_titles WHERE id = $1', [s.cashTitle])).rows[0].status).toBe('cancelado');
    // fechamento original fica como foi (histórico)
    expect((await db().query('SELECT closing_counted::text FROM cash_sessions WHERE id = $1', [sess])).rows[0].closing_counted).toBe('100.00');
  });

  it('venda com troco não é corrigida (o dinheiro saiu da gaveta)', async () => {
    const { t } = await turno();
    const s = await sale(t.id, '1', { methodCode: 'dinheiro', amount: '20.00' });
    const r = await fix(s.id, { paymentId: s.payId, toMethod: 'pix', reason: 'teste troco' });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.message).toMatch(/troco/);
    await call(op.cookie, { method: 'POST', url: `/api/pos/terminals/${t.id}/close`, payload: { counted: '108.00' } });
  });
});
