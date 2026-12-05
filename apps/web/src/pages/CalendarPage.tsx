import { useMemo, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, BellRing, ChevronLeft, ChevronRight, Crown, IceCreamCone, Lock, Plus, Repeat, Undo2, Users } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDate, formatMoney, toDecimal, todayYMD } from '../lib/format';
import { Alert, Field, Modal, PageHeader, Spinner } from '../components/ui';

type Visibility = 'privado' | 'proprietarios' | 'equipe';
type Recurrence = 'nenhuma' | 'semanal' | 'mensal' | 'anual';
export interface CalItem {
  id: string; eventId: string | null; kind: 'evento' | 'pagar' | 'receber' | 'aluguel'; title: string; description: string | null;
  start: string; end: string | null; allDay: boolean; visibility?: Visibility; recurrence?: Recurrence; remindMinutes?: number | null;
  createdByName?: string; canEdit?: boolean; amount?: string; link?: string;
  rental?: { id: string; saleNumber: string | null; returned: boolean };
}
interface EventRow {
  id: string; title: string; description: string | null; starts_at: string; ends_at: string | null; all_day: boolean; visibility: Visibility;
  recurrence: Recurrence; recurrence_until: string | null; remind_minutes: number | null;
}

const WEEK = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const REMIND: [string, string][] = [['', 'Sem lembrete'], ['0', 'Na hora'], ['15', '15 minutos antes'], ['30', '30 minutos antes'], ['60', '1 hora antes'], ['120', '2 horas antes'], ['1440', '1 dia antes'], ['2880', '2 dias antes'], ['10080', '1 semana antes']];
const VIS: Record<Visibility, { label: string; icon: typeof Lock }> = { privado: { label: 'Só eu', icon: Lock }, proprietarios: { label: 'Proprietários', icon: Crown }, equipe: { label: 'Toda a equipe', icon: Users } };
const REC: Record<Recurrence, string> = { nenhuma: 'Não repete', semanal: 'Toda semana', mensal: 'Todo mês', anual: 'Todo ano' };

/** data local (Brasília) AAAA-MM-DD de um ISO */
export const localDay = (iso: string) => new Date(new Date(iso).getTime() - 3 * 3600000).toISOString().slice(0, 10);
const localTime = (iso: string) => new Date(new Date(iso).getTime() - 3 * 3600000).toISOString().slice(11, 16);
const ymd = (y: number, m: number, d: number) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const todayLocal = () => localDay(new Date().toISOString());

