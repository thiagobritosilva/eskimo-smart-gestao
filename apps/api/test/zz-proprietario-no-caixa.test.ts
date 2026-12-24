import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Proprietário lança venda no caixa aberto por outro operador; gerente e outro funcionário continuam barrados. Dados FICTÍCIOS. */
let app: FastifyInstance;
let owner: { cookie: string };
let operador: { cookie: string };
let outro: { cookie: string };
let gerente: { cookie: string };
let terminalId: string;
let prod: string;
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const sale = (cookie: string, method = 'pix') => call(cookie, 'POST', '/pos/sales', {
  terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '2' }], payments: [{ methodCode: method, amount: '10.00' }],
});

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  operador = await asRole(app, 'FUNCIONARIO');
  outro = await asRole(app, 'FUNCIONARIO');
  gerente = await asRole(app, 'GERENTE');
  const central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  const p = await call(owner.cookie, 'POST', '/products', { internalCode: `PNC-${randomUUID().slice(0, 6)}`, name: 'Picolé Ficticio Dono', unitCode: 'UN', salePrice: '5.00' });
  expect(p.statusCode, p.body).toBe(201);
  prod = p.json().id;
  await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '50', toLocationId: central, unitCost: '2.00' }] });
  const t = await call(owner.cookie, 'POST', '/pos/terminals', { name: 'Caixa dono vende', locationIds: [central], openingCash: '0.00' });
  expect(t.statusCode, t.body).toBe(201);
  terminalId = t.json().id;
  expect((await call(operador.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '0.00' })).statusCode).toBe(201);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('proprietário vende no caixa aberto por outro operador', () => {
  it('proprietário lança (pix e dinheiro) no turno do operador, com auditoria; gerente e outro funcionário são barrados', async () => {
    const r = await sale(owner.cookie);
    expect(r.statusCode, r.body).toBe(201);
    const row = (await getPool().query(
      `SELECT s.cash_session_id = cs.id AS same_session, a.metadata->'ownerInOtherSession' AS info
       FROM sales s JOIN cash_sessions cs ON cs.status = 'aberta' AND cs.account_id = (SELECT cash_account_id FROM pos_terminals WHERE id = $2)
       JOIN audit_log a ON a.entity_id = s.id::text AND a.action = 'pos.sale' WHERE s.id = $1`, [r.json().saleId ?? r.json().id, terminalId],
    )).rows[0];
    expect(row.same_session).toBe(true);
    expect(row.info).toMatchObject({ openedBy: expect.any(String) });
    expect((await sale(owner.cookie, 'dinheiro')).statusCode).toBe(201);
    // a venda do próprio operador continua sem a marca
    expect((await sale(operador.cookie)).statusCode).toBe(201);

    for (const who of [gerente, outro]) {
      const x = await sale(who.cookie);
      expect(x.statusCode).toBe(422);
      expect(x.json().error.message).toMatch(/aberto por/);
    }
  });
});
