import type pg from 'pg';
import { Errors } from '../../lib/errors.js';
import { isCentralMain } from './stock.service.js';

type Db = pg.Pool | pg.PoolClient;

/**
 * Regra do negócio: picolé e sorvete estão sempre em algum freezer — o "estoque central" é a soma dos freezers.
 * Onde uma saída aponta para o estoque central, ela passa a sair DOS FREEZERS (na ordem do cadastro) e, por último,
 * do saldo antigo que ainda esteja registrado só no central. Listas sem o central ficam como estão.
 */
export async function expandCentral(db: Db, ids: string[]): Promise<string[]> {
  const { rows } = await db.query<{ id: string; kind: string }>(`SELECT id, kind FROM locations WHERE kind IN ('central', 'freezer') ORDER BY sort_order, code`);
  const central = new Set(rows.filter((r) => r.kind === 'central').map((r) => r.id));
  if (!ids.some((id) => central.has(id))) return ids;
  const freezers = rows.filter((r) => r.kind === 'freezer').map((r) => r.id);
  // estoque central como principal: sai do central; freezers só por último (saldo que tenha sobrado neles, ex.: estorno antigo)
  if (await isCentralMain(db)) {
    const out = [...ids.filter((id) => central.has(id)), ...ids.filter((id) => !central.has(id))];
    for (const f of freezers) if (!out.includes(f)) out.push(f);
    return out;
  }
  const out: string[] = [];
  for (const id of ids) {
    if (central.has(id)) for (const f of freezers) if (!ids.includes(f) && !out.includes(f)) out.push(f);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** Divide a saída de um produto pelos locais, na ordem, conforme o saldo livre de cada um. Falta saldo → erro. */
export async function distributeOut(db: Db, product: { id: string; name: string }, quantity: string, locationIds: string[]) {
  const { rows } = await db.query<{ location_id: string; q: string }>(
    `SELECT location_id, sum(quantity - reserved_qty)::text AS q FROM stock_balances
     WHERE product_id = $1 AND location_id = ANY($2::uuid[]) GROUP BY location_id`,
    [product.id, locationIds],
  );
  const byLoc = new Map(rows.map((r) => [r.location_id, Math.round(Number(r.q) * 1000)]));
  let remaining = Math.round(Number(quantity) * 1000);
  const lines: { productId: string; quantity: string; fromLocationId: string }[] = [];
  for (const loc of locationIds) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, byLoc.get(loc) ?? 0);
    if (take > 0) { lines.push({ productId: product.id, quantity: (take / 1000).toFixed(3), fromLocationId: loc }); remaining -= take; }
  }
  if (remaining > 0) throw Errors.businessRule(`Saldo insuficiente de "${product.name}" no estoque (faltam ${(remaining / 1000).toLocaleString('pt-BR')}).`);
  return lines;
}

/** SQL do saldo livre por local para as telas de saída: o central mostra o total dos freezers + o que ainda está só nele. */
export const LOCATIONS_WITH_STOCK_SQL = `
  WITH b AS (SELECT location_id, product_id, sum(quantity - reserved_qty) AS q FROM stock_balances GROUP BY 1, 2),
  tot AS (SELECT b.product_id, sum(b.q) AS q FROM b JOIN locations lx ON lx.id = b.location_id WHERE lx.kind IN ('central', 'freezer') GROUP BY 1)
  SELECT l.id, l.code, l.name, l.kind, coalesce(json_object_agg(x.product_id, x.q::text) FILTER (WHERE x.product_id IS NOT NULL), '{}') AS stock
  FROM locations l
  LEFT JOIN LATERAL (
    SELECT b.product_id, b.q FROM b WHERE b.location_id = l.id AND l.kind <> 'central'
    UNION ALL SELECT tot.product_id, tot.q FROM tot WHERE l.kind = 'central'
  ) x ON true
  GROUP BY l.id ORDER BY (l.kind = 'central') DESC, l.sort_order, l.code`;
