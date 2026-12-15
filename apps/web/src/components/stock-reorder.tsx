import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Download, Printer, Settings2, ShoppingCart } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatQty } from '../lib/format';
import { Alert, Field, Spinner } from './ui';

type Status = 'falta' | 'comprar' | 'perto' | 'ok' | 'sem_minimo';
type Kind = 'picole' | 'sorvete' | 'outro';
interface Settings { picole: number; sorvete: number; nearPercent: number }
interface Row {
  product_id: string; internal_code: string; product_name: string; category: string | null; kind: Kind; unit_code: string;
  qty_per_box: string | null; stock_qty: string; min_used: string | null; min_source: 'regra' | 'cadastro' | null;
  pending_qty: string; out_30d: string; suggested_qty: string; status: Status; last_supplier_name: string | null;
}
interface Report { settings: Settings; generatedAt: string; rows: Row[]; summary: { total: number; falta: number; comprar: number; perto: number; ok: number; semMinimo: number } }

const STATUS: Record<Status, { label: string; chip: string; row: string }> = {
  falta: { label: 'Em falta', chip: 'bg-red-100 text-red-800 ring-red-300', row: 'bg-red-50' },
  comprar: { label: 'Comprar', chip: 'bg-orange-100 text-orange-800 ring-orange-300', row: 'bg-orange-50' },
  perto: { label: 'Perto do mínimo', chip: 'bg-amber-100 text-amber-800 ring-amber-300', row: 'bg-amber-50/60' },
  ok: { label: 'OK', chip: 'bg-emerald-100 text-emerald-800 ring-emerald-300', row: '' },
  sem_minimo: { label: 'Sem mínimo', chip: 'bg-slate-100 text-slate-700 ring-slate-300', row: '' },
};
const KIND: Record<Kind, string> = { picole: 'Picolé', sorvete: 'Sorvete', outro: 'Outros' };

