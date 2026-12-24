import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

let app: FastifyInstance;
let owner: { cookie: string; id: string };
let gerente: { cookie: string; id: string };
let funcionario: { cookie: string; id: string };
const loc: Record<string, string> = {};
let cartProd = '';

interface Req { method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: Record<string, unknown> }
const call = (cookie: string, r: Req) => app.inject({ method: r.method, url: r.url, payload: r.payload, headers: { cookie } });
const rent = (cookie: string, code: string, payload: Record<string, unknown>) =>
  call(cookie, { method: 'POST', url: `/api/carts/${loc[code]}/rentals`, payload: { idempotencyKey: randomUUID(), startedOn: '2031-07-01', ...payload } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  gerente = await asRole(app, 'GERENTE');
  funcionario = await asRole(app, 'FUNCIONARIO');
  const { rows } = await getPool().query('SELECT id, code FROM locations');
  for (const r of rows) loc[r.code] = r.id;
});
afterAll(async () => {
  await getPool().query(
    `UPDATE financial_titles SET status = 'cancelado', cancelled_at = now(), cancel_reason = 'limpeza do teste de carrinhos'
     WHERE source_type = 'aluguel_carrinho' AND status <> 'cancelado'`,
  );
  await app.close();
  await closePool();
});

describe('carrinhos de picolé', () => {
  it('cria 8 carrinhos (CARR-01..08), sem locatário nem estoque', async () => {
    const r = await call(owner.cookie, { method: 'GET', url: '/api/carts' });
    expect(r.statusCode, r.body).toBe(200);
    const list = r.json();
    expect(list.map((c: { code: string }) => c.code)).toEqual(['CARR-01', 'CARR-02', 'CARR-03', 'CARR-04', 'CARR-05', 'CARR-06', 'CARR-07', 'CARR-08']);
    expect(list.every((c: { open_rental: unknown; stock_qty: string; status: string }) => c.open_rental === null && Number(c.stock_qty) === 0 && c.status === 'operando')).toBe(true);
  });

  it('carrinho não guarda estoque: transferência/entrada para o carrinho é recusada', async () => {
    const p = await call(owner.cookie, { method: 'POST', url: '/api/products', payload: { internalCode: `CARR-T-${randomUUID().slice(0, 4)}`, name: 'Picolé carrinho', unitCode: 'UN', costPrice: '1.00' } });
    const pid = p.json().id;
    cartProd = pid;
    const mv = (payload: Record<string, unknown>) => call(owner.cookie, { method: 'POST', url: '/api/stock/movements', payload: { idempotencyKey: randomUUID(), ...payload } });
    expect((await mv({ type: 'entrada_inicial', lines: [{ productId: pid, quantity: '50', toLocationId: loc['CENTRAL'], unitCost: '1.00' }] })).statusCode).toBe(201);
    const t = await mv({ type: 'transferencia', lines: [{ productId: pid, quantity: '30', fromLocationId: loc['CENTRAL'], toLocationId: loc['CARR-08'] }] });
    expect(t.statusCode).toBe(422);
    expect(t.json().error.message).toMatch(/Carrinho não tem estoque/);
    const e = await mv({ type: 'entrada_compra', lines: [{ productId: pid, quantity: '5', toLocationId: loc['CARR-08'], unitCost: '1.00' }] });
    expect(e.statusCode).toBe(422);
    // estoque antigo (carregamento feito antes da regra): simulado direto no banco, com a movimentação correspondente
    const db = getPool();
    const m = (await db.query(`INSERT INTO stock_movements (movement_type, user_id, reason) VALUES ('transferencia', $1, 'carregamento antigo (teste)') RETURNING id`, [owner.id])).rows[0].id;
    await db.query(`INSERT INTO stock_movement_lines (movement_id, product_id, from_location_id, to_location_id, quantity) VALUES ($1, $2, $3, $4, 30)`, [m, pid, loc['CENTRAL'], loc['CARR-08']]);
    await db.query(`UPDATE stock_balances SET quantity = quantity - 30 WHERE product_id = $1 AND location_id = $2`, [pid, loc['CENTRAL']]);
    await db.query(`INSERT INTO stock_balances (product_id, location_id, quantity) VALUES ($1, $2, 30)`, [pid, loc['CARR-08']]);
    const list = (await call(owner.cookie, { method: 'GET', url: '/api/carts' })).json();
    expect(list.find((c: { code: string }) => c.code === 'CARR-08').stock_qty).toBe('30.000');
  });

  it('aluga por dia: sem valor não lança nada; o mesmo carrinho aceita outras datas, mas não dias sobrepostos', async () => {
    const a = await rent(gerente.cookie, 'CARR-01', { renterName: 'João Ambulante', renterPhone: '(11) 90000-0000', expectedReturn: '2031-07-02' });
    expect(a.statusCode, a.body).toBe(201);
    expect(a.json().titleId).toBeNull();
    // mesmo dia (ou sobreposto): recusado, com o nome de quem reservou
    const b = await rent(gerente.cookie, 'CARR-01', { renterName: 'Outra pessoa', startedOn: '2031-07-02' });
    expect(b.statusCode).toBe(422);
    expect(b.json().error.message).toMatch(/CARR-01 já está reservado para João Ambulante de 01\/07\/2031 a 02\/07\/2031/);
    // outro dia: aceito (aluguel por dia; sem devolução prevista = 1 dia)
    const c = await rent(gerente.cookie, 'CARR-01', { renterName: 'Reserva futura', startedOn: '2031-07-10' });
    expect(c.statusCode, c.body).toBe(201);
    // o banco também impede sobreposição
    await expect(getPool().query(
      `INSERT INTO cart_rentals (cart_id, renter_name, started_on, expected_return, idempotency_key) VALUES ($1, 'Teste direto', '2031-07-10', '2031-07-10', $2)`, [loc['CARR-01'], randomUUID()],
    )).rejects.toThrow(/cart_rentals_sem_sobreposicao/);
    // reservas futuras não deixam o carrinho "alugado" hoje: aparecem como próximas reservas
    const list = (await call(owner.cookie, { method: 'GET', url: '/api/carts' })).json();
    const c1 = list.find((x: { code: string }) => x.code === 'CARR-01');
    expect(c1.open_rental).toBeNull();
    expect(c1.upcoming.map((u: { renter_name: string }) => u.renter_name)).toEqual(['João Ambulante', 'Reserva futura']);
    // disponibilidade por dia: 01/07 e 10/07 com um a menos; 05/07 com todos
    const days = (await call(gerente.cookie, { method: 'GET', url: '/api/carts/availability/days?from=2031-07-01&to=2031-07-10' })).json() as { day: string; total: number; free: number }[];
    const d = (x: string) => days.find((y) => y.day === x)!;
    expect(d('2031-07-01').free).toBe(d('2031-07-05').free - 1);
    expect(d('2031-07-10').free).toBe(d('2031-07-05').free - 1);
    // carrinhos livres para um período: CARR-01 aparece com o conflito
    const av = (await call(gerente.cookie, { method: 'GET', url: '/api/carts/availability?from=2031-07-02&to=2031-07-03' })).json();
    expect(av.find((x: { code: string }) => x.code === 'CARR-01').conflict).toMatchObject({ renter_name: 'João Ambulante' });
    // cancelar a reserva futura libera o dia
    const cancel = await call(gerente.cookie, { method: 'POST', url: `/api/cart-rentals/${c.json().id}/cancel`, payload: { reason: 'Cliente desistiu' } });
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect((await rent(gerente.cookie, 'CARR-01', { renterName: 'Outro cliente', startedOn: '2031-07-10' })).statusCode).toBe(201);
  });

  it('com valor: gera conta a receber em "Aluguel de carrinhos" (Outras receitas), uma única vez', async () => {
    const key = randomUUID();
    const payload = { renterName: 'Maria Vendedora', amount: '35.00', billingPeriod: 'diaria', expectedReturn: '2031-07-02', createReceivable: true, idempotencyKey: key };
    const a = await rent(owner.cookie, 'CARR-02', payload);
    const b = await rent(owner.cookie, 'CARR-02', payload);
    expect(a.statusCode, a.body).toBe(201);
    expect(b.statusCode).toBe(200);
    expect(b.json().duplicate).toBe(true);
    const { rows } = await getPool().query(
      `SELECT t.direction, t.total_amount::text AS amount, t.competence_date::text AS comp, c.name, c.dre_group,
              (SELECT due_date::text FROM financial_installments WHERE title_id = t.id) AS due
       FROM financial_titles t JOIN financial_categories c ON c.id = t.category_id WHERE t.source_type = 'aluguel_carrinho'`,
    );
    expect(rows).toEqual([{ direction: 'receber', amount: '35.00', comp: '2031-07-01', name: 'Aluguel de carrinhos', dre_group: 'outras_receitas', due: '2031-07-02' }]);
  });

  it('gerente (sem permissão do financeiro) não lança conta a receber; funcionário também registra aluguel (sem conta a receber)', async () => {
    const g = await rent(gerente.cookie, 'CARR-03', { renterName: 'Teste', amount: '10.00', createReceivable: true });
    expect(g.statusCode).toBe(403);
    const f = await rent(funcionario.cookie, 'CARR-03', { renterName: 'Teste' });
    expect(f.statusCode, f.body).toBe(201); // aluguel de carrinho: todos podem registrar (agenda)
    expect((await app.inject({ method: 'POST', url: `/api/cart-rentals/${f.json().id}/return`, headers: { cookie: funcionario.cookie }, payload: { returnedOn: '2031-07-01' } })).statusCode).toBe(200); // devolução também
  });

  it('devolução: registrada uma vez, histórico imutável, carrinho volta a ficar livre', async () => {
    const list = (await call(owner.cookie, { method: 'GET', url: '/api/carts' })).json();
    const rentalId = list.find((c: { code: string }) => c.code === 'CARR-01').upcoming[0].id;
    const antes = await call(owner.cookie, { method: 'POST', url: `/api/cart-rentals/${rentalId}/return`, payload: { returnedOn: '2031-06-30' } });
    expect(antes.statusCode).toBe(400);
    const ok = await call(owner.cookie, { method: 'POST', url: `/api/cart-rentals/${rentalId}/return`, payload: { returnedOn: '2031-07-03', returnNotes: 'Sem avarias' } });
    expect(ok.statusCode, ok.body).toBe(200);
    const again = await call(owner.cookie, { method: 'POST', url: `/api/cart-rentals/${rentalId}/return`, payload: { returnedOn: '2031-07-04' } });
    expect(again.statusCode).toBe(422);
    await expect(getPool().query(`UPDATE cart_rentals SET renter_name = 'Alterado' WHERE id = $1`, [rentalId])).rejects.toThrow();
    await expect(getPool().query(`DELETE FROM cart_rentals WHERE id = $1`, [rentalId])).rejects.toThrow();
    const hist = (await call(owner.cookie, { method: 'GET', url: `/api/carts/${loc['CARR-01']}/rentals` })).json();
    expect(hist.find((h: { renter_name: string }) => h.renter_name === 'João Ambulante')).toMatchObject({ returned_on: '2031-07-03', return_notes: 'Sem avarias' });
    expect((await rent(gerente.cookie, 'CARR-01', { renterName: 'Novo locatário', startedOn: '2031-07-05' })).statusCode).toBe(201);
    // depois de devolvido em 03/07, os dias 04/07 em diante voltam a ficar livres
    expect((await rent(gerente.cookie, 'CARR-01', { renterName: 'Mais um', startedOn: '2031-07-04' })).statusCode).toBe(201);
  });

  it('situação: alugado não vai para manutenção; inativo exige carrinho vazio; manutenção não aluga', async () => {
    const m = await call(owner.cookie, { method: 'PATCH', url: `/api/carts/${loc['CARR-02']}`, payload: { status: 'manutencao' } });
    expect(m.statusCode).toBe(422);
    const i = await call(owner.cookie, { method: 'PATCH', url: `/api/carts/${loc['CARR-08']}`, payload: { status: 'inativo' } });
    expect(i.statusCode).toBe(422);
    const ok = await call(owner.cookie, { method: 'PATCH', url: `/api/carts/${loc['CARR-04']}`, payload: { status: 'manutencao', physicalLocation: 'Oficina' } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await rent(owner.cookie, 'CARR-04', { renterName: 'Teste' })).statusCode).toBe(422);
  });

  it('o que ficou no carrinho volta todo ao estoque central (transferência auditada, idempotente)', async () => {
    const key = randomUUID();
    const r = await call(owner.cookie, { method: 'POST', url: `/api/carts/${loc['CARR-08']}/return-stock`, payload: { idempotencyKey: key } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ items: 1, duplicate: false });
    const bal = async (l: string) => Number((await getPool().query('SELECT coalesce(sum(quantity), 0) AS q FROM stock_balances WHERE product_id = $1 AND location_id = $2', [cartProd, l])).rows[0].q);
    expect(await bal(loc['CARR-08']!)).toBe(0);
    expect(await bal(loc['CENTRAL']!)).toBe(50);
    expect((await call(owner.cookie, { method: 'POST', url: `/api/carts/${loc['CARR-08']}/return-stock`, payload: { idempotencyKey: key } })).json()).toMatchObject({ duplicate: true });
    const again = await call(owner.cookie, { method: 'POST', url: `/api/carts/${loc['CARR-08']}/return-stock`, payload: { idempotencyKey: randomUUID() } });
    expect(again.statusCode).toBe(422);
    expect((await getPool().query(`SELECT 1 FROM audit_log WHERE action = 'cart.stock_returned' AND entity_id = $1`, [loc['CARR-08']])).rowCount).toBe(1);
    // funcionário sem permissão de movimentar estoque não devolve
    const f = await call(funcionario.cookie, { method: 'POST', url: `/api/carts/${loc['CARR-08']}/return-stock`, payload: { idempotencyKey: randomUUID() } });
    expect([403, 422]).toContain(f.statusCode);
  });

  it('cadastra o 9º carrinho em sequência', async () => {
    const r = await call(owner.cookie, { method: 'POST', url: '/api/carts', payload: { ownership: 'proprio' } });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ code: 'CARR-09', number: 9, ownership: 'proprio', status: 'operando' });
  });
});
