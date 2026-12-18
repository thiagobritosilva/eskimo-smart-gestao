/**
 * Análise de vendas (mês a mês) — base: as vendas gravadas no sistema (NFC-e importadas do PDV, caixa da loja, iFood e,
 * se pedido, vendas a clientes). Nada é estimado sem aviso:
 *  - produtos que mais/menos vendem: quantidade e valor líquido dos itens (descontos já rateados nos itens);
 *  - dias da semana e horários: pela data/hora de emissão da venda (horário de Brasília); a média divide pelo número de
 *    dias daquele tipo no período (inclusive os dias sem venda), para não inflar a média;
 *  - lucro por produto: receita − custo. Custo de cada item = o gravado na baixa de estoque da própria venda; sem baixa
 *    (ex.: vendas antigas importadas), o CUSTO MÉDIO VIGENTE NA DATA DA VENDA, formado pelas notas de entrada (histórico de
 *    custo); sem histórico, o custo médio atual do cadastro — cada origem é informada; sem custo nenhum, não há margem;
 *  - cobertura: o total das NFC-e é comparado com o relatório do caixa (faturamento) do mesmo período, quando importado.
 */
import { getPool, type Queryable } from '../../db/pool.js';
import { Errors } from '../../lib/errors.js';
import { addDays, addMonths, fromCents, toCents } from '../../lib/money.js';
import { currentDays } from '../finance/pdv-revenue.service.js';

const TZ = 'America/Sao_Paulo';
const local = (col: string) => `(${col} AT TIME ZONE '${TZ}')`;
const cents = (v: string | null | undefined) => (v == null ? 0 : v.startsWith('-') ? -toCents(v.slice(1)) : toCents(v));
const pct = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 10000) / 100 : null);
const WEEKDAYS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

const CHANNEL = `CASE WHEN c.provider = 'ifood' THEN 'iFood'
                      WHEN c.provider = 'eskimo' AND c.mode = 'atacado' THEN 'Vendas a clientes'
                      WHEN c.provider = 'eskimo' THEN 'Caixa (loja)'
                      ELSE 'PDV (NFC-e)' END`;

export interface AnalysisFilter { from: string; to: string; includeWholesale: boolean; showCost: boolean }

