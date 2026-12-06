import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { api, errorMessage, qs } from '../lib/api';
import { firstDayOfMonthYMD, formatDate, formatDateTime, formatMoney, formatQty, todayYMD } from '../lib/format';
import { Alert, Field, PageHeader, Spinner } from '../components/ui';

/** Rentabilidade (Fase 7): somente dados reais — margem pelo custo gravado na baixa de cada venda. */
interface Row { productId?: string | null; code?: string | null; name?: string; category?: string | null; channel?: string; qty: string; revenue: string; cmv: string; profit: string; margin_pct: number | null; profit_share_pct: number | null; without_cost: boolean; estimated_qty: string | null; estimated_cost: string | null; current_avg_cost?: string | null; current_sale_price?: string | null; current_margin_pct?: number | null }
interface Turn { productId: string; code: string; name: string; category: string | null; unit: string; stock_qty: string; stock_value: string | null; qty_sold: string; cmv: string; turnover: number | null; coverage_days: number | null }
interface Idle { productId: string; code: string; name: string; category: string | null; unit: string; stock_qty: string; stock_value: string | null; last_sale_at: string | null; last_entry_at: string | null; days_idle: number | null; never_sold: boolean }
interface BreakEven { revenue: string; cmv: string; variable: string; fixed: string; contribution: string; contribution_pct: number | null; break_even_revenue: string | null; break_even_daily: string | null; shortfall: string | null; safety_margin_pct: number | null; result: string; basis: string; caveats: string[] }
interface Data {
  period: { from: string; to: string; days: number }; idle_days: number;
  summary: { sales: number; revenue: string; cmv: string; profit: string; margin_pct: number | null; stock_value: string; idle_value: string; idle_count: number; turnover: number | null };
  products: Row[]; categories: Row[]; channels: Row[]; turnover: Turn[]; idle: Idle[]; breakEven: BreakEven | null; caveats: string[]; basis: string;
}

const pctFmt = (v: number | null | undefined) => (v == null ? '—' : `${v.toFixed(1).replace('.', ',')}%`);
const TABS = [['produtos', 'Margem por produto'], ['categorias', 'Por categoria'], ['canais', 'Por canal'], ['giro', 'Giro de estoque'], ['parado', 'Valor parado'], ['equilibrio', 'Ponto de equilíbrio']] as const;
type Tab = (typeof TABS)[number][0];

