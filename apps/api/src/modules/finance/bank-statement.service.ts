import { getPool, withTransaction, type Queryable } from '../../db/pool.js';
import { writeAudit } from '../../lib/audit.js';
import { requireOwnerActor } from '../../lib/actor.js';
import { Errors } from '../../lib/errors.js';
import { fromCents, toCents } from '../../lib/money.js';
import type { Actor } from '../stock/stock.service.js';
import { parseStatement, type ParsedStatement } from './bank-statement.parser.js';
import { createTitleInDb, settleInDb, transfer } from './finance.service.js';

/**
 * Extrato bancário importado → financeiro.
 *
 *  - Importar: as linhas do banco ficam gravadas (imutáveis, sem duplicar: reenviar o mesmo período
 *    ou um extrato que se sobrepõe ao anterior só acrescenta o que é novo).
 *  - Conferir automaticamente: linha com o MESMO valor, sentido e data próxima de um movimento que
 *    já está no financeiro (ex.: conta paga pela tela "Contas do mês") é apenas conferida — não duplica.
 *  - O que sobra fica PENDENTE e o usuário decide: lançar como receita/despesa (cria a conta já paga),
 *    dar baixa numa conta a pagar/receber existente (ex.: recebível da maquininha), registrar como
 *    transferência entre contas da empresa, ou apontar o movimento que já existe.
 *  - Filtro/relatório por origem: maquininhas (por bandeira/adquirente), Pix de clientes, transferências
 *    próprias, rendimentos; saídas por destino. Regras por remetente/destinatário ficam gravadas
 *    e valem para os próximos extratos.
 */

export const GROUPS: Record<string, { label: string; direction: 'entrada' | 'saida' | 'ambos' }> = {
  maquininha: { label: 'Maquininhas e Pix das vendas', direction: 'entrada' },
  ifood: { label: 'iFood', direction: 'entrada' },
  pix_cliente: { label: 'Pix de clientes', direction: 'entrada' },
  transferencia_propria: { label: 'Transferências entre contas da empresa', direction: 'ambos' },
  socio: { label: 'Sócios (aportes e retiradas)', direction: 'ambos' },
  rendimento: { label: 'Rendimentos de aplicação', direction: 'entrada' },
  outras_entradas: { label: 'Outras entradas', direction: 'entrada' },
  aluguel: { label: 'Aluguel', direction: 'saida' },
  folha: { label: 'Salários e pró-labore', direction: 'saida' },
  fornecedor: { label: 'Fornecedores', direction: 'saida' },
  contas_consumo: { label: 'Contas de consumo (luz, água, telefone, internet)', direction: 'saida' },
  impostos: { label: 'Impostos e contabilidade', direction: 'saida' },
  boleto: { label: 'Boletos pagos', direction: 'saida' },
  tarifa: { label: 'Tarifas bancárias', direction: 'saida' },
  outras_saidas: { label: 'Outros pagamentos (Pix enviado)', direction: 'saida' },
};

const ACQUIRERS: [RegExp, string][] = [
  [/\bCIELO\b/, 'Cielo'], [/\bSTONE\b/, 'Stone'], [/\bREDE\b|\bREDECARD\b/, 'Rede'], [/\bGETNET\b/, 'Getnet'],
  [/\bPAGSEGURO\b|\bPAGBANK\b/, 'PagBank'], [/\bSUMUP\b/, 'SumUp'], [/MERCADO ?PAGO/, 'Mercado Pago'],
  [/SAFRA ?PAY/, 'SafraPay'], [/\bTON\b|\bSTONE PAGAMENTOS\b/, 'Ton'], [/\bSIPAG\b/, 'Sipag'], [/\bVERO\b/, 'Vero'],
  [/\bINFINITEPAY\b|\bINFINITE ?PAY\b/, 'InfinitePay'],
];

