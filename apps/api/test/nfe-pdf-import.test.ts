import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { nameKey, nameSimilarity } from '../src/modules/purchases/nfe.import.js';
import { asRole, setupApp } from './helpers.js';

/** Entrada de mercadoria pelo PDF (DANFE) da NF-e — arquivos FICTÍCIOS gerados por test/fixtures/gerar-danfe-ficticio.cjs. */
let app: FastifyInstance;
let owner: { cookie: string; id: string };
const pdf = (name: string) => readFileSync(join(__dirname, 'fixtures', `danfe-ficticio-${name}.pdf`)).toString('base64');
const KEY = '53261211444777000161550010000012341123456782';
const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie: owner.cookie } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
});
afterAll(async () => { await app.close(); await closePool(); });

describe('entrada de mercadoria pelo PDF (DANFE) da NF-e', () => {
  it('prévia do DANFE clássico: chave, emitente, totais, duplicatas e itens (descrição em 2 linhas, GTIN impresso)', async () => {
    const r = await post('/purchases/nfe/preview', { pdf: pdf('classico') });
    expect(r.statusCode, r.body).toBe(200);
    const p = r.json();
    expect(p).toMatchObject({
      source: 'pdf', accessKey: KEY, number: '1234', series: '1', authorized: true, protocol: '153260000999999',
      supplier: { document: '11444777000161', name: 'DISTRIBUIDORA FICTICIA DE GELADOS LTDA', city: 'Brasília', state: 'DF' },
      totals: { products: '286.50', freight: '10.00', discount: '5.00', invoice: '291.50' },
      payable: { source: 'duplicatas', installments: [{ dueDate: '2026-12-25', amount: '150.00' }, { dueDate: '2027-01-09', amount: '141.50' }] },
    });
    expect(p.lines).toHaveLength(2);
    expect(p.lines[0]).toMatchObject({ supplierCode: 'F-101', description: 'PICOLE FICTICIO DE MORANGO CAIXA COM 24 UNIDADES', gtin: '7899990312452', ncm: '21050010', unit: 'CX', quantity: '3.000', unitPrice: '48.5000', total: '145.50' });
    expect(p.lines[1]).toMatchObject({ supplierCode: 'F-202', gtin: null, unit: 'UN', quantity: '6.000', total: '141.00', action: 'criar_sem_gtin' });
    expect(p.warnings.join(' ')).toMatch(/lida do PDF \(DANFE\)/);
  });

  it('prévia do DANFE com IBS/CBS (sem coluna de código, NCM e unidade entre colchetes)', async () => {
    const r = await post('/purchases/nfe/preview', { pdf: pdf('ibs') });
    expect(r.statusCode, r.body).toBe(200);
    const p = r.json();
    expect(p.lines.map((l: { description: string; unit: string; quantity: string; total: string; ncm: string }) => [l.description, l.unit, l.quantity, l.total, l.ncm])).toEqual([
      ['PICOLE FICTICIO DE MORANGO CAIXA COM 24 UNIDADES', 'CX', '3.000', '145.50', '21050010'],
      ['POTE FICTICIO DE CHOCOLATE 2L', 'UN', '6.000', '141.00', '21050010'],
    ]);
  });

  it('DANFE de várias folhas (totais só na última), código na descrição, NCM com cClassTrib e item impresso já com desconto', async () => {
    const r = await post('/purchases/nfe/preview', { pdf: pdf('fabrica') });
    expect(r.statusCode, r.body).toBe(200);
    const p = r.json();
    expect(p).toMatchObject({
      source: 'pdf', protocol: '153260000999999', authorized: true,
      totals: { products: '286.50', discount: '28.65', freight: '0.00', invoice: '257.85' },
      payable: { source: 'a_vista', installments: [{ dueDate: '2026-12-10', amount: '257.85' }] },
    });
    expect(p.lines.map((l: Record<string, string>) => [l.supplierCode, l.description, l.ncm, l.unit, l.quantity, l.unitPrice, l.total, l.discount])).toEqual([
      ['F-101', 'PICOLE FICTICIO DE MORANGO CAIXA COM 24 UNIDADES', '21050010', 'CX', '3.000', '48.5000', '145.50', '14.55'],
      ['F-202', 'POTE FICTICIO DE CHOCOLATE 2L', '21050010', 'UN', '6.000', '23.5000', '141.00', '14.10'],
    ]);
    expect(p.warnings.join(' ')).toMatch(/já com o desconto/);
    expect(p.warnings.join(' ')).not.toMatch(/≠/);
  });

  it('recusa PDF de homologação, soma divergente e arquivo que não é PDF; não aceita XML e PDF juntos', async () => {
    const h = await post('/purchases/nfe/preview', { pdf: pdf('homologacao') });
    expect(h.statusCode, h.body).toBe(200);
    expect(h.json().authorized).toBe(false);
    expect(h.json().warnings.join(' ')).toMatch(/HOMOLOGAÇÃO/);
    const hc = await post('/purchases/nfe/commit', { pdf: pdf('homologacao'), lines: [], payable: { generate: true } });
    expect(hc.statusCode).toBe(422);
    const d = await post('/purchases/nfe/preview', { pdf: pdf('divergente') });
    expect(d.statusCode).toBe(400);
    expect(d.json().error.message).toMatch(/não bate com o valor total dos produtos/);
    const n = await post('/purchases/nfe/preview', { pdf: Buffer.from('isto não é um pdf '.repeat(10)).toString('base64') });
    expect(n.statusCode).toBe(400);
    expect(n.json().error.message).toMatch(/não é um PDF/);
    expect((await post('/purchases/nfe/preview', { pdf: pdf('classico'), xml: '<x>'.repeat(30) })).statusCode).toBe(400);
  });

  it('importa: fornecedor, produtos, estoque, conta a pagar (2 parcelas) e auditoria com a origem PDF; reenvio não duplica', async () => {
    const c = await post('/purchases/nfe/commit', { pdf: pdf('classico'), lines: [{ line: 1, factor: 24 }], payable: { generate: true } });
    expect(c.statusCode, c.body).toBe(201);
    const r = c.json();
    expect(r).toMatchObject({ duplicate: false, supplier: { name: expect.stringMatching(/./) }, productsCreated: 2 });
    const rec = (await getPool().query('SELECT invoice_key, invoice_number, invoice_amount::text, notes FROM purchase_receipts WHERE id = $1', [r.receiptId])).rows[0];
    expect(rec).toMatchObject({ invoice_key: KEY, invoice_number: '1234', invoice_amount: '291.50' });
    expect(rec.notes).toMatch(/PDF \(DANFE\).*protocolo 153260000999999/);
    const inst = (await getPool().query('SELECT amount::text, due_date::text FROM financial_installments WHERE title_id = $1 ORDER BY number', [r.titleId])).rows;
    expect(inst).toEqual([{ amount: '150.00', due_date: '2026-12-25' }, { amount: '141.50', due_date: '2027-01-09' }]);
    const box = (await getPool().query(`SELECT p.qty_per_box::text, coalesce(sum(b.quantity), 0)::text AS q FROM products p LEFT JOIN stock_balances b ON b.product_id = p.id WHERE p.barcode = '7899990312452' GROUP BY p.id`)).rows[0];
    expect(box).toMatchObject({ q: '72.000' }); // 3 caixas × 24
    const a = (await getPool().query(`SELECT metadata FROM audit_log WHERE action = 'purchase.nfe_imported' AND entity_id = $1`, [r.receiptId])).rows[0];
    expect(a.metadata).toMatchObject({ source: 'pdf', protocol: '153260000999999', accessKey: KEY });
    const again = await post('/purchases/nfe/commit', { pdf: pdf('classico'), lines: [], payable: { generate: true } });
    expect(again.json()).toMatchObject({ duplicate: true, receiptId: r.receiptId });
    expect((await post('/purchases/nfe/preview', { pdf: pdf('ibs') })).json().alreadyImported).toMatchObject({ receiptNumber: r.receiptNumber });
  });

  it('reconhece produto já cadastrado pelo nome quando a nota não traz GTIN nem código conhecido', async () => {
    expect(nameKey('Picolé Fruta Uva UN')).toBe(nameKey('PICOLE FRUTA UVA'));
    expect(nameSimilarity('POTE SORVETE 2L - TRUFA', 'POTE SORVETE 1L - TRUFA')).toBe(0); // tamanho diferente = outro produto
    expect(nameSimilarity('POTE SORVETE 2L - CROCANTE', 'Pote Sorvete 2L Brigadeiro')).toBe(0); // sabor diferente = outro produto
    expect(nameSimilarity('PICOLE MEX. MORANGO C LEITE COND', 'Picolé Mexicano Morango com Leite Condensado')).toBe(1); // abreviações
    // simula a 1ª nota de outro fornecedor: sem códigos do fornecedor salvos
    const sup = (await getPool().query(`SELECT id FROM suppliers WHERE document = '11444777000161'`)).rows[0];
    await getPool().query('DELETE FROM supplier_product_codes WHERE supplier_id = $1', [sup.id]);
    await getPool().query(`UPDATE products SET name = 'Pote Fictício Sorvete de Chocolate 2L' WHERE name = 'POTE FICTICIO DE CHOCOLATE 2L'`);
    const p = (await post('/purchases/nfe/preview', { pdf: pdf('fabrica') })).json();
    expect(p.lines[0]).toMatchObject({ action: 'existente', match: { by: 'nome', product: { name: 'PICOLE FICTICIO DE MORANGO CAIXA COM 24 UNIDADES' } } });
    expect(p.lines[1]).toMatchObject({ action: 'existente', match: { by: 'nome_semelhante', product: { name: 'Pote Fictício Sorvete de Chocolate 2L' } } });
    expect(p.lines[1].warnings.join(' ')).toMatch(/nome parecido/);
  });
});
