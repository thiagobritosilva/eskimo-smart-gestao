import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, BellRing, CheckCircle2, ChevronLeft, ChevronRight, Clock, Plus } from 'lucide-react';
import clsx from 'clsx';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDate, formatMoney, todayYMD } from '../lib/format';
import type { InstallmentRow } from '../lib/finance';
import { SettleForm, TitleDetailView, TitleForm } from './finance';
import { Modal, Spinner } from './ui';

/** Lembrete: a conta fica em destaque a partir de N dias antes do vencimento (pedido do proprietário: 2 dias). */
export const REMIND_DAYS = 2;

type List = { totals: { open: string; overdue: string }; items: InstallmentRow[] };
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const cents = (v: string) => Math.round(Number(v) * 100);
const isPaid = (r: InstallmentRow) => cents(r.open_amount) <= 0;
const isSoon = (r: InstallmentRow) => !isPaid(r) && !r.overdue && r.days_to_due <= REMIND_DAYS;
const dueText = (d: number) => (d === 0 ? 'vence hoje' : d === 1 ? 'vence amanhã' : `vence em ${d} dias`);

function monthRange(ym: string) {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${ym}-01`, to: `${ym}-${String(last).padStart(2, '0')}`, label: `${MONTHS[m - 1]!.charAt(0).toUpperCase()}${MONTHS[m - 1]!.slice(1)} de ${y}` };
}
function shiftMonth(ym: string, delta: number) {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Faixa de aviso (topo do Financeiro e do painel): contas vencidas em vermelho e as que vencem em até 2 dias. */
export function BillsReminder({ onOpen }: { onOpen?: () => void }) {
  const { can } = useAuth();
  const limit = useMemo(() => { const d = new Date(`${todayYMD()}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + REMIND_DAYS); return d.toISOString().slice(0, 10); }, []);
  const q = useQuery({
    queryKey: ['fin', 'bills-reminder', limit], enabled: can('finance.view'), refetchInterval: 5 * 60_000,
    queryFn: () => api.get<List>(`/finance/installments${qs({ direction: 'pagar', status: 'abertas', dueTo: limit })}`),
  });
  const items = q.data?.items ?? [];
  const overdue = items.filter((r) => r.overdue);
  const soon = items.filter(isSoon);
  if (!overdue.length && !soon.length) return null;
  const sum = (rs: InstallmentRow[]) => rs.reduce((s, r) => s + cents(r.open_amount), 0) / 100;
  return (
    <div className="mb-4 space-y-2">
      {overdue.length > 0 && (
        <button type="button" onClick={onOpen} className="flex w-full items-center gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-left text-sm text-red-800 hover:bg-red-100">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span><b>{overdue.length} conta{overdue.length > 1 ? 's' : ''} vencida{overdue.length > 1 ? 's' : ''}</b> — {formatMoney(sum(overdue))} em atraso: {overdue.slice(0, 3).map((r) => r.description).join(', ')}{overdue.length > 3 ? '…' : ''}</span>
        </button>
      )}
      {soon.length > 0 && (
        <button type="button" onClick={onOpen} className="flex w-full items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-left text-sm text-amber-900 hover:bg-amber-100">
          <BellRing className="h-4 w-4 shrink-0" />
          <span><b>Lembrete:</b> {soon.map((r) => `${r.description} (${dueText(r.days_to_due)}, ${formatMoney(r.open_amount)})`).join(' · ')}</span>
        </button>
      )}
    </div>
  );
}

