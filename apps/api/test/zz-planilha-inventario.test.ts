import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Planilha de inventário (Excel) com os itens da tela Produtos e saldos. Dados FICTÍCIOS. */
let app: FastifyInstance;
let owner: { cookie: string };
let func: { cookie: string };
const code = `INV-${randomUUID().slice(0, 6)}`;
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const read = async (body: Buffer) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(body as never); return wb.worksheets[0]!; };

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  func = await asRole(app, 'ESTOQUISTA');
  const central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  const p = await call(owner.cookie, 'POST', '/products', { internalCode: code, name: 'Picolé Ficticio Inventario', unitCode: 'UN', salePrice: '6.00' });
  expect(p.statusCode, p.body).toBe(201);
  await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: p.json().id, quantity: '12', toLocationId: central, unitCost: '3.00' }] });
});
afterAll(async () => { await app.close(); await closePool(); });

describe('planilha de inventário', () => {
  it('proprietário: colunas com custo/margem, contagem em branco, diferença por fórmula, totais e assinatura', async () => {
    const r = await call(owner.cookie, 'GET', `/products/inventory-sheet.xlsx?search=${code}`);
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-disposition']).toMatch(/inventario-estoque-\d{4}-\d{2}-\d{2}\.xlsx/);
    const ws = await read(r.rawPayload);
    const head = (ws.getRow(5).values as unknown[]).slice(1);
    expect(head).toEqual(['Código', 'Cód. barras', 'Produto', 'Categoria', 'Un.', 'Estoque (sistema)', 'CONTAGEM', 'Diferença', 'Preço', 'Custo médio', 'Margem', 'Valor em estoque (custo)', 'Diferença em R$ (custo)', 'Observação']);
    const row = ws.getRow(6);
    expect(row.getCell(1).value).toBe(code);
    expect(row.getCell(3).value).toBe('Picolé Ficticio Inventario');
    expect(row.getCell(6).value).toBe(12);
    expect(row.getCell(7).value).toBeNull();
    expect((row.getCell(8).value as { formula: string }).formula).toBe('IF(G6="","",G6-F6)');
    expect(row.getCell(9).value).toBe(6);
    expect(row.getCell(10).value).toBe(3);
    expect(row.getCell(11).value).toBeCloseTo(0.5);
    expect(ws.getRow(7).getCell(3).value).toBe('TOTAIS');
    expect(String(ws.getRow(9).getCell(1).value)).toMatch(/Contado por/);
  });

  it('estoquista (sem permissão de custo): planilha sem custo, margem e valores', async () => {
    const r = await call(func.cookie, 'GET', `/products/inventory-sheet.xlsx?search=${code}`);
    expect(r.statusCode).toBe(200);
    const head = ((await read(r.rawPayload)).getRow(5).values as unknown[]).slice(1);
    expect(head).not.toContain('Custo médio');
    expect(head).not.toContain('Margem');
    expect(head).toContain('CONTAGEM');
  });
});