export function CalendarPage() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const rentOpen = params.get('aluguel') === 'novo';
  const now = todayLocal();
  const [ym, setYm] = useState({ y: Number(now.slice(0, 4)), m: Number(now.slice(5, 7)) - 1 });
  const [selected, setSelected] = useState(now);
  const [form, setForm] = useState<{ date: string; event?: EventRow } | null>(null);
  const first = new Date(Date.UTC(ym.y, ym.m, 1));
  const startPad = first.getUTCDay();
  const daysIn = new Date(Date.UTC(ym.y, ym.m + 1, 0)).getUTCDate();
  const from = ymd(ym.y, ym.m, 1); const to = ymd(ym.y, ym.m, daysIn);
  const q = useQuery({ queryKey: ['calendar', from, to], queryFn: () => api.get<CalItem[]>(`/calendar?from=${from}&to=${to}`) });
  const byDay = useMemo(() => {
    const m = new Map<string, CalItem[]>();
    for (const i of q.data ?? []) { const d = localDay(i.start); m.set(d, [...(m.get(d) ?? []), i]); }
    return m;
  }, [q.data]);
  const move = (delta: number) => setYm(({ y, m }) => { const n = m + delta; return { y: y + Math.floor(n / 12), m: ((n % 12) + 12) % 12 }; });
  const cells = [...Array(startPad).fill(null), ...Array.from({ length: daysIn }, (_, i) => i + 1)];
  const dayItems = byDay.get(selected) ?? [];
  return (
    <>
      <PageHeader title="Agenda" subtitle="Compromissos, lembretes e vencimentos. Os lembretes aparecem no sistema e como notificação do navegador."
        actions={<><BrowserNotifyButton />
          {can('carts.rent') && <button className="btn-secondary" onClick={() => setParams({ aluguel: 'novo' })}><IceCreamCone className="h-4 w-4" /> Aluguel de carrinho</button>}
          <button className="btn-primary" onClick={() => setForm({ date: selected })}><Plus className="h-4 w-4" /> Novo evento</button></>} />
      <div className="grid gap-4 lg:grid-cols-[1fr_340px]">
        <div className="card p-3">
          <div className="mb-3 flex items-center justify-between">
            <button className="btn-ghost p-2" onClick={() => move(-1)} aria-label="Mês anterior"><ChevronLeft className="h-5 w-5" /></button>
            <div className="text-lg font-semibold">{MONTHS[ym.m]!.charAt(0).toUpperCase() + MONTHS[ym.m]!.slice(1)} de {ym.y}</div>
            <button className="btn-ghost p-2" onClick={() => move(1)} aria-label="Próximo mês"><ChevronRight className="h-5 w-5" /></button>
          </div>
          <div className="grid grid-cols-7 gap-px overflow-hidden rounded-lg bg-slate-200 text-xs">
            {WEEK.map((w) => <div key={w} className="bg-slate-50 py-1 text-center font-semibold text-slate-500">{w}</div>)}
            {cells.map((d, i) => {
              if (!d) return <div key={`p${i}`} className="min-h-[72px] bg-slate-50/60" />;
              const key = ymd(ym.y, ym.m, d); const items = byDay.get(key) ?? [];
              return (
                <button key={key} onClick={() => setSelected(key)} className={clsx('min-h-[72px] bg-white p-1 text-left align-top hover:bg-brand-50/40', key === selected && 'ring-2 ring-inset ring-brand-500')}>
                  <div className={clsx('mb-0.5 inline-flex h-6 w-6 items-center justify-center rounded-full font-semibold', key === now ? 'bg-brand-600 text-white' : 'text-slate-700')}>{d}</div>
                  <div className="space-y-0.5">
                    {items.slice(0, 3).map((it) => (
                      <div key={it.id} className={clsx('truncate rounded px-1 py-0.5 text-[11px]', it.kind === 'pagar' ? 'bg-red-50 text-red-800' : it.kind === 'receber' ? 'bg-emerald-50 text-emerald-800' : it.kind === 'aluguel' ? (it.title.startsWith('ATRASADO') ? 'bg-red-200 text-red-900' : 'bg-amber-100 text-amber-900') : 'bg-sky-100 text-sky-900')}>
                        {!it.allDay && <span className="font-medium">{localTime(it.start)} </span>}{it.title}
                      </div>
                    ))}
                    {items.length > 3 && <div className="text-[11px] text-slate-500">+{items.length - 3}</div>}
                  </div>
                </button>
              );
            })}
          </div>
          {q.isLoading && <div className="mt-2"><Spinner /></div>}
          <div className="mt-2 flex flex-wrap gap-3 text-xs text-slate-500">
            <span><span className="mr-1 inline-block h-2.5 w-2.5 rounded bg-sky-200" />Eventos</span>
            <span><span className="mr-1 inline-block h-2.5 w-2.5 rounded bg-red-200" />Contas a pagar</span>
            <span><span className="mr-1 inline-block h-2.5 w-2.5 rounded bg-emerald-200" />Contas a receber</span>
            <span><span className="mr-1 inline-block h-2.5 w-2.5 rounded bg-amber-200" />Aluguel de carrinho</span>
          </div>
        </div>
        <div className="card p-3">
          <div className="mb-2 flex items-center justify-between">
            <div className="font-semibold">{selected.split('-').reverse().join('/')}</div>
            <button className="btn-secondary py-1 text-xs" onClick={() => setForm({ date: selected })}><Plus className="h-3.5 w-3.5" /> Evento neste dia</button>
          </div>
          {!dayItems.length ? <p className="text-sm text-slate-500">Nada neste dia.</p> : (
            <ul className="divide-y divide-slate-100 text-sm">
              {dayItems.map((it) => <DayItem key={it.id} it={it} onEdit={async () => { if (it.eventId) setForm({ date: selected, event: await api.get<EventRow>(`/calendar/events/${it.eventId}`) }); }} />)}
            </ul>
          )}
        </div>
      </div>
      {can('carts.rent') && <RentedCarts />}
      <Modal open={rentOpen} size="lg" title="Aluguel de carrinho" dismissible={false} onClose={() => setParams({})}>
        {rentOpen && <RentalForm date={selected} onDone={() => setParams({})} />}
      </Modal>
      <Modal open={!!form} title={form?.event ? 'Editar evento' : 'Novo evento'} dismissible={false} onClose={() => setForm(null)}>
        {form && <EventForm date={form.date} event={form.event} onDone={() => setForm(null)} />}
      </Modal>
    </>
  );
}

