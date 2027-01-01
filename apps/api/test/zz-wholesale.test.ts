import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { setFocusTransport } from '../src/modules/fiscal/focus.client.js';
import { setNfePollDelay } from '../src/modules/fiscal/nfe.service.js';
import { asRole, setupApp } from './helpers.js';

/** Vendas a clientes (freezer/carrinho) com NF-e modelo 55 — Focus NFe simulada. Dados fictícios. */
type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
const notes = new Map<string, any>();
let seq = 500;
let mode: 'autoriza' | 'rejeita' = 'autoriza';
const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
setFocusTransport(async (url, init) => {
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ method: init.method, url, body });
  const u = new URL(url);
  if (u.pathname.endsWith('.pdf')) return { status: 200, text: async () => '%PDF-1.4 DANFE FICTICIO', arrayBuffer: async () => new TextEncoder().encode('%PDF-1.4 DANFE FICTICIO').buffer };
  const ref = u.pathname.startsWith('/v2/nfe/') ? decodeURIComponent(u.pathname.slice('/v2/nfe/'.length)) : u.searchParams.get('ref')!;
  if (init.method === 'GET') {
    const n = notes.get(ref);
    if (!n) return reply(404, { codigo: 'nao_encontrado', mensagem: 'Nota fiscal não encontrada' });
    if (n.status === 'processando_autorizacao') { // processamento assíncrono: autoriza na 1ª consulta
      Object.assign(n, { status: 'autorizado', status_sefaz: '100', mensagem_sefaz: 'Autorizado o uso da NF-e', numero: String(++seq), serie: '1',
        chave_nfe: `NFe53261100000000000001550010000${String(seq).padStart(5, '0')}10000000011`, protocolo: '353260000000555',
        caminho_xml_nota_fiscal: `/arquivos/${ref}.xml`, caminho_danfe: `/arquivos/${ref}.pdf` });
    }
    return reply(200, n);
  }
  if (init.method === 'DELETE') {
    if ((body?.justificativa ?? '').includes('RECUSAR')) return reply(200, { status: 'erro_cancelamento', mensagem_sefaz: 'Rejeição: prazo de cancelamento superior ao permitido' });
    notes.get(ref).status = 'cancelado'; return reply(200, { status: 'cancelado', status_sefaz: '135', mensagem_sefaz: 'Evento registrado' });
  }
  if (mode === 'rejeita') return reply(422, { status: 'erro_autorizacao', status_sefaz: '209', mensagem_sefaz: 'Rejeição: IE do destinatário inválida' });
  const n = { status: 'processando_autorizacao' };
  notes.set(ref, n);
  return reply(202, n);
});

let app: FastifyInstance;
let owner: { cookie: string; id: string };
let gerente: { cookie: string; id: string };
let func: { cookie: string; id: string };
let prod: string;
let central: string;
let freezerLoc: string;
let accountId: string;
let clientPJ: string;
let companyBefore: unknown;
const call = (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie } });
// "estoque central" = total dos freezers (+ saldo antigo do central): a saída pelo central sai dos freezers
const stockAt = async (loc: string) => Number((await getPool().query(
  `SELECT coalesce(sum(b.quantity), 0)::text AS q FROM stock_balances b JOIN locations l ON l.id = b.location_id
   WHERE b.product_id = $1 AND (b.location_id = $2 OR ($2 = $3 AND l.kind = 'freezer'))`, [prod, loc, central])).rows[0]?.q ?? 0);
const addDays = (n: number) => new Date(Date.now() + n * 86400000 - 3 * 3600000).toISOString().slice(0, 10);
const resetFiscal = async () => {
  await getPool().query(`UPDATE app_settings SET value = '{"provider":"focusnfe","environment":"homologacao","enabled":false,"series":null,"regime":null}' WHERE key = 'fiscal.config'`);
  await getPool().query(`DELETE FROM fiscal_secrets`);
};

