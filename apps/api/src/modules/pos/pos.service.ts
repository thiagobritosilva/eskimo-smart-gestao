import { randomUUID } from 'node:crypto';
import { prepareExchange, recordExchange, type ExchangeInput } from './exchange.service.js';
import { getPool, withTransaction } from '../../db/pool.js';
import { requireOwnerActor } from '../../lib/actor.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { verifyPassword } from '../../lib/crypto.js';
import { addDays, fromCents, toCents, todaySP } from '../../lib/money.js';
import { OWNER_ROLE } from '../auth/permissions.js';
import {
  cancelCashSessionInDb, cancelTitleInDb, cashHandoverInDb, toCentsSigned, closeCashSessionInDb, externalCashInDb, type Denomination, createAccount, createTitleInDb, openCashSession, retireCashAccountInDb, reverseTransactionInDb, settleInDb, undoCashSaleSettlementInDb,
} from '../finance/finance.service.js';
import { allocateSale } from '../pdv/pdv.service.js';
import { createCostOut } from '../costout/costout.service.js';
import { cancelDocumentInDb, documentForSale, emitForSale } from '../fiscal/nfce.service.js';
import { reverseMovement, type Actor } from '../stock/stock.service.js';
import { lockOrderForSale } from './orders.service.js';
import { normRg, upsertPosClient, type ClientDetails } from './clients.js';

/**
 * Frente de caixa (PDV próprio).
 * - Venda: itens pelo código de barras (GTIN), preço do cadastro (o navegador não define preço), desconto com limite,
 *   pagamentos (dinheiro com troco, Pix, débito, crédito, dividido).
 * - Ao finalizar: grava a venda (mesmas tabelas das vendas do PDV), o DINHEIRO entra na hora no caixa (título quitado
 *   na conta do caixa, dentro da sessão aberta), cartão/Pix viram recebíveis na consolidação diária, e o estoque baixa
 *   pelas regras (produto/categoria) ou pelos locais do caixa.
 * - Idempotente: a mesma venda enviada duas vezes (internet instável) não duplica.
 * - Sem emissão de documento fiscal nesta etapa.
 */

const need = (actor: Actor, perm: string) => {
  if (!actor.permissions.includes(perm)) throw Errors.forbidden();
};
/** Operações internas que o caixa faz em nome do operador (registradas na auditoria com o usuário real). */
const elevate = (actor: Actor, ...perms: string[]): Actor => ({ ...actor, permissions: [...new Set([...actor.permissions, ...perms])] });

/** Desconto acima deste percentual exige o Proprietário. */
export const MAX_OPERATOR_DISCOUNT = 10;
const NFCE_CODE: Record<string, string> = { dinheiro: '01', credito: '03', debito: '04', pix: '17', transferencia: '18', boleto: '15' };

async function connectorId(db: { query: typeof getPool extends () => infer P ? P extends { query: infer Q } ? Q : never : never }) {
  const r = await db.query<{ id: string }>(`SELECT id FROM pdv_connectors WHERE provider = 'eskimo' AND mode = 'caixa' LIMIT 1`);
  if (!r.rows[0]) throw Errors.businessRule('Conector do caixa não encontrado.');
  return r.rows[0].id;
}

// ------------------------------------------------------------------ terminais
export async function listTerminals() {
  const { rows } = await getPool().query(
    `SELECT t.id, t.code, t.name, t.cash_account_id, a.name AS cash_account_name, t.location_ids, t.is_active,
            (SELECT array_agg(l.code ORDER BY array_position(t.location_ids, l.id)) FROM locations l WHERE l.id = ANY(t.location_ids)) AS location_codes,
            (SELECT jsonb_build_object('id', s.id, 'number', s.number, 'opened_at', s.opened_at, 'opened_by', u.name, 'opened_by_id', s.opened_by)
               FROM cash_sessions s LEFT JOIN users u ON u.id = s.opened_by WHERE s.account_id = t.cash_account_id AND s.status = 'aberta') AS open_session
     FROM pos_terminals t JOIN financial_accounts a ON a.id = t.cash_account_id
     WHERE t.deleted_at IS NULL
     ORDER BY t.code`,
  );
  return rows;
}

export interface TerminalInput { code?: string | null; name?: string | null; locationIds?: string[] | null; cashAccountId?: string | null; openingCash?: string | null }

export async function createTerminal(actor: Actor, rawInput: TerminalInput) {
  need(actor, 'pos.operate');
  // quem só opera caixa (funcionário, estoquista) cadastra com o padrão: código/nome automáticos, estoque geral,
  // gaveta nova vazia. Opções avançadas (nome, código, estoque, conta) só gerente/proprietário.
  const input: TerminalInput = actor.permissions.includes('pos.manage') ? rawInput : {};
  // código e nome automáticos: CX01/Caixa 1, CX02/Caixa 2… (o próximo número livre)
  const used = (await getPool().query<{ code: string; name: string }>('SELECT code, name FROM pos_terminals')).rows;
  let n = 1;
  while (used.some((t) => t.code === `CX${String(n).padStart(2, '0')}` || t.name.toLowerCase() === `caixa ${n}`)) n++;
  const code = input.code?.trim().toUpperCase() || `CX${String(n).padStart(2, '0')}`;
  const name = input.name?.trim() || `Caixa ${n}`;
  if (used.some((t) => t.code === code)) throw Errors.conflict(`Já existe o caixa ${code}.`);
  // estoque das vendas: padrão = estoque geral (central)
  let locationIds = input.locationIds?.length ? input.locationIds : null;
  if (!locationIds) {
    const central = (await getPool().query<{ id: string }>(`SELECT id FROM locations WHERE kind = 'central' ORDER BY sort_order LIMIT 1`)).rows[0];
    if (!central) throw Errors.businessRule('Estoque central não encontrado.');
    locationIds = [central.id];
  }
  let accountId = input.cashAccountId ?? null;
  if (!accountId) {
    // cria a conta "caixa" deste terminal com o fundo de troco informado
    // a gaveta começa vazia: o dinheiro é informado por quem abre o caixa (fundo de troco do turno)
    const acc = await createAccount(elevate(actor, 'finance.manage'), {
      kind: 'caixa', name: `${name} (${code})`, openingBalance: input.openingCash ?? '0.00', openingDate: todaySP(), allowNegative: false,
    });
    accountId = acc.id;
  }
  return withTransaction(async (db) => {
    const acc = (await db.query<{ kind: string }>('SELECT kind FROM financial_accounts WHERE id = $1', [accountId])).rows[0];
    if (!acc || acc.kind !== 'caixa') throw Errors.badRequest('A conta do terminal deve ser do tipo caixa.');
    const locs = await db.query('SELECT 1 FROM locations WHERE id = ANY($1::uuid[])', [locationIds]);
    if (locs.rowCount !== new Set(locationIds).size) throw Errors.badRequest('Local de estoque inválido.');
    const { rows } = await db.query<{ id: string; code: string; name: string }>(
      `INSERT INTO pos_terminals (code, name, cash_account_id, location_ids, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id, code, name`,
      [code, name, accountId, locationIds, actor.userId],
    );
    // com um caixa cadastrado, as vendas do caixa passam a contar como fonte de vendas (dashboard/relatórios)
    await db.query(`UPDATE pdv_connectors SET is_enabled = true WHERE provider = 'eskimo' AND mode = 'caixa' AND NOT is_enabled`);
    await writeAudit(db, actor.audit, { action: 'pos.terminal_created', entity: 'pos_terminal', entityId: rows[0]!.id, after: { ...input, code, name, locationIds, cashAccountId: accountId } });
    return rows[0]!;
  });
}