function DayItem({ it, onEdit }: { it: CalItem; onEdit: () => void }) {
  const V = it.visibility ? VIS[it.visibility] : null;
  return (
    <li className="py-2">
      <div className="flex items-start gap-2">
        <div className="w-12 shrink-0 text-xs font-medium text-slate-500">{it.allDay ? 'dia todo' : localTime(it.start)}</div>
        <div className="min-w-0 flex-1">
          <div className={clsx('font-medium', it.kind === 'pagar' && 'text-red-800', it.kind === 'receber' && 'text-emerald-800', it.kind === 'aluguel' && 'text-amber-900')}>{it.title}</div>
          {it.description && <div className="text-xs text-slate-500">{it.description}</div>}
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
            {it.amount && <span className="font-semibold">{formatMoney(it.amount)}</span>}
            {it.end && !it.allDay && <span>até {localTime(it.end)}</span>}
            {V && <span className="inline-flex items-center gap-0.5"><V.icon className="h-3 w-3" />{V.label}</span>}
            {it.recurrence && it.recurrence !== 'nenhuma' && <span className="inline-flex items-center gap-0.5"><Repeat className="h-3 w-3" />{REC[it.recurrence]}</span>}
            {it.remindMinutes != null && <span className="inline-flex items-center gap-0.5"><Bell className="h-3 w-3" />{REMIND.find(([v]) => v === String(it.remindMinutes))?.[1] ?? `${it.remindMinutes} min antes`}</span>}
            {it.createdByName && it.visibility !== 'privado' && <span>por {it.createdByName}</span>}
          </div>
        </div>
        {it.link && it.kind !== 'aluguel' && <Link to={it.link} className="btn-ghost px-2 py-1 text-xs" title="Abre a conta no Financeiro: lá dá para alterar vencimento/valor ou cancelar (com motivo)">{it.kind === 'evento' ? 'Abrir' : 'Abrir / alterar'}</Link>}
        {it.canEdit && <button className="btn-ghost px-2 py-1 text-xs" onClick={onEdit}>Editar / excluir</button>}
        {it.rental && !it.rental.saleNumber && <RentalActions rental={it.rental} />}
      </div>
      {it.rental?.saleNumber && <div className="ml-14 mt-1 text-[11px] text-slate-500">Faz parte da venda a cliente nº {it.rental.saleNumber}: altere ou cancele pela venda (<Link className="underline" to="/vendas-clientes">Vendas a clientes</Link>).</div>}
      {(it.kind === 'pagar' || it.kind === 'receber') && it.title.includes('Venda a cliente nº') && <div className="ml-14 mt-1 text-[11px] text-slate-500">Conta de venda a cliente: para mudar valores, use "Alterar venda" em <Link className="underline" to="/vendas-clientes">Vendas a clientes</Link>.</div>}
    </li>
  );
}

/** Aluguel avulso na agenda: cancelar a reserva (com motivo) ou registrar a devolução. */
function RentalActions({ rental }: { rental: { id: string; returned: boolean } }) {
  const qc = useQueryClient();
  const done = () => { void qc.invalidateQueries({ queryKey: ['calendar'] }); void qc.invalidateQueries({ queryKey: ['carts'] }); };
  const cancel = useMutation({ mutationFn: (reason: string) => api.post(`/cart-rentals/${rental.id}/cancel`, { reason }), onSuccess: done, onError: (e) => alert(errorMessage(e)) });
  const ret = useMutation({ mutationFn: () => api.post(`/cart-rentals/${rental.id}/return`, { returnedOn: todayYMD() }), onSuccess: done, onError: (e) => alert(errorMessage(e)) });
  if (rental.returned) return null;
  return (
    <>
      <button className="btn-ghost px-2 py-1 text-xs" disabled={ret.isPending} onClick={() => { if (confirm('Registrar a devolução do carrinho hoje?')) ret.mutate(); }}>Devolução</button>
      <button className="btn-ghost px-2 py-1 text-xs text-red-700" disabled={cancel.isPending} onClick={() => { const r = prompt('Motivo do cancelamento da reserva (ex.: lançado errado):'); if (r && r.trim().length >= 3) cancel.mutate(r.trim()); }}>Cancelar</button>
    </>
  );
}

