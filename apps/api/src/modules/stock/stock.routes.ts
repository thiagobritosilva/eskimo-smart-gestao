import { Errors } from '../../lib/errors.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool, withTransaction } from '../../db/pool.js';
import { actorOf } from '../../lib/actor.js';
import { auditCtx, hasPermission, requirePermission } from '../../lib/http.js';
import { decimalSchema, optionalDecimal, parse, uuidSchema } from '../../lib/validation.js';
import * as carts from './carts.service.js';
import * as freezers from './freezers.service.js';
import { centralPending, setCentralOnly, setQuantity, zeroCentral, zeroCentralIn } from './correction.service.js';
import * as inventory from './inventory.service.js';
import * as pdvInventory from './pdv-inventory.import.js';
import * as q from './stock.queries.js';
import * as reorder from './reorder.js';
import * as centralMain from './central-main.service.js';
import { createMovement, MOVEMENT_TYPES, reverseMovement, TYPE_RULES } from './stock.service.js';
import { searchPosClients } from '../pos/clients.js';

const idParams = z.object({ id: uuidSchema });
const dateStr = z.string().date();

const lineSchema = z.object({
  productId: uuidSchema,
  quantity: decimalSchema(3, 'Quantidade inválida.'),
  fromLocationId: uuidSchema.nullable().optional(),
  toLocationId: uuidSchema.nullable().optional(),
  unitCost: optionalDecimal(4),
  expiryDate: dateStr.nullable().optional(),
  lotCode: z.string().trim().max(40).nullable().optional(),
  lotId: uuidSchema.nullable().optional(),
});