function dayList(from: string, to: string) {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
const dow = (ymd: string) => new Date(`${ymd}T12:00:00Z`).getUTCDay();

export async function salesAnalysis(f: AnalysisFilter, db: Queryable = getPool()) {
  if (f.from > f.to) throw Errors.badRequest('Período inválido: a data inicial é maior que a final.');
  const days = dayList(f.from, f.to);
  if (days.length > 366) throw Errors.badRequest('Período limitado a 12 meses.');
  const where = `s.status = 'concluida' AND ${local('s.sold_at')}::date BETWEEN $1::date AND $2::date
                 AND ($3::boolean OR NOT (c.provider = 'eskimo' AND c.mode = 'atacado'))`;
  const args = [f.from, f.to, f.includeWholesale];

  // ---------- vendas (uma linha por venda) ----------
  const sales = (await db.query<{ d: string; h: number; net: string; channel: string; historical: boolean }>(
    `SELECT ${local('s.sold_at')}::date::text AS d, extract(hour FROM ${local('s.sold_at')})::int AS h, s.net_amount::text AS net,
            ${CHANNEL} AS channel, s.historical
     FROM sales s JOIN pdv_connectors c ON c.id = s.connector_id WHERE ${where}`, args)).rows;

  const cancelled = (await db.query<{ n: number; v: string }>(
    `SELECT count(*)::int AS n, coalesce(sum(s.net_amount), 0)::text AS v FROM sales s JOIN pdv_connectors c ON c.id = s.connector_id
     WHERE s.status = 'cancelada' AND ${local('s.sold_at')}::date BETWEEN $1::date AND $2::date
       AND ($3::boolean OR NOT (c.provider = 'eskimo' AND c.mode = 'atacado'))`, args)).rows[0]!;

  // ---------- itens, com o custo de cada um (baixa da venda → custo vigente na data → custo atual) ----------
  const items = (await db.query<{
    key: string; product_id: string | null; code: string; name: string; category: string | null; qty: string; revenue: string; sales: number;
    cost_mov: string | null; qty_mov: string; cost_hist: string | null; qty_hist: string; cost_now: string | null; qty_now: string; qty_none: string;
  }>(
    `WITH s AS (
       SELECT s.id, s.stock_movement_id, s.sold_at FROM sales s JOIN pdv_connectors c ON c.id = s.connector_id WHERE ${where}
     ), it AS (
       SELECT i.sale_id, i.product_id, i.external_code, i.description, i.quantity, i.net_amount,
              mv.unit_cost AS c_mov,
              (SELECT h.avg_cost_after FROM product_cost_history h
                WHERE h.product_id = i.product_id AND h.occurred_at <= s.sold_at AND h.avg_cost_after IS NOT NULL
                ORDER BY h.occurred_at DESC, h.id DESC LIMIT 1) AS c_hist,
              p.avg_cost AS c_now
       FROM s JOIN sale_items i ON i.sale_id = s.id
       LEFT JOIN products p ON p.id = i.product_id
       LEFT JOIN LATERAL (
         SELECT sum(l.quantity * l.unit_cost) / nullif(sum(l.quantity), 0) AS unit_cost FROM stock_movement_lines l
         WHERE l.movement_id = s.stock_movement_id AND l.product_id = i.product_id AND l.unit_cost IS NOT NULL
       ) mv ON s.stock_movement_id IS NOT NULL
     )
     SELECT coalesce(it.product_id::text, 'cod:' || it.external_code) AS key, it.product_id,
            coalesce(max(p.internal_code), it.external_code) AS code,
            coalesce(max(p.name), max(it.description)) AS name, max(cat.name) AS category,
            sum(it.quantity)::text AS qty, sum(it.net_amount)::text AS revenue, count(DISTINCT it.sale_id)::int AS sales,
            sum(it.quantity * it.c_mov) FILTER (WHERE it.c_mov IS NOT NULL)::text AS cost_mov,
            coalesce(sum(it.quantity) FILTER (WHERE it.c_mov IS NOT NULL), 0)::text AS qty_mov,
            sum(it.quantity * it.c_hist) FILTER (WHERE it.c_mov IS NULL AND it.c_hist IS NOT NULL)::text AS cost_hist,
            coalesce(sum(it.quantity) FILTER (WHERE it.c_mov IS NULL AND it.c_hist IS NOT NULL), 0)::text AS qty_hist,
            sum(it.quantity * it.c_now) FILTER (WHERE it.c_mov IS NULL AND it.c_hist IS NULL AND it.c_now IS NOT NULL)::text AS cost_now,
            coalesce(sum(it.quantity) FILTER (WHERE it.c_mov IS NULL AND it.c_hist IS NULL AND it.c_now IS NOT NULL), 0)::text AS qty_now,
            coalesce(sum(it.quantity) FILTER (WHERE it.c_mov IS NULL AND it.c_hist IS NULL AND it.c_now IS NULL), 0)::text AS qty_none
     FROM it LEFT JOIN products p ON p.id = it.product_id LEFT JOIN categories cat ON cat.id = p.category_id
     GROUP BY 1, 2, it.external_code`, args)).rows;

  // mesmo produto pode vir de códigos diferentes do PDV sem vínculo → agrupa pela chave
  const byKey = new Map<string, typeof items[number] & { qtyN: number; revC: number; costC: number; costQty: number; src: Set<string> }>();
  for (const r of items) {
    const cur = byKey.get(r.key) ?? { ...r, qtyN: 0, revC: 0, costC: 0, costQty: 0, src: new Set<string>(), sales: 0 };
    cur.qtyN += Number(r.qty); cur.revC += cents(r.revenue); cur.sales += r.sales;
    for (const [c, q, label] of [[r.cost_mov, r.qty_mov, 'baixa'], [r.cost_hist, r.qty_hist, 'nota'], [r.cost_now, r.qty_now, 'atual']] as const) {
      if (c != null && Number(q) > 0) { cur.costC += Math.round(Number(c) * 100); cur.costQty += Number(q); cur.src.add(label); }
    }
    if (Number(r.qty_none) > 0) cur.src.add('sem');
    byKey.set(r.key, cur);
  }
  const revenueItems = [...byKey.values()].reduce((s, p) => s + p.revC, 0);
  const products = [...byKey.values()].map((p) => {
    const full = p.costQty > 0 && Math.abs(p.costQty - p.qtyN) < 1e-6;
    const profit = full ? p.revC - p.costC : null;
    return {
      key: p.key, productId: p.product_id, code: p.code, name: p.name, category: p.category, linked: !!p.product_id,
      qty: p.qtyN.toFixed(3).replace(/\.?0+$/, ''), revenue: fromCents(p.revC), sales: p.sales, share: pct(p.revC, revenueItems),
      avgPrice: p.qtyN > 0 ? fromCents(Math.round(p.revC / p.qtyN)) : null,
      ...(f.showCost ? {
        cost: full ? fromCents(p.costC) : null,
        unitCost: full && p.qtyN > 0 ? (p.costC / 100 / p.qtyN).toFixed(4) : null,
        profit: profit == null ? null : (profit < 0 ? `-${fromCents(-profit)}` : fromCents(profit)),
        unitProfit: profit == null || p.qtyN <= 0 ? null : (profit / 100 / p.qtyN).toFixed(2),
        margin: profit == null ? null : pct(profit, p.revC),
        costSource: !p.product_id ? 'sem_vinculo' : p.src.has('sem') || !full ? 'sem_custo' : p.src.size > 1 ? 'misto' : [...p.src][0] ?? null,
      } : {}),
    };
  }).sort((a, b) => Number(b.qty) - Number(a.qty) || cents(b.revenue) - cents(a.revenue));

  // ---------- totais ----------
  const revenue = sales.reduce((s, x) => s + cents(x.net), 0);
  const count = sales.length;
  const daysWithSales = new Set(sales.map((x) => x.d)).size;
  const itemsQty = products.reduce((s, p) => s + Number(p.qty), 0);
  const costed = products.filter((p) => 'profit' in p && p.profit != null);
  const totalProfit = f.showCost && costed.length
    ? costed.reduce((s, p) => s + cents((p as { profit: string }).profit), 0) : null;
  const costedRevenue = costed.reduce((s, p) => s + cents(p.revenue), 0);

  // ---------- por dia / dia da semana / horário ----------
  const perDay = new Map<string, { n: number; v: number }>();
  for (const d of days) perDay.set(d, { n: 0, v: 0 });
  const perHour = Array.from({ length: 24 }, () => ({ n: 0, v: 0 }));
  const heat = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ n: 0, v: 0 })));
  const channels = new Map<string, { n: number; v: number }>();
  for (const x of sales) {
    const c = cents(x.net); const pd = perDay.get(x.d)!; pd.n++; pd.v += c;
    perHour[x.h]!.n++; perHour[x.h]!.v += c;
    const cell = heat[dow(x.d)]![x.h]!; cell.n++; cell.v += c;
    const ch = channels.get(x.channel) ?? { n: 0, v: 0 }; ch.n++; ch.v += c; channels.set(x.channel, ch);
  }
  const nDow = Array.from({ length: 7 }, (_, i) => days.filter((d) => dow(d) === i).length);
  const weekdays = WEEKDAYS.map((name, i) => {
    const ds = days.filter((d) => dow(d) === i).map((d) => perDay.get(d)!);
    const v = ds.reduce((s, x) => s + x.v, 0); const n = ds.reduce((s, x) => s + x.n, 0);
    return { weekday: i, name, days: nDow[i]!, sales: n, revenue: fromCents(v),
      avgRevenue: nDow[i] ? fromCents(Math.round(v / nDow[i]!)) : '0.00', avgSales: nDow[i] ? Math.round((n / nDow[i]!) * 10) / 10 : 0,
      share: pct(v, revenue) };
  });
  const hours = perHour.map((x, h) => ({ hour: h, sales: x.n, revenue: fromCents(x.v), avgSales: Math.round((x.n / days.length) * 10) / 10, share: pct(x.v, revenue) }))
    .filter((x, h) => x.sales > 0 || (h >= 8 && h <= 22));
  const heatmap = heat.map((row, i) => ({ weekday: i, name: WEEKDAYS[i]!, hours: row.map((c, h) => ({ hour: h, sales: c.n, avgSales: nDow[i] ? Math.round((c.n / nDow[i]!) * 10) / 10 : 0, revenue: fromCents(c.v) })) }));
  const dayRows = days.map((d) => ({ date: d, weekday: WEEKDAYS[dow(d)]!, sales: perDay.get(d)!.n, revenue: fromCents(perDay.get(d)!.v),
    ticket: perDay.get(d)!.n ? fromCents(Math.round(perDay.get(d)!.v / perDay.get(d)!.n)) : null }));

  // ---------- formas de pagamento ----------
  const payments = (await db.query<{ method: string; n: number; v: string }>(
    `SELECT coalesce(pm.name, p.method_code) AS method, count(DISTINCT s.id)::int AS n, sum(p.amount)::text AS v
     FROM sales s JOIN pdv_connectors c ON c.id = s.connector_id JOIN sale_payments p ON p.sale_id = s.id
     LEFT JOIN payment_methods pm ON pm.code = p.method_code
     WHERE ${where} GROUP BY 1 ORDER BY sum(p.amount) DESC`, args)).rows.map((r) => ({ method: r.method, sales: r.n, amount: r.v }));

  // ---------- cobertura: vendas com NFC-e × relatório do caixa (faturamento) ----------
  const report = await currentDays(db, f.from, f.to);
  const repV = report.reduce((s, r) => s + toCents(r.amount), 0);
  const repN = report.reduce((s, r) => s + r.sales_count, 0);
  const repDays = new Set(report.map((r) => r.sale_date));
  const nfceOnReportDays = sales.filter((x) => repDays.has(x.d) && x.channel === 'PDV (NFC-e)');
  const nfceV = nfceOnReportDays.reduce((s, x) => s + cents(x.net), 0);
  const coverage = report.length ? {
    reportDays: repDays.size, reportSales: repN, reportAmount: fromCents(repV),
    nfceSales: nfceOnReportDays.length, nfceAmount: fromCents(nfceV),
    withoutNfceSales: repN - nfceOnReportDays.length,
    withoutNfceAmount: repV - nfceV < 0 ? `-${fromCents(nfceV - repV)}` : fromCents(repV - nfceV),
    percent: pct(nfceV, repV),
  } : null;

  // ---------- período anterior de mesmo tamanho (comparação) ----------
  // período anterior: mês cheio → o mês anterior inteiro; outro período → o mesmo número de dias logo antes
  const fullMonth = f.from.endsWith('-01') && addDays(f.to, 1) === addMonths(f.from, 1);
  const prevTo = addDays(f.from, -1);
  const prevFrom = fullMonth ? addMonths(f.from, -1) : addDays(prevTo, -(days.length - 1));
  const prev = (await db.query<{ n: number; v: string }>(
    `SELECT count(*)::int AS n, coalesce(sum(s.net_amount), 0)::text AS v FROM sales s JOIN pdv_connectors c ON c.id = s.connector_id
     WHERE s.status = 'concluida' AND ${local('s.sold_at')}::date BETWEEN $1::date AND $2::date
       AND ($3::boolean OR NOT (c.provider = 'eskimo' AND c.mode = 'atacado'))`, [prevFrom, prevTo, f.includeWholesale])).rows[0]!;

  const unlinked = products.filter((p) => !p.linked);
  return {
    period: { from: f.from, to: f.to, days: days.length },
    totals: {
      revenue: fromCents(revenue), sales: count, ticket: count ? fromCents(Math.round(revenue / count)) : null,
      items: itemsQty.toFixed(3).replace(/\.?0+$/, ''), daysWithSales, avgPerDay: fromCents(Math.round(revenue / days.length)),
      cancelled: cancelled.n, cancelledAmount: cancelled.v,
      historicalSales: sales.filter((x) => x.historical).length,
      ...(f.showCost ? {
        profit: totalProfit == null ? null : (totalProfit < 0 ? `-${fromCents(-totalProfit)}` : fromCents(totalProfit)),
        profitRevenueBase: fromCents(costedRevenue), profitCoverage: pct(costedRevenue, revenueItems),
      } : {}),
    },
    previous: { from: prevFrom, to: prevTo, revenue: prev.v, sales: prev.n, change: pct(revenue - cents(prev.v), cents(prev.v)) },
    channels: [...channels.entries()].map(([channel, x]) => ({ channel, sales: x.n, revenue: fromCents(x.v) })).sort((a, b) => cents(b.revenue) - cents(a.revenue)),
    products,
    unlinked: { products: unlinked.length, qty: unlinked.reduce((s, p) => s + Number(p.qty), 0).toFixed(3).replace(/\.?0+$/, ''), revenue: fromCents(unlinked.reduce((s, p) => s + cents(p.revenue), 0)) },
    weekdays, hours, heatmap, days: dayRows, payments, coverage,
  };
}

