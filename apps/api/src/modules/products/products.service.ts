import type pg from 'pg';
import { getPool, withTransaction, type Queryable } from '../../db/pool.js';
import { writeAudit, type AuditContext } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { requireOwnerActor } from '../../lib/actor.js';
import type { Actor } from '../stock/stock.service.js';

export interface ProductInput {
  internalCode: string;
  barcode?: string | null;
  name: string;
  description?: string | null;
  categoryId?: string | null;
  brand?: string | null;
  unitCode: string;
  packaging?: string | null;
  qtyPerBox?: string | null;
  costPrice?: string | null;
  salePrice?: string | null;
  minStock?: string | null;
  maxStock?: string | null;
  alertPercent?: string | null;
  tracksExpiry?: boolean;
  isActive?: boolean;
  centralOnly?: boolean;
  // dados fiscais (NFC-e) — conforme a tabela do contador
  ncm?: string | null;
  cest?: string | null;
  cfop?: string | null;
  taxCode?: string | null;
  taxOrigin?: number | null;
}

const COLUMN: Record<keyof ProductInput, string> = {
  internalCode: 'internal_code',
  barcode: 'barcode',
  name: 'name',
  description: 'description',
  categoryId: 'category_id',
  brand: 'brand',
  unitCode: 'unit_code',
  packaging: 'packaging',
  qtyPerBox: 'qty_per_box',
  costPrice: 'cost_price',
  salePrice: 'sale_price',
  minStock: 'min_stock',
  maxStock: 'max_stock',
  alertPercent: 'alert_percent',
  tracksExpiry: 'tracks_expiry',
  isActive: 'is_active',
  centralOnly: 'central_only',
  ncm: 'ncm',
  cest: 'cest',
  cfop: 'cfop',
  taxCode: 'tax_code',
  taxOrigin: 'tax_origin',
};

const SELECT_PRODUCT = `
  SELECT p.id, p.internal_code, p.barcode, p.name, p.description, p.category_id, c.name AS category_name,
         p.brand, p.unit_code, p.packaging, p.qty_per_box::text, p.cost_price::text, p.avg_cost::text,
         p.sale_price::text, p.min_stock::text, p.max_stock::text, p.alert_percent::text, p.tracks_expiry, p.is_active, p.central_only, p.ncm, p.cest, p.cfop, p.tax_code, p.tax_origin,
         CASE WHEN p.sale_price > 0 AND coalesce(p.avg_cost, p.cost_price) IS NOT NULL
              THEN round((p.sale_price - coalesce(p.avg_cost, p.cost_price)) / p.sale_price * 100, 2)::text END AS margin_percent,
         (SELECT coalesce(sum(b.quantity), 0)::text FROM stock_balances b WHERE b.product_id = p.id) AS stock_qty,
         p.created_at, p.updated_at
  FROM products p LEFT JOIN categories c ON c.id = p.category_id`;

export async function listProducts(f: { search?: string; categoryId?: string; status?: 'ativos' | 'inativos' | 'todos' }) {
  const where: string[] = [];
  const values: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    values.push(v);
    where.push(sql.replaceAll('?', `$${values.length}`));
  };
  if (f.status !== 'todos') where.push(f.status === 'inativos' ? 'NOT p.is_active' : 'p.is_active');
  if (f.categoryId) add('p.category_id = ?', f.categoryId);
  if (f.search) add(`(p.name ILIKE ? OR p.internal_code ILIKE ? OR p.barcode = trim(both '%' from ?) OR p.brand ILIKE ?)`, `%${f.search}%`);
  const { rows } = await getPool().query(
    `${SELECT_PRODUCT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY p.name LIMIT 5000`,
    values,
  );
  return rows;
}

export async function getProduct(id: string, db: Queryable = getPool()) {
  const { rows } = await db.query(`${SELECT_PRODUCT} WHERE p.id = $1`, [id]);
  if (!rows[0]) throw Errors.notFound('Produto não encontrado.');
  return rows[0];
}