function SettingsForm({ s, onDone }: { s: Settings; onDone: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ picole: String(s.picole), sorvete: String(s.sorvete), nearPercent: String(s.nearPercent) });
  const m = useMutation({
    mutationFn: () => api.put('/stock/reorder/settings', { picole: Number(f.picole), sorvete: Number(f.sorvete), nearPercent: Number(f.nearPercent) }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['stock-reorder'] }); onDone(); },
  });
  return (
    <form className="card mb-4 space-y-3 p-4 print:hidden" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Picolé: comprar abaixo de (un.)"><input className="input" inputMode="numeric" value={f.picole} onChange={(e) => setF({ ...f, picole: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Sorvete: comprar abaixo de (un.)"><input className="input" inputMode="numeric" value={f.sorvete} onChange={(e) => setF({ ...f, sorvete: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="“Perto do mínimo” = até X% acima"><input className="input" inputMode="numeric" value={f.nearPercent} onChange={(e) => setF({ ...f, nearPercent: e.target.value.replace(/\D/g, '') })} /></Field>
      </div>
      <p className="text-xs text-slate-500">Se o produto tiver um estoque mínimo próprio maior no cadastro, vale o maior. Produtos que não são picolé nem sorvete usam só o mínimo do cadastro.</p>
      <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={onDone}>Cancelar</button><button className="btn-primary" disabled={m.isPending || !f.picole || !f.sorvete || !f.nearPercent}>Salvar regra</button></div>
    </form>
  );
}

export function StockReorderTab() {
  const { can } = useAuth();
  const q = useQuery({ queryKey: ['stock-reorder'], queryFn: () => api.get<Report>('/stock/reorder') });
  const [filter, setFilter] = useState<Status | 'alerta' | 'todos'>('alerta');
  const [kind, setKind] = useState<Kind | 'todos'>('todos');
  const [edit, setEdit] = useState(false);
  const [dl, setDl] = useState('');
  if (q.isLoading) return <Spinner />;
  if (q.error || !q.data) return <Alert>{errorMessage(q.error)}</Alert>;
  const r = q.data;
  const rows = r.rows.filter((x) => (filter === 'todos' ? true : filter === 'alerta' ? ['falta', 'comprar', 'perto'].includes(x.status) : x.status === filter) && (kind === 'todos' || x.kind === kind));
  const alertCount = r.summary.falta + r.summary.comprar + r.summary.perto;
  const download = async () => {
    setDl('');
    const res = await fetch('/api/stock/reorder/xlsx', { credentials: 'same-origin' });
    if (!res.ok) { setDl('Não foi possível gerar a planilha.'); return; }
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a'); a.href = url; a.download = `reposicao-estoque-${r.generatedAt.slice(0, 10)}.xlsx`; a.click();
    URL.revokeObjectURL(url);
  };
  const chip = (k: typeof filter, label: string, n: number, cls: string) => (
    <button key={k} onClick={() => setFilter(k)} className={clsx('rounded-full px-3 py-1 text-sm font-medium ring-1', cls, filter === k ? 'ring-2 ring-offset-1' : 'opacity-80 hover:opacity-100')}>{label} <b>{n}</b></button>
  );
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Relatório de reposição (inventário de todos os produtos)</h2>
          <p className="text-sm text-slate-500">
            Estoque = soma de todos os freezers e depósitos. Alerta de compra: picolé abaixo de <b>{r.settings.picole}</b> un., sorvete abaixo de <b>{r.settings.sorvete}</b> un.; “perto” = até {r.settings.nearPercent}% acima do mínimo.
            Gerado em {new Date(r.generatedAt).toLocaleString('pt-BR')}.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 print:hidden">
          {(can('stock.adjust') || can('products.manage')) && <button className="btn-secondary" onClick={() => setEdit((v) => !v)}><Settings2 className="h-4 w-4" /> Regra de alerta</button>}
          <button className="btn-secondary" onClick={() => void download()}><Download className="h-4 w-4" /> Baixar Excel</button>
          <button className="btn-secondary" onClick={() => window.print()}><Printer className="h-4 w-4" /> Imprimir</button>
          {can('purchases.manage') && <Link to="/compras?aba=sugestao" className="btn-primary"><ShoppingCart className="h-4 w-4" /> Criar pedido de compra</Link>}
        </div>
      </div>
      {dl && <div className="mb-3"><Alert>{dl}</Alert></div>}
      {edit && <SettingsForm s={r.settings} onDone={() => setEdit(false)} />}
      {alertCount > 0 && (
        <div className="mb-3 flex items-center gap-2 rounded-lg border border-orange-300 bg-orange-50 px-3 py-2 text-sm text-orange-900">
          <AlertTriangle className="h-4 w-4 shrink-0" /> {r.summary.falta} em falta, {r.summary.comprar} abaixo do mínimo e {r.summary.perto} perto do mínimo. A sugestão já desconta o que está em pedido de compra aberto e arredonda para caixa fechada.
        </div>
      )}
      <div className="mb-3 flex flex-wrap gap-2 print:hidden">
        {chip('alerta', 'Precisa de atenção', alertCount, 'bg-orange-50 text-orange-900 ring-orange-300')}
        {chip('falta', STATUS.falta.label, r.summary.falta, STATUS.falta.chip)}
        {chip('comprar', STATUS.comprar.label, r.summary.comprar, STATUS.comprar.chip)}
        {chip('perto', STATUS.perto.label, r.summary.perto, STATUS.perto.chip)}
        {chip('ok', STATUS.ok.label, r.summary.ok, STATUS.ok.chip)}
        {chip('sem_minimo', STATUS.sem_minimo.label, r.summary.semMinimo, STATUS.sem_minimo.chip)}
        {chip('todos', 'Todos', r.summary.total, 'bg-white text-slate-700 ring-slate-300')}
        <select className="input ml-auto w-auto py-1" value={kind} onChange={(e) => setKind(e.target.value as Kind | 'todos')} aria-label="Tipo">
          <option value="todos">Todos os tipos</option><option value="picole">Picolés</option><option value="sorvete">Sorvetes</option><option value="outro">Outros</option>
        </select>
      </div>
      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr>
            <th className="th">Situação</th><th className="th">Tipo</th><th className="th">Código</th><th className="th">Produto</th>
            <th className="th text-right">Estoque</th><th className="th text-right">Mínimo</th><th className="th text-right">Já pedido</th>
            <th className="th text-right">Saídas 30 d</th><th className="th text-right">Sugestão</th><th className="th">Último fornecedor</th>
          </tr></thead>
          <tbody>
            {rows.length === 0 && <tr><td className="td text-center text-slate-500" colSpan={10}>Nenhum produto nesta situação.</td></tr>}
            {rows.map((x) => (
              <tr key={x.product_id} className={STATUS[x.status].row}>
                <td className="td"><span className={clsx('whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1', STATUS[x.status].chip)}>{STATUS[x.status].label}</span></td>
                <td className="td">{KIND[x.kind]}</td>
                <td className="td font-mono text-xs">{x.internal_code}</td>
                <td className="td">{x.product_name}{x.category && <div className="text-xs text-slate-500">{x.category}</div>}</td>
                <td className={clsx('td text-right font-semibold', Number(x.stock_qty) <= 0 && 'text-red-700')}>{formatQty(x.stock_qty)} <span className="text-xs font-normal text-slate-500">{x.unit_code}</span></td>
                <td className="td text-right">{x.min_used == null ? '—' : formatQty(x.min_used)}{x.min_source && <div className="text-xs text-slate-500">{x.min_source === 'regra' ? 'regra' : 'cadastro'}</div>}</td>
                <td className="td text-right">{Number(x.pending_qty) > 0 ? formatQty(x.pending_qty) : '—'}</td>
                <td className="td text-right">{formatQty(x.out_30d)}</td>
                <td className="td text-right font-semibold">{Number(x.suggested_qty) > 0 ? formatQty(x.suggested_qty) : '—'}{Number(x.suggested_qty) > 0 && x.qty_per_box && Number(x.qty_per_box) > 1 && <div className="text-xs font-normal text-slate-500">{Math.round(Number(x.suggested_qty) / Number(x.qty_per_box))} cx de {formatQty(x.qty_per_box)}</div>}</td>
                <td className="td">{x.last_supplier_name ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