function addDaysYMD(ymd: string, n: number) { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function lastMonth() { const first = firstDayOfMonthYMD(); const end = addDaysYMD(first, -1); return { from: `${end.slice(0, 8)}01`, to: end }; }

function Card({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: string; tone?: 'good' | 'bad' }) {
  return (
    <div className="card p-4">
      <div className="text-xs uppercase tracking-wide text-slate-500">{label}</div>
      <div className={clsx('mt-1 text-2xl font-bold tabular-nums', tone === 'good' ? 'text-emerald-700' : tone === 'bad' ? 'text-red-600' : 'text-ink-900')}>{value}</div>
      {hint && <div className="mt-1 text-xs text-slate-500">{hint}</div>}
    </div>
  );
}

function MarginBar({ v }: { v: number | null }) {
  if (v == null) return <span className="text-xs text-amber-700">sem custo</span>;
  const w = Math.max(0, Math.min(100, v));
  return (
    <div className="flex items-center justify-end gap-2">
      <div className="hidden h-2 w-20 overflow-hidden rounded bg-slate-100 sm:block"><div className={clsx('h-2', v < 0 ? 'bg-red-500' : v < 20 ? 'bg-amber-400' : 'bg-emerald-500')} style={{ width: `${v < 0 ? 100 : w}%` }} /></div>
      <span className={clsx('w-14 text-right tabular-nums', v < 0 ? 'text-red-600' : v < 20 ? 'text-amber-700' : 'text-emerald-700')}>{pctFmt(v)}</span>
    </div>
  );
}

function MarginTable({ rows, label, empty, showNow }: { rows: Row[]; label: (r: Row) => ReactNode; empty: string; showNow?: boolean }) {
  if (!rows.length) return <div className="card p-6 text-center text-sm text-slate-500">{empty}</div>;
  const tot = rows.reduce((s, r) => ({ revenue: s.revenue + Number(r.revenue), cmv: s.cmv + Number(r.cmv) }), { revenue: 0, cmv: 0 });
  return (
    <div className="card overflow-x-auto">
      <table className="min-w-full text-sm">
        <thead className="bg-slate-50 text-xs uppercase text-slate-500">
          <tr><th className="px-3 py-2 text-left">Item</th><th className="px-3 text-right">Qtd.</th><th className="px-3 text-right">Receita</th><th className="px-3 text-right">Custo (CMV)</th><th className="px-3 text-right">Lucro bruto</th><th className="px-3 text-right">Margem nas vendas</th><th className="px-3 text-right">% do lucro</th>{showNow && <th className="px-3 text-right" title="Preço de venda e custo médio atuais do cadastro — o mesmo cálculo da lista de Produtos">Margem hoje (cadastro)</th>}</tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map((r, i) => (
            <tr key={i} className={clsx(r.without_cost && 'bg-amber-50/60')}>
              <td className="px-3 py-2">{label(r)}</td>
              <td className="px-3 text-right tabular-nums">{formatQty(r.qty)}</td>
              <td className="px-3 text-right tabular-nums">{formatMoney(r.revenue)}</td>
              <td className="px-3 text-right tabular-nums">
                {r.without_cost ? <span className="text-amber-700" title="Vendido sem custo na baixa e sem custo médio cadastrado">{formatMoney(r.cmv)}*</span>
                  : r.estimated_qty ? <span className="text-amber-700" title={`${formatQty(r.estimated_qty)} un. vendida(s) sem custo na baixa: ${formatMoney(r.estimated_cost!)} estimados pelo custo médio atual`}>{formatMoney(r.cmv)}*<div className="text-[10px] leading-tight">{formatQty(r.estimated_qty)} un. estimada(s)</div></span>
                  : formatMoney(r.cmv)}
              </td>
              <td className={clsx('px-3 text-right font-medium tabular-nums', Number(r.profit) < 0 && 'text-red-600')}>{formatMoney(r.profit)}</td>
              <td className="px-3"><MarginBar v={r.margin_pct} /></td>
              <td className="px-3 text-right tabular-nums text-slate-500">{pctFmt(r.profit_share_pct)}</td>
              {showNow && (
                <td className="px-3 text-right text-xs tabular-nums text-slate-600">
                  {r.current_margin_pct == null ? '—' : <><div className={clsx('text-sm', r.current_margin_pct < 0 ? 'text-red-600' : '')}>{pctFmt(r.current_margin_pct)}</div>
                    <div className="text-slate-400">{formatMoney(r.current_sale_price!)} · custo {formatMoney(r.current_avg_cost!)}</div></>}
                </td>
              )}
            </tr>
          ))}
        </tbody>
        <tfoot className="border-t-2 border-slate-200 font-semibold">
          <tr><td className="px-3 py-2">Total</td><td /><td className="px-3 text-right tabular-nums">{formatMoney(tot.revenue)}</td><td className="px-3 text-right tabular-nums">{formatMoney(tot.cmv)}</td>
            <td className="px-3 text-right tabular-nums">{formatMoney(tot.revenue - tot.cmv)}</td><td className="px-3"><MarginBar v={tot.revenue > 0 ? ((tot.revenue - tot.cmv) / tot.revenue) * 100 : null} /></td><td />{showNow && <td />}</tr>
        </tfoot>
      </table>
    </div>
  );
}

function productLabel(r: { name?: string; code?: string | null; category?: string | null }) {
  return <div><div className="font-medium text-ink-900">{r.name}</div><div className="text-xs text-slate-500">{[r.code, r.category].filter(Boolean).join(' · ')}</div></div>;
}

