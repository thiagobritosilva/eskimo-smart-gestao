import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { setFocusTransport } from '../src/modules/fiscal/focus.client.js';
import { asRole, setupApp } from './helpers.js';

/** Baixa a preço de custo (somente Proprietários). Dados fictícios; Focus NFe simulada. */
const calls: { method: string; url: string; body: any }[] = [];
let seq = 900;
const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
setFocusTransport(async (url, init) => {
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ method: init.method, url, body });
  if (init.method === 'DELETE') return reply(200, { status: 'cancelado', status_sefaz: '135', mensagem_sefaz: 'Evento registrado' });
  if (init.method === 'GET') return reply(404, { codigo: 'nao_encontrado' });
  seq++;
  return reply(201, { status: 'autorizado', status_sefaz: '100', mensagem_sefaz: 'Autorizado o uso da NF-e', numero: String(seq), serie: '1',
    chave_nfe: `NFe53261211222333000181650010000${String(seq).padStart(5, '0')}10000000011`, protocolo: '353260000999999', qrcode_url: 'https://exemplo.invalid/qr', caminho_xml_nota_fiscal: '/x.xml' });
});

let app: FastifyInstance;
let owner: { cookie: string; id: string };
let gerente: { cookie: string; id: string };
let prod: string;
let semCusto: string;
let central: string;
let freezer: string;
let accountId: string;
let companyBefore: unknown;
const call = (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
const stockAt = async (loc: string, p = prod) => Number((await getPool().query(`SELECT coalesce(sum(quantity), 0)::text AS q FROM stock_balances WHERE product_id = $1 AND location_id = $2`, [p, loc])).rows[0].q);
const resetFiscal = async () => {
  await getPool().query(`UPDATE app_settings SET value = '{"provider":"focusnfe","environment":"homologacao","enabled":false,"series":null,"regime":null}' WHERE key = 'fiscal.config'`);
  await getPool().query(`DELETE FROM fiscal_secrets`);
};

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  gerente = await asRole(app, 'GERENTE');
  companyBefore = (await getPool().query(`SELECT value FROM app_settings WHERE key = 'company.profile'`)).rows[0]?.value ?? null;
  await resetFiscal();
  await call(owner.cookie, 'PUT', '/settings/company.profile', { tradeName: 'Loja Teste', legalName: 'Empresa Ficticia Ltda', document: '11222333000181', city: 'Brasília', stateRegistration: '0700000000000', address: 'Rua Ficticia, 1' });
  await call(owner.cookie, 'PUT', '/fiscal/token/homologacao', { token: 'TokenFicticioCusto0123456789' });
  expect((await call(owner.cookie, 'PUT', '/fiscal/config', { environment: 'homologacao', regime: 'simples', series: 1, enabled: true })).statusCode).toBe(200);
  central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central' ORDER BY sort_order LIMIT 1`)).rows[0].id;
  freezer = (await getPool().query(`SELECT id FROM locations WHERE kind = 'freezer' ORDER BY sort_order LIMIT 1`)).rows[0].id;
  const acc = await call(owner.cookie, 'POST', '/finance/accounts', { kind: 'caixa', name: `Gaveta Custo ${randomUUID().slice(0, 6)}`, openingBalance: '0.00', openingDate: '2026-01-01' });
  expect(acc.statusCode, acc.body).toBe(201);
  accountId = acc.json().id;
  const mk = async (name: string, withCost: boolean) => {
    const r = await call(owner.cookie, 'POST', '/products', { internalCode: `CST-${randomUUID().slice(0, 6).toUpperCase()}`, name, unitCode: 'UN', salePrice: '8.00', ncm: '21050010', cfop: '5405', taxCode: '500', taxOrigin: 0 });
    expect(r.statusCode, r.body).toBe(201);
    if (withCost) {
      for (const loc of [central, freezer]) {
        const m = await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: r.json().id, quantity: '50', toLocationId: loc, unitCost: '3.25' }] });
        expect(m.statusCode, m.body).toBe(201);
      }
    }
    return r.json().id as string;
  };
  prod = await mk('Pote Custo Teste', true);
  semCusto = await mk('Pote Sem Custo Teste', false);
});
afterAll(async () => {
  setFocusTransport(null);
  await resetFiscal();
  await getPool().query(`UPDATE app_settings SET value = $1 WHERE key = 'company.profile'`, [JSON.stringify(companyBefore)]);
  await app.close();
  await closePool();
});

