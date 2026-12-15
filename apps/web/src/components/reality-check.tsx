import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Scale, Trash2 } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage } from '../lib/api';
import { formatDate, formatDateTime, formatMoney, todayYMD } from '../lib/format';
import { invalidateFinance } from '../lib/finance';
import { Alert, Field, Modal, Spinner } from './ui';

/**
 * Conferência com o saldo real: o Proprietário informa o que existe de verdade numa data e o sistema mostra a
 * diferença em relação ao que ele calcula pelos lançamentos ("a explicar"). Não altera nenhum lançamento.
 */

interface Snap {
  start: string; realBalances: string; realPosition: string; receivable: string; debts: string;
  accounts: { accountId: string; name: string; real: string; system: string; diff: string }[];
  extras: { label: string; amount: string }[];
  system: { posicao: string; caixaGerado: string; aReceber: string; aPagar: string; aportes: string; retiradas: string; salesBasis: string; contasInformadas: string };
  diffPosition: string; diffReceivable: string; diffDebts: string;
}
interface Check { id: string; check_date: string; snapshot: Snap; notes: string | null; created_by: string; created_at: string }

/** "21.072,32", "21072,32", "21072.32" ou "21.072" (milhar) → "21072.32" */
export function parseBRL(input: string): string | null {
  let s = input.trim().replace(/\s|R\$/g, '');
  if (!s) return null;
  const neg = s.startsWith('-'); if (neg) s = s.slice(1);
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(s)) return null;
  return (neg ? '-' : '') + Number(s).toFixed(2);
}
const cents = (v: string) => Math.round(Number(v) * 100);
const tone = (v: string) => (cents(v) === 0 ? 'text-emerald-700' : 'text-amber-800');

export function RealityCheckCard({ canEdit }: { canEdit: boolean }) {
  const q = useQuery({ queryKey: ['fin', 'reality'], queryFn: () => api.get<Check[]>('/finance/operation/reality') });
  const [open, setOpen] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const last = q.data?.[0];
  return (
    <div className="card border-violet-200 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Scale className="h-5 w-5 text-violet-700" />
        <div className="font-semibold">Conferência com o saldo real</div>
        <div className="text-xs text-slate-500">o que existe de verdade × o que o sistema calcula pelos lançamentos</div>
        {canEdit && <button className="btn-primary ml-auto" onClick={() => setOpen(true)}><Scale className="h-4 w-4" /> Conferir com o saldo real</button>}
      </div>
      {q.isLoading && <Spinner />}
      {!q.isLoading && !last && <div className="mt-2 text-sm text-slate-600">Nenhuma conferência ainda. Informe o saldo de verdade de cada conta (extrato, gaveta) e as dívidas em aberto: o sistema mostra o resultado real da operação e quanto falta explicar nos lançamentos.</div>}
      {last && <CheckView c={last} />}
      {q.data && q.data.length > 1 && (
        <div className="mt-2">
          <button className="text-xs text-brand-700 underline" onClick={() => setShowHistory(!showHistory)}>{showHistory ? 'esconder' : `ver conferências anteriores (${q.data.length - 1})`}</button>
          {showHistory && (
            <table className="mt-1 w-full text-xs">
              <thead><tr><th className="th">Data</th><th className="th text-right">Posição real</th><th className="th text-right">Pelo sistema</th><th className="th text-right">A explicar</th><th className="th">Quem</th></tr></thead>
              <tbody>{q.data.slice(1).map((c) => (
                <tr key={c.id}><td className="td">{formatDate(c.check_date)}</td><td className="td text-right">{formatMoney(c.snapshot.realPosition)}</td>
                  <td className="td text-right">{formatMoney(c.snapshot.system.posicao)}</td><td className={clsx('td text-right font-semibold', tone(c.snapshot.diffPosition))}>{formatMoney(c.snapshot.diffPosition)}</td>
                  <td className="td">{c.created_by} · {formatDateTime(c.created_at)}</td></tr>
              ))}</tbody>
            </table>
          )}
        </div>
      )}
      {open && <RealityForm onClose={() => setOpen(false)} />}
    </div>
  );
}