function BreakEvenView({ b, days }: { b: BreakEven; days: number }) {
  const line = (label: string, v: string, sign = '', strong = false) => (
    <tr className={clsx(strong && 'font-semibold')}><td className="px-3 py-1.5">{label}</td><td className="px-3 text-right tabular-nums">{sign}{formatMoney(v)}</td></tr>
  );
  const ok = b.break_even_revenue != null;
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <Card label="Faturamento de equilíbrio" value={ok ? formatMoney(b.break_even_revenue!) : '—'} hint={ok ? `≈ ${formatMoney(b.break_even_daily!)} por dia (${days} dias)` : 'Sem margem de contribuição positiva'} />
        <Card label="Margem de contribuição" value={pctFmt(b.contribution_pct)} hint="Quanto sobra de cada R$ 1 vendido para pagar as despesas fixas" />
        {b.shortfall
          ? <Card label="Falta para o equilíbrio" value={formatMoney(b.shortfall)} tone="bad" hint="Faturamento abaixo do ponto de equilíbrio no período" />
          : <Card label="Margem de segurança" value={pctFmt(b.safety_margin_pct)} tone={b.safety_margin_pct == null ? undefined : 'good'} hint={b.safety_margin_pct == null ? undefined : 'Quanto as vendas podem cair até o prejuízo'} />}
      </div>
      <div className="card overflow-x-auto">
        <table className="min-w-full text-sm">
          <tbody className="divide-y divide-slate-100">
            {line('Receita líquida', b.revenue, '', true)}
            {line('(−) Custo das mercadorias vendidas', b.cmv, '− ')}
            {line('(−) Despesas variáveis (taxas de cartão, comerciais, impostos)', b.variable, '− ')}
            {line('= Margem de contribuição', b.contribution, '', true)}
            {line('(−) Despesas fixas (pessoal, ocupação, administrativas, manutenção)', b.fixed, '− ')}
            {line('Resultado do período (DRE)', b.result, '', true)}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-500">{b.basis} Fonte: DRE gerencial do mesmo período (<Link to="/relatorios/dre" className="underline">ver DRE</Link>).</p>
      {b.caveats.length > 0 && <Alert kind="warning"><ul className="list-disc pl-4">{b.caveats.map((c) => <li key={c}>{c}</li>)}</ul></Alert>}
    </div>
  );
}

