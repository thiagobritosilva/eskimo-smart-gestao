import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Dados fiscais em lote. Dados fictícios. */
let app: FastifyInstance;
let owner: { cookie: string; id: string };
let op: { cookie: string; id: string };
const ids: string[] = [];
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  op = await asRole(app, 'FUNCIONARIO');
  for (const n of ['Uva', 'Limão', 'Coco']) {
    const r = await call(owner.cookie, 'POST', '/products', { internalCode: `FB-${randomUUID().slice(0, 6).toUpperCase()}`, name: `Picolé Lote ${n}`, unitCode: 'UN', salePrice: '2.00', cest: '2300100' });
    expect(r.statusCode, r.body).toBe(201);
    ids.push(r.json().id);
  }
});
afterAll(async () => { await app.close(); await closePool(); });

describe('Dados fiscais em lote', () => {
  it('aplica só os campos informados aos produtos marcados, com auditoria', async () => {
    const r = await call(owner.cookie, 'POST', '/products/fiscal-bulk', { productIds: ids.slice(0, 2), ncm: '2105.00.10', cfop: '5405', taxCode: '500', taxOrigin: 0 });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ updated: 2 });
    const rows = (await getPool().query(`SELECT id, ncm, cfop, tax_code, tax_origin, cest FROM products WHERE id = ANY($1::uuid[])`, [ids])).rows;
    const by = Object.fromEntries(rows.map((x) => [x.id, x]));
    expect(by[ids[0]!]).toMatchObject({ ncm: '21050010', cfop: '5405', tax_code: '500', tax_origin: 0, cest: '2300100' }); // CEST não informado → mantido
    expect(by[ids[2]!]).toMatchObject({ ncm: null, cfop: null });
    const aud = (await getPool().query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'product.fiscal_bulk'`)).rows[0];
    expect(aud.n).toBeGreaterThan(0);
  });

  it('valida códigos, exige algum campo e permissão de cadastro', async () => {
    expect((await call(owner.cookie, 'POST', '/products/fiscal-bulk', { productIds: ids, ncm: '123' })).statusCode).toBe(400);
    expect((await call(owner.cookie, 'POST', '/products/fiscal-bulk', { productIds: ids })).statusCode).toBe(400);
    expect((await call(owner.cookie, 'POST', '/products/fiscal-bulk', { productIds: [randomUUID()], cfop: '5102' })).statusCode).toBe(400);
    expect((await call(op.cookie, 'POST', '/products/fiscal-bulk', { productIds: ids, cfop: '5102' })).statusCode).toBe(403);
  });
});
