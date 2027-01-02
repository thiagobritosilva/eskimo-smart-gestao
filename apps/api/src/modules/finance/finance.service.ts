import type pg from 'pg';
import { getPool, withTransaction, type Queryable } from '../../db/pool.js';
import { writeAudit } from '../../lib/audit.js';
import { requireOwnerActor } from '../../lib/actor.js';
import { Errors } from '../../lib/errors.js';
import { addDays, addMonths, fromCents, splitCents, toCents, todaySP } from '../../lib/money.js';
import type { Actor } from '../stock/stock.service.js';

/**
 * Serviço financeiro — único ponto que altera saldos e títulos.
 *
 *  - Título (a pagar/receber) = fato econômico, com data de COMPETÊNCIA (base do DRE).
 *  - Parcelas = quando vence. Venda parcelada no cartão vira parcelas futuras, nunca saldo imediato.
 *  - Transação = dinheiro que efetivamente entrou/saiu de uma conta (regime de CAIXA). Imutável.
 *  - Liquidação: dinheiro = principal + juros − desconto − taxa (composição gravada para o DRE).
 *  - Correção = estorno (lançamento inverso); nada é apagado.
 *  - Transferência, sangria e suprimento movem dinheiro entre contas sem afetar o resultado.
 */

type Db = pg.PoolClient;

function require(actor: Actor, perm: string, msg?: string) {
  if (!actor.permissions.includes(perm)) throw Errors.forbidden(msg);
}

// =====================================================================
// Contas
// =====================================================================
export async function listAccounts(db: Queryable = getPool()) {
  const { rows } = await db.query(
    `SELECT a.id, a.kind, a.name, a.bank_name, a.agency, a.account_number, a.opening_balance::text,
            a.opening_date::text, a.allow_negative, a.is_active, b.balance::text, b.opening_known,
            (SELECT count(*)::int FROM financial_transactions t WHERE t.account_id = a.id) AS transactions_count,
            (SELECT s.id FROM cash_sessions s WHERE s.account_id = a.id AND s.status = 'aberta') AS open_session_id,
            (SELECT json_build_object('number', s.number::text, 'opened_at', s.opened_at, 'opened_by', u.name, 'opening', s.opening_counted::text,
                      'sales', (SELECT count(*) FROM sales v WHERE v.cash_session_id = s.id AND v.status = 'concluida'),
                      'total', (SELECT coalesce(sum(v.net_amount), 0)::text FROM sales v WHERE v.cash_session_id = s.id AND v.status = 'concluida'))
             FROM cash_sessions s JOIN users u ON u.id = s.opened_by WHERE s.account_id = a.id AND s.status = 'aberta') AS open_session,
            (SELECT t.id FROM pos_terminals t WHERE t.cash_account_id = a.id AND t.deleted_at IS NULL) AS pos_terminal_id
     FROM financial_accounts a JOIN financial_account_balances b ON b.account_id = a.id
     ORDER BY a.is_active DESC, CASE a.kind WHEN 'caixa' THEN 0 WHEN 'banco' THEN 1 ELSE 2 END, a.name`,
  );
  return rows;
}

export interface AccountInput {
  kind: 'caixa' | 'banco' | 'carteira_digital';
  name: string;
  bankName?: string | null;
  agency?: string | null;
  accountNumber?: string | null;
  /** null = saldo inicial ainda não informado (nada é inventado). */
  openingBalance: string | null;
  openingDate: string;
  allowNegative?: boolean;
}

export async function createAccount(actor: Actor, input: AccountInput) {
  require(actor, 'finance.manage');
  return withTransaction(async (db) => {
    const dup = await db.query('SELECT 1 FROM financial_accounts WHERE lower(name) = lower($1)', [input.name]);
    if (dup.rowCount) throw Errors.conflict('Já existe uma conta com este nome.');
    if (input.kind === 'caixa' && input.allowNegative) throw Errors.businessRule('Caixa físico não pode ter saldo negativo.');
    if (input.kind === 'caixa' && input.openingBalance == null) throw Errors.businessRule('Informe o valor em dinheiro do caixa (fundo de troco).');
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO financial_accounts (kind, name, bank_name, agency, account_number, opening_balance, opening_date, allow_negative, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [input.kind, input.name.trim(), input.bankName || null, input.agency || null, input.accountNumber || null,
        input.openingBalance == null ? null : fromCents(toCents(input.openingBalance, 'saldo inicial')), input.openingDate,
        // sem saldo inicial não há como conferir 'saldo insuficiente'
        input.openingBalance == null ? true : input.allowNegative ?? false, actor.userId],
    );
    await writeAudit(db, actor.audit, { action: 'finance.account_created', entity: 'financial_account', entityId: rows[0]!.id, after: input });
    return rows[0]!;
  });
}

export async function updateAccount(actor: Actor, id: string, input: Partial<AccountInput> & { isActive?: boolean }) {
  require(actor, 'finance.manage');
  return withTransaction(async (db) => {
    const { rows } = await db.query(
      `SELECT a.*, (SELECT count(*)::int FROM financial_transactions t WHERE t.account_id = a.id) AS tx
       FROM financial_accounts a WHERE a.id = $1 FOR UPDATE`,
      [id],
    );
    const before = rows[0];
    if (!before) throw Errors.notFound('Conta não encontrada.');
    if (input.kind && input.kind !== before.kind) throw Errors.businessRule('O tipo da conta não pode ser alterado.');
    // informar o saldo inicial que estava "não informado" é completar o dado (permitido); trocar um saldo já informado, não
    const completingOpening = before.opening_balance == null && input.openingBalance != null;
    if (completingOpening && input.openingDate) {
      const first = (await db.query<{ d: string | null }>(
        `SELECT min((occurred_at AT TIME ZONE 'America/Sao_Paulo')::date)::text AS d FROM financial_transactions WHERE account_id = $1`, [id],
      )).rows[0]!.d;
      if (first && input.openingDate > first) {
        throw Errors.businessRule(`A data do saldo inicial deve ser até ${first.split('-').reverse().join('/')} (primeira movimentação registrada).`);
      }
    }
    if ((input.openingBalance !== undefined || input.openingDate !== undefined) && before.tx > 0 && !completingOpening) {
      const sameBal = input.openingBalance === undefined
        || (input.openingBalance == null ? before.opening_balance == null : before.opening_balance != null && toCents(input.openingBalance) === toCents(before.opening_balance));
      const sameDate = input.openingDate === undefined || input.openingDate === before.opening_date.toISOString().slice(0, 10);
      if (!sameBal || !sameDate) {
        throw Errors.businessRule('Saldo e data de abertura não podem ser alterados após a primeira movimentação.');
      }
    }
    if (before.kind === 'caixa' && input.allowNegative) throw Errors.businessRule('Caixa físico não pode ter saldo negativo.');
    if (input.isActive === false) {
      const s = await db.query(`SELECT 1 FROM cash_sessions WHERE account_id = $1 AND status = 'aberta'`, [id]);
      if (s.rowCount) throw Errors.businessRule('Feche a sessão de caixa antes de desativar a conta.');
    }
    const map: Record<string, string> = {
      name: 'name', bankName: 'bank_name', agency: 'agency', accountNumber: 'account_number',
      openingBalance: 'opening_balance', openingDate: 'opening_date', allowNegative: 'allow_negative', isActive: 'is_active',
    };
    const sets: string[] = [];
    const values: unknown[] = [id];
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined || !map[k]) continue;
      values.push(k === 'openingBalance' ? (v == null ? null : fromCents(toCents(v as string))) : typeof v === 'string' && !v.trim() ? null : v);
      sets.push(`${map[k]} = $${values.length}`);
    }
    if (sets.length) await db.query(`UPDATE financial_accounts SET ${sets.join(', ')} WHERE id = $1`, values);
    const after = (await db.query('SELECT * FROM financial_accounts WHERE id = $1', [id])).rows[0];
    await writeAudit(db, actor.audit, { action: 'finance.account_updated', entity: 'financial_account', entityId: id, before, after });
    return after;
  });
}

interface AccountRow { id: string; kind: string; name: string; opening_date: string; allow_negative: boolean; is_active: boolean; balance: string; opening_known: boolean }

async function lockAccount(db: Db, id: string): Promise<AccountRow> {
  // Trava a conta ANTES de ler o saldo: movimentações concorrentes ficam serializadas.
  const lock = await db.query('SELECT 1 FROM financial_accounts WHERE id = $1 FOR UPDATE', [id]);
  if (!lock.rowCount) throw Errors.notFound('Conta financeira não encontrada.');
  const { rows } = await db.query<AccountRow>(
    `SELECT a.id, a.kind, a.name, a.opening_date::text, a.allow_negative, a.is_active, b.balance::text, b.opening_known
     FROM financial_accounts a JOIN financial_account_balances b ON b.account_id = a.id WHERE a.id = $1`,
    [id],
  );
  return rows[0]!;
}

