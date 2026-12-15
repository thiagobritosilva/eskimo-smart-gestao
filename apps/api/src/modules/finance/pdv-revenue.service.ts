import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { getPool, withTransaction, type Queryable } from '../../db/pool.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { fromCents, todaySP } from '../../lib/money.js';
import type { Actor } from '../stock/stock.service.js';

/**
 * Faturamento diário do caixa importado do relatório do PDV (ex.: "fat028": quantidade de vendas e valor total
 * por dia, por caixa). Formato: elementos `_<código>___<nome do caixa>_<DD>_<MM>_<AAAA>` com <Contagem> e
 * <Vr__Total_Soma>, mais `_<código>___<nome>_Total` e `Total_Geral` (conferidos: a soma dos dias tem de bater).
 * Não cria lançamento financeiro: é a base de VENDAS (competência) da análise de entradas e saídas.
 */

export interface RevenueDay { registerCode: string; registerName: string; date: string; count: number; cents: number }
export interface ParsedRevenue { days: RevenueDay[]; from: string; to: string; count: number; cents: number }

const DAY = /^_(\d+)___(.+)_(\d{2})_(\d{2})_(\d{4})$/;
const TOTAL = /^_(\d+)___(.+)_Total$/;
const parser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: true });

function cents(v: unknown, where: string): number {
  const s = String(v ?? '').trim().replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw Errors.badRequest(`Valor inválido em ${where}: "${s}".`);
  const [i, d = ''] = s.split('.');
  return Number(i) * 100 + Number(d.padEnd(2, '0'));
}
function int(v: unknown, where: string): number {
  const s = String(v ?? '').trim();
  if (!/^\d+$/.test(s)) throw Errors.badRequest(`Quantidade inválida em ${where}: "${s}".`);
  return Number(s);
}

export function parseRevenueReport(xml: string): ParsedRevenue {
  let doc: unknown;
  try { doc = parser.parse(xml); } catch { throw Errors.badRequest('Arquivo XML inválido.'); }
  const days: RevenueDay[] = [];
  const totals = new Map<string, { count: number; cents: number }>();
  let grand: { count: number; cents: number } | null = null;
  const walk = (o: unknown) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      const val = v as Record<string, unknown>;
      let m: RegExpExecArray | null;
      if ((m = DAY.exec(k))) {
        const [, code, name, dd, mm, yyyy] = m;
        const date = `${yyyy}-${mm}-${dd}`;
        if (Number.isNaN(Date.parse(`${date}T12:00:00Z`)) || new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date) throw Errors.badRequest(`Data inválida no relatório: ${dd}/${mm}/${yyyy}.`);
        days.push({ registerCode: code!, registerName: name!.replace(/_+/g, ' ').trim(), date, count: int(val.Contagem, `${dd}/${mm}/${yyyy}`), cents: cents(val.Vr__Total_Soma, `${dd}/${mm}/${yyyy}`) });
      } else if ((m = TOTAL.exec(k))) {
        totals.set(m[1]!, { count: int(val.Contagem, 'total do caixa'), cents: cents(val.Vr__Total_Soma, 'total do caixa') });
      } else if (k === 'Total_Geral') {
        grand = { count: int(val.Contagem, 'total geral'), cents: cents(val.Vr__Total_Soma, 'total geral') };
      } else walk(v);
    }
  };
  walk(doc);
  if (!days.length) throw Errors.badRequest('Não encontrei vendas por dia neste arquivo. Use o relatório de faturamento diário do PDV (XML).');
  const seen = new Set<string>();
  for (const d of days) {
    const k = `${d.registerCode}|${d.date}`;
    if (seen.has(k)) throw Errors.badRequest(`O dia ${d.date.split('-').reverse().join('/')} aparece duas vezes para o mesmo caixa.`);
    seen.add(k);
  }
  const today = todaySP();
  const future = days.find((d) => d.date > today);
  if (future) throw Errors.badRequest(`O relatório tem data no futuro (${future.date.split('-').reverse().join('/')}).`);
  // conferência: a soma dos dias tem de bater com os totais do próprio relatório
  for (const [code, t] of totals) {
    const ds = days.filter((d) => d.registerCode === code);
    const c = ds.reduce((s, d) => s + d.cents, 0); const n = ds.reduce((s, d) => s + d.count, 0);
    if (c !== t.cents || n !== t.count) throw Errors.badRequest(`A soma dos dias do caixa ${code} (${fromCents(c)}) não bate com o total do relatório (${fromCents(t.cents)}). Arquivo recusado.`);
  }
  const all = { count: days.reduce((s, d) => s + d.count, 0), cents: days.reduce((s, d) => s + d.cents, 0) };
  const g = grand as { count: number; cents: number } | null;
  if (g && (g.cents !== all.cents || g.count !== all.count)) throw Errors.badRequest(`A soma dos dias (${fromCents(all.cents)}) não bate com o total geral do relatório (${fromCents(g.cents)}). Arquivo recusado.`);
  days.sort((a, b) => a.date.localeCompare(b.date) || a.registerCode.localeCompare(b.registerCode));
  return { days, from: days[0]!.date, to: days[days.length - 1]!.date, ...all };
}

