/**
 * Troca de produto depois do pagamento (caixa).
 * A venda original não é alterada: os itens devolvidos voltam ao estoque (devolução de cliente) e o valor pago por eles
 * vira "crédito de troca", usado como pagamento de uma NOVA venda com os itens que o cliente levou.
 * Regras: só venda do caixa concluída e com baixa de estoque; devolve no máximo o que foi vendido (descontadas trocas
 * anteriores); o novo total precisa cobrir o crédito (troca por valor menor = devolução de dinheiro: Proprietário).
 */
import type pg from 'pg';
import { getPool } from '../../db/pool.js';
import { Errors } from '../../lib/errors.js';
import { fromCents, toCents } from '../../lib/money.js';
import { createMovement, type Actor } from '../stock/stock.service.js';

type Db = pg.PoolClient | { query: pg.Pool['query'] };
export interface ExchangeInput { originalSaleId: string; returns: { productId: string; quantity: string }[]; reason: string }

interface SoldRow { product_id: string; name: string; unit_code: string; sold: string; net: string; returned_qty: string; returned_amount: string; cost: string | null; cost_qty: string }

async function soldLines(db: Db, saleId: string) {
  return (await db.query<SoldRow>(
    `WITH it AS (SELECT product_id, sum(quantity) AS sold, sum(net_amount) AS net, min(description) AS name, min(unit) AS unit_code
                 FROM sale_items WHERE sale_id = $1 AND product_id IS NOT NULL GROUP BY product_id),
          ret AS (SELECT i.product_id, sum(i.quantity) AS q, sum(i.amount) AS a FROM pos_exchange_items i
                  JOIN pos_exchanges e ON e.id = i.exchange_id WHERE e.original_sale_id = $1 GROUP BY i.product_id),
          cst AS (SELECT l.product_id, sum(l.quantity * l.unit_cost) FILTER (WHERE l.unit_cost IS NOT NULL) AS c,
                         sum(l.quantity) FILTER (WHERE l.unit_cost IS NOT NULL) AS cq
                  FROM stock_movement_lines l JOIN sales s ON s.stock_movement_id = l.movement_id WHERE s.id = $1 GROUP BY l.product_id)
     SELECT it.product_id, it.name, it.unit_code, it.sold::text, it.net::text,
            coalesce(ret.q, 0)::text AS returned_qty, coalesce(ret.a, 0)::text AS returned_amount,
            cst.c::text AS cost, coalesce(cst.cq, 0)::text AS cost_qty
     FROM it LEFT JOIN ret ON ret.product_id = it.product_id LEFT JOIN cst ON cst.product_id = it.product_id ORDER BY it.name`,
    [saleId],
  )).rows;
}

/** O que ainda pode ser devolvido de uma venda do caixa (tela de troca). */
export async function returnableItems(saleId: string) {
  const db = getPool();
  const s = (await db.query(
    `SELECT id, document_number AS number, document_series AS terminal, sold_at, net_amount::text, status, stock_status, customer_name
     FROM sales WHERE id = $1 AND document_model = 'CAIXA'`, [saleId],
  )).rows[0];
  if (!s) throw Errors.notFound('Venda do caixa não encontrada.');
  const items = (await soldLines(db, saleId)).map((r) => {
    const left = Number(r.sold) - Number(r.returned_qty);
    return { productId: r.product_id, name: r.name, unit: r.unit_code, sold: r.sold, returned: r.returned_qty,
      returnable: String(Math.round(left * 1000) / 1000), unitPrice: (Number(r.net) / Number(r.sold)).toFixed(2), net: r.net, returnedAmount: r.returned_amount };
  });
  const exchanges = (await db.query(
    `SELECT e.number::text, e.credit_amount::text, e.created_at, n.document_number AS new_sale_number
     FROM pos_exchanges e JOIN sales n ON n.id = e.new_sale_id WHERE e.original_sale_id = $1 ORDER BY e.created_at`, [saleId],
  )).rows;
  const blocked = s.status !== 'concluida' ? 'Venda cancelada: não há o que trocar.'
    : s.stock_status !== 'alocada' ? 'A baixa de estoque desta venda está pendente: dê entrada no estoque antes de fazer a troca.' : null;
  return { sale: s, items, exchanges, blocked };
}