export async function updateTerminal(actor: Actor, id: string, input: { name?: string; locationIds?: string[]; isActive?: boolean }) {
  need(actor, 'pos.manage');
  return withTransaction(async (db) => {
    const before = (await db.query('SELECT * FROM pos_terminals WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!before) throw Errors.notFound('Caixa não encontrado.');
    if (input.locationIds) {
      const locs = await db.query('SELECT 1 FROM locations WHERE id = ANY($1::uuid[])', [input.locationIds]);
      if (locs.rowCount !== new Set(input.locationIds).size) throw Errors.badRequest('Local de estoque inválido.');
    }
    await db.query(
      `UPDATE pos_terminals SET name = coalesce($2, name), location_ids = coalesce($3, location_ids), is_active = coalesce($4, is_active) WHERE id = $1`,
      [id, input.name?.trim() ?? null, input.locationIds ?? null, input.isActive ?? null],
    );
    const after = (await db.query('SELECT * FROM pos_terminals WHERE id = $1', [id])).rows[0];
    await writeAudit(db, actor.audit, { action: 'pos.terminal_updated', entity: 'pos_terminal', entityId: id, before, after });
    return after;
  });
}

async function terminalWithSession(db: Parameters<typeof allocateSale>[0] | ReturnType<typeof getPool>, id: string, lock = false) {
  const t = (await db.query<{ id: string; code: string; name: string; cash_account_id: string; location_ids: string[]; is_active: boolean }>(
    `SELECT id, code, name, cash_account_id, location_ids, is_active FROM pos_terminals WHERE id = $1 ${lock ? 'FOR SHARE' : ''}`, [id],
  )).rows[0];
  if (!t) throw Errors.notFound('Caixa não encontrado.');
  const s = (await db.query<{ id: string; number: string; opened_by: string; opened_by_name: string | null; opened_at: string }>(
    `SELECT s.id, s.number::text, s.opened_by, u.name AS opened_by_name, s.opened_at
     FROM cash_sessions s LEFT JOIN users u ON u.id = s.opened_by WHERE s.account_id = $1 AND s.status = 'aberta'`, [t.cash_account_id],
  )).rows[0] ?? null;
  return { terminal: t, session: s };
}

/** Situação do caixa para a tela: sessão aberta e resumo das vendas da sessão. */
export async function terminalState(id: string) {
  const db = getPool();
  const { terminal, session } = await terminalWithSession(db, id);
  let summary = null;
  if (session) {
    const { rows } = await db.query<{ method_code: string; method_name: string; amount: string; count: number }>(
      `SELECT p.method_code, pm.name AS method_name, sum(p.amount)::text AS amount, count(DISTINCT s.id)::int AS count
       FROM sales s JOIN sale_payments p ON p.sale_id = s.id JOIN payment_methods pm ON pm.code = p.method_code
       WHERE s.cash_session_id = $1 AND s.status = 'concluida' GROUP BY 1, 2 ORDER BY 2`,
      [session.id],
    );
    const totals = (await db.query<{ sales: number; total: string; cancelled: number }>(
      `SELECT count(*) FILTER (WHERE status = 'concluida')::int AS sales, coalesce(sum(net_amount) FILTER (WHERE status = 'concluida'), 0)::text AS total,
              count(*) FILTER (WHERE status = 'cancelada')::int AS cancelled
       FROM sales WHERE cash_session_id = $1`, [session.id],
    )).rows[0]!;
    const ifood = (await db.query<{ count: number; amount: string }>(
      `SELECT count(*)::int AS count, coalesce(sum(items_amount - store_discount), 0)::text AS amount FROM ifood_orders WHERE cash_session_id = $1 AND cancelled_at IS NULL`, [session.id],
    )).rows[0]!;
    summary = { ...totals, byMethod: rows, ifood };
  }
  return { terminal, session, summary };
}

export async function openSession(actor: Actor, terminalId: string, counted: string) {
  need(actor, 'pos.operate');
  const { terminal } = await terminalWithSession(getPool(), terminalId);
  if (!terminal.is_active) throw Errors.businessRule('Caixa inativo.');
  // um operador só pode ter um caixa aberto por vez (a conferência é por pessoa)
  const mine = (await getPool().query<{ name: string }>(
    `SELECT t.name FROM cash_sessions s JOIN pos_terminals t ON t.cash_account_id = s.account_id WHERE s.status = 'aberta' AND s.opened_by = $1`, [actor.userId],
  )).rows[0];
  if (mine) throw Errors.businessRule(`Você já tem o ${mine.name} aberto. Feche e confira aquele caixa antes de abrir outro.`);
  return openCashSession(elevate(actor, 'finance.cash'), terminal.cash_account_id, counted, `Abertura do ${terminal.name}`, { adoptCounted: true });
}

/** Fechamento "às cegas": o operador informa o dinheiro contado; o sistema calcula a diferença e registra quebra/sobra. */
/** Fundo de troco que fica no caixa no fechamento (Configurações do caixa). */
export async function getPosParams(db: { query: ReturnType<typeof getPool>['query'] } = getPool()) {
  const v = (await db.query<{ value: { cashFund?: string } }>(`SELECT value FROM app_settings WHERE key = 'pos.params'`)).rows[0]?.value ?? {};
  return { cashFund: v.cashFund ?? '100.00' };
}

export async function setPosParams(actor: Actor, input: { cashFund: string }) {
  if (!actor.permissions.includes('pos.manage') && !actor.permissions.includes('finance.manage')) throw Errors.forbidden();
  return withTransaction(async (db) => {
    const before = await getPosParams(db as never);
    await db.query(`INSERT INTO app_settings (key, value, updated_by) VALUES ('pos.params', $1, $2)
                    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [JSON.stringify(input), actor.userId]);
    await writeAudit(db, actor.audit, { action: 'settings.updated', entity: 'app_settings', entityId: 'pos.params', before, after: input });
    return input;
  });
}

/** Totais vendidos no OUTRO sistema durante o turno (fase de implantação), informados no fechamento. */
export interface ExternalDeclaration { cash?: string | null; debit?: string | null; credit?: string | null; pix?: string | null; other?: string | null; salesCount?: number | null; notes?: string | null }

export interface MethodNote { methodCode: string; note: string }
export async function closeSession(actor: Actor, terminalId: string, counted: string, notes: string | null, denominations?: Denomination[] | null, external?: ExternalDeclaration | null, methodNotes?: MethodNote[] | null) {
  need(actor, 'pos.operate');
  const { terminal, session } = await terminalWithSession(getPool(), terminalId);
  if (!session) throw Errors.businessRule('O caixa já está fechado.');
  // fecha quem abriu; gerente/proprietário pode fechar o caixa de outro (ex.: operador esqueceu), com motivo
  const other = session.opened_by !== actor.userId;
  if (other && !actor.permissions.includes('pos.manage')) throw Errors.forbidden(`Este caixa foi aberto por ${session.opened_by_name ?? 'outro operador'}. Somente quem abriu, o gerente ou o proprietário pode fechá-lo.`);
  if (other && !notes?.trim()) throw Errors.badRequest(`Informe o motivo para fechar o caixa aberto por ${session.opened_by_name ?? 'outro operador'}.`);
  // contagem por cédula/moeda (opcional) precisa bater com o total informado
  const dens = (denominations ?? []).filter((d) => d.qty > 0);
  if (dens.length) {
    const sum = dens.reduce((t, d) => t + toCents(d.value) * d.qty, 0);
    if (sum !== toCents(counted)) throw Errors.badRequest(`A soma das cédulas e moedas (R$ ${fromCents(sum).replace('.', ',')}) não confere com o total contado.`);
  }
  const fin = elevate(actor, 'finance.cash');
  const ext = external ? {
    cash: toCents(external.cash || '0'), debit: toCents(external.debit || '0'), credit: toCents(external.credit || '0'),
    pix: toCents(external.pix || '0'), other: toCents(external.other || '0'),
  } : null;
  const extTotal = ext ? ext.cash + ext.debit + ext.credit + ext.pix + ext.other : 0;
  return withTransaction(async (db) => {
    // vendas do outro sistema: registra a declaração e põe o dinheiro na gaveta ANTES de conferir (esperado = fundo + dinheiro)
    if (ext && extTotal > 0) {
      await db.query(
        `INSERT INTO cash_session_declarations (session_id, cash, debit, credit, pix, other, sales_count, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [session.id, fromCents(ext.cash), fromCents(ext.debit), fromCents(ext.credit), fromCents(ext.pix), fromCents(ext.other), external?.salesCount ?? null, external?.notes?.trim() || null, actor.userId],
      );
      if (ext.cash > 0) await externalCashInDb(db, fin, session.id, fromCents(ext.cash));
      await writeAudit(db, actor.audit, { action: 'pos.external_sales_declared', entity: 'cash_session', entityId: session.id,
        metadata: { cash: fromCents(ext.cash), debit: fromCents(ext.debit), credit: fromCents(ext.credit), pix: fromCents(ext.pix), other: fromCents(ext.other), total: fromCents(extTotal) } });
    }
    // comentários do caixa nas formas de pagamento (conferência automática): grava com o valor que o sistema mostrou
    const mnotes = (methodNotes ?? []).filter((n) => n.note.trim().length >= 3);
    if (mnotes.length) {
      const sums = await sessionMethodTotals(db, session.id);
      for (const n of mnotes) {
        const m = sums.find((x) => x.code === n.methodCode);
        if (!m) throw Errors.badRequest('Forma de pagamento do comentário não encontrada neste caixa.');
        await db.query(
          `INSERT INTO cash_session_method_notes (session_id, method_code, method_name, system_amount, system_count, note, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [session.id, m.code, m.name, m.amount, m.count, n.note.trim(), actor.userId],
        );
      }
      await writeAudit(db, actor.audit, { action: 'pos.method_notes', entity: 'cash_session', entityId: session.id, metadata: { notes: mnotes.map((n) => n.methodCode) } });
    }
    const r = await closeCashSessionInDb(db, fin, session.id, counted,
      other ? `Fechado por outro usuário (caixa de ${session.opened_by_name}): ${notes}` : notes ?? `Fechamento do ${terminal.name}`);
    // fica no caixa só o fundo de troco; o resto vai em envelope para o financeiro
    const fund = toCents((await getPosParams(db as never)).cashFund);
    const countedC = toCents(r.counted);
    const handoverC = Math.max(countedC - fund, 0);
    const keptC = countedC - handoverC;
    const handover = handoverC > 0 ? await cashHandoverInDb(db, fin, session.id, { amount: fromCents(handoverC), kept: fromCents(keptC), denominations: dens.length ? dens : null }) : null;
    return { ...r, sessionNumber: session.number, sessionId: session.id, cashFund: fromCents(fund), kept: fromCents(keptC), handover: handover ? { ...handover, amount: fromCents(handoverC) } : null,
      external: ext && extTotal > 0 ? { total: fromCents(extTotal) } : null };
  });
}

/** Proprietário: cancela a abertura feita por engano (sem nenhuma venda). O fundo de troco lançado é estornado. */
export async function cancelOpening(actor: Actor, terminalId: string, reason: string) {
  requireOwnerActor(actor, 'Somente o Proprietário pode cancelar a abertura de um caixa.');
  return withTransaction(async (db) => {
    const { terminal, session } = await terminalWithSession(db, terminalId, true);
    if (!session) throw Errors.businessRule('Este caixa não está aberto.');
    const sales = await db.query('SELECT 1 FROM sales WHERE cash_session_id = $1 LIMIT 1', [session.id]);
    if (sales.rowCount) throw Errors.businessRule('Este caixa já tem vendas: feche o caixa normalmente (vendas erradas são canceladas uma a uma).');
    await cancelCashSessionInDb(db, elevate(actor, 'finance.cash'), session.id, reason);
    await writeAudit(db, actor.audit, { action: 'pos.opening_cancelled', entity: 'pos_terminal', entityId: terminal.id, metadata: { session: session.number, openedBy: session.opened_by_name, reason } });
    return { cancelled: true, sessionNumber: session.number };
  });
}

/** Proprietário: exclui (oculta) um caixa. Nada é apagado: vendas e sessões antigas continuam nos relatórios. */
export async function deleteTerminal(actor: Actor, terminalId: string, reason: string) {
  requireOwnerActor(actor, 'Somente o Proprietário pode excluir um caixa.');
  return withTransaction(async (db) => {
    const before = (await db.query('SELECT * FROM pos_terminals WHERE id = $1 FOR UPDATE', [terminalId])).rows[0];
    if (!before || before.deleted_at) throw Errors.notFound('Caixa não encontrado.');
    const { session } = await terminalWithSession(db, terminalId);
    if (session) throw Errors.businessRule(`O caixa está aberto por ${session.opened_by_name ?? 'um operador'}. Feche ou cancele a abertura antes de excluir.`);
    const r = await retireCashAccountInDb(db, elevate(actor, 'finance.cash'), before.cash_account_id, before.name);
    await db.query('UPDATE pos_terminals SET is_active = false, deleted_at = now(), deleted_by = $2, delete_reason = $3 WHERE id = $1', [terminalId, actor.userId, reason]);
    await writeAudit(db, actor.audit, { action: 'pos.terminal_deleted', entity: 'pos_terminal', entityId: terminalId, before, metadata: { reason, cashMovedToStore: r.moved } });
    return { deleted: true, cashMovedToStore: r.moved };
  });
}

/**
 * Relatório do caixa (sessão): vendas separadas por forma de pagamento (dinheiro, Pix, débito, crédito…),
 * pedidos do iFood despachados pelo operador no turno, canceladas, sangrias/suprimentos e conferência do dinheiro.
 */
export async function sessionReport(sessionId: string) {
  const db = getPool();
  const s = (await db.query(
    `SELECT s.id, s.number::text, s.status, s.opened_at, s.closed_at, s.opening_counted::text, s.closing_expected::text, s.closing_counted::text,
            s.difference::text, s.notes, s.cancel_reason, a.name AS account_name, t.name AS terminal_name, t.code AS terminal_code,
            ou.name AS opened_by_name, cu.name AS closed_by_name
     FROM cash_sessions s JOIN financial_accounts a ON a.id = s.account_id LEFT JOIN pos_terminals t ON t.cash_account_id = s.account_id
     JOIN users ou ON ou.id = s.opened_by LEFT JOIN users cu ON cu.id = s.closed_by WHERE s.id = $1`, [sessionId],
  )).rows[0];
  if (!s) throw Errors.notFound('Sessão de caixa não encontrada.');
  // todas as formas principais aparecem, mesmo zeradas; outras só se houver venda
  const methods = (await db.query<{ code: string; name: string; count: number; amount: string }>(
    `SELECT pm.code, pm.name, count(DISTINCT x.sale_id)::int AS count, coalesce(sum(x.amount), 0)::text AS amount
     FROM payment_methods pm
     LEFT JOIN (SELECT p.method_code, p.sale_id, p.amount FROM sale_payments p JOIN sales v ON v.id = p.sale_id
                WHERE v.cash_session_id = $1 AND v.status = 'concluida') x ON x.method_code = pm.code
     GROUP BY pm.code, pm.name, pm.sort_order
     HAVING pm.code IN ('dinheiro', 'pix', 'debito', 'credito') OR count(x.sale_id) > 0
     ORDER BY CASE pm.code WHEN 'dinheiro' THEN 1 WHEN 'pix' THEN 2 WHEN 'debito' THEN 3 WHEN 'credito' THEN 4 ELSE 5 END, pm.sort_order`, [sessionId],
  )).rows;
  const sales = (await db.query<{ sales: number; total: string; discount: string; cancelled: number; cancelled_total: string; late: number; late_total: string; change: string }>(
    `SELECT count(*) FILTER (WHERE status = 'concluida')::int AS sales, coalesce(sum(net_amount) FILTER (WHERE status = 'concluida'), 0)::text AS total,
            coalesce(sum(discount_amount) FILTER (WHERE status = 'concluida'), 0)::text AS discount,
            count(*) FILTER (WHERE status = 'cancelada')::int AS cancelled, coalesce(sum(net_amount) FILTER (WHERE status = 'cancelada'), 0)::text AS cancelled_total,
            count(*) FILTER (WHERE status = 'concluida' AND late_reason IS NOT NULL)::int AS late, coalesce(sum(net_amount) FILTER (WHERE status = 'concluida' AND late_reason IS NOT NULL), 0)::text AS late_total,
            coalesce((SELECT sum(p.change_amount) FROM sale_payments p JOIN sales v ON v.id = p.sale_id WHERE v.cash_session_id = $1 AND v.status = 'concluida'), 0)::text AS change
     FROM sales WHERE cash_session_id = $1`, [sessionId],
  )).rows[0]!;
  const moves = (await db.query<{ kind: string; direction: string; amount: string; description: string; occurred_at: string }>(
    `SELECT kind, direction, amount::text, description, occurred_at FROM financial_transactions
     WHERE cash_session_id = $1 AND kind IN ('sangria', 'suprimento')
       -- o ajuste automático da abertura já está no "fundo de troco" (não listar de novo)
       AND description NOT LIKE 'Fundo de troco na abertura%' AND description NOT LIKE 'Retirada da gaveta antes da abertura%'
       AND description NOT LIKE 'Vendas em dinheiro do outro sistema%' -- aparece no bloco "outro sistema"
       AND NOT EXISTS (SELECT 1 FROM financial_transactions r WHERE r.reverses_id = financial_transactions.id)
     ORDER BY number`, [sessionId],
  )).rows;
  const ifoodOrders = (await db.query<{ order_code: string; sold_at: string; amount: string; items: string | null; cancelled: boolean }>(
    `SELECT o.order_code, o.sold_at, (o.items_amount - o.store_discount)::text AS amount, o.cancelled_at IS NOT NULL AS cancelled,
            (SELECT string_agg(i.description || ' × ' || trim(to_char(i.quantity, 'FM999999990.###')), '; ' ORDER BY i.line_no) FROM sale_items i WHERE i.sale_id = o.sale_id) AS items
     FROM ifood_orders o WHERE o.cash_session_id = $1 ORDER BY o.sold_at`, [sessionId],
  )).rows;
  const ifoodTotal = ifoodOrders.filter((o) => !o.cancelled).reduce((t, o) => t + toCents(o.amount), 0);
  const handover = (await db.query(
    `SELECT h.number::text, h.status, h.declared_amount::text, h.kept_amount::text, h.denominations, h.received_amount::text, h.difference::text, h.reason, h.confirmed_at, c.name AS confirmed_by_name
     FROM cash_handovers h LEFT JOIN users c ON c.id = h.confirmed_by WHERE h.session_id = $1`, [sessionId],
  )).rows[0] ?? null;
  const declared = (await db.query<{ cash: string; debit: string; credit: string; pix: string; other: string; total: string; sales_count: number | null; notes: string | null; created_at: string }>(
    `SELECT cash::text, debit::text, credit::text, pix::text, other::text, (cash + debit + credit + pix + other)::text AS total, sales_count, notes, created_at
     FROM cash_session_declarations WHERE session_id = $1`, [sessionId],
  )).rows[0] ?? null;
  const methodNotes = (await db.query(
    `SELECT n.id, n.method_code, n.method_name, n.system_amount::text, n.system_count, n.note, n.created_at, u.name AS by_name,
            n.resolved_at, ru.name AS resolved_by_name, n.resolution
     FROM cash_session_method_notes n JOIN users u ON u.id = n.created_by LEFT JOIN users ru ON ru.id = n.resolved_by
     WHERE n.session_id = $1 ORDER BY n.created_at`, [sessionId],
  )).rows;
  const recounts = (await db.query(
    `SELECT r.previous_counted::text, r.new_counted::text, r.adjustment::text, r.reason, r.created_at, u.name AS by_name
     FROM cash_session_recounts r JOIN users u ON u.id = r.created_by WHERE r.session_id = $1 ORDER BY r.created_at`, [sessionId],
  )).rows;
  const recount = recounts[recounts.length - 1] ?? null;
  // recebimentos de contas a receber que entraram NESTA gaveta (aluguel de carrinho, vendas a clientes…), fora as vendas do caixa
  const receipts = (await db.query(
    `SELECT t.id, t.number::text, t.amount::text, t.description, t.occurred_at, t.payment_method_code AS method_code, pm.name AS method_name,
            t.created_at > coalesce(cs.closed_at, 'infinity'::timestamptz) AS after_close,
            EXISTS (SELECT 1 FROM financial_transactions r WHERE r.reverses_id = t.id) AS reversed,
            (SELECT json_build_object('account', a.name, 'reason', m.reason, 'by', u.name, 'at', m.created_at)
               FROM cash_session_receipt_moves m JOIN financial_accounts a ON a.id = m.to_account_id JOIN users u ON u.id = m.created_by WHERE m.transaction_id = t.id) AS moved
     FROM financial_transactions t JOIN cash_sessions cs ON cs.id = t.cash_session_id LEFT JOIN payment_methods pm ON pm.code = t.payment_method_code
     WHERE t.cash_session_id = $1 AND t.kind = 'liquidacao' AND t.direction = 'entrada'
       -- fora o dinheiro das próprias vendas do caixa (título de origem 'pdv', mesmo depois de corrigido para cartão/Pix)
       AND NOT EXISTS (SELECT 1 FROM installment_settlements st JOIN financial_installments i ON i.id = st.installment_id
                       JOIN financial_titles ft ON ft.id = i.title_id
                       WHERE st.transaction_id = t.id AND (ft.source_type = 'pdv' OR EXISTS (SELECT 1 FROM sale_payments p WHERE p.settled_title_id = ft.id)))
     ORDER BY t.occurred_at`, [sessionId],
  )).rows;
  // depois do fechamento: correções que mudam o que devia estar na gaveta → esperado e diferença revisados
  const corrections = toCentsSigned((await db.query<{ v: string }>(
    `SELECT coalesce(sum(CASE t.direction WHEN 'entrada' THEN t.amount ELSE -t.amount END), 0)::text AS v
     FROM financial_transactions t JOIN cash_sessions s ON s.id = t.cash_session_id
     WHERE t.cash_session_id = $1 AND s.closed_at IS NOT NULL AND t.created_at > s.closed_at AND t.kind IN ('estorno', 'liquidacao')`, [sessionId],
  )).rows[0]!.v);
  const revised = s.closing_expected != null && s.closing_counted != null ? (() => {
    const expected = toCents(s.closing_expected) + corrections;
    const counted = toCents(recount?.new_counted ?? s.closing_counted);
    return { expected: fromCents(expected), counted: fromCents(counted), difference: fromCents(counted - expected),
      changed: corrections !== 0 || !!recount, corrections: fromCents(corrections) };
  })() : null;
  const lateCorrections = (await db.query(
    `SELECT v.document_number AS number, fm.name AS from_name, tm.name AS to_name, c.amount::text, c.reason, c.created_at, u.name AS by_name
     FROM sale_payment_corrections c JOIN sales v ON v.id = c.sale_id JOIN payment_methods fm ON fm.code = c.from_method JOIN payment_methods tm ON tm.code = c.to_method
     JOIN users u ON u.id = c.created_by JOIN cash_sessions cs ON cs.id = v.cash_session_id
     WHERE v.cash_session_id = $1 AND c.from_method = 'dinheiro' AND cs.closed_at IS NOT NULL AND c.created_at > cs.closed_at ORDER BY c.created_at`, [sessionId],
  )).rows;
  return {
    external: declared, methodNotes, recount, recounts, receipts, revised, lateCorrections,
    session: s, methods, sales, movements: moves.filter((m) => !m.description.startsWith('Entrega ao financeiro')), handover,
    saleList: await sessionSaleDetails(sessionId),
    ifood: { count: ifoodOrders.filter((o) => !o.cancelled).length, amount: fromCents(ifoodTotal), orders: ifoodOrders },
    grandTotal: fromCents(toCents(sales.total) + ifoodTotal + (declared ? toCents(declared.total) : 0)),
  };
}

// ------------------------------------------------------------------ produtos
const PRODUCT_COLS = `p.id, p.internal_code, p.barcode, p.name, p.unit_code, p.sale_price::text, p.is_active,
  coalesce((SELECT sum(b.quantity) FROM stock_balances b WHERE b.product_id = p.id), 0)::text AS stock`;

/** Código lido pelo leitor (GTIN) ou digitado (código interno). */
export async function lookupProduct(code: string) {
  const c = code.trim();
  const { rows } = await getPool().query(
    `SELECT ${PRODUCT_COLS} FROM products p WHERE p.barcode = $1 OR p.internal_code = $1 ORDER BY (p.barcode = $1) DESC LIMIT 1`, [c],
  );
  if (!rows[0]) throw Errors.notFound(`Código "${c}" não encontrado no cadastro de produtos.`);
  return rows[0];
}

export async function searchProducts(q: string) {
  const { rows } = await getPool().query(
    `SELECT ${PRODUCT_COLS} FROM products p WHERE p.is_active AND (p.name ILIKE $1 OR p.internal_code ILIKE $1) ORDER BY p.name LIMIT 20`,
    [`%${q.trim().replace(/[%_\\]/g, '\\$&')}%`],
  );
  return rows;
}

// ------------------------------------------------------------------ venda
export interface SaleInput {
  terminalId: string;
  idempotencyKey: string;
  items: { productId: string; quantity: string }[];
  discount?: string | null;
  discountReason?: string | null;
  payments: { methodCode: string; amount: string }[];
  /** opcional: só quando o cliente pede identificação no recibo */
  customerName?: string | null;
  customerPhone?: string | null;
  customerDocument?: string | null;
  /** desconto sócios: autorização (senha do sócio) — itens a preço de custo */
  ownerAuthorizationId?: string | null;
  /** venda lançada DEPOIS do fechamento, no caixa daquele dia (só financeiro/Proprietário) */
  late?: { sessionId: string; soldAt: string; reason: string } | null;
  /** pedido (pré-venda) aprovado pelo cliente: a venda usa os itens e preços do pedido e baixa do local "Separado" */
  orderId?: string | null;
  /** pedido pago (entrega futura): a NFC-e fica pendente e é emitida depois, na entrega ("Emitir nota") */
  fiscalDeferred?: boolean | null;
  /** troca depois do pagamento: itens devolvidos de uma venda anterior viram crédito desta venda */
  exchange?: ExchangeInput | null;
  /** aluguel de carrinho junto com a venda (fora da NFC-e: locação não é venda de mercadoria) */
  cartRental?: PosCartRental | null;
}

export interface PosCartRental {
  cartId: string;
  startedOn: string;
  expectedReturn?: string | null;
  amount: string;
  /** frete (a loja entrega/retira o carrinho): cobrado junto com o aluguel, fora da NFC-e */
  freight?: string | null;
  delivered?: boolean | null;
  /** legado: a forma do aluguel agora sai dos pagamentos da própria venda (pagamento único) */
  methodCode?: string | null;
  /** restante do aluguel/frete a receber em datas futuras (ex.: metade no dia da entrega); o resto é pago hoje na venda */
  remaining?: { dueDate: string; amount: string; methodCode?: string | null }[] | null;
  renterPhone?: string | null;
  /** pessoa física sem CPF: RG para o termo (a NFC-e sai sem CPF) */
  renterRg?: string | null;
  renterAddress?: string | null;
  /** cadastro completo vindo da tela Carrinhos */
  clientDetails?: (ClientDetails & { tradeName?: string | null }) | null;
}

// ------------------------------------------------------------------ desconto sócios (preço de custo com senha do sócio)
const OWNER_AUTH_MINUTES = 15;
const unitCostCents = (avgCost: string | null) => (avgCost && Number(avgCost) > 0 ? Math.round(Number(avgCost) * 100) : null);

/** Sócios (Proprietários ativos) que podem autorizar o desconto — só nomes. */
export async function listOwnersForDiscount() {
  const { rows } = await getPool().query(
    `SELECT u.id, u.name FROM users u JOIN roles r ON r.id = u.role_id
     WHERE r.code = $1 AND u.is_active AND u.deleted_at IS NULL ORDER BY u.name`, [OWNER_ROLE],
  );
  return rows;
}

/** Custos (preço de custo por unidade, em reais) dos produtos, para uma autorização válida deste caixa. */
async function costsFor(db: Parameters<typeof allocateSale>[0] | ReturnType<typeof getPool>, productIds: string[]) {
  if (!productIds.length) return {};
  const { rows } = await db.query<{ id: string; avg_cost: string | null }>('SELECT id, avg_cost::text FROM products WHERE id = ANY($1::uuid[])', [productIds]);
  return Object.fromEntries(rows.map((r) => [r.id, unitCostCents(r.avg_cost) != null ? fromCents(unitCostCents(r.avg_cost)!) : null]));
}

async function validAuthorization(db: Parameters<typeof allocateSale>[0] | ReturnType<typeof getPool>, authId: string, terminalId: string, lock = false) {
  const a = (await db.query<{ id: string; owner_id: string; owner_name: string; terminal_id: string; expires_at: Date; used_sale_id: string | null; used_cost_out_id: string | null; active: boolean }>(
    `SELECT a.id, a.owner_id, u.name AS owner_name, a.terminal_id, a.expires_at, a.used_sale_id, a.used_cost_out_id,
            (u.is_active AND u.deleted_at IS NULL AND r.code = $2) AS active
     FROM pos_owner_authorizations a JOIN users u ON u.id = a.owner_id JOIN roles r ON r.id = u.role_id
     WHERE a.id = $1 ${lock ? 'FOR UPDATE OF a' : ''}`, [authId, OWNER_ROLE],
  )).rows[0];
  if (!a || a.terminal_id !== terminalId) throw Errors.businessRule('Autorização de desconto sócios inválida para este caixa.');
  if (a.used_sale_id || a.used_cost_out_id) throw Errors.businessRule('Esta autorização de desconto sócios já foi usada. Peça a senha do sócio de novo.');
  if (a.expires_at.getTime() < Date.now()) throw Errors.businessRule('A autorização de desconto sócios expirou (15 minutos). Peça a senha do sócio de novo.');
  if (!a.active) throw Errors.businessRule('O sócio que autorizou não está mais ativo.');
  return a;
}

/** O sócio digita a própria senha no caixa: gera autorização de uso único (15 min, só este caixa). */
export async function authorizeOwnerDiscount(actor: Actor, terminalId: string, input: { ownerId: string; password: string; productIds: string[] }, ip: string | null) {
  need(actor, 'pos.operate');
  const db = getPool();
  const { terminal, session } = await terminalWithSession(db, terminalId);
  if (!session) throw Errors.businessRule('Abra o caixa antes de usar o desconto sócios.');
  const u = (await db.query<{ id: string; name: string; password_hash: string; locked_until: Date | null; ok: boolean }>(
    `SELECT u.id, u.name, u.password_hash, u.locked_until, (u.is_active AND u.deleted_at IS NULL AND r.code = $2) AS ok
     FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1`, [input.ownerId, OWNER_ROLE],
  )).rows[0];
  if (!u || !u.ok) throw Errors.badRequest('Escolha um sócio (Proprietário) ativo.');
  if (u.locked_until && u.locked_until > new Date()) throw Errors.locked('O acesso deste sócio está bloqueado por tentativas erradas. Tente mais tarde.');
  if (!(await verifyPassword(u.password_hash, input.password))) {
    await writeAudit(db, actor.audit, { action: 'pos.owner_discount_denied', entity: 'user', entityId: u.id, metadata: { terminal: terminal.code } });
    throw Errors.businessRule('Senha do sócio incorreta.');
  }
  const a = (await db.query<{ id: string; expires_at: string }>(
    `INSERT INTO pos_owner_authorizations (terminal_id, session_id, owner_id, requested_by, expires_at, ip)
     VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5), $6) RETURNING id, expires_at`,
    [terminal.id, session.id, u.id, actor.userId, OWNER_AUTH_MINUTES, ip],
  )).rows[0]!;
  await writeAudit(db, actor.audit, { action: 'pos.owner_discount_authorized', entity: 'pos_owner_authorization', entityId: a.id, metadata: { owner: u.name, terminal: terminal.code, session: session.number } });
  return { authorizationId: a.id, ownerName: u.name, expiresAt: a.expires_at, costs: await costsFor(db, input.productIds) };
}

/** Custos de itens bipados depois da autorização. */
export async function ownerDiscountCosts(actor: Actor, terminalId: string, authId: string, productIds: string[]) {
  need(actor, 'pos.operate');
  const db = getPool();
  await validAuthorization(db, authId, terminalId);
  return costsFor(db, productIds);
}

/**
 * Desconto sócios → retirada para DEGUSTAÇÃO (sem pagamento, sem nota): baixa a preço de custo dos itens bipados,
 * registrada como "Degustação para clientes" em nome do sócio que autorizou. Sai do primeiro local do caixa com saldo.
 */
export async function ownerTasting(actor: Actor, terminalId: string, authId: string, input: { items: { productId: string; quantity: string }[]; notes?: string | null }) {
  need(actor, 'pos.operate');
  if (!input.items.length) throw Errors.badRequest('Passe ao menos um produto.');
  const db = getPool();
  const { terminal, session } = await terminalWithSession(db, terminalId);
  if (!session) throw Errors.businessRule('Abra o caixa antes de registrar a degustação.');
  const a = await validAuthorization(db, authId, terminal.id);
  // local: o primeiro local do caixa com saldo para todos os itens
  const need_ = new Map<string, number>();
  for (const i of input.items) need_.set(i.productId, (need_.get(i.productId) ?? 0) + Number(i.quantity));
  const { rows: bal } = await db.query<{ location_id: string; product_id: string; q: string }>(
    `SELECT location_id, product_id, sum(quantity - reserved_qty)::text AS q FROM stock_balances
     WHERE location_id = ANY($1::uuid[]) AND product_id = ANY($2::uuid[]) GROUP BY 1, 2`, [terminal.location_ids, [...need_.keys()]],
  );
  const loc = terminal.location_ids.find((l) => [...need_].every(([p, q]) => Number(bal.find((b) => b.location_id === l && b.product_id === p)?.q ?? 0) >= q));
  if (!loc) throw Errors.businessRule('Saldo insuficiente nos locais deste caixa para a degustação.');
  const operator = (await db.query<{ name: string }>('SELECT name FROM users WHERE id = $1', [actor.userId])).rows[0]?.name ?? 'operador';
  const ownerActor: Actor = { userId: a.owner_id, roleCode: OWNER_ROLE, permissions: [...new Set([...actor.permissions, 'stock.adjust', 'stock.move'])], audit: actor.audit };
  const out = await createCostOut(ownerActor, {
    idempotencyKey: `degustacao-caixa:${a.id}`, kind: 'brinde', purpose: 'degustacao', locationId: loc, items: input.items,
    beneficiary: 'Clientes da loja', notes: [`Caixa ${terminal.code} — lançado por ${operator}, autorizado por ${a.owner_name}`, input.notes?.trim()].filter(Boolean).join(' · '),
  });
  await withTransaction(async (tx) => {
    await validAuthorization(tx, a.id, terminal.id, true);
    await tx.query('UPDATE pos_owner_authorizations SET used_cost_out_id = $2, used_at = now() WHERE id = $1', [a.id, out.id]);
    await writeAudit(tx, actor.audit, { action: 'pos.owner_tasting', entity: 'cost_out', entityId: out.id, metadata: { terminal: terminal.code, owner: a.owner_name, total: out.total_cost } });
  });
  return out;
}

export async function createSale(actor: Actor, input: SaleInput) {
  if (input.late) {
    if (!actor.permissions.includes('finance.manage') && actor.roleCode !== OWNER_ROLE) {
      throw Errors.forbidden('Somente o financeiro ou o Proprietário lança venda depois do fechamento do caixa.');
    }
    if (!input.late.reason?.trim() || input.late.reason.trim().length < 3) throw Errors.badRequest('Informe o motivo do lançamento depois do fechamento.');
    if (input.payments.some((p) => p.methodCode === 'dinheiro')) {
      throw Errors.businessRule('Venda em dinheiro depois do fechamento não entra no caixa fechado (a gaveta já foi conferida). Lance no próximo caixa aberto.');
    }
  } else need(actor, 'pos.operate');
  if (!input.items.length) throw Errors.badRequest('Adicione ao menos um produto.');
  if (input.exchange && (input.late || input.orderId || input.ownerAuthorizationId || input.fiscalDeferred)) {
    throw Errors.businessRule('Troca não se combina com pedido, desconto sócios ou venda depois do fechamento.');
  }
  if (!input.payments.length && !input.exchange) throw Errors.badRequest('Informe a forma de pagamento.');
  if (input.cartRental) {
    // pedido pago (entrega futura) pode levar o aluguel: a reserva e a conta do aluguel nascem com a venda do pedido
    if (input.late || input.exchange) throw Errors.businessRule('Aluguel de carrinho não se combina com troca ou venda depois do fechamento.');
    if (!input.customerName?.trim() || (!input.customerDocument && !normRg(input.cartRental.renterRg))) {
      throw Errors.badRequest('Para alugar o carrinho, informe o nome e o CPF/CNPJ do locatário (pessoa física pode informar o RG).');
    }
  }
  const result = await withTransaction(async (db) => {
    const conn = await connectorId(db as never);
    const externalId = `caixa:${input.idempotencyKey}`;
    const dup = (await db.query<{ id: string }>('SELECT id FROM sales WHERE connector_id = $1 AND external_id = $2', [conn, externalId])).rows[0];
    if (dup) return { saleId: dup.id, duplicate: true };

    let { terminal, session } = await terminalWithSession(db, input.terminalId, true);
    let soldAt: string | null = null;
    if (input.late) {
      // caixa já fechado daquele dia
      const ls = (await db.query<{ id: string; number: string; opened_by: string; opened_by_name: string | null; opened_at: string; status: string; account_id: string }>(
        `SELECT s.id, s.number::text, s.opened_by, u.name AS opened_by_name, s.opened_at, s.status, s.account_id
         FROM cash_sessions s LEFT JOIN users u ON u.id = s.opened_by WHERE s.id = $1 FOR SHARE OF s`, [input.late.sessionId],
      )).rows[0];
      if (!ls || ls.account_id !== terminal.cash_account_id) throw Errors.notFound('Sessão de caixa não encontrada para este caixa.');
      if (ls.status !== 'fechada') throw Errors.businessRule(ls.status === 'aberta' ? 'Este caixa ainda está aberto: lance a venda normalmente pelo caixa.' : 'Sessão com abertura cancelada.');
      const when = new Date(input.late.soldAt);
      if (Number.isNaN(when.getTime())) throw Errors.badRequest('Data/hora da venda inválida.');
      if (when.getTime() > Date.now()) throw Errors.badRequest('A data da venda não pode ser futura.');
      // a tela informa só até o minuto: compara com a abertura truncada no minuto
      const openedMinute = Math.floor(new Date(ls.opened_at).getTime() / 60_000) * 60_000;
      if (when.getTime() < openedMinute) throw Errors.badRequest('A venda não pode ser anterior à abertura deste caixa.');
      session = { id: ls.id, number: ls.number, opened_by: ls.opened_by, opened_by_name: ls.opened_by_name, opened_at: ls.opened_at };
      soldAt = when.toISOString();
    } else {
      if (!terminal.is_active) throw Errors.businessRule('Caixa inativo.');
      if (!session) throw Errors.businessRule('Abra o caixa antes de vender.');
      // o proprietário pode lançar venda no caixa aberto por outro operador (fica registrado como vendedor e na auditoria);
      // o dinheiro recebido entra na gaveta desse caixa e é conferido no fechamento dele.
      if (session.opened_by !== actor.userId && actor.roleCode !== OWNER_ROLE) {
        throw Errors.businessRule(`Este caixa está aberto por ${session.opened_by_name ?? 'outro operador'}. Para vender, ele precisa fechar o caixa e você abrir o seu.`);
      }
    }
    if (!session) throw Errors.businessRule('Caixa sem sessão.');

    // pedido aprovado: itens e preços do pedido (o que o cliente aprovou); mercadoria já separada
    const order = input.orderId ? await lockOrderForSale(db, input.orderId) : null;
    if (input.fiscalDeferred && !order) throw Errors.businessRule('Nota pendente só vale para pedido pago (entrega futura).');
    if (order) {
      if (input.late) throw Errors.businessRule('Pedido não pode ser lançado depois do fechamento do caixa.');
      if (input.ownerAuthorizationId) throw Errors.businessRule('Desconto sócios não se aplica a pedido.');
      input = { ...input, items: order.items.map((i) => ({ productId: i.product_id, quantity: i.quantity })),
        customerName: input.customerName ?? order.customer_name, customerDocument: input.customerDocument ?? order.customer_document };
    }
    const orderPrice = new Map(order?.items.map((i) => [i.product_id, i.unit_price]) ?? []);
    // preços SEMPRE do cadastro (exceto pedido aprovado: preço do pedido)
    const ids = [...new Set(input.items.map((i) => i.productId))];
    const prods = new Map((await db.query<{ id: string; internal_code: string; barcode: string | null; name: string; unit_code: string; sale_price: string | null; is_active: boolean; avg_cost: string | null }>(
      `SELECT id, internal_code, barcode, name, unit_code, sale_price::text, is_active, avg_cost::text FROM products WHERE id = ANY($1::uuid[])`, [ids],
    )).rows.map((p) => [p.id, p]));
    let gross = 0;
    const lines = input.items.map((it, idx) => {
      const p = prods.get(it.productId);
      if (!p) throw Errors.badRequest('Produto inexistente na venda.');
      if (!p.is_active) throw Errors.businessRule(`"${p.name}" está inativo.`);
      const price = orderPrice.get(p.id) ?? p.sale_price;
      if (!price || Number(price) <= 0) throw Errors.businessRule(`"${p.name}" está sem preço de venda no cadastro.`);
      const qty = Number(it.quantity);
      if (!(qty > 0) || !/^\d{1,9}(\.\d{1,3})?$/.test(it.quantity)) throw Errors.badRequest(`Quantidade inválida para "${p.name}".`);
      if (p.unit_code === 'UN' && !Number.isInteger(qty)) throw Errors.badRequest(`"${p.name}" é vendido por unidade.`);
      const lineCents = Math.round(qty * toCents(price));
      gross += lineCents;
      return { no: idx + 1, p, quantity: it.quantity, unitPrice: price, lineCents };
    });
    // desconto sócios: cada item ao preço de custo (desconto = preço de venda − custo, por item)
    let ownerAuth: Awaited<ReturnType<typeof validAuthorization>> | null = null;
    let lineDiscounts: number[] | null = null;
    if (input.ownerAuthorizationId) {
      if (input.late) throw Errors.businessRule('Desconto sócios não se aplica a venda lançada depois do fechamento.');
      if (input.discount && toCents(input.discount) > 0) throw Errors.businessRule('Desconto sócios não se soma a outro desconto.');
      ownerAuth = await validAuthorization(db, input.ownerAuthorizationId, terminal.id, true);
      lineDiscounts = lines.map((l) => {
        const c = unitCostCents(l.p.avg_cost);
        if (c == null) throw Errors.businessRule(`"${l.p.name}" está sem custo no estoque: não dá para vender a preço de custo. Remova o item ou venda pelo preço normal.`);
        const costLine = Math.round(Number(l.quantity) * c);
        return Math.max(l.lineCents - costLine, 0); // custo maior que o preço: fica o preço de venda
      });
    }
    const discount = lineDiscounts ? lineDiscounts.reduce((t, d) => t + d, 0) : input.discount ? toCents(input.discount, 'desconto') : 0;
    if (discount > gross) throw Errors.businessRule('Desconto maior que o total da venda.');
    if (discount > 0 && !ownerAuth && !input.discountReason?.trim()) throw Errors.badRequest('Informe o motivo do desconto.');
    if (discount > 0 && !ownerAuth && discount * 100 > gross * MAX_OPERATOR_DISCOUNT && actor.roleCode !== OWNER_ROLE) {
      throw Errors.forbidden(`Desconto acima de ${MAX_OPERATOR_DISCOUNT}% exige o Proprietário.`);
    }
    const net = gross - discount;

    // troca: o valor dos itens devolvidos (pago na venda original) é crédito desta venda
    const exch = input.exchange ? await prepareExchange(db, input.exchange) : null;
    const credit = exch?.credit ?? 0;
    if (credit > net) {
      throw Errors.businessRule(`O crédito da troca (R$ ${fromCents(credit).replace('.', ',')}) é maior que a nova venda (R$ ${fromCents(net).replace('.', ',')}). Inclua mais itens: troca por valor menor (devolver dinheiro) só com o Proprietário, pelo cancelamento da venda.`);
    }
    const due = net - credit; // o que o cliente ainda paga

    // aluguel de carrinho (+ frete): o cliente paga TUDO de uma vez (produtos + aluguel + frete). A parte do aluguel sai de
    // UM dos pagamentos (o último que a cobre inteira) e vira a conta própria do aluguel; o resto paga os produtos (NFC-e).
    let rentalPay: { methodCode: string | null; cents: number } | null = null;
    if (input.cartRental) {
      const totalRentC = toCents(input.cartRental.amount, 'valor do aluguel') + (input.cartRental.freight ? toCents(input.cartRental.freight, 'frete') : 0);
      // parte do aluguel/frete que fica para depois (conta a receber com vencimento): sai do que se cobra hoje
      const later = (input.cartRental.remaining ?? []).map((x, i) => ({ ...x, c: toCents(x.amount, `parcela ${i + 1} do aluguel`) }));
      const laterC = later.reduce((t, x) => t + x.c, 0);
      if (later.some((x) => x.c <= 0)) throw Errors.badRequest('Cada parcela do restante do aluguel deve ser maior que zero.');
      if (later.some((x) => x.dueDate < todaySP())) throw Errors.badRequest('A data do restante do aluguel não pode ser no passado.');
      if (laterC > totalRentC) throw Errors.businessRule(`O restante (R$ ${fromCents(laterC).replace('.', ',')}) é maior que o aluguel com frete (R$ ${fromCents(totalRentC).replace('.', ',')}).`);
      const rentC = totalRentC - laterC; // o que se recebe hoje pelo aluguel
      if (rentC === 0) {
        rentalPay = { methodCode: later[0]?.methodCode ?? null, cents: 0 };
      } else {
      const pays = input.payments.map((p) => ({ ...p, c: toCents(p.amount, 'valor pago') }));
      const paidAll = pays.reduce((t, p) => t + p.c, 0);
      if (paidAll < due + rentC) throw Errors.businessRule(`Falta receber R$ ${fromCents(due + rentC - paidAll).replace('.', ',')} (produtos R$ ${fromCents(due).replace('.', ',')} + aluguel/frete R$ ${fromCents(rentC).replace('.', ',')}).`);
      let k = -1;
      for (let i = pays.length - 1; i >= 0; i--) if (pays[i]!.methodCode !== 'troca' && pays[i]!.c >= rentC) { k = i; break; }
      if (k < 0) throw Errors.businessRule(`No pagamento dividido, uma das formas precisa cobrir o aluguel com o frete inteiro (R$ ${fromCents(rentC).replace('.', ',')}).`);
      rentalPay = { methodCode: pays[k]!.methodCode, cents: rentC };
      pays[k]!.c -= rentC;
      input = { ...input, payments: pays.filter((p) => p.c > 0).map((p) => ({ methodCode: p.methodCode, amount: fromCents(p.c) })) };
      if (!input.payments.length && due > 0) throw Errors.businessRule('Informe a forma de pagamento dos produtos.');
      }
    }

    // pagamentos: só o dinheiro pode passar do total (troco)
    const methods = new Set((await db.query<{ code: string }>('SELECT code FROM payment_methods WHERE is_active')).rows.map((r) => r.code));
    let nonCash = 0;
    let cash = 0;
    for (const p of input.payments) {
      if (!methods.has(p.methodCode)) throw Errors.badRequest(`Forma de pagamento inválida: ${p.methodCode}.`);
      const v = toCents(p.amount, 'valor pago');
      if (v <= 0) throw Errors.badRequest('Valor de pagamento deve ser positivo.');
      if (p.methodCode === 'dinheiro') cash += v; else nonCash += v;
    }
    if (nonCash > due) throw Errors.businessRule('Pagamentos em cartão/Pix maiores que o total da venda.');
    if (nonCash + cash < due) throw Errors.businessRule(`Falta receber R$ ${fromCents(due - nonCash - cash).replace('.', ',')}.`);
    const change = nonCash + cash - due;
    const cashKept = cash - change;

    const number = (await db.query<{ n: string }>(`SELECT nextval('pos_sale_number_seq')::text AS n`)).rows[0]!.n;
    const saleId = randomUUID();
    await db.query(
      `INSERT INTO sales (id, connector_id, external_id, document_model, document_number, document_series, sold_at, gross_amount,
                          discount_amount, other_amount, net_amount, status, operator_name, stock_status, pos_terminal_id, cash_session_id, created_by,
                          customer_name, customer_document, late_reason, late_registered_by, late_registered_at)
       VALUES ($1, $2, $3, 'CAIXA', $4, $5, coalesce($15::timestamptz, now()), $6, $7, 0, $8, 'concluida', $9, 'pendente', $10, $11, $12, $13, $14,
               $16, CASE WHEN $16::text IS NULL THEN NULL ELSE $12::uuid END, CASE WHEN $16::text IS NULL THEN NULL ELSE now() END)`,
      [saleId, conn, externalId, number, terminal.code, fromCents(gross), fromCents(discount), fromCents(net),
        (await db.query<{ name: string }>('SELECT name FROM users WHERE id = $1', [actor.userId])).rows[0]?.name ?? null,
        terminal.id, session.id, actor.userId, input.customerName?.trim() || null, input.customerDocument || null,
        soldAt, input.late?.reason.trim() ?? null],
    );
    // desconto rateado proporcionalmente nas linhas (centavos na última); desconto sócios: o de cada item
    let left = discount;
    for (const [i, l] of lines.entries()) {
      const d = lineDiscounts ? lineDiscounts[i]! : i === lines.length - 1 ? left : Math.floor((discount * l.lineCents) / Math.max(gross, 1));
      left -= d;
      await db.query(
        `INSERT INTO sale_items (sale_id, line_no, external_code, ean, description, unit, quantity, unit_price, gross_amount, discount_amount, net_amount, product_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [saleId, l.no, l.p.internal_code, l.p.barcode, l.p.name, l.p.unit_code, l.quantity, l.unitPrice, fromCents(l.lineCents), fromCents(d), fromCents(l.lineCents - d), l.p.id],
      );
    }
    for (const p of input.payments.filter((x) => x.methodCode !== 'dinheiro')) {
      await db.query(`INSERT INTO sale_payments (sale_id, nfce_code, method_code, amount) VALUES ($1, $2, $3, $4)`,
        [saleId, NFCE_CODE[p.methodCode] ?? '99', p.methodCode, fromCents(toCents(p.amount))]);
    }
    if (credit > 0) {
      // crédito de troca (NFC-e: 05 — crédito loja): não é dinheiro nem recebível
      await db.query(`INSERT INTO sale_payments (sale_id, nfce_code, method_code, amount) VALUES ($1, '05', 'troca', $2)`, [saleId, fromCents(credit)]);
    }
    if (cashKept > 0) {
      // dinheiro entra na hora no caixa: título de receita (competência = hoje) quitado na conta do caixa
      const cat = (await db.query<{ id: string }>(
        `SELECT id FROM financial_categories WHERE kind = 'receita' AND dre_group = 'receita_vendas' AND is_active ORDER BY (name = 'Vendas') DESC, created_at LIMIT 1`,
      )).rows[0];
      if (!cat) throw Errors.businessRule('Cadastre uma categoria de receita de vendas no Financeiro.');
      const t = await createTitleInDb(db, elevate(actor, 'finance.manage'), {
        direction: 'receber', description: `Venda caixa ${terminal.code} nº ${number} — dinheiro`, categoryId: cat.id,
        counterparty: 'Clientes — caixa', paymentMethodCode: 'dinheiro', competenceDate: todaySP(), totalAmount: fromCents(cashKept),
        idempotencyKey: `caixa:dinheiro:${saleId}`, sourceType: 'pdv', sourceId: saleId,
        plan: { count: 1, firstDueDate: todaySP() }, settleNow: { accountId: terminal.cash_account_id },
      });
      await db.query(
        `INSERT INTO sale_payments (sale_id, nfce_code, method_code, amount, change_amount, settled_title_id) VALUES ($1, '01', 'dinheiro', $2, $3, $4)`,
        [saleId, fromCents(cashKept), fromCents(change), t.id],
      );
    }
    const rental = input.cartRental ? await rentCartAtPos(db, actor, saleId, number, terminal, input, rentalPay!.methodCode, rentalPay!.cents) : null;
    // cliente identificado (nome + CPF/CNPJ): cadastro automático em Clientes e venda ligada a ele (nota com o destinatário)
    const finalName = input.customerName ?? null; const finalDoc = input.customerDocument ?? null;
    if (!rental && finalDoc) {
      const clientId = await upsertPosClient(db, actor, finalName, finalDoc, input.customerPhone ?? null, null, `venda do caixa ${terminal.code} nº ${number}`);
      if (clientId) await db.query('UPDATE sales SET client_id = $2 WHERE id = $1 AND client_id IS NULL', [saleId, clientId]);
    }
    if (order) {
      await db.query('UPDATE sales SET stock_location_id = $2, pos_order_id = $3, fiscal_deferred = $4 WHERE id = $1', [saleId, order.sep, order.id, !!input.fiscalDeferred]);
      await db.query(`UPDATE pos_orders SET status = 'vendido', sale_id = $2, sold_at = now() WHERE id = $1`, [order.id, saleId]);
    }
    if (nonCash === 0) await db.query('UPDATE sales SET consolidated_at = now() WHERE id = $1', [saleId]);
    if (ownerAuth) {
      await db.query('UPDATE pos_owner_authorizations SET used_sale_id = $2, used_at = now() WHERE id = $1', [ownerAuth.id, saleId]);
      await db.query('UPDATE sales SET owner_discount_by = $2 WHERE id = $1', [saleId, ownerAuth.owner_id]);
    }

    // troca: primeiro devolve ao estoque (o mesmo produto pode ser levado de novo), depois baixa a nova venda
    const exchange = exch ? await recordExchange(db, elevate(actor, 'stock.move'), exch, saleId, number, input.exchange!.reason) : null;
    const stock = await allocateSale(db, elevate(actor, 'stock.move'), saleId);
    await writeAudit(db, actor.audit, {
      action: input.late ? 'pos.sale_late' : 'pos.sale', entity: 'sale', entityId: saleId,
      metadata: { exchange: exchange ? { number: exchange.number, originalSale: exch!.original.document_number, credit: fromCents(credit), returned: exch!.items.map((i) => ({ product: i.name, quantity: i.quantity, amount: fromCents(i.amountCents) })), reason: input.exchange!.reason.trim() } : undefined, order: order ? order.number : undefined, fiscalDeferred: input.fiscalDeferred ? true : undefined, late: input.late ? { sessionNumber: session.number, soldAt, reason: input.late.reason.trim() } : undefined, cartRental: rental ?? undefined, terminal: terminal.code, ownerInOtherSession: session.opened_by !== actor.userId && !input.late ? { session: session.number, openedBy: session.opened_by_name } : undefined, number, total: fromCents(net), discount: fromCents(discount), discountReason: ownerAuth ? `Desconto sócios — preço de custo (autorizado por ${ownerAuth.owner_name})` : input.discountReason ?? null, ownerDiscountBy: ownerAuth?.owner_name ?? null, payments: input.payments, change: fromCents(change), stock },
    });
    return { saleId, duplicate: false };
  });
  // NFC-e (quando a emissão estiver ligada): emitida logo após gravar a venda. Falha de comunicação não desfaz a venda:
  // a nota fica pendente e é reenviada automaticamente.
  if (!result.duplicate && !input.fiscalDeferred) await emitForSale(result.saleId, { userId: actor.userId }).catch(() => null);
  return { ...(await getSaleReceipt(result.saleId)), duplicate: result.duplicate };
}

/**
 * Aluguel de carrinho feito no caixa, junto com a venda dos produtos.
 * - Reserva sem sobreposição de dias (a mesma regra de Carrinhos e de Vendas a clientes; o banco também garante).
 * - O aluguel NÃO entra na NFC-e (locação de bem móvel não é circulação de mercadoria nem serviço tributável — STF,
 *   Súmula Vinculante 31): vira uma conta a receber própria, categoria "Aluguel de carrinhos".
 * - Pago em dinheiro: a conta é quitada na hora na conta do caixa (entra na gaveta e na conferência do fechamento).
 *   Pix/cartão: a conta fica a receber para hoje e é baixada quando o valor cair no banco/maquininha.
 */
async function rentCartAtPos(
  db: Parameters<Parameters<typeof withTransaction>[0]>[0], actor: Actor, saleId: string, number: string,
  terminal: { code: string; cash_account_id: string }, input: SaleInput, methodCode: string | null, todayCents: number,
) {
  const r = { ...input.cartRental!, methodCode };
  const later = (r.remaining ?? []).map((x) => ({ dueDate: x.dueDate, cents: toCents(x.amount, 'parcela do aluguel'), methodCode: x.methodCode ?? null }));
  const amount = toCents(r.amount, 'valor do aluguel');
  if (!(amount >= 0)) throw Errors.badRequest('Informe o valor do aluguel do carrinho (0 = cortesia).');
  const freight = r.freight ? toCents(r.freight, 'frete') : 0;
  if (freight < 0) throw Errors.badRequest('Frete inválido.');
  const delivered = !!r.delivered || freight > 0;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.startedOn)) throw Errors.badRequest('Data de retirada do carrinho inválida.');
  const until = r.expectedReturn || r.startedOn;
  if (until < r.startedOn) throw Errors.badRequest('A devolução do carrinho não pode ser antes da retirada.');
  const methods = new Set((await db.query<{ code: string }>('SELECT code FROM payment_methods WHERE is_active')).rows.map((x) => x.code));
  const okMethod = (m: string | null) => m === null || (methods.has(m) && m !== 'troca');
  if ((todayCents > 0 && !r.methodCode) || !okMethod(r.methodCode) || later.some((x) => !okMethod(x.methodCode))) throw Errors.badRequest('Forma de pagamento do aluguel inválida.');
  const cart = (await db.query<{ code: string; status: string }>(
    `SELECT l.code, c.status FROM locations l JOIN carts c ON c.location_id = l.id WHERE l.id = $1 FOR UPDATE OF c`, [r.cartId],
  )).rows[0];
  if (!cart) throw Errors.notFound('Carrinho não encontrado.');
  if (cart.status !== 'operando') throw Errors.businessRule(`${cart.code} está em manutenção ou inativo.`);
  const clash = (await db.query<{ renter_name: string }>(
    `SELECT renter_name FROM cart_rentals WHERE cart_id = $1 AND cancelled_at IS NULL
       AND daterange(started_on, coalesce(returned_on, expected_return, 'infinity'::date), '[]') && daterange($2::date, $3::date, '[]') LIMIT 1`, [r.cartId, r.startedOn, until],
  )).rows[0];
  if (clash) throw Errors.businessRule(`${cart.code} já está reservado para ${clash.renter_name} nesses dias. Escolha outro carrinho ou outras datas.`);
  const cat = (await db.query<{ id: string }>(`SELECT id FROM financial_categories WHERE kind = 'receita' AND lower(name) = 'aluguel de carrinhos'`)).rows[0];
  if (!cat) throw Errors.businessRule('Categoria "Aluguel de carrinhos" não encontrada no financeiro.');
  const name = input.customerName!.trim();
  const clientId = await upsertPosClient(db, actor, r.clientDetails?.tradeName?.trim() || name, input.customerDocument ?? null, r.renterPhone ?? null, r.renterAddress ?? null, `aluguel do carrinho ${cart.code} no caixa ${terminal.code} nº ${number}`, r.clientDetails ?? null);
  const rentRg = (input.customerDocument ?? '').replace(/\D/g, '').length === 14 ? null : normRg(r.renterRg);
  if (clientId && rentRg) await db.query('UPDATE ext_clients SET rg = $2 WHERE id = $1 AND rg IS NULL', [clientId, rentRg]);
  const base = {
    direction: 'receber' as const, description: `Aluguel ${cart.code}${freight ? ' + frete' : ''} — ${name} (caixa ${terminal.code} nº ${number})`.slice(0, 200), categoryId: cat.id,
    counterparty: name.slice(0, 120), document: input.customerDocument ?? null, paymentMethodCode: r.methodCode,
    competenceDate: r.startedOn, issueDate: todaySP(), totalAmount: fromCents(amount + freight), idempotencyKey: `aluguel-caixa:${saleId}`,
    sourceType: 'aluguel_carrinho' as const, sourceId: r.cartId,
    notes: `Locação de carrinho junto com a venda do caixa ${terminal.code} nº ${number} (fora da NFC-e): aluguel R$ ${fromCents(amount).replace('.', ',')}${freight ? ` + frete R$ ${fromCents(freight).replace('.', ',')}` : ''}.${later.length ? ` Hoje: R$ ${fromCents(todayCents).replace('.', ',')}${todayCents ? ` (${r.methodCode})` : ''}. Restante: ${later.map((x) => `R$ ${fromCents(x.cents).replace('.', ',')} em ${x.dueDate.split('-').reverse().join('/')}${x.methodCode ? ` (${x.methodCode})` : ''}`).join('; ')}.` : ''}`.slice(0, 1000),
    plan: { count: 1, firstDueDate: todaySP() },
  };
  const fin = elevate(actor, 'finance.manage');
  let t: { id: string } | null = null;
  if (amount + freight === 0) {
    // cortesia (aluguel 0 e sem frete): sem conta a receber — fica a reserva e o termo
  } else if (later.length) {
    // parte hoje (parcela 1, vence hoje) + restante nas datas combinadas, numa só conta a receber
    const inst = [...(todayCents > 0 ? [{ dueDate: todaySP(), amount: fromCents(todayCents) }] : []), ...later.map((x) => ({ dueDate: x.dueDate, amount: fromCents(x.cents) }))];
    // forma da conta: a do que ainda está em aberto (parte de hoje em dinheiro já entra baixada na gaveta)
    const openMethod = todayCents > 0 && r.methodCode !== 'dinheiro' ? r.methodCode : later[0]!.methodCode ?? r.methodCode;
    t = await createTitleInDb(db, fin, { ...base, paymentMethodCode: openMethod, plan: undefined, installments: inst });
    if (todayCents > 0 && r.methodCode === 'dinheiro') {
      const first = (await db.query<{ id: string }>('SELECT id FROM financial_installments WHERE title_id = $1 AND number = 1', [t.id])).rows[0]!;
      await settleInDb(db, fin, first.id, { accountId: terminal.cash_account_id, principal: fromCents(todayCents), idempotencyKey: `aluguel-caixa:${saleId}:quitacao`, paymentMethodCode: 'dinheiro' });
    }
  } else {
    t = r.methodCode === 'dinheiro'
      ? await createTitleInDb(db, fin, { ...base, settleNow: { accountId: terminal.cash_account_id } })
      : await createTitleInDb(db, fin, base);
  }
  const row = (await db.query<{ id: string; number: string }>(
    `INSERT INTO cart_rentals (cart_id, renter_name, renter_document, renter_phone, renter_address, started_on, expected_return, amount, billing_period,
                               title_id, notes, idempotency_key, created_by, sale_id, freight_amount, delivered, client_id, renter_rg, paid_at_pos, paid_at_pos_method)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'avulso', $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING id, number::text`,
    [r.cartId, name, input.customerDocument ?? null, r.renterPhone?.trim() || null, r.renterAddress?.trim() || null, r.startedOn, until, fromCents(amount),
      t?.id ?? null, `Venda do caixa ${terminal.code} nº ${number}${amount + freight === 0 ? ' — aluguel de cortesia' : ''}`, `venda:${saleId}`, actor.userId, saleId, fromCents(freight), delivered, clientId, rentRg,
      fromCents(todayCents), todayCents > 0 ? r.methodCode : null],
  )).rows[0]!;
  if (clientId) await db.query('UPDATE sales SET client_id = $2 WHERE id = $1 AND client_id IS NULL', [saleId, clientId]);
  return { rental: row.number, cart: cart.code, startedOn: r.startedOn, until, amount: fromCents(amount), freight: fromCents(freight), delivered, method: r.methodCode, paidToday: fromCents(todayCents), remaining: later.length ? later.map((x) => ({ dueDate: x.dueDate, amount: fromCents(x.cents), methodCode: x.methodCode })) : undefined, clientId };
}


