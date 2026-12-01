import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool } from '../../db/pool.js';
import { actorOf } from '../../lib/actor.js';
import { requireAuth } from '../../lib/http.js';
import { parse, uuidSchema } from '../../lib/validation.js';
import * as svc from './calendar.service.js';

const event = z.object({
  title: z.string().trim().min(2, 'Informe o título.').max(120),
  description: z.string().max(2000).nullable().optional(),
  startsAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }).nullable().optional(),
  allDay: z.boolean().optional(),
  visibility: z.enum(['privado', 'proprietarios', 'equipe']).optional(),
  recurrence: z.enum(['nenhuma', 'semanal', 'mensal', 'anual']).optional(),
  recurrenceUntil: z.string().date().nullable().optional(),
  remindMinutes: z.number().int().min(0).max(43200).nullable().optional(),
});

export async function calendarRoutes(app: FastifyInstance) {
  const auth = requireAuth();
  app.get('/calendar', { preHandler: auth }, async (req) => {
    const q = parse(z.object({ from: z.string().date(), to: z.string().date() }), req.query);
    return svc.listCalendar(actorOf(req), q.from, q.to);
  });
  app.get('/calendar/reminders', { preHandler: auth }, async (req) => svc.dueReminders(getPool(), actorOf(req)));
  app.post('/calendar/reminders/dismiss', { preHandler: auth }, async (req) => {
    const b = parse(z.object({ eventId: uuidSchema, occurrenceStart: z.string().datetime({ offset: true }) }), req.body);
    return svc.dismissReminder(actorOf(req), b.eventId, b.occurrenceStart);
  });
  app.post('/calendar/events', { preHandler: auth }, async (req, reply) => {
    reply.code(201);
    return svc.createEvent(actorOf(req), parse(event, req.body));
  });
  app.get('/calendar/events/:id', { preHandler: auth }, async (req) => svc.getEvent(actorOf(req), parse(z.object({ id: uuidSchema }), req.params).id));
  app.put('/calendar/events/:id', { preHandler: auth }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    return svc.updateEvent(actorOf(req), id, parse(event, req.body));
  });
  app.post('/calendar/events/:id/cancel', { preHandler: auth }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    const { reason } = parse(z.object({ reason: z.string().max(300).nullable().optional() }), req.body ?? {});
    return svc.cancelEvent(actorOf(req), id, reason ?? null);
  });
}
