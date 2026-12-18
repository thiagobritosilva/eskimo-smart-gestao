import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

// NFC-e FICTÍCIAS (leiaute 4.00) — CNPJ e produtos de teste; abril/2026 para não cruzar com outros testes.
const CNPJ = '11222333000181';
let seq = 7000;
function nfce(items: { code: string; ean?: string; desc: string; qty: string; price: string }[], when: string, tPag = '03', cStat = '100') {
  const number = ++seq;
  const key = `532604${CNPJ}65001${String(number).padStart(9, '0')}1${String(number).padStart(8, '0')}0`;
  let total = 0;
  const det = items.map((it, i) => {
    const v = Math.round(Number(it.qty) * Number(it.price) * 100) / 100; total += v;
    return `<det nItem="${i + 1}"><prod><cProd>${it.code}</cProd><cEAN>${it.ean ?? 'SEM GTIN'}</cEAN><xProd>${it.desc}</xProd><NCM>21050010</NCM><CFOP>5102</CFOP>
      <uCom>UN</uCom><qCom>${it.qty}</qCom><vUnCom>${it.price}</vUnCom><vProd>${v.toFixed(2)}</vProd></prod></det>`;
  }).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?><nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><NFe><infNFe Id="NFe${key}" versao="4.00">
    <ide><cUF>53</cUF><mod>65</mod><serie>1</serie><nNF>${number}</nNF><dhEmi>${when}</dhEmi><tpAmb>1</tpAmb></ide><emit><CNPJ>${CNPJ}</CNPJ><xNome>LOJA TESTE</xNome></emit>${det}
    <total><ICMSTot><vProd>${total.toFixed(2)}</vProd><vDesc>0.00</vDesc><vFrete>0.00</vFrete><vSeg>0.00</vSeg><vOutro>0.00</vOutro><vNF>${total.toFixed(2)}</vNF></ICMSTot></total>
    <pag><detPag><tPag>${tPag}</tPag><vPag>${total.toFixed(2)}</vPag></detPag></pag></infNFe></NFe>
    <protNFe versao="4.00"><infProt><tpAmb>1</tpAmb><chNFe>${key}</chNFe><cStat>${cStat}</cStat><xMotivo>x</xMotivo></infProt></protNFe></nfeProc>`;
  return { key, name: `${key}-nfe.xml`, content: xml };
}

let app: FastifyInstance;
let owner: { cookie: string };
let func: { cookie: string };
let P = '';
const call = (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, payload, headers: { cookie } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  func = await asRole(app, 'FUNCIONARIO');
  await call(owner.cookie, 'PUT', '/api/settings/company.profile', { tradeName: 'Loja Teste', legalName: 'Empresa Ficticia Ltda', document: CNPJ, city: 'Brasília' });
  await getPool().query(`UPDATE pdv_connectors SET is_enabled = true WHERE provider = 'websempre' AND mode = 'arquivo_nfce'`);
  const p = await call(owner.cookie, 'POST', '/api/products', { internalCode: `AV-${randomUUID().slice(0, 6)}`, name: 'Picolé análise teste', unitCode: 'UN', barcode: '7890000000017', salePrice: '2.00' });
  P = p.json().id;
  // custo vigente em abril (nota de entrada da época): 0,80; depois o custo subiu para 1,50 (entrada de hoje)
  const loc = (await getPool().query(`SELECT id FROM locations WHERE kind = 'freezer' ORDER BY code LIMIT 1`)).rows[0].id;
  await call(owner.cookie, 'POST', '/api/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: P, quantity: '100', toLocationId: loc, unitCost: '1.50' }] });
  const uid = (await getPool().query(`SELECT id FROM users ORDER BY created_at LIMIT 1`)).rows[0].id;
  await getPool().query(`INSERT INTO product_cost_history (product_id, avg_cost_before, avg_cost_after, qty_before, qty_after, occurred_at, reason, changed_by)
    VALUES ($1, NULL, 0.80, 0, 500, '2026-03-20T12:00:00-03:00', 'Custo da nota de entrada de março (teste)', $2)`, [P, uid]);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('vendas antigas das NFC-e e análise de vendas', () => {
  it('importa como histórico: sem baixa de estoque, sem conta a receber; nota cancelada (101) entra cancelada', async () => {
    const stockBefore = (await getPool().query(`SELECT sum(quantity)::text q FROM stock_balances WHERE product_id = $1`, [P])).rows[0].q;
    const files = [
      nfce([{ code: 'A1', ean: '7890000000017', desc: 'PICOLE ANALISE', qty: '3.0000', price: '2.00' }, { code: 'Z9', desc: 'PICOLE SEM CADASTRO', qty: '1.0000', price: '3.50' }], '2026-04-05T15:10:00-03:00'), // domingo 15h
      nfce([{ code: 'A1', ean: '7890000000017', desc: 'PICOLE ANALISE', qty: '2.0000', price: '2.00' }], '2026-04-05T15:40:00-03:00', '17'),
      nfce([{ code: 'A1', ean: '7890000000017', desc: 'PICOLE ANALISE', qty: '1.0000', price: '2.00' }], '2026-04-08T10:05:00-03:00', '01'), // quarta 10h
      nfce([{ code: 'A1', ean: '7890000000017', desc: 'PICOLE ANALISE', qty: '9.0000', price: '2.00' }], '2026-04-08T11:00:00-03:00', '03', '101'), // cancelada
    ];
    expect((await call(func.cookie, 'POST', '/api/pdv/import/nfce', { files, historical: true })).statusCode).toBe(403);
    const r = await call(owner.cookie, 'POST', '/api/pdv/import/nfce', { files, historical: true });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().results.map((x: { result: string }) => x.result)).toEqual(['criada', 'criada', 'criada', 'cancelada']);
    const rows = (await getPool().query(`SELECT status, stock_status, historical FROM sales WHERE external_id = ANY($1) ORDER BY document_number`, [files.map((f) => f.key)])).rows;
    expect(rows).toEqual([
      { status: 'concluida', stock_status: 'nao_aplicavel', historical: true },
      { status: 'concluida', stock_status: 'nao_aplicavel', historical: true },
      { status: 'concluida', stock_status: 'nao_aplicavel', historical: true },
      { status: 'cancelada', stock_status: 'nao_aplicavel', historical: true },
    ]);
    expect((await getPool().query(`SELECT sum(quantity)::text q FROM stock_balances WHERE product_id = $1`, [P])).rows[0].q).toBe(stockBefore);
    // a consolidação diária não gera "a receber" de venda antiga
    const prev = (await call(owner.cookie, 'GET', '/api/pdv/consolidation')).json();
    expect(prev.filter((g: { sale_date: string }) => g.sale_date.startsWith('2026-04'))).toEqual([]);
    // reenviar o pacote não duplica nada
    const again = await call(owner.cookie, 'POST', '/api/pdv/import/nfce', { files, historical: true });
    expect(again.json().results.every((x: { result: string }) => x.result === 'duplicada')).toBe(true);
  });

  it('análise do mês: produtos, lucro pelo custo da nota da época, dias da semana, horários e cobertura', async () => {
    const r = await call(owner.cookie, 'GET', '/api/sales/analysis?month=2026-04');
    expect(r.statusCode, r.body).toBe(200);
    const a = r.json();
    expect(a.period).toEqual({ from: '2026-04-01', to: '2026-04-30', days: 30 });
    expect(a.totals).toMatchObject({ revenue: '15.50', sales: 3, ticket: '5.17', items: '7', cancelled: 1, cancelledAmount: '18.00', historicalSales: 3 });
    expect(a.previous).toMatchObject({ from: '2026-03-01', to: '2026-03-31' });
    const p = a.products.find((x: { productId: string }) => x.productId === P);
    // 6 un. × R$ 2,00 = 12,00; custo da época 0,80 (não o 1,50 de hoje) → custo 4,80, lucro 7,20, margem 60%
    expect(p).toMatchObject({ qty: '6', revenue: '12.00', sales: 3, avgPrice: '2.00', unitCost: '0.8000', cost: '4.80', profit: '7.20', unitProfit: '1.20', margin: 60, costSource: 'nota' });
    const semCad = a.products.find((x: { code: string }) => x.code === 'Z9');
    expect(semCad).toMatchObject({ linked: false, profit: null, costSource: 'sem_vinculo', revenue: '3.50' });
    expect(a.unlinked).toEqual({ products: 1, qty: '1', revenue: '3.50' });
    expect(a.totals.profit).toBe('7.20');
    expect(a.products[0].productId).toBe(P); // mais vendido primeiro
    const dom = a.weekdays.find((w: { name: string }) => w.name === 'domingo');
    expect(dom).toMatchObject({ days: 4, sales: 2, revenue: '13.50', avgRevenue: '3.38' }); // abril/2026 tem 4 domingos
    expect(a.hours.find((h: { hour: number }) => h.hour === 15)).toMatchObject({ sales: 2, revenue: '13.50' });
    expect(a.heatmap[0].hours[15]).toMatchObject({ sales: 2, avgSales: 0.5 });
    expect(a.days.find((d: { date: string }) => d.date === '2026-04-08')).toMatchObject({ weekday: 'quarta', sales: 1, revenue: '2.00' });
    expect(a.payments.map((x: { amount: string }) => x.amount).sort()).toEqual(['9.50', '2.00', '4.00'].sort());
    expect(a.coverage).toBeNull(); // sem relatório do caixa importado para abril

    // quem não vê custo não recebe custo/lucro
    const g = await asRole(app, 'GERENTE');
    const ag = (await call(g.cookie, 'GET', '/api/sales/analysis?month=2026-04')).json();
    const canCost = (await getPool().query(`SELECT 1 FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id WHERE r.code = 'GERENTE' AND p.code = 'products.view_cost'`)).rowCount;
    if (!canCost) expect(ag.products[0].profit).toBeUndefined();

    const rk = (await call(owner.cookie, 'GET', '/api/sales/analysis/ranking?month=2026-04&months=3')).json();
    expect(rk.months).toEqual(['2026-02', '2026-03', '2026-04']);
    expect(rk.products[0]).toMatchObject({ name: 'Picolé análise teste', total: 6 });
    expect(rk.products[0].months[2]).toEqual({ month: '2026-04', qty: 6, position: 1 });

    const x = await call(owner.cookie, 'GET', '/api/sales/analysis/xlsx?month=2026-04');
    expect(x.statusCode).toBe(200);
    expect(x.headers['content-disposition']).toContain('analise-vendas-2026-04-01-a-2026-04-30.xlsx');
    expect((await call(func.cookie, 'GET', '/api/sales/analysis?month=2026-04')).statusCode).toBe(403);
  });
});