export async function getSaleReceipt(saleId: string) {
  const db = getPool();
  const s = (await db.query(
    `SELECT s.id, s.document_number AS number, s.document_series AS terminal, s.sold_at, s.gross_amount::text, s.discount_amount::text,
            s.net_amount::text, s.status, s.stock_status, s.stock_pending_reason, s.operator_name, s.cancel_reason, s.cancelled_at,
            s.customer_name, s.customer_document, (SELECT u.name FROM users u WHERE u.id = s.owner_discount_by) AS owner_discount_name
     FROM sales s WHERE s.id = $1 AND s.document_model IN ('CAIXA', 'CUSTO')`, [saleId],
  )).rows[0];
  if (!s) throw Errors.notFound('Venda não encontrada.');
  const items = (await db.query(
    `SELECT line_no, external_code, description, unit, quantity::text, unit_price::text, gross_amount::text, discount_amount::text, net_amount::text
     FROM sale_items WHERE sale_id = $1 ORDER BY line_no`, [saleId],
  )).rows;
  const payments = (await db.query(
    `SELECT p.method_code, pm.name AS method_name, p.amount::text, p.change_amount::text
     FROM sale_payments p JOIN payment_methods pm ON pm.code = p.method_code WHERE p.sale_id = $1 ORDER BY p.method_code`, [saleId],
  )).rows;
  const c = (await db.query<{ value: Record<string, string | null | undefined> }>(
    `SELECT value FROM app_settings WHERE key = 'company.profile'`,
  )).rows[0]?.value ?? {};
  // troca: de qual venda veio o crédito / em qual venda os itens foram trocados
  const exchange = (await db.query(
    `SELECT e.number::text, e.credit_amount::text, e.reason, o.document_number AS original_number,
            coalesce((SELECT json_agg(json_build_object('name', p.name, 'quantity', i.quantity::text, 'amount', i.amount::text)) FROM pos_exchange_items i JOIN products p ON p.id = i.product_id WHERE i.exchange_id = e.id), '[]') AS returned
     FROM pos_exchanges e JOIN sales o ON o.id = e.original_sale_id WHERE e.new_sale_id = $1`, [saleId],
  )).rows[0] ?? null;
  // aluguel de carrinho feito junto com a venda (para o termo de locação)
  const cartRental = (await db.query(
    `SELECT r.id, r.number AS rental_number, l.code AS cart_code, l.name AS cart_name, k.number AS cart_number, r.started_on::text, r.expected_return::text,
            r.amount::text, r.freight_amount::text, r.delivered, r.client_id, r.renter_name, r.renter_document, r.renter_rg, r.renter_phone, r.renter_address, r.cancelled_at IS NOT NULL AS cancelled,
            t.payment_method_code AS method_code, pm.name AS method_name, t.status AS title_status,
            -- pago pelo cliente no caixa (junto com os produtos); aluguéis antigos: tudo, se não havia "restante" combinado
            coalesce(r.paid_at_pos, CASE WHEN t.id IS NOT NULL AND coalesce(t.notes, '') NOT LIKE '%Restante:%' THEN t.total_amount END, 0)::text AS paid_at_pos,
            coalesce((SELECT name FROM payment_methods WHERE code = r.paid_at_pos_method), pm.name) AS paid_at_pos_method_name,
            (SELECT json_agg(json_build_object('id', fi.id, 'number', fi.number, 'due_date', fi.due_date::text, 'amount', fi.amount::text, 'settled', fi.settled::text,
                    'paid_method', (SELECT pm2.name FROM installment_settlements st JOIN financial_transactions ft ON ft.id = st.transaction_id
                                      JOIN payment_methods pm2 ON pm2.code = ft.payment_method_code
                                     WHERE st.installment_id = fi.id ORDER BY st.created_at DESC LIMIT 1)) ORDER BY fi.number)
               FROM financial_installments fi WHERE fi.title_id = r.title_id) AS installments
     FROM cart_rentals r JOIN locations l ON l.id = r.cart_id LEFT JOIN carts k ON k.location_id = r.cart_id
     LEFT JOIN financial_titles t ON t.id = r.title_id LEFT JOIN payment_methods pm ON pm.code = t.payment_method_code
     WHERE r.sale_id = $1 ORDER BY r.created_at LIMIT 1`, [saleId],
  )).rows[0] ?? null;
  return {
    ...s, items, payments, exchange, cartRental, fiscal: await documentForSale(saleId),
    company: {
      name: c.legalName || c.tradeName || null, tradeName: c.tradeName ?? null, document: c.document ?? null,
      stateRegistration: c.stateRegistration ?? null, municipalRegistration: c.municipalRegistration ?? null,
      address: c.address ?? null, phone: c.phone ?? null, city: c.city ?? null, receiptMessage: c.receiptMessage ?? null,
    },
  };
}