function assertDate(account: AccountRow, occurredAt: string | null | undefined) {
  if (!account.is_active) throw Errors.businessRule(`A conta "${account.name}" está inativa.`);
  if (!occurredAt) return;
  const unknownOpening = !account.opening_known; // sem saldo inicial não há data de abertura a proteger
  const d = new Date(occurredAt);
  if (Number.isNaN(d.getTime())) throw Errors.badRequest('Data inválida.');
  if (d.getTime() > Date.now() + 5 * 60_000) throw Errors.badRequest('A data não pode estar no futuro.');
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(d);
  if (!unknownOpening && ymd < account.opening_date) {
    throw Errors.businessRule(`A data é anterior à abertura da conta "${account.name}" (${account.opening_date.split('-').reverse().join('/')}).`);
  }
}

/**
 * A loja usa uma conta só e não precisa cadastrá-la antes: sem conta informada, usa a única conta ativa;
 * se não houver nenhuma, cria a "Conta principal" SEM saldo inicial (nada é inventado; o saldo pode ser
 * informado depois). Com mais de uma conta, é preciso escolher.
 */
export async function resolveAccountId(db: Db, actor: Actor, accountId: string | null | undefined, occurredAt?: string | null): Promise<string> {
  if (accountId) return accountId;
  await db.query('LOCK TABLE financial_accounts IN SHARE ROW EXCLUSIVE MODE');
  // as gavetas dos caixas (frente de caixa) não contam: o pagamento sem conta vai para a conta da loja
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM financial_accounts WHERE is_active AND id NOT IN (SELECT cash_account_id FROM pos_terminals) AND lower(name) <> lower('${TRANSIT_ACCOUNT}') ORDER BY created_at`);
  if (rows.length === 1) return rows[0]!.id;
  if (rows.length > 1) throw Errors.badRequest('Escolha a conta do pagamento.');
  const day = occurredAt
    ? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(occurredAt))
    : new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  const exists = await db.query<{ id: string }>(`SELECT id FROM financial_accounts WHERE lower(name) = 'conta principal'`);
  if (exists.rowCount) {
    await db.query('UPDATE financial_accounts SET is_active = true WHERE id = $1', [exists.rows[0]!.id]);
    return exists.rows[0]!.id;
  }
  const { rows: created } = await db.query<{ id: string }>(
    `INSERT INTO financial_accounts (kind, name, opening_balance, opening_date, allow_negative, created_by)
     VALUES ('banco', 'Conta principal', NULL, $1, true, $2) RETURNING id`,
    [day, actor.userId],
  );
  await writeAudit(db, actor.audit, {
    action: 'finance.account_created', entity: 'financial_account', entityId: created[0]!.id,
    after: { kind: 'banco', name: 'Conta principal', openingBalance: null, openingDate: day, origem: 'criada automaticamente no primeiro pagamento' },
  });
  return created[0]!.id;
}

function assertFunds(account: AccountRow, outCents: number) {
  if (account.allow_negative || !account.opening_known) return;
  const after = toCentsSigned(account.balance) - outCents;
  if (after < 0) {
    throw Errors.businessRule(`Saldo insuficiente em "${account.name}": disponível R$ ${fromCents(toCentsSigned(account.balance)).replace('.', ',')}.`);
  }
}

export function toCentsSigned(v: string): number {
  return v.startsWith('-') ? -toCents(v.slice(1)) : toCents(v);
}

async function openSessionId(db: Db, accountId: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(`SELECT id FROM cash_sessions WHERE account_id = $1 AND status = 'aberta'`, [accountId]);
  return rows[0]?.id ?? null;
}

async function insertTx(
  db: Db,
  actor: Actor,
  t: {
    accountId: string; direction: 'entrada' | 'saida'; amountCents: number; kind: string; description: string;
    occurredAt?: string | null; paymentMethodCode?: string | null; transferGroup?: string | null; cashSessionId?: string | null;
    categoryId?: string | null; reversesId?: string | null; idempotencyKey?: string | null;
  },
) {
  const { rows } = await db.query<{ id: string; number: string }>(
    `INSERT INTO financial_transactions (account_id, occurred_at, direction, amount, kind, description, payment_method_code,
                                         transfer_group, cash_session_id, category_id, reverses_id, idempotency_key, user_id)
     VALUES ($1, coalesce($2::timestamptz, now()), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id, number::text`,
    [t.accountId, t.occurredAt ?? null, t.direction, fromCents(t.amountCents), t.kind, t.description, t.paymentMethodCode ?? null,
      t.transferGroup ?? null, t.cashSessionId ?? null, t.categoryId ?? null, t.reversesId ?? null, t.idempotencyKey ?? null, actor.userId],
  );
  return rows[0] ?? null;
}

// =====================================================================
// Categorias e formas de pagamento
// =====================================================================
export async function listCategories() {
  const { rows } = await getPool().query(
    `SELECT c.id, c.kind, c.name, c.dre_group, c.is_active,
            (SELECT count(*)::int FROM financial_titles t WHERE t.category_id = c.id) AS titles_count
     FROM financial_categories c ORDER BY c.kind DESC, c.name`,
  );
  return rows;
}

export async function saveCategory(
  actor: Actor,
  id: string | null,
  input: { kind: 'receita' | 'despesa'; name: string; dreGroup: string; isActive: boolean },
) {
  require(actor, 'finance.manage');
  return withTransaction(async (db) => {
    const dup = await db.query('SELECT 1 FROM financial_categories WHERE kind = $1 AND lower(name) = lower($2) AND id IS DISTINCT FROM $3', [input.kind, input.name, id]);
    if (dup.rowCount) throw Errors.conflict('Já existe uma categoria com este nome.');
    if (id) {
      // mudar categoria existente altera relatórios (DRE) de meses passados
      requireOwnerActor(actor, 'Somente o Proprietário pode alterar categorias (afeta os relatórios).');
      const before = (await db.query('SELECT * FROM financial_categories WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!before) throw Errors.notFound('Categoria não encontrada.');
      if (before.kind !== input.kind) throw Errors.businessRule('Não é possível mudar uma categoria de receita para despesa (ou vice-versa).');
      const { rows } = await db.query(
        'UPDATE financial_categories SET name = $2, dre_group = $3, is_active = $4 WHERE id = $1 RETURNING *',
        [id, input.name.trim(), input.dreGroup, input.isActive],
      );
      await writeAudit(db, actor.audit, { action: 'finance.category_updated', entity: 'financial_category', entityId: id, before, after: rows[0] });
      return rows[0];
    }
    const { rows } = await db.query(
      'INSERT INTO financial_categories (kind, name, dre_group, is_active) VALUES ($1, $2, $3, $4) RETURNING *',
      [input.kind, input.name.trim(), input.dreGroup, input.isActive],
    );
    await writeAudit(db, actor.audit, { action: 'finance.category_created', entity: 'financial_category', entityId: rows[0].id, after: rows[0] });
    return rows[0];
  });
}

export async function listPaymentMethods() {
  const { rows } = await getPool().query(
    'SELECT code, name, fee_percent::text, settlement_days, is_active FROM payment_methods ORDER BY sort_order',
  );
  return rows;
}

export async function updatePaymentMethod(
  actor: Actor,
  code: string,
  input: { feePercent: string | null; settlementDays: number | null; isActive: boolean },
) {
  require(actor, 'finance.manage');
  return withTransaction(async (db) => {
    const before = (await db.query('SELECT * FROM payment_methods WHERE code = $1 FOR UPDATE', [code])).rows[0];
    if (!before) throw Errors.notFound('Forma de pagamento não encontrada.');
    const { rows } = await db.query(
      `UPDATE payment_methods SET fee_percent = $2, settlement_days = $3, is_active = $4 WHERE code = $1
       RETURNING code, name, fee_percent::text, settlement_days, is_active`,
      [code, input.feePercent, input.settlementDays, input.isActive],
    );
    await writeAudit(db, actor.audit, { action: 'finance.payment_method_updated', entity: 'payment_method', entityId: code, before, after: rows[0] });
    return rows[0];
  });
}

// =====================================================================
// Títulos e parcelas
// =====================================================================
export interface TitleInput {
  direction: 'pagar' | 'receber';
  description: string;
  categoryId: string;
  counterparty?: string | null;
  document?: string | null;
  paymentMethodCode?: string | null;
  competenceDate: string;
  issueDate?: string | null;
  totalAmount: string;
  notes?: string | null;
  idempotencyKey: string;
  /** Parcelas explícitas OU geração automática. */
  installments?: { dueDate: string; amount: string }[];
  plan?: { count: number; firstDueDate: string; intervalDays?: number | null };
  /** Já quitado no ato (à vista). */
  settleNow?: { accountId?: string | null; occurredAt?: string | null } | null;
}

async function refreshTitleStatus(db: Db, titleId: string) {
  await db.query(
    `UPDATE financial_titles t SET status = CASE
        WHEN s.settled = 0 THEN 'aberto' WHEN s.settled < s.total THEN 'parcial' ELSE 'quitado' END
     FROM (SELECT sum(settled) AS settled, sum(amount) AS total FROM financial_installments WHERE title_id = $1) s
     WHERE t.id = $1 AND t.status <> 'cancelado'`,
    [titleId],
  );
}

export async function createTitle(actor: Actor, input: TitleInput) {
  require(actor, 'finance.manage');
  return withTransaction((db) => createTitleInDb(db, actor, input));
}

/**
 * Cria o título dentro de uma transação existente. Usado também pelo recebimento de compras,
 * que gera a conta a pagar na MESMA transação da entrada de estoque (tudo ou nada).
 */
export async function createTitleInDb(
  db: Db,
  actor: Actor,
  input: TitleInput & { sourceType?: 'manual' | 'compra' | 'pdv' | 'importacao' | 'recorrente' | 'aluguel_carrinho' | 'ifood'; sourceId?: string | null },
) {
  if (input.settleNow) require(actor, 'finance.manage', 'Quitar no ato exige permissão financeira.');
  const totalCents = toCents(input.totalAmount, 'valor total');
  if (totalCents <= 0) throw Errors.badRequest('O valor deve ser maior que zero.');

  let parts: { dueDate: string; cents: number }[];
  if (input.installments?.length) {
    parts = input.installments.map((i, n) => ({ dueDate: i.dueDate, cents: toCents(i.amount, `parcela ${n + 1}`) }));
    const sum = parts.reduce((s, p) => s + p.cents, 0);
    if (sum !== totalCents) throw Errors.badRequest(`A soma das parcelas (R$ ${fromCents(sum)}) difere do total (R$ ${fromCents(totalCents)}).`);
    if (parts.some((p) => p.cents <= 0)) throw Errors.badRequest('Todas as parcelas devem ser maiores que zero.');
  } else {
    const plan = input.plan ?? { count: 1, firstDueDate: input.competenceDate };
    if (plan.count < 1 || plan.count > 120) throw Errors.badRequest('Número de parcelas inválido (1 a 120).');
    const amounts = splitCents(totalCents, plan.count);
    parts = amounts.map((cents, i) => ({
      cents,
      dueDate: plan.intervalDays ? addDays(plan.firstDueDate, plan.intervalDays * i) : addMonths(plan.firstDueDate, i),
    }));
  }
  if (input.settleNow && parts.length > 1) throw Errors.badRequest('Quitação no ato só é possível para pagamento em parcela única.');

  {
    const cat = (await db.query<{ kind: string; is_active: boolean }>('SELECT kind, is_active FROM financial_categories WHERE id = $1', [input.categoryId])).rows[0];
    if (!cat) throw Errors.badRequest('Categoria inexistente.');
    if ((input.direction === 'pagar') !== (cat.kind === 'despesa')) {
      throw Errors.badRequest(input.direction === 'pagar' ? 'Conta a pagar exige categoria de despesa.' : 'Conta a receber exige categoria de receita.');
    }
    if (!cat.is_active) throw Errors.businessRule('Categoria inativa.');
    if (input.paymentMethodCode) {
      const pm = await db.query('SELECT 1 FROM payment_methods WHERE code = $1', [input.paymentMethodCode]);
      if (!pm.rowCount) throw Errors.badRequest('Forma de pagamento inexistente.');
    }

    const { rows } = await db.query<{ id: string; number: string }>(
      `INSERT INTO financial_titles (direction, description, category_id, counterparty, document, payment_method_code,
                                     competence_date, issue_date, total_amount, notes, idempotency_key, created_by,
                                     source_type, source_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, coalesce($8::date, current_date), $9, $10, $11, $12, $13, $14)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING id, number::text`,
      [input.direction, input.description.trim(), input.categoryId, input.counterparty || null, input.document || null,
        input.paymentMethodCode || null, input.competenceDate, input.issueDate || null, fromCents(totalCents),
        input.notes || null, input.idempotencyKey, actor.userId, input.sourceType ?? 'manual', input.sourceId ?? null],
    );
    if (!rows[0]) {
      const ex = await db.query<{ id: string; number: string }>('SELECT id, number::text FROM financial_titles WHERE idempotency_key = $1', [input.idempotencyKey]);
      return { ...ex.rows[0]!, duplicate: true };
    }
    const title = rows[0];
    const instIds: string[] = [];
    for (const [i, p] of parts.entries()) {
      const r = await db.query<{ id: string }>(
        'INSERT INTO financial_installments (title_id, number, due_date, amount) VALUES ($1, $2, $3, $4) RETURNING id',
        [title.id, i + 1, p.dueDate, fromCents(p.cents)],
      );
      instIds.push(r.rows[0]!.id);
    }
    await writeAudit(db, actor.audit, {
      action: 'finance.title_created', entity: 'financial_title', entityId: title.id,
      after: { ...input, installments: parts.map((p) => ({ dueDate: p.dueDate, amount: fromCents(p.cents) })) },
    });
    if (input.settleNow) {
      await settleInDb(db, actor, instIds[0]!, {
        accountId: input.settleNow.accountId,
        occurredAt: input.settleNow.occurredAt,
        principal: fromCents(totalCents),
        idempotencyKey: `${input.idempotencyKey}:quitacao`,
        paymentMethodCode: input.paymentMethodCode,
      });
    }
    return { ...title, duplicate: false };
  }
}

export async function updateTitle(
  actor: Actor,
  id: string,
  input: { description?: string; categoryId?: string; counterparty?: string | null; document?: string | null; competenceDate?: string; notes?: string | null; dueDates?: { installmentId: string; dueDate: string }[]; reason?: string },
) {
  require(actor, 'finance.manage');
  requireOwnerActor(actor);
  return withTransaction(async (db) => {
    const before = (await db.query('SELECT * FROM financial_titles WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!before) throw Errors.notFound('Título não encontrado.');
    if (before.status === 'cancelado') throw Errors.businessRule('Título cancelado não pode ser alterado.');
    if (input.categoryId) {
      const cat = (await db.query<{ kind: string }>('SELECT kind FROM financial_categories WHERE id = $1', [input.categoryId])).rows[0];
      if (!cat) throw Errors.badRequest('Categoria inexistente.');
      if ((before.direction === 'pagar') !== (cat.kind === 'despesa')) throw Errors.badRequest('Categoria incompatível com o tipo do título.');
    }
    const map: Record<string, string> = { description: 'description', categoryId: 'category_id', counterparty: 'counterparty', document: 'document', competenceDate: 'competence_date', notes: 'notes' };
    const sets: string[] = [];
    const values: unknown[] = [id];
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined || !map[k]) continue;
      values.push(typeof v === 'string' && !v.trim() ? null : v);
      sets.push(`${map[k]} = $${values.length}`);
    }
    if (sets.length) await db.query(`UPDATE financial_titles SET ${sets.join(', ')} WHERE id = $1`, values);
    for (const d of input.dueDates ?? []) {
      const r = await db.query('UPDATE financial_installments SET due_date = $3 WHERE id = $1 AND title_id = $2 AND settled < amount', [d.installmentId, id, d.dueDate]);
      if (!r.rowCount) throw Errors.businessRule('Só é possível alterar o vencimento de parcelas em aberto.');
    }
    const after = (await db.query('SELECT * FROM financial_titles WHERE id = $1', [id])).rows[0];
    await writeAudit(db, actor.audit, { action: 'finance.title_updated', entity: 'financial_title', entityId: id, before, after: { ...after, dueDates: input.dueDates }, metadata: { reason: input.reason ?? null } });
    return after;
  });
}

export async function cancelTitle(actor: Actor, id: string, reason: string) {
  require(actor, 'finance.manage');
  requireOwnerActor(actor);
  return withTransaction((db) => cancelTitleInDb(db, actor, id, reason));
}

export async function cancelTitleInDb(db: Db, actor: Actor, id: string, reason: string) {
  {
    const t = (await db.query('SELECT * FROM financial_titles WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!t) throw Errors.notFound('Título não encontrado.');
    if (t.status === 'cancelado') throw Errors.conflict('Título já cancelado.');
    const paid = await db.query('SELECT 1 FROM financial_installments WHERE title_id = $1 AND settled > 0', [id]);
    if (paid.rowCount) throw Errors.businessRule('Há pagamentos/recebimentos registrados. Estorne-os antes de cancelar o título.');
    await db.query(`UPDATE financial_titles SET status = 'cancelado', cancelled_by = $2, cancelled_at = now(), cancel_reason = $3 WHERE id = $1`, [id, actor.userId, reason]);
    await writeAudit(db, actor.audit, { action: 'finance.title_cancelled', entity: 'financial_title', entityId: id, before: t, after: { status: 'cancelado' }, metadata: { reason } });
    return { cancelled: true };
  }
}

// =====================================================================
// Liquidação de parcela (pagamento / recebimento)
// =====================================================================
export interface SettleInput {
  /** Opcional: com uma conta só (ou nenhuma), o sistema resolve sozinho. */
  accountId?: string | null;
  occurredAt?: string | null;
  principal: string;
  interest?: string | null;
  discount?: string | null;
  fee?: string | null;
  paymentMethodCode?: string | null;
  idempotencyKey: string;
}

export async function settleInstallment(actor: Actor, installmentId: string, input: SettleInput) {
  require(actor, 'finance.manage');
  return withTransaction((db) => settleInDb(db, actor, installmentId, input));
}

async function findByKey(db: Db, key: string) {
  const { rows } = await db.query<{ id: string; number: string }>(
    'SELECT id, number::text FROM financial_transactions WHERE idempotency_key = $1',
    [key],
  );
  return rows[0] ? { ...rows[0], duplicate: true as const } : null;
}

export async function settleInDb(db: Db, actor: Actor, installmentId: string, input: SettleInput) {
  const { rows } = await db.query<{ id: string; title_id: string; number: number; amount: string; settled: string; direction: 'pagar' | 'receber'; status: string; description: string; title_number: string; payment_method_code: string | null }>(
    `SELECT i.id, i.title_id, i.number, i.amount::text, i.settled::text, t.direction, t.status, t.description,
            t.number::text AS title_number, t.payment_method_code
     FROM financial_installments i JOIN financial_titles t ON t.id = i.title_id
     WHERE i.id = $1 FOR UPDATE OF i, t`,
    [installmentId],
  );
  const inst = rows[0];
  if (!inst) throw Errors.notFound('Parcela não encontrada.');
  // Repetição da mesma operação: devolve o lançamento original antes de qualquer outra validação.
  const repeated = await findByKey(db, input.idempotencyKey);
  if (repeated) return repeated;
  if (inst.status === 'cancelado') throw Errors.businessRule('Título cancelado.');

  const principal = toCents(input.principal, 'valor da parcela');
  const interest = input.interest ? toCents(input.interest, 'juros/multa') : 0;
  const discount = input.discount ? toCents(input.discount, 'desconto') : 0;
  const fee = input.fee ? toCents(input.fee, 'taxa') : 0;
  if (principal <= 0) throw Errors.badRequest('Informe o valor da parcela a liquidar.');
  if (inst.direction === 'pagar' && fee > 0) throw Errors.badRequest('Taxa de meio de pagamento só se aplica a recebimentos.');
  const open = toCents(inst.amount) - toCents(inst.settled);
  if (open <= 0) throw Errors.conflict('Parcela já quitada.');
  if (principal > open) throw Errors.businessRule(`Valor maior que o saldo da parcela (R$ ${fromCents(open).replace('.', ',')}).`);
  const cash = principal + interest - discount - fee;
  if (cash <= 0) throw Errors.businessRule('O valor movimentado (principal + juros − desconto − taxa) deve ser positivo.');

  const account = await lockAccount(db, await resolveAccountId(db, actor, input.accountId, input.occurredAt));
  assertDate(account, input.occurredAt);
  const direction = inst.direction === 'receber' ? 'entrada' : 'saida';
  if (direction === 'saida') assertFunds(account, cash);
  // gaveta (conta do tipo caixa) só recebe DINHEIRO: Pix/cartão lançado nela vira "falta" no fechamento
  const method = input.paymentMethodCode ?? inst.payment_method_code;
  if (direction === 'entrada' && account.kind === 'caixa' && method && method !== 'dinheiro'
      && (await db.query('SELECT 1 FROM pos_terminals WHERE cash_account_id = $1', [account.id])).rowCount) {
    throw Errors.businessRule(`"${account.name}" é uma gaveta de dinheiro: recebimento em ${method === 'pix' ? 'Pix' : method === 'debito' ? 'cartão de débito' : method === 'credito' ? 'cartão de crédito' : method} entra na conta bancária (ou fica a receber da operadora), não no caixa.`);
  }

  const tx = await insertTx(db, actor, {
    accountId: account.id,
    direction,
    amountCents: cash,
    kind: 'liquidacao',
    description: `${inst.direction === 'pagar' ? 'Pagamento' : 'Recebimento'} — título nº ${inst.title_number} parc. ${inst.number}: ${inst.description}`,
    occurredAt: input.occurredAt,
    paymentMethodCode: input.paymentMethodCode ?? inst.payment_method_code,
    cashSessionId: account.kind === 'caixa' ? await openSessionId(db, account.id) : null,
    idempotencyKey: input.idempotencyKey,
  });
  if (!tx) {
    const ex = await db.query<{ id: string; number: string }>('SELECT id, number::text FROM financial_transactions WHERE idempotency_key = $1', [input.idempotencyKey]);
    return { ...ex.rows[0]!, duplicate: true };
  }
  await db.query(
    'INSERT INTO installment_settlements (installment_id, transaction_id, principal, interest, discount, fee) VALUES ($1, $2, $3, $4, $5, $6)',
    [installmentId, tx.id, fromCents(principal), fromCents(interest), fromCents(discount), fromCents(fee)],
  );
  await db.query('UPDATE financial_installments SET settled = settled + $2 WHERE id = $1', [installmentId, fromCents(principal)]);
  await refreshTitleStatus(db, inst.title_id);
  await writeAudit(db, actor.audit, {
    action: 'finance.installment_settled', entity: 'financial_transaction', entityId: tx.id,
    metadata: { installmentId, titleId: inst.title_id, principal: fromCents(principal), interest: fromCents(interest), discount: fromCents(discount), fee: fromCents(fee), cash: fromCents(cash) },
  });
  return { ...tx, duplicate: false };
}

// =====================================================================
// Transferências, sangria e suprimento
// =====================================================================
export async function transfer(
  actor: Actor,
  input: { kind: 'transferencia' | 'sangria' | 'suprimento'; fromAccountId: string; toAccountId: string; amount: string; occurredAt?: string | null; description?: string | null; idempotencyKey: string },
) {
  require(actor, input.kind === 'transferencia' ? 'finance.manage' : 'finance.cash');
  if (input.fromAccountId === input.toAccountId) throw Errors.badRequest('Origem e destino devem ser contas diferentes.');
  const cents = toCents(input.amount);
  if (cents <= 0) throw Errors.badRequest('O valor deve ser maior que zero.');
  return withTransaction(async (db) => {
    const repeated = await findByKey(db, input.idempotencyKey);
    if (repeated) return repeated;
    // Trava as duas contas em ordem fixa (evita deadlock).
    const [a, b] = [input.fromAccountId, input.toAccountId].sort();
    await lockAccount(db, a!);
    await lockAccount(db, b!);
    const from = await lockAccount(db, input.fromAccountId);
    const to = await lockAccount(db, input.toAccountId);
    assertDate(from, input.occurredAt);
    assertDate(to, input.occurredAt);
    let sessionFrom: string | null = null;
    let sessionTo: string | null = null;
    if (input.kind === 'sangria') {
      if (from.kind !== 'caixa') throw Errors.businessRule('Sangria sai de um caixa.');
      sessionFrom = await openSessionId(db, from.id);
      if (!sessionFrom) throw Errors.businessRule(`Abra a sessão do caixa "${from.name}" antes da sangria.`);
    }
    if (input.kind === 'suprimento') {
      if (to.kind !== 'caixa') throw Errors.businessRule('Suprimento entra em um caixa.');
      sessionTo = await openSessionId(db, to.id);
      if (!sessionTo) throw Errors.businessRule(`Abra a sessão do caixa "${to.name}" antes do suprimento.`);
    }
    if (from.kind === 'caixa') sessionFrom ??= await openSessionId(db, from.id);
    if (to.kind === 'caixa') sessionTo ??= await openSessionId(db, to.id);
    assertFunds(from, cents);

    const label = { transferencia: 'Transferência', sangria: 'Sangria', suprimento: 'Suprimento' }[input.kind];
    const desc = input.description?.trim() || `${label}: ${from.name} → ${to.name}`;
    const group = (await db.query<{ g: string }>('SELECT gen_random_uuid()::text AS g')).rows[0]!.g;
    const out = await insertTx(db, actor, {
      accountId: from.id, direction: 'saida', amountCents: cents, kind: input.kind, description: desc, occurredAt: input.occurredAt,
      transferGroup: group, cashSessionId: sessionFrom, idempotencyKey: input.idempotencyKey,
    });
    if (!out) return { duplicate: true };
    await insertTx(db, actor, {
      accountId: to.id, direction: 'entrada', amountCents: cents, kind: input.kind, description: desc, occurredAt: input.occurredAt,
      transferGroup: group, cashSessionId: sessionTo, idempotencyKey: `${input.idempotencyKey}:destino`,
    });
    await writeAudit(db, actor.audit, { action: `finance.${input.kind}`, entity: 'financial_transaction', entityId: out.id, metadata: { ...input, transferGroup: group } });
    return { id: out.id, number: out.number, duplicate: false };
  });
}

// =====================================================================
// Estorno de movimentação financeira
// =====================================================================
export async function reverseTransaction(actor: Actor, id: string, reason: string) {
  require(actor, 'finance.manage', 'Somente gestores financeiros podem estornar.');
  requireOwnerActor(actor, 'Somente o Proprietário pode estornar pagamentos e recebimentos.');
  return withTransaction((db) => reverseTransactionInDb(db, actor, id, reason));
}

/** Estorno dentro de uma transação já aberta (ex.: cancelamento de venda do caixa). Permissões verificadas por quem chama. */
export async function reverseTransactionInDb(db: Db, actor: Actor, id: string, reason: string) {
  {
    const tx = (await db.query(
      `SELECT t.*, t.amount::text AS amount_text FROM financial_transactions t WHERE t.id = $1 FOR UPDATE`,
      [id],
    )).rows[0];
    if (!tx) throw Errors.notFound('Movimentação não encontrada.');
    if (tx.kind === 'estorno') throw Errors.businessRule('Não é possível estornar um estorno.');
    if (tx.kind === 'ajuste_caixa') throw Errors.businessRule('Ajustes de fechamento de caixa não são estornados.');
    const already = await db.query('SELECT 1 FROM financial_transactions WHERE reverses_id = $1', [id]);
    if (already.rowCount) throw Errors.conflict('Esta movimentação já foi estornada.');

    const legs = tx.transfer_group
      ? (await db.query(`SELECT t.*, t.amount::text AS amount_text FROM financial_transactions t WHERE t.transfer_group = $1 ORDER BY t.direction DESC`, [tx.transfer_group])).rows
      : [tx];
    for (const leg of legs.sort((x, y) => (x.direction === 'entrada' ? -1 : 1) - (y.direction === 'entrada' ? -1 : 1))) {
      // A perna que recebeu dinheiro devolve primeiro: verifica saldo dela.
      const account = await lockAccount(db, leg.account_id);
      const cents = toCents(leg.amount_text);
      const reverseDir = leg.direction === 'entrada' ? 'saida' : 'entrada';
      if (reverseDir === 'saida') assertFunds(account, cents);
      await insertTx(db, actor, {
        accountId: leg.account_id, direction: reverseDir, amountCents: cents, kind: 'estorno',
        description: `Estorno da movimentação nº ${leg.number}: ${reason}`, reversesId: leg.id,
        cashSessionId: account.kind === 'caixa' ? await openSessionId(db, account.id) : null,
        transferGroup: tx.transfer_group ? leg.transfer_group : null,
        paymentMethodCode: leg.payment_method_code,
      });
      if (leg.kind === 'liquidacao') {
        const s = (await db.query('SELECT installment_id, principal::text FROM installment_settlements WHERE transaction_id = $1', [leg.id])).rows[0];
        if (s) {
          const inst = (await db.query('UPDATE financial_installments SET settled = settled - $2 WHERE id = $1 RETURNING title_id', [s.installment_id, s.principal])).rows[0];
          await refreshTitleStatus(db, inst.title_id);
        }
      }
    }
    await writeAudit(db, actor.audit, { action: 'finance.transaction_reversed', entity: 'financial_transaction', entityId: id, metadata: { reason, legs: legs.length } });
    return { reversed: true };
  }
}

/**
 * Correção dinheiro → Pix/cartão de uma venda do caixa: desfaz o recebimento em dinheiro do título e o cancela.
 * - Turno ainda aberto: estorno normal (a gaveta passa a esperar menos dinheiro; sem quebra no fechamento).
 * - Turno já fechado: o fechamento registrou quebra (o dinheiro nunca entrou). Lança o estorno e, junto, um ajuste de
 *   caixa de entrada no mesmo valor ligado àquele turno, compensando a quebra; o saldo da gaveta não muda.
 */
export async function undoCashSaleSettlementInDb(db: Db, actor: Actor, titleId: string, reason: string) {
  const rows = (await db.query<{ id: string; number: string; account_id: string; amount: string; cash_session_id: string | null; session_status: string | null; session_number: string | null; installment_id: string; principal: string }>(
    `SELECT t.id, t.number::text, t.account_id, t.amount::text, t.cash_session_id, cs.status AS session_status, cs.number::text AS session_number,
            st.installment_id, st.principal::text
     FROM installment_settlements st JOIN financial_installments i ON i.id = st.installment_id
     JOIN financial_transactions t ON t.id = st.transaction_id LEFT JOIN cash_sessions cs ON cs.id = t.cash_session_id
     WHERE i.title_id = $1 AND NOT EXISTS (SELECT 1 FROM financial_transactions r WHERE r.reverses_id = t.id) FOR UPDATE OF t`, [titleId],
  )).rows;
  for (const tx of rows) {
    if (tx.session_status === 'aberta') {
      await reverseTransactionInDb(db, actor, tx.id, reason);
      continue;
    }
    const cfg = (await db.query<{ value: { shortageCategoryId: string; surplusCategoryId: string } }>(`SELECT value FROM app_settings WHERE key = 'finance.cash_adjustment'`)).rows[0]?.value;
    if (!cfg) throw Errors.businessRule('Categorias de quebra/sobra de caixa não configuradas.');
    await lockAccount(db, tx.account_id);
    const cents = toCents(tx.amount);
    await insertTx(db, actor, {
      accountId: tx.account_id, direction: 'entrada', amountCents: cents, kind: 'ajuste_caixa', cashSessionId: tx.cash_session_id,
      categoryId: cfg.surplusCategoryId,
      description: `Compensa a quebra do fechamento do caixa nº ${tx.session_number ?? '—'}: ${reason}`.slice(0, 300),
    });
    await insertTx(db, actor, {
      accountId: tx.account_id, direction: 'saida', amountCents: cents, kind: 'estorno', reversesId: tx.id, cashSessionId: tx.cash_session_id,
      description: `Estorno da movimentação nº ${tx.number}: ${reason}`.slice(0, 300), paymentMethodCode: 'dinheiro',
    });
    const inst = (await db.query<{ title_id: string }>('UPDATE financial_installments SET settled = settled - $2 WHERE id = $1 RETURNING title_id', [tx.installment_id, tx.principal])).rows[0]!;
    await refreshTitleStatus(db, inst.title_id);
    await writeAudit(db, actor.audit, { action: 'finance.transaction_reversed', entity: 'financial_transaction', entityId: tx.id, metadata: { reason, closedSession: tx.cash_session_id, compensated: fromCents(cents) } });
  }
  await cancelTitleInDb(db, actor, titleId, reason);
  return { reversed: rows.length, closedSession: rows.some((r) => r.session_status !== 'aberta') };
}

// =====================================================================
// Sessões de caixa
// =====================================================================
/**
 * Conta da loja para onde vai/de onde vem o dinheiro da gaveta entre turnos: a única conta que não é gaveta de caixa;
 * havendo várias, a "Conta principal" ou a primeira conta bancária; se não houver nenhuma, cria a "Conta principal".
 */
async function storeAccountId(db: Db, actor: Actor): Promise<string> {
  const { rows } = await db.query<{ id: string; name: string; kind: string }>(
    `SELECT id, name, kind FROM financial_accounts WHERE is_active AND id NOT IN (SELECT cash_account_id FROM pos_terminals) AND lower(name) <> lower('${TRANSIT_ACCOUNT}') ORDER BY created_at`);
  if (rows.length === 1) return rows[0]!.id;
  const pick = rows.find((r) => r.name.toLowerCase() === 'conta principal') ?? rows.find((r) => r.kind === 'banco') ?? rows[0];
  return pick ? pick.id : resolveAccountId(db, actor, null);
}

/**
 * Correções lançadas DEPOIS do fechamento na mesma sessão (estornos de dinheiro que não estava na gaveta, recebimentos
 * movidos para a conta certa…): somadas ao esperado da hora do fechamento dão o esperado REVISADO. Ajustes de caixa
 * (quebra/sobra) não entram — eles são a diferença.
 */
export async function postCloseCorrectionsCents(db: Db, sessionId: string): Promise<number> {
  const r = (await db.query<{ v: string }>(
    `SELECT coalesce(sum(CASE t.direction WHEN 'entrada' THEN t.amount ELSE -t.amount END), 0)::text AS v
     FROM financial_transactions t JOIN cash_sessions s ON s.id = t.cash_session_id
     WHERE t.cash_session_id = $1 AND s.closed_at IS NOT NULL AND t.created_at > s.closed_at AND t.kind IN ('estorno', 'liquidacao')`, [sessionId],
  )).rows[0]!;
  return toCentsSigned(r.v);
}

/**
 * Proprietário: recebimento em Pix/cartão que entrou na GAVETA por engano (ex.: entrada do aluguel lançada no caixa)
 * vai para a conta certa. Sessão fechada: o dinheiro nunca esteve na gaveta — compensa a quebra e estorna dentro da
 * própria sessão (o saldo da gaveta de hoje não muda) e o fechamento passa a mostrar o esperado revisado. Depois,
 * o recebimento é lançado de novo na conta escolhida, com a data e a forma originais.
 */
export async function moveCashReceipt(actor: Actor, sessionId: string, input: { transactionId: string; accountId: string; reason: string }) {
  requireOwnerActor(actor, 'Somente o Proprietário pode mover um recebimento lançado no caixa.');
  const reason = input.reason.trim();
  if (reason.length < 5) throw Errors.badRequest('Informe o motivo (mínimo 5 caracteres).');
  return withTransaction(async (db) => {
    const tx = (await db.query<{ id: string; number: string; account_id: string; amount: string; direction: string; kind: string; cash_session_id: string | null; occurred_at: string; payment_method_code: string | null; session_status: string; session_number: string }>(
      `SELECT t.id, t.number::text, t.account_id, t.amount::text, t.direction, t.kind, t.cash_session_id, t.occurred_at, t.payment_method_code,
              s.status AS session_status, s.number::text AS session_number
       FROM financial_transactions t JOIN cash_sessions s ON s.id = t.cash_session_id WHERE t.id = $1 FOR UPDATE OF t`, [input.transactionId],
    )).rows[0];
    if (!tx || tx.cash_session_id !== sessionId) throw Errors.notFound('Recebimento não encontrado neste caixa.');
    if (tx.kind !== 'liquidacao' || tx.direction !== 'entrada') throw Errors.businessRule('Só recebimentos (entradas de contas a receber) podem ser movidos.');
    if ((await db.query('SELECT 1 FROM financial_transactions WHERE reverses_id = $1', [tx.id])).rowCount) throw Errors.conflict('Este recebimento já foi estornado ou movido.');
    const st = (await db.query<{ installment_id: string; principal: string; interest: string; discount: string; fee: string }>(
      'SELECT installment_id, principal::text, interest::text, discount::text, fee::text FROM installment_settlements WHERE transaction_id = $1', [tx.id],
    )).rows[0];
    if (!st) throw Errors.businessRule('Este lançamento não é um recebimento de conta a receber.');
    // venda do caixa em dinheiro: corrige pela venda ("Corrigir pagamento"), não por aqui
    if ((await db.query(`SELECT 1 FROM financial_installments i JOIN financial_titles ft ON ft.id = i.title_id WHERE i.id = $1
                         AND (ft.source_type = 'pdv' OR EXISTS (SELECT 1 FROM sale_payments p WHERE p.settled_title_id = ft.id))`, [st.installment_id])).rowCount) {
      throw Errors.businessRule('Este é o dinheiro de uma venda do caixa: use "Corrigir pagamento" na venda.');
    }
    const target = await lockAccount(db, input.accountId);
    if (target.kind === 'caixa') throw Errors.businessRule('Escolha a conta bancária (ou carteira digital) onde o valor entrou de verdade.');
    if (!target.is_active) throw Errors.businessRule('Conta inativa.');
    const why = `Recebimento lançado no caixa nº ${tx.session_number} por engano, movido para "${target.name}": ${reason}`.slice(0, 300);
    const cents = toCents(tx.amount);
    await lockAccount(db, tx.account_id);
    if (tx.session_status === 'aberta') {
      await reverseTransactionInDb(db, actor, tx.id, why);
    } else {
      // dentro da sessão fechada: compensa a quebra (ajuste) e estorna — o saldo da gaveta de hoje não muda
      const cfg = (await db.query<{ value: { shortageCategoryId: string; surplusCategoryId: string } }>(`SELECT value FROM app_settings WHERE key = 'finance.cash_adjustment'`)).rows[0]?.value;
      if (!cfg) throw Errors.businessRule('Categorias de quebra/sobra de caixa não configuradas.');
      await insertTx(db, actor, { accountId: tx.account_id, direction: 'entrada', amountCents: cents, kind: 'ajuste_caixa', cashSessionId: sessionId,
        categoryId: cfg.surplusCategoryId, description: `Compensa a quebra do fechamento do caixa nº ${tx.session_number}: ${why}`.slice(0, 300) });
      await insertTx(db, actor, { accountId: tx.account_id, direction: 'saida', amountCents: cents, kind: 'estorno', reversesId: tx.id, cashSessionId: sessionId,
        description: `Estorno da movimentação nº ${tx.number}: ${why}`.slice(0, 300), paymentMethodCode: tx.payment_method_code });
      const inst = (await db.query<{ title_id: string }>('UPDATE financial_installments SET settled = settled - $2 WHERE id = $1 RETURNING title_id', [st.installment_id, st.principal])).rows[0]!;
      await refreshTitleStatus(db, inst.title_id);
    }
    const moved = await settleInDb(db, actor, st.installment_id, {
      accountId: target.id, occurredAt: new Date(tx.occurred_at).toISOString(), principal: st.principal,
      interest: Number(st.interest) ? st.interest : null, discount: Number(st.discount) ? st.discount : null, fee: Number(st.fee) ? st.fee : null,
      paymentMethodCode: tx.payment_method_code, idempotencyKey: `caixa:mover:${tx.id}`,
    });
    await db.query(
      'INSERT INTO cash_session_receipt_moves (session_id, transaction_id, new_transaction_id, to_account_id, amount, reason, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [sessionId, tx.id, moved.id, target.id, tx.amount, reason, actor.userId],
    );
    await writeAudit(db, actor.audit, { action: 'finance.cash_receipt_moved', entity: 'cash_session', entityId: sessionId,
      metadata: { transactionId: tx.id, newTransactionId: moved.id, toAccount: target.name, amount: tx.amount, reason, closedSession: tx.session_status !== 'aberta' } });
    return { moved: true, newTransactionId: moved.id, closedSession: tx.session_status !== 'aberta' };
  });
}

export async function openCashSession(
  actor: Actor, accountId: string, openingCounted: string, notes: string | null,
  opts: { adoptCounted?: boolean } = {},
) {
  require(actor, 'finance.cash');
  return withTransaction(async (db) => {
    const acc = await lockAccount(db, accountId);
    if (acc.kind !== 'caixa') throw Errors.businessRule('Sessões só se aplicam a contas do tipo caixa.');
    if (!acc.is_active) throw Errors.businessRule('Caixa inativo.');
    if (await openSessionId(db, accountId)) throw Errors.conflict(`O caixa "${acc.name}" já está aberto.`);
    const counted = toCents(openingCounted, 'valor contado');
    const { rows } = await db.query<{ id: string; number: string }>(
      `INSERT INTO cash_sessions (account_id, opened_by, opening_counted, opening_system, notes)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, number::text`,
      [accountId, actor.userId, fromCents(counted), acc.balance, notes],
    );
    const diff = counted - toCentsSigned(acc.balance);
    /*
     * Frente de caixa: o dinheiro contado na abertura é o fundo de troco do turno. A diferença para o saldo anterior
     * da gaveta é dinheiro que entrou (suprimento) ou saiu (retirada/sangria) entre os turnos, movimentado com a conta
     * da loja — não é receita nem despesa (não afeta a DRE). Assim o fechamento confere: fundo + vendas em dinheiro.
     */
    let fundMove: { kind: 'suprimento' | 'sangria'; amount: string; storeAccountId: string } | null = null;
    if (opts.adoptCounted && diff !== 0) {
      const store = await storeAccountId(db, actor);
      await lockAccount(db, store);
      const kind = diff > 0 ? 'suprimento' : 'sangria';
      const cents = Math.abs(diff);
      const desc = diff > 0
        ? `Fundo de troco na abertura do ${acc.name} (sessão nº ${rows[0]!.number})`
        : `Retirada da gaveta antes da abertura do ${acc.name} (sessão nº ${rows[0]!.number})`;
      const group = (await db.query<{ g: string }>('SELECT gen_random_uuid()::text AS g')).rows[0]!.g;
      const [fromId, toId] = diff > 0 ? [store, acc.id] : [acc.id, store];
      await insertTx(db, actor, { accountId: fromId, direction: 'saida', amountCents: cents, kind, description: desc, transferGroup: group, cashSessionId: fromId === acc.id ? rows[0]!.id : null });
      await insertTx(db, actor, { accountId: toId, direction: 'entrada', amountCents: cents, kind, description: desc, transferGroup: group, cashSessionId: toId === acc.id ? rows[0]!.id : null });
      fundMove = { kind, amount: fromCents(cents), storeAccountId: store };
    }
    await writeAudit(db, actor.audit, { action: 'finance.cash_opened', entity: 'cash_session', entityId: rows[0]!.id, metadata: { counted: fromCents(counted), system: acc.balance, difference: fromCents(diff), fundMove } });
    return { ...rows[0]!, openingDifference: fromCents(diff), fundMove };
  });
}

export async function closeCashSession(actor: Actor, id: string, closingCounted: string, notes: string | null) {
  require(actor, 'finance.cash');
  return withTransaction((db) => closeCashSessionInDb(db, actor, id, closingCounted, notes));
}

/** Fechamento dentro de uma transação já aberta (o caixa da loja fecha e entrega o dinheiro na mesma operação). */
export async function closeCashSessionInDb(db: Db, actor: Actor, id: string, closingCounted: string, notes: string | null) {
  {
    const s = (await db.query(`SELECT * FROM cash_sessions WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!s) throw Errors.notFound('Sessão de caixa não encontrada.');
    if (s.status !== 'aberta') throw Errors.conflict('Sessão já fechada.');
    const acc = await lockAccount(db, s.account_id);
    const counted = toCents(closingCounted, 'valor contado');
    const expected = toCentsSigned(acc.balance);
    const diff = counted - expected;
    if (diff !== 0) {
      const cfg = (await db.query<{ value: { shortageCategoryId: string; surplusCategoryId: string } }>(`SELECT value FROM app_settings WHERE key = 'finance.cash_adjustment'`)).rows[0]?.value;
      if (!cfg) throw Errors.businessRule('Categorias de quebra/sobra de caixa não configuradas.');
      await insertTx(db, actor, {
        accountId: acc.id,
        direction: diff > 0 ? 'entrada' : 'saida',
        amountCents: Math.abs(diff),
        kind: 'ajuste_caixa',
        description: `${diff > 0 ? 'Sobra' : 'Quebra'} no fechamento do caixa nº ${s.number}`,
        cashSessionId: id,
        categoryId: diff > 0 ? cfg.surplusCategoryId : cfg.shortageCategoryId,
      });
    }
    await db.query(
      `UPDATE cash_sessions SET status = 'fechada', closed_by = $2, closed_at = now(), closing_counted = $3,
              closing_expected = $4, difference = $5, notes = coalesce($6, notes) WHERE id = $1`,
      [id, actor.userId, fromCents(counted), fromCents(expected), fromCents(diff), notes],
    );
    await writeAudit(db, actor.audit, { action: 'finance.cash_closed', entity: 'cash_session', entityId: id, metadata: { counted: fromCents(counted), expected: fromCents(expected), difference: fromCents(diff) } });
    return { expected: fromCents(expected), counted: fromCents(counted), difference: fromCents(diff) };
  }
}

