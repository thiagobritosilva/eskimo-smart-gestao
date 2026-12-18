import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ArrowDown, ArrowUp, Download, Search } from 'lucide-react';
import clsx from 'clsx';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDate, formatMoney } from '../lib/format';
import { Alert, PageHeader, Spinner } from '../components/ui';

/** Análise de vendas — mês a mês: produtos que mais/menos saem, dias da semana, horários, lucro por produto. */

interface Product {
  key: string; productId: string | null; code: string; name: string; category: string | null; linked: boolean;
  qty: string; revenue: string; sales: number; share: number | null; avgPrice: string | null;
  cost?: string | null; unitCost?: string | null; profit?: string | null; unitProfit?: string | null; margin?: number | null; costSource?: string | null;
}
interface Analysis {
  period: { from: string; to: string; days: number };
  totals: { revenue: string; sales: number; ticket: string | null; items: string; daysWithSales: number; avgPerDay: string; cancelled: number; cancelledAmount: string;
    historicalSales: number; profit?: string | null; profitRevenueBase?: string; profitCoverage?: number | null };
  previous: { from: string; to: string; revenue: string; sales: number; change: number | null };
  channels: { channel: string; sales: number; revenue: string }[];
  products: Product[];
  unlinked: { products: number; qty: string; revenue: string };
  weekdays: { weekday: number; name: string; days: number; sales: number; revenue: string; avgRevenue: string; avgSales: number; share: number | null }[];
  hours: { hour: number; sales: number; revenue: string; avgSales: number; share: number | null }[];
  heatmap: { weekday: number; name: string; hours: { hour: number; sales: number; avgSales: number; revenue: string }[] }[];
  days: { date: string; weekday: string; sales: number; revenue: string; ticket: string | null }[];
  payments: { method: string; sales: number; amount: string }[];
  coverage: { reportDays: number; reportSales: number; reportAmount: string; nfceSales: number; nfceAmount: string; withoutNfceSales: number; withoutNfceAmount: string; percent: number | null } | null;
}
interface Ranking { months: string[]; products: { key: string; name: string; total: number; months: { month: string; qty: number; position: number | null }[] }[] }

