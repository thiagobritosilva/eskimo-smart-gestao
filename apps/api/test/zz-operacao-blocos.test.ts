import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { blocks } from '../src/modules/finance/operation.service.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, payload, headers: { cookie: owner.cookie } });
const cat = async (name: string) => (await getPool().query('SELECT id FROM financial_categories WHERE name = $1', [name])).rows[0].id as string;
const c = (v: string) => Math.round(Number(v) * 100);

beforeAll(async () => { app = await setupApp(); owner = await asRole(app, 'PROPRIETARIO'); });
afterAll(async () => { await app.close(); await closePool(); });

describe('Entradas e saídas da operação em blocos', () => {
  it('gera blocos de semana/quinzena/mês a partir da data de início', () => {
    expect(blocks('2026-11-08', '2026-11-20', 'semana')).toEqual([
      { from: '2026-11-08', to: '2026-11-08' }, { from: '2026-11-09', to: '2026-11-15' }, { from: '2026-11-16', to: '2026-11-22' }]);
    expect(blocks('2026-11-08', '2026-12-02', 'quinzena').map((b) => b.to)).toEqual(['2026-11-15', '2026-11-30', '2026-12-15']);
    expect(blocks('2026-11-08', '2026-12-02', 'mes')).toEqual([{ from: '2026-11-08', to: '2026-11-30' }, { from: '2026-12-01', to: '2026-12-31' }]);
  });

  it('operação: receitas e dívidas separadas dos sócios; fechamento mostra o que mudou depois', async () => {
    expect((await call('PUT', '/api/finance/operation/start', { startDate: '2026-06-01' })).statusCode).toBe(200);
    const get = async () => (await call('GET', '/api/finance/operation?granularity=semana')).json();
    type Blk = { [k in 'entradas' | 'saidas' | 'aportes' | 'aPagar' | 'aReceber' | 'novasDividas' | 'posicao']: string } & { closure: { diffs: unknown[] } | null };
    const blk = (a: { blocks: { from: string }[] }, from: string) => a.blocks.find((b) => b.from === from) as unknown as Blk;
    const base = await get();
    expect(base.configured).toBe(true);
    const b1 = blk(base, '2026-06-01'); const b2 = blk(base, '2026-06-08');

    const tag = randomUUID().slice(0, 5);
    const acc = (await call('POST', '/api/finance/accounts', { kind: 'banco', name: `Banco Operacao ${tag}`, openingBalance: '0.00', openingDate: '2026-06-01' })).json().id;
    const acc2 = (await call('POST', '/api/finance/accounts', { kind: 'banco', name: `Banco Operacao B ${tag}`, openingBalance: '0.00', openingDate: '2026-06-01' })).json().id;
    const title = async (body: Record<string, unknown>) => {
      const r = await call('POST', '/api/finance/titles', { idempotencyKey: randomUUID(), ...body });
      expect(r.statusCode, r.body).toBe(201);
      return r.json().id as string;
    };
    // venda recebida por Pix em 02/06
    await title({ direction: 'receber', description: 'Vendas 02/06 (teste)', categoryId: await cat('Vendas'), paymentMethodCode: 'pix', competenceDate: '2026-06-02', totalAmount: '500.00', settleNow: { accountId: acc, occurredAt: '2026-06-02T15:00:00-03:00' } });
    // aporte de sócio: entra no fluxo da empresa (fora do DRE)
    await title({ direction: 'receber', description: 'Aporte (teste)', categoryId: await cat('Aporte de sócios'), competenceDate: '2026-06-04', totalAmount: '1000.00', settleNow: { accountId: acc, occurredAt: '2026-06-04T10:00:00-03:00' } });
    // aluguel de junho: dívida gerada em 03/06, paga em 09/06
    const rent = await title({ direction: 'pagar', description: 'Aluguel junho (teste)', categoryId: await cat('Aluguel'), competenceDate: '2026-06-03', totalAmount: '300.00', plan: { count: 1, firstDueDate: '2026-06-10' } });
    const inst = (await call('GET', `/api/finance/titles/${rent}`)).json().installments[0].id;
    expect((await call('POST', `/api/finance/installments/${inst}/settle`, { accountId: acc, occurredAt: '2026-06-09T10:00:00-03:00', principal: '300.00', idempotencyKey: randomUUID() })).statusCode).toBe(201);
    // transferência entre contas e um lançamento estornado: não contam
    expect((await call('POST', '/api/finance/transfers', { kind: 'transferencia', fromAccountId: acc, toAccountId: acc2, amount: '100.00', occurredAt: '2026-06-05T10:00:00-03:00', idempotencyKey: randomUUID() })).statusCode).toBeLessThan(300);
    const wrong = await call('POST', '/api/finance/titles', { idempotencyKey: randomUUID(), direction: 'receber', description: 'Errado (teste)', categoryId: await cat('Vendas'), competenceDate: '2026-06-05', totalAmount: '70.00', settleNow: { accountId: acc, occurredAt: '2026-06-05T11:00:00-03:00' } });
    const wt = (await getPool().query(`SELECT st.transaction_id FROM installment_settlements st JOIN financial_installments i ON i.id = st.installment_id WHERE i.title_id = $1`, [wrong.json().id])).rows[0].transaction_id;
    expect((await call('POST', `/api/finance/transactions/${wt}/reverse`, { reason: 'lançado por engano (teste)' })).statusCode).toBe(201);

    const now = await get();
    const n1 = blk(now, '2026-06-01'); const n2 = blk(now, '2026-06-08');
    expect(c(n1.entradas) - c(b1.entradas)).toBe(150000);         // venda + aporte do sócio (aporte entra no fluxo)
    expect(c(n1.aportes) - c(b1.aportes)).toBe(100000);           // e aparece destacado
    expect(c(n1.saidas) - c(b1.saidas)).toBe(0);                  // transferência não é saída
    expect(c(n1.aPagar) - c(b1.aPagar)).toBe(30000);              // dívida gerada e em aberto no fim do bloco
    expect(c(n1.novasDividas) - c(b1.novasDividas)).toBe(30000);
    expect(c(n2.saidas) - c(b2.saidas)).toBe(30000);              // paga na semana seguinte
    expect(c(n2.aPagar) - c(b2.aPagar)).toBe(0);
    // o estorno do recebimento reabre a conta a receber de 70,00 (a venda não some; só o dinheiro)
    expect(c(n1.aReceber) - c(b1.aReceber)).toBe(7000);
    expect(c(n1.posicao) - c(b1.posicao)).toBe(150000 - 30000 + 7000);

    // fechar o bloco 01–07/06; lançamento atrasado no período aparece como diferença
    const close = await call('POST', '/api/finance/operation/close', { granularity: 'semana', from: '2026-06-01', to: '2026-06-07' });
    expect(close.statusCode, close.body).toBe(200);
    expect((await call('POST', '/api/finance/operation/close', { granularity: 'semana', from: '2026-06-01', to: '2026-06-07' })).statusCode).toBe(409);
    await title({ direction: 'receber', description: 'Venda atrasada (teste)', categoryId: await cat('Vendas'), competenceDate: '2026-06-06', totalAmount: '40.00', settleNow: { accountId: acc, occurredAt: '2026-06-06T12:00:00-03:00' } });
    const after = blk(await get(), '2026-06-01');
    expect(after.closure!.diffs).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'entradas' })]));
    expect((await call('POST', '/api/finance/operation/close', { granularity: 'semana', from: '2026-06-01', to: '2026-06-07' })).statusCode).toBe(400);
    expect((await call('POST', '/api/finance/operation/close', { granularity: 'semana', from: '2026-06-01', to: '2026-06-07', notes: 'venda lançada com atraso' })).statusCode).toBe(200);
    expect(blk(await get(), '2026-06-01').closure!.diffs).toEqual([]);
    await expect(getPool().query('UPDATE finance_block_closures SET notes = $1', ['x'])).rejects.toThrow();
    // bloco em andamento não fecha
    expect((await call('POST', '/api/finance/operation/close', { granularity: 'semana', from: now.blocks[0].from, to: now.blocks[0].to })).statusCode).toBe(422);
  });
});