/** Ranking mês a mês: os produtos mais vendidos (quantidade) nos últimos N meses até o mês informado. */
export async function monthlyRanking(month: string, months: number, includeWholesale: boolean, top = 15, db: Queryable = getPool()) {
  const first = addMonths(`${month}-01`, -(months - 1));
  const last = addDays(addMonths(`${month}-01`, 1), -1);
  const list: string[] = [];
  for (let m = first; m <= last; m = addMonths(m, 1)) list.push(m.slice(0, 7));
  const { rows } = await db.query<{ key: string; name: string; m: string; qty: string; revenue: string }>(
    `SELECT coalesce(i.product_id::text, 'cod:' || i.external_code) AS key, coalesce(max(p.name), max(i.description)) AS name,
            to_char(${local('s.sold_at')}, 'YYYY-MM') AS m, sum(i.quantity)::text AS qty, sum(i.net_amount)::text AS revenue
     FROM sales s JOIN pdv_connectors c ON c.id = s.connector_id JOIN sale_items i ON i.sale_id = s.id LEFT JOIN products p ON p.id = i.product_id
     WHERE s.status = 'concluida' AND ${local('s.sold_at')}::date BETWEEN $1::date AND $2::date
       AND ($3::boolean OR NOT (c.provider = 'eskimo' AND c.mode = 'atacado'))
     GROUP BY 1, 3`, [first, last, includeWholesale]);
  const acc = new Map<string, { key: string; name: string; total: number; months: Record<string, { qty: number; revenue: string }> }>();
  for (const r of rows) {
    const a = acc.get(r.key) ?? { key: r.key, name: r.name, total: 0, months: {} };
    a.total += Number(r.qty); a.months[r.m] = { qty: Number(r.qty), revenue: r.revenue }; acc.set(r.key, a);
  }
  const rank = (m: string) => [...acc.values()].filter((a) => a.months[m]).sort((x, y) => y.months[m]!.qty - x.months[m]!.qty).map((a) => a.key);
  const ranks = Object.fromEntries(list.map((m) => [m, rank(m)]));
  return {
    months: list,
    products: [...acc.values()].sort((a, b) => b.total - a.total).slice(0, top).map((a) => ({
      key: a.key, name: a.name, total: a.total,
      months: list.map((m) => ({ month: m, qty: a.months[m]?.qty ?? 0, position: ranks[m]!.indexOf(a.key) + 1 || null })),
    })),
  };
}

