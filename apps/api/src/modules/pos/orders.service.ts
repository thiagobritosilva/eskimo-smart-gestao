import { upsertPosClient } from './clients.js';
import { randomUUID } from 'node:crypto';
import { getPool, withTransaction } from '../../db/pool.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { fromCents, toCents, todaySP } from '../../lib/money.js';
import { OWNER_ROLE } from '../auth/permissions.js';
import { createMovement, reverseMovement, type Actor } from '../stock/stock.service.js';

/**
 * Pedido (pré-venda) do caixa: o cliente aprova antes de comprar. A mercadoria é SEPARADA na hora (transferência do
 * estoque do caixa para o local "Separado para pedidos"), mas não há pagamento nem venda. Aprovado, o pedido é passado
 * no caixa e vira venda normal (pagamento + NFC-e), com baixa a partir do local separado. Cancelado, volta ao estoque.
 */
type Db = Parameters<Parameters<typeof withTransaction>[0]>[0];
const elevate = (actor: Actor, ...perms: string[]): Actor => ({ ...actor, permissions: [...new Set([...actor.permissions, ...perms])] });

export interface OrderInput {
  terminalId: string;
  idempotencyKey: string;
  items: { productId: string; quantity: string }[];
  customerName?: string | null;
  customerDocument?: string | null;
  customerPhone?: string | null;
  notes?: string | null;
  /** previsão de pagamento (Financeiro › previsão de entrada); padrão: hoje */
  expectedPaymentDate?: string | null;
}

export async function reserveLocationId(db: { query: Db['query'] }) {
  const r = (await db.query<{ id: string }>(`SELECT id FROM locations WHERE kind = 'reserva' ORDER BY sort_order LIMIT 1`)).rows[0];
  if (!r) throw Errors.businessRule('Local "Separado para pedidos" não encontrado.');
  return r.id;
}