export async function getProductHistory(id: string) {
  const db = getPool();
  const [prices, costs] = await Promise.all([
    db.query(
      `SELECT h.field, h.old_value::text, h.new_value::text, h.changed_at, u.name AS user_name
       FROM product_price_history h LEFT JOIN users u ON u.id = h.changed_by
       WHERE h.product_id = $1 ORDER BY h.id DESC LIMIT 100`,
      [id],
    ),
    db.query(
      `SELECT h.avg_cost_before::text, h.avg_cost_after::text, h.qty_before::text, h.qty_after::text,
              h.occurred_at, m.number::text AS movement_number, m.movement_type, h.reason, cu.name AS changed_by_name
       FROM product_cost_history h LEFT JOIN stock_movements m ON m.id = h.movement_id
       LEFT JOIN users cu ON cu.id = h.changed_by
       WHERE h.product_id = $1 ORDER BY h.id DESC LIMIT 100`,
      [id],
    ),
  ]);
  return { priceHistory: prices.rows, costHistory: costs.rows };
}

async function validateRefs(db: Queryable, input: Partial<ProductInput>) {
  if (input.unitCode) {
    const u = await db.query('SELECT 1 FROM units WHERE code = $1', [input.unitCode]);
    if (!u.rowCount) throw Errors.badRequest('Unidade de medida inexistente.');
  }
  if (input.categoryId) {
    const c = await db.query('SELECT 1 FROM categories WHERE id = $1', [input.categoryId]);
    if (!c.rowCount) throw Errors.badRequest('Categoria inexistente.');
  }
}

async function assertUnique(db: Queryable, input: Partial<ProductInput>, excludeId?: string) {
  if (input.internalCode) {
    const r = await db.query('SELECT 1 FROM products WHERE lower(internal_code) = lower($1) AND id IS DISTINCT FROM $2', [
      input.internalCode,
      excludeId ?? null,
    ]);
    if (r.rowCount) throw Errors.conflict(`Já existe produto com o código interno "${input.internalCode}".`);
  }
  if (input.barcode) {
    const r = await db.query('SELECT name FROM products WHERE barcode = $1 AND id IS DISTINCT FROM $2', [
      input.barcode,
      excludeId ?? null,
    ]);
    if (r.rowCount) throw Errors.conflict(`Código de barras já usado pelo produto "${r.rows[0].name}".`);
  }
}

