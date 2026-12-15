import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorOf } from '../../lib/actor.js';
import { Errors } from '../../lib/errors.js';
import { requirePermission } from '../../lib/http.js';
import { parse, uuidSchema } from '../../lib/validation.js';
import * as svc from './bank-statement.service.js';
import * as op from './operation.service.js';
import * as rev from './pdv-revenue.service.js';
import * as reality from './reality.service.js';

const money = z.union([z.string(), z.number()]).transform((v) => String(v).trim())
  .refine((v) => /^\d{1,12}(\.\d{1,2})?$/.test(v), 'Valor monetário inválido.');
const optMoney = z.union([money, z.null(), z.literal('').transform(() => null)]).optional();
const idParams = z.object({ id: uuidSchema });
const fileBody = z.object({
  accountId: uuidSchema,
  fileName: z.string().trim().max(200).nullable().optional(),
  /** conteúdo do arquivo em base64 (o extrato Bradesco é XML UTF-8; OFX pode vir em Latin-1) */
  base64: z.string().min(10).max(14 * 1024 * 1024),
});

function decodeFile(b64: string): string {
  const buf = Buffer.from(b64, 'base64');
  const utf8 = buf.toString('utf8');
  // OFX antigo (SGML) costuma vir em Windows-1252: se o UTF-8 tiver caracteres inválidos, lê como Latin-1
  return utf8.includes('�') ? buf.toString('latin1') : utf8;
}