export const norm = (s: string | null | undefined) =>
  (s ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

export interface Rule { id: string; match: string; group_code: string; label: string | null; category_id: string | null; category_name?: string | null }
export interface Classified { group: string; groupLabel: string; label: string; categoryId: string | null; ruleId: string | null; partnerId: string | null }
export interface Partner { id: string; name: string; receives_company_sales?: boolean }

/** Nomes da empresa (para reconhecer transferências entre contas próprias). */
async function companyNames(db: Queryable): Promise<string[]> {
  const { rows } = await db.query<{ value: Record<string, unknown> }>(`SELECT value FROM app_settings WHERE key IN ('company.profile', 'fiscal.config')`);
  const names = new Set<string>();
  for (const r of rows) {
    for (const [k, v] of Object.entries(r.value ?? {})) {
      if (typeof v === 'string' && /name|razao|nome/i.test(k) && norm(v).length >= 6) names.add(norm(v));
    }
  }
  return [...names];
}

/** Palavras genéricas que não identificam a empresa sozinhas. */
const GENERIC = new Set(['COMERCIO', 'COMERCIAL', 'INDUSTRIA', 'SORVETES', 'SORVETERIA', 'ALIMENTOS', 'SERVICOS', 'EMPRESA', 'GRUPO', 'DISTRIBUIDORA', 'LTDA', 'EIRELI']);
function companyMatch(cp: string, company: string[]): boolean {
  return company.some((c) => {
    if ((cp.length >= 8 && c.startsWith(cp)) || cp.startsWith(c.slice(0, 16))) return true;
    const first = c.split(' ')[0] ?? '';
    return first.length >= 6 && !GENERIC.has(first) && (cp === first || cp.startsWith(`${first} `));
  });
}

/** Sócios cadastrados (aba Sócios). O banco corta o nome em ~20 letras e pode trazer/omitir "da", "de"…:
 *  compara por palavras (mesmo primeiro nome e todas as palavras do nome mais curto presentes no outro;
 *  a última palavra do extrato pode estar cortada). Nome de uma palavra só: precisa ser idêntico. */
const CONNECT = new Set(['DA', 'DE', 'DO', 'DAS', 'DOS', 'E']);
const words = (s: string) => s.split(' ').filter((w) => w && !CONNECT.has(w));
function partnerMatch(cp: string, partners: Partner[]): Partner | undefined {
  const c = words(cp);
  return partners.find((p) => {
    const n = words(norm(p.name));
    if (!n.length || !c.length || n[0] !== c[0]) return false;
    if (n.length === 1) return c.length === 1;
    const lastCut = c[c.length - 1]!;
    const hasInCp = (w: string) => c.slice(0, -1).includes(w) || lastCut === w || (w.startsWith(lastCut) && lastCut.length >= 3);
    if (n.every(hasInCp)) return true; // nome cadastrado (curto) contido no do extrato
    const cpFull = c.slice(0, -1);
    return c.length >= 2 && cpFull.every((w) => n.includes(w)) && n.some((w) => w.startsWith(lastCut)); // extrato (cortado) contido no cadastrado
  });
}

async function partnersList(db: Queryable): Promise<Partner[]> {
  return (await db.query<Partner>('SELECT id, name, receives_company_sales FROM partners WHERE is_active ORDER BY length(name) DESC')).rows;
}

export function classify(
  l: { kind: string; counterparty: string | null; direction: 'entrada' | 'saida' },
  rules: Rule[],
  company: string[],
  partners: Partner[] = [],
): Classified {
  const cp = norm(l.counterparty);
  const kind = norm(l.kind);
  const partner = cp ? partnerMatch(cp, partners) : undefined;
  const out = (group: string, label: string, rule?: Rule): Classified => ({
    group, groupLabel: GROUPS[group]?.label ?? group, label, categoryId: rule?.category_id ?? null, ruleId: rule?.id ?? null,
    partnerId: group === 'socio' ? partner?.id ?? null : null,
  });
  // regra do usuário: a mais específica (maior trecho) vence
  const rule = cp ? rules.filter((r) => cp.startsWith(r.match)).sort((a, b) => b.match.length - a.match.length)[0] : undefined;
  if (rule) return out(rule.group_code, rule.label || titleCase(l.counterparty) || GROUPS[rule.group_code]?.label || rule.group_code, rule);
  if (kind.startsWith('RENTAB')) return out('rendimento', 'Rendimento da aplicação automática');
  if (kind.startsWith('TARIFA')) return out('tarifa', titleCase(l.kind));
  if (cp && companyMatch(cp, company)) return out('transferencia_propria', 'Conta da própria empresa');
  // sócio com maquininha no nome dele: o que ele transfere para a empresa é repasse de VENDAS, não aporte
  if (partner?.receives_company_sales && l.direction === 'entrada') return out('maquininha', `Repasse de vendas — maquininha de ${partner.name}`);
  if (partner) return out('socio', partner.name);
  if (cp && /\bIFOOD\b/.test(cp)) return out('ifood', 'iFood');
  if (l.direction === 'entrada' && cp) {
    const acq = ACQUIRERS.find(([re]) => re.test(cp));
    if (acq) return out('maquininha', acq[1]);
  }
  if (l.direction === 'entrada') return /PIX/.test(kind) ? out('pix_cliente', titleCase(l.counterparty) || 'Pix') : out('outras_entradas', titleCase(l.counterparty) || titleCase(l.kind));
  if (/COBRANCA|BOLETO|TITULO/.test(kind)) return out('boleto', 'Boleto');
  return out('outras_saidas', titleCase(l.counterparty) || titleCase(l.kind));
}

const SMALL = new Set(['DE', 'DA', 'DO', 'DAS', 'DOS', 'E']);
const KEEP = new Set(['SA', 'S A', 'LTDA', 'ME', 'EPP', 'PIX', 'QR']);
function titleCase(s: string | null | undefined): string {
  if (!s) return '';
  return s.trim().replace(/\s+/g, ' ').split(' ').map((w, i) => {
    const u = w.toUpperCase();
    if (KEEP.has(u.replace(/\./g, '')) || /^[A-Z]\.?$/.test(u)) return u;
    if (i > 0 && SMALL.has(u)) return w.toLowerCase();
    return u.charAt(0) + u.slice(1).toLowerCase();
  }).join(' ');
}

async function listRulesDb(db: Queryable): Promise<Rule[]> {
  return (await db.query<Rule>(
    `SELECT r.id, r.match, r.group_code, r.label, r.category_id, c.name AS category_name
     FROM bank_counterparty_rules r LEFT JOIN financial_categories c ON c.id = r.category_id ORDER BY r.match`,
  )).rows;
}

function requirePerm(actor: Actor, perm: string) {
  if (!actor.permissions.includes(perm)) throw Errors.forbidden('Sem permissão para esta operação.');
}

// =====================================================================
// Importação
// =====================================================================
async function accountRow(db: Queryable, id: string) {
  const a = (await db.query<{ id: string; name: string; kind: string; is_active: boolean }>(
    'SELECT id, name, kind, is_active FROM financial_accounts WHERE id = $1', [id])).rows[0];
  if (!a) throw Errors.notFound('Conta não encontrada.');
  if (a.kind === 'caixa') throw Errors.businessRule('O extrato do banco deve ser importado numa conta bancária, não num caixa.');
  return a;
}

/** Outra conta do sistema já recebeu extrato desta agência/conta? (evita importar na conta errada) */
async function refCheck(db: Queryable, accountId: string, p: ParsedStatement) {
  if (!p.bankRef) return null;
  const { rows } = await db.query<{ account_id: string; name: string }>(
    `SELECT DISTINCT i.account_id, a.name FROM bank_statement_imports i JOIN financial_accounts a ON a.id = i.account_id
     WHERE i.bank_ref = $1 OR i.account_id = $2`, [p.bankRef, accountId]);
  const other = rows.find((r) => r.account_id !== accountId);
  if (other) return `Este extrato (${p.bankRef}) já foi importado na conta "${other.name}". Escolha essa conta.`;
  const mine = await db.query<{ bank_ref: string }>(
    'SELECT DISTINCT bank_ref FROM bank_statement_imports WHERE account_id = $1 AND bank_ref IS NOT NULL', [accountId]);
  const diff = mine.rows.find((r) => r.bank_ref !== p.bankRef);
  if (diff) return `Esta conta recebe o extrato de ${diff.bank_ref}; o arquivo é de ${p.bankRef}. Escolha a conta certa.`;
  return null;
}

export async function previewImport(accountId: string, content: string) {
  const db = getPool();
  const acc = await accountRow(db, accountId);
  const p = parseStatement(content);
  const keys = p.lines.map((l) => l.lineKey);
  const existing = (await db.query<{ line_key: string }>(
    'SELECT line_key FROM bank_statement_lines WHERE account_id = $1 AND line_key = ANY($2)', [accountId, keys])).rows;
  const have = new Set(existing.map((r) => r.line_key));
  const fresh = p.lines.filter((l) => !have.has(l.lineKey));
  const sum = (ls: typeof p.lines, d: string) => fromCents(ls.filter((l) => l.direction === d).reduce((s, l) => s + l.amountCents, 0));
  return {
    account: acc.name, bank: p.bank, bankRef: p.bankRef, periodFrom: p.periodFrom, periodTo: p.periodTo,
    closingBalance: p.closingBalanceCents == null ? null : fromCents(p.closingBalanceCents),
    linesTotal: p.lines.length, linesNew: fresh.length, linesExisting: p.lines.length - fresh.length,
    entradas: sum(p.lines, 'entrada'), saidas: sum(p.lines, 'saida'),
    entradasNovas: sum(fresh, 'entrada'), saidasNovas: sum(fresh, 'saida'),
    blocker: await refCheck(db, accountId, p),
  };
}

export async function importStatement(actor: Actor, input: { accountId: string; fileName: string | null; content: string }) {
  requirePerm(actor, 'finance.reconcile');
  const p = parseStatement(input.content);
  const result = await withTransaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`extrato:${input.accountId}`]);
    await accountRow(db, input.accountId);
    const blocker = await refCheck(db, input.accountId, p);
    if (blocker) throw Errors.businessRule(blocker);
    const imp = (await db.query<{ id: string }>(
      `INSERT INTO bank_statement_imports (account_id, bank, bank_ref, file_name, file_sha256, period_from, period_to, closing_balance, lines_total, imported_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [input.accountId, p.bank, p.bankRef, input.fileName, p.sha256, p.periodFrom, p.periodTo,
        p.closingBalanceCents == null ? null : fromCents(p.closingBalanceCents), p.lines.length, actor.userId],
    )).rows[0]!;
    let fresh = 0;
    for (const l of p.lines) {
      const r = await db.query(
        `INSERT INTO bank_statement_lines (account_id, import_id, line_key, posted_on, event_on, kind, counterparty, detail, doc, direction, amount, balance_after)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (account_id, line_key) DO NOTHING`,
        [input.accountId, imp.id, l.lineKey, l.postedOn, l.eventOn, l.kind, l.counterparty, l.detail, l.doc, l.direction,
          fromCents(l.amountCents), l.balanceAfterCents == null ? null : fromCents(l.balanceAfterCents)],
      );
      fresh += r.rowCount ?? 0;
    }
    await writeAudit(db, actor.audit, {
      action: 'finance.bank_statement_imported', entity: 'bank_statement_import', entityId: imp.id,
      metadata: { accountId: input.accountId, bank: p.bank, bankRef: p.bankRef, fileName: input.fileName, periodFrom: p.periodFrom, periodTo: p.periodTo, linesTotal: p.lines.length, linesNew: fresh },
    });
    return { importId: imp.id, linesTotal: p.lines.length, linesNew: fresh, periodFrom: p.periodFrom, periodTo: p.periodTo };
  });
  const matched = await autoMatch(actor, input.accountId);
  return { ...result, autoMatched: matched.matched };
}

export async function listImports(accountId: string | null) {
  const { rows } = await getPool().query(
    `SELECT i.id, i.account_id, a.name AS account_name, i.bank, i.bank_ref, i.file_name, i.period_from::text, i.period_to::text,
            i.closing_balance::text, i.lines_total, (SELECT count(*)::int FROM bank_statement_lines l WHERE l.import_id = i.id) AS lines_new,
            u.name AS imported_by, i.imported_at
     FROM bank_statement_imports i JOIN financial_accounts a ON a.id = i.account_id JOIN users u ON u.id = i.imported_by
     WHERE ($1::uuid IS NULL OR i.account_id = $1) ORDER BY i.imported_at DESC LIMIT 100`, [accountId]);
  return rows;
}

// =====================================================================
// Consulta: linhas classificadas + resumo por origem
// =====================================================================
const ACTIVE_LINK = `NOT EXISTS (SELECT 1 FROM financial_transactions rv WHERE rv.reverses_id = k.transaction_id)`;

interface LineRow {
  id: string; account_id: string; posted_on: string; event_on: string; kind: string; counterparty: string | null; detail: string;
  doc: string | null; direction: 'entrada' | 'saida'; amount: string; balance_after: string | null;
  link_how: string | null; transaction_id: string | null; tx_number: string | null; tx_description: string | null;
}

async function linesOf(db: Queryable, accountId: string, from: string, to: string, ids?: string[]) {
  return (await db.query<LineRow>(
    `SELECT l.id, l.account_id, l.posted_on::text, l.event_on::text, l.kind, l.counterparty, l.detail, l.doc, l.direction,
            l.amount::text, l.balance_after::text, k.how AS link_how, k.transaction_id, t.number::text AS tx_number, t.description AS tx_description
     FROM bank_statement_lines l
     LEFT JOIN LATERAL (SELECT k.how, k.transaction_id FROM bank_line_links k WHERE k.line_id = l.id AND ${ACTIVE_LINK}
                        ORDER BY k.linked_at DESC LIMIT 1) k ON true
     LEFT JOIN financial_transactions t ON t.id = k.transaction_id
     WHERE l.account_id = $1 AND l.posted_on BETWEEN $2::date AND $3::date ${ids ? 'AND l.id = ANY($4)' : ''}
     ORDER BY l.posted_on, l.created_at, l.line_key`, ids ? [accountId, from, to, ids] : [accountId, from, to],
  )).rows;
}

export async function listLines(accountId: string, from: string, to: string) {
  const db = getPool();
  const [rules, company, partners, rows] = [await listRulesDb(db), await companyNames(db), await partnersList(db), await linesOf(db, accountId, from, to)];
  const socCats = (await db.query<{ kind: string; id: string }>(
    `SELECT DISTINCT ON (kind) kind, id FROM financial_categories WHERE is_active AND ((kind = 'receita' AND dre_group = 'aporte_socios') OR (kind = 'despesa' AND dre_group = 'distribuicao_lucros'))
     ORDER BY kind, (lower(name) IN ('aporte de sócios', 'retirada de sócios')) DESC, created_at`)).rows;
  const socCat = (d: string) => socCats.find((x) => x.kind === (d === 'entrada' ? 'receita' : 'despesa'))?.id ?? null;
  const lines = rows.map((r) => {
    const c = classify(r, rules, company, partners);
    if (c.group === 'socio' && !c.categoryId) c.categoryId = socCat(r.direction);
    return {
      id: r.id, postedOn: r.posted_on, eventOn: r.event_on, kind: r.kind, counterparty: r.counterparty, detail: r.detail, doc: r.doc,
      direction: r.direction, amount: r.amount, balanceAfter: r.balance_after,
      group: c.group, groupLabel: c.groupLabel, label: c.label, suggestedCategoryId: c.categoryId, ruleId: c.ruleId, partnerId: c.partnerId,
      status: r.link_how ? 'no_financeiro' : 'pendente', linkHow: r.link_how, transactionId: r.transaction_id,
      transactionNumber: r.tx_number, transactionDescription: r.tx_description,
    };
  });
  // resumo por grupo e por origem (label)
  const byKey = new Map<string, { direction: string; group: string; groupLabel: string; label: string; count: number; cents: number }>();
  let inC = 0; let outC = 0; let pend = 0;
  for (const l of lines) {
    const cents = toCents(l.amount);
    if (l.direction === 'entrada') inC += cents; else outC += cents;
    if (l.status === 'pendente') pend++;
    const k = `${l.direction}|${l.group}|${l.label}`;
    const cur = byKey.get(k) ?? { direction: l.direction, group: l.group, groupLabel: l.groupLabel, label: l.label, count: 0, cents: 0 };
    cur.count++; cur.cents += cents; byKey.set(k, cur);
  }
  const bySource = [...byKey.values()].sort((a, b) => b.cents - a.cents).map((x) => ({ ...x, total: fromCents(x.cents), cents: undefined }));
  // vendas recebidas por dia da semana (data da operação; sem transferências próprias e rendimentos)
  const weekday = Array.from({ length: 7 }, (_, d) => ({ dow: d, count: 0, cents: 0 }));
  for (const l of lines) {
    if (l.direction !== 'entrada' || ['transferencia_propria', 'rendimento'].includes(l.group)) continue;
    const d = new Date(`${l.eventOn}T12:00:00Z`).getUTCDay();
    weekday[d]!.count++; weekday[d]!.cents += toCents(l.amount);
  }
  // saldo do banco × saldo no sistema na data do último lançamento do período
  const last = [...rows].reverse().find((r) => r.balance_after != null);
  let balance: { on: string; bank: string; system: string | null } | null = null;
  if (last) {
    const sys = (await db.query<{ v: string | null }>(
      `SELECT CASE WHEN a.opening_balance IS NULL THEN NULL ELSE (a.opening_balance + coalesce((
          SELECT sum(CASE WHEN t.direction = 'entrada' THEN t.amount ELSE -t.amount END) FROM financial_transactions t
          WHERE t.account_id = a.id AND (t.occurred_at AT TIME ZONE 'America/Sao_Paulo')::date <= $2::date), 0))::text END AS v
       FROM financial_accounts a WHERE a.id = $1`, [accountId, last.posted_on])).rows[0];
    balance = { on: last.posted_on, bank: last.balance_after!, system: sys?.v ?? null };
  }
  return {
    from, to, lines, bySource,
    totals: { entradas: fromCents(inC), saidas: fromCents(outC), pendentes: pend, linhas: lines.length },
    weekday: weekday.map((w) => ({ dow: w.dow, count: w.count, total: fromCents(w.cents) })),
    balance,
    groups: Object.entries(GROUPS).map(([code, g]) => ({ code, ...g })),
  };
}

// =====================================================================
// Vínculo com o financeiro
// =====================================================================
async function lockLine(db: Queryable, lineId: string) {
  const l = (await db.query<LineRow>(
    `SELECT l.id, l.account_id, l.posted_on::text, l.event_on::text, l.kind, l.counterparty, l.detail, l.doc, l.direction,
            l.amount::text, l.balance_after::text, NULL AS link_how, NULL AS transaction_id, NULL AS tx_number, NULL AS tx_description
     FROM bank_statement_lines l WHERE l.id = $1 FOR UPDATE`, [lineId])).rows[0];
  if (!l) throw Errors.notFound('Linha do extrato não encontrada.');
  return l;
}

async function activeLink(db: Queryable, lineId: string) {
  return (await db.query<{ id: string; how: string; transaction_id: string }>(
    `SELECT k.id, k.how, k.transaction_id FROM bank_line_links k WHERE k.line_id = $1 AND ${ACTIVE_LINK} LIMIT 1`, [lineId])).rows[0] ?? null;
}

async function link(db: Queryable, actor: Actor, line: LineRow, transactionId: string, how: string) {
  await db.query('INSERT INTO bank_line_links (line_id, transaction_id, how, linked_by) VALUES ($1, $2, $3, $4)', [line.id, transactionId, how, actor.userId]);
  const ref = `Extrato ${line.posted_on.split('-').reverse().join('/')}${line.doc ? ` doc ${line.doc}` : ''}`;
  await db.query(
    `INSERT INTO transaction_reconciliations (transaction_id, statement_ref, reconciled_by) VALUES ($1, $2, $3)
     ON CONFLICT (transaction_id) DO NOTHING`, [transactionId, ref, actor.userId]);
  await writeAudit(db, actor.audit, { action: 'finance.bank_line_linked', entity: 'bank_statement_line', entityId: line.id, metadata: { transactionId, how } });
}

const noonSP = (ymd: string) => `${ymd}T12:00:00-03:00`;

/** Movimentos já existentes que podem ser esta linha (mesma conta, sentido e valor; data até 3 dias antes / 1 depois). */
async function txCandidates(db: Queryable, line: LineRow) {
  return (await db.query<{ id: string; number: string; occurred_on: string; description: string; distance: number }>(
    `SELECT t.id, t.number::text, (t.occurred_at AT TIME ZONE 'America/Sao_Paulo')::date::text AS occurred_on, t.description,
            abs((t.occurred_at AT TIME ZONE 'America/Sao_Paulo')::date - $4::date) AS distance
     FROM financial_transactions t
     WHERE t.account_id = $1 AND t.direction = $2 AND t.amount = $3::numeric AND t.kind <> 'estorno'
       AND NOT EXISTS (SELECT 1 FROM financial_transactions rv WHERE rv.reverses_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM bank_line_links k WHERE k.transaction_id = t.id)
       AND (t.occurred_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $4::date - 3 AND $4::date + 1
     ORDER BY distance, t.occurred_at`, [line.account_id, line.direction, line.amount, line.posted_on])).rows;
}

/** Confere sozinho as linhas pendentes que têm UM movimento correspondente inequívoco no financeiro. */
export async function autoMatch(actor: Actor, accountId: string) {
  requirePerm(actor, 'finance.reconcile');
  return withTransaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`extrato:${accountId}`]);
    const pending = (await db.query<LineRow>(
      `SELECT l.id, l.account_id, l.posted_on::text, l.event_on::text, l.kind, l.counterparty, l.detail, l.doc, l.direction, l.amount::text,
              l.balance_after::text, NULL AS link_how, NULL AS transaction_id, NULL AS tx_number, NULL AS tx_description
       FROM bank_statement_lines l
       WHERE l.account_id = $1 AND NOT EXISTS (SELECT 1 FROM bank_line_links k WHERE k.line_id = l.id AND ${ACTIVE_LINK})
       ORDER BY l.posted_on, l.line_key`, [accountId])).rows;
    let matched = 0;
    for (const line of pending) {
      const c = await txCandidates(db, line);
      // só quando não há dúvida: um único candidato na menor distância de data
      if (!c.length || (c.length > 1 && c[1]!.distance === c[0]!.distance)) continue;
      // e esse movimento não serve melhor a outra linha pendente de mesmo valor (mesmo dia)
      await link(db, actor, line, c[0]!.id, 'conferido');
      matched++;
    }
    return { matched };
  });
}

async function ensurePending(db: Queryable, lineId: string) {
  const line = await lockLine(db, lineId);
  const lk = await activeLink(db, lineId);
  if (lk) throw Errors.conflict('Esta linha do extrato já está no financeiro.');
  return line;
}

/** Lança a linha como receita/despesa já paga (cria a conta e a baixa na data do extrato). */
export async function launchLine(actor: Actor, lineId: string, input: { categoryId: string; description?: string | null; partnerId?: string | null }) {
  requirePerm(actor, 'finance.manage');
  return withTransaction(async (db) => {
    const line = await ensurePending(db, lineId);
    const [rules, company, partners] = [await listRulesDb(db), await companyNames(db), await partnersList(db)];
    const c = classify(line, rules, company, partners);
    if (c.group === 'transferencia_propria') throw Errors.businessRule('Transferência entre contas da empresa não é receita nem despesa: use "Transferência entre contas".');
    const key = `extrato:${line.id}`;
    const desc = (input.description?.trim() || c.label || line.kind).slice(0, 200);
    await createTitleInDb(db, actor, {
      direction: line.direction === 'entrada' ? 'receber' : 'pagar',
      description: desc, categoryId: input.categoryId, counterparty: line.counterparty ? titleCase(line.counterparty) : null,
      document: line.doc, competenceDate: line.event_on, issueDate: line.event_on, totalAmount: line.amount,
      notes: `Lançado do extrato bancário: ${line.detail}`, idempotencyKey: key, sourceType: 'importacao',
      settleNow: { accountId: line.account_id, occurredAt: noonSP(line.posted_on) },
    });
    const tx = (await db.query<{ id: string }>('SELECT id FROM financial_transactions WHERE idempotency_key = $1', [`${key}:quitacao`])).rows[0];
    if (!tx) throw Errors.conflict('Não foi possível localizar o lançamento criado.');
    await link(db, actor, line, tx.id, 'lancado');
    if (input.partnerId) {
      // Pix do sócio para a empresa: registra também o investimento na aba Sócios (somente o Proprietário)
      requireOwnerActor(actor, 'Somente o Proprietário registra aportes de sócios.');
      if (line.direction !== 'entrada') throw Errors.badRequest('Aporte de sócio é uma ENTRADA no banco.');
      const p = (await db.query<{ is_active: boolean }>('SELECT is_active FROM partners WHERE id = $1', [input.partnerId])).rows[0];
      if (!p?.is_active) throw Errors.badRequest('Sócio inexistente ou inativo.');
      const e = await db.query<{ id: string }>(
        `INSERT INTO partner_entries (kind, partner_id, occurred_on, amount, description, idempotency_key, created_by)
         VALUES ('aporte', $1, $2, $3, $4, $5, $6) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        [input.partnerId, line.event_on, line.amount, `Aporte via banco (extrato ${line.posted_on.split('-').reverse().join('/')}${line.doc ? `, doc ${line.doc}` : ''})`, `${key}:aporte`, actor.userId]);
      if (e.rows[0]) await writeAudit(db, actor.audit, { action: 'partners.aporte', entity: 'partner_entry', entityId: e.rows[0].id, metadata: { bankLineId: line.id, amount: line.amount } });
    }
    return { lineId, transactionId: tx.id };
  });
}