function EventForm({ date, event, onDone }: { date: string; event?: EventRow; onDone: () => void }) {
  const qc = useQueryClient();
  const { user } = useAuth();
  const role = (user as { roleCode?: string } | null)?.roleCode;
  const [f, setF] = useState({
    title: event?.title ?? '', description: event?.description ?? '',
    date: event ? localDay(event.starts_at) : date, time: event && !event.all_day ? localTime(event.starts_at) : '09:00',
    endTime: event?.ends_at && !event.all_day ? localTime(event.ends_at) : '', allDay: event?.all_day ?? false,
    visibility: (event?.visibility ?? 'privado') as Visibility, recurrence: (event?.recurrence ?? 'nenhuma') as Recurrence,
    until: event?.recurrence_until ?? '', remind: event?.remind_minutes != null ? String(event.remind_minutes) : '30',
  });
  const [cancelReason, setCancelReason] = useState('');
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const visOptions = (Object.keys(VIS) as Visibility[]).filter((v) => v === 'privado' || (v === 'equipe' ? role === 'PROPRIETARIO' || role === 'GERENTE' : role === 'PROPRIETARIO') || v === event?.visibility);
  const save = useMutation({
    mutationFn: () => {
      const startsAt = f.allDay ? `${f.date}T00:00:00-03:00` : `${f.date}T${f.time}:00-03:00`;
      const endsAt = !f.allDay && f.endTime ? `${f.date}T${f.endTime}:00-03:00` : null;
      const body = { title: f.title, description: f.description || null, startsAt, endsAt, allDay: f.allDay, visibility: f.visibility, recurrence: f.recurrence,
        recurrenceUntil: f.recurrence !== 'nenhuma' && f.until ? f.until : null, remindMinutes: f.remind === '' ? null : Number(f.remind) };
      return event ? api.put(`/calendar/events/${event.id}`, body) : api.post('/calendar/events', body);
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['calendar'] }); void qc.invalidateQueries({ queryKey: ['reminders'] }); onDone(); },
  });
  const cancel = useMutation({
    mutationFn: () => api.post(`/calendar/events/${event!.id}/cancel`, { reason: cancelReason || null }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['calendar'] }); void qc.invalidateQueries({ queryKey: ['reminders'] }); onDone(); },
  });
  return (
    <form className="space-y-3 text-sm" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
      {save.error && <Alert>{errorMessage(save.error)}</Alert>}
      <Field label="Título *"><input className="input" required minLength={2} maxLength={120} autoFocus value={f.title} onChange={set('title')} placeholder="Ex.: Entrega da Eskimo, reunião, pagar aluguel" /></Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Data"><input type="date" className="input" required value={f.date} onChange={set('date')} /></Field>
        {!f.allDay && <Field label="Início"><input type="time" className="input" required value={f.time} onChange={set('time')} /></Field>}
        {!f.allDay && <Field label="Fim (opcional)"><input type="time" className="input" value={f.endTime} onChange={set('endTime')} /></Field>}
      </div>
      <label className="flex items-center gap-2"><input type="checkbox" checked={f.allDay} onChange={(e) => setF({ ...f, allDay: e.target.checked })} /> Dia inteiro (lembrete às 8h do dia)</label>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Lembrete"><select className="input" value={f.remind} onChange={set('remind')}>{REMIND.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        <Field label="Quem vê"><select className="input" value={f.visibility} onChange={set('visibility')}>{visOptions.map((v) => <option key={v} value={v}>{VIS[v].label}</option>)}</select></Field>
        <Field label="Repetição"><select className="input" value={f.recurrence} onChange={set('recurrence')}>{(Object.keys(REC) as Recurrence[]).map((r) => <option key={r} value={r}>{REC[r]}</option>)}</select></Field>
        {f.recurrence !== 'nenhuma' && <Field label="Repetir até (opcional)"><input type="date" className="input" value={f.until} onChange={set('until')} /></Field>}
      </div>
      <Field label="Descrição"><textarea className="input min-h-[70px]" maxLength={2000} value={f.description} onChange={set('description')} /></Field>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3">
        {event ? (
          <div className="flex items-center gap-2">
            <input className="input w-40 py-1 text-xs" placeholder="Motivo (opcional)" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
            <button type="button" className="btn-danger py-1 text-xs" disabled={cancel.isPending} onClick={() => confirm('Excluir este evento (e as repetições)?') && cancel.mutate()}>Excluir</button>
          </div>
        ) : <span />}
        <div className="flex gap-2">
          <button type="button" className="btn-secondary" onClick={onDone}>Cancelar</button>
          <button className="btn-primary" disabled={save.isPending}>Salvar</button>
        </div>
      </div>
    </form>
  );
}