export async function listSessionSales(terminalId: string) {
  const db = getPool();
  const { session } = await terminalWithSession(db, terminalId);
  if (!session) return [];
  const { rows } = await db.query(
    `SELECT s.id, s.document_number AS number, s.sold_at, s.net_amount::text, s.status, s.stock_status,
            CASE WHEN s.document_model = 'CUSTO' THEN coalesce(s.operator_name, '') || ' (venda a preço de custo)' ELSE s.operator_name END AS operator_name,
            (SELECT string_agg(pm.name, ' + ') FROM sale_payments p JOIN payment_methods pm ON pm.code = p.method_code WHERE p.sale_id = s.id) AS payments,
            coalesce((SELECT json_agg(json_build_object('id', n.id, 'note', n.note, 'at', n.created_at, 'resolvedAt', n.resolved_at, 'resolution', n.resolution) ORDER BY n.created_at)
                      FROM sale_notes n WHERE n.sale_id = s.id), '[]') AS notes,
            (SELECT o.number::text FROM pos_orders o WHERE o.id = s.pos_order_id) AS order_number, s.fiscal_deferred,
            (SELECT d.status FROM fiscal_documents d WHERE d.sale_id = s.id) AS fiscal_status,
            (SELECT l.code FROM cart_rentals r JOIN locations l ON l.id = r.cart_id WHERE r.sale_id = s.id LIMIT 1) AS cart_code
     FROM sales s WHERE s.cash_session_id = $1 ORDER BY s.sold_at DESC LIMIT 200`, [session.id],
  );
  return rows;
}