/** Valor vigente por caixa/dia: o da importação mais recente que contém o dia. */
export async function currentDays(db: Queryable, from: string, to: string) {
  return (await db.query<{ register_code: string; register_name: string; sale_date: string; sales_count: number; amount: string }>(
    `SELECT DISTINCT ON (d.register_code, d.sale_date) d.register_code, d.register_name, d.sale_date::text, d.sales_count, d.amount::text
     FROM pdv_revenue_days d JOIN pdv_revenue_imports i ON i.id = d.import_id
     WHERE d.sale_date BETWEEN $1::date AND $2::date
     ORDER BY d.register_code, d.sale_date, i.imported_at DESC, i.id`, [from, to])).rows;
}

async function compare(db: Queryable, p: ParsedRevenue) {
  const cur = await currentDays(db, p.from, p.to);
  const start = (await db.query<{ value: { startDate?: string } }>(`SELECT value FROM app_settings WHERE key = 'finance.operation'`)).rows[0]?.value?.startDate ?? null;
  return p.days.map((d) => {
    const c = cur.find((x) => x.register_code === d.registerCode && x.sale_date === d.date);
    const amount = fromCents(d.cents);
    const status = !c ? 'novo' : c.amount === amount && c.sales_count === d.count ? 'igual' : 'alterado';
    return { ...d, amount, status, previous: c && status === 'alterado' ? { count: c.sales_count, amount: c.amount } : null, beforeStart: !!start && d.date < start };
  });
}

export async function previewRevenue(content: string) {
  const p = parseRevenueReport(content);
  const db = getPool();
  const hash = createHash('sha256').update(content).digest('hex');
  const dup = (await db.query<{ id: string }>('SELECT id FROM pdv_revenue_imports WHERE file_hash = $1', [hash])).rows[0];
  const days = await compare(db, p);
  return {
    from: p.from, to: p.to, count: p.count, total: fromCents(p.cents), alreadyImported: !!dup, days,
    summary: { novos: days.filter((d) => d.status === 'novo').length, iguais: days.filter((d) => d.status === 'igual').length, alterados: days.filter((d) => d.status === 'alterado').length, antesDoInicio: days.filter((d) => d.beforeStart).length },
  };
}

export async function importRevenue(actor: Actor, input: { fileName: string | null; content: string }) {
  const p = parseRevenueReport(input.content);
  const hash = createHash('sha256').update(input.content).digest('hex');
  return withTransaction(async (db) => {
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('pdv_revenue_import'))`);
    const dup = (await db.query<{ id: string }>('SELECT id FROM pdv_revenue_imports WHERE file_hash = $1', [hash])).rows[0];
    if (dup) return { id: dup.id, duplicate: true, novos: 0, alterados: 0, iguais: p.days.length };
    const days = await compare(db, p);
    const changed = days.filter((d) => d.status === 'alterado');
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO pdv_revenue_imports (file_name, file_hash, period_from, period_to, days, sales_count, total, imported_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [input.fileName, hash, p.from, p.to, p.days.length, p.count, fromCents(p.cents), actor.userId]);
    const id = rows[0]!.id;
    for (const d of p.days) {
      await db.query(
        `INSERT INTO pdv_revenue_days (import_id, register_code, register_name, sale_date, sales_count, amount) VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, d.registerCode, d.registerName, d.date, d.count, fromCents(d.cents)]);
    }
    await writeAudit(db, actor.audit, {
      action: 'finance.pdv_revenue_imported', entity: 'pdv_revenue_import', entityId: id,
      after: { from: p.from, to: p.to, days: p.days.length, count: p.count, total: fromCents(p.cents) },
      metadata: { fileName: input.fileName, changed: changed.map((d) => ({ date: d.date, register: d.registerCode, before: d.previous, after: { count: d.count, amount: d.amount } })) },
    });
    return { id, duplicate: false, novos: days.filter((d) => d.status === 'novo').length, alterados: changed.length, iguais: days.filter((d) => d.status === 'igual').length };
  });
}

export async function listRevenueImports() {
  return (await getPool().query(
    `SELECT i.id, i.file_name, i.period_from::text, i.period_to::text, i.days, i.sales_count, i.total::text, u.name AS imported_by, i.imported_at
     FROM pdv_revenue_imports i JOIN users u ON u.id = i.imported_by ORDER BY i.imported_at DESC LIMIT 50`)).rows;
}
