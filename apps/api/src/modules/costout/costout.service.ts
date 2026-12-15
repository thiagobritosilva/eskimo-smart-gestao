import { LOCATIONS_WITH_STOCK_SQL, distributeOut, expandCentral } from '../stock/freezer-first.js';
import { getPool, withTransaction } from '../../db/pool.js';
import { requireOwnerActor } from '../../lib/actor.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { fromCents, toCents, todaySP } from '../../lib/money.js';
import { cancelTitleInDb, createTitleInDb, reverseTransactionInDb } from '../finance/finance.service.js';
import { cancelDocumentInDb, documentForSale, emitForSale } from '../fiscal/nfce.service.js';
import { allocateSale } from '../pdv/pdv.service.js';
import { createMovement, reverseMovement, type Actor } from '../stock/stock.service.js';

/**
 * Baixa de produtos a preço de custo — somente Proprietários (pelo perfil).
 *  - retirada_socio: retirada/consumo dos sócios. Sai do estoque ao custo médio; não é venda nem despesa
 *    (aparece fora do resultado no DRE, como retirada em mercadoria).
 *  - brinde: brinde, degustação ou doação. Sai ao custo médio como despesa comercial no DRE.
 *  - venda_custo: venda comum com preço = custo médio do produto: recebimento quitado na conta escolhida e NFC-e.
 * Registro imutável; correção = cancelamento com motivo (estorno do estoque/financeiro e da nota).
 */
export type CostOutKind = 'retirada_socio' | 'brinde' | 'venda_custo';
export interface CostOutInput {
  idempotencyKey: string;
  kind: CostOutKind;
  purpose?: 'brinde' | 'degustacao' | 'doacao' | null;
  locationId: string;
  items: { productId: string; quantity: string }[];
  beneficiary?: string | null;
  customerDocument?: string | null;
  /** venda a custo: no caixa aberto (como uma venda do caixa) ou direto numa conta */
  payment?: { destination?: 'conta'; methodCode: string; accountId: string }
    | { destination: 'caixa'; terminalId: string; payments: { methodCode: string; amount: string }[] } | null;
  notes?: string | null;
}
export const KIND_LABEL: Record<CostOutKind, string> = { retirada_socio: 'Retirada/consumo dos sócios', brinde: 'Brinde/degustação/doação', venda_custo: 'Venda a preço de custo' };
const PURPOSE_LABEL = { brinde: 'Brinde', degustacao: 'Degustação para clientes', doacao: 'Doação' } as const;
const NFCE: Record<string, string> = { dinheiro: '01', credito: '03', debito: '04', pix: '17', transferencia: '18', boleto: '15' };
const elevate = (a: Actor, ...p: string[]): Actor => ({ ...a, permissions: [...new Set([...a.permissions, ...p])] });
const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '');
const OWNER_ONLY = 'Somente os Proprietários podem dar baixa a preço de custo.';

/** Sócios cadastrados = usuários com perfil Proprietário ativos. */
function activeOwners(db: { query: ReturnType<typeof getPool>['query'] }) {
  return db.query<{ id: string; name: string }>(
    `SELECT u.id, u.name FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'PROPRIETARIO' AND u.is_active AND u.deleted_at IS NULL ORDER BY u.name`,
  );
}