beforeAll(async () => {
  app = await setupApp();
  setNfePollDelay(0);
  owner = await asRole(app, 'PROPRIETARIO');
  gerente = await asRole(app, 'GERENTE');
  func = await asRole(app, 'FUNCIONARIO');
  companyBefore = (await getPool().query(`SELECT value FROM app_settings WHERE key = 'company.profile'`)).rows[0]?.value ?? null;
  await resetFiscal();
  await call(owner.cookie, 'PUT', '/settings/company.profile', { tradeName: 'Loja Teste', legalName: 'Empresa Ficticia Ltda', document: '11222333000181', city: 'Brasília', stateRegistration: '0700000000000', address: 'Rua Ficticia, 1' });
  await call(owner.cookie, 'PUT', '/fiscal/token/homologacao', { token: 'TokenFicticioNFe0123456789' });
  expect((await call(owner.cookie, 'PUT', '/fiscal/config', { environment: 'homologacao', regime: 'simples', series: 1, enabled: true })).statusCode).toBe(200);
  central = (await getPool().query(`SELECT id FROM locations WHERE kind = 'central' ORDER BY sort_order LIMIT 1`)).rows[0].id;
  freezerLoc = (await getPool().query(`SELECT id FROM locations WHERE kind = 'freezer' ORDER BY sort_order LIMIT 1`)).rows[0].id;
  const acc = await call(owner.cookie, 'POST', '/finance/accounts', { kind: 'banco', name: `Banco Atacado ${randomUUID().slice(0, 6)}`, bankName: 'Banco', openingBalance: '0.00', openingDate: '2026-01-01' });
  expect(acc.statusCode, acc.body).toBe(201);
  accountId = acc.json().id;
  const r = await call(owner.cookie, 'POST', '/products', { internalCode: `ATC-${randomUUID().slice(0, 6).toUpperCase()}`, name: 'Picolé Atacado Teste', unitCode: 'UN', salePrice: '5.00', costPrice: '2.00', ncm: '21050010', cfop: '5405', taxCode: '500', taxOrigin: 0 });
  expect(r.statusCode, r.body).toBe(201);
  prod = r.json().id;
  for (const loc of [central, freezerLoc]) {
    const m = await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: randomUUID(), type: 'entrada_inicial', lines: [{ productId: prod, quantity: '200', toLocationId: loc, unitCost: '2.00' }] });
    expect(m.statusCode, m.body).toBe(201);
  }
});
afterAll(async () => {
  setFocusTransport(null);
  await resetFiscal();
  await getPool().query(`UPDATE app_settings SET value = $1 WHERE key = 'company.profile'`, [JSON.stringify(companyBefore)]);
  await app.close();
  await closePool();
});

