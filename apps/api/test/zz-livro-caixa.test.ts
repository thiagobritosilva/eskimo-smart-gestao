import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Livro caixa: saldo anterior, entradas, saídas, saldo acumulado, estorno e transferência. Dados FICTÍCIOS. */
let app: FastifyInstance;
let owner: { cookie: string };
const cat: Record<string, string> = {};
const tag = randomUUID().slice(0, 6);
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  for (const r of (await getPool().query('SELECT id, name FROM financial_categories')).rows) cat[r.name] = r.id;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('livro caixa', () => {
  it('lista entradas e saídas em ordem com saldo acumulado; estorno aparece; transferência só na visão da conta', async () => {
    const mk = async (name: string, kind: string, opening: string) => {
      const r = await call(owner.cookie, 'POST', '/finance/accounts', { kind, name: `${name} ${tag}`, openingDate: '2019-03-01', openingBalance: opening, allowNegative: kind === 'banco' });
      expect(r.statusCode, r.body).toBe(201);
      return r.json().id as string;
    };
    const caixa = await mk('Caixa Livro', 'caixa', '100.00');
    const banco = await mk('Banco Livro', 'banco', '0.00');
    const title = async (direction: 'pagar' | 'receber', desc: string, category: string, amount: string, when: string, accountId = caixa) => {
      const r = await call(owner.cookie, 'POST', '/finance/titles', { idempotencyKey: randomUUID(), direction, description: `${desc} ${tag}`, categoryId: cat[category], counterparty: 'Fornecedor Ficticio', document: 'NF 123', competenceDate: when.slice(0, 10), totalAmount: amount, settleNow: { accountId, occurredAt: when } });
      expect(r.statusCode, r.body).toBe(201);
    };
    await title('receber', 'Venda balcão', 'Vendas', '250.00', '2019-03-05T10:00:00-03:00');
    await title('pagar', 'Conta de água', 'Água', '80.00', '2019-03-06T09:00:00-03:00');
    await title('pagar', 'Lançado errado', 'Despesas diversas', '30.00', '2019-03-07T09:00:00-03:00');
    const tr = await call(owner.cookie, 'POST', '/finance/transfers', { kind: 'transferencia', fromAccountId: caixa, toAccountId: banco, amount: '50.00', occurredAt: '2019-03-08T15:00:00-03:00', idempotencyKey: randomUUID() });
    expect(tr.statusCode, tr.body).toBeLessThan(300);

    const pre = (await call(owner.cookie, 'GET', `/finance/cash-book?accountId=${caixa}&from=2019-03-01&to=2019-03-31`)).json();
    const wrong = pre.items.find((i: { description: string }) => i.description.includes('Lançado errado'));
    const rev = await call(owner.cookie, 'POST', `/finance/transactions/${wrong.id}/reverse`, { reason: 'lançado em duplicidade' });
    expect(rev.statusCode, rev.body).toBe(201);
    // o estorno foi feito "agora"; para o teste, olhamos o período inteiro até hoje
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());

    const b = (await call(owner.cookie, 'GET', `/finance/cash-book?accountId=${caixa}&from=2019-03-01&to=${today}`)).json();
    expect(b.openingBalance).toBe('0.00');
    const seq = b.items.map((i: { kind: string; entrada: string | null; saida: string | null; saldo: string }) => [i.kind, i.entrada ?? `-${i.saida}`, i.saldo]);
    expect(seq).toEqual([
      ['abertura', '100.00', '100.00'],
      ['liquidacao', '250.00', '350.00'],
      ['liquidacao', '-80.00', '270.00'],
      ['liquidacao', '-30.00', '240.00'],
      ['transferencia', '-50.00', '190.00'],
      ['estorno', '30.00', '220.00'],
    ]);
    expect(b).toMatchObject({ totalEntradas: '380.00', totalSaidas: '160.00', closingBalance: '220.00' });
    expect(b.items[1]).toMatchObject({ category: 'Vendas', counterparty: 'Fornecedor Ficticio', document: 'NF 123' });
    expect(b.items[3].reversed).toBe(true);
    expect(b.items[5].category).toBe('Despesas diversas');
    const bal = (await call(owner.cookie, 'GET', '/finance/accounts')).json().find((a: { id: string }) => a.id === caixa).balance;
    expect(bal).toBe('220.00');

    // período posterior: saldo anterior = saldo final do período anterior
    const later = (await call(owner.cookie, 'GET', `/finance/cash-book?accountId=${caixa}&from=2019-03-07&to=2019-03-31`)).json();
    expect(later.openingBalance).toBe('270.00');

    // consolidado: transferência interna não aparece; conta: saldo final = anterior + entradas − saídas
    const all = (await call(owner.cookie, 'GET', `/finance/cash-book?from=2019-03-01&to=2019-03-31`)).json();
    expect(all.items.some((i: { kind: string }) => i.kind === 'transferencia')).toBe(false);
    const c = (v: string) => Math.round(Number(v) * 100);
    expect(c(all.closingBalance)).toBe(c(all.openingBalance) + c(all.totalEntradas) - c(all.totalSaidas));

    // saldo negativo (conta no vermelho): saldo anterior negativo funciona
    await title('pagar', 'Fornecedor no vermelho', 'Fornecedores', '200.00', '2019-03-20T10:00:00-03:00', banco);
    const red = (await call(owner.cookie, 'GET', `/finance/cash-book?accountId=${banco}&from=2019-04-01&to=2019-04-30`)).json();
    expect(red).toMatchObject({ openingBalance: '-150.00', closingBalance: '-150.00' });
    const redMar = (await call(owner.cookie, 'GET', `/finance/cash-book?accountId=${banco}&from=2019-03-01&to=2019-03-31`)).json();
    expect(redMar.items.map((i: { saldo: string }) => i.saldo)).toEqual(['50.00', '-150.00']);

    // Excel
    const x = await call(owner.cookie, 'GET', `/finance/cash-book.xlsx?accountId=${caixa}&from=2019-03-01&to=2019-03-31`);
    expect(x.statusCode).toBe(200);
    expect(x.headers['content-disposition']).toContain('livro-caixa-2019-03-01-a-2019-03-31.xlsx');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.rawPayload as unknown as ArrayBuffer);
    const ws = wb.worksheets[0]!;
    expect(String(ws.getCell('C4').value)).toBe('SALDO ANTERIOR');
    const texts: string[] = [];
    ws.eachRow((r) => texts.push(String(r.getCell(3).value ?? '')));
    expect(texts.some((t) => t.includes('Conta de água'))).toBe(true);
    expect(texts).toContain('TOTAIS DO PERÍODO');

    // permissões e validação
    const func = await asRole(app, 'FUNCIONARIO');
    expect((await call(func.cookie, 'GET', '/finance/cash-book')).statusCode).toBe(403);
    expect((await call(owner.cookie, 'GET', '/finance/cash-book?from=2019-04-01&to=2019-03-01')).statusCode).toBe(400);
  });
});
