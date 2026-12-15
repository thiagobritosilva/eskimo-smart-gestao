import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { parseRevenueReport } from '../src/modules/finance/pdv-revenue.service.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, payload, headers: { cookie: owner.cookie } });
const c = (v: string) => Math.round(Number(v) * 100);
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

// relatório FICTÍCIO no formato do faturamento diário do PDV (caixa 001)
const day = (dd: string, n: number, v: string) => `<_001___CAIXA_TESTE_${dd}_07_2026>\n <Contagem>${n}</Contagem>\n <Vr__Total_Soma>${v}</Vr__Total_Soma>\n</_001___CAIXA_TESTE_${dd}_07_2026>`;
const report = (d03 = '99.5', total = '800.00') => `<?xml version="1.0" encoding="UTF-8" ?>
<root><fat028_1>
${day('01', 10, '100')}
${day('02', 20, '400.50')}
${day('03', 5, d03)}
${day('04', 0, '0')}
${day('06', 8, '200')}
<_001___CAIXA_TESTE_Total><Contagem>43</Contagem><Vr__Total_Soma>${total}</Vr__Total_Soma></_001___CAIXA_TESTE_Total>
<Total_Geral><Contagem>43</Contagem><Vr__Total_Soma>${total}</Vr__Total_Soma></Total_Geral>
</fat028_1></root>`;

type Blk = { from: string; faturamento: string; entradas: string; vendas: { qtd: number; ticketMedio: string | null; diasRelatorio: number; diasSemVenda: number; recebidoDeVendas: string; naoVistasNoCaixaAcumulado: string; resultadoPeloFaturamento: string }; closure: { diffs: { field: string }[] } | null };
const get = async () => (await call('GET', '/api/finance/operation?granularity=semana')).json() as { blocks: Blk[]; totals: { faturamento: string } };
const blk = (a: { blocks: Blk[] }, from: string) => a.blocks.find((b) => b.from === from)!;

beforeAll(async () => { app = await setupApp(); owner = await asRole(app, 'PROPRIETARIO'); });
afterAll(async () => { await app.close(); await closePool(); });