export async function launchMany(actor: Actor, lineIds: string[], categoryId: string) {
  requirePerm(actor, 'finance.manage');
  const done: string[] = []; const failed: { lineId: string; error: string }[] = [];
  // em ordem de data, para que o saldo da conta acompanhe o banco
  const ordered = (await getPool().query<{ id: string }>('SELECT id FROM bank_statement_lines WHERE id = ANY($1) ORDER BY posted_on, line_key', [lineIds])).rows;
  for (const { id } of ordered) {
    try { await launchLine(actor, id, { categoryId }); done.push(id); } catch (e) { failed.push({ lineId: id, error: (e as Error).message }); }
  }
  return { launched: done.length, failed };
}

/** Dá baixa numa conta a pagar/receber já existente com o valor da linha (taxa da maquininha / juros opcionais). */
export async function settleWithLine(actor: Actor, lineId: string, input: { installmentId: string; fee?: string | null; interest?: string | null; discount?: string | null }) {
  requirePerm(actor, 'finance.manage');
  return withTransaction(async (db) => {
    const line = await ensurePending(db, lineId);
    const inst = (await db.query<{ direction: string }>(
      'SELECT t.direction FROM financial_installments i JOIN financial_titles t ON t.id = i.title_id WHERE i.id = $1', [input.installmentId])).rows[0];
    if (!inst) throw Errors.notFound('Parcela não encontrada.');
    if ((inst.direction === 'receber') !== (line.direction === 'entrada')) {
      throw Errors.badRequest(line.direction === 'entrada' ? 'Entrada no banco só pode baixar conta a RECEBER.' : 'Saída no banco só pode baixar conta a PAGAR.');
    }
    const amt = toCents(line.amount);
    const fee = input.fee ? toCents(input.fee, 'taxa') : 0;
    const interest = input.interest ? toCents(input.interest, 'juros') : 0;
    const discount = input.discount ? toCents(input.discount, 'desconto') : 0;
    // dinheiro = principal + juros − desconto − taxa  ⇒  principal = valor do extrato − juros + desconto + taxa
    const principal = amt - interest + discount + fee;
    if (principal <= 0) throw Errors.badRequest('Valores inconsistentes.');
    const tx = await settleInDb(db, actor, input.installmentId, {
      accountId: line.account_id, occurredAt: noonSP(line.posted_on), principal: fromCents(principal),
      interest: interest ? fromCents(interest) : null, discount: discount ? fromCents(discount) : null, fee: fee ? fromCents(fee) : null,
      idempotencyKey: `extrato:${line.id}:baixa:${input.installmentId}`,
    });
    await link(db, actor, line, tx.id, 'baixa');
    return { lineId, transactionId: tx.id };
  });
}

