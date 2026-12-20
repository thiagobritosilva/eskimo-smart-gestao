import type pg from 'pg';
import { getPool, withTransaction } from '../../db/pool.js';
import { Errors } from '../../lib/errors.js';
import { writeAudit, type AuditContext } from '../../lib/audit.js';
import { createMovement, isCentralMain, type Actor } from './stock.service.js';

/**
 * Correção manual de saldo ("contei X neste local"): compara com o saldo do sistema NO MOMENTO da gravação
 * (produto travado) e lança um "ajuste_inventario" só com a diferença. Nada é editado ou apagado: o saldo
 * anterior, a diferença, o motivo e quem corrigiu ficam na movimentação (imutável).
 */
export async function setQuantity(actor: Actor, input: {
  productId: string; locationId: string; countedQty: string; reason: string; idempotencyKey: string; expiryDate?: string | null;
  /** Freezer/carrinho: zera o saldo deste produto no estoque central (o estoque passa a ser o contado no freezer). */
  zeroCentral?: boolean;
}) {
  if (!actor.permissions.includes('stock.adjust')) throw Errors.forbidden('Somente Estoquista, Gerente ou Proprietário corrigem a quantidade.');
  const reason = input.reason.trim();
  if (reason.length < 5) throw Errors.badRequest('Explique o motivo da correção (mínimo 5 letras).');
  return withTransaction(async (db) => {
    const p = (await db.query<{ name: string; unit_code: string; tracks_expiry: boolean }>(
      'SELECT name, unit_code, tracks_expiry FROM products WHERE id = $1 FOR UPDATE', [input.productId],
    )).rows[0];
    if (!p) throw Errors.notFound('Produto não encontrado.');
    const loc = (await db.query<{ name: string; kind: string }>('SELECT name, kind FROM locations WHERE id = $1', [input.locationId])).rows[0];
    if (!loc) throw Errors.notFound('Local não encontrado.');
    const counted = Number(input.countedQty);
    if (!(counted >= 0)) throw Errors.badRequest('Quantidade contada inválida.');
    if (p.unit_code === 'UN' && !Number.isInteger(counted)) throw Errors.badRequest(`"${p.name}" é contado por unidade (número inteiro).`);
    const system = Number((await db.query<{ q: string }>(
      'SELECT coalesce(sum(quantity), 0)::text AS q FROM stock_balances WHERE product_id = $1 AND location_id = $2', [input.productId, input.locationId],
    )).rows[0]!.q);
    const diff = Math.round((counted - system) * 1000) / 1000;
    if (diff > 0 && p.tracks_expiry && !input.expiryDate) throw Errors.businessRule(`"${p.name}" controla validade: informe a validade da quantidade a mais.`);
    let mv = null;
    if (diff !== 0) {
      const abs = String(Math.abs(diff));
      mv = await createMovement(db, actor, {
        type: 'ajuste_inventario',
        reason: `Correção de saldo — ${loc.name}: sistema ${system}, contado ${counted}. ${reason}`.slice(0, 500),
        referenceDoc: 'CORRECAO-SALDO',
        sourceType: 'manual',
        idempotencyKey: input.idempotencyKey,
        lines: [diff < 0
          ? { productId: input.productId, quantity: abs, fromLocationId: input.locationId }
          : { productId: input.productId, quantity: abs, toLocationId: input.locationId, expiryDate: input.expiryDate ?? null }],
      });
    }
    const central = input.zeroCentral && loc.kind !== 'central'
      ? await zeroCentralIn(db, actor, [input.productId], `Estoque passa a ser o contado em ${loc.name} (${counted}). ${reason}`, `${input.idempotencyKey}:central`)
      : null;
    return {
      changed: diff !== 0 || !!central?.movement, system: String(system), counted: String(counted), difference: String(diff),
      movement: mv, centralZeroed: central?.lines.find((l) => l.productId === input.productId)?.quantity ?? '0',
    };
  });
}

async function centralId(db: pg.PoolClient | pg.Pool) {
  const c = (await db.query<{ id: string; name: string }>(`SELECT id, name FROM locations WHERE kind = 'central' ORDER BY sort_order LIMIT 1`)).rows[0];
  if (!c) throw Errors.businessRule('Estoque central não encontrado.');
  return c;
}

/**
 * Zera o saldo LIVRE (quantidade menos reservado) dos produtos no estoque central com um único "ajuste_inventario"
 * (saída do central). Produto sem saldo no central é ignorado. Nada é apagado: é uma movimentação nova, estornável.
 */
async function zeroCentralIn(db: pg.PoolClient, actor: Actor, productIds: string[], why: string, idempotencyKey: string) {
  // estoque central como principal: o central é o estoque real — nunca é zerado por contagem de freezer
  if (await isCentralMain(db)) return { movement: null, lines: [] as { productId: string; quantity: string }[] };
  const c = await centralId(db);
  const { rows } = await db.query<{ product_id: string; q: string }>(
    `SELECT b.product_id, sum(b.quantity - b.reserved_qty)::text AS q FROM stock_balances b
     JOIN products p ON p.id = b.product_id AND NOT p.central_only  -- "fica só no central": o saldo do central é o real
     WHERE b.location_id = $1 AND b.product_id = ANY($2::uuid[]) GROUP BY b.product_id HAVING sum(b.quantity - b.reserved_qty) > 0
     ORDER BY b.product_id`,
    [c.id, productIds],
  );
  const lines = rows.map((r) => ({ productId: r.product_id, quantity: r.q, fromLocationId: c.id }));
  if (!lines.length) return { movement: null, lines: [] as { productId: string; quantity: string }[] };
  const movement = await createMovement(db, actor, {
    type: 'ajuste_inventario',
    reason: `Estoque central zerado — ${why}`.slice(0, 500),
    referenceDoc: 'ZERA-CENTRAL',
    sourceType: 'manual',
    idempotencyKey,
    lines,
  }, { skipPermission: true });
  return { movement, lines: lines.map((l) => ({ productId: l.productId, quantity: l.quantity })) };
}

