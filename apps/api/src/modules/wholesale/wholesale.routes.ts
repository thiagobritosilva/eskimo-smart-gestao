import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorOf } from '../../lib/actor.js';
import { requireOwner, requirePermission } from '../../lib/http.js';
import { parse, uuidSchema } from '../../lib/validation.js';
import * as svc from './wholesale.service.js';
import * as imp from './clients.import.js';

const money = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Valor inválido.');
const qty = z.string().regex(/^\d{1,7}(\.\d{1,3})?$/, 'Quantidade inválida.');
const opt = (s: z.ZodString) => s.nullable().optional();
const client = z.object({
  name: z.string().trim().min(2).max(120),
  legalName: opt(z.string().max(120)),
  document: opt(z.string().max(20)),
  ie: opt(z.string().max(20)),
  ieIndicator: z.enum(['1', '2', '9']).nullable().optional(),
  street: opt(z.string().max(120)), streetNumber: opt(z.string().max(20)), complement: opt(z.string().max(60)),
  district: opt(z.string().max(60)), city: opt(z.string().max(60)), uf: opt(z.string().regex(/^[A-Za-z]{2}$/, 'UF inválida.')),
  cep: opt(z.string().max(10)), ibgeCode: opt(z.string().regex(/^\d{7}$/, 'Código IBGE com 7 dígitos.')),
  phone: opt(z.string().max(30)), email: z.string().trim().max(120).transform((v) => v || null).refine((v) => v === null || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v), 'E-mail inválido.').nullable().optional(), contact: opt(z.string().max(80)), notes: opt(z.string().max(500)),
  isActive: z.boolean().optional(),
});

const saleSchema = z.object({
      idempotencyKey: z.string().min(8).max(100),
      clientId: uuidSchema,
      items: z.array(z.object({ productId: uuidSchema, quantity: qty, unitPrice: money.nullable().optional() })).min(1).max(200),
      discount: money.nullable().optional(),
      stockLocationId: uuidSchema.nullable().optional(),
      delivered: z.boolean(),
      payment: z.discriminatedUnion('mode', [
        z.object({ mode: z.literal('avista'), methodCode: z.string().min(1).max(30), accountId: uuidSchema }),
        z.object({ mode: z.literal('prazo'), methodCode: z.string().min(1).max(30), installments: z.array(z.object({ dueDate: z.string().date(), amount: money })).min(1).max(24) }),
      ]),
      notes: z.string().max(500).nullable().optional(),
      freight: money.nullable().optional(),
      cartRental: z.object({
        cartId: uuidSchema, startedOn: z.string().date(), expectedReturn: z.string().date().nullable().optional(), amount: money,
        billingPeriod: z.enum(['diaria', 'semanal', 'quinzenal', 'mensal', 'avulso']).nullable().optional(),
        inNfe: z.boolean().nullable().optional(),
      }).nullable().optional(),
      emitNfe: z.boolean().nullable().optional(),
      buyerPresence: z.enum(['1', '3', '9']).nullable().optional(),
    });

export async function wholesaleRoutes(app: FastifyInstance) {
  const can = requirePermission('wholesale.manage');
  app.get('/wholesale/options', { preHandler: can }, async () => svc.wholesaleOptions());
  app.get('/wholesale/clients', { preHandler: can }, async (req) => svc.listClients(parse(z.object({ q: z.string().max(80).optional() }), req.query).q));
  // importação de clientes do sistema anterior (XML): prévia e confirmação
  app.post('/wholesale/clients/import/preview', { preHandler: can, bodyLimit: 10 * 1024 * 1024 }, async (req) =>
    imp.previewLegacyClients(parse(z.object({ xml: z.string().min(10).max(9 * 1024 * 1024) }), req.body).xml));
  app.post('/wholesale/clients/import', { preHandler: can, bodyLimit: 10 * 1024 * 1024 }, async (req) =>
    { const b = parse(z.object({ xml: z.string().min(10).max(9 * 1024 * 1024), skip: z.array(z.number().int().positive()).max(100000).default([]) }), req.body); return imp.importLegacyClients(actorOf(req), b.xml, b.skip); });
  app.post('/wholesale/clients', { preHandler: can }, async (req) => svc.saveClient(actorOf(req), null, parse(client, req.body)));
  app.put('/wholesale/clients/:id', { preHandler: can }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    return svc.saveClient(actorOf(req), id, parse(client.partial(), req.body));
  });
  app.get('/wholesale/sales', { preHandler: can }, async (req) => {
    const q = parse(z.object({ from: z.string().date().optional(), to: z.string().date().optional(), clientId: uuidSchema.optional() }), req.query);
    return svc.listWholesaleSales(q.from ?? null, q.to ?? null, q.clientId ?? null);
  });
  app.get('/wholesale/sales/:id', { preHandler: can }, async (req) => svc.getWholesaleSale(parse(z.object({ id: uuidSchema }), req.params).id));
  app.post('/wholesale/sales', { preHandler: can }, async (req) => {
    const b = parse(saleSchema, req.body);
    return svc.createWholesaleSale(actorOf(req), b);
  });
  // emitir a NF-e de uma venda que ficou sem nota (ex.: venda feita antes de ligar a emissão) — Proprietário
  app.post('/wholesale/sales/:id/emit-nfe', { preHandler: [can, requireOwner('Somente o Proprietário emite a NF-e manualmente.')] }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    return svc.emitNfeNow(actorOf(req), id);
  });
  app.post('/wholesale/sales/:id/replace', { preHandler: can }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    const { reason, sale } = parse(z.object({ reason: z.string().trim().min(5, 'Informe o motivo da alteração (mínimo 5 caracteres; com NF-e autorizada, 15).').max(240), sale: saleSchema }), req.body);
    return svc.replaceWholesaleSale(actorOf(req), id, sale, reason);
  });
  app.post('/wholesale/sales/:id/cancel', { preHandler: can }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().min(5).max(255) }), req.body);
    return svc.cancelWholesaleSale(actorOf(req), id, reason);
  });
}
