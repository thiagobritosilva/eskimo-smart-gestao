import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Errors } from '../../lib/errors.js';
import { hasPermission, requirePermission } from '../../lib/http.js';
import { addDays, todaySP } from '../../lib/money.js';
import { parse } from '../../lib/validation.js';
import { profitability } from './profitability.service.js';

export async function profitabilityRoutes(app: FastifyInstance) {
  app.get('/profitability', { preHandler: requirePermission('reports.view') }, async (req) => {
    // margens e custos só para quem pode ver custo
    if (!hasPermission(req, 'products.view_cost')) throw Errors.forbidden('A rentabilidade mostra custos e margens: requer permissão para ver custo.');
    const today = todaySP();
    const q = parse(z.object({
      from: z.string().date().default(`${today.slice(0, 7)}-01`),
      to: z.string().date().default(today),
      idleDays: z.coerce.number().int().min(7).max(365).default(60),
    }), req.query);
    if (q.to > today) q.to = today;
    if (q.from > q.to) q.from = addDays(q.to, -29);
    return profitability(q.from, q.to, q.idleDays, { finance: hasPermission(req, 'finance.view') || hasPermission(req, 'dashboard.financial') });
  });
}