/** Pede permissão para notificações do navegador (lembretes mesmo com a aba em segundo plano). */
function BrowserNotifyButton() {
  const supported = typeof window !== 'undefined' && 'Notification' in window;
  const [perm, setPerm] = useState(supported ? Notification.permission : 'denied');
  if (!supported) return null;
  if (perm === 'granted') return <span className="hidden items-center gap-1 text-xs text-emerald-700 sm:inline-flex"><BellRing className="h-4 w-4" /> Notificações do navegador ativas</span>;
  return (
    <button className="btn-secondary" disabled={perm === 'denied'} title={perm === 'denied' ? 'Bloqueadas no navegador: libere nas configurações do site' : ''}
      onClick={async () => setPerm(await Notification.requestPermission())}>
      <Bell className="h-4 w-4" /> {perm === 'denied' ? 'Notificações bloqueadas' : 'Ativar notificações'}
    </button>
  );
}

// ------------------------------------------------------------------ aluguel de carrinho (todos os perfis)
interface RentalLite { id: string; renter_name: string; renter_phone: string | null; started_on: string; expected_return: string | null }
interface RentableCart { id: string; code: string; name: string; status: string; physical_location: string | null; rentals: RentalLite[] | null }
interface AvailCart { id: string; code: string; name: string; physical_location: string | null; conflict: { renter_name: string; started_on: string; until: string | null } | null }
const BILLING: [string, string][] = [['', '—'], ['diaria', 'Diária'], ['semanal', 'Semanal'], ['quinzenal', 'Quinzenal'], ['mensal', 'Mensal'], ['avulso', 'Avulso']];

