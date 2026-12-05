import { getPool, withTransaction, type Queryable } from '../../db/pool.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import type { Actor } from '../stock/stock.service.js';
import { rentalsForCalendar } from '../stock/carts.service.js';

/**
 * Agenda: eventos com lembretes. Fuso de Brasília (UTC−3, sem horário de verão).
 * Visibilidade: "privado" (só o autor), "proprietarios" (Proprietários) e "equipe" (todos os usuários).
 * Vencimentos de contas a pagar/receber aparecem automaticamente para quem vê o Financeiro.
 */
export type Visibility = 'privado' | 'proprietarios' | 'equipe';
export type Recurrence = 'nenhuma' | 'semanal' | 'mensal' | 'anual';
export interface EventInput {
  title: string; description?: string | null; startsAt: string; endsAt?: string | null; allDay?: boolean;
  visibility?: Visibility; recurrence?: Recurrence; recurrenceUntil?: string | null; remindMinutes?: number | null;
}
interface EventRow {
  id: string; title: string; description: string | null; starts_at: Date; ends_at: Date | null; all_day: boolean; visibility: Visibility;
  recurrence: Recurrence; recurrence_until: string | null; remind_minutes: number | null; created_by: string; created_by_name: string;
}
export interface Occurrence {
  id: string; eventId: string | null; kind: 'evento' | 'pagar' | 'receber' | 'aluguel'; title: string; description: string | null;
  start: string; end: string | null; allDay: boolean; visibility?: Visibility; recurrence?: Recurrence; remindMinutes?: number | null;
  createdBy?: string; createdByName?: string; canEdit?: boolean; amount?: string; link?: string;
  /** aluguel de carrinho: ações na agenda (cancelar / devolução); ligado a venda → altera pela venda */
  rental?: { id: string; saleNumber: string | null; returned: boolean };
}

const OWNER = 'PROPRIETARIO';
const TZ_MS = 3 * 3600 * 1000; // Brasília = UTC−3
const isOwner = (a: Actor) => a.roleCode === OWNER;
const canShareTeam = (a: Actor) => a.roleCode === OWNER || a.roleCode === 'GERENTE';

const VISIBLE = `(e.created_by = $1 OR e.visibility = 'equipe' OR (e.visibility = 'proprietarios' AND $2::boolean))`;

function checkVisibility(actor: Actor, v: Visibility) {
  if (v === 'proprietarios' && !isOwner(actor)) throw Errors.forbidden('Só Proprietários criam eventos para os Proprietários.');
  if (v === 'equipe' && !canShareTeam(actor)) throw Errors.forbidden('Só Proprietário ou Gerente criam eventos para toda a equipe.');
}

/** Ocorrências de um evento entre [from, to) (repetição calculada no horário de Brasília). */
export function occurrences(e: Pick<EventRow, 'starts_at' | 'ends_at' | 'recurrence' | 'recurrence_until'>, from: Date, to: Date): { start: Date; end: Date | null }[] {
  const dur = e.ends_at ? e.ends_at.getTime() - e.starts_at.getTime() : null;
  const until = e.recurrence_until ? new Date(`${e.recurrence_until}T23:59:59-03:00`) : null;
  const out: { start: Date; end: Date | null }[] = [];
  const local0 = new Date(e.starts_at.getTime() - TZ_MS); // relógio de Brasília em campos UTC
  const day0 = local0.getUTCDate();
  for (let n = 0; n < 2000; n++) {
    let local: Date;
    if (e.recurrence === 'nenhuma') { if (n > 0) break; local = local0; }
    else if (e.recurrence === 'semanal') local = new Date(local0.getTime() + n * 7 * 86400000);
    else {
      const months = e.recurrence === 'mensal' ? n : n * 12;
      const y = local0.getUTCFullYear() + Math.floor((local0.getUTCMonth() + months) / 12);
      const m = (local0.getUTCMonth() + months) % 12;
      const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      local = new Date(Date.UTC(y, m, Math.min(day0, last), local0.getUTCHours(), local0.getUTCMinutes()));
    }
    const start = new Date(local.getTime() + TZ_MS);
    if (start >= to || (until && start > until)) break;
    const end = dur != null ? new Date(start.getTime() + dur) : null;
    if ((end ?? start) >= from) out.push({ start, end });
  }
  return out;
}