export async function createOrder(actor: Actor, input: OrderInput) {
  if (!actor.permissions.includes('pos.operate')) throw Errors.forbidden();
  if (!input.items.length) throw Errors.badRequest('Adicione ao menos um produto ao pedido.');
  return withTransaction(async (db) => {
    const dup = (await db.query<{ id: string }>('SELECT id FROM pos_orders WHERE idempotency_key = $1', [input.idempotencyKey])).rows[0];
    if (dup) return { ...(await getOrderTx(db, dup.id)), duplicate: true };
    const t = (await db.query<{ id: string; code: string; name: string; location_ids: string[]; is_active: boolean }>(
      'SELECT id, code, name, location_ids, is_active FROM pos_terminals WHERE id = $1 FOR SHARE', [input.terminalId],
    )).rows[0];
    if (!t) throw Errors.notFound('Caixa não encontrado.');
    if (!t.is_active) throw Errors.businessRule('Caixa inativo.');
    const sep = await reserveLocationId(db);

    // preços do cadastro (o pedido guarda o preço aprovado pelo cliente)
    const ids = [...new Set(input.items.map((i) => i.productId))];
    const prods = new Map((await db.query<{ id: string; name: string; unit_code: string; sale_price: string | null; is_active: boolean }>(
      'SELECT id, name, unit_code, sale_price::text, is_active FROM products WHERE id = ANY($1::uuid[])', [ids],
    )).rows.map((p) => [p.id, p]));
    let total = 0;
    const lines = input.items.map((it, idx) => {
      const p = prods.get(it.productId);
      if (!p) throw Errors.badRequest('Produto inexistente no pedido.');
      if (!p.is_active) throw Errors.businessRule(`"${p.name}" está inativo.`);
      if (!p.sale_price || Number(p.sale_price) <= 0) throw Errors.businessRule(`"${p.name}" está sem preço de venda no cadastro.`);
      const qty = Number(it.quantity);
      if (!(qty > 0) || !/^\d{1,9}(\.\d{1,3})?$/.test(it.quantity)) throw Errors.badRequest(`Quantidade inválida para "${p.name}".`);
      if (p.unit_code === 'UN' && !Number.isInteger(qty)) throw Errors.badRequest(`"${p.name}" é vendido por unidade.`);
      total += Math.round(qty * toCents(p.sale_price));
      return { no: idx + 1, p, quantity: it.quantity, unitPrice: p.sale_price };
    });

    // separação: sai dos locais do caixa (na ordem de prioridade); sem saldo suficiente, o pedido não é gerado
    const need = new Map<string, { qty: number; name: string }>();
    for (const l of lines) { const c = need.get(l.p.id) ?? { qty: 0, name: l.p.name }; c.qty += Math.round(Number(l.quantity) * 1000); need.set(l.p.id, c); }
    const moveLines: { productId: string; quantity: string; fromLocationId: string; toLocationId: string }[] = [];
    for (const [productId, n] of need) {
      const avail = new Map((await db.query<{ location_id: string; q: string }>(
        `SELECT location_id, sum(quantity - reserved_qty)::text AS q FROM stock_balances WHERE product_id = $1 AND location_id = ANY($2::uuid[]) GROUP BY location_id`,
        [productId, t.location_ids],
      )).rows.map((r) => [r.location_id, Math.round(Number(r.q) * 1000)]));
      let remaining = n.qty;
      for (const loc of t.location_ids) {
        const take = Math.min(remaining, avail.get(loc) ?? 0);
        if (take > 0) { moveLines.push({ productId, quantity: (take / 1000).toFixed(3), fromLocationId: loc, toLocationId: sep }); remaining -= take; }
        if (remaining <= 0) break;
      }
      if (remaining > 0) {
        const has = [...avail.values()].reduce((a, b) => a + b, 0) / 1000;
        throw Errors.businessRule(`Estoque insuficiente de "${n.name}" para o pedido: disponível ${has.toLocaleString('pt-BR')} no estoque deste caixa.`);
      }
    }

    const expected = input.expectedPaymentDate || todaySP();
    if (expected < todaySP()) throw Errors.badRequest('A previsão de pagamento não pode ser data passada.');
    const id = randomUUID();
    const number = (await db.query<{ n: string }>(`SELECT nextval('pos_order_number_seq')::text AS n`)).rows[0]!.n;
    const mv = await createMovement(db, elevate(actor, 'stock.move'), {
      type: 'transferencia', reason: `Pedido nº ${number} separado (aguardando aprovação do cliente)`, referenceDoc: `Pedido nº ${number}`,
      idempotencyKey: `pedido:separar:${id}`, sourceType: 'pdv', sourceId: id, lines: moveLines,
    }, { skipPermission: true });
    await db.query(
      `INSERT INTO pos_orders (id, number, terminal_id, customer_name, customer_document, customer_phone, notes, total_amount, reserve_movement_id, idempotency_key, created_by, expected_payment_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [id, number, t.id, input.customerName?.trim() || null, input.customerDocument || null, input.customerPhone?.trim() || null, input.notes?.trim() || null,
        fromCents(total), mv.id, input.idempotencyKey, actor.userId, expected],
    );
    for (const l of lines) {
      await db.query('INSERT INTO pos_order_items (order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5)', [id, l.no, l.p.id, l.quantity, l.unitPrice]);
    }
    await upsertPosClient(db, actor, input.customerName, input.customerDocument, input.customerPhone, null, `pedido nº ${number} do caixa ${t.code}`);
    await writeAudit(db, actor.audit, { action: 'pos.order_created', entity: 'pos_order', entityId: id, metadata: { number, terminal: t.code, total: fromCents(total), customer: input.customerName ?? null } });
    return { ...(await getOrderTx(db, id)), duplicate: false };
  });
}

async function getOrderTx(db: { query: Db['query'] }, id: string) {
  const o = (await db.query(
    `SELECT o.id, o.number::text, o.status, o.customer_name, o.customer_document, o.customer_phone, o.notes, o.total_amount::text, o.created_at, o.expected_payment_date::text,
            o.sold_at, o.cancelled_at, o.cancel_reason, o.sale_id, s.document_number AS sale_number, s.status AS sale_status, s.fiscal_deferred,
            (SELECT d.status FROM fiscal_documents d WHERE d.sale_id = s.id) AS fiscal_status,
            t.id AS terminal_id, t.code AS terminal_code, t.name AS terminal_name, u.name AS created_by_name, cu.name AS cancelled_by_name
     FROM pos_orders o JOIN pos_terminals t ON t.id = o.terminal_id JOIN users u ON u.id = o.created_by
     LEFT JOIN users cu ON cu.id = o.cancelled_by LEFT JOIN sales s ON s.id = o.sale_id WHERE o.id = $1`, [id],
  )).rows[0];
  if (!o) throw Errors.notFound('Pedido não encontrado.');
  const items = (await db.query(
    `SELECT i.line_no, i.product_id, p.name, p.internal_code, p.unit_code, i.quantity::text, i.unit_price::text, round(i.quantity * i.unit_price, 2)::text AS total
     FROM pos_order_items i JOIN products p ON p.id = i.product_id WHERE i.order_id = $1 ORDER BY i.line_no`, [id],
  )).rows;
  // pedido pago: formas de pagamento da venda (para o comprovante)
  const payments = o.sale_id ? (await db.query(
    `SELECT pm.name AS method_name, p.amount::text, p.change_amount::text FROM sale_payments p JOIN payment_methods pm ON pm.code = p.method_code WHERE p.sale_id = $1 ORDER BY pm.sort_order`, [o.sale_id],
  )).rows : [];
  // aluguel de carrinho feito junto com o pedido pago (fora da nota fiscal, mas no comprovante e no total cobrado)
  const cartRental = o.sale_id ? (await db.query(
    `SELECT l.code AS cart_code, r.started_on::text, r.expected_return::text, r.amount::text, r.freight_amount::text, r.delivered, r.cancelled_at IS NOT NULL AS cancelled,
            (SELECT json_agg(json_build_object('due_date', fi.due_date::text, 'amount', fi.amount::text, 'settled', fi.settled::text) ORDER BY fi.number)
               FROM financial_installments fi WHERE fi.title_id = r.title_id) AS installments
     FROM cart_rentals r JOIN locations l ON l.id = r.cart_id WHERE r.sale_id = $1 ORDER BY r.created_at LIMIT 1`, [o.sale_id],
  )).rows[0] ?? null : null;
  const c = (await db.query<{ value: Record<string, string | null | undefined> }>(`SELECT value FROM app_settings WHERE key = 'company.profile'`)).rows[0]?.value ?? {};
  return { ...o, items, payments, cartRental, company: { name: c.legalName || c.tradeName || null, tradeName: c.tradeName ?? null, document: c.document ?? null, stateRegistration: c.stateRegistration ?? null, address: c.address ?? null, city: c.city ?? null, phone: c.phone ?? null } };
}

export async function getOrder(id: string) { return getOrderTx(getPool(), id); }

export async function listOrders(status: 'aberto' | 'vendido' | 'cancelado' | 'todos') {
  const { rows } = await getPool().query(
    `SELECT o.id, o.number::text, o.status, o.customer_name, o.total_amount::text, o.created_at, o.sold_at, o.cancelled_at, o.expected_payment_date::text,
            t.code AS terminal_code, u.name AS created_by_name, s.document_number AS sale_number, s.id AS sale_id, s.status AS sale_status, s.fiscal_deferred,
            (SELECT d.status FROM fiscal_documents d WHERE d.sale_id = s.id) AS fiscal_status,
            (SELECT count(*)::int FROM pos_order_items i WHERE i.order_id = o.id) AS items_count
     FROM pos_orders o JOIN pos_terminals t ON t.id = o.terminal_id JOIN users u ON u.id = o.created_by LEFT JOIN sales s ON s.id = o.sale_id
     WHERE ($1 = 'todos' OR o.status = $1) ORDER BY o.created_at DESC LIMIT 300`, [status],
  );
  return rows;
}

/** Cancela o pedido aberto (cliente não aprovou) — somente Proprietário: a mercadoria separada volta ao local de origem. */
export async function cancelOrder(actor: Actor, id: string, reason: string) {
  if (actor.roleCode !== OWNER_ROLE) throw Errors.forbidden('Somente os Proprietários podem cancelar pedidos.');
  return withTransaction(async (db) => {
    const o = (await db.query<{ number: string; status: string; reserve_movement_id: string; created_by: string }>(
      'SELECT number::text, status, reserve_movement_id, created_by FROM pos_orders WHERE id = $1 FOR UPDATE', [id],
    )).rows[0];
    if (!o) throw Errors.notFound('Pedido não encontrado.');
    if (o.status !== 'aberto') throw Errors.conflict(o.status === 'vendido' ? 'Pedido já virou venda: cancele a venda (Proprietário).' : 'Pedido já cancelado.');

    const why = `Pedido nº ${o.number} cancelado: ${reason}`;
    const mv = await reverseMovement(db, elevate(actor, 'stock.adjust'), o.reserve_movement_id, why);
    await db.query(`UPDATE pos_orders SET status = 'cancelado', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3, release_movement_id = $4 WHERE id = $1`,
      [id, actor.userId, reason, mv.id]);
    await writeAudit(db, actor.audit, { action: 'pos.order_cancelled', entity: 'pos_order', entityId: id, metadata: { number: o.number, reason } });
    return getOrderTx(db, id);
  });
}

/** Usado pela venda do caixa: trava o pedido aberto e devolve itens com o preço aprovado. */
export async function lockOrderForSale(db: Db, orderId: string) {
  const o = (await db.query<{ id: string; number: string; status: string; customer_name: string | null; customer_document: string | null }>(
    'SELECT id, number::text, status, customer_name, customer_document FROM pos_orders WHERE id = $1 FOR UPDATE', [orderId],
  )).rows[0];
  if (!o) throw Errors.notFound('Pedido não encontrado.');
  if (o.status !== 'aberto') throw Errors.conflict(o.status === 'vendido' ? `Pedido nº ${o.number} já virou venda.` : `Pedido nº ${o.number} foi cancelado.`);
  const items = (await db.query<{ product_id: string; quantity: string; unit_price: string }>(
    'SELECT product_id, quantity::text, unit_price::text FROM pos_order_items WHERE order_id = $1 ORDER BY line_no', [orderId],
  )).rows;
  return { ...o, items, sep: await reserveLocationId(db) };
}