/** Valida a devolução e calcula o crédito (dentro da transação da nova venda, com a venda original travada). */
export async function prepareExchange(db: Db, input: ExchangeInput) {
  if (!input.reason?.trim() || input.reason.trim().length < 3) throw Errors.badRequest('Informe o motivo da troca.');
  if (!input.returns.length) throw Errors.badRequest('Escolha ao menos um item devolvido.');
  const s = (await db.query<{ id: string; status: string; stock_status: string; stock_movement_id: string | null; document_number: string }>(
    `SELECT id, status, stock_status, stock_movement_id, document_number FROM sales WHERE id = $1 AND document_model = 'CAIXA' FOR UPDATE`, [input.originalSaleId],
  )).rows[0];
  if (!s) throw Errors.notFound('Venda original não encontrada.');
  if (s.status !== 'concluida') throw Errors.businessRule('A venda original está cancelada.');
  if (s.stock_status !== 'alocada' || !s.stock_movement_id) throw Errors.businessRule('A baixa de estoque da venda original está pendente: dê entrada no estoque antes da troca.');
  const sold = new Map((await soldLines(db, s.id)).map((r) => [r.product_id, r]));
  const items: { productId: string; name: string; quantity: string; unitPrice: string; amountCents: number; unitCost: string | null }[] = [];
  const seen = new Set<string>();
  for (const r of input.returns) {
    if (seen.has(r.productId)) throw Errors.badRequest('Produto repetido na devolução.');
    seen.add(r.productId);
    const line = sold.get(r.productId);
    if (!line) throw Errors.badRequest('Produto devolvido não consta na venda original.');
    const q = Number(r.quantity);
    if (!(q > 0) || !/^\d{1,9}(\.\d{1,3})?$/.test(r.quantity)) throw Errors.badRequest(`Quantidade devolvida inválida para "${line.name}".`);
    if (line.unit_code === 'UN' && !Number.isInteger(q)) throw Errors.badRequest(`"${line.name}" é vendido por unidade.`);
    const left = Number(line.sold) - Number(line.returned_qty);
    if (q > left + 1e-9) throw Errors.businessRule(`"${line.name}": só ${left} pode(m) ser devolvido(s) desta venda.`);
    // valor pago pelo item (com o desconto rateado); devolvendo todo o restante, usa o saldo exato (sem sobra de centavos)
    const netLeft = toCents(line.net) - toCents(line.returned_amount);
    const amountCents = Math.abs(q - left) < 1e-9 ? netLeft : Math.round((toCents(line.net) * q) / Number(line.sold));
    const unitCost = line.cost != null && Number(line.cost_qty) > 0 ? String(Math.round((Number(line.cost) / Number(line.cost_qty)) * 10000) / 10000) : null;
    items.push({ productId: r.productId, name: line.name, quantity: r.quantity, unitPrice: String(Math.round((amountCents / 100 / q) * 10000) / 10000), amountCents, unitCost });
  }
  const credit = items.reduce((t, i) => t + i.amountCents, 0);
  if (credit <= 0) throw Errors.businessRule('Os itens devolvidos não têm valor a creditar.');
  return { original: s, items, credit };
}

/** Grava a devolução no estoque (de volta ao local e lote de onde saiu) e o registro da troca. */
export async function recordExchange(
  db: Db, actor: Actor, prep: Awaited<ReturnType<typeof prepareExchange>>, newSaleId: string, newSaleNumber: string, reason: string,
) {
  const origin = (await db.query<{ product_id: string; from_location_id: string; quantity: string; expiry_date: string | null; lot_code: string | null }>(
    `SELECT l.product_id, l.from_location_id, l.quantity::text, lt.expiry_date::text, lt.lot_code
     FROM stock_movement_lines l LEFT JOIN lots lt ON lt.id = l.lot_id
     WHERE l.movement_id = $1 AND l.from_location_id IS NOT NULL ORDER BY l.id`, [prep.original.stock_movement_id],
  )).rows;
  const lines: { productId: string; quantity: string; toLocationId: string; expiryDate?: string | null; lotCode?: string | null }[] = [];
  for (const it of prep.items) {
    let left = Number(it.quantity);
    const src = origin.filter((o) => o.product_id === it.productId);
    if (!src.length) throw Errors.businessRule(`"${it.name}" não tem saída de estoque na venda original.`);
    for (const o of src) {
      if (left <= 1e-9) break;
      const q = Math.min(left, Number(o.quantity));
      lines.push({ productId: it.productId, quantity: String(Math.round(q * 1000) / 1000), toLocationId: o.from_location_id, expiryDate: o.expiry_date, lotCode: o.lot_code });
      left -= q;
    }
    if (left > 1e-9) lines.push({ productId: it.productId, quantity: String(Math.round(left * 1000) / 1000), toLocationId: src[0]!.from_location_id, expiryDate: src[0]!.expiry_date, lotCode: src[0]!.lot_code });
  }
  const why = `Troca na venda do caixa nº ${prep.original.document_number} (nova venda nº ${newSaleNumber}): ${reason.trim()}`;
  const mv = await createMovement(db as never, actor, {
    type: 'devolucao_cliente', reason: why, referenceDoc: `Venda caixa ${prep.original.document_number}`,
    idempotencyKey: `troca:${newSaleId}`, sourceType: 'pdv', sourceId: newSaleId, lines,
  }, { skipPermission: true });
  const ex = (await db.query<{ id: string; number: string }>(
    `INSERT INTO pos_exchanges (original_sale_id, new_sale_id, credit_amount, return_movement_id, reason, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, number::text`,
    [prep.original.id, newSaleId, fromCents(prep.credit), mv.id, reason.trim(), actor.userId],
  )).rows[0]!;
  for (const it of prep.items) {
    await db.query(
      `INSERT INTO pos_exchange_items (exchange_id, product_id, quantity, unit_price, amount, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)`,
      [ex.id, it.productId, it.quantity, it.unitPrice, fromCents(it.amountCents), it.unitCost],
    );
  }
  return { id: ex.id, number: ex.number, movementNumber: mv.number };
}
