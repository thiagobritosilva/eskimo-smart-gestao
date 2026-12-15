import ExcelJS from 'exceljs';
import { getPool, withTransaction, type Queryable } from '../../db/pool.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import type { Actor } from './stock.service.js';

/**
 * Relatório de reposição (inventário de todos os produtos + alerta de compra).
 *
 * Regra da loja: PICOLÉ abaixo de 300 un. e SORVETE abaixo de 10 un. → comprar (limites ajustáveis).
 * O tipo é reconhecido pela categoria do produto e, sem categoria clara, pelo nome (PICOLÉ…; SORVETE, POTE, MASSA, BALDE).
 * Mínimo usado = o MAIOR entre o limite do tipo e o estoque mínimo cadastrado no produto (o produto nunca fica abaixo da regra).
 * Outros produtos (bebidas, açaí, embalagens…) usam o estoque mínimo do cadastro, quando houver.
 * Estoque = total da loja (central + freezers + carrinhos). "Já pedido" = pedidos de compra em aberto.
 * Sugestão = completa até o estoque máximo (ou 2× o mínimo), menos estoque e já pedido, em caixas fechadas.
 */

export type ProductKind = 'picole' | 'sorvete' | 'outro';
export interface ReorderSettings { picole: number; sorvete: number; nearPercent: number }
const KEY = 'stock.reorder';
export const DEFAULT_SETTINGS: ReorderSettings = { picole: 300, sorvete: 10, nearPercent: 20 };

