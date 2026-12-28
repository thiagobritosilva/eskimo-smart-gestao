import { inventorySheetXlsx } from './inventory-sheet.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorOf } from '../../lib/actor.js';
import { auditCtx, hasPermission, requirePermission } from '../../lib/http.js';
import { optionalDecimal, parse, uuidSchema } from '../../lib/validation.js';
import { maskCosts } from '../stock/stock.queries.js';
import { importProducts, TEMPLATE_HEADERS } from './products.import.js';
import * as svc from './products.service.js';

const text = (max: number) => z.string().trim().max(max).nullable().optional();

const digits = (n: number, msg: string) => z.string().transform((v) => v.replace(/\D/g, ''))
  .refine((v) => v === '' || v.length === n, msg).transform((v) => v || null).nullable().optional();

const productSchema = z.object({
  internalCode: z.string().trim().min(1).max(40),
  barcode: z
    .string()
    .trim()
    .regex(/^\d{6,14}$/, 'Código de barras deve ter de 6 a 14 dígitos.')
    .nullable()
    .optional()
    .or(z.literal('').transform(() => null)),
  name: z.string().trim().min(2).max(120),
  description: text(500),
  categoryId: uuidSchema.nullable().optional().or(z.literal('').transform(() => null)),
  brand: text(60),
  unitCode: z.string().regex(/^[A-Z0-9]{1,6}$/),
  packaging: text(60),
  qtyPerBox: optionalDecimal(3),
  costPrice: optionalDecimal(4),
  salePrice: optionalDecimal(2),
  minStock: optionalDecimal(3),
  maxStock: optionalDecimal(3),
  alertPercent: optionalDecimal(2).refine((v) => v == null || (Number(v) > 0 && Number(v) <= 100), 'Percentual de alerta entre 0 e 100.'),
  tracksExpiry: z.boolean().optional(),
  isActive: z.boolean().optional(),
  // fica só no estoque central (ex.: bebidas): fora do aviso "quer zerar o central?"
  centralOnly: z.boolean().optional(),
  // dados fiscais (NFC-e): só dígitos; vazio = sem informação
  ncm: digits(8, 'NCM deve ter 8 dígitos.'),
  cest: digits(7, 'CEST deve ter 7 dígitos.'),
  cfop: z.string().transform((v) => v.replace(/\D/g, '')).refine((v) => v === '' || /^[1-7]\d{3}$/.test(v), 'CFOP deve ter 4 dígitos (ex.: 5102).').transform((v) => v || null).nullable().optional(),
  taxCode: z.string().transform((v) => v.replace(/\D/g, '')).refine((v) => v === '' || /^\d{2,3}$/.test(v), 'CSOSN/CST: 2 ou 3 dígitos (ex.: 102, 500).').transform((v) => v || null).nullable().optional(),
  taxOrigin: z.number().int().min(0).max(8).nullable().optional(),
});

