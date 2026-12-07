/**
 * Rentabilidade (Fase 7): margens por produto/categoria/canal, giro de estoque, valor parado e ponto de equilíbrio.
 * Somente dados reais gravados no sistema — nada é estimado sem aviso:
 *  - receita por produto = valor líquido de cada item vendido (descontos já rateados nos itens; frete/outras despesas fora);
 *  - custo (CMV) = custo médio histórico gravado no movimento de estoque da própria venda (não o custo de hoje);
 *  - vendas canceladas não entram; venda sem baixa de estoque ou item sem custo é sinalizada nas ressalvas;
 *  - ponto de equilíbrio a partir do DRE gerencial do mesmo período (competência).
 */
import { getPool, type Queryable } from '../../db/pool.js';
import { Errors } from '../../lib/errors.js';
import { fromCents, toCents } from '../../lib/money.js';
import { dre } from '../finance/finance.reports.js';

const TZ = 'America/Sao_Paulo';
const localDate = (col: string) => `(${col} AT TIME ZONE '${TZ}')::date`;
const pct = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 10000) / 100 : null);
const cents = (v: string | null | undefined) => (v == null ? 0 : v.startsWith('-') ? -toCents(v.slice(1)) : toCents(v));

const CHANNEL = `CASE WHEN c.provider = 'ifood' THEN 'iFood'
                      WHEN c.provider = 'eskimo' AND c.mode = 'atacado' THEN 'Vendas a clientes'
                      WHEN c.provider = 'eskimo' THEN 'Caixa (loja)'
                      ELSE 'PDV anterior' END`;

interface ItemRow { product_id: string | null; code: string | null; name: string; category: string | null; channel: string; qty: string; revenue: string; cmv: string; qty_missing: string; avg_cost: string | null; sale_price: string | null }

