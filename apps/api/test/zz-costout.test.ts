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
const SOCIO = 'Usuário PROPRIETARIO'; // nome do sócio (Proprietário) criado pelos testes
const call = (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
// "estoque central" = total dos freezers (+ saldo antigo do central): a saída pelo central sai dos freezers
const stockAt = async (loc: string, p = prod) => Number((await getPool().query(
  `SELECT coalesce(sum(b.quantity), 0)::text AS q FROM stock_balances b JOIN locations l ON l.id = b.location_id
   WHERE b.product_id = $1 AND (b.location_id = $2 OR ($2 = $3 AND l.kind = 'freezer'))`, [p, loc, central])).rows[0].q);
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
    expect((await call(gerente.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: central, items: [{ productId: prod, quantity: '1' }], beneficiary: SOCIO })).statusCode).toBe(403);
    // e não aparece como tipo de movimentação manual
    expect((await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'brinde', reason: 'x', lines: [{ productId: prod, quantity: '1', fromLocationId: central }] })).statusCode).toBe(400);
  });

  it('retirada do sócio: baixa do local escolhido ao custo médio; idempotente; DRE fora do resultado', async () => {
    const before = await stockAt(freezer);
    const body = { idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: freezer, items: [{ productId: prod, quantity: '4' }], beneficiary: SOCIO, notes: 'Aniversário' };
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

  it('retirada dos sócios só para sócio cadastrado (Proprietário ativo)', async () => {
    const o = (await call(owner.cookie, 'GET', '/cost-outs/options')).json();
    expect(o.owners.map((x: { name: string }) => x.name)).toContain(SOCIO);
    const r = await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: central, items: [{ productId: prod, quantity: '1' }], beneficiary: 'Fulano Qualquer' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toMatch(/Escolha o sócio que retirou/);
  });

  it('produto sem custo é recusado (não inventa valor)', async () => {
    const r = await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: central, items: [{ productId: semCusto, quantity: '1' }], beneficiary: SOCIO });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.message).toMatch(/sem custo/);
  });

  it('retirada paga numa conta: preço = custo médio, recebimento quitado, estoque baixado, NFC-e com CPF; cancelamento estorna tudo', async () => {
    calls.length = 0;
    const before = await stockAt(central);
    const r = await call(owner.cookie, 'POST', '/cost-outs', {
      idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: central, items: [{ productId: prod, quantity: '6' }],
      beneficiary: SOCIO, customerDocument: '529.982.247-25', payment: { methodCode: 'pix', accountId },
    });
    expect(r.statusCode, r.body).toBe(200);
    const v = r.json();
    expect(v).toMatchObject({ kind: 'retirada_socio', total_cost: '19.50', payment: 'Pix 19,50', sale_number: expect.any(String) });
    expect(v.fiscal.status).toBe('autorizada');
    expect(await stockAt(central)).toBe(before - 6);
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toMatch(/\/v2\/nfce\?ref=/);
    expect(post.body).toMatchObject({ cpf_destinatario: '52998224725', formas_pagamento: [{ forma_pagamento: '17', valor_pagamento: '19.50' }] });
    expect(post.body.items[0]).toMatchObject({ valor_unitario_comercial: '3.2500', valor_bruto: '19.50' });
    const title = (await getPool().query(`SELECT t.status, i.settled::text FROM sale_payments p JOIN financial_titles t ON t.id = p.settled_title_id JOIN financial_installments i ON i.title_id = t.id WHERE p.sale_id = $1`, [v.sale_id])).rows[0];
    expect(title).toMatchObject({ settled: '19.50' });
    const list = (await call(owner.cookie, 'GET', '/cost-outs?kind=retirada_socio')).json();
    expect(list.rows.some((x: { id: string }) => x.id === v.id)).toBe(true);
    expect(Number(list.totals.retirada_socio)).toBeGreaterThanOrEqual(19.5);
    // cancelamento: motivo curto recusado pela NFC-e; depois estorna estoque, recebimento e nota
    expect((await call(owner.cookie, 'POST', `/cost-outs/${v.id}/cancel`, { reason: 'errado' })).statusCode).toBe(400);
    const c = await call(owner.cookie, 'POST', `/cost-outs/${v.id}/cancel`, { reason: 'Compradora desistiu da compra' });
    expect(c.statusCode, c.body).toBe(200);
    expect(c.json()).toMatchObject({ cancelled: true, fiscal: { status: 'cancelada' } });
    expect(await stockAt(central)).toBe(before);
    expect((await getPool().query(`SELECT t.status FROM sale_payments p JOIN financial_titles t ON t.id = p.settled_title_id WHERE p.sale_id = $1`, [v.sale_id])).rows[0].status).toBe('cancelado');
  });

  it('retirada paga no caixa aberto: dinheiro com troco na gaveta, cartão para a consolidação, aparece no caixa', async () => {
    const term = (await call(owner.cookie, 'POST', '/pos/terminals', {})).json();
    // caixa fechado: recusa
    const closed = await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: central, items: [{ productId: prod, quantity: '1' }], beneficiary: SOCIO, payment: { destination: 'caixa', terminalId: term.id, payments: [{ methodCode: 'dinheiro', amount: '5.00' }] } });
    expect(closed.statusCode).toBe(422);
    expect((await call(owner.cookie, 'POST', `/pos/terminals/${term.id}/open`, { counted: '100.00' })).statusCode).toBe(201);
    expect((await call(owner.cookie, 'GET', '/cost-outs/options')).json().openTerminals.some((t: { id: string }) => t.id === term.id)).toBe(true);
    // 4 × 3,25 = 13,00: crédito 5,00 + dinheiro 10,00 (troco 2,00)
    const base = { kind: 'retirada_socio', locationId: central, items: [{ productId: prod, quantity: '4' }], beneficiary: SOCIO };
    const falta = await call(owner.cookie, 'POST', '/cost-outs', { ...base, idempotencyKey: randomUUID(), payment: { destination: 'caixa', terminalId: term.id, payments: [{ methodCode: 'credito', amount: '5.00' }] } });
    expect(falta.statusCode).toBe(422);
    expect(falta.json().error.message).toMatch(/Falta receber R\$ 8,00/);
    const r = await call(owner.cookie, 'POST', '/cost-outs', { ...base, idempotencyKey: randomUUID(), payment: { destination: 'caixa', terminalId: term.id, payments: [{ methodCode: 'credito', amount: '5.00' }, { methodCode: 'dinheiro', amount: '10.00' }] } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ total_cost: '13.00', terminal_code: term.code });
    const pays = (await getPool().query(`SELECT method_code, amount::text, change_amount::text, settled_title_id IS NOT NULL AS settled FROM sale_payments WHERE sale_id = $1 ORDER BY method_code`, [r.json().sale_id])).rows;
    expect(pays).toEqual([
      { method_code: 'credito', amount: '5.00', change_amount: '0.00', settled: false },
      { method_code: 'dinheiro', amount: '8.00', change_amount: '2.00', settled: true },
    ]);
    const sale = (await getPool().query(`SELECT cash_session_id IS NOT NULL AS in_session, consolidated_at FROM sales WHERE id = $1`, [r.json().sale_id])).rows[0];
    expect(sale).toMatchObject({ in_session: true, consolidated_at: null }); // cartão vai para a consolidação diária
    // NFC-e com pagamento misto e troco
    const post = calls.filter((c) => c.method === 'POST').at(-1)!;
    expect(post.body.formas_pagamento).toEqual(expect.arrayContaining([{ forma_pagamento: '03', valor_pagamento: '5.00', tipo_integracao: '2' }, { forma_pagamento: '01', valor_pagamento: '10.00' }]));
    expect(post.body.valor_troco).toBe('2.00');
    // aparece no caixa
    const st = (await call(owner.cookie, 'GET', `/pos/terminals/${term.id}/state`)).json();
    expect(JSON.stringify(st)).toContain('13.00');
    const sales = (await call(owner.cookie, 'GET', `/pos/terminals/${term.id}/sales`)).json();
    expect(sales.some((x: { id: string; operator_name: string }) => x.id === r.json().sale_id && /preço de custo/.test(x.operator_name))).toBe(true);
    // cancelamento antes da consolidação: estorna o dinheiro da gaveta e a venda sai do caixa
    const c = await call(owner.cookie, 'POST', `/cost-outs/${r.json().id}/cancel`, { reason: 'Lançado no caixa errado' });
    expect(c.statusCode, c.body).toBe(200);
    expect(c.json().cancelled).toBe(true);
  });

  it('unificado: retirada do sócio pode ter pagamento (caixa ou conta) e vira venda ao custo; brinde/degustação/doação nunca', async () => {
    const term = (await call(owner.cookie, 'GET', '/cost-outs/options')).json().openTerminals[0]; // caixa aberto no teste anterior
    expect(term).toBeDefined();
    calls.length = 0;
    const before = await stockAt(central);
    // retirada do sócio paga em dinheiro no caixa (2 × 3,25 = 6,50; entregou 10,00 → troco 3,50)
    const r = await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: central, items: [{ productId: prod, quantity: '2' }], beneficiary: SOCIO, payment: { destination: 'caixa', terminalId: term.id, payments: [{ methodCode: 'dinheiro', amount: '10.00' }] } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ kind: 'retirada_socio', total_cost: '6.50', terminal_code: term.code, sale_number: expect.any(String), fiscal: { status: 'autorizada' } });
    const pay = (await getPool().query(`SELECT amount::text, change_amount::text FROM sale_payments WHERE sale_id = $1`, [r.json().sale_id])).rows[0];
    expect(pay).toEqual({ amount: '6.50', change_amount: '3.50' });
    const t = (await getPool().query(`SELECT t.description FROM sale_payments p JOIN financial_titles t ON t.id = p.settled_title_id WHERE p.sale_id = $1`, [r.json().sale_id])).rows[0];
    expect(t.description).toMatch(/^Retirada do sócio paga ao custo nº/);
    // degustação/brinde/doação: sempre sem pagamento
    const b = await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'brinde', purpose: 'degustacao', locationId: central, items: [{ productId: prod, quantity: '1' }], beneficiary: 'Parceiro Ficticio', payment: { destination: 'conta', methodCode: 'pix', accountId } });
    expect(b.statusCode).toBe(400);
    expect(b.json().error.message).toMatch(/sempre sem pagamento/);
    // retirada paga direto numa conta via Pix
    const b2 = await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: central, items: [{ productId: prod, quantity: '1' }], beneficiary: SOCIO, payment: { destination: 'conta', methodCode: 'pix', accountId } });
    expect(b2.statusCode, b2.body).toBe(200);
    expect(b2.json()).toMatchObject({ kind: 'retirada_socio', total_cost: '3.25', payment: 'Pix 3,25' });
    expect(await stockAt(central)).toBe(before - 3);
    // com pagamento, nome de quem paga é obrigatório
    expect((await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: central, items: [{ productId: prod, quantity: '1' }], notes: 'sem nome', payment: { destination: 'conta', methodCode: 'pix', accountId } })).statusCode).toBe(400);
    // "venda a preço de custo" não é mais opção
    const v = await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'venda_custo', locationId: central, items: [{ productId: prod, quantity: '1' }], beneficiary: 'Alguém Ficticio', payment: { destination: 'conta', methodCode: 'pix', accountId } });
    expect(v.statusCode).toBe(400);
    // cancelar a retirada paga: estorna dinheiro, estoque e nota
    const c = await call(owner.cookie, 'POST', `/cost-outs/${r.json().id}/cancel`, { reason: 'Sócio devolveu os produtos' });
    expect(c.statusCode, c.body).toBe(200);
    expect(c.json()).toMatchObject({ cancelled: true, fiscal: { status: 'cancelada' } });
  });

  it('degustação para clientes: só Proprietário; sai ao custo como despesa (brinde/degustação)', async () => {
    const func = await asRole(app, 'FUNCIONARIO');
    const body = () => ({ idempotencyKey: randomUUID(), kind: 'brinde', purpose: 'degustacao', locationId: freezer, items: [{ productId: prod, quantity: '2' }], beneficiary: 'Clientes da loja' });
    expect((await call(func.cookie, 'POST', '/cost-outs', body())).statusCode).toBe(403);
    expect((await call(gerente.cookie, 'POST', '/cost-outs', body())).statusCode).toBe(403);
    const before = await stockAt(freezer);
    const r = await call(owner.cookie, 'POST', '/cost-outs', body());
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ kind: 'brinde', purpose: 'degustacao', beneficiary: 'Clientes da loja', total_cost: '6.50', sale_id: null });
    expect(await stockAt(freezer)).toBe(before - 2);
    const mv = (await getPool().query(`SELECT movement_type, reason FROM stock_movements WHERE id = $1`, [r.json().movement_id])).rows[0];
    expect(mv).toMatchObject({ movement_type: 'brinde' });
    expect(mv.reason).toMatch(/^Degustação/);
  });

  it('saldo insuficiente no local: nada é gravado', async () => {
    const n = Number((await getPool().query('SELECT count(*) FROM cost_outs')).rows[0].count);
    const r = await call(owner.cookie, 'POST', '/cost-outs', { idempotencyKey: randomUUID(), kind: 'retirada_socio', locationId: freezer, items: [{ productId: prod, quantity: '999' }], beneficiary: SOCIO, payment: { methodCode: 'dinheiro', accountId } });
    expect(r.statusCode, r.body).toBe(422);
    expect(Number((await getPool().query('SELECT count(*) FROM cost_outs')).rows[0].count)).toBe(n);
  });
});