/**
 * Cancelamento (somente Proprietário, com motivo): devolve o estoque, estorna o dinheiro do caixa e cancela a venda.
 * Venda com cartão/Pix já consolidada em contas a receber não é cancelada aqui (ajuste o recebível no Financeiro).
 */
/**
 * Proprietário autoriza no caixa de outro usuário digitando a própria senha (sem trocar de login).
 * Devolve o ator "Proprietário" para a operação; a auditoria guarda quem pediu e quem autorizou. Senha errada também fica registrada.
 */
export async function ownerActorByPassword(actor: Actor, ownerId: string, password: string, what: string): Promise<Actor> {
  const db = getPool();
  const u = (await db.query<{ id: string; name: string; password_hash: string; locked_until: Date | null; ok: boolean }>(
    `SELECT u.id, u.name, u.password_hash, u.locked_until, (u.is_active AND u.deleted_at IS NULL AND r.code = $2) AS ok
     FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1`, [ownerId, OWNER_ROLE],
  )).rows[0];
  if (!u || !u.ok) throw Errors.badRequest('Escolha um Proprietário ativo.');
  if (u.locked_until && u.locked_until > new Date()) throw Errors.locked('O acesso deste Proprietário está bloqueado por tentativas erradas. Tente mais tarde.');
  if (!(await verifyPassword(u.password_hash, password))) {
    await writeAudit(db, actor.audit, { action: 'pos.owner_password_denied', entity: 'user', entityId: u.id, metadata: { what } });
    throw Errors.businessRule('Senha do Proprietário incorreta.');
  }
  return { userId: u.id, roleCode: OWNER_ROLE, permissions: [...new Set([...actor.permissions, 'finance.manage', 'stock.adjust'])],
    audit: actor.audit, authorizedFor: { userId: actor.userId, what } } as Actor;
}

