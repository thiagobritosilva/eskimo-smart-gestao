import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Correção do custo médio pelo Proprietário (entrada de caixa lançada como unidade). Dados fictícios. */
let app: FastifyInstance;
let owner: { cookie: string; id: string };
let op: { cookie: string; id: string };
let pid = '';
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  op = await asRole(app, 'FUNCIONARIO');
  const r = await call(owner.cookie, 'POST', '/products', { internalCode: `CM-${randomUUID().slice(0, 6).toUpperCase()}`, name: 'Lata Teste 473ML', unitCode: 'UN', costPrice: '7.59', salePrice: '9.99' });
  expect(r.statusCode, r.body).toBe(201);
  pid = r.json().id;
  // simula o custo médio errado vindo de uma entrada (caixa como unidade)
  await getPool().query('UPDATE products SET avg_cost = 47.63 WHERE id = $1', [pid]);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('Correção do custo médio', () => {
  it('somente o Proprietário, com motivo; histórico e auditoria registrados', async () => {
    const opR = await call(op.cookie, 'POST', `/products/${pid}/avg-cost`, { avgCost: '7.94', reason: 'Caixa de 6 lançada como unidade' });
    expect(opR.statusCode).toBe(403);
    const short = await call(owner.cookie, 'POST', `/products/${pid}/avg-cost`, { avgCost: '7.94', reason: 'erro' });
    expect(short.statusCode).toBe(400);
    const zero = await call(owner.cookie, 'POST', `/products/${pid}/avg-cost`, { avgCost: '0', reason: 'Caixa de 6 lançada como unidade' });
    expect(zero.statusCode).toBe(400);

    const ok = await call(owner.cookie, 'POST', `/products/${pid}/avg-cost`, { avgCost: '7,94', reason: 'Caixa de 6 lançada como unidade' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(Number(ok.json().avg_cost)).toBeCloseTo(7.94);

    const h = (await getPool().query(`SELECT avg_cost_before::text, avg_cost_after::text, movement_id, reason, changed_by FROM product_cost_history WHERE product_id = $1`, [pid])).rows;
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ movement_id: null, reason: 'Caixa de 6 lançada como unidade', changed_by: owner.id });
    expect(Number(h[0].avg_cost_before)).toBeCloseTo(47.63);
    const aud = (await getPool().query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'product.avg_cost_corrected' AND entity_id = $1`, [pid])).rows[0];
    expect(aud.n).toBe(1);

    // histórico continua imutável
    await expect(getPool().query('UPDATE product_cost_history SET reason = $2 WHERE product_id = $1', [pid, 'alterado depois'])).rejects.toThrow();
    // a lista passa a mostrar margem positiva
    const list = await call(owner.cookie, 'GET', `/products?search=${encodeURIComponent('Lata Teste 473ML')}`);
    expect(Number(list.json().find((p: { id: string }) => p.id === pid).margin_percent)).toBeGreaterThan(0);
  });

  it('o histórico de custo mostra a correção e quem fez', async () => {
    const r = await call(owner.cookie, 'GET', `/products/${pid}`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().history.costHistory[0]).toMatchObject({ reason: 'Caixa de 6 lançada como unidade', movement_number: null });
  });
});