/** Transferência entre contas da empresa (não é receita nem despesa). */
export async function transferWithLine(actor: Actor, lineId: string, input: { otherAccountId: string }) {
  requirePerm(actor, 'finance.manage');
  const line = await withTransaction((db) => ensurePending(db, lineId));
  if (line.account_id === input.otherAccountId) throw Errors.badRequest('Escolha a OUTRA conta da empresa.');
  const key = `extrato:${line.id}:transf`;
  const out = line.direction === 'saida';
  await transfer(actor, {
    kind: 'transferencia', fromAccountId: out ? line.account_id : input.otherAccountId, toAccountId: out ? input.otherAccountId : line.account_id,
    amount: line.amount, occurredAt: noonSP(line.posted_on), description: `Transferência entre contas (extrato ${line.posted_on.split('-').reverse().join('/')})`,
    idempotencyKey: key,
  });
  return withTransaction(async (db) => {
    const l = await ensurePending(db, lineId);
    const tx = (await db.query<{ id: string }>('SELECT id FROM financial_transactions WHERE idempotency_key = $1', [out ? key : `${key}:destino`])).rows[0];
    if (!tx) throw Errors.conflict('Não foi possível localizar a transferência criada.');
    await link(db, actor, l, tx.id, 'transferencia');
    return { lineId, transactionId: tx.id };
  });
}