export async function cancelSale(actor: Actor, saleId: string, reason: string) {
  requireOwnerActor(actor, 'Somente o Proprietário pode cancelar vendas (no caixa, peça a senha do Proprietário).');
  const requestedBy = (actor as Actor & { authorizedFor?: { userId: string } }).authorizedFor?.userId ?? null;
  return withTransaction(async (db) => {
    const s = (await db.query(
      `SELECT id, status, stock_status, stock_movement_id, consolidated_at, document_number, cash_session_id, net_amount::text, pos_order_id,
              connector_id, (sold_at AT TIME ZONE 'America/Sao_Paulo')::date::text AS sale_date
       FROM sales WHERE id = $1 AND document_model = 'CAIXA' FOR UPDATE`, [saleId],
    )).rows[0];
    if (!s) throw Errors.notFound('Venda não encontrada.');
    if (s.status === 'cancelada') throw Errors.conflict('Venda já cancelada.');
    // troca: a devolução e a nova venda formam um só registro — cancelar uma das pontas deixaria estoque/crédito errados
    const ex = (await db.query<{ number: string; side: string }>(
      `SELECT number::text, CASE WHEN original_sale_id = $1 THEN 'original' ELSE 'nova' END AS side FROM pos_exchanges WHERE original_sale_id = $1 OR new_sale_id = $1 LIMIT 1`, [saleId],
    )).rows[0];
    if (ex) throw Errors.businessRule(ex.side === 'original'
      ? `Esta venda já teve troca (nº ${ex.number}): os itens trocados voltaram ao estoque e o valor virou crédito de outra venda. Ela não pode mais ser cancelada; se o cliente desistir de vez, faça uma nova troca ou registre a devolução de dinheiro no Financeiro.`
      : `Esta venda foi gerada pela troca nº ${ex.number} (paga com crédito de troca) e não pode ser cancelada. Se o cliente quiser outro produto, faça uma nova troca a partir desta venda.`);
    const pays = (await db.query<{ method_code: string; method_name: string; amount: string; settled_title_id: string | null }>(
      'SELECT p.method_code, pm.name AS method_name, p.amount::text, p.settled_title_id FROM sale_payments p JOIN payment_methods pm ON pm.code = p.method_code WHERE p.sale_id = $1', [saleId],
    )).rows;
    const why = `Cancelamento da venda do caixa nº ${s.document_number}: ${reason}`;
    const owner = elevate(actor, 'finance.manage', 'stock.adjust');
    // cartão/Pix já consolidado em Contas a receber (o recebível da operadora junta as vendas do dia): não se mexe nele.
    // Lança uma conta a PAGAR de devolução ao cliente (Deduções do DRE), com vencimento no repasse, para abater/estornar.
    const refunds: { method: string; amount: string; titleNumber: string }[] = [];
    if (s.consolidated_at) {
      const cat = (await db.query<{ id: string }>(
        `SELECT id FROM financial_categories WHERE kind = 'despesa' AND dre_group = 'deducoes' AND is_active ORDER BY (lower(name) = lower('Devoluções e cancelamentos de vendas')) DESC, created_at LIMIT 1`,
      )).rows[0];
      const byMethod = new Map<string, { name: string; cents: number }>();
      for (const p of pays.filter((x) => !x.settled_title_id && x.method_code !== 'troca')) {
        const m = byMethod.get(p.method_code) ?? { name: p.method_name, cents: 0 };
        m.cents += toCents(p.amount); byMethod.set(p.method_code, m);
      }
      if (byMethod.size && !cat) throw Errors.businessRule('Cadastre no Financeiro uma categoria de despesa do grupo "Deduções" (ex.: Devoluções e cancelamentos de vendas).');
      for (const [code, m] of byMethod) {
        if (m.cents <= 0) continue;
        const due = (await db.query<{ due: string | null; number: string | null }>(
          `SELECT max(i.due_date)::text AS due, max(t.number)::text AS number FROM pdv_daily_consolidations c
           JOIN financial_titles t ON t.id = c.title_id JOIN financial_installments i ON i.title_id = t.id
           WHERE c.connector_id = $1 AND c.sale_date = $2::date AND c.method_code = $3`, [s.connector_id, s.sale_date, code],
        )).rows[0];
        const today = todaySP();
        const t = await createTitleInDb(db as never, owner, {
          direction: 'pagar',
          description: `Devolução ao cliente — venda do caixa nº ${s.document_number} cancelada (${m.name})`,
          categoryId: cat!.id,
          counterparty: 'Clientes — PDV',
          document: `PDV ${s.sale_date}`,
          paymentMethodCode: code,
          competenceDate: today,
          issueDate: today,
          totalAmount: fromCents(m.cents),
          plan: { count: 1, firstDueDate: due?.due && due.due > today ? due.due : today },
          idempotencyKey: `pos:cancel-refund:${saleId}:${code}`,
          sourceType: 'pdv',
          sourceId: `cancel:${saleId}:${code}`,
          notes: `A venda já estava na consolidação de ${s.sale_date.split('-').reverse().join('/')} (conta a receber nº ${due?.number ?? '—'}). `
            + `Estorne a transação na maquininha/Pix e dê baixa aqui quando a operadora abater do repasse ou o valor for devolvido ao cliente. Motivo: ${reason}`,
        });
        refunds.push({ method: m.name, amount: fromCents(m.cents), titleNumber: t.number });
      }
    }
    for (const p of pays.filter((x) => x.settled_title_id)) {
      const tx = (await db.query<{ transaction_id: string }>(
        `SELECT st.transaction_id FROM installment_settlements st JOIN financial_installments i ON i.id = st.installment_id
         WHERE i.title_id = $1 AND NOT EXISTS (SELECT 1 FROM financial_transactions r WHERE r.reverses_id = st.transaction_id)`,
        [p.settled_title_id],
      )).rows;
      for (const t of tx) await reverseTransactionInDb(db as never, owner, t.transaction_id, why);
      await cancelTitleInDb(db as never, owner, p.settled_title_id!, why);
    }
    // aluguel de carrinho lançado com a venda: estorna/cancela a conta do aluguel e cancela a reserva
    for (const r of (await db.query<{ id: string; title_id: string | null; returned_on: string | null }>(
      'SELECT id, title_id, returned_on::text FROM cart_rentals WHERE sale_id = $1 AND cancelled_at IS NULL FOR UPDATE', [saleId],
    )).rows) {
      if (r.title_id) {
        const tx = (await db.query<{ transaction_id: string }>(
          `SELECT st.transaction_id FROM installment_settlements st JOIN financial_installments i ON i.id = st.installment_id
           WHERE i.title_id = $1 AND NOT EXISTS (SELECT 1 FROM financial_transactions x WHERE x.reverses_id = st.transaction_id)`, [r.title_id],
        )).rows;
        for (const t of tx) await reverseTransactionInDb(db as never, owner, t.transaction_id, why);
        const st = (await db.query<{ status: string }>('SELECT status FROM financial_titles WHERE id = $1', [r.title_id])).rows[0];
        if (st && st.status !== 'cancelado') await cancelTitleInDb(db as never, owner, r.title_id, why);
      }
      if (!r.returned_on) await db.query('UPDATE cart_rentals SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1', [r.id, actor.userId, why.slice(0, 300)]);
    }
    if (s.stock_status === 'alocada' && s.stock_movement_id) {
      const mv = await reverseMovement(db as never, owner, s.stock_movement_id, why);
      await db.query(`UPDATE sales SET stock_status = 'estornada', stock_reverse_movement_id = $2 WHERE id = $1`, [saleId, mv.id]);
      // venda de pedido: a mercadoria voltou para "Separado"; devolve ao local de origem (estorno da separação)
      if (s.pos_order_id) {
        const o = (await db.query<{ reserve_movement_id: string }>('SELECT reserve_movement_id FROM pos_orders WHERE id = $1', [s.pos_order_id])).rows[0];
        if (o) await reverseMovement(db as never, owner, o.reserve_movement_id, why);
      }
    } else if (s.stock_status === 'pendente') {
      await db.query(`UPDATE sales SET stock_status = 'nao_aplicavel', stock_pending_reason = NULL WHERE id = $1`, [saleId]);
    }
    await db.query(
      `UPDATE sales SET status = 'cancelada', cancelled_at = now(), cancel_reason = $2, cancelled_by = $3 WHERE id = $1`,
      [saleId, reason, actor.userId],
    );
    // NFC-e autorizada: cancela também na SEFAZ (por último, para não desfazer a venda se a SEFAZ recusar)
    const fiscal = await cancelDocumentInDb(db, saleId, reason, actor.userId);
    await writeAudit(db, actor.audit, { action: 'pos.sale_cancelled', entity: 'sale', entityId: saleId,
      metadata: { number: s.document_number, total: s.net_amount, reason, fiscal, ...(refunds.length ? { refundsAfterConsolidation: refunds } : {}), ...(requestedBy ? { authorizedByOwner: actor.userId, requestedBy, viaPassword: true } : {}) } });
    return { cancelled: true, refunds };
  });
}