const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const monthLabel = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]}/${ym.slice(2, 4)}`;
const monthLong = (ym: string) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const qtyFmt = (v: string | number) => Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
const hourLabel = (h: number) => `${String(h).padStart(2, '0')}h`;
const SRC: Record<string, [string, string]> = {
  baixa: ['baixa da venda', 'bg-emerald-100 text-emerald-800'],
  nota: ['nota de entrada', 'bg-emerald-100 text-emerald-800'],
  atual: ['custo atual', 'bg-amber-100 text-amber-800'],
  misto: ['misto', 'bg-amber-100 text-amber-800'],
  sem_custo: ['sem custo', 'bg-slate-100 text-slate-600'],
  sem_vinculo: ['sem vínculo', 'bg-red-100 text-red-700'],
};
function prevMonth() {
  const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function Kpi({ label, value, hint, tone }: { label: string; value: string; hint?: React.ReactNode; tone?: 'up' | 'down' }) {
  return (
    <div className="card p-4">
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-1 text-2xl font-bold text-ink-900">{value}</div>
      {hint && <div className={clsx('mt-1 text-xs', tone === 'up' ? 'text-emerald-700' : tone === 'down' ? 'text-red-700' : 'text-slate-500')}>{hint}</div>}
    </div>
  );
}

export default function SalesAnalysisPage() {
  const { can } = useAuth();
  const [month, setMonth] = useState(prevMonth);
  const [wholesale, setWholesale] = useState(false);
  const params = `month=${month}&wholesale=${wholesale ? 1 : 0}`;
  const q = useQuery({ queryKey: ['sales-analysis', month, wholesale], queryFn: () => api.get<Analysis>(`/sales/analysis?${params}`), placeholderData: keepPreviousData });
  const rk = useQuery({ queryKey: ['sales-analysis', 'ranking', month, wholesale], queryFn: () => api.get<Ranking>(`/sales/analysis/ranking?${params}&months=6`), placeholderData: keepPreviousData });
  const [dl, setDl] = useState('');
  const download = async () => {
    setDl('');
    const res = await fetch(`/api/sales/analysis/xlsx?${params}`, { credentials: 'same-origin' });
    if (!res.ok) { setDl('Não foi possível gerar a planilha.'); return; }
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a'); a.href = url; a.download = `analise-vendas-${month}.xlsx`; a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div>
      <PageHeader
        title="Análise de vendas"
        subtitle="Mês a mês: o que mais sai, os dias e horários de mais movimento e o lucro de cada produto — calculados com as vendas gravadas no sistema."
        actions={(
          <div className="flex flex-wrap items-center gap-2">
            <input type="month" className="input w-44" value={month} max={new Date().toISOString().slice(0, 7)} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Mês" />
            <button className="btn-secondary" onClick={() => void download()}><Download className="h-4 w-4" /> Baixar Excel</button>
          </div>
        )}
      />
      <label className="mb-4 flex items-center gap-2 text-sm text-slate-600">
        <input type="checkbox" checked={wholesale} onChange={(e) => setWholesale(e.target.checked)} /> Incluir vendas a clientes (atacado) — fora disso, só as vendas da loja
      </label>
      {dl && <Alert>{dl}</Alert>}
      {q.isLoading || !q.data ? <Spinner /> : q.data.totals.sales === 0 ? (
        <div className="card p-8 text-center text-sm text-slate-500">
          Nenhuma venda em {monthLong(month)}.{can('pdv.manage') && <> Importe os XML das NFC-e do mês (pode ser o .zip mandado ao contador) em <Link className="underline" to="/pdv?aba=importar">PDV Connector › Importar NFC-e</Link>.</>}
        </div>
      ) : <Body a={q.data} ranking={rk.data} month={month} canLink={can('pdv.manage')} />}
    </div>
  );
}

function Body({ a, ranking, month, canLink }: { a: Analysis; ranking?: Ranking; month: string; canLink: boolean }) {
  const showCost = a.totals.profit !== undefined;
  const t = a.totals;
  const prevLabel = monthLabel(a.previous.from.slice(0, 7));
  const maxHour = Math.max(...a.hours.map((h) => h.avgSales), 0);
  const peak = a.hours.filter((h) => maxHour > 0 && h.avgSales >= maxHour * 0.6).map((h) => h.hour);
  const quiet = a.hours.filter((h) => h.sales > 0 && maxHour > 0 && h.avgSales < maxHour * 0.25).map((h) => h.hour);
  const range = (hs: number[]) => {
    const out: string[] = []; let start = hs[0];
    for (let i = 0; i < hs.length; i++) if (hs[i + 1] !== hs[i]! + 1) { out.push(`${hourLabel(start!)}–${hourLabel(hs[i]! + 1)}`); start = hs[i + 1]; }
    return out.join(', ');
  };
  const peakShare = a.hours.filter((h) => peak.includes(h.hour)).reduce((s, h) => s + (h.share ?? 0), 0);
  const wdSorted = [...a.weekdays].sort((x, y) => Number(y.avgRevenue) - Number(x.avgRevenue));
  const daysSorted = a.days.filter((d) => d.sales > 0).sort((x, y) => Number(y.revenue) - Number(x.revenue));
  const top10 = a.products.slice(0, 10).map((p) => ({ name: p.name.replace(/^PICOLE /i, ''), qty: Number(p.qty) }));

  return (
    <div className="space-y-5">
      {a.coverage && (a.coverage.percent ?? 100) < 99 && (
        <Alert kind="warning">
          <b>Atenção — vendas sem NFC-e correspondente.</b> No relatório do caixa deste mês há {a.coverage.reportSales} vendas ({formatMoney(a.coverage.reportAmount)});
          as NFC-e somam {a.coverage.nfceSales} vendas ({formatMoney(a.coverage.nfceAmount)}) — <b>{a.coverage.percent?.toLocaleString('pt-BR')}%</b> do valor.
          Ficaram <b>{a.coverage.withoutNfceSales} vendas / {formatMoney(a.coverage.withoutNfceAmount)}</b> sem nota fiscal correspondente.
          Esta análise usa as vendas com nota (itens, horário e valores); o faturamento do Financeiro continua sendo o do relatório do caixa.
        </Alert>
      )}
      {a.unlinked.products > 0 && (
        <Alert kind="warning">
          {a.unlinked.products} produto(s) vendidos ({qtyFmt(a.unlinked.qty)} un., {formatMoney(a.unlinked.revenue)}) ainda <b>não estão ligados ao cadastro</b>: aparecem
          pelo nome da nota, mas sem custo nem lucro. {canLink ? <>Ligue os códigos em <Link className="underline" to="/pdv?aba=pendencias">PDV Connector › Pendências</Link> — o lucro aparece na hora, inclusive para os meses já importados.</> : 'Peça ao responsável pelo PDV para ligar os códigos.'}
        </Alert>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        <Kpi label="Faturamento" value={formatMoney(t.revenue)} tone={a.previous.change == null ? undefined : a.previous.change >= 0 ? 'up' : 'down'}
          hint={a.previous.change == null ? `sem vendas em ${prevLabel} para comparar` : <>{a.previous.change >= 0 ? <ArrowUp className="inline h-3 w-3" /> : <ArrowDown className="inline h-3 w-3" />} {Math.abs(a.previous.change).toLocaleString('pt-BR')}% sobre {prevLabel}</>} />
        <Kpi label="Vendas" value={t.sales.toLocaleString('pt-BR')} hint={`${t.cancelled} cancelada(s)${t.cancelled ? ` · ${formatMoney(t.cancelledAmount)}` : ''}`} />
        <Kpi label="Ticket médio" value={t.ticket ? formatMoney(t.ticket) : '—'} />
        <Kpi label="Itens vendidos" value={qtyFmt(t.items)} hint={t.sales ? `${(Number(t.items) / t.sales).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} por venda` : undefined} />
        <Kpi label="Média por dia" value={formatMoney(t.avgPerDay)} hint={`${t.daysWithSales} de ${a.period.days} dias com venda`} />
        {showCost
          ? <Kpi label="Lucro bruto" value={t.profit ? formatMoney(t.profit) : '—'} hint={t.profit ? `sobre ${t.profitCoverage?.toLocaleString('pt-BR')}% do faturamento (produtos com custo)` : 'ligue os produtos ao cadastro para calcular'} />
          : <Kpi label="Canais" value={String(a.channels.length)} hint={a.channels.map((c) => c.channel).join(', ')} />}
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <section className="card p-4">
          <h2 className="mb-2 font-semibold text-ink-900">Os 10 que mais saíram (unidades)</h2>
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={top10} layout="vertical" margin={{ left: 10, right: 20 }}>
              <CartesianGrid strokeDasharray="3 3" horizontal={false} />
              <XAxis type="number" fontSize={11} />
              <YAxis type="category" dataKey="name" width={170} fontSize={11} interval={0} />
              <Tooltip formatter={(v: number) => [`${qtyFmt(v)} un.`, 'Vendidos']} />
              <Bar dataKey="qty" fill="#b60000" radius={[0, 4, 4, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </section>
        <section className="card p-4">
          <h2 className="mb-1 font-semibold text-ink-900">Dias da semana (média por dia)</h2>
          <p className="mb-2 text-xs text-slate-500">Melhor: <b>{wdSorted[0]?.name}</b> ({formatMoney(wdSorted[0]?.avgRevenue ?? 0)}/dia) · pior: <b>{wdSorted[6]?.name}</b> ({formatMoney(wdSorted[6]?.avgRevenue ?? 0)}/dia). A média divide pelo número de {'"'}segundas{'"'}, {'"'}terças{'"'}… do mês.</p>
          <ResponsiveContainer width="100%" height={270}>
            <BarChart data={a.weekdays.map((w) => ({ ...w, v: Number(w.avgRevenue) }))}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="name" fontSize={11} />
              <YAxis fontSize={11} tickFormatter={(v: number) => `R$ ${Math.round(v)}`} width={70} />
              <Tooltip formatter={(v: number, _n, p) => [`${formatMoney(v)} por dia · ${(p.payload as { avgSales: number }).avgSales.toLocaleString('pt-BR')} vendas/dia`, 'Média']} />
              <Bar dataKey="v" radius={[4, 4, 0, 0]}>
                {a.weekdays.map((w) => <Cell key={w.weekday} fill={w.name === wdSorted[0]?.name ? '#b60000' : w.name === wdSorted[6]?.name ? '#94a3b8' : '#f59e0b'} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </section>
      </div>

      <section className="card p-4">
        <h2 className="mb-1 font-semibold text-ink-900">Horários — média de vendas por hora</h2>
        <p className="mb-2 text-sm text-slate-600">
          {peak.length > 0 && <>Maior movimento: <b>{range(peak)}</b> ({Math.round(peakShare)}% do faturamento). </>}
          {quiet.length > 0 && <>Movimento fraco: {range(quiet)}. </>}
          Use o mapa abaixo para montar a escala: mais gente nos quadros escuros, menos nos claros.
        </p>
        <ResponsiveContainer width="100%" height={220}>
          <BarChart data={a.hours.map((h) => ({ ...h, label: hourLabel(h.hour) }))}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="label" fontSize={11} />
            <YAxis fontSize={11} width={40} />
            <Tooltip formatter={(v: number, _n, p) => [`${v.toLocaleString('pt-BR')} vendas por dia · ${formatMoney((p.payload as { revenue: string }).revenue)} no mês`, 'Média']} />
            <Bar dataKey="avgSales" radius={[4, 4, 0, 0]}>
              {a.hours.map((h) => <Cell key={h.hour} fill={peak.includes(h.hour) ? '#b60000' : '#fca5a5'} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
        <Heatmap a={a} />
      </section>

      <ProductsTable a={a} showCost={showCost} />

      <div className="grid gap-5 lg:grid-cols-3">
        <section className="card p-4">
          <h2 className="mb-2 font-semibold text-ink-900">Melhores dias</h2>
          <DayList rows={daysSorted.slice(0, 5)} />
        </section>
        <section className="card p-4">
          <h2 className="mb-2 font-semibold text-ink-900">Dias mais fracos</h2>
          <DayList rows={daysSorted.slice(-5).reverse()} />
          {a.days.some((d) => d.sales === 0) && <p className="mt-2 text-xs text-slate-500">Sem venda: {a.days.filter((d) => d.sales === 0).map((d) => formatDate(d.date).slice(0, 5)).join(', ')}</p>}
        </section>
        <section className="card p-4">
          <h2 className="mb-2 font-semibold text-ink-900">Formas de pagamento</h2>
          <table className="w-full text-sm"><tbody className="divide-y divide-slate-100">
            {a.payments.map((p) => (
              <tr key={p.method}><td className="py-1.5">{p.method}</td><td className="py-1.5 text-right text-slate-500">{p.sales}</td>
                <td className="py-1.5 text-right font-medium">{formatMoney(p.amount)}</td>
                <td className="py-1.5 text-right text-xs text-slate-500">{Number(t.revenue) ? Math.round((Number(p.amount) / Number(t.revenue)) * 100) : 0}%</td></tr>
            ))}
          </tbody></table>
        </section>
      </div>

      {ranking && ranking.products.length > 0 && (
        <section className="card overflow-x-auto p-4">
          <h2 className="mb-1 font-semibold text-ink-900">Ranking mês a mês — os que mais saem</h2>
          <p className="mb-3 text-xs text-slate-500">Unidades vendidas por mês (posição no ranking do mês entre parênteses). Os meses aparecem conforme as vendas forem importadas.</p>
          <table className="min-w-full text-sm">
            <thead><tr><th className="th">Produto</th>{ranking.months.map((m) => <th key={m} className={clsx('th text-right', m === month && 'text-brand-700')}>{monthLabel(m)}</th>)}</tr></thead>
            <tbody className="divide-y divide-slate-100">
              {ranking.products.map((p) => (
                <tr key={p.key}><td className="td">{p.name}</td>
                  {p.months.map((m) => <td key={m.month} className={clsx('td text-right tabular-nums', m.month === month && 'font-semibold')}>{m.qty ? <>{qtyFmt(m.qty)} <span className="text-xs text-slate-400">({m.position}º)</span></> : <span className="text-slate-300">—</span>}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      <p className="text-xs text-slate-500">
        Base: vendas concluídas de {formatDate(a.period.from)} a {formatDate(a.period.to)} ({a.channels.map((c) => `${c.channel}: ${c.sales}`).join(' · ')}); canceladas fora.
        {t.historicalSales > 0 && <> {t.historicalSales} venda(s) importadas como antigas (sem baixa de estoque).</>}
        {showCost && <> Lucro = valor vendido − custo; custo pela baixa da venda ou, nas vendas antigas, pelo custo médio vigente na data, formado pelas notas de entrada.</>}
      </p>
    </div>
  );
}

function DayList({ rows }: { rows: Analysis['days'] }) {
  return (
    <table className="w-full text-sm"><tbody className="divide-y divide-slate-100">
      {rows.map((d) => (
        <tr key={d.date}><td className="py-1.5">{formatDate(d.date)} <span className="text-xs text-slate-500">{d.weekday}</span></td>
          <td className="py-1.5 text-right text-slate-500">{d.sales} vendas</td><td className="py-1.5 text-right font-medium">{formatMoney(d.revenue)}</td></tr>
      ))}
    </tbody></table>
  );
}

function Heatmap({ a }: { a: Analysis }) {
  const hours = a.hours.map((h) => h.hour);
  const max = Math.max(...a.heatmap.flatMap((r) => r.hours.map((c) => c.avgSales)), 0);
  return (
    <div className="mt-4 overflow-x-auto">
      <div className="mb-1 text-xs font-medium text-slate-500">Média de vendas por hora em cada dia da semana</div>
      <table className="text-xs">
        <thead><tr><th className="px-2 py-1 text-left font-medium text-slate-500" />{hours.map((h) => <th key={h} className="px-1 py-1 font-medium text-slate-500">{hourLabel(h)}</th>)}</tr></thead>
        <tbody>
          {a.heatmap.map((r) => (
            <tr key={r.weekday}>
              <td className="px-2 py-0.5 font-medium text-slate-600">{r.name}</td>
              {hours.map((h) => {
                const c = r.hours[h]!; const k = max ? c.avgSales / max : 0;
                return (
                  <td key={h} className="p-0.5">
                    <div title={`${r.name} ${hourLabel(h)}: ${c.avgSales.toLocaleString('pt-BR')} vendas em média (${c.sales} no mês, ${formatMoney(c.revenue)})`}
                      className={clsx('flex h-7 w-11 items-center justify-center rounded tabular-nums', k > 0.55 ? 'text-white' : 'text-slate-700')}
                      style={{ backgroundColor: c.sales ? `rgba(182, 0, 0, ${0.08 + k * 0.85})` : '#f8fafc' }}>
                      {c.sales ? c.avgSales.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) : ''}
                    </div>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type SortKey = 'qty' | 'revenue' | 'profit' | 'margin' | 'unitProfit';
function ProductsTable({ a, showCost }: { a: Analysis; showCost: boolean }) {
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortKey>('qty');
  const [asc, setAsc] = useState(false);
  const [all, setAll] = useState(false);
  const rows = useMemo(() => {
    const s = search.trim().toLowerCase();
    const val = (p: Product) => (sort === 'qty' ? Number(p.qty) : sort === 'revenue' ? Number(p.revenue) : sort === 'margin' ? p.margin ?? null : sort === 'unitProfit' ? (p.unitProfit == null ? null : Number(p.unitProfit)) : (p.profit == null ? null : Number(p.profit)));
    return a.products.filter((p) => !s || p.name.toLowerCase().includes(s) || p.code.toLowerCase().includes(s))
      .sort((x, y) => {
        const vx = val(x); const vy = val(y);
        if (vx == null && vy == null) return 0; if (vx == null) return 1; if (vy == null) return -1;
        return asc ? vx - vy : vy - vx;
      });
  }, [a.products, search, sort, asc]);
  const shown = all || search ? rows : rows.slice(0, 25);
  const th = (k: SortKey, label: string) => (
    <th className="th cursor-pointer select-none text-right hover:text-brand-700" onClick={() => { if (sort === k) setAsc(!asc); else { setSort(k); setAsc(false); } }}>
      {label}{sort === k && (asc ? <ArrowUp className="ml-0.5 inline h-3 w-3" /> : <ArrowDown className="ml-0.5 inline h-3 w-3" />)}
    </th>
  );
  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 p-4">
        <div>
          <h2 className="font-semibold text-ink-900">Produtos — {a.products.length} vendidos no mês</h2>
          <p className="text-xs text-slate-500">Clique no título da coluna para ordenar; clique de novo para inverter (ex.: <b>menos vendidos</b>).</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button className={clsx('rounded-full px-3 py-1 text-xs ring-1', !asc && sort === 'qty' ? 'bg-brand-50 text-brand-700 ring-brand-200' : 'ring-slate-200')} onClick={() => { setSort('qty'); setAsc(false); }}>Mais vendidos</button>
          <button className={clsx('rounded-full px-3 py-1 text-xs ring-1', asc && sort === 'qty' ? 'bg-brand-50 text-brand-700 ring-brand-200' : 'ring-slate-200')} onClick={() => { setSort('qty'); setAsc(true); }}>Menos vendidos</button>
          {showCost && <button className={clsx('rounded-full px-3 py-1 text-xs ring-1', !asc && sort === 'profit' ? 'bg-brand-50 text-brand-700 ring-brand-200' : 'ring-slate-200')} onClick={() => { setSort('profit'); setAsc(false); }}>Mais lucro</button>}
          <div className="relative"><Search className="absolute left-2 top-2.5 h-4 w-4 text-slate-400" /><input className="input w-56 pl-8" placeholder="Buscar produto…" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y divide-slate-100 text-sm">
          <thead className="bg-slate-50"><tr>
            <th className="th w-10">#</th><th className="th">Produto</th>
            {th('qty', 'Qtd')}{th('revenue', 'Vendido')}<th className="th text-right">%</th><th className="th text-right">Preço médio</th>
            {showCost && <>{<th className="th text-right">Custo un.</th>}{th('unitProfit', 'Lucro un.')}{th('profit', 'Lucro')}{th('margin', 'Margem')}<th className="th">Custo por</th></>}
          </tr></thead>
          <tbody className="divide-y divide-slate-100">
            {shown.map((p, i) => (
              <tr key={p.key} className="hover:bg-slate-50">
                <td className="td text-slate-400">{i + 1}</td>
                <td className="td"><div className="font-medium">{p.name}</div><div className="font-mono text-xs text-slate-400">{p.code}{p.category ? ` · ${p.category}` : ''}</div></td>
                <td className="td text-right tabular-nums font-semibold">{qtyFmt(p.qty)}</td>
                <td className="td text-right tabular-nums">{formatMoney(p.revenue)}</td>
                <td className="td text-right text-xs text-slate-500">{p.share?.toLocaleString('pt-BR')}%</td>
                <td className="td text-right tabular-nums">{p.avgPrice ? formatMoney(p.avgPrice) : '—'}</td>
                {showCost && <>
                  <td className="td text-right tabular-nums">{p.unitCost ? formatMoney(Number(p.unitCost).toFixed(2)) : '—'}</td>
                  <td className="td text-right tabular-nums">{p.unitProfit ? formatMoney(p.unitProfit) : '—'}</td>
                  <td className={clsx('td text-right tabular-nums font-medium', p.profit?.startsWith('-') && 'text-red-700')}>{p.profit ? formatMoney(p.profit) : '—'}</td>
                  <td className="td text-right tabular-nums">{p.margin != null ? `${p.margin.toLocaleString('pt-BR')}%` : '—'}</td>
                  <td className="td">{p.costSource && <span className={clsx('badge whitespace-nowrap', SRC[p.costSource]?.[1])}>{SRC[p.costSource]?.[0]}</span>}</td>
                </>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!all && !search && rows.length > 25 && <div className="border-t border-slate-100 p-3 text-center"><button className="text-sm text-brand-700 underline" onClick={() => setAll(true)}>Ver todos os {rows.length} produtos</button></div>}
    </section>
  );
}