export function ProfitabilityPage() {
  const [from, setFrom] = useState(firstDayOfMonthYMD());
  const [to, setTo] = useState(todayYMD());
  const [idleDays, setIdleDays] = useState(60);
  const [tab, setTab] = useState<Tab>('produtos');
  const q = useQuery({ queryKey: ['profitability', from, to, idleDays], queryFn: () => api.get<Data>(`/profitability${qs({ from, to, idleDays })}`) });
  const d = q.data;
  const preset = (f: string, t: string) => { setFrom(f); setTo(t); };
  return (
    <div className="space-y-5">
      <PageHeader title="Rentabilidade" subtitle="Margens, giro, valor parado em estoque e ponto de equilíbrio — calculados com os dados reais do sistema." />
      <div className="card flex flex-wrap items-end gap-3 p-4">
        <Field label="De"><input type="date" className="input" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="Até"><input type="date" className="input" value={to} min={from} max={todayYMD()} onChange={(e) => setTo(e.target.value)} /></Field>
        <div className="flex flex-wrap gap-2 pb-0.5">
          <button className="btn-secondary py-1.5 text-xs" onClick={() => preset(firstDayOfMonthYMD(), todayYMD())}>Este mês</button>
          <button className="btn-secondary py-1.5 text-xs" onClick={() => { const m = lastMonth(); preset(m.from, m.to); }}>Mês passado</button>
          <button className="btn-secondary py-1.5 text-xs" onClick={() => preset(addDaysYMD(todayYMD(), -29), todayYMD())}>Últimos 30 dias</button>
          <button className="btn-secondary py-1.5 text-xs" onClick={() => preset(addDaysYMD(todayYMD(), -89), todayYMD())}>Últimos 90 dias</button>
        </div>
      </div>
      {q.isLoading && <Spinner />}
      {q.error && <Alert>{errorMessage(q.error)}</Alert>}
      {d && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Card label="Receita de mercadorias" value={formatMoney(d.summary.revenue)} hint={`${d.summary.sales} venda(s) de ${formatDate(d.period.from)} a ${formatDate(d.period.to)}`} />
            <Card label="Lucro bruto" value={formatMoney(d.summary.profit)} tone={Number(d.summary.profit) >= 0 ? 'good' : 'bad'} hint={`Custo das mercadorias: ${formatMoney(d.summary.cmv)}`} />
            <Card label="Margem bruta" value={pctFmt(d.summary.margin_pct)} tone={d.summary.margin_pct == null ? undefined : d.summary.margin_pct >= 0 ? 'good' : 'bad'} hint="Lucro bruto ÷ receita" />
            <Card label="Valor em estoque (custo)" value={formatMoney(d.summary.stock_value)} hint={d.summary.turnover == null ? 'Giro: —' : `Giro no período: ${d.summary.turnover.toFixed(2).replace('.', ',')}×`} />
          </div>
          {Number(d.summary.idle_value) > 0 && (
            <button className="w-full text-left" onClick={() => setTab('parado')}>
              <Alert kind="warning"><b>{formatMoney(d.summary.idle_value)}</b> parados em estoque: {d.summary.idle_count} produto(s) sem venda há {d.idle_days} dias ou mais. Ver lista →</Alert>
            </button>
          )}
          {d.caveats.length > 0 && <Alert kind="info"><ul className="list-disc pl-4">{d.caveats.map((c) => <li key={c}>{c}</li>)}</ul></Alert>}

          <div className="flex flex-wrap gap-1 border-b border-slate-200">
            {TABS.map(([k, label]) => (
              <button key={k} onClick={() => setTab(k)} className={clsx('-mb-px border-b-2 px-3 py-2 text-sm', tab === k ? 'border-brand-600 font-semibold text-brand-700' : 'border-transparent text-slate-500 hover:text-ink-900')}>{label}</button>
            ))}
          </div>

          {tab === 'produtos' && (
            <div className="space-y-2">
              <p className="text-xs text-slate-500"><b>Margem nas vendas</b> = pelo preço cobrado e pelo custo gravado no dia de cada venda (não muda se você alterar o produto depois). <b>Margem hoje</b> = preço e custo médio atuais do cadastro, igual à lista de Produtos. Diferença entre as duas = preço ou custo mudou, desconto dado ou entrada com custo diferente.</p>
              <MarginTable rows={d.products} label={productLabel} empty="Nenhuma venda no período." showNow />
            </div>
          )}
          {tab === 'categorias' && <MarginTable rows={d.categories} label={(r) => <span className="font-medium">{r.category}</span>} empty="Nenhuma venda no período." />}
          {tab === 'canais' && <MarginTable rows={d.channels} label={(r) => <span className="font-medium">{r.channel}</span>} empty="Nenhuma venda no período." />}

          {tab === 'giro' && (
            d.turnover.length ? (
              <div className="space-y-2">
                <p className="text-xs text-slate-500"><b>Giro</b> = custo do que foi vendido no período ÷ valor em estoque hoje (quantas vezes o estoque “girou”). <b>Cobertura</b> = quantos dias o estoque atual dura no ritmo de vendas do período. Ordenado do maior para o menor tempo de cobertura.</p>
                <div className="card overflow-x-auto">
                  <table className="min-w-full text-sm">
                    <thead className="bg-slate-50 text-xs uppercase text-slate-500"><tr><th className="px-3 py-2 text-left">Produto</th><th className="px-3 text-right">Estoque</th><th className="px-3 text-right">Valor (custo)</th><th className="px-3 text-right">Vendido no período</th><th className="px-3 text-right">Giro</th><th className="px-3 text-right">Cobertura</th></tr></thead>
                    <tbody className="divide-y divide-slate-100">
                      {d.turnover.map((t) => (
                        <tr key={t.productId}>
                          <td className="px-3 py-2">{productLabel(t)}</td>
                          <td className="px-3 text-right tabular-nums">{formatQty(t.stock_qty, t.unit)}</td>
                          <td className="px-3 text-right tabular-nums">{t.stock_value == null ? <span className="text-amber-700">sem custo</span> : formatMoney(t.stock_value)}</td>
                          <td className="px-3 text-right tabular-nums">{formatQty(t.qty_sold, t.unit)}</td>
                          <td className="px-3 text-right tabular-nums">{t.turnover == null ? '—' : `${t.turnover.toFixed(2).replace('.', ',')}×`}</td>
                          <td className={clsx('px-3 text-right tabular-nums', t.coverage_days == null ? 'text-red-600' : t.coverage_days > 90 ? 'text-amber-700' : '')}>{t.coverage_days == null ? 'sem venda' : `${t.coverage_days} dia(s)`}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : <div className="card p-6 text-center text-sm text-slate-500">Nenhum produto com saldo em estoque.</div>
          )}

          {tab === 'parado' && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                Considerar parado o produto sem venda há
                <select className="input w-auto py-1" value={idleDays} onChange={(e) => setIdleDays(Number(e.target.value))}>
                  {[15, 30, 60, 90, 180].map((n) => <option key={n} value={n}>{n} dias</option>)}
                </select>
                ou mais (nunca vendido: conta desde a última entrada).
              </div>
              {d.idle.length ? (
                <div className="card overflow-x-auto">
                  <table className="min-w-full text-sm">
                    <thead className="bg-slate-50 text-xs uppercase text-slate-500"><tr><th className="px-3 py-2 text-left">Produto</th><th className="px-3 text-right">Estoque</th><th className="px-3 text-right">Valor parado (custo)</th><th className="px-3 text-left">Última venda</th><th className="px-3 text-right">Dias parado</th></tr></thead>
                    <tbody className="divide-y divide-slate-100">
                      {d.idle.map((x) => (
                        <tr key={x.productId}>
                          <td className="px-3 py-2">{productLabel(x)}</td>
                          <td className="px-3 text-right tabular-nums">{formatQty(x.stock_qty, x.unit)}</td>
                          <td className="px-3 text-right font-medium tabular-nums">{x.stock_value == null ? <span className="text-amber-700">sem custo</span> : formatMoney(x.stock_value)}</td>
                          <td className="px-3">{x.last_sale_at ? formatDateTime(x.last_sale_at) : <span className="text-slate-500">nunca vendido{x.last_entry_at ? ` · entrada ${formatDateTime(x.last_entry_at)}` : ''}</span>}</td>
                          <td className="px-3 text-right tabular-nums">{x.days_idle ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot className="border-t-2 border-slate-200 font-semibold"><tr><td className="px-3 py-2">Total parado</td><td /><td className="px-3 text-right tabular-nums">{formatMoney(d.summary.idle_value)}</td><td colSpan={2} /></tr></tfoot>
                  </table>
                </div>
              ) : <div className="card p-6 text-center text-sm text-slate-500">Nenhum produto parado há {d.idle_days} dias ou mais.</div>}
            </div>
          )}

          {tab === 'equilibrio' && (d.breakEven ? <BreakEvenView b={d.breakEven} days={d.period.days} /> : <Alert kind="info">O ponto de equilíbrio usa dados do financeiro: requer acesso ao Financeiro.</Alert>)}

          <p className="text-xs text-slate-500">{d.basis}</p>
        </>
      )}
    </div>
  );
}