function BillRow({ r, canPay, onPay, onOpen }: { r: InstallmentRow; canPay: boolean; onPay: () => void; onOpen: () => void }) {
  const paid = isPaid(r);
  const partial = !paid && cents(r.settled) > 0;
  return (
    <tr className={clsx(r.overdue && 'bg-red-50', isSoon(r) && 'bg-amber-50')}>
      <td className="td whitespace-nowrap tabular-nums">{formatDate(r.due_date)}</td>
      <td className="td">
        <button type="button" className="text-left hover:underline" onClick={onOpen}><div className="font-medium text-ink-900">{r.description}</div></button>
        <div className="text-xs text-slate-500">{[r.counterparty, r.category_name, r.installments_count > 1 ? `parcela ${r.number}/${r.installments_count}` : null].filter(Boolean).join(' · ')}</div>
      </td>
      <td className="td whitespace-nowrap text-right tabular-nums">{formatMoney(r.amount)}</td>
      <td className="td">
        {paid ? (
          <div>
            <span className="inline-flex items-center gap-1 whitespace-nowrap text-sm font-medium text-emerald-700"><CheckCircle2 className="h-4 w-4" /> Paga{r.paid_at ? ` em ${new Date(r.paid_at).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}` : ''}</span>
            {r.paid_account && <div className="text-xs text-slate-500">{r.paid_account}</div>}
          </div>
        ) : r.overdue ? (
          <span className="inline-flex items-center gap-1 text-sm font-semibold text-red-700"><AlertTriangle className="h-4 w-4" /> Vencida há {-r.days_to_due} dia{r.days_to_due === -1 ? '' : 's'}</span>
        ) : isSoon(r) ? (
          <span className="inline-flex items-center gap-1 text-sm font-semibold text-amber-700"><BellRing className="h-4 w-4" /> {dueText(r.days_to_due)}</span>
        ) : (
          <span className="inline-flex items-center gap-1 text-sm text-slate-600"><Clock className="h-4 w-4" /> Em aberto · {dueText(r.days_to_due)}</span>
        )}
        {partial && <div className="text-xs text-slate-500">pago {formatMoney(r.settled)}, falta {formatMoney(r.open_amount)}</div>}
      </td>
      <td className="td whitespace-nowrap text-right">
        {!paid && canPay && <button className={clsx('px-3 py-1 text-xs', r.overdue ? 'btn-primary' : 'btn-secondary')} onClick={onPay}>Marcar como paga</button>}
      </td>
    </tr>
  );
}