export async function bankStatementRoutes(app: FastifyInstance) {
  const view = requirePermission('finance.view');
  const reconcile = requirePermission('finance.reconcile');
  const manage = requirePermission('finance.manage');

  app.post('/finance/bank-statements/preview', { preHandler: reconcile, bodyLimit: 20 * 1024 * 1024 }, async (req) => {
    const b = parse(fileBody, req.body);
    return svc.previewImport(b.accountId, decodeFile(b.base64));
  });
  app.post('/finance/bank-statements/import', { preHandler: reconcile, bodyLimit: 20 * 1024 * 1024 }, async (req) => {
    const b = parse(fileBody, req.body);
    return svc.importStatement(actorOf(req), { accountId: b.accountId, fileName: b.fileName ?? null, content: decodeFile(b.base64) });
  });
  app.get('/finance/bank-statements/imports', { preHandler: view }, async (req) => {
    const q = parse(z.object({ accountId: uuidSchema.optional() }), req.query);
    return svc.listImports(q.accountId ?? null);
  });
  app.get('/finance/bank-statements/lines', { preHandler: view }, async (req) => {
    const q = parse(z.object({ accountId: uuidSchema, from: z.string().date(), to: z.string().date() }), req.query);
    if (q.from > q.to) throw Errors.badRequest('Período inválido.');
    return svc.listLines(q.accountId, q.from, q.to);
  });
  app.post('/finance/bank-statements/auto-match', { preHandler: reconcile }, async (req) => {
    const b = parse(z.object({ accountId: uuidSchema }), req.body);
    return svc.autoMatch(actorOf(req), b.accountId);
  });
  app.get('/finance/bank-statements/lines/:id/candidates', { preHandler: view }, async (req) => {
    const { id } = parse(idParams, req.params);
    return svc.lineCandidates(id);
  });
  app.post('/finance/bank-statements/lines/:id/launch', { preHandler: manage }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ categoryId: uuidSchema, description: z.string().trim().max(200).nullable().optional(), partnerId: uuidSchema.nullable().optional() }), req.body);
    return svc.launchLine(actorOf(req), id, b);
  });
  app.post('/finance/bank-statements/launch-many', { preHandler: manage }, async (req) => {
    const b = parse(z.object({ lineIds: z.array(uuidSchema).min(1).max(500), categoryId: uuidSchema }), req.body);
    return svc.launchMany(actorOf(req), b.lineIds, b.categoryId);
  });
  app.post('/finance/bank-statements/lines/:id/settle', { preHandler: manage }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ installmentId: uuidSchema, fee: optMoney, interest: optMoney, discount: optMoney }), req.body);
    return svc.settleWithLine(actorOf(req), id, b);
  });
  app.post('/finance/bank-statements/lines/:id/transfer', { preHandler: manage }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ otherAccountId: uuidSchema }), req.body);
    return svc.transferWithLine(actorOf(req), id, b);
  });
  app.post('/finance/bank-statements/lines/:id/match', { preHandler: reconcile }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ transactionId: uuidSchema }), req.body);
    return svc.matchLine(actorOf(req), id, b.transactionId);
  });
  app.post('/finance/bank-statements/lines/:id/unlink', { preHandler: reconcile }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ reason: z.string().trim().min(3, 'Informe o motivo.').max(300) }), req.body);
    return svc.unlinkLine(actorOf(req), id, b.reason);
  });
  app.get('/finance/bank-statements/rules', { preHandler: view }, async () => svc.listRules());
  app.put('/finance/bank-statements/rules', { preHandler: reconcile }, async (req) => {
    const b = parse(z.object({
      match: z.string().trim().min(3).max(80), groupCode: z.string().max(40),
      label: z.string().trim().max(80).nullable().optional(), categoryId: uuidSchema.nullable().optional(),
    }), req.body);
    return svc.saveRule(actorOf(req), b);
  });
  app.delete('/finance/bank-statements/rules/:id', { preHandler: reconcile }, async (req) => {
    const { id } = parse(idParams, req.params);
    return svc.deleteRule(actorOf(req), id);
  });

  // Entradas e saídas da operação, em blocos (desde a data em que a empresa foi assumida)
  const gran = z.enum(['semana', 'quinzena', 'mes']);
  app.get('/finance/operation', { preHandler: view }, async (req) => {
    const q = parse(z.object({ granularity: gran.default('semana') }), req.query);
    return op.analysis(q.granularity);
  });
  app.put('/finance/operation/start', { preHandler: manage }, async (req) => {
    const b = parse(z.object({ startDate: z.string().date() }), req.body);
    return op.setStart(actorOf(req), b.startDate);
  });
  app.put('/finance/operation/sales-basis', { preHandler: manage }, async (req) => {
    const b = parse(z.object({ salesBasis: z.enum(['recebido', 'relatorio']) }), req.body);
    return op.setSalesBasis(actorOf(req), b.salesBasis);
  });
  // Conferência com o saldo real (Proprietário)
  app.get('/finance/operation/reality', { preHandler: view }, async () => reality.listRealityChecks());
  app.get('/finance/operation/reality/form', { preHandler: view }, async (req) => {
    const q = parse(z.object({ date: z.string().date() }), req.query);
    return reality.realityForm(q.date);
  });
  const money = z.string().trim().regex(/^-?\d{1,12}(\.\d{1,2})?$/, 'Valor inválido.');
  app.post('/finance/operation/reality', { preHandler: manage }, async (req) => {
    const b = parse(z.object({
      date: z.string().date(),
      accounts: z.array(z.object({ accountId: uuidSchema, real: money })).max(50),
      extras: z.array(z.object({ label: z.string().trim().min(2).max(80), amount: money })).max(10).default([]),
      receivable: money.default('0'), debts: money.default('0'),
      notes: z.string().trim().max(500).nullable().optional(),
    }), req.body);
    return reality.saveRealityCheck(actorOf(req), b);
  });
  // Faturamento diário do caixa (relatório do PDV) — base de vendas da análise
  const revBody = z.object({ fileName: z.string().trim().max(200).nullable().optional(), base64: z.string().min(10).max(5 * 1024 * 1024) });
  app.post('/finance/operation/revenue/preview', { preHandler: manage, bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const b = parse(revBody, req.body);
    return rev.previewRevenue(decodeFile(b.base64));
  });
  app.post('/finance/operation/revenue/import', { preHandler: manage, bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const b = parse(revBody, req.body);
    return rev.importRevenue(actorOf(req), { fileName: b.fileName ?? null, content: decodeFile(b.base64) });
  });
  app.get('/finance/operation/revenue/imports', { preHandler: view }, async () => rev.listRevenueImports());
  app.post('/finance/operation/close', { preHandler: manage }, async (req) => {
    const b = parse(z.object({ granularity: gran, from: z.string().date(), to: z.string().date(), notes: z.string().trim().max(300).nullable().optional() }), req.body);
    return op.closeBlock(actorOf(req), b);
  });
}
