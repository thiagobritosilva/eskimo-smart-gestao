import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: Record<string, unknown>, cookie = owner.cookie) =>
  app.inject({ method, url, payload, headers: { cookie } });
const c = (v: string) => Math.round(Number(v) * 100);

beforeAll(async () => { app = await setupApp(); owner = await asRole(app, 'PROPRIETARIO'); });
afterAll(async () => { await app.close(); await closePool(); });

describe('conferência com o saldo real', () => {
  it('compara o real com o sistema na data, por conta e na posição; guarda fotografia imutável', async () => {
    expect((await call('PUT', '/api/finance/operation/start', { startDate: '2026-08-01' })).statusCode).toBe(200);
    const cat = async (n: string) => (await getPool().query('SELECT id FROM financial_categories WHERE name = $1', [n])).rows[0].id as string;
    const acc = (await call('POST', '/api/finance/accounts', { kind: 'banco', name: `Banco Real ${randomUUID().slice(0, 5)}`, openingBalance: '0.00', openingDate: '2026-08-01' })).json().id;
    const title = async (b: Record<string, unknown>) => {
      const r = await call('POST', '/api/finance/titles', { idempotencyKey: randomUUID(), ...b });
      expect(r.statusCode, r.body).toBe(201);
    };
    await title({ direction: 'receber', description: 'Vendas (teste real)', categoryId: await cat('Vendas'), paymentMethodCode: 'pix', competenceDate: '2026-08-10', totalAmount: '1000.00', settleNow: { accountId: acc, occurredAt: '2026-08-10T12:00:00-03:00' } });
    // lançamento DEPOIS da data da conferência: não pode entrar na comparação
    await title({ direction: 'receber', description: 'Vendas depois (teste real)', categoryId: await cat('Vendas'), paymentMethodCode: 'pix', competenceDate: '2026-08-25', totalAmount: '400.00', settleNow: { accountId: acc, occurredAt: '2026-08-25T12:00:00-03:00' } });

    const form = await call('GET', '/api/finance/operation/reality/form?date=2026-08-20');
    expect(form.statusCode, form.body).toBe(200);
    expect(form.json().accounts.find((a: { id: string }) => a.id === acc).system).toBe('1000.00');

    const before = (await call('GET', '/api/finance/operation?granularity=mes')).json();
    const r = await call('POST', '/api/finance/operation/reality', {
      date: '2026-08-20', accounts: [{ accountId: acc, real: '700.00' }], extras: [{ label: 'Dinheiro na gaveta', amount: '50.00' }],
      receivable: '0', debts: '100.00', notes: 'teste',
    });
    expect(r.statusCode, r.body).toBe(200);
    const s = r.json();
    expect(s.accounts[0]).toMatchObject({ real: '700.00', system: '1000.00', diff: '-300.00' });
    expect(s).toMatchObject({ realBalances: '750.00', realPosition: '650.00' });
    expect(c(s.diffPosition)).toBe(c(s.realPosition) - c(s.system.posicao));
    // a posição do sistema é calculada NA DATA: a venda de 25/08 não entra
    const until = before.blocks.find((b: { from: string }) => b.from === '2026-08-01');
    expect(c(s.system.posicao)).toBe(c(until.posicao) - 40000);

    // nada foi lançado; lista e imutabilidade
    expect((await call('GET', '/api/finance/operation?granularity=mes')).json().totals.posicao).toBe(before.totals.posicao);
    const list = (await call('GET', '/api/finance/operation/reality')).json();
    expect(list[0]).toMatchObject({ check_date: '2026-08-20', notes: 'teste' });
    await expect(getPool().query(`UPDATE finance_reality_checks SET notes = 'x'`)).rejects.toThrow();
    expect((await getPool().query(`SELECT 1 FROM audit_log WHERE action = 'finance.reality_check'`)).rowCount).toBe(1);

    // validações
    expect((await call('POST', '/api/finance/operation/reality', { date: '2099-01-01', accounts: [{ accountId: acc, real: '1.00' }] })).statusCode).toBe(400);
    expect((await call('POST', '/api/finance/operation/reality', { date: '2026-07-01', accounts: [{ accountId: acc, real: '1.00' }] })).statusCode).toBe(400);
    expect((await call('POST', '/api/finance/operation/reality', { date: '2026-08-20', accounts: [] })).statusCode).toBe(400);
    expect((await call('POST', '/api/finance/operation/reality', { date: '2026-08-20', accounts: [{ accountId: acc, real: '-5.50' }] })).json().accounts[0].real).toBe('-5.50');
    const gerente = await asRole(app, 'GERENTE');
    expect((await call('POST', '/api/finance/operation/reality', { date: '2026-08-20', accounts: [{ accountId: acc, real: '1.00' }] }, gerente.cookie)).statusCode).toBe(403);
  });
});
