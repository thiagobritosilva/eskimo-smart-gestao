import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, BellRing, ChevronLeft, ChevronRight, Lock, Plus, Repeat, Users, Crown } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatMoney } from '../lib/format';
import { Alert, Field, Modal, PageHeader, Spinner } from '../components/ui';

type Visibility = 'privado' | 'proprietarios' | 'equipe';
type Recurrence = 'nenhuma' | 'semanal' | 'mensal' | 'anual';
export interface CalItem {
  id: string; eventId: string | null; kind: 'evento' | 'pagar' | 'receber'; title: string; description: string | null;
  start: string; end: string | null; allDay: boolean; visibility?: Visibility; recurrence?: Recurrence; remindMinutes?: number | null;
  createdByName?: string; canEdit?: boolean; amount?: string; link?: string;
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
        actions={<><BrowserNotifyButton /><button className="btn-primary" onClick={() => setForm({ date: selected })}><Plus className="h-4 w-4" /> Novo evento</button></>} />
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
                      <div key={it.id} className={clsx('truncate rounded px-1 py-0.5 text-[11px]', it.kind === 'pagar' ? 'bg-red-50 text-red-800' : it.kind === 'receber' ? 'bg-emerald-50 text-emerald-800' : 'bg-sky-100 text-sky-900')}>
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
          <div className={clsx('font-medium', it.kind === 'pagar' && 'text-red-800', it.kind === 'receber' && 'text-emerald-800')}>{it.title}</div>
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
        {it.link && <Link to={it.link} className="btn-ghost px-2 py-1 text-xs">Abrir</Link>}
        {it.canEdit && <button className="btn-ghost px-2 py-1 text-xs" onClick={onEdit}>Editar</button>}
      </div>
    </li>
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