/** Aponta manualmente o movimento que já existe no financeiro. */
export async function matchLine(actor: Actor, lineId: string, transactionId: string) {
  requirePerm(actor, 'finance.reconcile');
  return withTransaction(async (db) => {
    const line = await ensurePending(db, lineId);
    const t = (await db.query<{ account_id: string; direction: string; amount: string; kind: string }>(
      'SELECT account_id, direction, amount::text, kind FROM financial_transactions WHERE id = $1', [transactionId])).rows[0];
    if (!t) throw Errors.notFound('Movimento não encontrado.');
    if (t.account_id !== line.account_id) throw Errors.businessRule('O movimento é de outra conta.');
    if (t.direction !== line.direction || toCents(t.amount) !== toCents(line.amount)) throw Errors.businessRule('Valor ou sentido diferente da linha do extrato.');
    if (t.kind === 'estorno') throw Errors.businessRule('Estorno não pode ser conferido com o extrato.');
    const used = await db.query('SELECT 1 FROM bank_line_links WHERE transaction_id = $1', [transactionId]);
    if (used.rowCount) throw Errors.conflict('Este movimento já está ligado a outra linha do extrato.');
    await link(db, actor, line, transactionId, 'conferido');
    return { lineId, transactionId };
  });
}

/** Desfaz uma CONFERÊNCIA (o movimento continua no financeiro). Lançamentos/baixas desfazem-se por estorno. */
export async function unlinkLine(actor: Actor, lineId: string, reason: string) {
  requirePerm(actor, 'finance.reconcile');
  return withTransaction(async (db) => {
    await lockLine(db, lineId);
    const lk = await activeLink(db, lineId);
    if (!lk) throw Errors.businessRule('Esta linha não está ligada a nenhum movimento.');
    if (lk.how !== 'conferido') throw Errors.businessRule('Esta linha gerou um lançamento: para desfazer, estorne o movimento no Extrato do financeiro (fica registrado).');
    await db.query('DELETE FROM bank_line_links WHERE id = $1', [lk.id]);
    await db.query('DELETE FROM transaction_reconciliations WHERE transaction_id = $1', [lk.transaction_id]);
    await writeAudit(db, actor.audit, { action: 'finance.bank_line_unlinked', entity: 'bank_statement_line', entityId: lineId, metadata: { transactionId: lk.transaction_id, reason } });
    return { lineId };
  });
}

