import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Cadastro de clientes: mensagens claras ao salvar e importação do XML do sistema anterior. Dados fictícios. */
let app: FastifyInstance;
let owner: { cookie: string };
const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url: `/api${url}`, payload: payload as Record<string, unknown>, headers: { cookie: owner.cookie } });
const tag = String(Date.now()).slice(-6);
const rec = (code: string, razao: string, fantasia: string, doc: string, tel = '', cidade = 'BRASILIA', bairro = 'Vicente Pires') => `<fat009_1>
 <C__digo>${code}</C__digo>
 <Equipamento>&lt;style&gt; #imgItem { width: 17px; } &lt;/style&gt; &lt;center&gt;&lt;img src=&apos;x.png&apos; /&gt;&lt;/center&gt;</Equipamento>
 <Raz__o_social>${razao}</Raz__o_social><Nome_fantasia>${fantasia}</Nome_fantasia><Bairro>${bairro}</Bairro><Cidade>${cidade}</Cidade>
 <__rea>1-PADRAO</__rea><Logradouro>RUA 8 CHACARA 10</Logradouro><Rede>1-PADRAO</Rede><CNPJ_CPF>${doc}</CNPJ_CPF><Telefone>${tel}</Telefone>
 <Dt____ltima_venda>12/05/2026</Dt____ltima_venda><TAG__s></TAG__s>
</fat009_1>`;
const xml = `<?xml version="1.0" encoding="UTF-8" ?>\r\n<root>
${rec(`T${tag}1`, 'MERCEARIA FICTICIA LTDA', `MERCEARIA FICTICIA ${tag}`, '27.481.396/0001-92', '_613573-0087')}
${rec(`T${tag}2`, 'FILIAL DA MERCEARIA', `FILIAL FICTICIA ${tag}`, '27.481.396/0001-92')}
${rec(`T${tag}3`, 'AO CONSUMIDOR', `AO CONSUMIDOR ${tag}`, '000.000.000-00')}
${rec(`T${tag}4`, 'PESSOA FICTICIA', '', '418.362.957-82', '', 'GOIANIA', 'Centro')}
${rec(`T${tag}5`, 'BAR & LANCHE FICTICIO', `BAR &amp; LANCHE ${tag}`, '')}
</root>`;

beforeAll(async () => { app = await setupApp(); owner = await asRole(app, 'PROPRIETARIO'); });
afterAll(async () => { await app.close(); await closePool(); });

describe('Clientes — salvar e importar', () => {
  it('salvar: CPF/CNPJ ou CEP incompletos e nome repetido dão mensagem clara (antes: "erro interno")', async () => {
    const base = { name: `Cliente Salvar ${tag}`, city: 'Brasília', uf: 'DF', email: '' };
    const a = await post('/wholesale/clients', { ...base, document: '123.456.789-0' });
    expect(a.statusCode).toBe(400);
    expect(a.json().error.message).toMatch(/CPF tem 11 dígitos e CNPJ tem 14 — foram digitados 10/);
    const b = await post('/wholesale/clients', { ...base, document: '123.456.789-00' });
    expect(b.json().error.message).toMatch(/CPF inválido/);
    const c = await post('/wholesale/clients', { ...base, cep: '7211000' });
    expect(c.json().error.message).toMatch(/CEP tem 8 dígitos/);
    const ok = await post('/wholesale/clients', base); // e-mail em branco não atrapalha
    expect(ok.statusCode, ok.body).toBe(200);
    const dup = await post('/wholesale/clients', base);
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.message).toMatch(/Já existe um cliente/);
  });

  it('importa o XML do sistema anterior: prévia, avisos, desmarcar e repetir sem duplicar', async () => {
    const pv = await post('/wholesale/clients/import/preview', { xml });
    expect(pv.statusCode, pv.body).toBe(200);
    const rows = pv.json().rows as { line: number; finalName: string; document: string | null; docNote: string | null; phone: string | null; city: string; uf: string | null; action: string }[];
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatchObject({ document: '27481396000192', phone: '(61) 3573-0087', city: 'Brasília', uf: 'DF', action: 'criar' });
    expect(rows[1]).toMatchObject({ document: null, docNote: expect.stringMatching(/Mesmo CNPJ\/CPF/) });
    expect(rows[2]!.docNote).toMatch(/inválido/);
    expect(rows[3]).toMatchObject({ finalName: 'PESSOA FICTICIA', document: '41836295782', city: 'Goiania', uf: null });
    expect(rows[4]!.finalName).toBe(`BAR & LANCHE ${tag}`);
    // importa sem o "AO CONSUMIDOR"
    const im = await post('/wholesale/clients/import', { xml, skip: [3] });
    expect(im.statusCode, im.body).toBe(200);
    expect(im.json().created).toBe(4);
    const c = (await getPool().query(`SELECT name, legal_name, person_type, document, ibge_code, notes, legacy_code FROM ext_clients WHERE legacy_code = $1`, [`T${tag}1`])).rows[0];
    expect(c).toMatchObject({ legal_name: 'MERCEARIA FICTICIA LTDA', person_type: 'PJ', ibge_code: '5300108' });
    expect(c.notes).toContain(`(código T${tag}1); última venda 12/05/2026`);
    // de novo: nada novo (o desmarcado continua disponível)
    const again = (await post('/wholesale/clients/import/preview', { xml })).json();
    expect(again.summary).toMatchObject({ total: 5, criar: 1 });
    expect((await post('/wholesale/clients/import/preview', { xml: '<root><x>1</x></root>' })).statusCode).toBe(400);
  });
});