// ------------------------------------------------------------------ comentários e correção da forma de pagamento
/**
 * O caixa não altera vendas. Se registrou uma forma e passou outra na maquininha (ex.: débito × crédito),
 * deixa um COMENTÁRIO na venda — durante o turno ou no fechamento. O financeiro/Proprietário vê, corrige a forma
 * de pagamento (com motivo, histórico e auditoria) e marca o comentário como resolvido.
 * Dinheiro não entra na correção: ele é conferido na gaveta e já está lançado no caixa.
 */
const NON_CASH = new Set(['pix', 'debito', 'credito', 'outros', 'transferencia']);
const canFix = (actor: Actor) => actor.permissions.includes('finance.manage') || actor.roleCode === OWNER_ROLE;

async function saleForNotes(db: { query: ReturnType<typeof getPool>['query'] }, saleId: string) {
  const s = (await db.query<{ id: string; document_number: string; status: string; consolidated_at: string | null; cash_session_id: string | null; opened_by: string | null }>(
    `SELECT v.id, v.document_number, v.status, v.consolidated_at, v.cash_session_id, cs.opened_by
     FROM sales v LEFT JOIN cash_sessions cs ON cs.id = v.cash_session_id WHERE v.id = $1 AND v.document_model = 'CAIXA'`, [saleId],
  )).rows[0];
  if (!s) throw Errors.notFound('Venda do caixa não encontrada.');
  return s;
}

export async function addSaleNote(actor: Actor, saleId: string, note: string) {
  const db = getPool();
  const s = await saleForNotes(db, saleId);
  const allowed = s.opened_by === actor.userId || actor.permissions.includes('pos.manage') || actor.permissions.includes('finance.view');
  if (!allowed) throw Errors.forbidden('Somente o operador do caixa desta venda, o financeiro ou o gerente podem comentar.');
  return withTransaction(async (tx) => {
    const r = (await tx.query<{ id: string; created_at: string }>(
      'INSERT INTO sale_notes (sale_id, note, created_by) VALUES ($1, $2, $3) RETURNING id, created_at', [saleId, note, actor.userId],
    )).rows[0]!;
    await writeAudit(tx, actor.audit, { action: 'pos.sale_note', entity: 'sale', entityId: saleId, metadata: { number: s.document_number, noteId: r.id } });
    return { id: r.id, createdAt: r.created_at };
  });
}

export async function resolveSaleNote(actor: Actor, noteId: string, resolution: string) {
  if (!canFix(actor)) throw Errors.forbidden('Somente o financeiro ou o Proprietário resolvem comentários de venda.');
  return withTransaction(async (db) => {
    const n = (await db.query<{ sale_id: string; resolved_at: string | null }>('SELECT sale_id, resolved_at FROM sale_notes WHERE id = $1 FOR UPDATE', [noteId])).rows[0];
    if (!n) throw Errors.notFound('Comentário não encontrado.');
    if (n.resolved_at) throw Errors.conflict('Comentário já resolvido.');
    await db.query('UPDATE sale_notes SET resolved_at = now(), resolved_by = $2, resolution = $3 WHERE id = $1', [noteId, actor.userId, resolution]);
    await writeAudit(db, actor.audit, { action: 'pos.sale_note_resolved', entity: 'sale', entityId: n.sale_id, metadata: { noteId, resolution } });
    return { resolved: true };
  });
}