export async function createCostOut(actor: Actor, input: CostOutInput) {
  requireOwnerActor(actor, OWNER_ONLY);
  const result = await withTransaction(async (db) => {
    const dup = (await db.query<{ id: string }>('SELECT id FROM cost_outs WHERE idempotency_key = $1', [input.idempotencyKey])).rows[0];
    if (dup) return { id: dup.id, saleId: null as string | null, duplicate: true };
    if (!input.items.length) throw Errors.badRequest('Inclua ao menos um produto.');
    if (input.kind === 'brinde' && !input.purpose) throw Errors.badRequest('Informe se é brinde, degustação ou doação.');
    if (input.kind === 'brinde' && input.payment) throw Errors.badRequest('Degustação, brinde e doação são sempre sem pagamento. Pagamento só na retirada dos sócios.');
    if (input.kind !== 'venda_custo' && !input.payment && !input.beneficiary?.trim() && !input.notes?.trim()) {
      throw Errors.badRequest(input.kind === 'retirada_socio' ? 'Informe qual sócio retirou.' : 'Informe para quem/para quê (ex.: evento, instituição).');
    }
    if (input.kind === 'retirada_socio') {
      const names = (await activeOwners(db as never)).rows.map((o) => o.name);
      if (!input.beneficiary?.trim() || !names.includes(input.beneficiary.trim())) throw Errors.badRequest(`Escolha o sócio que retirou (${[...new Set(names)].slice(0, 10).join(', ') || 'nenhum Proprietário ativo cadastrado'}).`);
    }
    const loc = (await db.query<{ id: string; code: string; name: string }>('SELECT id, code, name FROM locations WHERE id = $1', [input.locationId])).rows[0];
    if (!loc) throw Errors.badRequest('Local de estoque inválido.');
    const ids = [...new Set(input.items.map((i) => i.productId))];
    const prods = new Map((await db.query<{ id: string; internal_code: string; barcode: string | null; name: string; unit_code: string; avg_cost: string | null; is_active: boolean }>(
      'SELECT id, internal_code, barcode, name, unit_code, avg_cost::text, is_active FROM products WHERE id = ANY($1::uuid[])', [ids],
    )).rows.map((p) => [p.id, p]));
    const lines = input.items.map((it, idx) => {
      const p = prods.get(it.productId);
      if (!p || !p.is_active) throw Errors.businessRule('Produto inexistente ou inativo.');
      if (!(Number(it.quantity) > 0)) throw Errors.badRequest(`Quantidade inválida para "${p.name}".`);
      if (!p.avg_cost || Number(p.avg_cost) <= 0) throw Errors.businessRule(`"${p.name}" está sem custo no estoque: lance a entrada com custo (compra ou estoque inicial) antes da baixa a preço de custo.`);
      const priceCents = Math.round(Number(p.avg_cost) * 100); // custo médio arredondado ao centavo
      return { no: idx + 1, p, qty: it.quantity, priceCents, lineCents: Math.round(Number(it.quantity) * priceCents) };
    });
    const who = input.beneficiary?.trim() || null;
    const notes = input.notes?.trim() || null;
    const owner = elevate(actor, 'stock.adjust', 'stock.move', 'finance.manage');

    // sem pagamento (só retirada/brinde): apenas a saída do estoque ao custo
    if (input.kind !== 'venda_custo' && !input.payment) {
      const reason = [input.kind === 'brinde' ? PURPOSE_LABEL[input.purpose!] : 'Retirada/consumo dos sócios', who, notes].filter(Boolean).join(' — ');
      // estoque central = total dos freezers: a baixa sai dos freezers (e, por último, do saldo antigo do central)
      const from = await expandCentral(db as never, [loc.id]);
      const outLines = from.length === 1
        ? lines.map((l) => ({ productId: l.p.id, quantity: l.qty, fromLocationId: loc.id }))
        : (await Promise.all(lines.map((l) => distributeOut(db as never, { id: l.p.id, name: l.p.name }, l.qty, from)))).flat();
      const mv = await createMovement(db as never, owner, {
        type: input.kind, reason, referenceDoc: 'Baixa a preço de custo', idempotencyKey: `custo:${input.idempotencyKey}`,
        lines: outLines,
      }, { skipPermission: true });
      const total = (await db.query<{ t: string }>('SELECT coalesce(round(sum(quantity * unit_cost), 2), 0)::text AS t FROM stock_movement_lines WHERE movement_id = $1', [mv.id])).rows[0]!.t;
      const id = (await db.query<{ id: string }>(
        `INSERT INTO cost_outs (kind, purpose, beneficiary, location_id, total_cost, movement_id, notes, idempotency_key, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [input.kind, input.kind === 'brinde' ? input.purpose : null, who, loc.id, total, mv.id, notes, input.idempotencyKey, actor.userId],
      )).rows[0]!.id;
      await writeAudit(db, actor.audit, { action: `costout.${input.kind}`, entity: 'cost_out', entityId: id, metadata: { reason, total, location: loc.code, movement: mv.number } });
      return { id, saleId: null, duplicate: false };
    }

    // ---------------- com pagamento (venda, ou retirada/brinde pagos): venda ao custo (estoque, caixa/conta, NFC-e)
    const label = input.kind === 'venda_custo' ? 'Venda a preço de custo'
      : input.kind === 'retirada_socio' ? 'Retirada do sócio paga ao custo' : `${PURPOSE_LABEL[input.purpose!]} pago ao custo`;
    const pay = input.payment;
    if (!pay) throw Errors.badRequest('Informe a forma de pagamento.');
    if (!who || who.length < 2) throw Errors.badRequest('Informe o nome de quem está pagando.');
    const methods = new Set((await db.query<{ code: string }>('SELECT code FROM payment_methods WHERE is_active')).rows.map((r) => r.code));
    const doc = digits(input.customerDocument);
    if (doc && doc.length !== 11 && doc.length !== 14) throw Errors.badRequest('CPF/CNPJ do comprador inválido.');
    const total = lines.reduce((t, l) => t + l.lineCents, 0);
    if (total <= 0) throw Errors.badRequest('Total da venda zerado.');

    // caixa aberto: a venda entra na sessão do caixa (dinheiro na gaveta; cartão/Pix na consolidação diária)
    let terminal: { id: string; code: string; cash_account_id: string } | null = null;
    let sessionId: string | null = null;
    let cash = 0; let nonCash = 0;
    if (pay.destination === 'caixa') {
      terminal = (await db.query<{ id: string; code: string; cash_account_id: string; is_active: boolean }>(
        'SELECT id, code, cash_account_id, is_active FROM pos_terminals WHERE id = $1 FOR SHARE', [pay.terminalId],
      )).rows[0] ?? null;
      if (!terminal) throw Errors.notFound('Caixa não encontrado.');
      sessionId = (await db.query<{ id: string }>(`SELECT id FROM cash_sessions WHERE account_id = $1 AND status = 'aberta' FOR SHARE`, [terminal.cash_account_id])).rows[0]?.id ?? null;
      if (!sessionId) throw Errors.businessRule(`O caixa ${terminal.code} não está aberto. Abra o caixa ou lance direto numa conta.`);
      if (!pay.payments.length) throw Errors.badRequest('Informe a forma de pagamento.');
      for (const p of pay.payments) {
        if (!methods.has(p.methodCode)) throw Errors.badRequest(`Forma de pagamento inválida: ${p.methodCode}.`);
        const v = toCents(p.amount);
        if (v <= 0) throw Errors.badRequest('Valor de pagamento deve ser positivo.');
        if (p.methodCode === 'dinheiro') cash += v; else nonCash += v;
      }
      if (nonCash > total) throw Errors.businessRule('Pagamentos em cartão/Pix maiores que o total da venda.');
      if (nonCash + cash < total) throw Errors.businessRule(`Falta receber R$ ${fromCents(total - nonCash - cash).replace('.', ',')}.`);
    } else if (!methods.has(pay.methodCode)) throw Errors.badRequest('Forma de pagamento inválida.');

    const conn = (await db.query<{ id: string; is_enabled: boolean }>(`SELECT id, is_enabled FROM pdv_connectors WHERE provider = 'eskimo' AND mode = 'custo'`)).rows[0];
    if (!conn) throw Errors.businessRule('Canal de vendas a preço de custo não encontrado.');
    if (!conn.is_enabled) await db.query('UPDATE pdv_connectors SET is_enabled = true WHERE id = $1', [conn.id]);
    const number = (await db.query<{ n: string }>(`SELECT nextval('cost_sale_number_seq')::text AS n`)).rows[0]!.n;
    const operator = (await db.query<{ name: string }>('SELECT name FROM users WHERE id = $1', [actor.userId])).rows[0]?.name ?? null;
    const saleId = (await db.query<{ id: string }>(
      `INSERT INTO sales (connector_id, external_id, document_model, document_number, document_series, sold_at, gross_amount, discount_amount, other_amount,
                          net_amount, status, operator_name, stock_status, created_by, customer_name, customer_document, stock_location_id, pos_terminal_id, cash_session_id)
       VALUES ($1, $2, 'CUSTO', $3, 'CT', now(), $4, 0, 0, $4, 'concluida', $5, 'pendente', $6, $7, $8, $9, $10, $11) RETURNING id`,
      [conn.id, `custo:${input.idempotencyKey}`, number, fromCents(total), operator, actor.userId, who, doc || null, loc.id, terminal?.id ?? null, sessionId],
    )).rows[0]!.id;
    for (const l of lines) {
      await db.query(
        `INSERT INTO sale_items (sale_id, line_no, external_code, ean, description, unit, quantity, unit_price, gross_amount, discount_amount, net_amount, product_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, $9, $10)`,
        [saleId, l.no, l.p.internal_code, l.p.barcode, l.p.name, l.p.unit_code, l.qty, fromCents(l.priceCents), fromCents(l.lineCents), l.p.id],
      );
    }
    const cat = (await db.query<{ id: string }>(
      `SELECT id FROM financial_categories WHERE kind = 'receita' AND dre_group = 'receita_vendas' AND is_active ORDER BY (name = 'Vendas') DESC, created_at LIMIT 1`,
    )).rows[0];
    if (!cat) throw Errors.businessRule('Cadastre uma categoria de receita de vendas no Financeiro.');
    const receive = (amountCents: number, methodCode: string, accountId: string, keySuffix: string) => createTitleInDb(db, owner, {
      direction: 'receber', description: `${label} nº ${number} — ${who}${terminal ? ` (caixa ${terminal.code})` : ''}`, categoryId: cat.id, counterparty: who,
      document: `Venda custo ${number}`, paymentMethodCode: methodCode, competenceDate: todaySP(), totalAmount: fromCents(amountCents),
      idempotencyKey: `custo:${saleId}${keySuffix}`, sourceType: 'pdv', sourceId: saleId, notes,
      plan: { count: 1, firstDueDate: todaySP() }, settleNow: { accountId },
    });
    if (pay.destination === 'caixa') {
      for (const p of pay.payments.filter((x) => x.methodCode !== 'dinheiro')) {
        await db.query(`INSERT INTO sale_payments (sale_id, nfce_code, method_code, amount) VALUES ($1, $2, $3, $4)`,
          [saleId, NFCE[p.methodCode] ?? '99', p.methodCode, fromCents(toCents(p.amount))]);
      }
      const change = nonCash + cash - total;
      const cashKept = cash - change;
      if (cashKept > 0) {
        const t = await receive(cashKept, 'dinheiro', terminal!.cash_account_id, ':dinheiro');
        await db.query(`INSERT INTO sale_payments (sale_id, nfce_code, method_code, amount, change_amount, settled_title_id) VALUES ($1, '01', 'dinheiro', $2, $3, $4)`,
          [saleId, fromCents(cashKept), fromCents(change), t.id]);
      }
      // cartão/Pix: entram na consolidação diária (contas a receber com prazo e taxa da forma de pagamento)
      if (nonCash === 0) await db.query('UPDATE sales SET consolidated_at = now() WHERE id = $1', [saleId]);
    } else {
      const t = await receive(total, pay.methodCode, pay.accountId, '');
      await db.query(
        `INSERT INTO sale_payments (sale_id, nfce_code, method_code, amount, change_amount, settled_title_id) VALUES ($1, $2, $3, $4, 0, $5)`,
        [saleId, NFCE[pay.methodCode] ?? '99', pay.methodCode, fromCents(total), t.id],
      );
      await db.query('UPDATE sales SET consolidated_at = now() WHERE id = $1', [saleId]); // recebível já criado aqui
    }
    const stock = await allocateSale(db, owner, saleId);
    if (stock !== 'alocada') {
      const why = (await db.query<{ r: string | null }>('SELECT stock_pending_reason AS r FROM sales WHERE id = $1', [saleId])).rows[0]?.r;
      throw Errors.businessRule(why ? `Não foi possível baixar o estoque: ${why}` : 'Não foi possível baixar o estoque deste local.');
    }
    const mvId = (await db.query<{ m: string }>('SELECT stock_movement_id AS m FROM sales WHERE id = $1', [saleId])).rows[0]!.m;
    const id = (await db.query<{ id: string }>(
      `INSERT INTO cost_outs (kind, purpose, beneficiary, location_id, total_cost, movement_id, sale_id, notes, idempotency_key, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [input.kind, input.kind === 'brinde' ? input.purpose : null, who, loc.id, fromCents(total), mvId, saleId, notes, input.idempotencyKey, actor.userId],
    )).rows[0]!.id;
    await writeAudit(db, actor.audit, { action: `costout.${input.kind}`, entity: 'cost_out', entityId: id, metadata: { label, number, total: fromCents(total), buyer: who, location: loc.code, payment: pay, terminal: terminal?.code ?? null } });
    return { id, saleId, duplicate: false };
  });
  if (result.saleId) await emitForSale(result.saleId).catch(() => null);
  return getCostOut(result.id);
}

const SELECT = `
  SELECT c.id, c.number::text, c.kind, c.purpose, c.beneficiary, c.total_cost::text, c.notes, c.created_at, c.sale_id, c.movement_id,
         u.name AS created_by_name, l.code AS location_code, l.name AS location_name,
         s.document_number AS sale_number, s.customer_document,
         CASE WHEN c.sale_id IS NOT NULL THEN s.status = 'cancelada'
              ELSE EXISTS (SELECT 1 FROM stock_movements r WHERE r.reverses_movement_id = c.movement_id) END AS cancelled,
         coalesce(s.cancel_reason, (SELECT r.reason FROM stock_movements r WHERE r.reverses_movement_id = c.movement_id)) AS cancel_reason,
         d.status AS fiscal_status, d.id AS fiscal_id, d.last_error AS fiscal_error,
         (SELECT string_agg(pm.name || ' ' || replace(p.amount::text, '.', ','), ' + ' ORDER BY pm.name) FROM sale_payments p JOIN payment_methods pm ON pm.code = p.method_code WHERE p.sale_id = c.sale_id) AS payment,
         (SELECT pt.code FROM pos_terminals pt WHERE pt.id = s.pos_terminal_id) AS terminal_code,
         coalesce((SELECT json_agg(json_build_object('product', p.name, 'code', p.internal_code, 'unit', p.unit_code, 'quantity', x.quantity::text,
                                                     'unitCost', round(x.unit_cost, 2)::text, 'total', round(x.quantity * x.unit_cost, 2)::text) ORDER BY p.name)
                   FROM stock_movement_lines x JOIN products p ON p.id = x.product_id WHERE x.movement_id = c.movement_id), '[]') AS items
  FROM cost_outs c JOIN users u ON u.id = c.created_by JOIN locations l ON l.id = c.location_id
  LEFT JOIN sales s ON s.id = c.sale_id LEFT JOIN fiscal_documents d ON d.sale_id = c.sale_id`;

export async function getCostOut(id: string) {
  const r = (await getPool().query(`${SELECT} WHERE c.id = $1`, [id])).rows[0];
  if (!r) throw Errors.notFound('Baixa não encontrada.');
  return { ...r, fiscal: r.sale_id ? await documentForSale(r.sale_id) : null };
}

export async function listCostOuts(from: string | null, to: string | null, kind: string | null) {
  const { rows } = await getPool().query(
    `${SELECT} WHERE ($1::date IS NULL OR (c.created_at AT TIME ZONE 'America/Sao_Paulo')::date >= $1::date)
       AND ($2::date IS NULL OR (c.created_at AT TIME ZONE 'America/Sao_Paulo')::date <= $2::date) AND ($3::text IS NULL OR c.kind = $3)
     ORDER BY c.created_at DESC LIMIT 500`, [from, to, kind],
  );
  const totals: Record<string, string> = {};
  for (const k of Object.keys(KIND_LABEL)) totals[k] = fromCents(rows.filter((r) => r.kind === k && !r.cancelled).reduce((t, r) => t + toCents(r.total_cost), 0));
  return { rows, totals };
}

/** Cancela a baixa: estorna o estoque (e, na venda, o recebimento e a NFC-e). Nada é apagado. */
export async function cancelCostOut(actor: Actor, id: string, reason: string) {
  requireOwnerActor(actor, OWNER_ONLY);
  await withTransaction(async (db) => {
    const c = (await db.query<{ number: string; kind: CostOutKind; movement_id: string | null; sale_id: string | null }>(
      'SELECT number::text, kind, movement_id, sale_id FROM cost_outs WHERE id = $1 FOR UPDATE', [id],
    )).rows[0];
    if (!c) throw Errors.notFound('Baixa não encontrada.');
    const why = `Cancelamento da baixa a custo nº ${c.number}: ${reason}`;
    const owner = elevate(actor, 'stock.adjust', 'finance.manage');
    if (!c.sale_id) {
      if ((await db.query('SELECT 1 FROM stock_movements WHERE reverses_movement_id = $1', [c.movement_id])).rowCount) throw Errors.conflict('Baixa já cancelada.');
      await reverseMovement(db as never, owner, c.movement_id!, why);
    } else {
      const s = (await db.query<{ status: string; stock_status: string; stock_movement_id: string | null }>(
        'SELECT status, stock_status, stock_movement_id FROM sales WHERE id = $1 FOR UPDATE', [c.sale_id],
      )).rows[0]!;
      if (s.status === 'cancelada') throw Errors.conflict('Baixa já cancelada.');
      const consolidated = (await db.query(
        `SELECT 1 FROM sales v JOIN sale_payments p ON p.sale_id = v.id WHERE v.id = $1 AND v.consolidated_at IS NOT NULL AND p.settled_title_id IS NULL`, [c.sale_id],
      )).rowCount;
      if (consolidated) throw Errors.businessRule('O cartão/Pix desta venda já entrou em Contas a receber (consolidação diária). Ajuste o recebível no Financeiro antes de cancelar.');
      for (const p of (await db.query<{ settled_title_id: string }>('SELECT settled_title_id FROM sale_payments WHERE sale_id = $1 AND settled_title_id IS NOT NULL', [c.sale_id])).rows) {
        const tx = (await db.query<{ transaction_id: string }>(
          `SELECT st.transaction_id FROM installment_settlements st JOIN financial_installments i ON i.id = st.installment_id
           WHERE i.title_id = $1 AND NOT EXISTS (SELECT 1 FROM financial_transactions r WHERE r.reverses_id = st.transaction_id)`, [p.settled_title_id],
        )).rows;
        for (const t of tx) await reverseTransactionInDb(db as never, owner, t.transaction_id, why);
        await cancelTitleInDb(db as never, owner, p.settled_title_id, why);
      }
      if (s.stock_status === 'alocada' && s.stock_movement_id) {
        const mv = await reverseMovement(db as never, owner, s.stock_movement_id, why);
        await db.query(`UPDATE sales SET stock_status = 'estornada', stock_reverse_movement_id = $2 WHERE id = $1`, [c.sale_id, mv.id]);
      }
      await db.query(`UPDATE sales SET status = 'cancelada', cancelled_at = now(), cancel_reason = $2, cancelled_by = $3 WHERE id = $1`, [c.sale_id, reason, actor.userId]);
      // NFC-e autorizada: cancela na SEFAZ por último (se recusar, nada é desfeito)
      await cancelDocumentInDb(db, c.sale_id, reason, actor.userId);
    }
    await writeAudit(db, actor.audit, { action: 'costout.cancelled', entity: 'cost_out', entityId: id, metadata: { number: c.number, kind: c.kind, reason } });
  });
  return getCostOut(id);
}

/** O que a tela precisa: produtos com custo, locais com saldo, contas e formas de pagamento. */
export async function costOutOptions() {
  const db = getPool();
  const [products, locations, accounts, methods, terminals, owners] = await Promise.all([
    db.query(`SELECT id, internal_code, barcode, brand, name, unit_code, round(avg_cost, 2)::text AS avg_cost, sale_price::text FROM products WHERE is_active ORDER BY name`),
    db.query(LOCATIONS_WITH_STOCK_SQL),
    db.query(`SELECT id, name FROM financial_accounts WHERE is_active ORDER BY name`),
    db.query(`SELECT code, name FROM payment_methods WHERE is_active ORDER BY name`),
    db.query(`SELECT t.id, t.code, t.name, s.number::text AS session_number, u.name AS opened_by_name
              FROM pos_terminals t JOIN cash_sessions s ON s.account_id = t.cash_account_id AND s.status = 'aberta' LEFT JOIN users u ON u.id = s.opened_by
              WHERE t.is_active ORDER BY t.code`),
    activeOwners(db),
  ]);
  return { products: products.rows, locations: locations.rows, accounts: accounts.rows, methods: methods.rows, openTerminals: terminals.rows, owners: owners.rows };
}
