import { useState, type FormEvent } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownLeft, ArrowUpRight, FileSpreadsheet, Printer, RotateCcw } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage, qs } from '../lib/api';
import { useAuth, useIsOwner } from '../lib/auth';
import { firstDayOfMonthYMD, formatDate, formatMoney, todayYMD, toDecimal } from '../lib/format';
import { invalidateFinance, localToIso, useFinAccounts, useFinCategories, usePaymentMethods } from '../lib/finance';
import { Alert, Field, Modal, Spinner } from './ui';

interface Row {
  id: string; number: string | null; date: string; occurredAt: string; kind: string; kindLabel: string; description: string;
  category: string | null; counterparty: string | null; document: string | null; account: string; paymentMethod: string | null;
  entrada: string | null; saida: string | null; saldo: string; reversed: boolean; userName: string | null;
}
interface Book {
  account: { id: string; name: string } | null; consolidated: boolean; openingBalance: string; totalEntradas: string; totalSaidas: string;
  closingBalance: string; count: number; truncated: boolean; items: Row[];
  days: { date: string; qtd: number; entradas: string; saidas: string; saldo: string }[];
}

/** Livro caixa: entradas e saídas de dinheiro em ordem, com saldo anterior, saldo após cada lançamento e saldo final. */
export function CashBookTab() {
  const { can } = useAuth();
  const owner = useIsOwner();
  const qc = useQueryClient();
  const accounts = useFinAccounts();
  const [accountId, setAccountId] = useState('');
  const [from, setFrom] = useState(firstDayOfMonthYMD());
  const [to, setTo] = useState(todayYMD());
  const [mode, setMode] = useState<'detalhado' | 'dia'>('detalhado');
  const [launch, setLaunch] = useState<'entrada' | 'saida' | null>(null);
  const [reversing, setReversing] = useState<Row | null>(null);
  const filters = qs({ accountId, from, to });
  const q = useQuery({ queryKey: ['fin', 'cash-book', accountId, from, to], queryFn: () => api.get<Book>(`/finance/cash-book${filters}`), placeholderData: keepPreviousData });
  const b = q.data;
  const money = (v: string | null) => (v ? formatMoney(v) : '');
  const neg = (v: string) => Number(v) < 0;
  return (
    <div className="cash-book space-y-4">
      <div className="flex flex-col gap-2 print:hidden lg:flex-row lg:items-end">
        <div className="grid flex-1 gap-2 sm:grid-cols-[1fr_150px_150px]">
          <select className="input" aria-label="Conta" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
            <option value="">Todas as contas (consolidado)</option>
            {accounts.data?.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <input className="input" type="date" aria-label="De" value={from} onChange={(e) => setFrom(e.target.value)} />
          <input className="input" type="date" aria-label="Até" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <div className="flex flex-wrap gap-2">
          {can('finance.manage') && <>
            <button className="btn-primary bg-emerald-600 hover:bg-emerald-700" onClick={() => setLaunch('entrada')}><ArrowDownLeft className="h-4 w-4" /> Lançar entrada</button>
            <button className="btn-primary" onClick={() => setLaunch('saida')}><ArrowUpRight className="h-4 w-4" /> Lançar saída</button>
          </>}
          <a className="btn-secondary" href={`/api/finance/cash-book.xlsx${filters}`} download><FileSpreadsheet className="h-4 w-4" /> Excel</a>
          <button className="btn-secondary" onClick={() => window.print()}><Printer className="h-4 w-4" /> Imprimir</button>
        </div>
      </div>

      {q.isLoading ? <Spinner /> : q.error ? <Alert>{errorMessage(q.error)}</Alert> : b && (
        <>
          <div className="hidden print:block">
            <h2 className="text-lg font-bold">Livro caixa</h2>
            <p className="text-sm">Período: {formatDate(from)} a {formatDate(to)} · {b.account ? `Conta: ${b.account.name}` : 'Todas as contas (consolidado)'}</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-4">
            <Card label="Saldo anterior" value={b.openingBalance} hint={`até ${formatDate(from)}`} />
            <Card label="Entradas" value={b.totalEntradas} tone="green" />
            <Card label="Saídas" value={b.totalSaidas} tone="red" />
            <Card label="Saldo final" value={b.closingBalance} tone={neg(b.closingBalance) ? 'red' : 'strong'} hint={`em ${formatDate(to)}`} />
          </div>
          {b.consolidated && <p className="text-xs text-slate-500 print:hidden">Visão consolidada: transferências, sangrias e suprimentos entre as contas da empresa não aparecem, porque saem de uma conta e entram em outra (se anulam). Escolha uma conta para vê-las.</p>}
          {b.truncated && <Alert kind="warning">Período com mais de 5.000 lançamentos: só os primeiros aparecem. Reduza o período.</Alert>}
          <div className="flex gap-1 print:hidden">
            {(['detalhado', 'dia'] as const).map((m) => (
              <button key={m} onClick={() => setMode(m)} className={clsx('rounded-full px-3 py-1 text-xs font-medium', mode === m ? 'bg-brand-600 text-white' : 'bg-slate-100 text-slate-600')}>{m === 'detalhado' ? 'Lançamento a lançamento' : 'Resumo por dia'}</button>
            ))}
          </div>
          <div className="card overflow-x-auto">
            {mode === 'dia' ? (
              <table className="min-w-full divide-y divide-slate-200 text-sm">
                <thead className="bg-slate-50"><tr><th className="th">Dia</th><th className="th text-right">Lançamentos</th><th className="th text-right">Entradas</th><th className="th text-right">Saídas</th><th className="th text-right">Saldo no fim do dia</th></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  <OpeningRow cols={4} from={from} value={b.openingBalance} />
                  {b.days.map((d) => (
                    <tr key={d.date}><td className="td">{formatDate(d.date)}</td><td className="td text-right">{d.qtd}</td><td className="td text-right tabular-nums text-emerald-700">{formatMoney(d.entradas)}</td><td className="td text-right tabular-nums text-red-700">{formatMoney(d.saidas)}</td><td className={clsx('td text-right font-semibold tabular-nums', neg(d.saldo) && 'text-red-700')}>{formatMoney(d.saldo)}</td></tr>
                  ))}
                  <TotalRow cols={2} b={b} />
                </tbody>
              </table>
            ) : (
              <table className="min-w-full divide-y divide-slate-200 text-sm">
                <thead className="bg-slate-50"><tr><th className="th">Data</th><th className="th">Histórico</th><th className="th">Categoria</th>{b.consolidated && <th className="th">Conta</th>}<th className="th text-right">Entrada</th><th className="th text-right">Saída</th><th className="th text-right">Saldo</th><th className="th print:hidden" /></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  <OpeningRow cols={b.consolidated ? 6 : 5} from={from} value={b.openingBalance} />
                  {!b.items.length && <tr><td colSpan={8} className="td py-8 text-center text-slate-500">Nenhuma entrada ou saída no período.</td></tr>}
                  {b.items.map((r) => (
                    <tr key={r.id} className={clsx((r.reversed || r.kind === 'estorno') && 'text-slate-400')}>
                      <td className="td whitespace-nowrap">{formatDate(r.date)}{r.number && <div className="font-mono text-xs text-slate-400">#{r.number}</div>}</td>
                      <td className="td">
                        <div className={clsx(r.reversed && 'line-through')}>{r.description}</div>
                        <div className="text-xs text-slate-500">{[r.counterparty, r.document, r.paymentMethod, r.kind !== 'liquidacao' && r.kindLabel, r.userName].filter(Boolean).join(' · ')}{r.reversed && ' · estornado'}</div>
                      </td>
                      <td className="td text-xs">{r.category ?? '—'}</td>
                      {b.consolidated && <td className="td text-xs">{r.account}</td>}
                      <td className="td whitespace-nowrap text-right tabular-nums text-emerald-700">{money(r.entrada)}</td>
                      <td className="td whitespace-nowrap text-right tabular-nums text-red-700">{money(r.saida)}</td>
                      <td className={clsx('td whitespace-nowrap text-right font-semibold tabular-nums', neg(r.saldo) && 'text-red-700')}>{formatMoney(r.saldo)}</td>
                      <td className="td text-right print:hidden">
                        {owner && !r.reversed && !['estorno', 'ajuste_caixa', 'abertura'].includes(r.kind) && (
                          <button className="btn-ghost p-1.5 text-red-700" title="Estornar (corrigir lançamento)" onClick={() => setReversing(r)}><RotateCcw className="h-4 w-4" /></button>
                        )}
                      </td>
                    </tr>
                  ))}
                  <TotalRow cols={b.consolidated ? 4 : 3} b={b} />
                </tbody>
              </table>
            )}
          </div>
          <p className="text-xs text-slate-500">Os lançamentos não podem ser apagados nem editados: para corrigir, o proprietário estorna (fica registrado com motivo) e lança de novo. Vendas do caixa, contas pagas/recebidas, sócios e extrato do banco entram aqui automaticamente.</p>
        </>
      )}
      {launch && <LaunchForm direction={launch} defaultAccount={accountId} onClose={() => setLaunch(null)} onDone={() => { setLaunch(null); invalidateFinance(qc); void qc.invalidateQueries({ queryKey: ['fin', 'cash-book'] }); }} />}
      {reversing && <ReverseForm row={reversing} onClose={() => setReversing(null)} onDone={() => { setReversing(null); invalidateFinance(qc); void qc.invalidateQueries({ queryKey: ['fin', 'cash-book'] }); }} />}
    </div>
  );
}

function Card({ label, value, tone, hint }: { label: string; value: string; tone?: 'green' | 'red' | 'strong'; hint?: string }) {
  return (
    <div className="card p-4">
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className={clsx('mt-1 text-xl font-bold tabular-nums', tone === 'green' && 'text-emerald-700', tone === 'red' && 'text-red-700', tone === 'strong' && 'text-ink-900')}>{formatMoney(value)}</div>
      {hint && <div className="text-xs text-slate-400">{hint}</div>}
    </div>
  );
}
function OpeningRow({ cols, from, value }: { cols: number; from: string; value: string }) {
  return <tr className="bg-slate-50/60 italic"><td className="td" colSpan={cols}>Saldo anterior (até {formatDate(from)})</td><td className="td text-right font-semibold tabular-nums">{formatMoney(value)}</td><td className="print:hidden" /></tr>;
}
function TotalRow({ cols, b }: { cols: number; b: Book }) {
  return (
    <tr className="border-t-2 border-slate-300 bg-slate-50 font-semibold">
      <td className="td" colSpan={cols}>Totais do período</td>
      <td className="td text-right tabular-nums text-emerald-700">{formatMoney(b.totalEntradas)}</td>
      <td className="td text-right tabular-nums text-red-700">{formatMoney(b.totalSaidas)}</td>
      <td className="td text-right tabular-nums">{formatMoney(b.closingBalance)}</td>
      <td className="print:hidden" />
    </tr>
  );
}

function LaunchForm({ direction, defaultAccount, onClose, onDone }: { direction: 'entrada' | 'saida'; defaultAccount: string; onClose: () => void; onDone: () => void }) {
  const cats = useFinCategories();
  const methods = usePaymentMethods();
  const accounts = useFinAccounts();
  const [key] = useState(() => crypto.randomUUID());
  const now = new Date();
  const localNow = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const [f, setF] = useState({ when: localNow, amount: '', description: '', categoryId: '', accountId: defaultAccount, method: '', counterparty: '', document: '' });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const kind = direction === 'entrada' ? 'receita' : 'despesa';
  const m = useMutation({
    mutationFn: () => api.post('/finance/titles', {
      idempotencyKey: key, direction: direction === 'entrada' ? 'receber' : 'pagar', description: f.description, categoryId: f.categoryId,
      counterparty: f.counterparty || null, document: f.document || null, paymentMethodCode: f.method || null,
      competenceDate: f.when.slice(0, 10), totalAmount: toDecimal(f.amount), settleNow: { accountId: f.accountId || null, occurredAt: localToIso(f.when) },
    }),
    onSuccess: onDone,
  });
  const ok = f.description.trim().length >= 2 && f.categoryId && Number(toDecimal(f.amount)) > 0 && f.accountId;
  return (
    <Modal open title={direction === 'entrada' ? 'Lançar entrada de dinheiro' : 'Lançar saída de dinheiro'} onClose={onClose} dismissible={false}>
      <form className="space-y-3" onSubmit={(e: FormEvent) => { e.preventDefault(); m.mutate(); }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Data e hora"><input className="input" type="datetime-local" value={f.when} onChange={set('when')} /></Field>
          <Field label="Valor (R$)"><input className="input" inputMode="decimal" autoFocus value={f.amount} onChange={set('amount')} placeholder="0,00" /></Field>
        </div>
        <Field label="Histórico (o que foi)"><input className="input" maxLength={200} value={f.description} onChange={set('description')} placeholder={direction === 'entrada' ? 'Ex.: Aluguel de carrinho, venda avulsa' : 'Ex.: Compra de gelo, conta de luz'} /></Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Categoria">
            <select className="input" value={f.categoryId} onChange={set('categoryId')}>
              <option value="">Escolha…</option>
              {cats.data?.filter((c) => c.kind === kind && c.is_active).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
          <Field label={direction === 'entrada' ? 'Entrou em (conta)' : 'Saiu de (conta)'}>
            <select className="input" value={f.accountId} onChange={set('accountId')}>
              <option value="">Escolha…</option>
              {accounts.data?.filter((a) => a.is_active).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </Field>
          <Field label="Forma de pagamento (opcional)">
            <select className="input" value={f.method} onChange={set('method')}>
              <option value="">—</option>
              {methods.data?.filter((x) => x.is_active).map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
            </select>
          </Field>
          <Field label="Documento (opcional)"><input className="input" maxLength={60} value={f.document} onChange={set('document')} placeholder="Nº da nota, recibo…" /></Field>
        </div>
        <Field label={direction === 'entrada' ? 'Recebido de (opcional)' : 'Pago a (opcional)'}><input className="input" maxLength={120} value={f.counterparty} onChange={set('counterparty')} /></Field>
        {m.error && <Alert>{errorMessage(m.error)}</Alert>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose}>Cancelar</button>
          <button className={clsx('btn-primary', direction === 'entrada' && 'bg-emerald-600 hover:bg-emerald-700')} disabled={!ok || m.isPending}>Lançar {direction}</button>
        </div>
      </form>
    </Modal>
  );
}

function ReverseForm({ row, onClose, onDone }: { row: Row; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const m = useMutation({ mutationFn: () => api.post(`/finance/transactions/${row.id}/reverse`, { reason }), onSuccess: onDone });
  return (
    <Modal open title="Estornar lançamento" onClose={onClose}>
      <form className="space-y-3" onSubmit={(e: FormEvent) => { e.preventDefault(); m.mutate(); }}>
        <p className="text-sm text-slate-600"><b>{row.description}</b> — {formatMoney(row.entrada ?? row.saida ?? '0')} em {formatDate(row.date)}.<br />O lançamento original continua no livro e um estorno de mesmo valor, no sentido contrário, é lançado hoje, com o motivo registrado na auditoria.</p>
        <Field label="Motivo"><input className="input" autoFocus maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex.: lançado em duplicidade, valor errado" /></Field>
        {m.error && <Alert>{errorMessage(m.error)}</Alert>}
        <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={onClose}>Cancelar</button><button className="btn-primary bg-red-600" disabled={reason.trim().length < 3 || m.isPending}>Estornar</button></div>
      </form>
    </Modal>
  );
}