describe('Baixa a preço de custo', () => {
  it('somente Proprietários (gerente recebe 403)', async () => {
    expect((await call(gerente.cookie, 'GET', '/cost-outs')).statusCode).toBe(403);
    expect((await call(gerente.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: central, items: [{ productId: prod, quantity: '1' }], beneficiary: 'Sócio' })).statusCode).toBe(403);
    // e não aparece como tipo de movimentação manual
    expect((await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'brinde', reason: 'x', lines: [{ productId: prod, quantity: '1', fromLocationId: central }] })).statusCode).toBe(400);
  });

  it('retirada do sócio: baixa do local escolhido ao custo médio; idempotente; DRE fora do resultado', async () => {
    const before = await stockAt(freezer);
    const body = { idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: freezer, items: [{ productId: prod, quantity: '4' }], beneficiary: 'Sócio Ficticio', notes: 'Aniversário' };
    const r = await call(owner.cookie, 'POST', '/cost-outs', body);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ kind: 'retirada_socio', total_cost: '13.00', cancelled: false, location_code: expect.any(String) });
    expect(r.json().items[0]).toMatchObject({ quantity: '4.000', unitCost: '3.25', total: '13.00' });
    expect(await stockAt(freezer)).toBe(before - 4);
    expect((await call(owner.cookie, 'POST', '/cost-outs', body)).json().id).toBe(r.json().id);
    expect(await stockAt(freezer)).toBe(before - 4);
    const today = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
    const dre = (await call(owner.cookie, 'GET', `/finance/dre?from=${today}&to=${today}`)).json();
    expect(dre.outside.find((o: { key: string }) => o.key === 'retiradas_socios_mercadoria')?.value).toBeDefined();
    expect(dre.lines.some((l: { key: string }) => l.key === 'retiradas_socios_mercadoria')).toBe(false);
  });

  it('brinde/degustação/doação: exige finalidade; despesa no DRE; cancelamento devolve o estoque', async () => {
    expect((await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'brinde', locationId: central, items: [{ productId: prod, quantity: '1' }], beneficiary: 'Escola' })).statusCode).toBe(400);
    const before = await stockAt(central);
    const r = await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'brinde', purpose: 'doacao', locationId: central, items: [{ productId: prod, quantity: '10' }], beneficiary: 'Instituição Ficticia' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ purpose: 'doacao', total_cost: '32.50' });
    expect(await stockAt(central)).toBe(before - 10);
    const today = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
    const dre = (await call(owner.cookie, 'GET', `/finance/dre?from=${today}&to=${today}`)).json();
    expect(Number(dre.lines.find((l: { key: string }) => l.key === 'brindes_estoque').value)).toBeGreaterThanOrEqual(32.5);
    const c = await call(owner.cookie, 'POST', `/cost-outs/${r.json().id}/cancel`, { reason: 'Lançado em duplicidade' });
    expect(c.statusCode, c.body).toBe(200);
    expect(c.json()).toMatchObject({ cancelled: true });
    expect(await stockAt(central)).toBe(before);
    expect((await call(owner.cookie, 'POST', `/cost-outs/${r.json().id}/cancel`, { reason: 'Lançado em duplicidade' })).statusCode).toBe(409);
  });

  it('produto sem custo é recusado (não inventa valor)', async () => {
    const r = await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: central, items: [{ productId: semCusto, quantity: '1' }], beneficiary: 'Sócio' });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.message).toMatch(/sem custo/);
  });

  it('venda a preço de custo: preço = custo médio, recebimento quitado, estoque baixado, NFC-e com CPF; cancelamento estorna tudo', async () => {
    calls.length = 0;
    const before = await stockAt(central);
    const r = await call(owner.cookie, 'POST', '/cost-outs', {
      idempotencyKey: randomUUID(), kind: 'venda_custo', locationId: central, items: [{ productId: prod, quantity: '6' }],
      beneficiary: 'Funcionária Ficticia', customerDocument: '529.982.247-25', payment: { methodCode: 'pix', accountId },
    });
    expect(r.statusCode, r.body).toBe(200);
    const v = r.json();
    expect(v).toMatchObject({ kind: 'venda_custo', total_cost: '19.50', payment: 'Pix', sale_number: expect.any(String) });
    expect(v.fiscal.status).toBe('autorizada');
    expect(await stockAt(central)).toBe(before - 6);
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toMatch(/\/v2\/nfce\?ref=/);
    expect(post.body).toMatchObject({ cpf_destinatario: '52998224725', formas_pagamento: [{ forma_pagamento: '17', valor_pagamento: '19.50' }] });
    expect(post.body.items[0]).toMatchObject({ valor_unitario_comercial: '3.2500', valor_bruto: '19.50' });
    const title = (await getPool().query(`SELECT t.status, i.settled::text FROM sale_payments p JOIN financial_titles t ON t.id = p.settled_title_id JOIN financial_installments i ON i.title_id = t.id WHERE p.sale_id = $1`, [v.sale_id])).rows[0];
    expect(title).toMatchObject({ settled: '19.50' });
    const list = (await call(owner.cookie, 'GET', '/cost-outs?kind=venda_custo')).json();
    expect(list.rows.some((x: { id: string }) => x.id === v.id)).toBe(true);
    expect(Number(list.totals.venda_custo)).toBeGreaterThanOrEqual(19.5);
    // cancelamento: motivo curto recusado pela NFC-e; depois estorna estoque, recebimento e nota
    expect((await call(owner.cookie, 'POST', `/cost-outs/${v.id}/cancel`, { reason: 'errado' })).statusCode).toBe(400);
    const c = await call(owner.cookie, 'POST', `/cost-outs/${v.id}/cancel`, { reason: 'Compradora desistiu da compra' });
    expect(c.statusCode, c.body).toBe(200);
    expect(c.json()).toMatchObject({ cancelled: true, fiscal: { status: 'cancelada' } });
    expect(await stockAt(central)).toBe(before);
    expect((await getPool().query(`SELECT t.status FROM sale_payments p JOIN financial_titles t ON t.id = p.settled_title_id WHERE p.sale_id = $1`, [v.sale_id])).rows[0].status).toBe('cancelado');
  });

  it('saldo insuficiente no local: nada é gravado', async () => {
    const n = Number((await getPool().query('SELECT count(*) FROM cost_outs')).rows[0].count);
    const r = await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'venda_custo', locationId: freezer, items: [{ productId: prod, quantity: '999' }], beneficiary: 'Comprador Ficticio', payment: { methodCode: 'dinheiro', accountId } });
    expect(r.statusCode, r.body).toBe(422);
    expect(Number((await getPool().query('SELECT count(*) FROM cost_outs')).rows[0].count)).toBe(n);
  });
});
