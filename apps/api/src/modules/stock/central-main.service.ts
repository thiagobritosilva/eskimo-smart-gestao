import type pg from 'pg';
import { getPool, withTransaction } from '../../db/pool.js';
import { Errors } from '../../lib/errors.js';
import { writeAudit, type AuditContext } from '../../lib/audit.js';
import { requireOwnerActor } from '../../lib/actor.js';
import { createMovement, isCentralMain, type Actor } from './stock.service.js';

/**
 * Estoque central como estoque principal (decisão do proprietário, 2026-12-20).
 * - Unificação: UMA transferência (auditada, estornável no Histórico) leva todo o saldo livre dos freezers para o central,
 *   grava o "mapa" (o que estava em cada freezer) e liga a chave `stock.central_main`. Os caixas que davam baixa em freezers
 *   passam a dar baixa no central.
 * - Depois disso: freezer não recebe lançamento no estoque oficial (bloqueado em createMovement); o mapa do freezer é
 *   atualizado à parte, sem mexer no estoque.
 */

async function central(db: pg.Pool | pg.PoolClient) {
  const c = (await db.query<{ id: string; name: string }>(`SELECT id, name FROM locations WHERE kind = 'central' ORDER BY sort_order LIMIT 1`)).rows[0];
  if (!c) throw Errors.businessRule('Estoque central não encontrado.');
  return c;
}

export async function stockMode() {
  const pool = getPool();
  const { rows } = await pool.query<{ value: { on?: boolean; at?: string; movementNumber?: string | null }; updated_at: string }>(
    `SELECT value, updated_at FROM app_settings WHERE key = 'stock.central_main'`);
  const v = rows[0]?.value;
  // o que ainda está nos freezers (estoque oficial) — prévia da unificação
  const { rows: freezers } = await pool.query<{ id: string; code: string; name: string; products: number; qty: string }>(
    `SELECT l.id, l.code, l.name, count(DISTINCT b.product_id)::int AS products, sum(b.quantity - b.reserved_qty)::text AS qty
     FROM stock_balances b JOIN locations l ON l.id = b.location_id
     WHERE l.kind = 'freezer' AND b.quantity - b.reserved_qty > 0 GROUP BY l.id ORDER BY l.sort_order, l.code`);
  return {
    centralMain: v?.on === true, unifiedAt: v?.at ?? null, movementNumber: v?.movementNumber ?? null,
    freezers,
    freezerQty: String(freezers.reduce((t, f) => t + Number(f.qty), 0)),
  };
}