const norm = (s: string | null | undefined) => (s ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toUpperCase();
export function productKind(name: string, category: string | null): ProductKind {
  for (const t of [norm(category), norm(name)]) {
    if (!t) continue;
    if (/PICOL/.test(t)) return 'picole';
    if (/SORVET|\bPOTE|\bMASSA\b|\bBALDE|\bGELATO/.test(t)) return 'sorvete';
  }
  return 'outro';
}

export async function getSettings(db: Queryable = getPool()): Promise<ReorderSettings> {
  const v = (await db.query<{ value: Partial<ReorderSettings> }>('SELECT value FROM app_settings WHERE key = $1', [KEY])).rows[0]?.value;
  return { ...DEFAULT_SETTINGS, ...(v ?? {}) };
}

export async function saveSettings(actor: Actor, s: ReorderSettings) {
  if (!actor.permissions.includes('stock.adjust') && !actor.permissions.includes('products.manage')) throw Errors.forbidden();
  return withTransaction(async (db) => {
    const before = await getSettings(db);
    await db.query(
      `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [KEY, JSON.stringify(s), actor.userId]);
    await writeAudit(db, actor.audit, { action: 'settings.updated', entity: 'setting', entityId: KEY, before, after: s });
    return s;
  });
}

export type Status = 'falta' | 'comprar' | 'perto' | 'ok' | 'sem_minimo';
export interface ReorderRow {
  product_id: string; internal_code: string; product_name: string; category: string | null; kind: ProductKind; unit_code: string;
  qty_per_box: string | null; stock_qty: string; min_used: string | null; min_source: 'regra' | 'cadastro' | null; max_stock: string | null;
  pending_qty: string; out_30d: string; need_qty: string; suggested_qty: string; status: Status;
  last_supplier_id: string | null; last_supplier_name: string | null; last_unit_price: string | null; reference_cost: string | null;
}

const n = (v: string | null) => (v == null ? null : Number(v));
const q3 = (v: number) => v.toFixed(3);

export async function reorderReport(db: Queryable = getPool()) {
  const s = await getSettings(db);
  const { rows } = await db.query<{
    product_id: string; internal_code: string; product_name: string; category: string | null; unit_code: string; qty_per_box: string | null;
    stock_qty: string; min_stock: string | null; max_stock: string | null; pending_qty: string; out_30d: string;
    last_supplier_id: string | null; last_supplier_name: string | null; last_unit_price: string | null; reference_cost: string | null;
  }>(
    `WITH stock AS (SELECT product_id, sum(quantity) AS q FROM stock_balances GROUP BY 1),
          pending AS (SELECT l.product_id, sum(l.quantity - l.received_qty) AS q FROM purchase_order_lines l
                      JOIN purchase_orders o ON o.id = l.order_id WHERE o.status IN ('rascunho', 'enviado', 'recebido_parcial') GROUP BY 1),
          out30 AS (SELECT x.product_id, sum(x.quantity) AS q FROM stock_movement_lines x JOIN stock_movements m ON m.id = x.movement_id
                    WHERE m.movement_type IN ('saida_venda', 'perda', 'avaria', 'vencido', 'retirada_socio', 'brinde') AND m.occurred_at >= now() - interval '30 days' GROUP BY 1),
          last AS (SELECT DISTINCT ON (rl.product_id) rl.product_id, r.supplier_id, s.name AS supplier_name, rl.unit_price, r.received_at
                   FROM purchase_receipt_lines rl JOIN purchase_receipts r ON r.id = rl.receipt_id JOIN suppliers s ON s.id = r.supplier_id
                   WHERE r.reversed_at IS NULL ORDER BY rl.product_id, r.received_at DESC)
     SELECT p.id AS product_id, p.internal_code, p.name AS product_name, c.name AS category, p.unit_code, p.qty_per_box::text,
            coalesce(st.q, 0)::text AS stock_qty, p.min_stock::text, p.max_stock::text, coalesce(pe.q, 0)::text AS pending_qty,
            coalesce(o.q, 0)::text AS out_30d, last.supplier_id AS last_supplier_id, last.supplier_name AS last_supplier_name,
            last.unit_price::text AS last_unit_price, coalesce(last.unit_price, p.cost_price)::text AS reference_cost
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     LEFT JOIN stock st ON st.product_id = p.id
     LEFT JOIN pending pe ON pe.product_id = p.id
     LEFT JOIN out30 o ON o.product_id = p.id
     LEFT JOIN last ON last.product_id = p.id
     WHERE p.is_active
     ORDER BY p.name`);

  const out: ReorderRow[] = rows.map((r) => {
    const kind = productKind(r.product_name, r.category);
    const own = n(r.min_stock);
    const rule = kind === 'picole' ? s.picole : kind === 'sorvete' ? s.sorvete : null;
    const min = rule != null ? Math.max(rule, own ?? 0) : own;
    const source: ReorderRow['min_source'] = min == null ? null : rule != null && rule >= (own ?? 0) ? 'regra' : 'cadastro';
    const stock = Number(r.stock_qty); const pending = Number(r.pending_qty);
    let status: Status = 'sem_minimo';
    let need = 0; let suggested = 0;
    if (min != null) {
      if (stock <= 0) status = 'falta';
      else if (stock < min) status = 'comprar';
      else if (stock < min * (1 + s.nearPercent / 100)) status = 'perto';
      else status = 'ok';
      if (status !== 'ok') {
        const target = Math.max(n(r.max_stock) ?? min * 2, min);
        need = Math.max(target - stock - pending, 0);
        const box = n(r.qty_per_box);
        suggested = box && box > 0 ? Math.ceil(need / box) * box : Math.ceil(need);
      }
    }
    return {
      product_id: r.product_id, internal_code: r.internal_code, product_name: r.product_name, category: r.category, kind, unit_code: r.unit_code,
      qty_per_box: r.qty_per_box, stock_qty: r.stock_qty, min_used: min == null ? null : q3(min), min_source: source, max_stock: r.max_stock,
      pending_qty: r.pending_qty, out_30d: r.out_30d, need_qty: q3(need), suggested_qty: q3(suggested), status,
      last_supplier_id: r.last_supplier_id, last_supplier_name: r.last_supplier_name, last_unit_price: r.last_unit_price, reference_cost: r.reference_cost,
    };
  });
  const order: Record<Status, number> = { falta: 0, comprar: 1, perto: 2, ok: 3, sem_minimo: 4 };
  const kindOrder: Record<ProductKind, number> = { picole: 0, sorvete: 1, outro: 2 };
  out.sort((a, b) => order[a.status] - order[b.status] || kindOrder[a.kind] - kindOrder[b.kind] || a.product_name.localeCompare(b.product_name, 'pt-BR'));
  const count = (st: Status) => out.filter((r) => r.status === st).length;
  return {
    settings: s, generatedAt: new Date().toISOString(), rows: out,
    summary: { total: out.length, falta: count('falta'), comprar: count('comprar'), perto: count('perto'), ok: count('ok'), semMinimo: count('sem_minimo') },
  };
}

const STATUS_LABEL: Record<Status, string> = { falta: 'EM FALTA', comprar: 'COMPRAR (abaixo do mínimo)', perto: 'Perto do mínimo', ok: 'OK', sem_minimo: 'Sem mínimo definido' };
const KIND_LABEL: Record<ProductKind, string> = { picole: 'Picolé', sorvete: 'Sorvete', outro: 'Outros' };

export async function reorderXlsx(): Promise<Buffer> {
  const r = await reorderReport();
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Reposição');
  const when = new Date(r.generatedAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  ws.addRow([`Relatório de reposição — gerado em ${when}`]).font = { bold: true, size: 13 };
  ws.addRow([`Regra: picolé abaixo de ${r.settings.picole} un. · sorvete abaixo de ${r.settings.sorvete} un. · "perto" = até ${r.settings.nearPercent}% acima do mínimo`]);
  ws.addRow([`Em falta: ${r.summary.falta} · Comprar: ${r.summary.comprar} · Perto do mínimo: ${r.summary.perto} · OK: ${r.summary.ok} · Sem mínimo: ${r.summary.semMinimo}`]);
  ws.addRow([]);
  const head = ws.addRow(['Situação', 'Tipo', 'Código', 'Produto', 'Categoria', 'Un.', 'Estoque', 'Mínimo', 'Já pedido', 'Saídas 30 dias', 'Sugestão de compra', 'Un. por caixa', 'Último fornecedor']);
  head.font = { bold: true };
  head.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }; });
  for (const x of r.rows) {
    const row = ws.addRow([STATUS_LABEL[x.status], KIND_LABEL[x.kind], x.internal_code, x.product_name, x.category ?? '', x.unit_code,
      Number(x.stock_qty), x.min_used == null ? '' : Number(x.min_used), Number(x.pending_qty), Number(x.out_30d),
      Number(x.suggested_qty) || '', x.qty_per_box ? Number(x.qty_per_box) : '', x.last_supplier_name ?? '']);
    const color = x.status === 'falta' ? 'FFFECACA' : x.status === 'comprar' ? 'FFFED7AA' : x.status === 'perto' ? 'FFFEF3C7' : null;
    if (color) row.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: color } }; });
  }
  ws.columns.forEach((c, i) => { c.width = [24, 10, 12, 40, 18, 6, 10, 10, 10, 12, 16, 12, 28][i] ?? 12; });
  ws.views = [{ state: 'frozen', ySplit: 5 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}