/** Sugestões para a linha: contas em aberto do mesmo sentido e movimentos existentes de mesmo valor. */
export async function lineCandidates(lineId: string) {
  const db = getPool();
  const line = (await linesOfId(db, lineId));
  const installments = (await db.query(
    `SELECT i.id, t.id AS title_id, t.number::text AS title_number, t.description, t.counterparty, i.number, i.due_date::text,
            (i.amount - i.settled)::text AS open_amount, abs((i.amount - i.settled) - $2::numeric)::text AS gap
     FROM financial_installments i JOIN financial_titles t ON t.id = i.title_id
     WHERE t.direction = $1 AND t.status IN ('aberto', 'parcial') AND i.amount > i.settled
     ORDER BY abs((i.amount - i.settled) - $2::numeric), abs(i.due_date - $3::date) LIMIT 30`,
    [line.direction === 'entrada' ? 'receber' : 'pagar', line.amount, line.posted_on])).rows;
  const transactions = await txCandidates(db, line);
  return { installments, transactions };
}

async function linesOfId(db: Queryable, id: string) {
  const l = (await db.query<LineRow>(
    `SELECT l.id, l.account_id, l.posted_on::text, l.event_on::text, l.kind, l.counterparty, l.detail, l.doc, l.direction, l.amount::text,
            l.balance_after::text, NULL AS link_how, NULL AS transaction_id, NULL AS tx_number, NULL AS tx_description
     FROM bank_statement_lines l WHERE l.id = $1`, [id])).rows[0];
  if (!l) throw Errors.notFound('Linha do extrato não encontrada.');
  return l;
}