// ---------------------------------------------------------------- Excel
const SRC_LABEL: Record<string, string> = { baixa: 'baixa da venda', nota: 'notas de entrada (custo da época)', atual: 'custo atual do cadastro', misto: 'misto', sem_custo: 'sem custo', sem_vinculo: 'sem produto vinculado' };
const n2 = (v: string | null | undefined) => (v == null ? '' : Number(v));

export async function salesAnalysisXlsx(f: AnalysisFilter): Promise<Buffer> {
  const { default: ExcelJS } = await import('exceljs');
  const a = await salesAnalysis(f);
  const wb = new ExcelJS.Workbook();
  const br = (ymd: string) => ymd.split('-').reverse().join('/');
  const head = (ws: import('exceljs').Worksheet, cols: string[]) => {
    const r = ws.addRow(cols); r.font = { bold: true };
    r.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }; });
  };
  const res = wb.addWorksheet('Resumo');
  res.addRow([`Análise de vendas — ${br(a.period.from)} a ${br(a.period.to)}`]).font = { bold: true, size: 13 };
  res.addRow([]);
  for (const [k, v] of [
    ['Faturamento (vendas concluídas)', Number(a.totals.revenue)], ['Vendas', a.totals.sales], ['Ticket médio', n2(a.totals.ticket)],
    ['Itens vendidos', Number(a.totals.items)], ['Média por dia', Number(a.totals.avgPerDay)], ['Dias com venda', a.totals.daysWithSales],
    ['Vendas canceladas', a.totals.cancelled], ['Valor cancelado', Number(a.totals.cancelledAmount)],
    ...(f.showCost ? [['Lucro bruto (produtos com custo)', n2((a.totals as { profit?: string | null }).profit ?? null)], ['% do faturamento com custo conhecido', (a.totals as { profitCoverage?: number | null }).profitCoverage ?? '']] : []),
    ...(a.coverage ? [['Relatório do caixa (faturamento) no período', Number(a.coverage.reportAmount)], ['Vendas no relatório do caixa', a.coverage.reportSales],
      ['Vendas com NFC-e nesses dias', a.coverage.nfceSales], ['Valor com NFC-e', Number(a.coverage.nfceAmount)],
      ['Vendas do relatório sem NFC-e correspondente', a.coverage.withoutNfceSales], ['Valor sem NFC-e correspondente', Number(a.coverage.withoutNfceAmount)], ['% do faturamento com NFC-e', a.coverage.percent ?? '']] : []),
  ] as [string, string | number][]) res.addRow([k, v]);
  res.getColumn(1).width = 48; res.getColumn(2).width = 16;

  const ps = wb.addWorksheet('Produtos');
  head(ps, ['#', 'Código', 'Produto', 'Categoria', 'Qtd vendida', 'Valor vendido', '% do valor', 'Preço médio', 'Nº de vendas',
    ...(f.showCost ? ['Custo unit.', 'Custo total', 'Lucro', 'Lucro por un.', 'Margem %', 'Origem do custo'] : [])]);
  a.products.forEach((p, i) => {
    const c = p as typeof p & { unitCost?: string | null; cost?: string | null; profit?: string | null; unitProfit?: string | null; margin?: number | null; costSource?: string | null };
    ps.addRow([i + 1, p.code, p.name, p.category ?? '', Number(p.qty), Number(p.revenue), p.share ?? '', n2(p.avgPrice), p.sales,
      ...(f.showCost ? [n2(c.unitCost), n2(c.cost), n2(c.profit), n2(c.unitProfit), c.margin ?? '', SRC_LABEL[c.costSource ?? ''] ?? ''] : [])]);
  });
  ps.columns.forEach((c, i) => { c.width = [5, 12, 40, 16, 11, 13, 9, 11, 10, 11, 12, 12, 12, 10, 28][i] ?? 12; });
  ps.views = [{ state: 'frozen', ySplit: 1 }];

  const wd = wb.addWorksheet('Dias da semana');
  head(wd, ['Dia da semana', 'Dias no período', 'Vendas', 'Faturamento', 'Média por dia (R$)', 'Média de vendas por dia', '% do faturamento']);
  for (const w of a.weekdays) wd.addRow([w.name, w.days, w.sales, Number(w.revenue), Number(w.avgRevenue), w.avgSales, w.share ?? '']);
  wd.columns.forEach((c) => { c.width = 18; });

  const hs = wb.addWorksheet('Horários');
  head(hs, ['Hora', 'Vendas', 'Faturamento', 'Média de vendas por dia', '% do faturamento']);
  for (const h of a.hours) hs.addRow([`${String(h.hour).padStart(2, '0')}h–${String(h.hour + 1).padStart(2, '0')}h`, h.sales, Number(h.revenue), h.avgSales, h.share ?? '']);
  hs.addRow([]);
  hs.addRow(['Média de vendas por hora, em cada dia da semana']).font = { bold: true };
  const hrs = a.hours.map((h) => h.hour);
  head(hs, ['Dia', ...hrs.map((h) => `${String(h).padStart(2, '0')}h`)]);
  for (const r of a.heatmap) hs.addRow([r.name, ...hrs.map((h) => r.hours[h]!.avgSales)]);
  hs.columns.forEach((c, i) => { c.width = i === 0 ? 14 : 9; });

  const ds = wb.addWorksheet('Dia a dia');
  head(ds, ['Data', 'Dia', 'Vendas', 'Faturamento', 'Ticket médio']);
  for (const d of a.days) ds.addRow([br(d.date), d.weekday, d.sales, Number(d.revenue), n2(d.ticket)]);
  ds.columns.forEach((c) => { c.width = 14; });

  const pg = wb.addWorksheet('Pagamentos');
  head(pg, ['Forma de pagamento', 'Vendas', 'Valor']);
  for (const p of a.payments) pg.addRow([p.method, p.sales, Number(p.amount)]);
  pg.columns.forEach((c, i) => { c.width = i === 0 ? 30 : 14; });

  for (const ws of wb.worksheets) ws.eachRow((row) => row.eachCell((cell) => {
    if (typeof cell.value === 'number' && !Number.isInteger(cell.value)) cell.numFmt = '#,##0.00';
  }));
  return Buffer.from(await wb.xlsx.writeBuffer());
}
