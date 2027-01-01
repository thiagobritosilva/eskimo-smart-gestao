import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorOf } from '../../lib/actor.js';
import { requireAuth, requirePermission } from '../../lib/http.js';
import { getPool } from '../../db/pool.js';
import { Errors } from '../../lib/errors.js';
import { parse, uuidSchema } from '../../lib/validation.js';
import * as svc from './pos.service.js';
import { OWNER_ROLE } from '../auth/permissions.js';
import { searchPosClients } from './clients.js';
import * as orders from './orders.service.js';
import * as exchange from './exchange.service.js';
import { availableCarts } from '../stock/carts.service.js';

const money = z.union([z.string(), z.number()]).transform((v) => String(v).trim()).refine((v) => /^\d{1,10}(\.\d{1,2})?$/.test(v), 'Valor inválido.');
const idParams = z.object({ id: uuidSchema });

export async function posRoutes(app: FastifyInstance) {
  const operate = requirePermission('pos.operate');
  const manage = requirePermission('pos.manage');

  app.get('/pos/terminals', { preHandler: operate }, async () => svc.listTerminals());
  app.post('/pos/terminals', { preHandler: operate }, async (req, reply) => { // operador cadastra com o padrão (ver serviço)
    const b = parse(z.object({
      code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,12}$/, 'Código do caixa: 2 a 12 letras/números (ex.: CX01).').nullable().optional(),
      name: z.string().trim().min(2).max(60).nullable().optional(),
      locationIds: z.array(uuidSchema).min(1).max(40).nullable().optional(),
      cashAccountId: uuidSchema.nullable().optional(),
      openingCash: money.nullable().optional(),
    }), req.body);
    reply.code(201);
    return svc.createTerminal(actorOf(req), b);
  });
  app.patch('/pos/terminals/:id', { preHandler: manage }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ name: z.string().trim().min(2).max(60).optional(), locationIds: z.array(uuidSchema).min(1).max(40).optional(), isActive: z.boolean().optional() }), req.body);
    return svc.updateTerminal(actorOf(req), id, b);
  });
  // totais do turno: só o próprio operador ou a gerência/financeiro
  const seesAll = (a: { permissions: string[] }) => a.permissions.includes('pos.manage') || a.permissions.includes('finance.view');
  app.get('/pos/terminals/:id/state', { preHandler: operate }, async (req) => {
    const actor = actorOf(req);
    const st = await svc.terminalState(parse(idParams, req.params).id);
    if (st.session && st.session.opened_by !== actor.userId && !seesAll(actor)) return { ...st, summary: null };
    return st;
  });
  app.get('/pos/terminals/:id/sales', { preHandler: operate }, async (req) => {
    const actor = actorOf(req);
    const { id } = parse(idParams, req.params);
    const st = await svc.terminalState(id);
    if (st.session && st.session.opened_by !== actor.userId && !seesAll(actor)) return [];
    return svc.listSessionSales(id);
  });
  app.post('/pos/terminals/:id/open', { preHandler: operate }, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ counted: money }), req.body);
    reply.code(201);
    return svc.openSession(actorOf(req), id, b.counted);
  });
  // venda feita na maquininha depois do fechamento: entra no caixa daquele dia (financeiro/Proprietário — verificado no serviço)
  app.post('/pos/sessions/:id/late-sale', { preHandler: requireAuth() }, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({
      soldAt: z.string().datetime({ offset: true }), reason: z.string().trim().min(3, 'Informe o motivo.').max(300),
      items: z.array(z.object({ productId: uuidSchema, quantity: z.string().regex(/^\d{1,9}(\.\d{1,3})?$/) })).min(1).max(200),
      payments: z.array(z.object({ methodCode: z.string().min(2).max(30), amount: money })).min(1).max(5),
      discount: money.nullable().optional(), discountReason: z.string().trim().max(200).nullable().optional(),
      idempotencyKey: z.string().min(8).max(100),
    }), req.body);
    const t = (await getPool().query<{ id: string }>('SELECT t.id FROM pos_terminals t JOIN cash_sessions s ON s.account_id = t.cash_account_id WHERE s.id = $1', [id])).rows[0];
    if (!t) throw Errors.notFound('Sessão de caixa da frente de caixa não encontrada.');
    const r = await svc.createSale(actorOf(req), { terminalId: t.id, idempotencyKey: b.idempotencyKey, items: b.items, payments: b.payments, discount: b.discount, discountReason: b.discountReason, late: { sessionId: id, soldAt: b.soldAt, reason: b.reason } });
    reply.code(r.duplicate ? 200 : 201);
    return r;
  });
  // relatório do caixa: o operador vê os do próprio caixa; quem tem financeiro vê todos
  app.get('/pos/sessions/:id/report', { preHandler: requireAuth() }, async (req) => {
    const { id } = parse(idParams, req.params);
    const actor = actorOf(req);
    const r = await svc.sessionReport(id);
    const own = (await getPool().query('SELECT 1 FROM cash_sessions WHERE id = $1 AND opened_by = $2', [id, actor.userId])).rowCount;
    if (!own && !actor.permissions.includes('finance.view') && !actor.permissions.includes('pos.manage')) throw Errors.forbidden();
    return r;
  });
  app.get('/pos/params', { preHandler: operate }, async () => svc.getPosParams());
  app.put('/pos/params', { preHandler: requireAuth() }, async (req) => svc.setPosParams(actorOf(req), parse(z.object({ cashFund: money }), req.body)));
  app.post('/pos/terminals/:id/cancel-opening', { preHandler: operate }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ reason: z.string().trim().min(3, 'Informe o motivo.').max(300) }), req.body);
    return svc.cancelOpening(actorOf(req), id, b.reason);
  });
  app.post('/pos/terminals/:id/delete', { preHandler: manage }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ reason: z.string().trim().min(3, 'Informe o motivo.').max(300) }), req.body);
    return svc.deleteTerminal(actorOf(req), id, b.reason);
  });
  app.post('/pos/terminals/:id/close', { preHandler: operate }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({
      counted: money, notes: z.string().trim().max(300).nullable().optional(),
      denominations: z.array(z.object({ value: money, qty: z.number().int().min(0).max(100000) })).max(20).nullable().optional(),
      // vendas feitas no outro sistema durante o turno (fase de implantação)
      external: z.object({
        cash: money.nullable().optional(), debit: money.nullable().optional(), credit: money.nullable().optional(),
        pix: money.nullable().optional(), other: money.nullable().optional(),
        salesCount: z.number().int().min(0).max(100000).nullable().optional(), notes: z.string().trim().max(300).nullable().optional(),
      }).nullable().optional(),
      // comentário do caixa numa forma de pagamento (os totais vêm do sistema; o caixa não altera)
      methodNotes: z.array(z.object({ methodCode: z.string().regex(/^[a-z_]+$/), note: z.string().trim().max(500) })).max(20).nullable().optional(),
    }), req.body);
    return svc.closeSession(actorOf(req), id, b.counted, b.notes ?? null, b.denominations ?? null, b.external ?? null, b.methodNotes ?? null);
  });
  // conferência do fechamento: totais por forma preenchidos pelo sistema (quem abriu, gerente ou proprietário)
  app.get('/pos/terminals/:id/closing-check', { preHandler: operate }, async (req) => {
    const actor = actorOf(req);
    const { id } = parse(idParams, req.params);
    const st = await svc.terminalState(id);
    if (st.session && st.session.opened_by !== actor.userId && !seesAll(actor)) throw Errors.forbidden('Somente quem abriu o caixa, o gerente ou o proprietário conferem este fechamento.');
    return svc.closingCheck(id);
  });

  app.get('/pos/products/lookup', { preHandler: operate }, async (req) => {
    const { code } = parse(z.object({ code: z.string().trim().min(1).max(40) }), req.query);
    return svc.lookupProduct(code);
  });
  app.get('/pos/products/search', { preHandler: operate }, async (req) => {
    const { q } = parse(z.object({ q: z.string().trim().min(2).max(60) }), req.query);
    return svc.searchProducts(q);
  });

  // ----- desconto sócios: senha do sócio no caixa → itens a preço de custo (autorização de uso único, 15 min)
  app.get('/pos/owners', { preHandler: operate }, async () => svc.listOwnersForDiscount());
  app.post('/pos/terminals/:id/owner-discount', { preHandler: operate, config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ ownerId: uuidSchema, password: z.string().min(1, 'Digite a senha do sócio.').max(200), productIds: z.array(uuidSchema).max(300).default([]) }), req.body);
    return svc.authorizeOwnerDiscount(actorOf(req), id, b, req.ip ?? null);
  });
  app.post('/pos/terminals/:id/owner-discount/:authId/costs', { preHandler: operate }, async (req) => {
    const { id, authId } = parse(z.object({ id: uuidSchema, authId: uuidSchema }), req.params);
    const b = parse(z.object({ productIds: z.array(uuidSchema).min(1).max(300) }), req.body);
    return svc.ownerDiscountCosts(actorOf(req), id, authId, b.productIds);
  });

  app.post('/pos/terminals/:id/owner-discount/:authId/tasting', { preHandler: operate }, async (req) => {
    const { id, authId } = parse(z.object({ id: uuidSchema, authId: uuidSchema }), req.params);
    const b = parse(z.object({ items: z.array(z.object({ productId: uuidSchema, quantity: z.string().regex(/^\d{1,9}(\.\d{1,3})?$/, 'Quantidade inválida.') })).min(1).max(300), notes: z.string().max(300).nullable().optional() }), req.body);
    return svc.ownerTasting(actorOf(req), id, authId, b);
  });

  // carrinhos livres no período (o caixa aluga o carrinho junto com a venda)
  // clientes já cadastrados (PF/PJ) para o operador do caixa escolher: venda, pedido e aluguel de carrinho
  app.get('/pos/clients', { preHandler: operate }, async (req) => searchPosClients(parse(z.object({ q: z.string().max(80).default('') }), req.query).q));
  app.get('/pos/carts/availability', { preHandler: operate }, async (req) => {
    const q = parse(z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).refine((x) => x.from <= x.to, 'Período inválido.'), req.query);
    return availableCarts(q.from, q.to);
  });

  app.post('/pos/sales', { preHandler: operate }, async (req, reply) => {
    const b = parse(z.object({
      terminalId: uuidSchema,
      idempotencyKey: z.string().min(8).max(100),
      items: z.array(z.object({ productId: uuidSchema, quantity: z.string().regex(/^\d{1,9}(\.\d{1,3})?$/, 'Quantidade inválida.') })).min(1).max(300),
      discount: money.nullable().optional(),
      discountReason: z.string().trim().max(200).nullable().optional(),
      // pagamento interno "troca" não vem da tela: o crédito é calculado pelo sistema a partir da devolução
      payments: z.array(z.object({ methodCode: z.string().regex(/^[a-z_]+$/).refine((v) => v !== 'troca', 'Forma de pagamento inválida.'), amount: money })).max(10),
      customerName: z.string().trim().min(2).max(120).nullable().optional(),
      customerPhone: z.string().trim().max(30).nullable().optional(),
      customerDocument: z.string().transform((v) => v.replace(/\D/g, '')).refine((v) => v === '' || /^(\d{11}|\d{14})$/.test(v), 'CPF (11) ou CNPJ (14 dígitos).').transform((v) => v || null).nullable().optional(),
      ownerAuthorizationId: uuidSchema.nullable().optional(),
      orderId: uuidSchema.nullable().optional(),
      fiscalDeferred: z.boolean().nullable().optional(),
      exchange: z.object({
        originalSaleId: uuidSchema,
        returns: z.array(z.object({ productId: uuidSchema, quantity: z.string().regex(/^\d{1,9}(\.\d{1,3})?$/, 'Quantidade inválida.') })).min(1).max(100),
        reason: z.string().trim().min(3, 'Informe o motivo da troca.').max(300),
      }).nullable().optional(),
      cartRental: z.object({
        cartId: uuidSchema,
        startedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida.'),
        expectedReturn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida.').nullable().optional(),
        amount: money,
        freight: money.nullable().optional(),
        delivered: z.boolean().nullable().optional(),
        methodCode: z.string().regex(/^[a-z_]+$/).nullable().optional(),
        // restante do aluguel/frete a receber depois (ex.: 50% hoje no Pix e 50% no dia da entrega)
        remaining: z.array(z.object({
          dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida.'),
          amount: money,
          methodCode: z.string().regex(/^[a-z_]+$/).nullable().optional(),
        })).max(12).nullable().optional(),
        renterPhone: z.string().trim().max(30).nullable().optional(),
        renterRg: z.string().trim().max(30).nullable().optional(),
        renterAddress: z.string().trim().max(300).nullable().optional(),
        // cadastro completo do locatário vindo da tela Carrinhos (completa só campos vazios em Clientes)
        clientDetails: z.object({
          tradeName: z.string().trim().max(120).nullable().optional(),
          legalName: z.string().trim().max(120).nullable().optional(),
          email: z.string().trim().max(120).nullable().optional(),
          cep: z.string().trim().max(10).nullable().optional(),
          street: z.string().trim().max(120).nullable().optional(),
          streetNumber: z.string().trim().max(20).nullable().optional(),
          complement: z.string().trim().max(60).nullable().optional(),
          district: z.string().trim().max(60).nullable().optional(),
          city: z.string().trim().max(60).nullable().optional(),
          uf: z.string().trim().max(2).nullable().optional(),
          ieIndicator: z.enum(['1', '2', '9']).nullable().optional(),
          ie: z.string().trim().max(20).nullable().optional(),
        }).nullable().optional(),
      }).nullable().optional(),
    }), req.body);
    const r = await svc.createSale(actorOf(req), b);
    reply.code(r.duplicate ? 200 : 201);
    return r;
  });
  // pedido (pré-venda): separa a mercadoria; vira venda no caixa quando o cliente aprovar
  app.post('/pos/orders', { preHandler: operate }, async (req, reply) => {
    const b = parse(z.object({
      terminalId: uuidSchema,
      idempotencyKey: z.string().min(8).max(100),
      items: z.array(z.object({ productId: uuidSchema, quantity: z.string().regex(/^\d{1,9}(\.\d{1,3})?$/, 'Quantidade inválida.') })).min(1).max(300),
      customerName: z.string().trim().min(2, 'Nome do cliente: ao menos 2 letras.').max(120).nullable().optional(),
      customerDocument: z.string().transform((v) => v.replace(/\D/g, '')).refine((v) => v === '' || /^(\d{11}|\d{14})$/.test(v), 'CPF (11) ou CNPJ (14 dígitos).').transform((v) => v || null).nullable().optional(),
      customerPhone: z.string().trim().max(30).nullable().optional(),
      notes: z.string().trim().max(500).nullable().optional(),
      expectedPaymentDate: z.string().date().nullable().optional(),
    }), req.body);
    const r = await orders.createOrder(actorOf(req), b);
    reply.code(r.duplicate ? 200 : 201);
    return r;
  });
  app.get('/pos/orders', { preHandler: operate }, async (req) =>
    orders.listOrders(parse(z.object({ status: z.enum(['aberto', 'vendido', 'cancelado', 'todos']).default('aberto') }), req.query).status));
  app.post('/pos/sales/:id/emit-nfce', { preHandler: operate }, async (req) => svc.emitDeferredNfce(actorOf(req), parse(idParams, req.params).id));
  app.get('/pos/orders/:id', { preHandler: operate }, async (req) => orders.getOrder(parse(idParams, req.params).id));
  app.post('/pos/orders/:id/cancel', { preHandler: operate }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ reason: z.string().trim().min(3, 'Informe o motivo.').max(300) }), req.body);
    return orders.cancelOrder(actorOf(req), id, b.reason);
  });
  app.get('/pos/sales/:id', { preHandler: operate }, async (req) => svc.getSaleReceipt(parse(idParams, req.params).id));
  // troca depois do pagamento: o que ainda pode ser devolvido da venda; busca da venda pelo número do recibo
  app.get('/pos/sales/:id/returnable', { preHandler: operate }, async (req) => exchange.returnableItems(parse(idParams, req.params).id));
  app.get('/pos/sales-lookup', { preHandler: operate }, async (req) => {
    const { number } = parse(z.object({ number: z.string().trim().regex(/^\d{1,12}$/, 'Informe o número da venda (só dígitos).') }), req.query);
    const r = (await getPool().query<{ id: string }>(`SELECT id FROM sales WHERE document_model = 'CAIXA' AND document_number = $1 ORDER BY sold_at DESC LIMIT 1`, [number])).rows[0];
    if (!r) throw Errors.notFound(`Venda do caixa nº ${number} não encontrada.`);
    return exchange.returnableItems(r.id);
  });
  app.post('/pos/sales/:id/cancel', { preHandler: operate }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ reason: z.string().trim().min(3, 'Informe o motivo do cancelamento.').max(300),
      ownerId: uuidSchema.optional(), ownerPassword: z.string().min(1).max(200).optional() }), req.body);
    const actor = actorOf(req);
    // operador (ex.: Estoquista): o Proprietário digita a própria senha no caixa dele
    const who = actor.roleCode !== OWNER_ROLE && b.ownerId && b.ownerPassword
      ? await svc.ownerActorByPassword(actor, b.ownerId, b.ownerPassword, `cancelar venda do caixa`) : actor;
    return svc.cancelSale(who, id, b.reason);
  });

  // comentário do caixa na venda (ex.: "registrei débito, passou crédito") — operador da sessão, financeiro ou gerente
  app.post('/pos/sales/:id/notes', { preHandler: requireAuth() }, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ note: z.string().trim().min(3, 'Escreva o comentário.').max(500) }), req.body);
    reply.code(201);
    return svc.addSaleNote(actorOf(req), id, b.note);
  });
  // correção da forma de pagamento (somente financeiro/Proprietário — verificado no serviço)
  app.post('/pos/sales/:id/payment-correction', { preHandler: requireAuth() }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({
      paymentId: uuidSchema, toMethod: z.string().regex(/^[a-z_]+$/),
      reason: z.string().trim().min(3, 'Informe o motivo.').max(300), noteId: uuidSchema.nullable().optional(),
    }), req.body);
    return svc.correctSalePayment(actorOf(req), id, b);
  });
  app.get('/pos/sale-notes', { preHandler: requirePermission('finance.view') }, async () => svc.listOpenSaleNotes());
  app.get('/pos/method-notes', { preHandler: requirePermission('finance.view') }, async () => svc.listOpenMethodNotes());
  app.post('/pos/method-notes/:id/resolve', { preHandler: requireAuth() }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ resolution: z.string().trim().min(3, 'Informe a resolução.').max(300) }), req.body);
    return svc.resolveMethodNote(actorOf(req), id, b.resolution);
  });
  app.post('/pos/sale-notes/:id/resolve', { preHandler: requireAuth() }, async (req) => {
    const { id } = parse(idParams, req.params);
    const b = parse(z.object({ resolution: z.string().trim().min(3, 'Informe a resolução.').max(300) }), req.body);
    return svc.resolveSaleNote(actorOf(req), id, b.resolution);
  });
}
