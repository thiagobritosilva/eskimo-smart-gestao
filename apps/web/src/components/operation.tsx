import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ChevronDown, ChevronRight, FileUp, Lock, LockOpen } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage } from '../lib/api';
import { useAuth, useIsOwner } from '../lib/auth';
import { formatDate, formatDateTime, formatMoney } from '../lib/format';
import { invalidateFinance } from '../lib/finance';
import { Alert, Field, Modal, Spinner } from './ui';
import { toBase64 } from './bank-statement';
import { RealityCheckCard } from './reality-check';

/**
 * Entradas e saídas da OPERAÇÃO desde a data em que a empresa foi assumida (caixa 0, dívidas 0), em blocos.
 * Aportes dos sócios entram e retiradas saem do fluxo (também aparecem destacados).
 */

type Lst = { label: string; total: string; count: number }[];
interface Block {
  from: string; to: string; ongoing: boolean; faturamento: string;
  vendas: { qtd: number; ticketMedio: string | null; diasRelatorio: number; diasNfce: number; diasSemVenda: number; recebidoDeVendas: string;
    resultadoPeloFaturamento: string; resultadoPeloFaturamentoAcumulado: string; naoVistasNoCaixaAcumulado: string };
  entradas: string; saidas: string; resultado: string; caixaAcumulado: string; aReceber: string; aPagar: string; posicao: string;
  novasDividas: string; novasAReceber: string; aportes: string; retiradas: string; bancoPendentes: number;
  entradasPorCategoria: Lst; entradasPorForma: Lst; saidasPorCategoria: Lst;
  closure: { id: string; closedBy: string; closedAt: string; notes: string | null; diffs: { field: string; closed: string; now: string }[] } | null;
}
type Data = { configured: false; today: string } | {
  configured: true; today: string; start: string; granularity: Gran; salesBasis: 'recebido' | 'relatorio';
  totals: { faturamento: string; vendasQtd: number; resultadoPeloFaturamento: string; vendasNaoVistasNoCaixa: string; entradas: string; saidas: string; resultado: string; aReceber: string; aPagar: string; posicao: string; aportes: string; retiradas: string; novasDividas: string };
  blocks: Block[]; beforeStart: { tx: number; titles: number };
};
type Gran = 'semana' | 'quinzena' | 'mes';
const FIELD: Record<string, string> = {
  faturamento: 'Vendido (faturamento)',
  entradas: 'Entradas', saidas: 'Saídas', resultado: 'Resultado do bloco', caixaAcumulado: 'Caixa gerado (acumulado)', aReceber: 'A receber',
  aPagar: 'A pagar', posicao: 'Posição da operação', novasDividas: 'Dívidas novas', aportes: 'Aportes dos sócios', retiradas: 'Retiradas dos sócios',
};
const neg = (v: string) => Number(v) < 0;