function RentalForm({ date, onDone }: { date: string; onDone: () => void }) {
  const qc = useQueryClient();
  const { can } = useAuth();
  const [key] = useState(() => crypto.randomUUID());
  const [f, setF] = useState({ cartId: '', renterName: '', renterPhone: '', renterDocument: '', startedOn: date, expectedReturn: '', amount: '', billingPeriod: 'diaria', notes: '', createReceivable: false });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  // aluguel por dia: só os carrinhos livres em todos os dias escolhidos
  const until = f.expectedReturn && f.expectedReturn >= f.startedOn ? f.expectedReturn : f.startedOn;
  const carts = useQuery({ queryKey: ['carts', 'availability', f.startedOn, until], queryFn: () => api.get<AvailCart[]>(`/carts/availability?from=${f.startedOn}&to=${until}`), enabled: !!f.startedOn });
  const free = (carts.data ?? []).filter((c) => !c.conflict);
  const busy = (carts.data ?? []).filter((c) => c.conflict);
  const m = useMutation({
    mutationFn: () => api.post(`/carts/${f.cartId}/rentals`, {
      idempotencyKey: key, renterName: f.renterName, renterPhone: f.renterPhone || null, renterDocument: f.renterDocument || null,
      startedOn: f.startedOn, expectedReturn: f.expectedReturn || null, amount: f.amount.trim() ? toDecimal(f.amount) : null,
      billingPeriod: f.billingPeriod || null, notes: f.notes || null, createReceivable: f.createReceivable && !!f.amount.trim(),
    }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['calendar'] }); void qc.invalidateQueries({ queryKey: ['carts'] }); onDone(); },
  });
  return (
    <form className="space-y-3 text-sm" onSubmit={(e: FormEvent) => { e.preventDefault(); m.mutate(); }}>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Retirada (dia) *"><input type="date" className="input" required value={f.startedOn} onChange={(e) => setF({ ...f, startedOn: e.target.value, cartId: '' })} /></Field>
        <Field label="Devolução prevista" hint="Em branco = só 1 dia"><input type="date" className="input" min={f.startedOn} value={f.expectedReturn} onChange={(e) => setF({ ...f, expectedReturn: e.target.value, cartId: '' })} /></Field>
      </div>
      {carts.isLoading ? <Spinner /> : (
        <>
          <Field label={`Carrinho * — ${free.length} livre(s) ${until === f.startedOn ? `em ${formatDate(f.startedOn)}` : `de ${formatDate(f.startedOn)} a ${formatDate(until)}`}`}>
            <select className="input" required value={f.cartId} onChange={set('cartId')}>
              <option value="">Selecione…</option>
              {free.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}{c.physical_location ? ` (${c.physical_location})` : ''}</option>)}
            </select>
          </Field>
          {!free.length && <Alert kind="warning">Nenhum carrinho livre nesses dias.</Alert>}
          {busy.length > 0 && <p className="text-xs text-slate-500">Reservados nesses dias: {busy.map((c) => `${c.code} (${c.conflict!.renter_name})`).join(', ')}.</p>}
        </>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Locatário (nome) *"><input className="input" required minLength={2} maxLength={120} value={f.renterName} onChange={set('renterName')} /></Field>
        <Field label="Telefone"><input className="input" value={f.renterPhone} onChange={set('renterPhone')} /></Field>
        <Field label="Valor (R$)"><input className="input" inputMode="decimal" value={f.amount} onChange={set('amount')} placeholder="opcional" /></Field>
        <Field label="Cobrança"><select className="input" value={f.billingPeriod} onChange={set('billingPeriod')}>{BILLING.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        <Field label="CPF/CNPJ do locatário"><input className="input" value={f.renterDocument} onChange={set('renterDocument')} placeholder="opcional" /></Field>
      </div>
      <Field label="Observação"><input className="input" maxLength={500} value={f.notes} onChange={set('notes')} /></Field>
      {can('finance.manage') && <label className="flex items-center gap-2"><input type="checkbox" checked={f.createReceivable} onChange={(e) => setF({ ...f, createReceivable: e.target.checked })} /> Lançar o valor em Contas a receber</label>}
      <p className="text-xs text-slate-500">A retirada e a devolução prevista aparecem na agenda para todos. O valor só aparece para o financeiro e para quem lançou.</p>
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={onDone}>Cancelar</button>
        <button className="btn-primary" disabled={!f.cartId || m.isPending}>Registrar aluguel</button>
      </div>
    </form>
  );
}