function CheckView({ c }: { c: Check }) {
  const s = c.snapshot;
  return (
    <div className="mt-2 space-y-2 text-sm">
      <div className="grid gap-2 sm:grid-cols-3">
        <Box label={`Posição REAL em ${formatDate(c.check_date)}`} v={s.realPosition} cls="text-violet-800" hint="saldos reais + a receber − dívidas (começou em R$ 0)" />
        <Box label="Posição pelo sistema (lançamentos)" v={s.system.posicao} hint="caixa gerado + a receber − a pagar" />
        <Box label="Diferença a explicar" v={s.diffPosition} cls={tone(s.diffPosition)} hint={cents(s.diffPosition) > 0 ? 'falta lançar entrada (ou sobra saída lançada)' : cents(s.diffPosition) < 0 ? 'falta lançar saída (ou sobra entrada lançada)' : 'sistema bate com a realidade'} />
      </div>
      <table className="w-full text-xs">
        <thead><tr><th className="th">Onde está o dinheiro</th><th className="th text-right">Real</th><th className="th text-right">No sistema</th><th className="th text-right">Diferença</th></tr></thead>
        <tbody>
          {s.accounts.map((a) => (
            <tr key={a.accountId}><td className="td">{a.name}</td><td className="td text-right">{formatMoney(a.real)}</td><td className="td text-right">{formatMoney(a.system)}</td><td className={clsx('td text-right font-semibold', tone(a.diff))}>{formatMoney(a.diff)}</td></tr>
          ))}
          {s.extras.map((e) => (
            <tr key={e.label}><td className="td">{e.label} <span className="text-slate-400">(fora do sistema)</span></td><td className="td text-right">{formatMoney(e.amount)}</td><td className="td text-right">—</td><td className="td text-right">—</td></tr>
          ))}
          <tr><td className="td">A receber</td><td className="td text-right">{formatMoney(s.receivable)}</td><td className="td text-right">{formatMoney(s.system.aReceber)}</td><td className={clsx('td text-right font-semibold', tone(s.diffReceivable))}>{formatMoney(s.diffReceivable)}</td></tr>
          <tr><td className="td">Dívidas em aberto</td><td className="td text-right">{formatMoney(s.debts)}</td><td className="td text-right">{formatMoney(s.system.aPagar)}</td><td className={clsx('td text-right font-semibold', tone(s.diffDebts))}>{formatMoney(s.diffDebts)}</td></tr>
        </tbody>
      </table>
      <div className="text-xs text-slate-500">
        Aportes de sócios no período (já incluídos): {formatMoney(s.system.aportes)} · retiradas {formatMoney(s.system.retiradas)}. Base das vendas no sistema: {s.system.salesBasis === 'relatorio' ? 'relatório do caixa' : 'dinheiro recebido'}.
        {' '}Registrado por {c.created_by} em {formatDateTime(c.created_at)}{c.notes ? ` — ${c.notes}` : ''}.
      </div>
    </div>
  );
}

function Box({ label, v, cls, hint }: { label: string; v: string; cls?: string; hint?: string }) {
  return (
    <div className="rounded-lg bg-slate-50 p-2">
      <div className="text-xs text-slate-500">{label}</div>
      <div className={clsx('text-lg font-bold tabular-nums', cls)}>{formatMoney(v)}</div>
      {hint && <div className="text-[11px] text-slate-400">{hint}</div>}
    </div>
  );
}

