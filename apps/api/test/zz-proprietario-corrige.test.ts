import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/**
 * O Proprietário corrige o que antes ficava travado, sem apagar nada:
 * 1) cancelar venda do caixa em cartão/Pix já consolidada em Contas a receber (vira conta a pagar de devolução, Deduções);
 * 2) desfazer devolução de carrinho registrada por engano / cancelar aluguel já devolvido (devolução guardada).
 * Dados FICTÍCIOS.
 */
let app: FastifyInstance;
let owner: { id: string; cookie: string };
let operador: { id: string; cookie: string };
let terminalId: string;
let prod: string;
let central: string;
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const stockOf = async () => (await getPool().query(`SELECT coalesce(sum(quantity), 0)::text AS q FROM stock_balances WHERE product_id = $1 AND location_id = $2`, [prod, central])).rows[0].q;

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  operador = await asRole(app, 'FUNCIONARIO');
  central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central'`)).rows[0].id;
  const p = await call(owner.cookie, 'POST', '/products', { internalCode: `PRC-${randomUUID().slice(0, 6)}`, name: 'Picolé Ficticio Correcao', unitCode: 'UN', salePrice: '5.00' });
  expect(p.statusCode, p.body).toBe(201);
  prod = p.json().id;
  await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '50', toLocationId: central, unitCost: '2.00' }] });
  const t = await call(owner.cookie, 'POST', '/pos/terminals', { name: 'Caixa correcao', locationIds: [central], openingCash: '0.00' });
  expect(t.statusCode, t.body).toBe(201);
  terminalId = t.json().id;
  expect((await call(operador.cookie, 'POST', `/pos/terminals/${terminalId}/open`, { counted: '0.00' })).statusCode).toBe(201);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('Proprietário cancela venda do caixa em cartão já consolidada', () => {
  it('lança a devolução ao cliente em Contas a pagar (Deduções), estorna o estoque e não mexe no recebível do dia', async () => {
    const before = await stockOf();
    const s = await call(operador.cookie, 'POST', '/pos/sales', { terminalId, idempotencyKey: randomUUID(), items: [{ productId: prod, quantity: '4' }], payments: [{ methodCode: 'debito', amount: '20.00' }] });
    expect(s.statusCode, s.body).toBe(201);
    const saleId = s.json().id;
    // venda de dois dias atrás, consolidada pelo financeiro
    await getPool().query(`UPDATE sales SET sold_at = sold_at - interval '2 days' WHERE id = $1`, [saleId]);
    const c = await call(owner.cookie, 'POST', '/pdv/consolidation', {});
    expect(c.statusCode, c.body).toBe(200);
    const cons = (await getPool().query(`SELECT consolidated_at FROM sales WHERE id = $1`, [saleId])).rows[0];
    expect(cons.consolidated_at).not.toBeNull();
    const rec = (await getPool().query(
      `SELECT t.id, t.status, t.total_amount::text FROM pdv_daily_consolidations d JOIN financial_titles t ON t.id = d.title_id
       JOIN sales s ON s.connector_id = d.connector_id AND d.sale_date = (s.sold_at AT TIME ZONE 'America/Sao_Paulo')::date AND d.method_code = 'debito'
       WHERE s.id = $1`, [saleId])).rows[0];
    expect(rec).toBeTruthy();

    // operador sem a senha do Proprietário: recusado
    expect((await call(operador.cookie, 'POST', `/pos/sales/${saleId}/cancel`, { reason: 'Cliente desistiu' })).statusCode).toBe(403);
    const r = await call(owner.cookie, 'POST', `/pos/sales/${saleId}/cancel`, { reason: 'Cliente desistiu da compra' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().refunds).toEqual([expect.objectContaining({ amount: '20.00', method: expect.stringMatching(/d[ée]bito/i) })]);

    const refund = (await getPool().query(
      `SELECT t.direction, t.status, t.total_amount::text, t.payment_method_code, c.dre_group, t.counterparty, i.due_date::text AS due
       FROM financial_titles t JOIN financial_categories c ON c.id = t.category_id JOIN financial_installments i ON i.title_id = t.id
       WHERE t.source_type = 'pdv' AND t.source_id = $1`, [`cancel:${saleId}:debito`])).rows;
    expect(refund).toEqual([expect.objectContaining({ direction: 'pagar', status: 'aberto', total_amount: '20.00', payment_method_code: 'debito', dre_group: 'deducoes', counterparty: 'Clientes — PDV' })]);
    expect(refund[0].due >= today()).toBe(true);
    // o recebível consolidado do dia continua intacto (imutável); a venda fica cancelada e o estoque volta
    expect((await getPool().query('SELECT status, total_amount::text FROM financial_titles WHERE id = $1', [rec.id])).rows[0]).toEqual({ status: rec.status, total_amount: rec.total_amount });
    expect((await getPool().query('SELECT status FROM sales WHERE id = $1', [saleId])).rows[0].status).toBe('cancelada');
    expect(await stockOf()).toBe(before);
    const audit = (await getPool().query(`SELECT metadata FROM audit_log WHERE action = 'pos.sale_cancelled' AND entity_id = $1`, [saleId])).rows[0];
    expect(audit.metadata.refundsAfterConsolidation).toHaveLength(1);
    // não cancela duas vezes
    expect((await call(owner.cookie, 'POST', `/pos/sales/${saleId}/cancel`, { reason: 'De novo' })).statusCode).toBe(409);
  });
});

describe('Proprietário corrige devolução de carrinho', () => {
  let cartId: string;
  const rent = async (startedOn: string, expectedReturn: string) => {
    const r = await call(owner.cookie, 'POST', `/carts/${cartId}/rentals`, {
      renterName: 'Locatario Ficticio Correcao', renterPhone: '(61) 90000-5151', startedOn, expectedReturn, amount: '0', idempotencyKey: randomUUID(),
    });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().id as string;
  };

  beforeAll(async () => {
    const c = await call(owner.cookie, 'POST', '/carts', { ownership: 'proprio', notes: 'Carrinho ficticio correcao' });
    expect(c.statusCode, c.body).toBe(201);
    cartId = c.json().id;
  });

  it('desfaz a devolução (só o Proprietário), guarda a devolução desfeita e o banco recusa limpar sem esse registro', async () => {
    const id = await rent('2036-03-01', '2036-03-05');
    expect((await call(owner.cookie, 'POST', `/cart-rentals/${id}/return`, { returnedOn: '2036-03-02', returnNotes: 'lançado no carrinho errado' })).statusCode).toBe(200);

    const est = await asRole(app, 'ESTOQUISTA');
    expect((await call(est.cookie, 'POST', `/cart-rentals/${id}/undo-return`, { reason: 'Devolução no carrinho errado' })).statusCode).toBe(403);
    expect((await call(est.cookie, 'POST', `/cart-rentals/${id}/cancel`, { reason: 'Cancelar devolvido' })).statusCode).toBe(403);

    const u = await call(owner.cookie, 'POST', `/cart-rentals/${id}/undo-return`, { reason: 'Devolução no carrinho errado' });
    expect(u.statusCode, u.body).toBe(200);
    expect((await getPool().query('SELECT returned_on, cancelled_at FROM cart_rentals WHERE id = $1', [id])).rows[0]).toEqual({ returned_on: null, cancelled_at: null });
    const undos = (await getPool().query('SELECT returned_on::text, return_notes, reason FROM cart_rental_return_undos WHERE rental_id = $1', [id])).rows;
    expect(undos).toEqual([{ returned_on: '2036-03-02', return_notes: 'lançado no carrinho errado', reason: 'Devolução no carrinho errado' }]);
    const hist = (await call(owner.cookie, 'GET', `/carts/${cartId}/rentals`)).json().find((x: { id: string }) => x.id === id);
    expect(hist.return_undos).toEqual([expect.objectContaining({ returned_on: '2036-03-02', reason: 'Devolução no carrinho errado' })]);

    // imutabilidade: o registro da devolução desfeita não muda nem some; limpar devolução sem registro é recusado
    await expect(getPool().query('DELETE FROM cart_rental_return_undos WHERE rental_id = $1', [id])).rejects.toThrow();
    expect((await call(owner.cookie, 'POST', `/cart-rentals/${id}/return`, { returnedOn: '2036-03-04' })).statusCode).toBe(200);
    await expect(getPool().query('UPDATE cart_rentals SET returned_on = NULL, return_notes = NULL, returned_by = NULL, returned_at = NULL WHERE id = $1', [id])).rejects.toThrow(/imutável/);
  });

  it('cancela um aluguel já devolvido (a devolução fica guardada) e recusa desfazer se o carrinho já foi alugado de novo', async () => {
    const a = await rent('2036-04-01', '2036-04-10');
    expect((await call(owner.cookie, 'POST', `/cart-rentals/${a}/return`, { returnedOn: '2036-04-02' })).statusCode).toBe(200);
    const b = await rent('2036-04-05', '2036-04-06');
    const u = await call(owner.cookie, 'POST', `/cart-rentals/${a}/undo-return`, { reason: 'Tentativa de desfazer' });
    expect(u.statusCode).toBe(422);
    expect(u.json().error.message).toMatch(/alugado de novo/);

    const c = await call(owner.cookie, 'POST', `/cart-rentals/${a}/cancel`, { reason: 'Aluguel lançado por engano' });
    expect(c.statusCode, c.body).toBe(200);
    expect((await getPool().query('SELECT returned_on, cancelled_at IS NOT NULL AS c, cancel_reason FROM cart_rentals WHERE id = $1', [a])).rows[0])
      .toEqual({ returned_on: null, c: true, cancel_reason: 'Aluguel lançado por engano' });
    expect((await getPool().query('SELECT count(*)::int AS n FROM cart_rental_return_undos WHERE rental_id = $1', [a])).rows[0].n).toBe(1);
    expect((await getPool().query('SELECT cancelled_at FROM cart_rentals WHERE id = $1', [b])).rows[0].cancelled_at).toBeNull();
    expect((await getPool().query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'cart.return_undone' AND metadata->>'rentalId' = $1`, [a])).rows[0].n).toBe(1);
  });
});