function days(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

export async function profitability(from: string, to: string, idleDays: number, opts: { finance: boolean }, db: Queryable = getPool()) {
  if (from > to) throw Errors.badRequest('Período inválido: a data inicial é maior que a final.');
  const nDays = days(from, to);
  if (nDays > 366) throw Errors.badRequest('Período limitado a 12 meses.');

  // ---------- 1) Vendas do período por produto × canal, com o custo gravado na baixa da própria venda ----------
  const items = (await db.query<ItemRow>(
    `WITH s AS (
       SELECT s.id, s.stock_movement_id, s.stock_status, ${CHANNEL} AS channel
       FROM sales s JOIN pdv_connectors c ON c.id = s.connector_id
       WHERE s.status = 'concluida' AND ${localDate('s.sold_at')} BETWEEN $1::date AND $2::date
     ),
     it AS (
       SELECT s.channel, i.product_id, sum(i.quantity) AS qty, sum(i.net_amount) AS revenue, s.id AS sale_id, s.stock_movement_id
       FROM s JOIN sale_items i ON i.sale_id = s.id
       GROUP BY s.channel, i.product_id, s.id, s.stock_movement_id
     ),
     cost AS (
       SELECT l.movement_id, l.product_id, sum(l.quantity * l.unit_cost) FILTER (WHERE l.unit_cost IS NOT NULL) AS cmv,
              sum(l.quantity) FILTER (WHERE l.unit_cost IS NOT NULL) AS qty_costed
       FROM stock_movement_lines l WHERE l.movement_id IN (SELECT stock_movement_id FROM s WHERE stock_movement_id IS NOT NULL)
       GROUP BY l.movement_id, l.product_id
     )
     SELECT it.product_id, p.internal_code AS code, coalesce(p.name, '(item sem cadastro vinculado)') AS name, cat.name AS category, it.channel,
            sum(it.qty)::text AS qty, sum(it.revenue)::text AS revenue,
            round(coalesce(sum(cost.cmv), 0), 2)::text AS cmv,
            -- unidades vendidas sem custo na baixa (venda sem baixa de estoque, baixa pendente ou produto sem custo na época)
            sum(greatest(it.qty - coalesce(cost.qty_costed, 0), 0))::text AS qty_missing,
            p.avg_cost::text AS avg_cost, p.sale_price::text AS sale_price
     FROM it
     LEFT JOIN cost ON cost.movement_id = it.stock_movement_id AND cost.product_id = it.product_id
     LEFT JOIN products p ON p.id = it.product_id
     LEFT JOIN categories cat ON cat.id = p.category_id
     GROUP BY it.product_id, p.internal_code, p.name, cat.name, it.channel, p.avg_cost, p.sale_price`,
    [from, to],
  )).rows;

  // Unidade vendida sem custo gravado na baixa: estima pelo custo médio ATUAL do produto (sinalizado como estimativa).
  // Sem custo médio nenhum, a margem não é calculada.
  // trocas no período: o item devolvido sai da receita, da quantidade e do custo (pelo custo gravado na venda original)
  const returns = (await db.query<ItemRow>(
    `SELECT i.product_id, p.internal_code AS code, p.name, cat.name AS category, 'Caixa (loja)' AS channel,
            (-sum(i.quantity))::text AS qty, (-sum(i.amount))::text AS revenue,
            (-round(sum(i.quantity * coalesce(i.unit_cost, p.avg_cost, 0)), 2))::text AS cmv,
            '0' AS qty_missing, p.avg_cost::text AS avg_cost, p.sale_price::text AS sale_price
     FROM pos_exchange_items i JOIN pos_exchanges e ON e.id = i.exchange_id
     JOIN products p ON p.id = i.product_id LEFT JOIN categories cat ON cat.id = p.category_id
     WHERE ${localDate('e.created_at')} BETWEEN $1::date AND $2::date
     GROUP BY i.product_id, p.internal_code, p.name, cat.name, p.avg_cost, p.sale_price`,
    [from, to],
  )).rows;
  items.push(...returns);

  type Acc = { revenue: number; cmv: number; qty: number; noCost: boolean; estQty: number; estCents: number };
  const add = (m: Map<string, Acc & Record<string, unknown>>, key: string, extra: Record<string, unknown>, r: ItemRow) => {
    const a = m.get(key) ?? { revenue: 0, cmv: 0, qty: 0, noCost: false, estQty: 0, estCents: 0, ...extra };
    const missing = Number(r.qty_missing);
    const est = missing > 0 && r.avg_cost != null ? Math.round(missing * Number(r.avg_cost) * 100) : 0;
    a.revenue += cents(r.revenue); a.cmv += cents(r.cmv) + est; a.qty += Number(r.qty);
    if (missing > 0 && r.avg_cost == null) a.noCost = true;
    if (est) { a.estQty += missing; a.estCents += est; }
    m.set(key, a);
  };
  const byProduct = new Map<string, Acc & Record<string, unknown>>();
  const byCategory = new Map<string, Acc & Record<string, unknown>>();
  const byChannel = new Map<string, Acc & Record<string, unknown>>();
  for (const r of items) {
    // "hoje": preço de venda e custo médio atuais do cadastro (o mesmo cálculo da lista de Produtos), para conferência
    const nowMargin = r.sale_price && Number(r.sale_price) > 0 && r.avg_cost != null
      ? Math.round(((Number(r.sale_price) - Number(r.avg_cost)) / Number(r.sale_price)) * 10000) / 100 : null;
    add(byProduct, r.product_id ?? `sem:${r.name}`, { productId: r.product_id, code: r.code, name: r.name, category: r.category,
      current_avg_cost: r.avg_cost, current_sale_price: r.sale_price, current_margin_pct: nowMargin }, r);
    add(byCategory, r.category ?? 'Sem categoria', { category: r.category ?? 'Sem categoria' }, r);
    add(byChannel, r.channel, { channel: r.channel }, r);
  }
  const totRevenue = [...byProduct.values()].reduce((s, a) => s + a.revenue, 0);
  const totCmv = [...byProduct.values()].reduce((s, a) => s + a.cmv, 0);
  const totProfit = totRevenue - totCmv;
  const shape = (a: Acc & Record<string, unknown>) => {
    const { revenue, cmv, qty, noCost, estQty, estCents, ...rest } = a;
    return {
      ...(rest as { productId?: string | null; code?: string | null; name?: string; category?: string | null; channel?: string; current_avg_cost?: string | null; current_sale_price?: string | null; current_margin_pct?: number | null }), qty: String(Math.round(qty * 1000) / 1000), revenue: fromCents(revenue), cmv: fromCents(cmv), profit: fromCents(revenue - cmv),
      margin_pct: noCost ? null : pct(revenue - cmv, revenue), profit_share_pct: noCost ? null : pct(revenue - cmv, totProfit), without_cost: noCost,
      estimated_qty: estQty ? String(Math.round(estQty * 1000) / 1000) : null, estimated_cost: estCents ? fromCents(estCents) : null,
    };
  };
  const sortProfit = (a: { profit: string }, b: { profit: string }) => cents(b.profit) - cents(a.profit);
  const products = [...byProduct.values()].map(shape).sort(sortProfit);
  const categories = [...byCategory.values()].map(shape).sort(sortProfit);
  const channels = [...byChannel.values()].map(shape).sort(sortProfit);
  const salesCount = (await db.query<{ n: number; pend: number }>(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE stock_status = 'pendente')::int AS pend FROM sales
     WHERE status = 'concluida' AND ${localDate('sold_at')} BETWEEN $1::date AND $2::date`, [from, to],
  )).rows[0]!;

  // ---------- 2) Estoque atual (custo médio de hoje): giro, cobertura e valor parado ----------
  const stock = (await db.query<{ product_id: string; code: string; name: string; category: string | null; unit: string; qty: string; avg_cost: string | null; value: string | null; last_sale: string | null; last_entry: string | null }>(
    `WITH bal AS (SELECT product_id, sum(quantity) AS qty FROM stock_balances GROUP BY product_id HAVING sum(quantity) > 0),
     last_sale AS (
       SELECT l.product_id, max(m.occurred_at) AS at FROM stock_movement_lines l JOIN stock_movements m ON m.id = l.movement_id
       WHERE m.movement_type = 'saida_venda' AND NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reverses_movement_id = m.id)
       GROUP BY l.product_id
     ),
     last_entry AS (
       SELECT l.product_id, max(m.occurred_at) AS at FROM stock_movement_lines l JOIN stock_movements m ON m.id = l.movement_id
       WHERE m.movement_type IN ('entrada_compra', 'entrada_inicial') GROUP BY l.product_id
     )
     SELECT p.id AS product_id, p.internal_code AS code, p.name, cat.name AS category, p.unit_code AS unit, bal.qty::text,
            p.avg_cost::text, round(bal.qty * p.avg_cost, 2)::text AS value, ls.at AS last_sale, le.at AS last_entry
     FROM bal JOIN products p ON p.id = bal.product_id LEFT JOIN categories cat ON cat.id = p.category_id
     LEFT JOIN last_sale ls ON ls.product_id = p.id LEFT JOIN last_entry le ON le.product_id = p.id`,
  )).rows;
  const now = Date.now();
  const soldQty = new Map(products.filter((p) => p.productId).map((p) => [p.productId as string, p]));
  const turnover = stock.map((s) => {
    const sold = soldQty.get(s.product_id);
    const daily = sold ? Number(sold.qty) / nDays : 0;
    const value = cents(s.value);
    return {
      productId: s.product_id, code: s.code, name: s.name, category: s.category, unit: s.unit, stock_qty: s.qty, stock_value: s.value,
      qty_sold: sold?.qty ?? '0', cmv: sold?.cmv ?? '0.00',
      // giro no período = CMV do período ÷ valor em estoque (ao custo); cobertura = dias que o estoque atual dura no ritmo do período
      turnover: sold && value > 0 ? Math.round((cents(sold.cmv) / value) * 100) / 100 : null,
      coverage_days: daily > 0 ? Math.round(Number(s.qty) / daily) : null,
    };
  }).sort((a, b) => (b.coverage_days ?? 1e9) - (a.coverage_days ?? 1e9));
  const idle = stock.map((s) => {
    const ref = s.last_sale ?? s.last_entry;
    const since = ref ? Math.floor((now - new Date(ref).getTime()) / 86_400_000) : null;
    return { productId: s.product_id, code: s.code, name: s.name, category: s.category, unit: s.unit, stock_qty: s.qty, stock_value: s.value,
      last_sale_at: s.last_sale, last_entry_at: s.last_entry, days_idle: since, never_sold: !s.last_sale };
  }).filter((x) => x.days_idle === null || x.days_idle >= idleDays)
    .sort((a, b) => cents(b.stock_value) - cents(a.stock_value));
  const stockValue = stock.reduce((s, x) => s + cents(x.value), 0);
  const idleValue = idle.reduce((s, x) => s + cents(x.stock_value), 0);
  const stockWithoutCost = stock.filter((x) => x.avg_cost == null).length;

  // ---------- 3) Ponto de equilíbrio (DRE gerencial do período) ----------
  let breakEven: Record<string, unknown> | null = null;
  if (opts.finance) {
    const d = await dre(db, from, to);
    const v = (k: string) => { const l = d.lines.find((x) => x.key === k); return l ? cents(l.value) : 0; };
    const receita = v('receita_liquida');
    const cmv = v('cmv');
    const variaveis = v('taxas_meios') + v('despesa_comercial') + v('impostos');
    const fixas = v('despesa_pessoal') + v('despesa_ocupacao') + v('despesa_administrativa') + v('despesa_manutencao');
    const mc = receita - cmv - variaveis;
    const mcPct = receita > 0 ? mc / receita : null;
    const pe = mcPct && mcPct > 0 ? Math.round(fixas / mcPct) : null;
    const caveats = [...d.caveats.filter((c) => !c.startsWith('Faturamento do PDV'))];
    if (!fixas) caveats.push('Nenhuma despesa fixa (pessoal, ocupação, administrativas, manutenção) lançada no período: o ponto de equilíbrio fica subestimado.');
    // receita do financeiro (títulos de venda) × vendas registradas: diferença indica venda sem título ou título sem venda
    const salesRev = totRevenue;
    if (salesRev > 0 && Math.abs(receita - salesRev) > Math.max(100, salesRev * 0.01)) {
      caveats.push(`A receita do financeiro (${fromCents(receita).replace('.', ',')}) difere das vendas de mercadorias registradas (${fromCents(salesRev).replace('.', ',')}). Diferenças normais: frete/aluguel faturados, descontos e cancelamentos. Se não for o caso, confira a Conciliação do período.`);
    }
    if (mcPct !== null && mcPct <= 0) caveats.push('Margem de contribuição negativa ou zero: as vendas não cobrem nem os custos variáveis; não há ponto de equilíbrio.');
    breakEven = {
      revenue: fromCents(receita), cmv: fromCents(cmv), variable: fromCents(variaveis), fixed: fromCents(fixas),
      contribution: fromCents(mc), contribution_pct: mcPct === null ? null : Math.round(mcPct * 10000) / 100,
      break_even_revenue: pe === null ? null : fromCents(pe),
      break_even_daily: pe === null ? null : fromCents(Math.round(pe / nDays)),
      shortfall: pe === null || receita >= pe ? null : fromCents(pe - receita),
      safety_margin_pct: pe === null || receita <= 0 ? null : Math.round(((receita - pe) / receita) * 10000) / 100,
      result: fromCents(v('resultado')),
      basis: 'Fixas = pessoal, ocupação, administrativas e manutenção. Variáveis = CMV, taxas de cartão/meios, despesas comerciais e impostos. Ponto de equilíbrio = despesas fixas ÷ margem de contribuição (%).',
      caveats,
    };
  }

  const caveats: string[] = [];
  const noCost = products.filter((p) => p.without_cost).length;
  if (noCost) caveats.push(`${noCost} produto(s) vendido(s) sem custo na baixa de estoque e sem custo médio cadastrado: margem desses itens não calculada e lucro total superestimado.`);
  const est = products.filter((p) => p.estimated_qty);
  if (est.length) caveats.push(`${est.length} produto(s) com unidades vendidas sem custo gravado na baixa (ex.: venda feita sem saldo em estoque): o custo dessas unidades foi estimado pelo custo médio atual do produto (marcado com *).`);
  if (returns.length) caveats.push(`${returns.length} produto(s) devolvido(s) em trocas no período: descontados da receita, da quantidade e do custo.`);
  if (salesCount.pend) caveats.push(`${salesCount.pend} venda(s) com baixa de estoque pendente no período: o custo delas ainda não está registrado.`);
  if (stockWithoutCost) caveats.push(`${stockWithoutCost} produto(s) com saldo em estoque sem custo médio: valor em estoque e giro subestimados.`);

  return {
    period: { from, to, days: nDays }, idle_days: idleDays,
    summary: {
      sales: salesCount.n, revenue: fromCents(totRevenue), cmv: fromCents(totCmv), profit: fromCents(totProfit), margin_pct: pct(totProfit, totRevenue),
      stock_value: fromCents(stockValue), idle_value: fromCents(idleValue), idle_count: idle.length,
      turnover: stockValue > 0 ? Math.round((totCmv / stockValue) * 100) / 100 : null,
    },
    products, categories, channels, turnover, idle, breakEven, caveats,
    basis: 'Receita = valor líquido dos itens vendidos (sem frete/outras despesas). Custo = custo médio gravado na baixa de estoque de cada venda. Estoque e valor parado pelo custo médio atual.',
  };
}
