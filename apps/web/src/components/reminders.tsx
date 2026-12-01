import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing, X } from 'lucide-react';
import { api } from '../lib/api';

interface Reminder { id: string; eventId: string; title: string; description: string | null; start: string; allDay: boolean; occurrenceStart: string }
const fmt = (r: Reminder) => new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', ...(r.allDay ? { dateStyle: 'short' } : { dateStyle: 'short', timeStyle: 'short' }) } as Intl.DateTimeFormatOptions).format(new Date(r.start));

/** Lembretes da agenda: consulta a cada minuto; mostra no canto da tela e (se permitido) como notificação do navegador. */
export function ReminderNotifier() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['reminders'], queryFn: () => api.get<Reminder[]>('/calendar/reminders'), refetchInterval: 60_000, refetchIntervalInBackground: true });
  const dismiss = useMutation({
    mutationFn: (r: Reminder) => api.post('/calendar/reminders/dismiss', { eventId: r.eventId, occurrenceStart: r.occurrenceStart }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['reminders'] }); void qc.invalidateQueries({ queryKey: ['alerts'] }); },
  });
  useEffect(() => {
    if (!q.data?.length || !('Notification' in window) || Notification.permission !== 'granted') return;
    for (const r of q.data) {
      const key = `lembrete:${r.id}`;
      let shown = false;
      try { shown = !!localStorage.getItem(key); } catch { /* sem armazenamento */ }
      if (shown) continue;
      try {
        const n = new Notification(r.title, { body: `${fmt(r)}${r.description ? ` — ${r.description}` : ''}`, tag: key, icon: '/favicon.png' });
        n.onclick = () => { window.focus(); window.location.assign('/agenda'); };
        localStorage.setItem(key, '1');
      } catch { /* navegador sem suporte */ }
    }
  }, [q.data]);
  if (!q.data?.length) return null;
  return (
    <div className="fixed bottom-4 right-4 z-50 w-80 max-w-[calc(100vw-2rem)] space-y-2 print:hidden" role="status" aria-live="polite">
      {q.data.slice(0, 3).map((r) => (
        <div key={r.id} className="rounded-xl border border-amber-200 bg-white p-3 shadow-lg">
          <div className="flex items-start gap-2">
            <BellRing className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-ink-900">{r.title}</div>
              <div className="text-xs text-slate-600">{fmt(r)}{r.allDay ? ' · dia inteiro' : ''}</div>
              {r.description && <div className="mt-0.5 line-clamp-2 text-xs text-slate-500">{r.description}</div>}
              <div className="mt-2 flex gap-2">
                <Link to="/agenda" className="btn-secondary px-2 py-1 text-xs">Ver agenda</Link>
                <button className="btn-ghost px-2 py-1 text-xs" disabled={dismiss.isPending} onClick={() => dismiss.mutate(r)}>Dispensar</button>
              </div>
            </div>
            <button className="text-slate-400 hover:text-slate-600" aria-label="Dispensar" onClick={() => dismiss.mutate(r)}><X className="h-4 w-4" /></button>
          </div>
        </div>
      ))}
      {q.data.length > 3 && <Link to="/agenda" className="block text-right text-xs font-medium text-brand-700">+{q.data.length - 3} lembrete(s)</Link>}
    </div>
  );
}
