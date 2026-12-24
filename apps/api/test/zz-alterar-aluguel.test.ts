import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
let carts: { id: string; code: string }[] = [];
interface Req { method: 'GET' | 'POST'; url: string; payload?: unknown }
const call = (cookie: string, r: Req) => app.inject({ method: r.method, url: r.url, payload: r.payload as Record<string, unknown>, headers: { cookie } });
const db = () => getPool();
const day = 3 + Math.floor(Math.random() * 20);
const d = (n: number) => `2031-03-${String(day + n).padStart(2, '0')}`;

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  carts = (await db().query(`SELECT l.id, l.code FROM locations l JOIN carts c ON c.location_id = l.id WHERE c.status = 'operando' ORDER BY l.sort_order LIMIT 2`)).rows;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('alterar aluguel de carrinho', () => {
  it('cancela a reserva com motivo e lança outra ligada a ela; a conta a receber é refeita', async () => {
    const r = await call(owner.cookie, { method: 'POST', url: `/api/carts/${carts[0]!.id}/rentals`, payload: {
      renterName: 'Locatária Fictícia Alteração', renterDocument: '86420975310', renterPhone: '61999990000', startedOn: d(0), expectedReturn: d(1),
      amount: '100.00', createReceivable: true, idempotencyKey: randomUUID() } });
    expect(r.statusCode, r.body).toBe(201);
    const oldId = r.json().id as string; const oldTitle = r.json().titleId as string;
    const addr = (await db().query('SELECT renter_address, client_id FROM cart_rentals WHERE id = $1', [oldId])).rows[0];

    // motivo obrigatório
    expect((await call(owner.cookie, { method: 'POST', url: `/api/cart-rentals/${oldId}/replace`, payload: { cartId: carts[1]!.id, startedOn: d(2), reason: 'x', idempotencyKey: randomUUID() } })).statusCode).toBe(400);

    const key = randomUUID();
    const body = { cartId: carts[1]!.id, startedOn: d(2), expectedReturn: d(3), amount: '150.00', delivered: true, freight: '20.00', createReceivable: true, reason: 'cliente mudou a data e quer entrega', idempotencyKey: key };
    const ch = await call(owner.cookie, { method: 'POST', url: `/api/cart-rentals/${oldId}/replace`, payload: body });
    expect(ch.statusCode, ch.body).toBe(201);
    const nw = ch.json();
    expect(nw.replaces).toBe(oldId);
    const old = (await db().query('SELECT cancelled_at, cancel_reason FROM cart_rentals WHERE id = $1', [oldId])).rows[0];
    expect(old.cancelled_at).not.toBeNull();
    expect(old.cancel_reason).toBe('Alterado: cliente mudou a data e quer entrega');
    expect((await db().query('SELECT status FROM financial_titles WHERE id = $1', [oldTitle])).rows[0].status).toBe('cancelado');
    const n = (await db().query('SELECT cart_id, renter_name, renter_document, client_id, renter_address, started_on::text, expected_return::text, amount::text, freight_amount::text, delivered, replaces_id FROM cart_rentals WHERE id = $1', [nw.id])).rows[0];
    expect(n).toMatchObject({ cart_id: carts[1]!.id, renter_name: 'Locatária Fictícia Alteração', renter_document: '86420975310', client_id: addr.client_id,
      renter_address: addr.renter_address, started_on: d(2), expected_return: d(3), amount: '150.00', freight_amount: '20.00', delivered: true, replaces_id: oldId });
    expect((await db().query('SELECT total_amount::text, status FROM financial_titles WHERE id = $1', [nw.titleId])).rows[0]).toMatchObject({ total_amount: '170.00', status: 'aberto' });
    // idempotente; o aluguel antigo não é alterado de novo
    expect((await call(owner.cookie, { method: 'POST', url: `/api/cart-rentals/${oldId}/replace`, payload: body })).json()).toMatchObject({ id: nw.id, duplicate: true });
    expect((await call(owner.cookie, { method: 'POST', url: `/api/cart-rentals/${oldId}/replace`, payload: { ...body, idempotencyKey: randomUUID() } })).statusCode).toBe(409);
    expect((await db().query(`SELECT 1 FROM audit_log WHERE action = 'cart.rental_replaced' AND metadata->>'replaces' = $1`, [oldId])).rowCount).toBe(1);
    // histórico imutável continua valendo
    await expect(db().query('UPDATE cart_rentals SET amount = 1 WHERE id = $1', [nw.id])).rejects.toThrow(/imutável/);
  });

  it('não deixa alterar para datas em que o carrinho já está reservado (e nada muda)', async () => {
    const a = (await call(owner.cookie, { method: 'POST', url: `/api/carts/${carts[0]!.id}/rentals`, payload: { renterName: 'Fictício A', startedOn: d(5), idempotencyKey: randomUUID() } })).json();
    await call(owner.cookie, { method: 'POST', url: `/api/carts/${carts[0]!.id}/rentals`, payload: { renterName: 'Fictício B', startedOn: d(6), idempotencyKey: randomUUID() } });
    const r = await call(owner.cookie, { method: 'POST', url: `/api/cart-rentals/${a.id}/replace`, payload: { cartId: carts[0]!.id, startedOn: d(6), reason: 'trocar para o dia seguinte', idempotencyKey: randomUUID() } });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.message).toMatch(/já está reservado/);
    expect((await db().query('SELECT cancelled_at FROM cart_rentals WHERE id = $1', [a.id])).rows[0].cancelled_at).toBeNull();
  });
});