function RentedCarts() {
  const qc = useQueryClient();
  const carts = useQuery({ queryKey: ['carts', 'rentable'], queryFn: () => api.get<RentableCart[]>('/carts/rentable') });
  const [ret, setRet] = useState<{ code: string; r: RentalLite } | null>(null);
  const [returnedOn, setReturnedOn] = useState(todayLocal());
  const [notes, setNotes] = useState('');
  const m = useMutation({
    mutationFn: () => api.post(`/cart-rentals/${ret!.r.id}/return`, { returnedOn, returnNotes: notes || null }),
    onSuccess: () => { setRet(null); setNotes(''); void qc.invalidateQueries({ queryKey: ['carts'] }); void qc.invalidateQueries({ queryKey: ['calendar'] }); },
  });
  const today = todayLocal();
  const all = (carts.data ?? []).flatMap((c) => (c.rentals ?? []).map((r) => ({ cart: c, r })));
  const rented = all.filter((x) => x.r.started_on <= today);
  const next = all.filter((x) => x.r.started_on > today).sort((a, b) => a.r.started_on.localeCompare(b.r.started_on));
  const [cancel, setCancel] = useState<{ code: string; r: RentalLite } | null>(null);
  const [reason, setReason] = useState('');
  const cm = useMutation({
    mutationFn: () => api.post(`/cart-rentals/${cancel!.r.id}/cancel`, { reason }),
    onSuccess: () => { setCancel(null); setReason(''); void qc.invalidateQueries({ queryKey: ['carts'] }); void qc.invalidateQueries({ queryKey: ['calendar'] }); },
  });
  return (
    <div className="card mt-4 p-3">
      <div className="mb-2 font-semibold">Carrinhos alugados agora ({rented.length})</div>
      <DayAvailability />
      {!rented.length ? <p className="text-sm text-slate-500">Nenhum carrinho alugado.</p> : (
        <ul className="divide-y divide-slate-100 text-sm">
          {rented.map(({ cart: c, r }) => {
            const late = !!r.expected_return && r.expected_return < today;
            return (
              <li key={r.id} className="flex flex-wrap items-center gap-2 py-2">
                <span className="font-medium">{c.code}</span><span>— {r.renter_name}{r.renter_phone ? ` · ${r.renter_phone}` : ''}</span>
                <span className="text-xs text-slate-500">desde {formatDate(r.started_on)}{r.expected_return ? ` · devolução ${formatDate(r.expected_return)}` : ''}</span>
                {late && <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs text-red-700">atrasado</span>}
                <button className="btn-secondary ml-auto px-2 py-1 text-xs" onClick={() => { setRet({ code: c.code, r }); setReturnedOn(todayLocal()); }}><Undo2 className="h-3.5 w-3.5" /> Registrar devolução</button>
              </li>
            );
          })}
        </ul>
      )}
      {next.length > 0 && (
        <>
          <div className="mb-1 mt-3 font-semibold">Próximas reservas ({next.length})</div>
          <ul className="divide-y divide-slate-100 text-sm">
            {next.map(({ cart: c, r }) => (
              <li key={r.id} className="flex flex-wrap items-center gap-2 py-2">
                <span className="font-medium">{c.code}</span><span>— {r.renter_name}{r.renter_phone ? ` · ${r.renter_phone}` : ''}</span>
                <span className="text-xs text-slate-500">{formatDate(r.started_on)}{r.expected_return && r.expected_return !== r.started_on ? ` a ${formatDate(r.expected_return)}` : ''}</span>
                <button className="btn-ghost ml-auto px-2 py-1 text-xs text-red-700" onClick={() => setCancel({ code: c.code, r })}>Cancelar reserva</button>
              </li>
            ))}
          </ul>
        </>
      )}
      <Modal open={!!cancel} title={`Cancelar reserva — ${cancel?.code ?? ''}`} onClose={() => setCancel(null)}>
        {cancel && (
          <form className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); cm.mutate(); }}>
            {cm.error && <Alert>{errorMessage(cm.error)}</Alert>}
            <p>{cancel.r.renter_name} — {formatDate(cancel.r.started_on)}. Os dias voltam a ficar livres; a reserva fica no histórico como cancelada.</p>
            <Field label="Motivo *"><input className="input" autoFocus required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
            <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => setCancel(null)}>Voltar</button><button className="btn-danger" disabled={cm.isPending}>Cancelar reserva</button></div>
          </form>
        )}
      </Modal>
      <Modal open={!!ret} title={`Devolução — ${ret?.code ?? ''}`} onClose={() => setRet(null)}>
        {ret && (
          <form className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
            {m.error && <Alert>{errorMessage(m.error)}</Alert>}
            <p>{ret.r.renter_name} — retirado em {formatDate(ret.r.started_on)}.</p>
            <Field label="Data da devolução"><input type="date" className="input" required min={ret.r.started_on} max={todayLocal()} value={returnedOn} onChange={(e) => setReturnedOn(e.target.value)} /></Field>
            <Field label="Observação (estado do carrinho, etc.)"><input className="input" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
            <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => setRet(null)}>Cancelar</button><button className="btn-primary" disabled={m.isPending}>Registrar devolução</button></div>
          </form>
        )}
      </Modal>
    </div>
  );
}

/** Faixa com os carrinhos livres nos próximos 14 dias. */
function DayAvailability() {
  const today = todayLocal();
  const end = new Date(`${today}T12:00:00Z`); end.setUTCDate(end.getUTCDate() + 13);
  const q = useQuery({ queryKey: ['carts', 'availability', 'days', today], queryFn: () => api.get<{ day: string; total: number; free: number }[]>(`/carts/availability/days?from=${today}&to=${end.toISOString().slice(0, 10)}`) });
  if (!q.data?.length) return null;
  return (
    <div className="mb-2 flex gap-1 overflow-x-auto pb-1">
      {q.data.map((d) => (
        <div key={d.day} className="min-w-[56px] rounded border border-slate-200 px-1.5 py-1 text-center text-[11px]">
          <div className="text-slate-500">{d.day.slice(8, 10)}/{d.day.slice(5, 7)}</div>
          <div className={clsx('font-bold', d.free === 0 ? 'text-red-700' : d.free < d.total ? 'text-amber-700' : 'text-emerald-700')}>{d.free}/{d.total}</div>
        </div>
      ))}
    </div>
  );
}