function RealityForm({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [date, setDate] = useState(todayYMD());
  const form = useQuery({ queryKey: ['fin', 'reality-form', date], enabled: !!date, queryFn: () => api.get<{ accounts: { id: string; name: string; kind: string; is_active: boolean; system: string }[] }>(`/finance/operation/reality/form?date=${date}`) });
  const [real, setReal] = useState<Record<string, string>>({});
  const [extras, setExtras] = useState<{ label: string; amount: string }[]>([]);
  const [receivable, setReceivable] = useState('0');
  const [debts, setDebts] = useState('0');
  const [notes, setNotes] = useState('');
  const filled = Object.entries(real).filter(([, v]) => v.trim() !== '');
  const bad = [...filled.map(([, v]) => v), ...extras.map((e) => e.amount), receivable, debts].some((v) => parseBRL(v) === null)
    || extras.some((e) => e.label.trim().length < 2);
  const total = bad ? null : [...filled.map(([, v]) => v), ...extras.map((e) => e.amount)].reduce((s, v) => s + cents(parseBRL(v)!), 0)
    + cents(parseBRL(receivable)!) - cents(parseBRL(debts)!);
  const m = useMutation({
    mutationFn: () => api.post('/finance/operation/reality', {
      date, accounts: filled.map(([accountId, v]) => ({ accountId, real: parseBRL(v)! })),
      extras: extras.map((e) => ({ label: e.label.trim(), amount: parseBRL(e.amount)! })),
      receivable: parseBRL(receivable)!, debts: parseBRL(debts)!, notes: notes || null,
    }),
    onSuccess: () => { invalidateFinance(qc); void qc.invalidateQueries({ queryKey: ['fin', 'reality'] }); onClose(); },
  });
  return (
    <Modal open title="Conferir com o saldo real" onClose={onClose} size="lg" dismissible={false}
      footer={<><button className="btn-secondary" onClick={onClose}>Cancelar</button>
        <button className="btn-primary" disabled={bad || (!filled.length && !extras.length) || m.isPending} onClick={() => m.mutate()}>{m.isPending ? 'Gravando…' : 'Gravar conferência'}</button></>}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">Informe o que existe <b>de verdade</b> na data (extrato do banco, contagem da gaveta). Deixe em branco a conta que não quiser conferir. Nada é lançado nem alterado: o sistema só compara e guarda a fotografia.</p>
        <Field label="Data da conferência"><input type="date" className="input w-48" aria-label="Data da conferência" value={date} max={todayYMD()} onChange={(e) => setDate(e.target.value)} /></Field>
        {form.isLoading && <Spinner />}
        {form.error && <Alert>{errorMessage(form.error)}</Alert>}
        {form.data && (
          <table className="w-full">
            <thead><tr><th className="th">Conta</th><th className="th text-right">No sistema em {formatDate(date)}</th><th className="th">Saldo real</th></tr></thead>
            <tbody>{form.data.accounts.map((a) => (
              <tr key={a.id} className={clsx(!a.is_active && 'text-slate-400')}>
                <td className="td">{a.name}{!a.is_active && ' (inativa)'}</td>
                <td className="td text-right tabular-nums">{formatMoney(a.system)}</td>
                <td className="td"><input className={clsx('input py-1', real[a.id] && parseBRL(real[a.id]!) === null && 'border-red-400')} inputMode="decimal" placeholder="ex.: 21.072,32" aria-label={`Saldo real ${a.name}`}
                  value={real[a.id] ?? ''} onChange={(e) => setReal({ ...real, [a.id]: e.target.value })} /></td>
              </tr>
            ))}</tbody>
          </table>
        )}
        <div>
          <div className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase text-slate-500">Outros valores da empresa fora do sistema
            <button type="button" className="text-brand-700" onClick={() => setExtras([...extras, { label: '', amount: '' }])} aria-label="Adicionar valor"><Plus className="h-4 w-4" /></button></div>
          {!extras.length && <div className="text-xs text-slate-400">Ex.: dinheiro na gaveta, conta que ainda não está cadastrada.</div>}
          {extras.map((e, i) => (
            <div key={i} className="mb-1 flex gap-2">
              <input className="input py-1" placeholder="Descrição" maxLength={80} value={e.label} onChange={(ev) => setExtras(extras.map((x, j) => (j === i ? { ...x, label: ev.target.value } : x)))} />
              <input className="input w-40 py-1" inputMode="decimal" placeholder="Valor" value={e.amount} onChange={(ev) => setExtras(extras.map((x, j) => (j === i ? { ...x, amount: ev.target.value } : x)))} />
              <button type="button" className="text-slate-400 hover:text-red-600" onClick={() => setExtras(extras.filter((_, j) => j !== i))} aria-label="Remover"><Trash2 className="h-4 w-4" /></button>
            </div>
          ))}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="A receber de verdade (ex.: cartão a cair)"><input className="input" inputMode="decimal" value={receivable} onChange={(e) => setReceivable(e.target.value)} /></Field>
          <Field label="Dívidas em aberto de verdade"><input className="input" inputMode="decimal" value={debts} onChange={(e) => setDebts(e.target.value)} /></Field>
        </div>
        <Field label="Observação (opcional)"><input className="input" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Ex.: saldo do extrato Bradesco de 15/12; contas todas pagas" /></Field>
        <div className="rounded-lg bg-violet-50 p-2">Posição real: <b className="tabular-nums">{total === null ? '—' : formatMoney((total / 100).toFixed(2))}</b> <span className="text-xs text-slate-500">(saldos + a receber − dívidas)</span></div>
        {bad && <Alert>Confira os valores: use o formato 21.072,32.</Alert>}
        {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      </div>
    </Modal>
  );
}