export function OperationTab() {
  const isOwner = useIsOwner();
  const { can } = useAuth();
  const [g, setG] = useState<Gran>('semana');
  const [editStart, setEditStart] = useState(false);
  const [importing, setImporting] = useState(false);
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
        {can('finance.manage') && <button className="btn-secondary ml-auto" onClick={() => setImporting(true)}><FileUp className="h-4 w-4" /> Importar vendas do caixa (relatório do PDV)</button>}
        <div className={clsx('flex rounded-lg border border-slate-200 p-0.5', !can('finance.manage') && 'ml-auto')}>
          {(['semana', 'quinzena', 'mes'] as const).map((k) => (
            <button key={k} onClick={() => setG(k)} className={clsx('rounded-md px-3 py-1 text-sm', g === k ? 'bg-brand-600 text-white' : 'text-slate-600')}>{k === 'mes' ? 'Mês' : k === 'semana' ? 'Semana' : 'Quinzena'}</button>
          ))}
        </div>
      </div>

      {(d.beforeStart.tx > 0 || d.beforeStart.titles > 0) && (
        <Alert kind="warning">Há {d.beforeStart.tx} movimento(s) e {d.beforeStart.titles} conta(s) com data anterior a {formatDate(d.start)}. Eles não entram nesta análise (a empresa foi assumida sem caixa e sem dívidas) — confira se a data está certa.</Alert>
      )}

      {importing && <RevenueImport onClose={() => setImporting(false)} />}

      <RealityCheckCard canEdit={isOwner} />

      <SalesBasis basis={d.salesBasis} canEdit={isOwner} />

      <div className="rounded-xl border border-sky-200 bg-sky-50/50 p-3">
        <div className="mb-2 text-xs font-semibold uppercase text-sky-900">Vendas (faturamento do caixa — o que foi vendido)</div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Card label="Vendido desde o início" value={d.totals.faturamento} tone="green" hint={`${d.totals.vendasQtd.toLocaleString('pt-BR')} venda(s)${d.totals.vendasQtd ? ` · ticket médio ${formatMoney((Number(d.totals.faturamento) / d.totals.vendasQtd).toFixed(2))}` : ''}`} />
          <Card label="Resultado pelo faturamento" value={d.totals.resultadoPeloFaturamento} tone={neg(d.totals.resultadoPeloFaturamento) ? 'red' : 'green'} hint="vendido + outras entradas − saídas pagas" />
          <Card label="Resultado pelo faturamento − dívidas" value={(Number(d.totals.resultadoPeloFaturamento) - Number(d.totals.aPagar)).toFixed(2)} tone={Number(d.totals.resultadoPeloFaturamento) - Number(d.totals.aPagar) < 0 ? 'red' : 'green'} hint="descontando as contas a pagar em aberto" />
          <Card label="Vendido e ainda não visto no caixa/banco" value={d.totals.vendasNaoVistasNoCaixa} tone={Number(d.totals.vendasNaoVistasNoCaixa) > 0 ? 'amber' : undefined} hint={d.salesBasis === 'relatorio' ? 'a conferir quando o extrato do banco for lançado' : 'dinheiro não lançado, cartão/Pix a cair, taxas'} />
        </div>
        <div className="mt-2 text-xs text-slate-600">{d.salesBasis === 'relatorio'
          ? 'O vendido está contando como dinheiro que entrou (em "Entrou" abaixo). Recebimentos de vendas lançados no financeiro e vendas a receber não somam de novo.'
          : 'As vendas não somam em "Entrou" abaixo: lá está o dinheiro que efetivamente entrou no caixa e no banco. Somar os dois contaria a mesma venda duas vezes.'}</div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Card label="Entrou (operação)" value={d.totals.entradas} tone="green" />
        <Card label="Saiu (operação)" value={d.totals.saidas} tone="red" />
        <Card label="Caixa gerado" value={d.totals.resultado} tone={neg(d.totals.resultado) ? 'red' : 'green'} />
        <Card label="A receber (aberto)" value={d.totals.aReceber} />
        <Card label="Dívidas em aberto" value={d.totals.aPagar} tone={Number(d.totals.aPagar) > 0 ? 'amber' : undefined} />
        <Card label="Posição da operação" value={d.totals.posicao} tone={neg(d.totals.posicao) ? 'red' : 'green'} hint="caixa gerado + a receber − dívidas" />
      </div>
      <div className="text-xs text-slate-500">
        Sócios (já incluídos em Entrou/Saiu): aportes {formatMoney(d.totals.aportes)} · retiradas {formatMoney(d.totals.retiradas)}. Fora do fluxo: transferências entre contas da empresa, sangrias/suprimentos e lançamentos estornados.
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
          <span>Vendido <b className="text-sky-800">{formatMoney(b.faturamento)}</b></span>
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
          <div className="grid gap-2 rounded-lg bg-sky-50/60 p-2 sm:grid-cols-2 lg:grid-cols-4">
            <Mini label={`Vendido no bloco (${b.vendas.qtd} venda(s))`} v={b.faturamento} />
            <div className="rounded-lg bg-white/70 p-2"><div className="text-xs text-slate-500">Ticket médio</div><div className="font-semibold tabular-nums">{b.vendas.ticketMedio ? formatMoney(b.vendas.ticketMedio) : '—'}</div></div>
            <Mini label="Recebido de vendas (caixa/banco)" v={b.vendas.recebidoDeVendas} />
            <Mini label="Resultado pelo faturamento" v={b.vendas.resultadoPeloFaturamento} />
            <div className="text-xs text-slate-500 sm:col-span-2 lg:col-span-4">
              Fonte das vendas: {b.vendas.diasRelatorio} dia(s) pelo relatório do caixa{b.vendas.diasNfce > 0 && `, ${b.vendas.diasNfce} pelas NFC-e do PDV`}{b.vendas.diasSemVenda > 0 && <b className="text-amber-800">, {b.vendas.diasSemVenda} dia(s) sem venda registrada</b>}.
              {' '}Vendido e ainda não visto no caixa/banco até o fim do bloco: <b>{formatMoney(b.vendas.naoVistasNoCaixaAcumulado)}</b>.
            </div>
          </div>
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
            <div className="text-xs text-slate-500">Sócios neste bloco (incluídos em Entrou/Saiu): aportes {formatMoney(b.aportes)} · retiradas {formatMoney(b.retiradas)}.</div>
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
      <div className="text-sm text-slate-600">A análise começa nesta data com caixa R$ 0,00 e dívidas R$ 0,00, e mostra tudo o que a operação gerou depois: receitas, despesas e dívidas — fechando em blocos (semana, quinzena ou mês). Aportes dos sócios entram e retiradas saem do fluxo.</div>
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

type RevPreview = {
  from: string; to: string; count: number; total: string; alreadyImported: boolean;
  days: { registerCode: string; registerName: string; date: string; count: number; amount: string; status: 'novo' | 'igual' | 'alterado'; previous: { count: number; amount: string } | null; beforeStart: boolean }[];
  summary: { novos: number; iguais: number; alterados: number; antesDoInicio: number };
};

function RevenueImport({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const preview = useMutation({ mutationFn: async (f: File) => api.post<RevPreview>('/finance/operation/revenue/preview', { fileName: f.name, base64: await toBase64(f) }) });
  const run = useMutation({
    mutationFn: async () => api.post<{ duplicate: boolean; novos: number; alterados: number; iguais: number }>('/finance/operation/revenue/import', { fileName: file!.name, base64: await toBase64(file!) }),
    onSuccess: () => invalidateFinance(qc),
  });
  const p = preview.data;
  const inStart = p ? p.days.filter((x) => !x.beforeStart) : [];
  const sum = (xs: { amount: string }[]) => xs.reduce((s, x) => s + Math.round(Number(x.amount) * 100), 0) / 100;
  const nothing = !!p && (p.alreadyImported || p.summary.novos + p.summary.alterados === 0);
  return (
    <Modal open title="Importar vendas do caixa (relatório do PDV)" onClose={onClose} size="lg" dismissible={false}
      footer={run.data ? <button className="btn-primary" onClick={onClose}>Concluir</button> : (
        <><button className="btn-secondary" onClick={onClose}>Cancelar</button>
          <button className="btn-primary" disabled={!p || nothing || run.isPending} onClick={() => run.mutate()}>{run.isPending ? 'Importando…' : 'Importar'}</button></>
      )}>
      <div className="space-y-3 text-sm">
        <Field label="Relatório de faturamento por dia (XML)" hint="No PDV: relatório de faturamento diário (ex.: fat028) salvo em XML. Pode reenviar meses que se sobrepõem: dia igual é ignorado; dia com valor diferente vale o mais recente e o anterior fica no histórico.">
          <input type="file" aria-label="Relatório de vendas" accept=".xml" className="input" disabled={!!run.data} onChange={(e) => { const f = e.target.files?.[0] ?? null; setFile(f); run.reset(); if (f) preview.mutate(f); else preview.reset(); }} />
        </Field>
        {preview.isPending && <Spinner />}
        {preview.error && <Alert>{errorMessage(preview.error)}</Alert>}
        {p && (
          <div className="space-y-2 rounded-lg border border-slate-200 p-3">
            <div>De {formatDate(p.from)} a {formatDate(p.to)}: <b>{p.count.toLocaleString('pt-BR')} venda(s)</b>, total <b>{formatMoney(p.total)}</b> (conferido com o total do próprio relatório).</div>
            <div>{p.summary.novos} dia(s) novo(s) · {p.summary.iguais} já importado(s) igual(is) · {p.summary.alterados > 0 ? <b className="text-amber-800">{p.summary.alterados} com valor diferente do importado antes</b> : '0 com valor diferente'}</div>
            {p.summary.antesDoInicio > 0 && (
              <Alert kind="info">{p.summary.antesDoInicio} dia(s) são anteriores à data de início da operação ({formatMoney(sum(p.days.filter((x) => x.beforeStart)).toFixed(2))}): ficam guardados, mas não entram na análise. Na análise entram {inStart.length} dia(s), {formatMoney(sum(inStart).toFixed(2))}.</Alert>
            )}
            {p.alreadyImported && <Alert kind="info">Este arquivo já foi importado. Nada a fazer.</Alert>}
            {p.days.some((x) => x.status === 'alterado') && (
              <div className="max-h-40 overflow-auto text-xs">
                {p.days.filter((x) => x.status === 'alterado').map((x) => <div key={x.registerCode + x.date}>{formatDate(x.date)} (caixa {x.registerCode}): era {formatMoney(x.previous!.amount)} em {x.previous!.count} venda(s) → agora {formatMoney(x.amount)} em {x.count}</div>)}
              </div>
            )}
          </div>
        )}
        {run.error && <Alert>{errorMessage(run.error)}</Alert>}
        {run.data && <Alert kind="success">{run.data.duplicate ? 'Arquivo já importado antes.' : `Importado: ${run.data.novos} dia(s) novo(s)${run.data.alterados ? `, ${run.data.alterados} atualizado(s)` : ''}. As vendas já aparecem nos blocos.`}</Alert>}
      </div>
    </Modal>
  );
}

function SalesBasis({ basis, canEdit }: { basis: 'recebido' | 'relatorio'; canEdit: boolean }) {
  const qc = useQueryClient();
  const m = useMutation({ mutationFn: (b: 'recebido' | 'relatorio') => api.put('/finance/operation/sales-basis', { salesBasis: b }), onSuccess: () => invalidateFinance(qc) });
  const opt = (k: 'recebido' | 'relatorio', title: string, text: string) => (
    <label className={clsx('flex flex-1 cursor-pointer gap-2 rounded-lg border p-2 text-sm', basis === k ? 'border-brand-600 bg-brand-50' : 'border-slate-200', !canEdit && 'cursor-default opacity-80')}>
      <input type="radio" name="salesBasis" checked={basis === k} disabled={!canEdit || m.isPending} onChange={() => m.mutate(k)} className="mt-1" />
      <span><b>{title}</b><span className="block text-xs text-slate-500">{text}</span></span>
    </label>
  );
  return (
    <div className="card p-3">
      <div className="mb-2 text-xs font-semibold uppercase text-slate-500">Vendas entram em "Entrou" pelo…</div>
      <div className="flex flex-col gap-2 md:flex-row">
        {opt('relatorio', 'Relatório do caixa (valor vendido)', 'Use enquanto não tiver o extrato do banco: o que o caixa vendeu conta como dinheiro que entrou no dia da venda.')}
        {opt('recebido', 'Dinheiro recebido (caixa e banco)', 'Use quando o extrato do banco estiver lançado: conta o que efetivamente caiu, na data em que caiu.')}
      </div>
      {!canEdit && <div className="mt-1 text-xs text-slate-500">Somente o Proprietário altera esta opção.</div>}
      {m.error && <div className="mt-2"><Alert>{errorMessage(m.error)}</Alert></div>}
    </div>
  );
}
