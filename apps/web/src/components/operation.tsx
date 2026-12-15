import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ChevronDown, ChevronRight, Lock, LockOpen } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage } from '../lib/api';
import { useIsOwner } from '../lib/auth';
import { formatDate, formatDateTime, formatMoney } from '../lib/format';
import { invalidateFinance } from '../lib/finance';
import { Alert, Field, Spinner } from './ui';

/**
 * Entradas e saídas da OPERAÇÃO desde a data em que a empresa foi assumida (caixa 0, dívidas 0), em blocos.
 * Sócios (aporte/retirada) ficam fora — aparecem só como informação separada.
 */

type Lst = { label: string; total: string; count: number }[];
interface Block {
  from: string; to: string; ongoing: boolean;
  entradas: string; saidas: string; resultado: string; caixaAcumulado: string; aReceber: string; aPagar: string; posicao: string;
  novasDividas: string; novasAReceber: string; aportes: string; retiradas: string; bancoPendentes: number;
  entradasPorCategoria: Lst; entradasPorForma: Lst; saidasPorCategoria: Lst;
  closure: { id: string; closedBy: string; closedAt: string; notes: string | null; diffs: { field: string; closed: string; now: string }[] } | null;
}
type Data = { configured: false; today: string } | {
  configured: true; today: string; start: string; granularity: Gran;
  totals: { entradas: string; saidas: string; resultado: string; aReceber: string; aPagar: string; posicao: string; aportes: string; retiradas: string; novasDividas: string };
  blocks: Block[]; beforeStart: { tx: number; titles: number };
};
type Gran = 'semana' | 'quinzena' | 'mes';
const FIELD: Record<string, string> = {
  entradas: 'Entradas', saidas: 'Saídas', resultado: 'Resultado do bloco', caixaAcumulado: 'Caixa gerado (acumulado)', aReceber: 'A receber',
  aPagar: 'A pagar', posicao: 'Posição da operação', novasDividas: 'Dívidas novas', aportes: 'Aportes dos sócios', retiradas: 'Retiradas dos sócios',
};
const neg = (v: string) => Number(v) < 0;

export function OperationTab() {
  const isOwner = useIsOwner();
  const [g, setG] = useState<Gran>('semana');
  const [editStart, setEditStart] = useState(false);
  const q = useQuery({ queryKey: ['fin', 'operation', g], queryFn: () => api.get<Data>(`/finance/operation?granularity=${g}`) });
  if (q.isLoading) return <Spinner />;
  if (q.error) return <Alert>{errorMessage(q.error)}</Alert>;
  const d = q.data!;
  if (!d.configured || editStart) return <StartForm current={d.configured ? d.start : null} canEdit={isOwner} onDone={() => setEditStart(false)} />;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="text-sm text-slate-600">
          Operação desde <b>{formatDate(d.start)}</b> — começou com caixa R$ 0,00 e dívidas R$ 0,00.
          {isOwner && <button className="ml-2 text-brand-700 hover:underline" onClick={() => setEditStart(true)}>alterar</button>}
        </div>
        <div className="ml-auto flex rounded-lg border border-slate-200 p-0.5">
          {(['semana', 'quinzena', 'mes'] as const).map((k) => (
            <button key={k} onClick={() => setG(k)} className={clsx('rounded-md px-3 py-1 text-sm', g === k ? 'bg-brand-600 text-white' : 'text-slate-600')}>{k === 'mes' ? 'Mês' : k === 'semana' ? 'Semana' : 'Quinzena'}</button>
          ))}
        </div>
      </div>

      {(d.beforeStart.tx > 0 || d.beforeStart.titles > 0) && (
        <Alert kind="warning">Há {d.beforeStart.tx} movimento(s) e {d.beforeStart.titles} conta(s) com data anterior a {formatDate(d.start)}. Eles não entram nesta análise (a empresa foi assumida sem caixa e sem dívidas) — confira se a data está certa.</Alert>
      )}

      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Card label="Entrou (operação)" value={d.totals.entradas} tone="green" />
        <Card label="Saiu (operação)" value={d.totals.saidas} tone="red" />
        <Card label="Caixa gerado" value={d.totals.resultado} tone={neg(d.totals.resultado) ? 'red' : 'green'} />
        <Card label="A receber (aberto)" value={d.totals.aReceber} />
        <Card label="Dívidas em aberto" value={d.totals.aPagar} tone={Number(d.totals.aPagar) > 0 ? 'amber' : undefined} />
        <Card label="Posição da operação" value={d.totals.posicao} tone={neg(d.totals.posicao) ? 'red' : 'green'} hint="caixa gerado + a receber − dívidas" />
      </div>
      <div className="text-xs text-slate-500">
        Fora da operação (não entram nas contas acima): sócios — aportes {formatMoney(d.totals.aportes)} · retiradas {formatMoney(d.totals.retiradas)}; transferências entre contas da empresa, sangrias/suprimentos e lançamentos estornados.
      </div>

      <div className="space-y-2">
        {d.blocks.map((b) => <BlockRow key={b.from} b={b} g={g} canClose={isOwner} />)}
      </div>
    </div>
  );
}