async function loadVisible(db: Queryable, actor: Actor, to: Date) {
  return (await db.query<EventRow>(
    `SELECT e.id, e.title, e.description, e.starts_at, e.ends_at, e.all_day, e.visibility, e.recurrence, e.recurrence_until::text,
            e.remind_minutes, e.created_by, u.name AS created_by_name
     FROM calendar_events e JOIN users u ON u.id = e.created_by
     WHERE e.cancelled_at IS NULL AND ${VISIBLE} AND e.starts_at < $3`, [actor.userId, isOwner(actor), to],
  )).rows;
}

const canEdit = (actor: Actor, e: { created_by: string; visibility: Visibility }) =>
  e.created_by === actor.userId || (e.visibility !== 'privado' && isOwner(actor));

export async function listCalendar(actor: Actor, from: string, to: string) {
  const f = new Date(`${from}T00:00:00-03:00`); const t = new Date(`${to}T23:59:59-03:00`);
  if (!(f < t) || t.getTime() - f.getTime() > 400 * 86400000) throw Errors.badRequest('Período inválido (máximo de 400 dias).');
  const db = getPool();
  const items: Occurrence[] = [];
  for (const e of await loadVisible(db, actor, t)) {
    for (const o of occurrences(e, f, t)) {
      items.push({
        id: `${e.id}:${o.start.toISOString()}`, eventId: e.id, kind: 'evento', title: e.title, description: e.description,
        start: o.start.toISOString(), end: o.end?.toISOString() ?? null, allDay: e.all_day, visibility: e.visibility, recurrence: e.recurrence,
        remindMinutes: e.remind_minutes, createdBy: e.created_by, createdByName: e.created_by_name, canEdit: canEdit(actor, e),
      });
    }
  }
  if (actor.permissions.includes('finance.view')) {
    const { rows } = await db.query<{ id: string; title_id: string; direction: 'pagar' | 'receber'; description: string; counterparty: string | null; due: string; open: string }>(
      `SELECT i.id, t.id AS title_id, t.direction, t.description, t.counterparty, i.due_date::text AS due, (i.amount - i.settled)::text AS open
       FROM financial_installments i JOIN financial_titles t ON t.id = i.title_id
       WHERE t.status <> 'cancelado' AND i.settled < i.amount AND i.due_date BETWEEN $1::date AND $2::date
       ORDER BY i.due_date LIMIT 1000`, [from, to],
    );
    for (const r of rows) {
      items.push({
        id: `fin:${r.id}`, eventId: null, kind: r.direction, title: `${r.direction === 'pagar' ? 'Pagar' : 'Receber'}: ${r.description}`,
        description: r.counterparty, start: new Date(`${r.due}T00:00:00-03:00`).toISOString(), end: null, allDay: true, amount: r.open,
        link: `/financeiro?aba=${r.direction === 'pagar' ? 'pagar' : 'receber'}&titulo=${r.title_id}`,
      });
    }
  }
  if (actor.permissions.includes('carts.rent')) {
    const today = new Date(Date.now() - TZ_MS).toISOString().slice(0, 10);
    const day = (d: string) => new Date(`${d}T00:00:00-03:00`).toISOString();
    const inRange = (d: string) => d >= from && d <= to;
    const seesValue = (r: { created_by: string }) => actor.permissions.includes('finance.view') || r.created_by === actor.userId;
    for (const r of await rentalsForCalendar(from, to)) {
      const who = `${r.cart_code} — ${r.renter_name}`;
      const desc = [r.renter_phone ? `Tel. ${r.renter_phone}` : null, r.notes].filter(Boolean).join(' · ') || null;
      const amount = r.amount && seesValue(r) ? r.amount : undefined;
      const end = r.returned_on ?? r.expected_return;
      const oneDay = !!end && end === r.started_on;
      if (inRange(r.started_on)) {
        const tag = oneDay ? (r.returned_on ? ' (1 dia · devolvido)' : ' (1 dia)') : ' (retirada)';
        items.push({ id: `aluguel:${r.id}:retirada`, eventId: null, kind: 'aluguel', title: `Aluguel ${who}${tag}`, description: desc, start: day(r.started_on), end: null, allDay: true, amount, link: '/agenda?aluguel=1', rental: { id: r.id, saleNumber: r.sale_number, returned: !!r.returned_on } });
      }
      if (!oneDay) {
        if (r.returned_on) {
          if (inRange(r.returned_on)) items.push({ id: `aluguel:${r.id}:devolvido`, eventId: null, kind: 'aluguel', title: `Devolvido ${who}`, description: desc, start: day(r.returned_on), end: null, allDay: true, link: '/agenda?aluguel=1', rental: { id: r.id, saleNumber: r.sale_number, returned: true } });
        } else if (r.expected_return && inRange(r.expected_return)) {
          const late = r.expected_return < today;
          items.push({ id: `aluguel:${r.id}:previsto`, eventId: null, kind: 'aluguel', title: `${late ? 'ATRASADO — ' : ''}Devolução prevista ${who}`, description: desc, start: day(r.expected_return), end: null, allDay: true, link: '/agenda?aluguel=1', rental: { id: r.id, saleNumber: r.sale_number, returned: false } });
        }
      }
    }
  }
  items.sort((a, b) => a.start.localeCompare(b.start) || Number(b.allDay) - Number(a.allDay));
  return items;
}

