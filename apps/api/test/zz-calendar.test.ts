import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool } from '../src/db/pool.js';
import { occurrences } from '../src/modules/calendar/calendar.service.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
let gerente: { cookie: string; id: string };
let func: { cookie: string; id: string };
const call = (cookie: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const ymd = (d: Date) => new Date(d.getTime() - 3 * 3600000).toISOString().slice(0, 10);
const list = async (cookie: string, from: string, to: string) => (await call(cookie, 'GET', `/calendar?from=${from}&to=${to}`)).json() as { title: string; kind: string; start: string; eventId: string | null; canEdit?: boolean }[];

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  gerente = await asRole(app, 'GERENTE');
  func = await asRole(app, 'FUNCIONARIO');
});
afterAll(async () => { await app.close(); await closePool(); });

describe('Agenda', () => {
  it('repetição mensal respeita o fim do mês e "repetir até" (horário de Brasília)', () => {
    const e = { starts_at: new Date('2027-01-31T09:00:00-03:00'), ends_at: null, recurrence: 'mensal' as const, recurrence_until: '2027-04-30' };
    const o = occurrences(e, new Date('2027-01-01T00:00:00-03:00'), new Date('2027-12-31T00:00:00-03:00'));
    expect(o.map((x) => x.start.toISOString())).toEqual(['2027-01-31T12:00:00.000Z', '2027-02-28T12:00:00.000Z', '2027-03-31T12:00:00.000Z', '2027-04-30T12:00:00.000Z']);
    const w = occurrences({ starts_at: new Date('2027-03-01T23:30:00-03:00'), ends_at: null, recurrence: 'semanal', recurrence_until: null }, new Date('2027-03-01T00:00:00-03:00'), new Date('2027-03-20T00:00:00-03:00'));
    expect(w.map((x) => ymd(x.start))).toEqual(['2027-03-01', '2027-03-08', '2027-03-15']);
  });

  it('visibilidade: privado só para o autor; equipe só Proprietário/Gerente criam; proprietários só Proprietário', async () => {
    const day = '2027-05-10';
    const priv = await call(func.cookie, 'POST', '/calendar/events', { title: 'Consulta médica', startsAt: `${day}T14:00:00-03:00` });
    expect(priv.statusCode, priv.body).toBe(201);
    expect((await call(func.cookie, 'POST', '/calendar/events', { title: 'Reunião geral', startsAt: `${day}T09:00:00-03:00`, visibility: 'equipe' })).statusCode).toBe(403);
    expect((await call(gerente.cookie, 'POST', '/calendar/events', { title: 'Só sócios', startsAt: `${day}T09:00:00-03:00`, visibility: 'proprietarios' })).statusCode).toBe(403);
    const team = await call(gerente.cookie, 'POST', '/calendar/events', { title: 'Inventário geral', startsAt: `${day}T08:00:00-03:00`, allDay: true, visibility: 'equipe' });
    expect(team.statusCode).toBe(201);
    const own = await call(owner.cookie, 'POST', '/calendar/events', { title: 'Reunião com contador', startsAt: `${day}T10:00:00-03:00`, endsAt: `${day}T11:00:00-03:00`, visibility: 'proprietarios' });
    expect(own.statusCode).toBe(201);
    const fv = (await list(func.cookie, day, day)).map((x) => x.title);
    expect(fv).toEqual(expect.arrayContaining(['Consulta médica', 'Inventário geral']));
    expect(fv).not.toContain('Reunião com contador');
    const ov = (await list(owner.cookie, day, day)).map((x) => x.title);
    expect(ov).toEqual(expect.arrayContaining(['Inventário geral', 'Reunião com contador']));
    expect(ov).not.toContain('Consulta médica');
    // funcionário não altera evento da equipe; o Proprietário pode
    const teamId = team.json().id;
    expect((await call(func.cookie, 'PUT', `/calendar/events/${teamId}`, { title: 'Mudado', startsAt: `${day}T08:00:00-03:00` })).statusCode).toBe(403);
    expect((await call(owner.cookie, 'PUT', `/calendar/events/${teamId}`, { title: 'Inventário geral (loja)', startsAt: `${day}T08:00:00-03:00`, allDay: true, visibility: 'equipe' })).statusCode).toBe(200);
    // cancelar: some da agenda
    expect((await call(func.cookie, 'POST', `/calendar/events/${priv.json().id}/cancel`, { reason: 'remarcada' })).statusCode).toBe(200);
    expect((await list(func.cookie, day, day)).map((x) => x.title)).not.toContain('Consulta médica');
  });

  it('lembrete: aparece na hora certa (sistema e Notificações) e some ao dispensar', async () => {
    const start = new Date(Date.now() + 10 * 60000); // daqui a 10 min
    const soon = await call(func.cookie, 'POST', '/calendar/events', { title: 'Receber entrega de sorvete', startsAt: start.toISOString(), remindMinutes: 15 });
    expect(soon.statusCode).toBe(201);
    const later = await call(func.cookie, 'POST', '/calendar/events', { title: 'Lembrete futuro', startsAt: new Date(Date.now() + 3 * 3600000).toISOString(), remindMinutes: 30 });
    expect(later.statusCode).toBe(201);
    const r = (await call(func.cookie, 'GET', '/calendar/reminders')).json();
    expect(r.map((x: { title: string }) => x.title)).toEqual(['Receber entrega de sorvete']);
    // Notificações (quem tem acesso): evento da equipe com lembrete aparece no grupo da agenda
    const t = await call(owner.cookie, 'POST', '/calendar/events', { title: 'Abrir a loja mais cedo', startsAt: start.toISOString(), remindMinutes: 60, visibility: 'equipe' });
    expect(t.statusCode).toBe(201);
    const alerts = (await call(owner.cookie, 'GET', '/alerts')).json();
    const g = alerts.groups.find((x: { key: string }) => x.key === 'calendar_reminders');
    expect(g.rows.map((x: { label: string }) => x.label)).toContain('Abrir a loja mais cedo');
    // dispensar: só para quem dispensou
    const occ = r[0];
    expect((await call(func.cookie, 'POST', '/calendar/reminders/dismiss', { eventId: occ.eventId, occurrenceStart: occ.occurrenceStart })).statusCode).toBe(200);
    const after = (await call(func.cookie, 'GET', '/calendar/reminders')).json().map((x: { title: string }) => x.title);
    expect(after).not.toContain('Receber entrega de sorvete');
    expect(after).toContain('Abrir a loja mais cedo');
    // não dispensa evento que não vê
    expect((await call(gerente.cookie, 'POST', '/calendar/reminders/dismiss', { eventId: occ.eventId, occurrenceStart: occ.occurrenceStart })).statusCode).toBe(404);
  });

  it('aluguel de carrinho: qualquer perfil registra; aparece na agenda (retirada e devolução prevista)', async () => {
    const carts = (await call(func.cookie, 'GET', '/carts/rentable')).json() as { id: string; code: string; status: string; open_rental: unknown }[];
    const cart = carts.find((c) => c.status === 'operando' && !c.open_rental);
    expect(cart).toBeDefined();
    const start = '2027-06-10'; const back = '2027-06-12';
    const r = await call(func.cookie, 'POST', `/carts/${cart!.id}/rentals`, { renterName: 'Locatário Ficticio', renterPhone: '61 90000-0000', startedOn: start, expectedReturn: back, amount: '150.00', idempotencyKey: `alug-${Date.now()}` });
    expect(r.statusCode, r.body).toBe(201);
    // funcionário não lança conta a receber (financeiro)
    expect((await call(func.cookie, 'POST', `/carts/${cart!.id}/rentals`, { renterName: 'Outro', startedOn: start, amount: '10.00', createReceivable: true, idempotencyKey: `alug2-${Date.now()}` })).statusCode).toBe(403);
    const f = await list(func.cookie, '2027-06-01', '2027-06-30');
    const mine = f.filter((x) => x.kind === 'aluguel');
    expect(mine.map((x) => x.title)).toEqual([`Aluguel ${cart!.code} — Locatário Ficticio (retirada)`, `Devolução prevista ${cart!.code} — Locatário Ficticio`]);
    expect((mine[0] as { amount?: string }).amount).toBe('150.00'); // quem lançou vê o valor
    // gerente (sem financeiro? vê se tiver) e outro funcionário: o valor some para quem não é do financeiro nem lançou
    const other = await asRole(app, 'ESTOQUISTA');
    const o = (await list(other.cookie, '2027-06-01', '2027-06-30')).filter((x) => x.kind === 'aluguel');
    expect(o.length).toBe(2);
    expect((o[0] as { amount?: string }).amount).toBeUndefined();
    // devolução por qualquer perfil
    expect((await call(other.cookie, 'POST', `/cart-rentals/${r.json().id}/return`, { returnedOn: '2027-06-12' })).statusCode).toBe(200);
    const after = (await list(func.cookie, '2027-06-01', '2027-06-30')).filter((x) => x.kind === 'aluguel').map((x) => x.title);
    expect(after).toEqual([`Aluguel ${cart!.code} — Locatário Ficticio (retirada)`, `Devolvido ${cart!.code} — Locatário Ficticio`]);
  });

  it('vencimentos do financeiro aparecem só para quem vê o Financeiro', async () => {
    const today = ymd(new Date());
    const cats = (await call(owner.cookie, 'GET', '/finance/categories')).json();
    const cat = cats.find((c: { kind: string }) => c.kind === 'despesa');
    const t = await call(owner.cookie, 'POST', '/finance/titles', { direction: 'pagar', description: 'Boleto agenda teste', categoryId: cat.id, competenceDate: today, totalAmount: '123.45', plan: { count: 1, firstDueDate: today }, idempotencyKey: `agenda-${Date.now()}` });
    expect(t.statusCode, t.body).toBe(201);
    expect((await list(owner.cookie, today, today)).some((x) => x.kind === 'pagar' && x.title.includes('Boleto agenda teste'))).toBe(true);
    expect((await list(func.cookie, today, today)).some((x) => x.kind === 'pagar')).toBe(false);
  });
});