// =====================================================================
// Regras por remetente/destinatário
// =====================================================================
export const listRules = () => listRulesDb(getPool());

export async function saveRule(actor: Actor, input: { match: string; groupCode: string; label?: string | null; categoryId?: string | null }) {
  requirePerm(actor, 'finance.reconcile');
  const match = norm(input.match);
  if (match.length < 3) throw Errors.badRequest('Informe pelo menos 3 letras do nome.');
  if (!GROUPS[input.groupCode]) throw Errors.badRequest('Grupo inválido.');
  return withTransaction(async (db) => {
    if (input.categoryId) {
      const c = await db.query('SELECT 1 FROM financial_categories WHERE id = $1', [input.categoryId]);
      if (!c.rowCount) throw Errors.badRequest('Categoria inexistente.');
    }
    const before = (await db.query('SELECT * FROM bank_counterparty_rules WHERE match = $1', [match])).rows[0] ?? null;
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO bank_counterparty_rules (match, group_code, label, category_id, updated_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (match) DO UPDATE SET group_code = EXCLUDED.group_code, label = EXCLUDED.label, category_id = EXCLUDED.category_id,
         updated_by = EXCLUDED.updated_by, updated_at = now() RETURNING id`,
      [match, input.groupCode, input.label?.trim() || null, input.categoryId || null, actor.userId]);
    await writeAudit(db, actor.audit, { action: 'finance.bank_rule_saved', entity: 'bank_counterparty_rule', entityId: rows[0]!.id, before, after: { ...input, match } });
    return { id: rows[0]!.id, match };
  });
}

export async function deleteRule(actor: Actor, id: string) {
  requirePerm(actor, 'finance.reconcile');
  return withTransaction(async (db) => {
    const before = (await db.query('DELETE FROM bank_counterparty_rules WHERE id = $1 RETURNING *', [id])).rows[0];
    if (!before) throw Errors.notFound('Regra não encontrada.');
    await writeAudit(db, actor.audit, { action: 'finance.bank_rule_deleted', entity: 'bank_counterparty_rule', entityId: id, before });
    return { ok: true };
  });
}
