import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, PASSWORD, setupApp } from './helpers.js';

/** Desconto sócios no caixa: senha do sócio → itens a preço de custo. Dados fictícios. */
let app: FastifyInstance;
let owner: { cookie: string; id: string };
let op: { cookie: string; id: string };
let op2: { cookie: string; id: string };
let terminalId: string;
let terminal2: string;
let prodA: string; // preço 7,50 · custo 3,00
let prodB: string; // preço 4,00 · custo 1,25
let semCusto: string;
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const auth = (body: Record<string, unknown>, t = terminalId, cookie = op.cookie) => call(cookie, 'POST', `/pos/terminals/${t}/owner-discount`, body);
const sell = (body: Record<string, unknown>, t = terminalId, cookie = op.cookie) => call(cookie, 'POST', '/pos/sales', { terminalId: t, idempotencyKey: randomUUID(), ...body });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  op = await asRole(app, 'FUNCIONARIO');
  op2 = await asRole(app, 'FUNCIONARIO');
  const central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  const mk = async (code: string, price: string, cost: string | null) => {
    const r = await call(owner.cookie, 'POST', '/products', { internalCode: `${code}-${randomUUID().slice(0, 5).toUpperCase()}`, name: `Produto ${code}`, unitCode: 'UN', salePrice: price });
    expect(r.statusCode, r.body).toBe(201);
    if (cost) await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: r.json().id, quantity: '50', toLocationId: central, unitCost: cost }] });
    return r.json().id as string;
  };
  prodA = await mk('SOC-A', '7.50', '3.00');
  prodB = await mk('SOC-B', '4.00', '1.25');
  semCusto = await mk('SOC-SEM', '5.00', null);
  terminalId = (await call(op.cookie, 'POST', '/pos/terminals', {})).json().id;
  expect((await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '100.00' })).statusCode).toBe(201);
  terminal2 = (await call(op2.cookie, 'POST', '/pos/terminals', {})).json().id;
  expect((await call(op2.cookie, 'POST', `/pos/terminals/${terminal2}/open`, { counted: '100.00' })).statusCode).toBe(201);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('Desconto sócios no caixa', () => {
  it('lista os sócios (Proprietários) e recusa senha errada, registrando a tentativa', async () => {
    const owners = (await call(op.cookie, 'GET', '/pos/owners')).json();
    expect(owners.some((o: { id: string; name: string }) => o.id === owner.id)).toBe(true);
    expect(Object.keys(owners[0]).sort()).toEqual(['id', 'name']); // só nome, nada de e-mail/senha
    const bad = await auth({ ownerId: owner.id, password: 'senha-errada' });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.message).toMatch(/Senha do sócio incorreta/);
    const n = (await getPool().query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'pos.owner_discount_denied' AND entity_id = $1`, [owner.id])).rows[0].n;
    expect(n).toBeGreaterThanOrEqual(1);
    // quem não é sócio não autoriza
    expect((await auth({ ownerId: op2.id, password: PASSWORD })).statusCode).toBe(400);
  });

  it('senha certa: itens a preço de custo (desconto por item), uso único e só neste caixa', async () => {
    const a = await auth({ ownerId: owner.id, password: PASSWORD, productIds: [prodA] });
    expect(a.statusCode, a.body).toBe(200);
    expect(a.json()).toMatchObject({ ownerName: expect.any(String), costs: { [prodA]: '3.00' } });
    const authorizationId = a.json().authorizationId;
    // item bipado depois: custo consultado com a mesma autorização
    expect((await call(op.cookie, 'POST', `/pos/terminals/${terminalId}/owner-discount/${authorizationId}/costs`, { productIds: [prodB] })).json()).toEqual({ [prodB]: '1.25' });
    // não vale em outro caixa
    expect((await sell({ items: [{ productId: prodA, quantity: '1' }], payments: [{ methodCode: 'dinheiro', amount: '7.50' }], ownerAuthorizationId: authorizationId }, terminal2, op2.cookie)).statusCode).toBe(422);
    // não soma com outro desconto
    expect((await sell({ items: [{ productId: prodA, quantity: '1' }], discount: '1.00', discountReason: 'x', payments: [{ methodCode: 'dinheiro', amount: '7.50' }], ownerAuthorizationId: authorizationId })).statusCode).toBe(422);
    // 2 × A (15,00 → custo 6,00) + 3 × B (12,00 → custo 3,75) = 9,75
    const v = await sell({ items: [{ productId: prodA, quantity: '2' }, { productId: prodB, quantity: '3' }], payments: [{ methodCode: 'dinheiro', amount: '10.00' }], ownerAuthorizationId: authorizationId });
    expect(v.statusCode, v.body).toBe(201);
    expect(v.json()).toMatchObject({ gross_amount: '27.00', discount_amount: '17.25', net_amount: '9.75', owner_discount_name: expect.any(String) });
    expect(v.json().items.map((i: { discount_amount: string; net_amount: string }) => [i.discount_amount, i.net_amount])).toEqual([['9.00', '6.00'], ['8.25', '3.75']]);
    expect(v.json().payments[0]).toMatchObject({ amount: '9.75', change_amount: '0.25' });
    const s = (await getPool().query('SELECT owner_discount_by FROM sales WHERE id = $1', [v.json().id])).rows[0];
    expect(s.owner_discount_by).toBe(owner.id);
    // reutilizar: recusado
    const again = await sell({ items: [{ productId: prodA, quantity: '1' }], payments: [{ methodCode: 'dinheiro', amount: '7.50' }], ownerAuthorizationId: authorizationId });
    expect(again.statusCode).toBe(422);
    expect(again.json().error.message).toMatch(/já foi usada/);
    // autorização usada não pode ser alterada no banco
    await expect(getPool().query('UPDATE pos_owner_authorizations SET used_sale_id = NULL WHERE id = $1', [authorizationId])).rejects.toThrow(/imutável/);
  });

  it('item sem custo é recusado; autorização vencida é recusada', async () => {
    const a = (await auth({ ownerId: owner.id, password: PASSWORD })).json();
    const r = await sell({ items: [{ productId: semCusto, quantity: '1' }], payments: [{ methodCode: 'dinheiro', amount: '5.00' }], ownerAuthorizationId: a.authorizationId });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.message).toMatch(/sem custo/);
    const sess = (await getPool().query(`SELECT s.id FROM cash_sessions s JOIN pos_terminals t ON t.cash_account_id = s.account_id WHERE t.id = $1 AND s.status = 'aberta'`, [terminalId])).rows[0].id;
    const old = (await getPool().query(
      `INSERT INTO pos_owner_authorizations (terminal_id, session_id, owner_id, requested_by, expires_at) VALUES ($1, $2, $3, $4, now() - interval '1 minute') RETURNING id`,
      [terminalId, sess, owner.id, op.id],
    )).rows[0].id;
    const e = await sell({ items: [{ productId: prodA, quantity: '1' }], payments: [{ methodCode: 'dinheiro', amount: '7.50' }], ownerAuthorizationId: old });
    expect(e.statusCode).toBe(422);
    expect(e.json().error.message).toMatch(/expirou/);
  });
});