/** Contas do mês: o que já foi pago e o que está em aberto, mês a mês, com vencidas em vermelho e lembrete 2 dias antes. */
export function MonthlyBillsTab() {
  const { can } = useAuth();
  const [ym, setYm] = useState(() => todayYMD().slice(0, 7));
  const [filter, setFilter] = useState<'todas' | 'abertas' | 'pagas'>('todas');
  const [pay, setPay] = useState<InstallmentRow | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const r = monthRange(ym);
  const thisMonth = todayYMD().slice(0, 7);
  const q = useQuery({ queryKey: ['fin', 'month-bills', ym], queryFn: () => api.get<List>(`/finance/installments${qs({ direction: 'pagar', status: 'todas', dueFrom: r.from, dueTo: r.to })}`) });
  // contas de meses anteriores que ficaram sem pagar (aparecem no mês atual para não serem esquecidas)
  const prevTo = monthRange(shiftMonth(thisMonth, -1)).to;
  const late = useQuery({ queryKey: ['fin', 'month-bills-late', prevTo], enabled: ym === thisMonth, queryFn: () => api.get<List>(`/finance/installments${qs({ direction: 'pagar', status: 'vencidas', dueTo: prevTo })}`) });

  const items = q.data?.items ?? [];
  const tot = (rs: InstallmentRow[], f: (x: InstallmentRow) => string) => rs.reduce((s, x) => s + cents(f(x)), 0) / 100;
  const total = tot(items, (x) => x.amount);
  const paidSum = tot(items, (x) => x.settled);
  const openSum = tot(items, (x) => x.open_amount);
  const overdueSum = tot(items.filter((x) => x.overdue), (x) => x.open_amount);
  const shown = items.filter((x) => (filter === 'todas' ? true : filter === 'pagas' ? isPaid(x) : !isPaid(x)));
  const canPay = can('finance.manage');
  const lateItems = ym === thisMonth ? late.data?.items ?? [] : [];
  const table = (rows: InstallmentRow[]) => (
    <div className="card overflow-x-auto">
      <table className="min-w-full divide-y divide-slate-200">
        <thead className="bg-slate-50"><tr><th className="th">Vencimento</th><th className="th">Conta</th><th className="th text-right">Valor</th><th className="th">Situação</th><th className="th" /></tr></thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map((x) => <BillRow key={x.id} r={x} canPay={canPay} onPay={() => setPay(x)} onOpen={() => setDetail(x.title_id)} />)}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <button className="btn-ghost px-2" aria-label="Mês anterior" onClick={() => setYm(shiftMonth(ym, -1))}><ChevronLeft className="h-5 w-5" /></button>
          <h2 className="min-w-48 text-center text-lg font-semibold text-ink-900">{r.label}</h2>
          <button className="btn-ghost px-2" aria-label="Próximo mês" onClick={() => setYm(shiftMonth(ym, 1))}><ChevronRight className="h-5 w-5" /></button>
          {ym !== thisMonth && <button className="btn-ghost text-xs" onClick={() => setYm(thisMonth)}>Mês atual</button>}
        </div>
        <div className="flex items-center gap-2">
          <div className="flex rounded-lg border border-slate-300 bg-white p-0.5 text-sm">
            {(['todas', 'abertas', 'pagas'] as const).map((f) => (
              <button key={f} onClick={() => setFilter(f)} className={clsx('rounded-md px-3 py-1', filter === f ? 'bg-brand-600 text-white' : 'text-slate-600 hover:bg-slate-50')}>{f === 'todas' ? 'Todas' : f === 'abertas' ? 'Em aberto' : 'Pagas'}</button>
            ))}
          </div>
          {canPay && <button className="btn-primary" onClick={() => setAdding(true)}><Plus className="h-4 w-4" /> Nova conta</button>}
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-4">
        <div className="card p-4"><div className="text-xs uppercase text-slate-500">Contas do mês</div><div className="mt-1 text-2xl font-bold tabular-nums">{formatMoney(total)}</div><div className="text-xs text-slate-500">{items.length} conta(s)</div></div>
        <div className="card border-emerald-200 p-4"><div className="text-xs uppercase text-emerald-700">Já pago</div><div className="mt-1 text-2xl font-bold tabular-nums text-emerald-700">{formatMoney(paidSum)}</div><div className="text-xs text-slate-500">{items.filter(isPaid).length} paga(s)</div></div>
        <div className="card p-4"><div className="text-xs uppercase text-slate-500">Em aberto</div><div className="mt-1 text-2xl font-bold tabular-nums">{formatMoney(openSum)}</div><div className="text-xs text-slate-500">{items.filter((x) => !isPaid(x)).length} a pagar</div></div>
        <div className={clsx('card p-4', overdueSum > 0 && 'border-red-300 bg-red-50')}><div className={clsx('text-xs uppercase', overdueSum > 0 ? 'text-red-700' : 'text-slate-500')}>Vencido</div><div className={clsx('mt-1 text-2xl font-bold tabular-nums', overdueSum > 0 && 'text-red-700')}>{formatMoney(overdueSum)}</div><div className="text-xs text-slate-500">{items.filter((x) => x.overdue).length} vencida(s)</div></div>
      </div>

      {lateItems.length > 0 && (
        <section>
          <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-red-700"><AlertTriangle className="h-4 w-4" /> Ficaram sem pagar de meses anteriores ({lateItems.length})</h3>
          {table(lateItems)}
        </section>
      )}

      {q.isLoading ? <Spinner /> : !shown.length ? (
        <div className="card px-6 py-10 text-center text-sm text-slate-500">{items.length ? 'Nenhuma conta neste filtro.' : 'Nenhuma conta a pagar com vencimento neste mês.'}</div>
      ) : table(shown)}

      <p className="text-xs text-slate-500">
        Em <b className="text-red-700">vermelho</b>: vencida. Em <b className="text-amber-700">amarelo</b>: vence em até {REMIND_DAYS} dias (o aviso também aparece no topo do Financeiro e no painel).
        As despesas fixas entram aqui sozinhas todo mês. "Marcar como paga" registra o pagamento na conta escolhida; para desfazer, estorne no detalhe da conta.
      </p>

      <Modal open={!!pay} title="Marcar como paga" onClose={() => setPay(null)}>{pay && <SettleForm inst={pay} onDone={() => setPay(null)} />}</Modal>
      <Modal open={!!detail} title="Conta a pagar" onClose={() => setDetail(null)} size="lg">{detail && <TitleDetailView id={detail} onClose={() => setDetail(null)} />}</Modal>
      <Modal open={adding} title="Nova conta a pagar" onClose={() => setAdding(false)} size="lg">{adding && <TitleForm direction="pagar" onDone={() => setAdding(false)} />}</Modal>
    </div>
  );
}