function Card({ label, value, tone, hint }: { label: string; value: string; tone?: 'green' | 'red' | 'amber'; hint?: string }) {
  return (
    <div className={clsx('card p-3', tone === 'green' && 'border-emerald-200', tone === 'red' && 'border-red-200', tone === 'amber' && 'border-amber-300')}>
      <div className="text-xs uppercase text-slate-500">{label}</div>
      <div className={clsx('mt-1 text-xl font-bold tabular-nums', tone === 'green' && 'text-emerald-700', tone === 'red' && 'text-red-700', tone === 'amber' && 'text-amber-800')}>{formatMoney(value)}</div>
      {hint && <div className="text-[11px] text-slate-400">{hint}</div>}
    </div>
  );
}

function BlockRow({ b, g, canClose }: { b: Block; g: Gran; canClose: boolean }) {
  const [open, setOpen] = useState(false);
  const changed = !!b.closure?.diffs.length;
  return (
    <div className={clsx('card', changed && 'border-amber-300')}>
      <button type="button" onClick={() => setOpen(!open)} className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 p-3 text-left text-sm">
        {open ? <ChevronDown className="h-4 w-4 text-slate-400" /> : <ChevronRight className="h-4 w-4 text-slate-400" />}
        <div className="min-w-[180px] font-semibold">{formatDate(b.from)}{b.from !== b.to && ` a ${formatDate(b.to)}`}</div>
        <Status b={b} />
        <div className="ml-auto flex flex-wrap gap-x-5 gap-y-1 tabular-nums">
          <span>Entrou <b className="text-emerald-700">{formatMoney(b.entradas)}</b></span>
          <span>Saiu <b className="text-red-700">{formatMoney(b.saidas)}</b></span>
          <span>Resultado <b className={neg(b.resultado) ? 'text-red-700' : 'text-emerald-700'}>{formatMoney(b.resultado)}</b></span>
          <span>Dívidas <b>{formatMoney(b.aPagar)}</b></span>
          <span>Posição <b className={neg(b.posicao) ? 'text-red-700' : ''}>{formatMoney(b.posicao)}</b></span>
        </div>
      </button>
      {open && (
        <div className="space-y-3 border-t border-slate-100 p-3 text-sm">
          {changed && (
            <Alert kind="warning">
              Mudou depois do fechamento ({b.closure!.diffs.map((x) => `${FIELD[x.field] ?? x.field}: era ${formatMoney(x.closed)}, agora ${formatMoney(x.now)}`).join(' · ')}). Lançamento atrasado ou estorno com data neste período.
            </Alert>
          )}
          {b.bancoPendentes > 0 && <Alert kind="info">{b.bancoPendentes} lançamento(s) do extrato do banco deste período ainda fora do financeiro — resolva em "Extrato do banco" antes de fechar.</Alert>}
          <div className="grid gap-4 md:grid-cols-3">
            <ListBox title="Entradas por origem" rows={b.entradasPorCategoria} tone="green" />
            <ListBox title="Entradas por forma de pagamento" rows={b.entradasPorForma} tone="green" />
            <ListBox title="Saídas por categoria" rows={b.saidasPorCategoria} tone="red" />
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            <Mini label="Dívidas novas no bloco" v={b.novasDividas} />
            <Mini label="Vendas a prazo / a receber novas" v={b.novasAReceber} />
            <Mini label="Caixa gerado até o fim do bloco" v={b.caixaAcumulado} />
            <Mini label="A receber no fim do bloco" v={b.aReceber} />
          </div>
          {(Number(b.aportes) > 0 || Number(b.retiradas) > 0) && (
            <div className="text-xs text-slate-500">Sócios neste bloco (fora da operação): aportes {formatMoney(b.aportes)} · retiradas {formatMoney(b.retiradas)}.</div>
          )}
          {b.closure && <div className="text-xs text-slate-500">Fechado por {b.closure.closedBy} em {formatDateTime(b.closure.closedAt)}{b.closure.notes ? ` — ${b.closure.notes}` : ''}.</div>}
          {canClose && !b.ongoing && (!b.closure || changed) && <CloseForm b={b} g={g} again={!!b.closure} />}
        </div>
      )}
    </div>
  );
}

