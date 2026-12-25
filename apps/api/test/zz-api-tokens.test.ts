import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Tokens de API de leitura externa: proprietário e limitado. Dados FICTÍCIOS. */
let app: FastifyInstance;
let owner: { cookie: string };
let gerente: { cookie: string };
const code = `TOK-${randomUUID().slice(0, 6)}`;
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const bearer = (token: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { authorization: `Bearer ${token}` } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  gerente = await asRole(app, 'GERENTE');
  const p = await call(owner.cookie, 'POST', '/products', { internalCode: code, name: 'Picolé Ficticio Token', unitCode: 'UN', salePrice: '5.00', costPrice: '2.00' });
  expect(p.statusCode, p.body).toBe(201);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('tokens de API (leitura externa)', () => {
  it('proprietário cria token de proprietário: lê tudo (com custo), mas não grava; valor guardado só como hash', async () => {
    const c = await call(owner.cookie, 'POST', '/api-tokens', { name: 'Planilha ficticia', scope: 'proprietario', expiresInDays: 90 });
    expect(c.statusCode, c.body).toBe(201);
    const { token, id } = c.json();
    expect(token).toMatch(/^esk_[A-Za-z0-9_-]{40}$/);
    const row = (await getPool().query('SELECT token_hash, token_prefix FROM api_tokens WHERE id = $1', [id])).rows[0];
    expect(row.token_hash.toString('utf8')).not.toContain(token);
    expect(token.startsWith(row.token_prefix)).toBe(true);

    const list = await bearer(token, 'GET', `/products?search=${code}`);
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()[0]).toMatchObject({ internal_code: code, cost_price: '2.0000' });
    expect((await bearer(token, 'GET', '/token-info')).json()).toMatchObject({ token: { scope: 'proprietario' }, readOnly: true });

    const w = await bearer(token, 'POST', '/products', { internalCode: `X-${code}`, name: 'Nao pode', unitCode: 'UN', salePrice: '1.00' });
    expect(w.statusCode).toBe(403);
    expect(w.json().error.message).toMatch(/somente leitura/);
    for (const blocked of ['/settings', '/api-tokens', '/auth/me', '/users', '/ai/status']) {
      expect((await bearer(token, 'GET', blocked)).statusCode, blocked).toBe(403);
    }
    const listed = (await call(owner.cookie, 'GET', '/api-tokens')).json().tokens.find((t: { id: string }) => t.id === id);
    expect(listed).toMatchObject({ use_count: expect.any(Number), active: true });
    expect(listed.token).toBeUndefined();
    expect(JSON.stringify(listed)).not.toContain(token);
  });

  it('token limitado: só as áreas escolhidas, sem custo; revogação e validade invalidam', async () => {
    const c = await call(owner.cookie, 'POST', '/api-tokens', { name: 'Painel ficticio', scope: 'limitado', permissions: ['products.view', 'stock.view'], expiresInDays: null });
    expect(c.statusCode, c.body).toBe(201);
    const { token, id } = c.json();
    const p = await bearer(token, 'GET', `/products?search=${code}`);
    expect(p.statusCode).toBe(200);
    expect(p.json()[0].cost_price ?? null).toBeNull();
    expect(p.json()[0].avg_cost ?? null).toBeNull();
    expect((await bearer(token, 'GET', '/finance/accounts')).statusCode).toBe(403);
    expect((await bearer(token, 'GET', '/audit')).statusCode).toBe(403);

    // escrita, permissão inexistente e não-proprietário
    expect((await call(owner.cookie, 'POST', '/api-tokens', { name: 'Ruim', scope: 'limitado', permissions: ['stock.adjust'], expiresInDays: 30 })).statusCode).toBe(400);
    expect((await call(gerente.cookie, 'POST', '/api-tokens', { name: 'Gerente', scope: 'limitado', permissions: ['products.view'], expiresInDays: 30 })).statusCode).toBe(403);
    expect((await bearer(token, 'GET', '/api-tokens')).statusCode).toBe(403);

    expect((await call(owner.cookie, 'POST', `/api-tokens/${id}/revoke`, { reason: 'teste de revogação' })).statusCode).toBe(200);
    const r = await bearer(token, 'GET', `/products?search=${code}`);
    expect(r.statusCode).toBe(401);

    const e = (await call(owner.cookie, 'POST', '/api-tokens', { name: 'Expira', scope: 'limitado', permissions: ['products.view'], expiresInDays: 1 })).json();
    await getPool().query(`UPDATE api_tokens SET expires_at = now() - interval '1 minute' WHERE id = $1`, [e.id]);
    expect((await bearer(e.token, 'GET', '/products')).statusCode).toBe(401);
    expect((await bearer('esk_inexistente', 'GET', '/products')).statusCode).toBe(401);
    const audit = (await getPool().query(`SELECT count(*)::int AS n FROM audit_log WHERE entity = 'api_token' AND entity_id = $1`, [id])).rows[0].n;
    expect(audit).toBe(2);
  });
});
