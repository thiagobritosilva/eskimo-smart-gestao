import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hasPermission, requirePermission } from '../../lib/http.js';
import { addDays, addMonths, todaySP } from '../../lib/money.js';
import { parse } from '../../lib/validation.js';
import { monthlyRanking, salesAnalysis, salesAnalysisXlsx } from './sales-analysis.service.js';

const query = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mês inválido (AAAA-MM).').optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  wholesale: z.enum(['0', '1']).optional(),
});

function period(q: z.infer<typeof query>) {
  if (q.from && q.to) return { from: q.from, to: q.to };
  const month = q.month ?? todaySP().slice(0, 7);
  const from = `${month}-01`;
  return { from, to: addDays(addMonths(from, 1), -1) };
}

export async function salesAnalysisRoutes(app: FastifyInstance) {
  const view = requirePermission('sales.view');
  app.get('/sales/analysis', { preHandler: view }, async (req) => {
    const q = parse(query, req.query);
    return salesAnalysis({ ...period(q), includeWholesale: q.wholesale === '1', showCost: hasPermission(req, 'products.view_cost') });
  });
  app.get('/sales/analysis/xlsx', { preHandler: view }, async (req, reply) => {
    const q = parse(query, req.query);
    const p = period(q);
    const buf = await salesAnalysisXlsx({ ...p, includeWholesale: q.wholesale === '1', showCost: hasPermission(req, 'products.view_cost') });
    reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="analise-vendas-${p.from}-a-${p.to}.xlsx"`);
    return reply.send(buf);
  });
  app.get('/sales/analysis/ranking', { preHandler: view }, async (req) => {
    const q = parse(query.extend({ months: z.coerce.number().int().min(2).max(12).default(6) }), req.query);
    return monthlyRanking(q.month ?? todaySP().slice(0, 7), q.months, q.wholesale === '1');
  });
}