export async function productsRoutes(app: FastifyInstance) {
  const cost = (req: Parameters<typeof hasPermission>[0]) => hasPermission(req, 'products.view_cost');

  app.get('/units', { preHandler: requirePermission('products.view') }, async () => svc.listUnits());
  app.get('/categories', { preHandler: requirePermission('products.view') }, async () => svc.listCategories());

  app.post('/categories', { preHandler: requirePermission('products.manage') }, async (req, reply) => {
    const b = parse(z.object({ name: z.string().trim().min(2).max(60), isActive: z.boolean().default(true) }), req.body);
    reply.code(201);
    return svc.upsertCategory(null, b.name, b.isActive, auditCtx(req));
  });

  app.patch('/categories/:id', { preHandler: requirePermission('products.manage') }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    const b = parse(z.object({ name: z.string().trim().min(2).max(60), isActive: z.boolean() }), req.body);
    return svc.upsertCategory(id, b.name, b.isActive, auditCtx(req));
  });

  // planilha de inventário (contagem física) com os mesmos filtros da tela
  app.get('/products/inventory-sheet.xlsx', { preHandler: requirePermission('products.view') }, async (req, reply) => {
    const q = parse(z.object({ search: z.string().trim().max(80).optional(), categoryId: uuidSchema.optional(), status: z.enum(['ativos', 'inativos', 'todos']).default('ativos') }), req.query);
    const buf = await inventorySheetXlsx(q, cost(req), req.auth?.name ?? 'usuário');
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
    reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="inventario-estoque-${day}.xlsx"`);
    return reply.send(buf);
  });

  app.get('/products', { preHandler: requirePermission('products.view') }, async (req) => {
    const q = parse(
      z.object({
        search: z.string().trim().max(80).optional(),
        categoryId: uuidSchema.optional(),
        status: z.enum(['ativos', 'inativos', 'todos']).default('ativos'),
      }),
      req.query,
    );
    return maskCosts(await svc.listProducts(q), cost(req));
  });

  app.get('/products/import-template', { preHandler: requirePermission('products.manage') }, async (_req, reply) => {
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', 'attachment; filename="modelo-produtos.csv"');
    // Somente o cabeçalho: nenhum produto de exemplo para não misturar dados fictícios.
    return '﻿' + TEMPLATE_HEADERS.join(';') + '\r\n';
  });

  app.get('/products/:id', { preHandler: requirePermission('products.view') }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    const product = await svc.getProduct(id);
    const history = cost(req) ? await svc.getProductHistory(id) : null;
    return maskCosts({ ...product, history }, cost(req));
  });

  app.post('/products', { preHandler: requirePermission('products.manage') }, async (req, reply) => {
    const body = parse(productSchema, req.body);
    reply.code(201);
    return svc.createProduct(body, req.auth!.id, auditCtx(req));
  });

  // dados fiscais em lote (NCM, CEST, CFOP, CSOSN/CST, origem) para vários produtos de uma vez
  app.post('/products/fiscal-bulk', { preHandler: requirePermission('products.manage') }, async (req) => {
    const b = parse(z.object({ productIds: z.array(uuidSchema).min(1).max(1000) })
      .merge(productSchema.pick({ ncm: true, cest: true, cfop: true, taxCode: true, taxOrigin: true })).strict(), req.body);
    const { productIds, ...fields } = b;
    return svc.bulkFiscal(productIds, fields, req.auth!.id, auditCtx(req));
  });
  // Proprietário corrige o custo médio (ex.: XML lançado com o custo da caixa como unidade) — com motivo
  app.post('/products/:id/avg-cost', { preHandler: requirePermission('products.view_cost') }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    const b = parse(z.object({ avgCost: z.string().trim().regex(/^\d+([.,]\d{1,4})?$/, 'Custo inválido.').transform((v) => v.replace(',', '.')),
      reason: z.string().trim().min(10, 'Explique o motivo (mínimo 10 caracteres).').max(300) }).strict(), req.body);
    return svc.correctAvgCost(actorOf(req), id, b.avgCost, b.reason, auditCtx(req));
  });
  app.post('/products/box-size', { preHandler: requirePermission('products.manage') }, async (req) => {
    const b = parse(z.object({
      productIds: z.array(uuidSchema).min(1, 'Selecione ao menos um produto.').max(2000),
      qtyPerBox: z.string().regex(/^\d{1,9}(\.\d{1,3})?$/, 'Unidades por caixa inválidas.').refine((v) => Number(v) > 0, 'Unidades por caixa deve ser maior que zero.').nullable(),
    }), req.body);
    return svc.setBoxSizeBulk(b.productIds, b.qtyPerBox, req.auth!.id, auditCtx(req));
  });
  app.patch('/products/:id', { preHandler: requirePermission('products.manage') }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    const body = parse(productSchema.partial().strict(), req.body);
    if (!cost(req) && body.costPrice !== undefined) delete body.costPrice; // quem não vê custo não altera custo
    return maskCosts(await svc.updateProduct(id, body, req.auth!.id, auditCtx(req)), cost(req));
  });

  app.post(
    '/products/import',
    { preHandler: requirePermission('products.manage'), bodyLimit: 12 * 1024 * 1024 },
    async (req) => {
      const body = parse(
        z.object({
          fileName: z.string().max(200),
          base64: z.string().max(11 * 1024 * 1024),
          dryRun: z.boolean().default(true),
          updateExisting: z.boolean().default(false),
        }),
        req.body,
      );
      return importProducts(
        { name: body.fileName, base64: body.base64 },
        { dryRun: body.dryRun, updateExisting: body.updateExisting },
        req.auth!.id,
        auditCtx(req),
      );
    },
  );
}