export async function insertProduct(db: pg.PoolClient, input: ProductInput, userId: string, ctx: AuditContext) {
  await validateRefs(db, input);
  await assertUnique(db, input);
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO products (internal_code, barcode, name, description, category_id, brand, unit_code, packaging,
                           qty_per_box, cost_price, avg_cost, sale_price, min_stock, max_stock, tracks_expiry, is_active, created_by,
                           alert_percent, ncm, cest, cfop, tax_code, tax_origin, central_only)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23) RETURNING id`,
    [
      input.internalCode.trim(), input.barcode || null, input.name.trim(), input.description || null,
      input.categoryId || null, input.brand || null, input.unitCode, input.packaging || null,
      input.qtyPerBox || null, input.costPrice ?? null, input.salePrice ?? null, input.minStock ?? null,
      input.maxStock ?? null, input.tracksExpiry ?? false, input.isActive ?? true, userId, input.alertPercent ?? null,
      input.ncm || null, input.cest || null, input.cfop || null, input.taxCode || null, input.taxOrigin ?? null,
      input.centralOnly ?? false,
    ],
  );
  const id = rows[0]!.id;
  for (const field of ['sale_price', 'cost_price'] as const) {
    const v = field === 'sale_price' ? input.salePrice : input.costPrice;
    if (v != null) {
      await db.query(
        `INSERT INTO product_price_history (product_id, field, old_value, new_value, changed_by) VALUES ($1, $2, NULL, $3, $4)`,
        [id, field, v, userId],
      );
    }
  }
  const product = await getProduct(id, db);
  await writeAudit(db, ctx, { action: 'product.created', entity: 'product', entityId: id, after: product });
  return product;
}

export async function createProduct(input: ProductInput, userId: string, ctx: AuditContext) {
  return withTransaction((db) => insertProduct(db, input, userId, ctx));
}

export async function updateProduct(
  id: string,
  input: Partial<ProductInput>,
  userId: string,
  ctx: AuditContext,
  existingTx?: pg.PoolClient,
) {
  const run = async (db: pg.PoolClient) => {
    await db.query('SELECT 1 FROM products WHERE id = $1 FOR UPDATE', [id]);
    const before = await getProduct(id, db);
    await validateRefs(db, input);
    await assertUnique(db, input, id);

    if (input.tracksExpiry !== undefined && input.tracksExpiry !== before.tracks_expiry && before.stock_qty !== '0') {
      throw Errors.businessRule(
        'Não é possível alterar o controle de validade de um produto com saldo em estoque. Zere o saldo antes (inventário).',
      );
    }

    const sets: string[] = [];
    const values: unknown[] = [id];
    for (const [key, value] of Object.entries(input) as [keyof ProductInput, unknown][]) {
      if (value === undefined) continue;
      values.push(typeof value === 'string' ? (value.trim() === '' ? null : value.trim()) : value);
      sets.push(`${COLUMN[key]} = $${values.length}`);
    }
    // Se ainda não há custo médio (nenhuma entrada com custo), acompanha o custo de cadastro.
    if (input.costPrice !== undefined && before.avg_cost === before.cost_price) {
      values.push(input.costPrice);
      sets.push(`avg_cost = CASE WHEN NOT EXISTS (SELECT 1 FROM product_cost_history WHERE product_id = $1) THEN $${values.length}::numeric ELSE avg_cost END`);
    }
    if (!sets.length) return before;
    await db.query(`UPDATE products SET ${sets.join(', ')} WHERE id = $1`, values);

    for (const [field, newV, oldV] of [
      ['sale_price', input.salePrice, before.sale_price],
      ['cost_price', input.costPrice, before.cost_price],
    ] as const) {
      if (newV !== undefined && (newV === null ? null : Number(newV)) !== (oldV === null ? null : Number(oldV))) {
        await db.query(
          `INSERT INTO product_price_history (product_id, field, old_value, new_value, changed_by) VALUES ($1, $2, $3, $4, $5)`,
          [id, field, oldV, newV, userId],
        );
      }
    }
    const after = await getProduct(id, db);
    await writeAudit(db, ctx, { action: 'product.updated', entity: 'product', entityId: id, before, after });
    return after;
  };
  return existingTx ? run(existingTx) : withTransaction(run);
}

/**
 * Correção do custo médio (somente Proprietário, com motivo). Uso: entrada lançada com custo errado
 * (ex.: XML com a caixa de 6 lançada como 1 unidade). Não altera estoque nem lançamentos: grava um novo
 * registro no histórico de custo (imutável) e auditoria; as próximas entradas seguem a média a partir daqui.
 */
export async function correctAvgCost(actor: Actor, id: string, newAvg: string, reason: string, ctx: AuditContext) {
  requireOwnerActor(actor, 'Somente o Proprietário pode corrigir o custo médio.');
  if (!reason?.trim() || reason.trim().length < 10) throw Errors.badRequest('Explique o motivo da correção (mínimo 10 caracteres).');
  if (!(Number(newAvg) > 0)) throw Errors.badRequest('Informe um custo médio maior que zero.');
  return withTransaction(async (db) => {
    const p = (await db.query<{ avg_cost: string | null; name: string }>('SELECT avg_cost::text, name FROM products WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!p) throw Errors.notFound('Produto não encontrado.');
    if (p.avg_cost !== null && Number(p.avg_cost) === Number(newAvg)) throw Errors.badRequest('O novo custo médio é igual ao atual.');
    const qty = (await db.query<{ q: string }>('SELECT coalesce(sum(quantity), 0)::text AS q FROM stock_balances WHERE product_id = $1', [id])).rows[0]!.q;
    await db.query('UPDATE products SET avg_cost = $2 WHERE id = $1', [id, newAvg]);
    await db.query(
      `INSERT INTO product_cost_history (product_id, movement_id, avg_cost_before, avg_cost_after, qty_before, qty_after, reason, changed_by)
       VALUES ($1, NULL, $2, $3, $4, $4, $5, $6)`,
      [id, p.avg_cost, newAvg, qty, reason.trim(), actor.userId],
    );
    await writeAudit(db, ctx, { action: 'product.avg_cost_corrected', entity: 'product', entityId: id, before: { avg_cost: p.avg_cost }, after: { avg_cost: newAvg }, metadata: { reason: reason.trim(), qty } });
    return getProduct(id, db);
  });
}

/** Dados fiscais em lote: aplica só os campos informados aos produtos escolhidos (cada um auditado). */
export async function bulkFiscal(
  ids: string[],
  fields: Pick<Partial<ProductInput>, 'ncm' | 'cest' | 'cfop' | 'taxCode' | 'taxOrigin'>,
  userId: string,
  ctx: AuditContext,
) {
  const input = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Partial<ProductInput>;
  if (!Object.keys(input).length) throw Errors.badRequest('Informe ao menos um dado fiscal para aplicar.');
  return withTransaction(async (db) => {
    const found = await db.query<{ id: string }>('SELECT id FROM products WHERE id = ANY($1::uuid[])', [ids]);
    if (found.rowCount !== new Set(ids).size) throw Errors.badRequest('Produto não encontrado na seleção.');
    for (const id of new Set(ids)) await updateProduct(id, input, userId, ctx, db);
    await writeAudit(db, ctx, { action: 'product.fiscal_bulk', entity: 'product', metadata: { count: new Set(ids).size, fields: input } });
    return { updated: new Set(ids).size };
  });
}

// ---------------- Categorias ----------------
export async function listCategories() {
  const { rows } = await getPool().query(
    `SELECT c.id, c.name, c.is_active, (SELECT count(*)::int FROM products p WHERE p.category_id = c.id) AS products_count
     FROM categories c ORDER BY c.name`,
  );
  return rows;
}

export async function upsertCategory(id: string | null, name: string, isActive: boolean, ctx: AuditContext) {
  return withTransaction(async (db) => {
    const dup = await db.query('SELECT 1 FROM categories WHERE lower(name) = lower($1) AND id IS DISTINCT FROM $2', [name, id]);
    if (dup.rowCount) throw Errors.conflict('Já existe uma categoria com este nome.');
    if (id) {
      const before = await db.query('SELECT id, name, is_active FROM categories WHERE id = $1 FOR UPDATE', [id]);
      if (!before.rowCount) throw Errors.notFound('Categoria não encontrada.');
      const { rows } = await db.query('UPDATE categories SET name = $2, is_active = $3 WHERE id = $1 RETURNING id, name, is_active', [id, name.trim(), isActive]);
      await writeAudit(db, ctx, { action: 'category.updated', entity: 'category', entityId: id, before: before.rows[0], after: rows[0] });
      return rows[0];
    }
    const { rows } = await db.query('INSERT INTO categories (name, is_active) VALUES ($1, $2) RETURNING id, name, is_active', [name.trim(), isActive]);
    await writeAudit(db, ctx, { action: 'category.created', entity: 'category', entityId: rows[0].id, after: rows[0] });
    return rows[0];
  });
}

export async function listUnits() {
  const { rows } = await getPool().query('SELECT code, name, allows_fraction FROM units ORDER BY code');
  return rows;
}

/** Grava "unidades por caixa" (média) em vários produtos de uma vez. Auditado produto a produto. */
export async function setBoxSizeBulk(productIds: string[], qtyPerBox: string | null, userId: string, ctx: AuditContext) {
  return withTransaction(async (db) => {
    const { rows } = await db.query<{ id: string; name: string; q: string | null }>('SELECT id, name, qty_per_box::text AS q FROM products WHERE id = ANY($1::uuid[]) FOR UPDATE', [productIds]);
    if (rows.length !== new Set(productIds).size) throw Errors.badRequest('Produto inexistente na seleção.');
    let changed = 0;
    for (const r of rows) {
      if ((r.q === null && qtyPerBox === null) || (r.q !== null && qtyPerBox !== null && Number(r.q) === Number(qtyPerBox))) continue;
      await db.query('UPDATE products SET qty_per_box = $2 WHERE id = $1', [r.id, qtyPerBox]);
      await writeAudit(db, { ...ctx, userId }, { action: 'product.box_size_updated', entity: 'product', entityId: r.id, before: { qty_per_box: r.q }, after: { qty_per_box: qtyPerBox }, metadata: { source: 'bulk', name: r.name } });
      changed += 1;
    }
    return { changed, total: rows.length };
  });
}
