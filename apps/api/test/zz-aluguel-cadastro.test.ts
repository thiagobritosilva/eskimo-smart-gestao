import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

// Aluguel de carrinho (tela Carrinhos) como cadastro de cliente — dados FICTÍCIOS (CPF/CNPJ válidos só no dígito).
const CPF = '24681357928';
const CPF2 = '13579246828';
const CNPJ = '45723174000110';

let app: FastifyInstance;
let owner: { cookie: string };
let func: { cookie: string };
const loc: Record<string, string> = {};
let day = 0;
const rent = (cookie: string, code: string, payload: Record<string, unknown>) => {
  day += 1;
  return app.inject({
    method: 'POST', url: `/api/carts/${loc[code]}/rentals`, headers: { cookie },
    payload: { idempotencyKey: randomUUID(), startedOn: `2032-03-${String(day).padStart(2, '0')}`, ...payload },
  });
};
const client = async (doc: string) => (await getPool().query('SELECT * FROM ext_clients WHERE document = $1', [doc])).rows[0];

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  func = await asRole(app, 'FUNCIONARIO');
  // usa só carrinhos em operação (outros testes deixam alguns em manutenção)
  const ops = (await getPool().query(`SELECT c.location_id AS id FROM carts c JOIN locations l ON l.id = c.location_id WHERE c.status = 'operando' ORDER BY l.code`)).rows;
  ['CARR-03', 'CARR-04', 'CARR-05', 'CARR-06'].forEach((code, i) => { loc[code] = ops[i % ops.length]!.id; });
});
afterAll(async () => {
  await app.close();
  await closePool();
});