export async function unifyIntoCentral(actor: Actor, ctx: AuditContext, input: { idempotencyKey: string }) {
  requireOwnerActor(actor, 'Somente o Proprietário unifica o estoque no central.');
  return withTransaction(async (db) => {
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('stock.central_main'))`);
    if (await isCentralMain(db)) return { alreadyUnified: true, movement: null, products: 0, mapRows: 0, terminals: 0 };
    const c = await central(db);
    const { rows: bal } = await db.query<{ product_id: string; location_id: string; lot_id: string | null; q: string }>(
      `SELECT b.product_id, b.location_id, b.lot_id, (b.quantity - b.reserved_qty)::text AS q
       FROM stock_balances b JOIN locations l ON l.id = b.location_id JOIN products p ON p.id = b.product_id
       WHERE l.kind = 'freezer' AND b.quantity - b.reserved_qty > 0
       ORDER BY l.sort_order, l.code, p.name, b.lot_id NULLS FIRST`);
    // mapa: o que está em cada freezer agora (soma dos lotes)
    const { rowCount: mapRows } = await db.query(
      `INSERT INTO freezer_map (location_id, product_id, quantity, updated_by)
       SELECT b.location_id, b.product_id, sum(b.quantity), $1 FROM stock_balances b JOIN locations l ON l.id = b.location_id
       WHERE l.kind = 'freezer' AND b.quantity > 0 GROUP BY 1, 2
       ON CONFLICT (location_id, product_id) DO UPDATE SET quantity = EXCLUDED.quantity, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [actor.userId]);
    let movement = null;
    // até 500 linhas por movimentação
    for (let i = 0, part = 1; i < bal.length; i += 500, part++) {
      movement = await createMovement(db, actor, {
        type: 'transferencia',
        reason: 'Unificação do estoque: o estoque central volta a ser o estoque principal; o saldo dos freezers passa para o central (freezers ficam só para organização).',
        referenceDoc: 'UNIFICA-CENTRAL',
        sourceType: 'manual',
        idempotencyKey: `${input.idempotencyKey}:${part}`,
        lines: bal.slice(i, i + 500).map((b) => ({ productId: b.product_id, quantity: b.q, fromLocationId: b.location_id, toLocationId: c.id, lotId: b.lot_id })),
      }, { skipPermission: true });
    }
    // caixas: baixa no central (freezers saem da lista; central entra se faltar)
    const { rows: terms } = await db.query<{ id: string; location_ids: string[] }>(
      `SELECT t.id, t.location_ids FROM pos_terminals t
       WHERE EXISTS (SELECT 1 FROM locations l WHERE l.id = ANY(t.location_ids) AND l.kind = 'freezer')`);
    for (const t of terms) {
      const kinds = new Map((await db.query<{ id: string; kind: string }>('SELECT id, kind FROM locations WHERE id = ANY($1::uuid[])', [t.location_ids])).rows.map((r) => [r.id, r.kind]));
      const next = [c.id, ...t.location_ids.filter((id) => id !== c.id && kinds.get(id) !== 'freezer')];
      await db.query('UPDATE pos_terminals SET location_ids = $2 WHERE id = $1', [t.id, next]);
    }
    const value = { on: true, at: new Date().toISOString(), movementNumber: movement?.number ?? null };
    await db.query(
      `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ('stock.central_main', $1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [JSON.stringify(value), actor.userId]);
    await writeAudit(db, ctx, {
      action: 'stock.central_main_on', entity: 'app_setting',
      after: { ...value, lines: bal.length, mapRows, terminalsUpdated: terms.length },
    });
    return { alreadyUnified: false, movement, products: new Set(bal.map((b) => b.product_id)).size, mapRows: mapRows ?? 0, terminals: terms.length };
  });
}

/** Mapa do freezer (organização): produtos e quantidades guardadas nele. Não é estoque oficial. */
export async function freezerMap(locationId: string) {
  const { rows } = await getPool().query(
    `SELECT m.product_id, p.name AS product_name, p.internal_code, p.unit_code, m.quantity::text, m.updated_at, u.name AS updated_by_name
     FROM freezer_map m JOIN products p ON p.id = m.product_id LEFT JOIN users u ON u.id = m.updated_by
     WHERE m.location_id = $1 AND m.quantity > 0 ORDER BY p.name`, [locationId]);
  return rows;
}

/** Totais do mapa por freezer (para os cartões da lista de freezers). */
export async function freezerMapTotals() {
  const { rows } = await getPool().query<{ location_id: string; products: number; qty: string }>(
    `SELECT location_id, count(*)::int AS products, sum(quantity)::text AS qty FROM freezer_map WHERE quantity > 0 GROUP BY location_id`);
  return rows;
}

export async function setFreezerMap(actor: Actor, ctx: AuditContext, input: { locationId: string; productId: string; quantity: string }) {
  if (!actor.permissions.includes('stock.view')) throw Errors.forbidden('Sem permissão.');
  const q = Number(input.quantity);
  if (!(q >= 0) || q > 1e9) throw Errors.badRequest('Quantidade inválida.');
  return withTransaction(async (db) => {
    const loc = (await db.query<{ kind: string; name: string }>('SELECT kind, name FROM locations WHERE id = $1', [input.locationId])).rows[0];
    if (!loc) throw Errors.notFound('Freezer não encontrado.');
    if (loc.kind !== 'freezer') throw Errors.badRequest('O mapa é só para freezers.');
    const p = (await db.query<{ name: string; unit_code: string }>('SELECT name, unit_code FROM products WHERE id = $1', [input.productId])).rows[0];
    if (!p) throw Errors.notFound('Produto não encontrado.');
    if (p.unit_code === 'UN' && !Number.isInteger(q)) throw Errors.badRequest(`"${p.name}" é contado por unidade (número inteiro).`);
    const before = (await db.query<{ quantity: string }>('SELECT quantity::text FROM freezer_map WHERE location_id = $1 AND product_id = $2 FOR UPDATE', [input.locationId, input.productId])).rows[0];
    await db.query(
      `INSERT INTO freezer_map (location_id, product_id, quantity, updated_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (location_id, product_id) DO UPDATE SET quantity = EXCLUDED.quantity, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [input.locationId, input.productId, String(q), actor.userId]);
    await writeAudit(db, ctx, {
      action: 'freezer_map.set', entity: 'location', entityId: input.locationId,
      before: { product: p.name, quantity: before?.quantity ?? '0' }, after: { freezer: loc.name, product: p.name, quantity: String(q) },
    });
    return { productId: input.productId, quantity: String(q) };
  });
}