/** Lembretes vencidos agora (e ainda não dispensados) para o usuário. Dia inteiro: base às 08:00. */
export async function dueReminders(db: Queryable, actor: Actor, now = new Date()) {
  const from = new Date(now.getTime() - 2 * 86400000);
  const to = new Date(now.getTime() + 31 * 86400000);
  const out: (Occurrence & { remindAt: string; occurrenceStart: string })[] = [];
  const events = (await loadVisible(db, actor, to)).filter((e) => e.remind_minutes != null);
  if (!events.length) return out;
  const dismissed = new Set((await db.query<{ k: string }>(
    `SELECT event_id || '|' || occurrence_start::text AS k FROM calendar_reminder_dismissals WHERE user_id = $1 AND occurrence_start > now() - interval '3 days'`, [actor.userId],
  )).rows.map((r) => r.k));
  const dismissedKeys = new Set([...dismissed].map((k) => { const [id, ts] = k.split('|'); return `${id}|${new Date(ts!).toISOString()}`; }));
  for (const e of events) {
    for (const o of occurrences(e, from, to)) {
      const base = e.all_day ? new Date(o.start.getTime() + 8 * 3600000) : o.start; // dia inteiro: 08:00
      const remindAt = new Date(base.getTime() - e.remind_minutes! * 60000);
      const expires = e.all_day ? new Date(o.start.getTime() + 86400000) : new Date((o.end ?? o.start).getTime() + 3600000);
      if (now < remindAt || now > expires) continue;
      if (dismissedKeys.has(`${e.id}|${o.start.toISOString()}`)) continue;
      out.push({
        id: `${e.id}:${o.start.toISOString()}`, eventId: e.id, kind: 'evento', title: e.title, description: e.description,
        start: o.start.toISOString(), end: o.end?.toISOString() ?? null, allDay: e.all_day, visibility: e.visibility,
        remindMinutes: e.remind_minutes, createdByName: e.created_by_name, remindAt: remindAt.toISOString(), occurrenceStart: o.start.toISOString(),
      });
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

export async function dismissReminder(actor: Actor, eventId: string, occurrenceStart: string) {
  const db = getPool();
  const e = (await db.query(`SELECT 1 FROM calendar_events e WHERE e.id = $3 AND ${VISIBLE}`, [actor.userId, isOwner(actor), eventId])).rows[0];
  if (!e) throw Errors.notFound('Evento não encontrado.');
  await db.query(
    `INSERT INTO calendar_reminder_dismissals (user_id, event_id, occurrence_start) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [actor.userId, eventId, occurrenceStart],
  );
  return { dismissed: true };
}

function normalize(input: EventInput) {
  const start = new Date(input.startsAt);
  if (Number.isNaN(start.getTime())) throw Errors.badRequest('Data/hora de início inválida.');
  const end = input.endsAt ? new Date(input.endsAt) : null;
  if (end && (Number.isNaN(end.getTime()) || end < start)) throw Errors.badRequest('O fim não pode ser antes do início.');
  if (input.recurrenceUntil && input.recurrenceUntil < new Date(start.getTime() - TZ_MS).toISOString().slice(0, 10)) throw Errors.badRequest('"Repetir até" antes do início.');
  return { start, end };
}

const SELECT_ONE = `SELECT e.*, e.recurrence_until::text AS recurrence_until FROM calendar_events e WHERE e.id = $1`;

export async function getEvent(actor: Actor, id: string) {
  const e = (await getPool().query(`SELECT e.*, e.recurrence_until::text AS recurrence_until FROM calendar_events e WHERE e.id = $3 AND e.cancelled_at IS NULL AND ${VISIBLE}`, [actor.userId, isOwner(actor), id])).rows[0];
  if (!e) throw Errors.notFound('Evento não encontrado.');
  return e;
}

export async function createEvent(actor: Actor, input: EventInput) {
  const v = input.visibility ?? 'privado';
  checkVisibility(actor, v);
  const { start, end } = normalize(input);
  return withTransaction(async (db) => {
    const id = (await db.query<{ id: string }>(
      `INSERT INTO calendar_events (title, description, starts_at, ends_at, all_day, visibility, recurrence, recurrence_until, remind_minutes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [input.title.trim(), input.description?.trim() || null, start, end, !!input.allDay, v, input.recurrence ?? 'nenhuma',
        input.recurrence && input.recurrence !== 'nenhuma' ? input.recurrenceUntil ?? null : null, input.remindMinutes ?? null, actor.userId],
    )).rows[0]!.id;
    const after = (await db.query(SELECT_ONE, [id])).rows[0];
    await writeAudit(db, actor.audit, { action: 'calendar.event_created', entity: 'calendar_event', entityId: id, after });
    return after;
  });
}

export async function updateEvent(actor: Actor, id: string, input: EventInput) {
  return withTransaction(async (db) => {
    const before = (await db.query(`${SELECT_ONE} FOR UPDATE`, [id])).rows[0];
    if (!before || before.cancelled_at) throw Errors.notFound('Evento não encontrado.');
    if (!canEdit(actor, before)) throw Errors.forbidden('Você não pode alterar este evento.');
    const v = input.visibility ?? before.visibility;
    if (v !== before.visibility) checkVisibility(actor, v);
    const { start, end } = normalize(input);
    await db.query(
      `UPDATE calendar_events SET title = $2, description = $3, starts_at = $4, ends_at = $5, all_day = $6, visibility = $7, recurrence = $8,
              recurrence_until = $9, remind_minutes = $10 WHERE id = $1`,
      [id, input.title.trim(), input.description?.trim() || null, start, end, !!input.allDay, v, input.recurrence ?? 'nenhuma',
        input.recurrence && input.recurrence !== 'nenhuma' ? input.recurrenceUntil ?? null : null, input.remindMinutes ?? null],
    );
    const after = (await db.query(SELECT_ONE, [id])).rows[0];
    await writeAudit(db, actor.audit, { action: 'calendar.event_updated', entity: 'calendar_event', entityId: id, before, after });
    return after;
  });
}

export async function cancelEvent(actor: Actor, id: string, reason: string | null) {
  return withTransaction(async (db) => {
    const before = (await db.query(`${SELECT_ONE} FOR UPDATE`, [id])).rows[0];
    if (!before || before.cancelled_at) throw Errors.notFound('Evento não encontrado.');
    if (!canEdit(actor, before)) throw Errors.forbidden('Você não pode excluir este evento.');
    await db.query(`UPDATE calendar_events SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, actor.userId, reason?.trim() || null]);
    await writeAudit(db, actor.audit, { action: 'calendar.event_cancelled', entity: 'calendar_event', entityId: id, before, metadata: { reason } });
    return { cancelled: true };
  });
}