describe('aluguel de carrinho cadastra o cliente', () => {
  it('pessoa física: cadastra com endereço, telefone, e-mail e vincula o aluguel', async () => {
    const r = await rent(owner.cookie, 'CARR-03', {
      renterName: 'Joana Ficticia Souza', renterDocument: '246.813.579-28', renterPhone: '(61) 90000-0001', renterLegalName: 'Joana Ficticia Souza',
      renterEmail: 'joana@exemplo.test', renterCep: '72000-000', renterStreet: 'Rua Teste 10', renterNumber: '5', renterComplement: 'Casa 2',
      renterDistrict: 'Vila Ficticia', renterCity: '', renterUf: 'df',
    });
    expect(r.statusCode, r.body).toBe(201);
    const c = await client(CPF);
    expect(c).toMatchObject({
      name: 'Joana Ficticia Souza', legal_name: 'Joana Ficticia Souza', person_type: 'PF', ie_indicator: '9', phone: '(61) 90000-0001',
      email: 'joana@exemplo.test', cep: '72000000', street: 'Rua Teste 10', street_number: '5', complement: 'Casa 2', district: 'Vila Ficticia',
      city: 'Brasília', uf: 'DF', ibge_code: '5300108',
    });
    const rental = (await getPool().query('SELECT client_id, renter_document, renter_address FROM cart_rentals WHERE id = $1', [r.json().id])).rows[0];
    expect(rental.client_id).toBe(c.id);
    expect(r.json().clientId).toBe(c.id);
    expect(rental.renter_document).toBe(CPF);
    expect(rental.renter_address).toBe('Rua Teste 10, 5 — Casa 2 — Vila Ficticia — Brasília/DF — CEP 72000-000');
  });

  it('empresa: razão social em legal_name, nome fantasia como nome do cadastro', async () => {
    const r = await rent(func.cookie, 'CARR-03', {
      renterName: 'Sorvetes Ficticios Comercio Ltda', renterTradeName: 'Sorveteria Ficticia', renterLegalName: 'Sorvetes Ficticios Comercio Ltda',
      renterDocument: '45.723.174/0001-10', renterEmail: 'contato@ficticia.test', renterStreet: 'Quadra 1', renterUf: 'DF',
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(await client(CNPJ)).toMatchObject({ name: 'Sorveteria Ficticia', legal_name: 'Sorvetes Ficticios Comercio Ltda', person_type: 'PJ', ie_indicator: null, email: 'contato@ficticia.test' });
  });

  it('cliente já cadastrado: vincula e só completa campos vazios (não sobrescreve)', async () => {
    const before = await client(CPF);
    const r = await rent(owner.cookie, 'CARR-04', {
      clientId: before.id, renterName: 'Joana Ficticia Souza', renterDocument: CPF, renterPhone: '(61) 99999-9999',
      renterEmail: 'outro@exemplo.test', renterStreet: 'Outra Rua', renterNumber: '9',
    });
    expect(r.statusCode, r.body).toBe(201);
    const after = await client(CPF);
    expect(after).toMatchObject({ phone: '(61) 90000-0001', email: 'joana@exemplo.test', street: 'Rua Teste 10', street_number: '5' });
    expect((await getPool().query('SELECT count(*)::int AS n FROM ext_clients WHERE document = $1', [CPF])).rows[0].n).toBe(1);
    expect((await getPool().query('SELECT client_id FROM cart_rentals WHERE id = $1', [r.json().id])).rows[0].client_id).toBe(before.id);
    // documento diferente do cadastro escolhido é recusado
    const bad = await rent(owner.cookie, 'CARR-04', { clientId: before.id, renterName: 'Joana', renterDocument: CPF2 });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.message).toMatch(/diferente do cadastro/);
  });

  it('cliente cadastrado sem documento ganha o CPF; vazio por campo é completado', async () => {
    const id = (await getPool().query<{ id: string }>(`INSERT INTO ext_clients (name) VALUES ('Cliente Antigo Ficticio') RETURNING id`)).rows[0]!.id;
    const r = await rent(owner.cookie, 'CARR-05', { clientId: id, renterName: 'Cliente Antigo Ficticio', renterDocument: CPF2, renterCep: '72000111', renterUf: 'DF' });
    expect(r.statusCode, r.body).toBe(201);
    expect((await getPool().query('SELECT document, person_type, cep, city FROM ext_clients WHERE id = $1', [id])).rows[0])
      .toEqual({ document: CPF2, person_type: 'PF', cep: '72000111', city: 'Brasília' });
  });

  it('CPF/CNPJ inválido é recusado; sem documento o aluguel segue sem cadastro', async () => {
    const r1 = await rent(owner.cookie, 'CARR-06', { renterName: 'Fulano Ficticio', renterDocument: '123.456.789-00' });
    expect(r1.statusCode).toBe(400);
    expect(r1.json().error.message).toMatch(/CPF inválido/);
    const r2 = await rent(owner.cookie, 'CARR-06', { renterName: 'Fulano Ficticio', renterDocument: 'RG 1234' });
    expect(r2.statusCode).toBe(400);
    const r3 = await rent(owner.cookie, 'CARR-06', { renterName: 'Fulano Sem Documento Ficticio', renterEmail: 'x@y' });
    expect(r3.statusCode).toBe(400); // e-mail inválido
    const r4 = await rent(owner.cookie, 'CARR-06', { renterName: 'Fulano Sem Documento Ficticio' });
    expect(r4.statusCode, r4.body).toBe(201);
    expect(r4.json().clientId).toBeNull();
    expect((await getPool().query(`SELECT 1 FROM ext_clients WHERE name = 'Fulano Sem Documento Ficticio'`)).rowCount).toBe(0);
  });

  it('busca de clientes para o aluguel (permissão de alugar) traz endereço e e-mail', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/carts/clients?q=sorveteria fict', headers: { cookie: func.cookie } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()[0]).toMatchObject({ document: CNPJ, legal_name: 'Sorvetes Ficticios Comercio Ltda', email: 'contato@ficticia.test', street: 'Quadra 1', uf: 'DF' });
  });
});