export async function stockRoutes(app: FastifyInstance) {
  // Relatório de reposição: inventário de todos os produtos + alerta de compra (picolé < 300, sorvete < 10 — ajustáveis)
  app.get('/stock/reorder', { preHandler: requirePermission('stock.view') }, async (req) => {
    const r = await reorder.reorderReport();
    if (!hasPermission(req, 'products.view_cost')) r.rows = r.rows.map((x) => ({ ...x, last_unit_price: null, reference_cost: null }));
    return r;
  });
  app.get('/stock/reorder/xlsx', { preHandler: requirePermission('stock.view') }, async (_req, reply) => {
    const buf = await reorder.reorderXlsx();
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
    reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="reposicao-estoque-${day}.xlsx"`);
    return reply.send(buf);
  });
  app.put('/stock/reorder/settings', { preHandler: requirePermission('stock.view') }, async (req) => {
    const b = parse(z.object({
      picole: z.number().int().min(0).max(100000), sorvete: z.number().int().min(0).max(100000), nearPercent: z.number().int().min(0).max(200),
    }), req.body);
    return reorder.saveSettings(actorOf(req), b);
  });

  const cost = (req: Parameters<typeof hasPermission>[0]) => hasPermission(req, 'products.view_cost');

  app.get('/stock/movement-types', { preHandler: requirePermission('stock.view') }, async () =>
    MOVEMENT_TYPES.map((t) => ({ code: t, ...TYPE_RULES[t] })),
  );

  // ----- Localizações / freezers -----
  app.get('/locations', { preHandler: requirePermission('stock.view') }, async (req) =>
    q.maskCosts(await q.listLocationsSummary(getPool()), cost(req)),
  );

  app.patch('/freezers/:id', { preHandler: requirePermission('freezers.manage') }, async (req) => {
    const { id } = parse(idParams, req.params);
    const body = parse(
      z.object({
        physicalLocation: z.string().trim().max(120).nullable().optional(),
        capacityLiters: optionalDecimal(1),
        status: z.enum(['operando', 'manutencao', 'inativo']).optional(),
        notes: z.string().trim().max(500).nullable().optional(),
      }).strict(),
      req.body,
    );
    return freezers.updateFreezer(id, body, auditCtx(req));
  });

  app.post('/freezers', { preHandler: requirePermission('freezers.manage') }, async (req, reply) => {
    const body = parse(
      z.object({
        ownership: z.enum(['eskimo', 'proprio']),
        physicalLocation: z.string().trim().max(120).nullable().optional(),
        capacityLiters: optionalDecimal(1),
        notes: z.string().trim().max(500).nullable().optional(),
      }),
      req.body,
    );
    reply.code(201);
    return freezers.createFreezer(body.ownership, body, auditCtx(req));
  });

  // ----- Carga inicial a partir do PDF de inventário do PDV -----
  const pdvInvPerm = requirePermission('products.manage', 'stock.adjust');
  app.post('/stock/pdv-inventory/preview', { preHandler: pdvInvPerm, bodyLimit: 16 * 1024 * 1024 }, async (req) => {
    const b = parse(z.object({ fileName: z.string().max(200), base64: z.string().max(15 * 1024 * 1024) }), req.body);
    return pdvInventory.previewPdvInventory({ name: b.fileName, base64: b.base64 });
  });
  app.post('/stock/pdv-inventory/import', { preHandler: pdvInvPerm, bodyLimit: 4 * 1024 * 1024 }, async (req) => {
    const b = parse(
      z.object({
        number: z.string().regex(/^[A-Z0-9-]{1,30}$/),
        date: dateStr,
        locationId: uuidSchema,
        items: z.array(z.object({
          code: z.string().regex(/^\d{1,12}$/),
          description: z.string().trim().min(2).max(120),
          unit: z.string().max(6),
          quantity: decimalSchema(3, 'Quantidade inválida.'),
          unitCost: z.string().regex(/^\d{1,10}(\.\d{1,4})?$/, 'Custo inválido.'),
          category: z.string().trim().max(60).nullable(),
          salePrice: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/, 'Preço inválido.').nullable().optional(),
          gtin: z.string().regex(/^\d{8,14}$/).nullable().optional(),
          pdfQuantity: z.string().max(20).optional(),
          pdfUnitCost: z.string().max(20).optional(),
        })).min(1).max(500),
        costRule: z.object({ percent: z.string().max(10), categories: z.array(z.string().max(60)).max(30) }).nullable().optional(),
      }),
      req.body,
    );
    return pdvInventory.commitPdvInventory(actorOf(req), b);
  });

  // ----- Carrinhos de picolé (aluguel) -----
  const cartBody = {
    ownership: z.enum(['eskimo', 'proprio']).optional(),
    physicalLocation: z.string().trim().max(120).nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  };
  app.get('/carts', { preHandler: requirePermission('stock.view') }, async (req) => carts.maskRentalValues(await carts.listCarts(), actorOf(req)));
  app.post('/carts', { preHandler: requirePermission('freezers.manage') }, async (req, reply) => {
    const body = parse(z.object(cartBody), req.body ?? {});
    reply.code(201);
    return carts.createCart(actorOf(req), body);
  });
  app.patch('/carts/:id', { preHandler: requirePermission('freezers.manage') }, async (req) => {
    const { id } = parse(idParams, req.params);
    const body = parse(z.object({ ...cartBody, status: z.enum(['operando', 'manutencao', 'inativo']).optional() }).strict(), req.body);
    return carts.updateCart(actorOf(req), id, body);
  });
  app.get('/carts/:id/rentals', { preHandler: requirePermission('stock.view') }, async (req) =>
    carts.maskRentalValues(await carts.listRentals(parse(idParams, req.params).id), actorOf(req)),
  );
  app.get('/carts/rentable', { preHandler: requirePermission('carts.rent') }, async () => carts.rentableCarts());
  const range = z.object({ from: dateStr, to: dateStr }).refine((q) => q.from <= q.to, 'Período inválido.');
  app.get('/carts/availability', { preHandler: requirePermission('carts.rent') }, async (req) => {
    const q = parse(range, req.query);
    return carts.availableCarts(q.from, q.to);
  });
  app.get('/carts/availability/days', { preHandler: requirePermission('carts.rent') }, async (req) => {
    const q = parse(range.refine((x) => (Date.parse(x.to) - Date.parse(x.from)) / 86400000 <= 400, 'Máximo de 400 dias.'), req.query);
    return carts.availabilityByDay(q.from, q.to);
  });
  app.post('/cart-rentals/:id/cancel', { preHandler: requirePermission('carts.rent') }, async (req) => {
    const { id } = parse(idParams, req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().min(3, 'Informe o motivo.').max(300) }), req.body);
    return carts.cancelRental(actorOf(req), id, reason);
  });
  // busca no cadastro de Clientes para o aluguel (quem aluga não precisa da permissão de Vendas a clientes)
  app.get('/carts/clients', { preHandler: requirePermission('carts.rent') }, async (req) =>
    searchPosClients(parse(z.object({ q: z.string().max(80).default('') }), req.query).q));
  // cadastro do locatário em Clientes antes de lançar o pedido em Vendas a clientes (NF-e)
  app.post('/carts/clients/register', { preHandler: requirePermission('carts.rent') }, async (req) => {
    const body = parse(z.object({
        renterName: z.string().trim().min(2).max(120),
        renterDocument: z.string().trim().max(30).nullable().optional(),
        renterPhone: z.string().trim().max(30).nullable().optional(),
        renterRg: z.string().trim().max(30).nullable().optional(),
        // cadastro do locatário (mesmos campos de Clientes); escolhido da busca → clientId
        clientId: z.string().uuid().nullable().optional(),
        renterLegalName: z.string().trim().max(120).nullable().optional(),
        renterTradeName: z.string().trim().max(120).nullable().optional(),
        renterIeIndicator: z.enum(['1', '2', '9']).nullable().optional(),
        renterIe: z.string().trim().max(20).nullable().optional(),
        renterEmail: z.string().trim().max(120).transform((v) => v || null)
          .refine((v) => v === null || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v), 'E-mail inválido.').nullable().optional(),
        renterCep: z.string().trim().max(10).transform((v) => v || null)
          .refine((v) => v === null || v.replace(/\D/g, '').length === 8, 'CEP tem 8 dígitos.').nullable().optional(),
        renterStreet: z.string().trim().max(120).nullable().optional(),
        renterNumber: z.string().trim().max(20).nullable().optional(),
        renterComplement: z.string().trim().max(60).nullable().optional(),
        renterDistrict: z.string().trim().max(60).nullable().optional(),
        renterCity: z.string().trim().max(60).nullable().optional(),
        renterUf: z.string().trim().max(2).transform((v) => v || null)
          .refine((v) => v === null || /^[A-Za-z]{2}$/.test(v), 'UF inválida.').nullable().optional(),
        cartCode: z.string().trim().max(30).nullable().optional(),
      }), req.body);
    return carts.registerRenterClient(actorOf(req), body);
  });
  // carrinho não guarda estoque: devolve ao central o que ficou nele
  app.post('/carts/:id/return-stock', { preHandler: requirePermission('stock.move') }, async (req) => {
    const { id } = parse(idParams, req.params);
    const { idempotencyKey } = parse(z.object({ idempotencyKey: z.string().min(8).max(100) }), req.body);
    return carts.returnCartStock(actorOf(req), id, idempotencyKey);
  });
  app.post('/carts/:id/rentals', { preHandler: requirePermission('carts.rent') }, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const body = parse(
      z.object({
        renterName: z.string().trim().min(2).max(120),
        renterDocument: z.string().trim().max(30).nullable().optional(),
        renterPhone: z.string().trim().max(30).nullable().optional(),
        renterRg: z.string().trim().max(30).nullable().optional(),
        // cadastro do locatário (mesmos campos de Clientes); escolhido da busca → clientId
        clientId: z.string().uuid().nullable().optional(),
        renterLegalName: z.string().trim().max(120).nullable().optional(),
        renterTradeName: z.string().trim().max(120).nullable().optional(),
        renterIeIndicator: z.enum(['1', '2', '9']).nullable().optional(),
        renterIe: z.string().trim().max(20).nullable().optional(),
        delivered: z.boolean().nullable().optional(),
        freight: optionalDecimal(2),
        renterEmail: z.string().trim().max(120).transform((v) => v || null)
          .refine((v) => v === null || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v), 'E-mail inválido.').nullable().optional(),
        renterCep: z.string().trim().max(10).transform((v) => v || null)
          .refine((v) => v === null || v.replace(/\D/g, '').length === 8, 'CEP tem 8 dígitos.').nullable().optional(),
        renterStreet: z.string().trim().max(120).nullable().optional(),
        renterNumber: z.string().trim().max(20).nullable().optional(),
        renterComplement: z.string().trim().max(60).nullable().optional(),
        renterDistrict: z.string().trim().max(60).nullable().optional(),
        renterCity: z.string().trim().max(60).nullable().optional(),
        renterUf: z.string().trim().max(2).transform((v) => v || null)
          .refine((v) => v === null || /^[A-Za-z]{2}$/.test(v), 'UF inválida.').nullable().optional(),
        startedOn: dateStr,
        expectedReturn: dateStr.nullable().optional(),
        amount: optionalDecimal(2),
        billingPeriod: z.enum(['diaria', 'semanal', 'quinzenal', 'mensal', 'avulso']).nullable().optional(),
        createReceivable: z.boolean().optional(),
        installments: z.array(z.object({ dueDate: dateStr, amount: decimalSchema(2) })).max(24).nullable().optional(),
        paymentMethodCode: z.string().regex(/^[a-z_]+$/).nullable().optional(),
        notes: z.string().trim().max(500).nullable().optional(),
        idempotencyKey: z.string().min(8).max(100),
      }),
      req.body,
    );
    const r = await carts.startRental(actorOf(req), id, body);
    reply.code(r.duplicate ? 200 : 201);
    return r;
  });
  // alterar aluguel: cancela a reserva (motivo) e lança outra ligada a ela
  app.post('/cart-rentals/:id/replace', { preHandler: requirePermission('carts.rent') }, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const body = parse(z.object({
      cartId: z.string().uuid(), startedOn: dateStr, expectedReturn: dateStr.nullable().optional(), amount: optionalDecimal(2),
      billingPeriod: z.enum(['diaria', 'semanal', 'quinzenal', 'mensal', 'avulso']).nullable().optional(),
      delivered: z.boolean().nullable().optional(), freight: optionalDecimal(2), renterPhone: z.string().trim().max(30).nullable().optional(),
      notes: z.string().trim().max(500).nullable().optional(), createReceivable: z.boolean().optional(),
      installments: z.array(z.object({ dueDate: dateStr, amount: decimalSchema(2) })).max(24).nullable().optional(),
      paymentMethodCode: z.string().regex(/^[a-z_]+$/).nullable().optional(),
      
      reason: z.string().trim().min(5, 'Informe o motivo da alteração.').max(240), idempotencyKey: z.string().min(8).max(100),
    }), req.body);
    const r = await carts.replaceRental(actorOf(req), id, body);
    reply.code(r.duplicate ? 200 : 201);
    return r;
  });
  // desfazer devolução registrada por engano (só o Proprietário; a devolução desfeita fica guardada)
  app.post('/cart-rentals/:id/undo-return', { preHandler: requirePermission('carts.rent') }, async (req) => {
    const { id } = parse(idParams, req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().min(5, 'Informe o motivo (mínimo 5 caracteres).').max(300) }), req.body);
    return carts.undoReturn(actorOf(req), id, reason);
  });
  app.post('/cart-rentals/:id/return', { preHandler: requirePermission('carts.rent') }, async (req) => {
    const { id } = parse(idParams, req.params);
    const body = parse(z.object({ returnedOn: dateStr, returnNotes: z.string().trim().max(500).nullable().optional() }), req.body);
    return carts.returnRental(actorOf(req), id, body);
  });

  app.put('/stock/location-min', { preHandler: requirePermission('freezers.manage') }, async (req) => {
    const body = parse(
      z.object({ productId: uuidSchema, locationId: uuidSchema, minQty: decimalSchema(3).nullable() }),
      req.body,
    );
    return freezers.setLocationMin(body.productId, body.locationId, body.minQty, req.auth!.id, auditCtx(req));
  });

  // ----- Estoque central como principal (freezers só organização) -----
  app.get('/stock/mode', { preHandler: requirePermission('stock.view') }, async () => centralMain.stockMode());
  app.post('/stock/unify-central', { preHandler: requirePermission('stock.adjust') }, async (req) => {
    const body = parse(z.object({ idempotencyKey: z.string().min(8).max(100) }), req.body);
    return centralMain.unifyIntoCentral(actorOf(req), auditCtx(req), body);
  });
  app.get('/freezers/:id/map', { preHandler: requirePermission('stock.view') }, async (req) =>
    centralMain.freezerMap(parse(z.object({ id: uuidSchema }), req.params).id));
  app.get('/freezers/map-totals', { preHandler: requirePermission('stock.view') }, async () => centralMain.freezerMapTotals());
  app.put('/freezers/:id/map', { preHandler: requirePermission('stock.view') }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    const body = parse(z.object({ productId: uuidSchema, quantity: decimalSchema(3) }), req.body);
    return centralMain.setFreezerMap(actorOf(req), auditCtx(req), { locationId: id, ...body });
  });

  // ----- Saldos -----
  app.get('/stock/freezer-totals', { preHandler: requirePermission('stock.view') }, async (req) =>
    q.maskCosts(await q.listFreezerTotals(getPool()), cost(req)),
  );
  app.get('/stock/balances', { preHandler: requirePermission('stock.view') }, async (req) => {
    const f = parse(
      z.object({
        locationId: uuidSchema.optional(),
        productId: uuidSchema.optional(),
        categoryId: uuidSchema.optional(),
        ownership: z.enum(['eskimo', 'proprio']).optional(),
        search: z.string().trim().max(80).optional(),
      }),
      req.query,
    );
    return q.maskCosts(await q.listBalances(getPool(), f), cost(req));
  });

  app.get('/stock/products', { preHandler: requirePermission('stock.view') }, async (req) => {
    const f = parse(
      z.object({
        categoryId: uuidSchema.optional(),
        search: z.string().trim().max(80).optional(),
        onlyLow: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
        onlyExpiring: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
      }),
      req.query,
    );
    return q.maskCosts(await q.listProductStock(getPool(), f), cost(req));
  });

  app.get('/stock/expiring', { preHandler: requirePermission('stock.view') }, async (req) => {
    const { days } = parse(z.object({ days: z.coerce.number().int().min(0).max(365).optional() }), req.query);
    return q.listExpiringLots(getPool(), days);
  });

  app.get('/stock/integrity', { preHandler: requirePermission('stock.adjust') }, async () => q.stockIntegrity(getPool()));

  // ----- Movimentações -----
  app.get('/stock/movements', { preHandler: requirePermission('stock.view') }, async (req) => {
    const f = parse(
      z.object({
        from: dateStr.optional(),
        to: dateStr.optional(),
        type: z.enum(MOVEMENT_TYPES).optional(),
        productId: uuidSchema.optional(),
        locationId: uuidSchema.optional(),
        userId: uuidSchema.optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(200).default(50),
      }),
      req.query,
    );
    return q.maskCosts(await q.listMovements(getPool(), f), cost(req));
  });

  app.get('/stock/movements/:id', { preHandler: requirePermission('stock.view') }, async (req) => {
    const { id } = parse(idParams, req.params);
    return q.maskCosts(await q.getMovement(getPool(), id), cost(req));
  });

  app.post('/stock/movements', { preHandler: requirePermission('stock.view') }, async (req, reply) => {
    const body = parse(
      z.object({
        type: z.enum(MOVEMENT_TYPES).refine((t) => TYPE_RULES[t].manual, 'Tipo não permitido para lançamento manual.'),
        occurredAt: z.string().datetime({ offset: true }).nullable().optional(),
        reason: z.string().trim().max(500).nullable().optional(),
        referenceDoc: z.string().trim().max(80).nullable().optional(),
        idempotencyKey: z.string().min(8).max(100),
        lines: z.array(lineSchema).min(1).max(500),
        /** Entrada/transferência para freezer ou carrinho: zera o estoque central dos produtos lançados. */
        zeroCentral: z.boolean().optional(),
      }),
      req.body,
    );
    const { zeroCentral: zc, ...mvInput } = body;
    const actor = actorOf(req);
    if (zc && !actor.permissions.includes('stock.adjust')) throw Errors.forbidden('Somente Estoquista, Gerente ou Proprietário zeram o estoque central.');
    const result = await withTransaction(async (db) => {
      const mv = await createMovement(db, actor, { ...mvInput, sourceType: 'manual' });
      let centralZeroed = 0;
      if (zc) {
        const toIds = [...new Set(mvInput.lines.map((l) => l.toLocationId).filter((x): x is string => !!x))];
        const { rows: locs } = await db.query<{ id: string; name: string; kind: string }>('SELECT id, name, kind FROM locations WHERE id = ANY($1::uuid[])', [toIds]);
        const nonCentral = new Map(locs.filter((l) => l.kind !== 'central').map((l) => [l.id, l.name]));
        const pids = mvInput.lines.filter((l) => l.toLocationId && nonCentral.has(l.toLocationId)).map((l) => l.productId);
        if (pids.length) {
          const z0 = await zeroCentralIn(db, actor, pids, `estoque passa a ser o de ${[...nonCentral.values()].join(', ')} (movimentação nº ${mv.number})`, `${mvInput.idempotencyKey}:central`);
          centralZeroed = z0.lines.length;
        }
      }
      return { ...mv, centralZeroed };
    });
    reply.code(result.duplicate ? 200 : 201);
    return result;
  });

  // correção manual de saldo: "contei X neste local" — lança só a diferença como ajuste (com motivo)
  app.post('/stock/set-quantity', { preHandler: requirePermission('stock.adjust') }, async (req) => {
    const b = parse(z.object({
      productId: uuidSchema, locationId: uuidSchema,
      countedQty: decimalSchema(3, 'Quantidade inválida.'),
      reason: z.string().trim().min(5, 'Explique o motivo da correção (mínimo 5 letras).').max(300),
      idempotencyKey: z.string().min(8).max(100),
      expiryDate: dateStr.nullable().optional(),
      zeroCentral: z.boolean().optional(),
    }), req.body);
    return setQuantity(actorOf(req), b);
  });
  app.get('/stock/central-pending', { preHandler: requirePermission('stock.view') }, async () => centralPending());
  app.post('/stock/central-zero', { preHandler: requirePermission('stock.adjust') }, async (req) => {
    const b = parse(z.object({
      productIds: z.array(uuidSchema).min(1).max(2000),
      reason: z.string().trim().min(5, 'Explique o motivo (mínimo 5 letras).').max(300),
      idempotencyKey: z.string().min(8).max(100),
    }), req.body);
    return zeroCentral(actorOf(req), b);
  });
  app.post('/stock/central-only', { preHandler: requirePermission('stock.adjust') }, async (req) => {
    const b = parse(z.object({ productId: uuidSchema, centralOnly: z.boolean() }), req.body);
    return setCentralOnly(actorOf(req), auditCtx(req), b);
  });
  app.post('/stock/movements/:id/reverse', { preHandler: requirePermission('stock.adjust') }, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(500) }), req.body);
    reply.code(201);
    return withTransaction((db) => reverseMovement(db, actorOf(req), id, reason));
  });

  // ----- Inventário físico -----
  app.get('/inventory-counts', { preHandler: requirePermission('stock.view') }, async (req) => {
    const f = parse(
      z.object({ locationId: uuidSchema.optional(), status: z.enum(['aberta', 'finalizada', 'cancelada']).optional() }),
      req.query,
    );
    return inventory.listCounts(f);
  });

  app.post('/inventory-counts', { preHandler: requirePermission('stock.count') }, async (req, reply) => {
    const b = parse(z.object({ locationId: uuidSchema, notes: z.string().trim().max(300).nullable().optional() }), req.body);
    reply.code(201);
    return inventory.openCount(actorOf(req), b.locationId, b.notes ?? null);
  });

  app.get('/inventory-counts/:id', { preHandler: requirePermission('stock.view') }, async (req) => {
    const { id } = parse(idParams, req.params);
    return inventory.getCount(id, hasPermission(req, 'stock.adjust'));
  });

  app.put('/inventory-counts/:id/lines', { preHandler: requirePermission('stock.count') }, async (req) => {
    const { id } = parse(idParams, req.params);
    const { lines } = parse(
      z.object({
        lines: z
          .array(z.object({ productId: uuidSchema, countedQty: decimalSchema(3, 'Quantidade inválida.'), expiryDate: dateStr.nullable().optional() }))
          .min(1)
          .max(1000),
      }),
      req.body,
    );
    return inventory.saveLines(actorOf(req), id, lines);
  });

  app.delete('/inventory-counts/:id/lines/:productId', { preHandler: requirePermission('stock.count') }, async (req) => {
    const p = parse(z.object({ id: uuidSchema, productId: uuidSchema }), req.params);
    return inventory.removeLine(p.id, p.productId);
  });

  app.post('/inventory-counts/:id/finalize', { preHandler: requirePermission('stock.adjust') }, async (req) => {
    const { id } = parse(idParams, req.params);
    const { zeroMissing, zeroCentral } = parse(z.object({ zeroMissing: z.boolean().default(false), zeroCentral: z.boolean().default(false) }), req.body);
    return inventory.finalizeCount(actorOf(req), id, zeroMissing, zeroCentral);
  });

  app.post('/inventory-counts/:id/cancel', { preHandler: requirePermission('stock.count') }, async (req) => {
    const { id } = parse(idParams, req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(300) }), req.body);
    return inventory.cancelCount(actorOf(req), id, reason);
  });
}
