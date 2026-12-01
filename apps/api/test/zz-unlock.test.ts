import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool } from '../src/db/pool.js';
import { asRole, createUserDirect, login, PASSWORD, setupApp } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => { app = await setupApp(); });
afterAll(async () => { await app.close(); await closePool(); });

describe('Desbloqueio de acesso (tentativas erradas)', () => {
  it('Proprietário desbloqueia outro Proprietário sem trocar a senha; gerente não pode', async () => {
    const owner = await asRole(app, 'PROPRIETARIO');
    const gerente = await asRole(app, 'GERENTE');
    const target = await createUserDirect('PROPRIETARIO');
    for (let i = 0; i < 5; i++) await login(app, target.email, 'SenhaErrada999');
    expect((await login(app, target.email)).res.statusCode).toBe(423); // bloqueado mesmo com a senha certa
    const list = (await app.inject({ method: 'GET', url: '/api/users', headers: { cookie: owner.cookie } })).json();
    const row = (Array.isArray(list) ? list : list.users ?? list.rows).find((u: { id: string }) => u.id === target.id);
    expect(row.isLocked).toBe(true);
    expect((await app.inject({ method: 'POST', url: `/api/users/${target.id}/unlock`, headers: { cookie: gerente.cookie } })).statusCode).toBe(403);
    const r = await app.inject({ method: 'POST', url: `/api/users/${target.id}/unlock`, headers: { cookie: owner.cookie } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().isLocked).toBe(false);
    expect((await login(app, target.email, PASSWORD)).res.statusCode).toBe(200);
  });
});