function Status({ b }: { b: Block }) {
  if (b.ongoing) return <span className="rounded-full bg-sky-100 px-2 py-0.5 text-xs text-sky-800">Em andamento</span>;
  if (!b.closure) return <span className="flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-700"><LockOpen className="h-3 w-3" /> Aberto</span>;
  if (b.closure.diffs.length) return <span className="flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900"><AlertTriangle className="h-3 w-3" /> Fechado — mudou depois</span>;
  return <span className="flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-xs text-emerald-800"><Lock className="h-3 w-3" /> Fechado</span>;
}

function ListBox({ title, rows, tone }: { title: string; rows: Lst; tone: 'green' | 'red' }) {
  return (
    <div>
      <div className="mb-1 text-xs font-semibold uppercase text-slate-500">{title}</div>
      {!rows.length && <div className="text-slate-400">—</div>}
      {rows.map((r) => (
        <div key={r.label} className="flex justify-between border-b border-slate-50 py-0.5">
          <span className="truncate">{r.label} <span className="text-xs text-slate-400">({r.count})</span></span>
          <span className={clsx('tabular-nums', tone === 'green' ? 'text-emerald-700' : 'text-red-700')}>{formatMoney(r.total)}</span>
        </div>
      ))}
    </div>
  );
}

function Mini({ label, v }: { label: string; v: string }) {
  return <div className="rounded-lg bg-slate-50 p-2"><div className="text-xs text-slate-500">{label}</div><div className="font-semibold tabular-nums">{formatMoney(v)}</div></div>;
}

function CloseForm({ b, g, again }: { b: Block; g: Gran; again: boolean }) {
  const qc = useQueryClient();
  const [notes, setNotes] = useState('');
  const m = useMutation({ mutationFn: () => api.post('/finance/operation/close', { granularity: g, from: b.from, to: b.to, notes: notes || null }), onSuccess: () => invalidateFinance(qc) });
  return (
    <div className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 p-2">
      <div className="flex-1"><Field label={again ? 'O que mudou (obrigatório para fechar de novo)' : 'Observação do fechamento (opcional)'}>
        <input className="input" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={300} />
      </Field></div>
      <button className="btn-primary" disabled={m.isPending || (again && notes.trim().length < 3)} onClick={() => m.mutate()}><Lock className="h-4 w-4" /> {again ? 'Fechar de novo' : 'Fechar bloco'}</button>
      {m.error && <div className="w-full"><Alert>{errorMessage(m.error)}</Alert></div>}
    </div>
  );
}

function StartForm({ current, canEdit, onDone }: { current: string | null; canEdit: boolean; onDone: () => void }) {
  const qc = useQueryClient();
  const [date, setDate] = useState(current ?? '');
  const m = useMutation({ mutationFn: () => api.put('/finance/operation/start', { startDate: date }), onSuccess: () => { invalidateFinance(qc); onDone(); } });
  return (
    <div className="card max-w-xl space-y-3 p-4">
      <div className="font-semibold">Quando a empresa foi assumida?</div>
      <div className="text-sm text-slate-600">A análise começa nesta data com caixa R$ 0,00 e dívidas R$ 0,00, e mostra tudo o que a operação gerou depois: receitas, despesas e dívidas — fechando em blocos (semana, quinzena ou mês). Aportes e retiradas dos sócios ficam fora.</div>
      {canEdit ? (
        <>
          <Field label="Data de início"><input type="date" className="input" aria-label="Data de início" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          <div className="flex gap-2">
            <button className="btn-primary" disabled={!date || m.isPending} onClick={() => m.mutate()}>Salvar</button>
            {current && <button className="btn-secondary" onClick={onDone}>Cancelar</button>}
          </div>
          {m.error && <Alert>{errorMessage(m.error)}</Alert>}
        </>
      ) : <Alert kind="info">Peça ao Proprietário para definir a data de início.</Alert>}
    </div>
  );
}
