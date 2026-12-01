import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorOf } from '../../lib/actor.js';
import { requireOwner } from '../../lib/http.js';
import { parse, uuidSchema } from '../../lib/validation.js';
import * as svc from './costout.service.js';

export async function costOutRoutes(app: FastifyInstance) {
  const owner = requireOwner('Somente os Proprietários podem dar baixa a preço de custo.');
  app.get('/cost-outs/options', { preHandler: owner }, async () => svc.costOutOptions());
  app.get('/cost-outs', { preHandler: owner }, async (req) => {
    const q = parse(z.object({ from: z.string().date().optional(), to: z.string().date().optional(), kind: z.enum(['retirada_socio', 'brinde', 'venda_custo']).optional() }), req.query);
    return svc.listCostOuts(q.from ?? null, q.to ?? null, q.kind ?? null);
  });
  app.get('/cost-outs/:id', { preHandler: owner }, async (req) => svc.getCostOut(parse(z.object({ id: uuidSchema }), req.params).id));
  app.post('/cost-outs', { preHandler: owner }, async (req) => {
    const b = parse(z.object({
      idempotencyKey: z.string().min(8).max(100),
      // "venda a preço de custo" foi retirada das opções (registros antigos continuam no histórico)
      kind: z.enum(['retirada_socio', 'brinde'], { message: 'Escolha retirada dos sócios, degustação ou brinde/doação.' }),
      purpose: z.enum(['brinde', 'degustacao', 'doacao']).nullable().optional(),
      locationId: uuidSchema,
      items: z.array(z.object({ productId: uuidSchema, quantity: z.string().regex(/^\d{1,7}(\.\d{1,3})?$/, 'Quantidade inválida.') })).min(1).max(200),
      beneficiary: z.string().trim().max(120).nullable().optional(),
      customerDocument: z.string().max(20).nullable().optional(),
      payment: z.union([
        z.object({ destination: z.literal('caixa'), terminalId: uuidSchema, payments: z.array(z.object({ methodCode: z.string().min(1).max(30), amount: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Valor inválido.') })).min(1).max(10) }),
        z.object({ destination: z.literal('conta').optional(), methodCode: z.string().min(1).max(30), accountId: uuidSchema }),
      ]).nullable().optional(),
      notes: z.string().max(500).nullable().optional(),
    }), req.body);
    return svc.createCostOut(actorOf(req), b);
  });
  app.post('/cost-outs/:id/cancel', { preHandler: owner }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().min(5).max(255) }), req.body);
    return svc.cancelCostOut(actorOf(req), id, reason);
  });
}