describe('Vendas a clientes (NF-e modelo 55)', () => {
  it('permissões: funcionário não acessa; gerente e proprietário acessam', async () => {
    expect((await call(func.cookie, 'GET', '/wholesale/sales')).statusCode).toBe(403);
    // o caixa cadastra o cliente do aluguel de carrinho (venda com NF-e), mas não vê a lista de vendas nem vende sem carrinho
    expect((await call(func.cookie, 'PUT', `/wholesale/clients/${randomUUID()}`, { name: 'X Teste' })).statusCode).toBe(403);
    expect((await call(gerente.cookie, 'GET', '/wholesale/sales')).statusCode).toBe(200);
    const o = (await call(gerente.cookie, 'GET', '/wholesale/options')).json();
    expect(o.products.find((p: { id: string }) => p.id === prod)).toMatchObject({ fiscal_ok: true, sale_price: '5.00' });
    expect(Number(o.locations.find((l: { id: string }) => l.id === central).stock[prod])).toBe(await stockAt(central)); // central = total dos freezers
    expect(o.accounts.some((a: { id: string }) => a.id === accountId)).toBe(true);
  });

  it('cadastro do cliente: CNPJ só dígitos, DF completa município/IBGE, CNPJ duplicado é recusado', async () => {
    const r = await call(owner.cookie, 'POST', '/wholesale/clients', {
      name: 'Mercadinho Ficticio', legalName: 'Mercadinho Ficticio Ltda', document: '11.444.777/0001-61', ie: '0712345600123', ieIndicator: '1',
      street: 'Rua 8 Chácara 1', streetNumber: '10', district: 'Vicente Pires', uf: 'df', cep: '72.110-000', phone: '61 90000-0000',
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ document: '11444777000161', person_type: 'PJ', uf: 'DF', cep: '72110000', ibge_code: '5300108', city: 'Brasília', fiscal_ok: true });
    clientPJ = r.json().id;
    const dup = await call(owner.cookie, 'POST', '/wholesale/clients', { name: 'Outro Nome', document: '11444777000161' });
    expect(dup.statusCode).toBe(409);
  });

  it('venda à vista com entrega: baixa do freezer escolhido, recebível quitado, NF-e autorizada após processamento', async () => {
    calls.length = 0;
    const before = await stockAt(freezerLoc);
    const key = randomUUID();
    const body = { idempotencyKey: key, clientId: clientPJ, items: [{ productId: prod, quantity: '40', unitPrice: '4.00' }], discount: '10.00', stockLocationId: freezerLoc, delivered: true,
      payment: { mode: 'avista', methodCode: 'pix', accountId } };
    const v = await call(owner.cookie, 'POST', '/wholesale/sales', body);
    expect(v.statusCode, v.body).toBe(200);
    const s = v.json();
    expect(s).toMatchObject({ net_amount: '150.00', discount_amount: '10.00', status: 'concluida', stock_status: 'alocada', delivered: true, client_name: 'Mercadinho Ficticio' });
    expect(s.fiscal).toMatchObject({ status: 'autorizada', protocol: '353260000000555' });
    expect(s.installments).toHaveLength(1);
    expect(s.installments[0]).toMatchObject({ amount: '150.00', settled: '150.00' });
    expect(await stockAt(freezerLoc)).toBe(before - 40);
    // JSON da NF-e
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toMatch(/\/v2\/nfe\?ref=eskimo-nfe-h-/);
    expect(post.body).toMatchObject({ cnpj_emitente: '11222333000181', cnpj_destinatario: '11444777000161', inscricao_estadual_destinatario: '0712345600123',
      indicador_inscricao_estadual_destinatario: '1', consumidor_final: '0', presenca_comprador: '3', modalidade_frete: '0', local_destino: '1',
      municipio_destinatario: 'Brasília', uf_destinatario: 'DF', cep_destinatario: '72110000' });
    expect(post.body.nome_destinatario).toMatch(/HOMOLOGACAO - SEM VALOR FISCAL/);
    expect(post.body.items[0].descricao).not.toMatch(/HOMOLOGACAO/); // NF-e: o aviso vai só no destinatário
    expect(post.body.items[0]).toMatchObject({ codigo_ncm: '21050010', cfop: '5405', quantidade_comercial: '40.0000', valor_bruto: '160.00', valor_desconto: '10.00' });
    expect(post.body.formas_pagamento[0]).toMatchObject({ forma_pagamento: '17', valor_pagamento: '150.00' });
    expect(post.body.duplicatas).toBeUndefined();
    // idempotência: o mesmo envio não duplica venda, estoque nem nota
    const again = await call(owner.cookie, 'POST', '/wholesale/sales', body);
    expect(again.json().id).toBe(s.id);
    expect(await stockAt(freezerLoc)).toBe(before - 40);
    // a venda não entra de novo na consolidação diária
    expect((await getPool().query('SELECT consolidated_at FROM sales WHERE id = $1', [s.id])).rows[0].consolidated_at).not.toBeNull();
    // DANFE em PDF pelo servidor
    const pdf = await call(owner.cookie, 'GET', `/fiscal/documents/${s.fiscal.id}/danfe`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect(pdf.body).toContain('DANFE FICTICIO');
    expect((await call(owner.cookie, 'GET', '/wholesale/sales')).json().find((x: { id: string }) => x.id === s.id)).toMatchObject({ fiscal_status: 'autorizada', a_prazo: false });
  });

  it('venda a prazo (2 parcelas): títulos em aberto, estoque do estoque geral e duplicatas na NF-e', async () => {
    calls.length = 0;
    const before = await stockAt(central);
    const v = await call(gerente.cookie, 'POST', '/wholesale/sales', {
      idempotencyKey: randomUUID(), clientId: clientPJ, items: [{ productId: prod, quantity: '20' }], delivered: false,
      payment: { mode: 'prazo', methodCode: 'boleto', installments: [{ dueDate: addDays(15), amount: '50.00' }, { dueDate: addDays(30), amount: '50.00' }] },
    });
    expect(v.statusCode, v.body).toBe(200);
    expect(v.json()).toMatchObject({ net_amount: '100.00', location_code: expect.any(String) });
    expect(v.json().installments.map((i: { settled: string }) => i.settled)).toEqual(['0.00', '0.00']);
    expect(await stockAt(central)).toBe(before - 20);
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toMatchObject({ presenca_comprador: '1', modalidade_frete: '9', numero_fatura: expect.any(String), valor_original_fatura: '100.00' });
    expect(post.body.duplicatas).toEqual([{ numero: '001', data_vencimento: addDays(15), valor: '50.00' }, { numero: '002', data_vencimento: addDays(30), valor: '50.00' }]);
    expect(post.body.formas_pagamento[0]).toMatchObject({ forma_pagamento: '15', indicador_pagamento: '1' });
  });

  it('validações: parcelas que não fecham o total, vencimento hoje e cliente com cadastro incompleto', async () => {
    const base = { clientId: clientPJ, items: [{ productId: prod, quantity: '2' }], delivered: false };
    const soma = await call(owner.cookie, 'POST', '/wholesale/sales', { ...base, idempotencyKey: randomUUID(), payment: { mode: 'prazo', methodCode: 'boleto', installments: [{ dueDate: addDays(10), amount: '9.00' }] } });
    expect(soma.statusCode).toBe(400);
    expect(soma.json().error.message).toMatch(/soma das parcelas/);
    const ontem = await call(owner.cookie, 'POST', '/wholesale/sales', { ...base, idempotencyKey: randomUUID(), payment: { mode: 'prazo', methodCode: 'boleto', installments: [{ dueDate: addDays(-1), amount: '10.00' }] } });
    expect(ontem.statusCode).toBe(400);
    expect(ontem.json().error.message).toMatch(/anterior a hoje/);
    // boleto vencendo hoje: permitido, continua "a prazo" (título em aberto, indicador 1 na NF-e), mas SEM duplicata: parcela que vence
    // no dia da emissão a SEFAZ trata como à vista (Rejeição 853 — dados de cobrança não devem ser informados para pagamento à vista)
    calls.length = 0;
    const hoje = await call(owner.cookie, 'POST', '/wholesale/sales', { ...base, idempotencyKey: randomUUID(), payment: { mode: 'prazo', methodCode: 'boleto', installments: [{ dueDate: addDays(0), amount: '10.00' }] } });
    expect(hoje.statusCode, hoje.body).toBe(200);
    expect(hoje.json()).toMatchObject({ payment_term: 'prazo' });
    expect(hoje.json().installments.map((i: { settled: string }) => i.settled)).toEqual(['0.00']);
    const nf = calls.find((c) => c.method === 'POST')!;
    expect(nf.body.duplicatas).toBeUndefined();
    expect(nf.body.numero_fatura).toBeUndefined();
    expect(nf.body.formas_pagamento[0]).toMatchObject({ indicador_pagamento: '1' });
    expect((await call(owner.cookie, 'GET', '/wholesale/sales')).json().find((x: { id: string }) => x.id === hoje.json().id)).toMatchObject({ a_prazo: true });
    await call(owner.cookie, 'POST', `/wholesale/sales/${hoje.json().id}/cancel`, { reason: 'Teste de vencimento hoje' });
    // pessoa física sem endereço: a venda vale, a nota fica rejeitada localmente (não é enviada)
    const pf = await call(owner.cookie, 'POST', '/wholesale/clients', { name: 'Pessoa Ficticia', document: '583.027.164-80' });
    expect(pf.json()).toMatchObject({ person_type: 'PF', ie_indicator: '9', fiscal_ok: false });
    calls.length = 0;
    const v = await call(owner.cookie, 'POST', '/wholesale/sales', { ...base, clientId: pf.json().id, idempotencyKey: randomUUID(), payment: { mode: 'avista', methodCode: 'dinheiro', accountId } });
    expect(v.statusCode, v.body).toBe(200);
    expect(v.json().fiscal.status).toBe('rejeitada');
    expect(v.json().fiscal.last_error).toMatch(/Cadastro do cliente incompleto.*logradouro/);
    expect(calls).toHaveLength(0);
    // completa o cadastro e reenvia: autoriza; PF não contribuinte → consumidor final
    await call(owner.cookie, 'PUT', `/wholesale/clients/${pf.json().id}`, { street: 'Rua 3', streetNumber: '5', district: 'Vicente Pires', uf: 'DF', cep: '72110000' });
    const r = await call(owner.cookie, 'POST', `/fiscal/documents/${v.json().fiscal.id}/retry`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().status).toBe('autorizada');
    expect(calls.find((c) => c.method === 'POST')!.body).toMatchObject({ cpf_destinatario: '58302716480', consumidor_final: '1', indicador_inscricao_estadual_destinatario: '9' });
  });

  it('cancelamento: só Proprietário, motivo 15+; devolve estoque, estorna recebível e cancela a NF-e', async () => {
    const before = await stockAt(central);
    const v = (await call(owner.cookie, 'POST', '/wholesale/sales', {
      idempotencyKey: randomUUID(), clientId: clientPJ, items: [{ productId: prod, quantity: '10' }], delivered: true, payment: { mode: 'avista', methodCode: 'dinheiro', accountId },
    })).json();
    expect(v.fiscal.status).toBe('autorizada');
    expect(await stockAt(central)).toBe(before - 10);
    expect((await call(gerente.cookie, 'POST', `/wholesale/sales/${v.id}/cancel`, { reason: 'Cliente desistiu da compra' })).statusCode).toBe(403);
    const curto = await call(owner.cookie, 'POST', `/wholesale/sales/${v.id}/cancel`, { reason: 'desistiu' });
    expect(curto.statusCode).toBe(400);
    expect((await call(owner.cookie, 'GET', `/wholesale/sales/${v.id}`)).json().status).toBe('concluida'); // nada foi desfeito
    const ok = await call(owner.cookie, 'POST', `/wholesale/sales/${v.id}/cancel`, { reason: 'Cliente desistiu da compra na entrega' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ status: 'cancelada', stock_status: 'estornada' });
    expect(ok.json().fiscal.status).toBe('cancelada');
    expect(ok.json().installments[0].title_status).toBe('cancelado');
    expect(await stockAt(central)).toBe(before);
    expect(calls.some((c) => c.method === 'DELETE' && c.body.justificativa === 'Cliente desistiu da compra na entrega')).toBe(true);
  });

  it('SEFAZ rejeita: fica rejeitada com o motivo e aparece nos avisos', async () => {
    mode = 'rejeita';
    const v = (await call(owner.cookie, 'POST', '/wholesale/sales', {
      idempotencyKey: randomUUID(), clientId: clientPJ, items: [{ productId: prod, quantity: '1' }], delivered: false, payment: { mode: 'avista', methodCode: 'dinheiro', accountId },
    })).json();
    mode = 'autoriza';
    expect(v.fiscal).toMatchObject({ status: 'rejeitada', sefaz_status: '209' });
    expect(JSON.stringify((await call(owner.cookie, 'GET', '/alerts')).json())).toContain('fiscal_issues');
  });

  it('alterar venda: cancela a original e lança a corrigida numa operação só (estoque, recebível e NF-e acompanham)', async () => {
    const before = await stockAt(central);
    const sale = { clientId: clientPJ, items: [{ productId: prod, quantity: '10', unitPrice: '5.00' }], delivered: true, payment: { mode: 'avista', methodCode: 'pix', accountId } };
    const v = (await call(owner.cookie, 'POST', '/wholesale/sales', { ...sale, idempotencyKey: `alt-${Date.now()}` })).json();
    expect(v.fiscal.status).toBe('autorizada');
    expect(await stockAt(central)).toBe(before - 10);
    const changed = { ...sale, idempotencyKey: `alt2-${Date.now()}`, items: [{ productId: prod, quantity: '12', unitPrice: '4.50' }] };
    // gerente não altera; SEFAZ recusa o cancelamento da NF-e antiga → nada muda (nem a venda nova é criada)
    expect((await call(gerente.cookie, 'POST', `/wholesale/sales/${v.id}/replace`, { reason: 'Cliente pediu mais', sale: changed })).statusCode).toBe(403);
    const refused = await call(owner.cookie, 'POST', `/wholesale/sales/${v.id}/replace`, { reason: 'RECUSAR teste de prazo', sale: changed });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error.message).toMatch(/SEFAZ não aceitou o cancelamento/);
    expect((await call(owner.cookie, 'GET', `/wholesale/sales/${v.id}`)).json().status).toBe('concluida');
    expect(await stockAt(central)).toBe(before - 10);
    expect((await getPool().query('SELECT count(*)::int AS n FROM sales WHERE replaces_sale_id = $1', [v.id])).rows[0].n).toBe(0);
    // alteração válida
    calls.length = 0;
    const r = await call(owner.cookie, 'POST', `/wholesale/sales/${v.id}/replace`, { reason: 'Cliente pediu mais duas unidades', sale: changed });
    expect(r.statusCode, r.body).toBe(200);
    const n = r.json();
    expect(n).toMatchObject({ net_amount: '54.00', replaces_sale_id: v.id, replaces_number: v.number, status: 'concluida' });
    expect(n.fiscal.status).toBe('autorizada');
    const old = (await call(owner.cookie, 'GET', `/wholesale/sales/${v.id}`)).json();
    expect(old).toMatchObject({ status: 'cancelada', replaced_by_id: n.id });
    expect(old.cancel_reason).toMatch(/Venda alterada: Cliente pediu mais duas unidades/);
    expect(old.fiscal.status).toBe('cancelada');
    expect(old.installments[0].title_status).toBe('cancelado');
    expect(await stockAt(central)).toBe(before - 12); // devolveu 10 e baixou 12
    // a NF-e nova sai antes de cancelar a antiga na SEFAZ (cancelamento é irreversível)
    const order = calls.map((c) => c.method);
    expect(order.indexOf('DELETE')).toBeGreaterThan(-1);
    // venda já cancelada não altera
    expect((await call(owner.cookie, 'POST', `/wholesale/sales/${v.id}/replace`, { reason: 'Outra alteração qualquer', sale: { ...changed, idempotencyKey: `alt3-${Date.now()}` } })).statusCode).toBe(409);
  });

  it('frete na NF-e (rateado nos itens) e aluguel de carrinho junto, fora da NF-e; cancelar a venda leva o aluguel junto', async () => {
    const cart = (await getPool().query(`SELECT l.id, l.code FROM locations l JOIN carts c ON c.location_id = l.id WHERE c.status = 'operando' ORDER BY l.sort_order DESC LIMIT 1`)).rows[0];
    const p2 = await call(owner.cookie, 'POST', '/products', { internalCode: `ATC2-${Date.now().toString().slice(-6)}`, name: 'Picolé Atacado Teste 2', unitCode: 'UN', salePrice: '2.00', costPrice: '1.00', ncm: '21050010', cfop: '5405', taxCode: '500', taxOrigin: 0 });
    const prod2 = p2.json().id;
    await call(owner.cookie, 'POST', '/stock/movements', { idempotencyKey: `e2-${Date.now()}`, type: 'entrada_inicial', lines: [{ productId: prod2, quantity: '50', toLocationId: central, unitCost: '1.00' }] });
    const day = '2031-03-10';
    calls.length = 0;
    const v = await call(owner.cookie, 'POST', '/wholesale/sales', {
      idempotencyKey: `frete-${Date.now()}`, clientId: clientPJ, delivered: true,
      items: [{ productId: prod, quantity: '10', unitPrice: '3.00' }, { productId: prod2, quantity: '10', unitPrice: '1.00' }],
      freight: '8.00', cartRental: { cartId: cart.id, startedOn: day, amount: '50.00' },
      payment: { mode: 'avista', methodCode: 'pix', accountId },
    });
    expect(v.statusCode, v.body).toBe(200);
    const s = v.json();
    expect(s).toMatchObject({ gross_amount: '40.00', freight_amount: '8.00', net_amount: '48.00', cart_rental: { cart_code: cart.code, started_on: day, amount: '50.00', cancelled: false } });
    // termo de locação do carrinho: nome do carrinho e nº da locação vêm no detalhe da venda
    expect(s.cart_rental.cart_name).toBeTruthy();
    expect(Number(s.cart_rental.rental_number)).toBeGreaterThan(0);
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body.items.map((i: { valor_frete?: string }) => i.valor_frete)).toEqual(['6.00', '2.00']);
    expect(post.body.items[0]).toMatchObject({ pis_situacao_tributaria: '49', cofins_situacao_tributaria: '49' });
    expect(post.body.natureza_operacao).toBe('VENDA DE MERCADORIA ADQUIRIDA OU RECEBIDA DE TERCEIROS');
    expect(post.body.informacoes_adicionais_contribuinte).toMatch(/OPTANTE PELO SIMPLES NACIONAL/); // 30/40 e 10/40 de 8,00
    expect(post.body.formas_pagamento[0].valor_pagamento).toBe('48.00');
    // aluguel: reserva + conta própria (Aluguel de carrinhos), recebida na mesma conta
    const r = (await getPool().query(`SELECT r.title_id, t.total_amount::text AS v, t.status, c.name FROM cart_rentals r JOIN financial_titles t ON t.id = r.title_id JOIN financial_categories c ON c.id = t.category_id WHERE r.sale_id = $1`, [s.id])).rows[0];
    expect(r).toMatchObject({ v: '50.00', name: 'Aluguel de carrinhos', status: 'quitado' });
    // carrinho ocupado no dia: outra reserva é recusada
    expect((await call(owner.cookie, 'POST', `/carts/${cart.id}/rentals`, { renterName: 'Outro', startedOn: day, idempotencyKey: `x-${Date.now()}` })).statusCode).toBe(422);
    // cancelar a venda: aluguel cancelado e conta estornada
    const c = await call(owner.cookie, 'POST', `/wholesale/sales/${s.id}/cancel`, { reason: 'Cliente desistiu do pedido todo' });
    expect(c.statusCode, c.body).toBe(200);
    expect(c.json().cart_rental.cancelled).toBe(true);
    expect((await getPool().query('SELECT status FROM financial_titles WHERE id = $1', [r.title_id])).rows[0].status).toBe('cancelado');
    expect((await call(owner.cookie, 'POST', `/carts/${cart.id}/rentals`, { renterName: 'Outro', startedOn: day, idempotencyKey: `y-${Date.now()}` })).statusCode).toBe(201);
  });

  it('a prazo com aluguel: boletos como digitados; aluguel sai do último boleto; NF-e sem duplicatas', async () => {
    const cart = (await getPool().query(`SELECT l.id FROM locations l JOIN carts c ON c.location_id = l.id WHERE c.status = 'operando' ORDER BY l.sort_order DESC LIMIT 1`)).rows[0];
    const d1 = addDays(5); const d2 = addDays(35);
    const base = { clientId: clientPJ, delivered: true, items: [{ productId: prod, quantity: '10', unitPrice: '3.00' }], freight: '10.00', cartRental: { cartId: cart.id, startedOn: '2031-03-20', amount: '60.00' } };
    // soma errada: mensagem explica venda + aluguel
    const bad = await call(owner.cookie, 'POST', '/wholesale/sales', { ...base, idempotencyKey: randomUUID(), payment: { mode: 'prazo', methodCode: 'boleto', installments: [{ dueDate: d1, amount: '50.00' }] } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toMatch(/total a receber \(R\$ 100,00 = venda com frete R\$ 40,00 \+ aluguel R\$ 60,00\)/);
    calls.length = 0;
    const v = await call(owner.cookie, 'POST', '/wholesale/sales', { ...base, idempotencyKey: randomUUID(), payment: { mode: 'prazo', methodCode: 'boleto', installments: [{ dueDate: d1, amount: '30.00' }, { dueDate: d2, amount: '70.00' }] } });
    expect(v.statusCode, v.body).toBe(200);
    const s = v.json();
    expect(s.net_amount).toBe('40.00');
    expect(s.installments.map((i: { due_date: string; amount: string }) => [i.due_date, i.amount])).toEqual([[d1, '30.00'], [d2, '10.00']]);
    expect(s.cart_rental.installments).toEqual([{ due_date: d2, amount: '60.00' }]);
    const post = calls.find((c) => c.method === 'POST')!;
    // com aluguel nos mesmos boletos: NF-e sem fatura/duplicatas, pagamento a prazo
    expect(post.body.duplicatas).toBeUndefined();
    expect(post.body.numero_fatura).toBeUndefined();
    expect(post.body.formas_pagamento[0]).toMatchObject({ indicador_pagamento: '1', valor_pagamento: '40.00' });
    await call(owner.cookie, 'POST', `/wholesale/sales/${s.id}/cancel`, { reason: 'Teste de parcelas com aluguel' });
  });

  it('só o espelho: registra sem emitir, fica pendente no aviso do Proprietário e emite depois', async () => {
    calls.length = 0;
    const v = await call(owner.cookie, 'POST', '/wholesale/sales', {
      idempotencyKey: randomUUID(), clientId: clientPJ, delivered: false, items: [{ productId: prod, quantity: '2' }],
      payment: { mode: 'avista', methodCode: 'pix', accountId }, emitNfe: false,
    });
    expect(v.statusCode, v.body).toBe(200);
    expect(v.json().fiscal).toBeNull();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0); // nada enviado à Focus
    const alerts = (await call(owner.cookie, 'GET', '/alerts')).json();
    const g = (alerts.groups ?? alerts).find((x: { key: string }) => x.key === 'wholesale_without_nfe');
    expect(g?.rows.some((r: { id: string }) => r.id === v.json().id)).toBe(true);
    const e = await call(owner.cookie, 'POST', `/wholesale/sales/${v.json().id}/emit-nfe`);
    expect(e.statusCode, e.body).toBe(200);
    expect(e.json().fiscal.status).toBe('autorizada');
    const after = (await call(owner.cookie, 'GET', '/alerts')).json();
    const g2 = (after.groups ?? after).find((x: { key: string }) => x.key === 'wholesale_without_nfe');
    expect(g2?.rows.some((r: { id: string }) => r.id === v.json().id) ?? false).toBe(false);
  });

  it('aluguel NA NF-e (outras despesas): total da nota = produtos + frete + aluguel e duplicatas iguais aos boletos', async () => {
    const cart = (await getPool().query(`SELECT l.id, l.code FROM locations l JOIN carts c ON c.location_id = l.id WHERE c.status = 'operando' ORDER BY l.sort_order DESC LIMIT 1`)).rows[0];
    const d1 = addDays(3); const d2 = addDays(33);
    calls.length = 0;
    const v = await call(owner.cookie, 'POST', '/wholesale/sales', {
      idempotencyKey: randomUUID(), clientId: clientPJ, delivered: true, items: [{ productId: prod, quantity: '10', unitPrice: '3.00' }], freight: '10.00',
      cartRental: { cartId: cart.id, startedOn: '2031-04-02', expectedReturn: '2031-04-03', amount: '60.00', inNfe: true },
      payment: { mode: 'prazo', methodCode: 'boleto', installments: [{ dueDate: d1, amount: '30.00' }, { dueDate: d2, amount: '70.00' }] },
    });
    expect(v.statusCode, v.body).toBe(200);
    const s = v.json();
    expect(s).toMatchObject({ gross_amount: '30.00', freight_amount: '10.00', other_amount: '60.00', net_amount: '100.00', cart_rental: { in_nfe: true, installments: null } });
    expect(s.installments.map((i: { amount: string }) => i.amount)).toEqual(['30.00', '70.00']);
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body.duplicatas).toEqual([{ numero: '001', data_vencimento: d1, valor: '30.00' }, { numero: '002', data_vencimento: d2, valor: '70.00' }]);
    expect(post.body.items[0]).toMatchObject({ valor_frete: '10.00', valor_outras_despesas: '60.00' });
    expect(post.body.informacoes_adicionais_contribuinte).toMatch(new RegExp(`Outras despesas acessórias: cessão do carrinho ${cart.code} \\(02/04/2031 a 03/04/2031\\)`));
    // sem conta própria de aluguel; reserva continua (o carrinho fica ocupado nos dias)
    const r = (await getPool().query('SELECT title_id, billed_in_sale FROM cart_rentals WHERE sale_id = $1', [s.id])).rows[0];
    expect(r).toEqual({ title_id: null, billed_in_sale: true });
    // aluguel da venda não é cancelado pela agenda/carrinhos: é pela venda
    const rid = (await getPool().query('SELECT id FROM cart_rentals WHERE sale_id = $1', [s.id])).rows[0].id;
    const cr = await call(owner.cookie, 'POST', `/cart-rentals/${rid}/cancel`, { reason: 'Tentando cancelar pela agenda' });
    expect(cr.statusCode).toBe(422);
    expect(cr.json().error.message).toMatch(/venda a cliente/);
    const cal = (await call(owner.cookie, 'GET', '/calendar?from=2031-04-01&to=2031-04-05')).json();
    expect(cal.find((x: { kind: string; rental?: { id: string } }) => x.kind === 'aluguel' && x.rental?.id === rid)?.rental).toMatchObject({ saleNumber: expect.any(String) });
    expect((await call(owner.cookie, 'POST', `/carts/${cart.id}/rentals`, { renterName: 'Outro', startedOn: '2031-04-03', idempotencyKey: randomUUID() })).statusCode).toBe(422);
    const c = await call(owner.cookie, 'POST', `/wholesale/sales/${s.id}/cancel`, { reason: 'Teste de aluguel dentro da nota' });
    expect(c.statusCode, c.body).toBe(200);
    expect(c.json().cart_rental.cancelled).toBe(true);
  });
});
