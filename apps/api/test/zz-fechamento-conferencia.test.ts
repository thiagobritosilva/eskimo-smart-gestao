import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Fechamento: totais por forma preenchidos pelo sistema; caixa só confere e comenta. Dados fictícios. */
let app: FastifyInstance;
let owner: { cookie: string; id: string };
let op: { cookie: string; id: string };
let other: { cookie: string; id: string };
let terminalId: string;
let prod: string;
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  op = await asRole(app, 'FUNCIONARIO');
  other = await asRole(app, 'FUNCIONARIO');
  const central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  prod = (await call(owner.cookie, 'POST', '/products', { internalCode: `FCH-${randomUUID().slice(0, 5).toUpperCase()}`, name: 'Picolé Conferência', unitCode: 'UN', salePrice: '10.00' })).json().id;
  await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '30', toLocationId: central, unitCost: '3.00' }] });
  terminalId = (await call(op.cookie, 'POST', '/pos/terminals', {})).json().id;
  expect((await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '100.00' })).statusCode).toBe(201);
  const sell = async (method: string, qty: string, amount: string) => {
    const r = await call(op.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: qty }], payments: [{ methodCode: method, amount }] });
    expect(r.statusCode, r.body).toBe(201);
    return r.json();
  };
  await sell('dinheiro', '2', '20.00');
  await sell('pix', '1', '10.00');
  await sell('debito', '3', '30.00');
});
afterAll(async () => { await app.close(); await closePool(); });

describe('Fechamento com conferência automática', () => {
  it('mostra os totais por forma (somente leitura) para quem abriu; outro funcionário não vê', async () => {
    const r = await call(op.cookie, 'GET', `/pos/terminals/${terminalId}/closing-check`);
    expect(r.statusCode, r.body).toBe(200);
    const by = Object.fromEntries(r.json().methods.map((m: { code: string; amount: string; count: number }) => [m.code, [m.amount, m.count]]));
    expect(by).toMatchObject({ dinheiro: ['20.00', 1], pix: ['10.00', 1], debito: ['30.00', 1], credito: ['0.00', 0], ifood: ['0.00', 0] });
    expect(r.json().total).toBe('60.00');
    expect((await call(other.cookie, 'GET', `/pos/terminals/${terminalId}/closing-check`)).statusCode).toBe(403);
  });

  it('fecha com comentário na forma de pagamento; proprietário vê no aviso, no relatório e resolve', async () => {
    const c = await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/close`, {
      counted: '120.00', methodNotes: [{ methodCode: 'debito', note: 'Na maquininha 1 débito de R$ 30 saiu como crédito' }, { methodCode: 'pix', note: '' }],
    });
    expect(c.statusCode, c.body).toBe(200);
    expect(c.json().difference).toBe('0.00');
    const sessionId = c.json().sessionId;
    const rep = (await call(owner.cookie, 'GET', `/pos/sessions/${sessionId}/report`)).json();
    expect(rep.methodNotes).toHaveLength(1); // comentário vazio é ignorado
    expect(rep.methodNotes[0]).toMatchObject({ method_code: 'debito', method_name: expect.any(String), system_amount: '30.00', system_count: 1, resolved_at: null });
    const open = (await call(owner.cookie, 'GET', '/pos/method-notes')).json();
    const n = open.find((x: { session_id: string }) => x.session_id === sessionId);
    expect(n).toBeTruthy();
    const alerts = (await call(owner.cookie, 'GET', '/alerts')).json();
    const groups = alerts.groups ?? alerts;
    expect(groups.find((g: { key: string }) => g.key === 'cashier_notes')?.rows.some((r: { id: string }) => r.id === n.id)).toBe(true);
    // caixa não resolve; proprietário resolve uma vez; comentário é imutável
    expect((await call(op.cookie, 'POST', `/pos/method-notes/${n.id}/resolve`, { resolution: 'tentativa do caixa' })).statusCode).toBe(403);
    expect((await call(owner.cookie, 'POST', `/pos/method-notes/${n.id}/resolve`, { resolution: 'Conferido no extrato, venda corrigida para crédito' })).statusCode).toBe(200);
    expect((await call(owner.cookie, 'POST', `/pos/method-notes/${n.id}/resolve`, { resolution: 'de novo' })).statusCode).toBe(409);
    await expect(getPool().query(`UPDATE cash_session_method_notes SET note = 'alterado' WHERE id = $1`, [n.id])).rejects.toThrow(/imutável/);
    await expect(getPool().query(`DELETE FROM cash_session_method_notes WHERE id = $1`, [n.id])).rejects.toThrow(/apagado/);
  });

  it('comentário em forma inexistente é recusado e nada é fechado', async () => {
    expect((await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '100.00' })).statusCode).toBe(201);
    const c = await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/close`, { counted: '100.00', methodNotes: [{ methodCode: 'cheque_inexistente', note: 'teste de forma' }] });
    expect(c.statusCode).toBe(400);
    expect((await call(op.cookie, 'GET', `/pos/terminals/${terminalId}/state`)).json().session).not.toBeNull();
  });

  it('operador esquece o troco da abertura: falta igual ao troco; o Proprietário corrige a contagem com motivo', async () => {
    // novo turno: abre com 100 de troco e vende 10,00 em dinheiro
    if ((await call(op.cookie, 'GET', `/pos/terminals/${terminalId}/state`)).json().session) await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/close`, { counted: '100.00' });
    expect((await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '100.00' })).statusCode).toBe(201);
    expect((await call(op.cookie, 'GET', `/pos/terminals/${terminalId}/closing-check`)).json().openingCounted).toBe('100.00');
    await call(op.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '1' }], payments: [{ methodCode: 'dinheiro', amount: '10.00' }] });
    // contou só o dinheiro das vendas (10), esquecendo os 100 de troco
    const c = await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/close`, { counted: '10.00' });
    expect(c.json()).toMatchObject({ expected: '110.00', counted: '10.00', difference: '-100.00' });
    const sid = c.json().sessionId;
    expect((await call(op.cookie, 'POST', `/finance/cash-sessions/${sid}/recount`, { counted: '110.00', reason: 'Troco da abertura não foi contado' })).statusCode).toBe(403);
    const r = await call(owner.cookie, 'POST', `/finance/cash-sessions/${sid}/recount`, { counted: '110.00', reason: 'Troco da abertura não foi contado' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ previousCounted: '10.00', newCounted: '110.00', adjustment: '100.00', finalDifference: '0.00' });
    // a mesma contagem de novo não muda nada (pode corrigir de novo só com outro valor; vale a última)
    expect((await call(owner.cookie, 'POST', `/finance/cash-sessions/${sid}/recount`, { counted: '110.00', reason: 'Troco da abertura não foi contado' })).statusCode).toBe(400);
    const rep = (await call(owner.cookie, 'GET', `/pos/sessions/${sid}/report`)).json();
    expect(rep.recount).toMatchObject({ previous_counted: '10.00', new_counted: '110.00', adjustment: '100.00' });
  });
});
