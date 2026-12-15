import { getPool, withTransaction, type Queryable } from '../../db/pool.js';
import { requireOwnerActor } from '../../lib/actor.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { fromCents, toCents, todaySP } from '../../lib/money.js';
import type { Actor } from '../stock/stock.service.js';
import { analysis, getStart } from './operation.service.js';

/**
 * Conferência com o saldo real. A empresa foi assumida com caixa 0 e dívidas 0; então, numa data qualquer,
 *   POSIÇÃO REAL = saldos reais (contas + outros valores) + a receber real − dívidas reais
 * é o resultado verdadeiro da operação até ali (aportes de sócios incluídos, pela regra atual do fluxo).
 * O sistema compara com a posição que ele calcula pelos lançamentos e com o saldo de cada conta no sistema.
 * A diferença é "a explicar" (lançamentos que faltam, pagamento lançado na conta errada etc.). Nada é alterado.
 */

const TZ = 'America/Sao_Paulo';
/** aceita valor negativo (ex.: conta no cheque especial) */
const signed = (v: string, field: string) => (v.trim().startsWith('-') ? -toCents(v.trim().slice(1), field) : toCents(v, field));

async function accountsAt(db: Queryable, date: string) {
  return (await db.query<{ id: string; name: string; kind: string; is_active: boolean; system: string; opening_known: boolean }>(
    `SELECT a.id, a.name, a.kind, a.is_active, (a.opening_balance IS NOT NULL) AS opening_known,
            (coalesce(a.opening_balance, 0) + coalesce((
              SELECT sum(CASE WHEN t.direction = 'entrada' THEN t.amount ELSE -t.amount END) FROM financial_transactions t
              WHERE t.account_id = a.id AND (t.occurred_at AT TIME ZONE '${TZ}')::date <= $1::date), 0))::text AS system
     FROM financial_accounts a
     WHERE a.opening_date <= $1::date
     ORDER BY a.is_active DESC, CASE a.kind WHEN 'banco' THEN 0 WHEN 'caixa' THEN 1 ELSE 2 END, a.name`, [date])).rows;
}

function checkDate(start: string | null, date: string) {
  if (!start) throw Errors.businessRule('Defina primeiro a data de início da operação.');
  if (date > todaySP()) throw Errors.badRequest('A data da conferência não pode estar no futuro.');
  if (date < start) throw Errors.badRequest('A data da conferência não pode ser anterior ao início da operação.');
}

/** Contas com o saldo que o sistema calcula na data (para o formulário). */
export async function realityForm(date: string) {
  const db = getPool();
  checkDate(await getStart(db), date);
  return { date, accounts: await accountsAt(db, date) };
}

export interface RealityInput {
  date: string;
  accounts: { accountId: string; real: string }[];
  extras: { label: string; amount: string }[];
  receivable: string;
  debts: string;
  notes?: string | null;
}

export async function saveRealityCheck(actor: Actor, input: RealityInput) {
  requireOwnerActor(actor, 'Somente o Proprietário registra a conferência com o saldo real.');
  const db = getPool();
  checkDate(await getStart(db), input.date);
  if (!input.accounts.length && !input.extras.length) throw Errors.badRequest('Informe o saldo real de pelo menos uma conta.');
  const ids = input.accounts.map((a) => a.accountId);
  if (new Set(ids).size !== ids.length) throw Errors.badRequest('Conta repetida na conferência.');
  const all = await accountsAt(db, input.date);
  const accounts = input.accounts.map((a) => {
    const acc = all.find((x) => x.id === a.accountId);
    if (!acc) throw Errors.badRequest('Conta não encontrada (ou aberta depois da data da conferência).');
    const real = signed(a.real, `saldo real de ${acc.name}`);
    const sys = signed(acc.system, acc.name);
    return { accountId: acc.id, name: acc.name, real: fromCents(real), system: fromCents(sys), diff: fromCents(real - sys) };
  });
  const extras = input.extras.map((e) => ({ label: e.label.trim(), amount: fromCents(signed(e.amount, e.label)) }));
  const receivable = signed(input.receivable, 'a receber real');
  const debts = signed(input.debts, 'dívidas reais');
  if (debts < 0 || receivable < 0) throw Errors.badRequest('A receber e dívidas não podem ser negativos.');

  const balances = accounts.reduce((s, a) => s + signed(a.real, a.name), 0) + extras.reduce((s, e) => s + signed(e.amount, e.label), 0);
  const realPosition = balances + receivable - debts;
  const a = await analysis('mes', input.date);
  if (!a.configured) throw Errors.businessRule('Defina primeiro a data de início da operação.');
  const sys = {
    posicao: a.totals.posicao, caixaGerado: a.totals.resultado, aReceber: a.totals.aReceber, aPagar: a.totals.aPagar,
    aportes: a.totals.aportes, retiradas: a.totals.retiradas, salesBasis: a.salesBasis,
    contasInformadas: fromCents(accounts.reduce((s, x) => s + signed(x.system, x.name), 0)),
  };
  const snapshot = {
    start: a.start, accounts, extras, receivable: fromCents(receivable), debts: fromCents(debts),
    realBalances: fromCents(balances), realPosition: fromCents(realPosition),
    system: sys,
    diffPosition: fromCents(realPosition - signed(sys.posicao, 'posição')),
    diffReceivable: fromCents(receivable - signed(sys.aReceber, 'a receber')),
    diffDebts: fromCents(debts - signed(sys.aPagar, 'a pagar')),
  };
  return withTransaction(async (tx) => {
    const { rows } = await tx.query<{ id: string; created_at: string }>(
      `INSERT INTO finance_reality_checks (check_date, snapshot, notes, created_by) VALUES ($1, $2, $3, $4) RETURNING id, created_at`,
      [input.date, JSON.stringify(snapshot), input.notes?.trim() || null, actor.userId]);
    await writeAudit(tx, actor.audit, { action: 'finance.reality_check', entity: 'finance_reality_check', entityId: rows[0]!.id, after: { date: input.date, ...snapshot } });
    return { id: rows[0]!.id, date: input.date, createdAt: rows[0]!.created_at, ...snapshot };
  });
}

export async function listRealityChecks(limit = 20) {
  return (await getPool().query<{ id: string; check_date: string; snapshot: Record<string, unknown>; notes: string | null; created_by: string; created_at: string }>(
    `SELECT c.id, c.check_date::text, c.snapshot, c.notes, u.name AS created_by, c.created_at
     FROM finance_reality_checks c JOIN users u ON u.id = c.created_by
     ORDER BY c.check_date DESC, c.created_at DESC LIMIT $1`, [limit])).rows;
}