describe('vendas do caixa (relatório diário do PDV) na análise da operação', () => {
  it('lê o relatório e confere os totais; recusa total que não bate ou data futura', () => {
    const p = parseRevenueReport(report());
    expect(p).toMatchObject({ from: '2026-07-01', to: '2026-07-06', count: 43, cents: 80000 });
    expect(p.days[2]).toEqual({ registerCode: '001', registerName: 'CAIXA TESTE', date: '2026-07-03', count: 5, cents: 9950 });
    expect(() => parseRevenueReport(report('99.5', '801.00'))).toThrow(/não bate/);
    expect(() => parseRevenueReport(report().replace(/_06_07_2026/g, '_06_07_2099').replace(/800\.00/g, '800.00'))).toThrow(/futuro/);
    expect(() => parseRevenueReport('<root><x>1</x></root>')).toThrow(/Não encontrei/);
  });

  it('vendas entram por bloco (só a partir do início), sem somar nas entradas; reimportação e fechamento', async () => {
    expect((await call('PUT', '/api/finance/operation/start', { startDate: '2026-07-02' })).statusCode).toBe(200);
    const base = await get();
    const b0 = blk(base, '2026-07-02');

    const pv = await call('POST', '/api/finance/operation/revenue/preview', { fileName: 'fat-teste.xml', base64: b64(report()) });
    expect(pv.statusCode, pv.body).toBe(200);
    expect(pv.json().summary).toEqual({ novos: 5, iguais: 0, alterados: 0, antesDoInicio: 1 });
    const imp = await call('POST', '/api/finance/operation/revenue/import', { fileName: 'fat-teste.xml', base64: b64(report()) });
    expect(imp.statusCode, imp.body).toBe(200);
    expect(imp.json()).toMatchObject({ duplicate: false, novos: 5 });
    expect((await call('POST', '/api/finance/operation/revenue/import', { fileName: 'fat-teste.xml', base64: b64(report()) })).json().duplicate).toBe(true);

    // uma venda recebida (Pix) em 03/07 — essa sim é entrada de caixa
    const cat = (await getPool().query(`SELECT id FROM financial_categories WHERE name = 'Vendas'`)).rows[0].id;
    const acc = (await call('POST', '/api/finance/accounts', { kind: 'banco', name: `Banco Fat ${randomUUID().slice(0, 5)}`, openingBalance: '0.00', openingDate: '2026-07-01' })).json().id;
    const t = await call('POST', '/api/finance/titles', { idempotencyKey: randomUUID(), direction: 'receber', description: 'Pix vendas 03/07 (teste)', categoryId: cat, paymentMethodCode: 'pix', competenceDate: '2026-07-03', totalAmount: '300.00', settleNow: { accountId: acc, occurredAt: '2026-07-03T18:00:00-03:00' } });
    expect(t.statusCode, t.body).toBe(201);

    const now = await get();
    const b1 = blk(now, '2026-07-02'); // qui 02 a dom 05/07
    expect(c(b1.faturamento) - c(b0.faturamento)).toBe(50000); // 01/07 é antes do início: fora
    expect(b1.vendas).toMatchObject({ qtd: 25, ticketMedio: '20.00', diasRelatorio: 3, diasSemVenda: 1 });
    expect(c(b1.entradas) - c(b0.entradas)).toBe(30000);        // só o dinheiro recebido; a venda não soma de novo
    expect(c(b1.vendas.recebidoDeVendas) - c(b0.vendas.recebidoDeVendas)).toBe(30000);
    expect(c(b1.vendas.naoVistasNoCaixaAcumulado) - c(b0.vendas.naoVistasNoCaixaAcumulado)).toBe(20000);
    expect(c(blk(now, '2026-07-06').faturamento)).toBeGreaterThanOrEqual(20000);

    // fecha o bloco; depois chega o relatório corrigido de 03/07 → vale o mais recente e o fechamento acusa a diferença
    expect((await call('POST', '/api/finance/operation/close', { granularity: 'semana', from: '2026-07-02', to: '2026-07-05' })).statusCode).toBe(200);
    const pv2 = (await call('POST', '/api/finance/operation/revenue/preview', { base64: b64(report('120', '820.50')) })).json();
    expect(pv2.summary).toMatchObject({ alterados: 1, iguais: 4 });
    const imp2 = await call('POST', '/api/finance/operation/revenue/import', { fileName: 'fat-teste-2.xml', base64: b64(report('120', '820.50')) });
    expect(imp2.json()).toMatchObject({ alterados: 1, novos: 0 });
    const after = blk(await get(), '2026-07-02');
    expect(c(after.faturamento) - c(b1.faturamento)).toBe(2050);
    expect(after.closure!.diffs.map((d) => d.field)).toContain('faturamento');
    // histórico preservado: as duas importações continuam lá; linhas imutáveis
    expect((await getPool().query(`SELECT count(*)::int AS n FROM pdv_revenue_days WHERE sale_date = '2026-07-03'`)).rows[0].n).toBe(2);
    await expect(getPool().query(`UPDATE pdv_revenue_days SET amount = 1 WHERE sale_date = '2026-07-03'`)).rejects.toThrow();
    const aud = await getPool().query(`SELECT 1 FROM audit_log WHERE action = 'finance.pdv_revenue_imported'`);
    expect(aud.rowCount).toBe(2);
  });

  it('opção: vendido pelo relatório do caixa conta como dinheiro que entrou (sem contar a venda duas vezes)', async () => {
    const r0 = blk(await get(), '2026-07-02') as Blk & { aReceber: string; entradasPorCategoria: { label: string; total: string }[] };
    expect((await call('PUT', '/api/finance/operation/sales-basis', { salesBasis: 'relatorio' })).statusCode).toBe(200);
    const a = await get() as unknown as { salesBasis: string; blocks: (Blk & { aReceber: string; entradasPorCategoria: { label: string; total: string }[] })[] };
    expect(a.salesBasis).toBe('relatorio');
    const r1 = a.blocks.find((b) => b.from === '2026-07-02')!;
    // entra o vendido (520,50 do relatório) e sai o Pix de vendas já lançado (300,00), que é a mesma venda
    expect(c(r1.entradas)).toBe(c(r0.entradas) - c(r0.vendas.recebidoDeVendas) + c(r0.faturamento));
    expect(r1.entradasPorCategoria.find((x) => x.label === 'Vendas (relatório do caixa)')?.total).toBe(r1.faturamento);
    expect(c(r1.aReceber)).toBeLessThanOrEqual(c(r0.aReceber)); // vendas a receber não somam de novo
    const gerente = await asRole(app, 'GERENTE');
    expect((await app.inject({ method: 'PUT', url: '/api/finance/operation/sales-basis', payload: { salesBasis: 'recebido' }, headers: { cookie: gerente.cookie } })).statusCode).toBe(403);
    expect((await call('PUT', '/api/finance/operation/sales-basis', { salesBasis: 'recebido' })).statusCode).toBe(200);
    expect(c(blk(await get(), '2026-07-02').entradas)).toBe(c(r0.entradas));
  });
});