export async function correctSalePayment(actor: Actor, saleId: string, input: { paymentId: string; toMethod: string; reason: string; noteId?: string | null }) {
  if (!canFix(actor)) throw Errors.forbidden('Somente o financeiro ou o Proprietário corrigem a forma de pagamento.');
  return withTransaction(async (db) => {
    const s = (await db.query<{ document_number: string; status: string; consolidated_at: string | null; sale_date: string; terminal: string | null }>(
      `SELECT v.document_number, v.status, v.consolidated_at, (v.sold_at AT TIME ZONE 'America/Sao_Paulo')::date::text AS sale_date, t.code AS terminal
       FROM sales v LEFT JOIN cash_sessions cs ON cs.id = v.cash_session_id LEFT JOIN pos_terminals t ON t.cash_account_id = cs.account_id
       WHERE v.id = $1 AND v.document_model = 'CAIXA' FOR UPDATE OF v`, [saleId],
    )).rows[0];
    if (!s) throw Errors.notFound('Venda do caixa não encontrada.');
    if (s.status !== 'concluida') throw Errors.businessRule('Venda cancelada não tem forma de pagamento a corrigir.');
    const p = (await db.query<{ method_code: string; amount: string; change_amount: string | null; settled_title_id: string | null }>(
      'SELECT method_code, amount::text, change_amount::text, settled_title_id FROM sale_payments WHERE id = $1 AND sale_id = $2', [input.paymentId, saleId],
    )).rows[0];
    if (!p) throw Errors.notFound('Pagamento não encontrado nesta venda.');
    if (p.method_code === input.toMethod) throw Errors.businessRule('A forma de pagamento já é essa.');
    // dinheiro → Pix/cartão: o caixa registrou dinheiro, mas o cliente passou no cartão/Pix
    const fromCash = p.method_code === 'dinheiro';
    if (fromCash) {
      if (!NON_CASH.has(input.toMethod)) throw Errors.businessRule('Dinheiro só pode ser corrigido para Pix, débito, crédito ou outros.');
      if (!p.settled_title_id) throw Errors.businessRule('Este pagamento em dinheiro não tem lançamento no caixa para corrigir.');
      if (toCents(p.change_amount ?? '0') > 0) {
        throw Errors.businessRule('Houve troco nesta venda: o dinheiro saiu da gaveta. Confira com o caixa e, se for o caso, cancele a venda e lance de novo.');
      }
    } else {
      if (s.consolidated_at) throw Errors.businessRule('Esta venda já foi consolidada em Contas a receber. Ajuste o recebível no Financeiro (Receber).');
      if (!NON_CASH.has(p.method_code) || !NON_CASH.has(input.toMethod) || p.settled_title_id) {
        throw Errors.businessRule('Para trocar para dinheiro, cancele a venda e lance de novo: o dinheiro é conferido na gaveta.');
      }
    }
    const m = (await db.query<{ name: string; settlement_days: number | null }>('SELECT name, settlement_days FROM payment_methods WHERE code = $1', [input.toMethod])).rows[0];
    if (!m) throw Errors.businessRule('Forma de pagamento inválida.');
    if (input.noteId) {
      const n = (await db.query('SELECT 1 FROM sale_notes WHERE id = $1 AND sale_id = $2', [input.noteId, saleId])).rowCount;
      if (!n) throw Errors.businessRule('Comentário não pertence a esta venda.');
    }
    let newTitle: string | null = null;
    let closedSession = false;
    if (fromCash) {
      const why = `Venda do caixa nº ${s.document_number}: registrada em dinheiro, paga em ${m.name}. ${input.reason}`.slice(0, 300);
      const fin = elevate(actor, 'finance.manage');
      closedSession = (await undoCashSaleSettlementInDb(db as never, fin, p.settled_title_id!, why)).closedSession;
      const cat = (await db.query<{ id: string }>(
        `SELECT id FROM financial_categories WHERE kind = 'receita' AND dre_group = 'receita_vendas' AND is_active ORDER BY (name = 'Vendas') DESC, created_at LIMIT 1`,
      )).rows[0];
      if (!cat) throw Errors.businessRule('Cadastre uma categoria de receita de vendas no Financeiro.');
      const t = await createTitleInDb(db, fin, {
        direction: 'receber', description: `Venda caixa ${s.terminal ?? ''} nº ${s.document_number} — ${m.name} (corrigida de dinheiro)`.replace('  ', ' '),
        categoryId: cat.id, counterparty: 'Clientes — caixa', paymentMethodCode: input.toMethod, competenceDate: s.sale_date, issueDate: s.sale_date,
        totalAmount: p.amount, idempotencyKey: `caixa:correcao:${input.paymentId}:${input.toMethod}`, sourceType: 'pdv', sourceId: saleId,
        plan: { count: 1, firstDueDate: addDays(s.sale_date, m.settlement_days ?? 0) },
        notes: `Correção da forma de pagamento: ${input.reason}`.slice(0, 500),
      });
      newTitle = t.id;
    }
    await db.query(`SELECT set_config('eskimo.payment_correction', 'on', true)`);
    await db.query('UPDATE sale_payments SET method_code = $2, nfce_code = $3, card_brand = NULL, settled_title_id = coalesce($4, settled_title_id) WHERE id = $1',
      [input.paymentId, input.toMethod, NFCE_CODE[input.toMethod] ?? '99', newTitle]);
    await db.query(`SELECT set_config('eskimo.payment_correction', 'off', true)`);
    const c = (await db.query<{ id: string }>(
      `INSERT INTO sale_payment_corrections (sale_id, payment_id, from_method, to_method, amount, reason, note_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [saleId, input.paymentId, p.method_code, input.toMethod, p.amount, input.reason, input.noteId ?? null, actor.userId],
    )).rows[0]!;
    if (input.noteId) {
      await db.query(
        'UPDATE sale_notes SET resolved_at = now(), resolved_by = $2, resolution = $3 WHERE id = $1 AND resolved_at IS NULL',
        [input.noteId, actor.userId, `Forma de pagamento corrigida: ${p.method_code} → ${input.toMethod}. ${input.reason}`],
      );
    }
    await writeAudit(db, actor.audit, {
      action: 'pos.sale_payment_corrected', entity: 'sale', entityId: saleId,
      metadata: { number: s.document_number, paymentId: input.paymentId, from: p.method_code, to: input.toMethod, amount: p.amount, reason: input.reason,
        ...(fromCash ? { cashReversed: true, closedSession, receivableTitleId: newTitle } : {}) },
    });
    return { id: c.id, from: p.method_code, to: input.toMethod, amount: p.amount, closedSession };
  });
}

/** Detalhe de todas as vendas de uma sessão (formas de pagamento, comentários e correções). */
export async function sessionSaleDetails(sessionId: string) {
  const { rows } = await getPool().query(
    `SELECT v.id, v.document_number AS number, v.sold_at, v.net_amount::text, v.status, v.late_reason,
       coalesce((SELECT json_agg(json_build_object('id', p.id, 'method', p.method_code, 'name', pm.name, 'amount', p.amount::text) ORDER BY pm.sort_order)
                 FROM sale_payments p JOIN payment_methods pm ON pm.code = p.method_code WHERE p.sale_id = v.id), '[]') AS payments,
       coalesce((SELECT json_agg(json_build_object('id', n.id, 'note', n.note, 'by', u.name, 'at', n.created_at, 'resolvedAt', n.resolved_at,
                                                   'resolution', n.resolution, 'resolvedBy', ru.name) ORDER BY n.created_at)
                 FROM sale_notes n JOIN users u ON u.id = n.created_by LEFT JOIN users ru ON ru.id = n.resolved_by WHERE n.sale_id = v.id), '[]') AS notes,
       coalesce((SELECT json_agg(json_build_object('from', fm.name, 'to', tm.name, 'amount', c.amount::text, 'reason', c.reason, 'by', cu.name, 'at', c.created_at) ORDER BY c.created_at)
                 FROM sale_payment_corrections c JOIN payment_methods fm ON fm.code = c.from_method JOIN payment_methods tm ON tm.code = c.to_method
                 JOIN users cu ON cu.id = c.created_by WHERE c.sale_id = v.id), '[]') AS corrections,
       v.consolidated_at IS NOT NULL AS consolidated
     FROM sales v WHERE v.cash_session_id = $1 ORDER BY v.sold_at, v.document_number`, [sessionId],
  );
  return rows;
}

/** Comentários pendentes (para o financeiro): venda, caixa, operador. */
/** Totais do turno por forma de pagamento (vendas concluídas) + iFood — o que o caixa confere no fechamento. */
export async function sessionMethodTotals(db: { query: ReturnType<typeof getPool>['query'] }, sessionId: string) {
  const rows = (await db.query<{ code: string; name: string; count: number; amount: string }>(
    `SELECT pm.code, pm.name, count(DISTINCT x.sale_id)::int AS count, coalesce(sum(x.amount), 0)::numeric(14,2)::text AS amount
     FROM payment_methods pm
     LEFT JOIN (SELECT p.method_code, p.sale_id, p.amount FROM sale_payments p JOIN sales v ON v.id = p.sale_id
                WHERE v.cash_session_id = $1 AND v.status = 'concluida') x ON x.method_code = pm.code
     GROUP BY pm.code, pm.name, pm.sort_order
     HAVING pm.code IN ('dinheiro', 'pix', 'debito', 'credito') OR count(x.sale_id) > 0
     ORDER BY CASE pm.code WHEN 'dinheiro' THEN 1 WHEN 'pix' THEN 2 WHEN 'debito' THEN 3 WHEN 'credito' THEN 4 ELSE 5 END, pm.sort_order`, [sessionId],
  )).rows;
  const ifood = (await db.query<{ count: number; amount: string }>(
    `SELECT count(*)::int AS count, coalesce(sum(items_amount - store_discount), 0)::numeric(14,2)::text AS amount FROM ifood_orders WHERE cash_session_id = $1 AND cancelled_at IS NULL`, [sessionId],
  )).rows[0]!;
  return [...rows, { code: 'ifood', name: 'iFood', count: ifood.count, amount: ifood.amount }];
}

/** Conferência do fechamento: totais por forma (somente leitura para o caixa). */
export async function closingCheck(terminalId: string) {
  const db = getPool();
  const { session } = await terminalWithSession(db, terminalId);
  if (!session) throw Errors.businessRule('O caixa já está fechado.');
  const methods = await sessionMethodTotals(db, session.id);
  const cancelled = (await db.query<{ n: number; v: string }>(
    `SELECT count(*)::int AS n, coalesce(sum(net_amount), 0)::text AS v FROM sales WHERE cash_session_id = $1 AND status = 'cancelada'`, [session.id],
  )).rows[0]!;
  const total = methods.reduce((t, m) => t + toCents(m.amount), 0);
  const opening = (await db.query<{ v: string }>('SELECT opening_counted::text AS v FROM cash_sessions WHERE id = $1', [session.id])).rows[0]?.v ?? '0.00';
  return { sessionId: session.id, sessionNumber: session.number, methods, total: fromCents(total), cancelled: { count: cancelled.n, amount: cancelled.v }, openingCounted: opening };
}

export async function listOpenMethodNotes() {
  const { rows } = await getPool().query(
    `SELECT n.id, n.method_code, n.method_name, n.system_amount::text, n.system_count, n.note, n.created_at, u.name AS by_name,
            n.session_id, cs.number::text AS session_number, t.name AS terminal_name
     FROM cash_session_method_notes n JOIN users u ON u.id = n.created_by JOIN cash_sessions cs ON cs.id = n.session_id
     LEFT JOIN pos_terminals t ON t.cash_account_id = cs.account_id
     WHERE n.resolved_at IS NULL ORDER BY n.created_at`,
  );
  return rows;
}

export async function resolveMethodNote(actor: Actor, noteId: string, resolution: string) {
  if (!canFix(actor)) throw Errors.forbidden('Somente o financeiro ou o Proprietário resolvem comentários do fechamento.');
  return withTransaction(async (db) => {
    const n = (await db.query<{ session_id: string; resolved_at: string | null }>('SELECT session_id, resolved_at FROM cash_session_method_notes WHERE id = $1 FOR UPDATE', [noteId])).rows[0];
    if (!n) throw Errors.notFound('Comentário não encontrado.');
    if (n.resolved_at) throw Errors.conflict('Comentário já resolvido.');
    await db.query('UPDATE cash_session_method_notes SET resolved_at = now(), resolved_by = $2, resolution = $3 WHERE id = $1', [noteId, actor.userId, resolution]);
    await writeAudit(db, actor.audit, { action: 'pos.method_note_resolved', entity: 'cash_session', entityId: n.session_id, metadata: { noteId, resolution } });
    return { resolved: true };
  });
}

export async function listOpenSaleNotes() {
  const { rows } = await getPool().query(
    `SELECT n.id, n.note, n.created_at, u.name AS by_name, v.id AS sale_id, v.document_number AS sale_number, v.sold_at, v.net_amount::text,
            v.cash_session_id AS session_id, cs.number::text AS session_number, t.name AS terminal_name
     FROM sale_notes n JOIN sales v ON v.id = n.sale_id JOIN users u ON u.id = n.created_by
     LEFT JOIN cash_sessions cs ON cs.id = v.cash_session_id LEFT JOIN pos_terminals t ON t.cash_account_id = cs.account_id
     WHERE n.resolved_at IS NULL ORDER BY n.created_at`,
  );
  return rows;
}

/** Pedido pago: emite a NFC-e pendente (na entrega da mercadoria). */
export async function emitDeferredNfce(actor: Actor, saleId: string) {
  need(actor, 'pos.operate');
  const { getFiscalConfig } = await import('../fiscal/fiscal.service.js');
  if (!(await getFiscalConfig()).enabled) throw Errors.businessRule('A emissão de nota fiscal não está ligada (Configurações › Nota fiscal).');
  const s = (await getPool().query<{ status: string; document_model: string; document_number: string }>('SELECT status, document_model, document_number FROM sales WHERE id = $1', [saleId])).rows[0];
  if (!s || s.document_model !== 'CAIXA') throw Errors.notFound('Venda do caixa não encontrada.');
  if (s.status === 'cancelada') throw Errors.businessRule('Venda cancelada não emite nota.');
  const doc = await emitForSale(saleId, { userId: actor.userId, force: true });
  await writeAudit(getPool(), actor.audit, { action: 'pos.nfce_emit_deferred', entity: 'sale', entityId: saleId, metadata: { number: s.document_number } });
  return doc;
}