/** Usado pela finalização da contagem completa de freezer (mesma transação). */
export { zeroCentralIn };

/** Produtos que ainda têm saldo no estoque central, com o que há nos freezers/carrinhos e a última correção lá. */
export async function centralPending() {
  const pool = getPool();
  const c = await centralId(pool);
  if (await isCentralMain(pool)) return { centralName: c.name, centralMain: true, items: [], centralOnly: [], terminalsOnlyCentral: [] };
  const { rows } = await pool.query(
    `WITH cen AS (
       SELECT product_id, sum(quantity)::numeric AS q, sum(reserved_qty)::numeric AS r FROM stock_balances
       WHERE location_id = $1 GROUP BY product_id HAVING sum(quantity) > 0
     ), fz AS (
       SELECT b.product_id, sum(b.quantity) AS q FROM stock_balances b JOIN locations l ON l.id = b.location_id
       WHERE l.kind <> 'central' GROUP BY b.product_id
     ), last_fz AS (
       SELECT ml.product_id, max(m.created_at) AS at FROM stock_movements m
       JOIN stock_movement_lines ml ON ml.movement_id = m.id
       JOIN locations l ON l.id = coalesce(ml.to_location_id, ml.from_location_id)
       WHERE m.movement_type = 'ajuste_inventario' AND l.kind <> 'central' GROUP BY ml.product_id
     )
     SELECT p.id, p.name, p.internal_code, p.unit_code, cen.q::text AS central_qty, cen.r::text AS reserved_qty,
            coalesce(fz.q, 0)::text AS other_qty, last_fz.at AS last_freezer_adjust
     FROM cen JOIN products p ON p.id = cen.product_id AND NOT p.central_only
     LEFT JOIN fz ON fz.product_id = cen.product_id LEFT JOIN last_fz ON last_fz.product_id = cen.product_id
     ORDER BY p.name`,
    [c.id],
  );
  // produtos marcados "fica só no estoque central" (ex.: bebidas): fora do aviso, listados para conferência/desmarcar
  const { rows: centralOnly } = await pool.query(
    `SELECT p.id, p.name, p.internal_code, p.unit_code,
            coalesce((SELECT sum(b.quantity) FROM stock_balances b WHERE b.product_id = p.id AND b.location_id = $1), 0)::text AS central_qty
     FROM products p WHERE p.central_only AND p.is_active ORDER BY p.name`,
    [c.id],
  );
  // caixas que vendem SÓ do estoque central: com o central zerado, a baixa das vendas ficaria pendente
  const { rows: terminals } = await pool.query<{ id: string; code: string; name: string }>(
    `SELECT id, code, name FROM pos_terminals WHERE is_active AND location_ids = ARRAY[$1::uuid] ORDER BY code`, [c.id],
  );
  return { centralName: c.name, items: rows, centralOnly, terminalsOnlyCentral: terminals };
}

export async function zeroCentral(actor: Actor, input: { productIds: string[]; reason: string; idempotencyKey: string }) {
  if (!actor.permissions.includes('stock.adjust')) throw Errors.forbidden('Somente Estoquista, Gerente ou Proprietário zeram o estoque central.');
  const reason = input.reason.trim();
  if (reason.length < 5) throw Errors.badRequest('Explique o motivo (mínimo 5 letras).');
  return withTransaction(async (db) => {
    if (await isCentralMain(db)) throw Errors.businessRule('O estoque central é o estoque principal e não é zerado por aqui. Para corrigir, use "Corrigir quantidade" no estoque central.');
    const r = await zeroCentralIn(db, actor, [...new Set(input.productIds)], reason, input.idempotencyKey);
    return { zeroed: r.lines.length, movement: r.movement };
  });
}

/** Marca/desmarca "fica só no estoque central" (ex.: bebidas — não vão para freezer). Não mexe em saldo; auditado. */
export async function setCentralOnly(actor: Actor, ctx: AuditContext, input: { productId: string; centralOnly: boolean }) {
  if (!actor.permissions.includes('stock.adjust')) throw Errors.forbidden('Somente Estoquista, Gerente ou Proprietário alteram esta marcação.');
  return withTransaction(async (db) => {
    const before = (await db.query<{ id: string; name: string; central_only: boolean }>(
      'SELECT id, name, central_only FROM products WHERE id = $1 FOR UPDATE', [input.productId])).rows[0];
    if (!before) throw Errors.notFound('Produto não encontrado.');
    if (before.central_only === input.centralOnly) return { id: before.id, centralOnly: before.central_only };
    await db.query('UPDATE products SET central_only = $2 WHERE id = $1', [input.productId, input.centralOnly]);
    await writeAudit(db, ctx, {
      action: input.centralOnly ? 'product.central_only_on' : 'product.central_only_off', entity: 'product', entityId: before.id,
      before: { name: before.name, central_only: before.central_only }, after: { name: before.name, central_only: input.centralOnly },
    });
    return { id: before.id, centralOnly: input.centralOnly };
  });
}