/**
 * Correção da contagem de um fechamento (somente Proprietário, com motivo, uma vez por sessão). Ex.: o operador informou
 * só o dinheiro das vendas e esqueceu o troco da abertura. O fechamento original fica como está; a correção lança um
 * ajuste de caixa (sobra ou quebra) pela diferença entre a nova contagem e a informada, e fica registrada.
 */
export async function recountCashSession(actor: Actor, sessionId: string, newCounted: string, reason: string) {
  requireOwnerActor(actor, 'Somente o Proprietário pode corrigir a contagem de um fechamento.');
  if (!reason?.trim() || reason.trim().length < 10) throw Errors.badRequest('Explique o motivo da correção (mínimo 10 caracteres).');
  return withTransaction(async (db) => {
    const s = (await db.query(`SELECT id, number::text, account_id, status, closing_counted::text, closing_expected::text FROM cash_sessions WHERE id = $1 FOR UPDATE`, [sessionId])).rows[0];
    if (!s) throw Errors.notFound('Sessão de caixa não encontrada.');
    if (s.status !== 'fechada') throw Errors.businessRule('Só é possível corrigir a contagem de um caixa fechado.');
    if (await openSessionId(db, s.account_id)) throw Errors.businessRule('Este caixa está aberto agora: feche-o antes de corrigir a contagem de um fechamento anterior (o ajuste mexeria no esperado do turno de hoje).');
    // pode corrigir de novo (ex.: a correção anterior estava errada); vale a última contagem, todas ficam registradas
    const last = (await db.query<{ c: string }>('SELECT new_counted::text AS c FROM cash_session_recounts WHERE session_id = $1 ORDER BY created_at DESC LIMIT 1', [sessionId])).rows[0];
    const prev = toCents(last?.c ?? s.closing_counted);
    const next = toCents(newCounted, 'nova contagem');
    const diff = next - prev;
    if (diff === 0) throw Errors.badRequest('A nova contagem é igual à informada no fechamento.');
    const cfg = (await db.query<{ value: { shortageCategoryId: string; surplusCategoryId: string } }>(`SELECT value FROM app_settings WHERE key = 'finance.cash_adjustment'`)).rows[0]?.value;
    if (!cfg) throw Errors.businessRule('Categorias de quebra/sobra de caixa não configuradas.');
    const acc = await lockAccount(db, s.account_id);
    if (diff < 0) assertFunds(acc, -diff);
    const tx = await insertTx(db, actor, {
      accountId: s.account_id, direction: diff > 0 ? 'entrada' : 'saida', amountCents: Math.abs(diff), kind: 'ajuste_caixa',
      description: `Correção da contagem do fechamento do caixa nº ${s.number}: ${reason.trim()}`.slice(0, 300),
      cashSessionId: sessionId, categoryId: diff > 0 ? cfg.surplusCategoryId : cfg.shortageCategoryId,
    });
    await db.query(
      `INSERT INTO cash_session_recounts (session_id, previous_counted, new_counted, adjustment, reason, transaction_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [sessionId, fromCents(prev), fromCents(next), fromCents(diff), reason.trim(), tx!.id, actor.userId],
    );
    await writeAudit(db, actor.audit, { action: 'finance.cash_recount', entity: 'cash_session', entityId: sessionId, metadata: { number: s.number, previous: fromCents(prev), counted: fromCents(next), adjustment: fromCents(diff), reason: reason.trim() } });
    const expected = toCents(s.closing_expected) + await postCloseCorrectionsCents(db, sessionId);
    return { previousCounted: fromCents(prev), newCounted: fromCents(next), adjustment: fromCents(diff), finalDifference: fromCents(next - expected) };
  });
}

// =====================================================================
// Entrega do dinheiro do caixa ao financeiro (fechamento)
// =====================================================================
/** Conta "Tesouraria (cofre)": onde fica o dinheiro entregue pelos caixas até o financeiro depositar. */
async function treasuryAccountId(db: Db, actor: Actor): Promise<string> {
  const found = (await db.query<{ id: string; is_active: boolean }>(`SELECT id, is_active FROM financial_accounts WHERE lower(name) = 'tesouraria (cofre)' LIMIT 1`)).rows[0];
  if (found) {
    if (!found.is_active) await db.query('UPDATE financial_accounts SET is_active = true WHERE id = $1', [found.id]);
    return found.id;
  }
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO financial_accounts (kind, name, opening_balance, opening_date, allow_negative, created_by)
     VALUES ('caixa', 'Tesouraria (cofre)', 0, $1, false, $2) RETURNING id`, [todaySP(), actor.userId],
  );
  await writeAudit(db, actor.audit, { action: 'finance.account_created', entity: 'financial_account', entityId: rows[0]!.id, after: { name: 'Tesouraria (cofre)', origem: 'criada no primeiro fechamento com entrega ao financeiro' } });
  return rows[0]!.id;
}

export interface Denomination { value: string; qty: number }

/** Sangria de fechamento: o que passou do fundo de troco sai da gaveta para a tesouraria, aguardando conferência. */
// =====================================================================
// Vendas do outro sistema (fase de implantação): dinheiro declarado no fechamento entra na gaveta
// =====================================================================
export const TRANSIT_ACCOUNT = 'Vendas do outro sistema (a conciliar)';
/** Conta transitória: origem do dinheiro das vendas feitas no sistema antigo; o saldo (negativo) é o que falta conciliar. */
async function transitAccountId(db: Db, actor: Actor): Promise<string> {
  const found = (await db.query<{ id: string; is_active: boolean }>(`SELECT id, is_active FROM financial_accounts WHERE lower(name) = lower($1) LIMIT 1`, [TRANSIT_ACCOUNT])).rows[0];
  if (found) {
    if (!found.is_active) await db.query('UPDATE financial_accounts SET is_active = true WHERE id = $1', [found.id]);
    return found.id;
  }
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO financial_accounts (kind, name, opening_balance, opening_date, allow_negative, created_by)
     VALUES ('caixa', $1, 0, $2, true, $3) RETURNING id`, [TRANSIT_ACCOUNT, todaySP(), actor.userId],
  );
  await writeAudit(db, actor.audit, { action: 'finance.account_created', entity: 'financial_account', entityId: rows[0]!.id, after: { name: TRANSIT_ACCOUNT, origem: 'criada no primeiro fechamento com vendas do outro sistema' } });
  return rows[0]!.id;
}

/** Coloca na gaveta o dinheiro das vendas feitas no outro sistema (sem efeito na DRE: não é faturamento). */
export async function externalCashInDb(db: Db, actor: Actor, sessionId: string, amount: string) {
  const s = (await db.query<{ account_id: string; number: string; status: string }>('SELECT account_id, number::text, status FROM cash_sessions WHERE id = $1', [sessionId])).rows[0];
  if (!s) throw Errors.notFound('Sessão de caixa não encontrada.');
  if (s.status !== 'aberta') throw Errors.conflict('Sessão já fechada.');
  const cents = toCents(amount, 'dinheiro do outro sistema');
  if (cents <= 0) return null;
  const drawer = await lockAccount(db, s.account_id);
  const transit = await transitAccountId(db, actor);
  await lockAccount(db, transit);
  const group = (await db.query<{ g: string }>('SELECT gen_random_uuid()::text AS g')).rows[0]!.g;
  const desc = `Vendas em dinheiro do outro sistema — ${drawer.name} (sessão nº ${s.number})`;
  await insertTx(db, actor, { accountId: transit, direction: 'saida', amountCents: cents, kind: 'suprimento', description: desc, transferGroup: group });
  await insertTx(db, actor, { accountId: drawer.id, direction: 'entrada', amountCents: cents, kind: 'suprimento', description: desc, transferGroup: group, cashSessionId: sessionId });
  return { amount: fromCents(cents) };
}

export async function cashHandoverInDb(db: Db, actor: Actor, sessionId: string, input: { amount: string; kept: string; denominations?: Denomination[] | null }) {
  const s = (await db.query<{ account_id: string; number: string; status: string }>('SELECT account_id, number::text, status FROM cash_sessions WHERE id = $1', [sessionId])).rows[0];
  if (!s) throw Errors.notFound('Sessão de caixa não encontrada.');
  const cents = toCents(input.amount, 'valor da entrega');
  if (cents <= 0) return null;
  const from = await lockAccount(db, s.account_id);
  const toId = await treasuryAccountId(db, actor);
  await lockAccount(db, toId);
  if (toCentsSigned(from.balance) < cents) throw Errors.businessRule('O valor a entregar é maior que o dinheiro registrado no caixa.');
  const group = (await db.query<{ g: string }>('SELECT gen_random_uuid()::text AS g')).rows[0]!.g;
  const desc = `Entrega ao financeiro — fechamento do ${from.name} (sessão nº ${s.number})`;
  await insertTx(db, actor, { accountId: from.id, direction: 'saida', amountCents: cents, kind: 'sangria', description: desc, transferGroup: group, cashSessionId: sessionId });
  await insertTx(db, actor, { accountId: toId, direction: 'entrada', amountCents: cents, kind: 'sangria', description: desc, transferGroup: group });
  const { rows } = await db.query<{ id: string; number: string }>(
    `INSERT INTO cash_handovers (session_id, from_account_id, to_account_id, declared_amount, kept_amount, denominations, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, number::text`,
    [sessionId, from.id, toId, fromCents(cents), input.kept, input.denominations ? JSON.stringify(input.denominations) : null, actor.userId],
  );
  await writeAudit(db, actor.audit, { action: 'finance.cash_handover', entity: 'cash_handover', entityId: rows[0]!.id, metadata: { session: s.number, amount: fromCents(cents), kept: input.kept } });
  return { id: rows[0]!.id, number: rows[0]!.number, amount: fromCents(cents) };
}

export async function listHandovers(f: { status?: 'pendente' | 'conferido' | 'todos' }) {
  const { rows } = await getPool().query(
    `SELECT h.id, h.number::text, h.status, h.declared_amount::text, h.kept_amount::text, h.denominations, h.received_amount::text,
            h.difference::text, h.reason, h.created_at, h.confirmed_at, s.id AS session_id, s.number::text AS session_number,
            s.closed_at, s.difference::text AS closing_difference, a.name AS account_name, u.name AS operator_name, c.name AS confirmed_by_name
     FROM cash_handovers h JOIN cash_sessions s ON s.id = h.session_id JOIN financial_accounts a ON a.id = h.from_account_id
     JOIN users u ON u.id = s.opened_by LEFT JOIN users c ON c.id = h.confirmed_by
     WHERE ($1::text = 'todos' OR h.status = $1) ORDER BY h.created_at DESC LIMIT 300`, [f.status ?? 'pendente'],
  );
  return rows;
}

/** Financeiro confere o envelope: valor recebido; diferença vira quebra/sobra na tesouraria, com motivo. */
export async function confirmHandover(actor: Actor, id: string, input: { received: string; reason?: string | null }) {
  if (!actor.permissions.includes('finance.manage') && actor.roleCode !== 'PROPRIETARIO') throw Errors.forbidden('Somente o financeiro confere a entrega do caixa.');
  return withTransaction(async (db) => {
    const h = (await db.query(`SELECT h.*, h.declared_amount::text AS declared, s.number::text AS session_number FROM cash_handovers h JOIN cash_sessions s ON s.id = h.session_id WHERE h.id = $1 FOR UPDATE OF h`, [id])).rows[0];
    if (!h) throw Errors.notFound('Entrega não encontrada.');
    if (h.status === 'conferido') throw Errors.conflict('Esta entrega já foi conferida.');
    const received = toCents(input.received, 'valor recebido');
    const diff = received - toCents(h.declared);
    if (diff !== 0 && !input.reason?.trim()) throw Errors.businessRule(`O valor recebido difere do declarado pelo caixa em R$ ${fromCents(Math.abs(diff)).replace('.', ',')}. Informe o motivo.`);
    if (diff !== 0) {
      const cfg = (await db.query<{ value: { shortageCategoryId: string; surplusCategoryId: string } }>(`SELECT value FROM app_settings WHERE key = 'finance.cash_adjustment'`)).rows[0]?.value;
      if (!cfg) throw Errors.businessRule('Categorias de quebra/sobra de caixa não configuradas.');
      const acc = await lockAccount(db, h.to_account_id);
      if (diff < 0 && toCentsSigned(acc.balance) < -diff) throw Errors.businessRule('Saldo da tesouraria insuficiente para registrar a falta.');
      await insertTx(db, actor, {
        accountId: h.to_account_id, direction: diff > 0 ? 'entrada' : 'saida', amountCents: Math.abs(diff), kind: 'ajuste_caixa',
        description: `${diff > 0 ? 'Sobra' : 'Falta'} na entrega do caixa (sessão nº ${h.session_number}): ${input.reason!.trim()}`,
        categoryId: diff > 0 ? cfg.surplusCategoryId : cfg.shortageCategoryId,
      });
    }
    await db.query(
      `UPDATE cash_handovers SET status = 'conferido', received_amount = $2, difference = $3, reason = $4, confirmed_by = $5, confirmed_at = now() WHERE id = $1`,
      [id, fromCents(received), diff < 0 ? `-${fromCents(-diff)}` : fromCents(diff), diff ? input.reason!.trim() : null, actor.userId],
    );
    await writeAudit(db, actor.audit, { action: 'finance.cash_handover_confirmed', entity: 'cash_handover', entityId: id, metadata: { declared: h.declared, received: fromCents(received), difference: fromCents(Math.abs(diff)), reason: input.reason ?? null } });
    return { confirmed: true, difference: diff < 0 ? `-${fromCents(-diff)}` : fromCents(diff) };
  });
}

// =====================================================================
// Conciliação (marcação manual de movimentações conferidas no extrato)
// =====================================================================
export async function setReconciled(actor: Actor, transactionId: string, reconciled: boolean, statementRef: string | null) {
  require(actor, 'finance.reconcile');
  return withTransaction(async (db) => {
    const t = await db.query('SELECT 1 FROM financial_transactions WHERE id = $1', [transactionId]);
    if (!t.rowCount) throw Errors.notFound('Movimentação não encontrada.');
    if (reconciled) {
      await db.query(
        `INSERT INTO transaction_reconciliations (transaction_id, statement_ref, reconciled_by) VALUES ($1, $2, $3)
         ON CONFLICT (transaction_id) DO UPDATE SET statement_ref = EXCLUDED.statement_ref, reconciled_by = EXCLUDED.reconciled_by, reconciled_at = now()`,
        [transactionId, statementRef, actor.userId],
      );
    } else {
      await db.query('DELETE FROM transaction_reconciliations WHERE transaction_id = $1', [transactionId]);
    }
    await writeAudit(db, actor.audit, { action: reconciled ? 'finance.reconciled' : 'finance.unreconciled', entity: 'financial_transaction', entityId: transactionId, metadata: { statementRef } });
    return { reconciled };
  });
}

export { todaySP };

/**
 * Cancela uma sessão de caixa aberta por engano. Só sem nenhuma venda/movimentação além do fundo de troco da abertura,
 * que é desfeito por estorno. A sessão não é apagada: fica "cancelada" com quem, quando e motivo.
 * Permissão (Proprietário) e regras de vendas são verificadas por quem chama.
 */
export async function cancelCashSessionInDb(db: Db, actor: Actor, sessionId: string, reason: string) {
  const s = (await db.query(`SELECT * FROM cash_sessions WHERE id = $1 FOR UPDATE`, [sessionId])).rows[0];
  if (!s) throw Errors.notFound('Sessão de caixa não encontrada.');
  if (s.status !== 'aberta') throw Errors.conflict('Só é possível cancelar um caixa que está aberto.');
  const txs = (await db.query<{ id: string; kind: string; transfer_group: string | null; reversed: boolean }>(
    `SELECT t.id, t.kind, t.transfer_group, EXISTS (SELECT 1 FROM financial_transactions r WHERE r.reverses_id = t.id) AS reversed
     FROM financial_transactions t WHERE t.cash_session_id = $1 AND t.kind <> 'estorno' ORDER BY t.number`, [sessionId],
  )).rows;
  const openingFund = (t: { kind: string }) => t.kind === 'suprimento' || t.kind === 'sangria';
  // só o fundo da abertura (1ª movimentação) pode existir; qualquer outra coisa exige o fechamento normal
  if (txs.some((t, i) => !(i === 0 && openingFund(t)) && !t.reversed)) {
    throw Errors.businessRule('Este caixa já tem movimentações (vendas, sangrias ou suprimentos). Feche o caixa normalmente; vendas erradas são canceladas uma a uma.');
  }
  if (txs[0] && openingFund(txs[0]) && !txs[0].reversed) await reverseTransactionInDb(db, actor, txs[0].id, `Abertura do caixa cancelada: ${reason}`);
  await db.query(
    `UPDATE cash_sessions SET status = 'cancelada', cancel_reason = $2, cancelled_by = $3, cancelled_at = now(), closed_at = now(), closed_by = $3 WHERE id = $1`,
    [sessionId, reason, actor.userId],
  );
  await writeAudit(db, actor.audit, { action: 'finance.cash_session_cancelled', entity: 'cash_session', entityId: sessionId, before: s, metadata: { reason, fundReversed: !!txs[0] } });
}

/** Ao excluir um caixa: o dinheiro que ainda estiver na gaveta volta para a conta da loja e a gaveta é desativada. */
export async function retireCashAccountInDb(db: Db, actor: Actor, accountId: string, label: string) {
  const acc = await lockAccount(db, accountId);
  const cents = toCentsSigned(acc.balance);
  let moved: string | null = null;
  if (cents > 0) {
    const store = await storeAccountId(db, actor);
    await lockAccount(db, store);
    const group = (await db.query<{ g: string }>('SELECT gen_random_uuid()::text AS g')).rows[0]!.g;
    const desc = `Saldo da gaveta do ${label} (caixa excluído) devolvido à conta da loja`;
    await insertTx(db, actor, { accountId: acc.id, direction: 'saida', amountCents: cents, kind: 'transferencia', description: desc, transferGroup: group });
    await insertTx(db, actor, { accountId: store, direction: 'entrada', amountCents: cents, kind: 'transferencia', description: desc, transferGroup: group });
    moved = fromCents(cents);
  }
  await db.query('UPDATE financial_accounts SET is_active = false WHERE id = $1', [accountId]);
  return { moved };
}
