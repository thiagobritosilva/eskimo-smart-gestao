import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { asRole, setupApp } from './helpers.js';

/** Extrato fictício no formato do Bradesco (planilha XML) — nenhum dado real. */
type Row = [string, string, string, string, string, string];
function bradesco(agConta: string, main: Row[], last: Row[] = []) {
  const cell = (v: string, merge = 0) => `<Cell${merge ? ` ss:MergeAcross="${merge}"` : ''}><Data ss:Type="String"${v ? `>${v}</Data>` : '/>'}</Cell>`;
  const row = (r: Row) => `<Row>${r.map((v) => cell(v)).join('')}</Row>`;
  const header = `<Row>${['Data', 'Lançamento', 'Dcto.', 'Crédito (R$)', 'Débito (R$)', 'Saldo (R$)'].map((v) => cell(v)).join('')}</Row>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Worksheet ss:Name="Extrato"><Table>
<Row>${cell(`Extrato de: Agência: ${agConta.split('/')[0]}  Conta: ${agConta.split('/')[1]}`, 5)}</Row>
${header}
<Row>${cell(main[0]![0])}${cell('SALDO ANTERIOR', 3)}${cell('1.000,00')}</Row>
${main.map(row).join('\n')}
<Row>${cell('Total')}${cell('x')}${cell('x')}${cell(main[main.length - 1]![5])}</Row>
${last.length ? `<Row>${cell('Últimos Lançamentos')}</Row>${header}${last.map(row).join('\n')}<Row>${cell('Total')}${cell('x')}${cell('x')}${cell(last[last.length - 1]![5])}</Row>` : ''}
<Row>${cell('Saldos Invest Fácil / Plus')}</Row>
<Row>${cell('Data')}${cell('Histórico')}${cell('Valor (R$)')}</Row>
<Row>${cell('10/03/2026')}${cell('SALDO INVEST FÁCIL')}${cell('500,00')}</Row>
</Table></Worksheet></Workbook>`;
}
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

let app: FastifyInstance;
let owner: { cookie: string; id: string };
const cat: Record<string, string> = {};
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, payload, headers: { cookie: owner.cookie } });

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  for (const r of (await getPool().query("SELECT id, name, kind FROM financial_categories")).rows) cat[`${r.kind}:${r.name}`] = r.id;
});
afterAll(async () => { await app.close(); await closePool(); });

const anyCat = (kind: 'despesa' | 'receita') => Object.entries(cat).find(([k]) => k.startsWith(`${kind}:`))![1];

describe('Extrato bancário importado', () => {
  it('importa sem duplicar, classifica por origem, confere, lança, baixa e transfere', async () => {
    const tag = randomUUID().slice(0, 6).toUpperCase();
    const ag = `${Math.floor(Math.random() * 9000) + 1000}/${Math.floor(Math.random() * 900000)}-1`;
    const mkAcc = async (name: string) => {
      const r = await call('POST', '/api/finance/accounts', { kind: 'banco', name, openingBalance: '1000.00', openingDate: '2026-01-01' });
      expect(r.statusCode, r.body).toBe(201);
      return r.json().id as string;
    };
    const acc = await mkAcc(`Banco Ficticio ${tag}`);
    const other = await mkAcc(`Outro Banco ${tag}`);

    // conta de luz já paga pelo financeiro (não pode duplicar quando o extrato chegar)
    const luz = await call('POST', '/api/finance/titles', { idempotencyKey: randomUUID(), direction: 'pagar', description: 'Luz (teste)', categoryId: anyCat('despesa'), competenceDate: '2026-03-01', totalAmount: '150.00', settleNow: { accountId: acc, occurredAt: '2026-03-09T10:00:00-03:00' } });
    expect(luz.statusCode, luz.body).toBe(201);
    // recebível da maquininha (100,00) que cai com taxa (recebe 97,00)
    const rec = await call('POST', '/api/finance/titles', { idempotencyKey: randomUUID(), direction: 'receber', description: 'Cartão débito 06/03 (teste)', categoryId: anyCat('receita'), competenceDate: '2026-03-06', totalAmount: '100.00', plan: { count: 1, firstDueDate: '2026-03-09' } });
    const recInst = (await call('GET', `/api/finance/titles/${rec.json().id}`)).json().installments[0].id as string;

    const v1 = bradesco(ag, [
      ['09/03/2026', 'PIX RECEBIDO\nREM: CIELO S.A - INSTITUIC 09/03', '4000004', '97,00', '', '1.097,00'],
      ['09/03/2026', 'PIX RECEBIDO\nREM: CLIENTE FICTICIO UM  07/03', '4000005', '12,50', '', '1.109,50'],
      ['09/03/2026', 'PIX QR CODE DINAMICO\nDES: ENERGIA FICTICIA SA 09/03', '4000006', '', '-150,00', '959,50'],
      ['10/03/2026', `PIX ENVIADO\nDES: IMOBILIARIA ${tag}  10/03`, '4000007', '', '-800,00', '159,50'],
      ['10/03/2026', 'RENTAB.INVEST FACILCRED*', '4000002', '0,03', '', '159,53'],
    ], [
      ['11/03/2026', `PIX RECEBIDO\nREM: EMPRESA PROPRIA ${tag} 11/03`, '4000003', '300,00', '', '459,53'],
    ]);

    const pv = await call('POST', '/api/finance/bank-statements/preview', { accountId: acc, base64: b64(v1) });
    expect(pv.statusCode, pv.body).toBe(200);
    expect(pv.json()).toMatchObject({ bank: 'Bradesco', linesTotal: 6, linesNew: 6, entradas: '409.53', saidas: '950.00', closingBalance: '459.53', periodFrom: '2026-03-09', periodTo: '2026-03-11', blocker: null });

    const imp = await call('POST', '/api/finance/bank-statements/import', { accountId: acc, fileName: 'extrato-ficticio.xmls', base64: b64(v1) });
    expect(imp.statusCode, imp.body).toBe(200);
    expect(imp.json()).toMatchObject({ linesTotal: 6, linesNew: 6, autoMatched: 1 }); // a conta de luz já paga foi apenas conferida

    // extrato seguinte, sobreposto ao anterior: só acrescenta o que é novo
    const v2 = bradesco(ag, [
      ['11/03/2026', `PIX RECEBIDO\nREM: EMPRESA PROPRIA ${tag} 11/03`, '4000003', '300,00', '', '459,53'],
      ['12/03/2026', 'TARIFA REGISTRO COBRANCA\nQUANDO DO REGISTRO      00000001', '7000001', '', '-1,49', '458,04'],
    ]);
    const imp2 = await call('POST', '/api/finance/bank-statements/import', { accountId: acc, fileName: 'extrato-2.xmls', base64: b64(v2) });
    expect(imp2.json()).toMatchObject({ linesTotal: 2, linesNew: 1 });

    // o mesmo extrato não pode ir para outra conta
    const wrong = await call('POST', '/api/finance/bank-statements/import', { accountId: other, base64: b64(v2) });
    expect(wrong.statusCode).toBe(422);

    // regra: imobiliária = aluguel (vale para os próximos extratos)
    const rule = await call('PUT', '/api/finance/bank-statements/rules', { match: `Imobiliária ${tag}`, groupCode: 'aluguel', label: 'Aluguel da loja', categoryId: anyCat('despesa') });
    expect(rule.statusCode, rule.body).toBe(200);
    const companyRule = await call('PUT', '/api/finance/bank-statements/rules', { match: `EMPRESA PROPRIA ${tag}`, groupCode: 'transferencia_propria', label: 'Conta da empresa em outro banco' });
    expect(companyRule.statusCode, companyRule.body).toBe(200);

    const get = async () => (await call('GET', `/api/finance/bank-statements/lines?accountId=${acc}&from=2026-03-01&to=2026-03-31`)).json();
    let data = await get();
    expect(data.totals).toMatchObject({ linhas: 7, entradas: '409.53', saidas: '951.49' });
    const byDoc = (d: string) => data.lines.find((l: { doc: string }) => l.doc === d);
    expect(byDoc('4000004')).toMatchObject({ group: 'maquininha', label: 'Cielo', status: 'pendente' });
    expect(byDoc('4000005')).toMatchObject({ group: 'pix_cliente', eventOn: '2026-03-07', postedOn: '2026-03-09' });
    expect(byDoc('4000006')).toMatchObject({ status: 'no_financeiro', linkHow: 'conferido' });
    expect(byDoc('4000007')).toMatchObject({ group: 'aluguel', label: 'Aluguel da loja', suggestedCategoryId: anyCat('despesa') });
    expect(byDoc('4000002')).toMatchObject({ group: 'rendimento' });
    expect(byDoc('7000001')).toMatchObject({ group: 'tarifa' });
    expect(byDoc('4000003')).toMatchObject({ group: 'transferencia_propria' });
    const cielo = data.bySource.find((s: { label: string }) => s.label === 'Cielo');
    expect(cielo).toMatchObject({ direction: 'entrada', group: 'maquininha', count: 1, total: '97.00' });
    expect(data.weekday[6]).toMatchObject({ count: 1, total: '12.50' }); // Pix de sábado (07/03) conta no sábado

    // lançar o aluguel (despesa já paga na data do extrato)
    const al = await call('POST', `/api/finance/bank-statements/lines/${byDoc('4000007').id}/launch`, { categoryId: anyCat('despesa') });
    expect(al.statusCode, al.body).toBe(200);
    const again = await call('POST', `/api/finance/bank-statements/lines/${byDoc('4000007').id}/launch`, { categoryId: anyCat('despesa') });
    expect(again.statusCode).toBe(409);
    // transferência própria não pode virar receita
    const bad = await call('POST', `/api/finance/bank-statements/lines/${byDoc('4000003').id}/launch`, { categoryId: anyCat('receita') });
    expect(bad.statusCode).toBe(422);

    // Cielo: baixa o recebível de 100,00 com taxa de 3,00
    const cands = (await call('GET', `/api/finance/bank-statements/lines/${byDoc('4000004').id}/candidates`)).json();
    expect(cands.installments.some((i: { id: string }) => i.id === recInst)).toBe(true);
    const st = await call('POST', `/api/finance/bank-statements/lines/${byDoc('4000004').id}/settle`, { installmentId: recInst, fee: '3.00' });
    expect(st.statusCode, st.body).toBe(200);
    const title = (await call('GET', `/api/finance/titles/${rec.json().id}`)).json();
    expect(title.status).toBe('quitado');

    // transferência da outra conta da empresa
    const tr = await call('POST', `/api/finance/bank-statements/lines/${byDoc('4000003').id}/transfer`, { otherAccountId: other });
    expect(tr.statusCode, tr.body).toBe(200);

    // lançar em lote o Pix do cliente, o rendimento e a tarifa
    const many = await call('POST', '/api/finance/bank-statements/launch-many', { lineIds: [byDoc('4000005').id, byDoc('4000002').id], categoryId: anyCat('receita') });
    expect(many.json()).toMatchObject({ launched: 2, failed: [] });
    const tarifa = await call('POST', `/api/finance/bank-statements/lines/${byDoc('7000001').id}/launch`, { categoryId: anyCat('despesa') });
    expect(tarifa.statusCode, tarifa.body).toBe(200);

    data = await get();
    expect(data.totals.pendentes).toBe(0);
    // saldo do sistema bate com o do banco na última data
    expect(data.balance).toEqual({ on: '2026-03-12', bank: '458.04', system: '458.04' });
    const bal = (await getPool().query('SELECT balance::text FROM financial_account_balances WHERE account_id = $1', [other])).rows[0];
    expect(bal.balance).toBe('700.00');

    // desfazer: conferência pode ser desvinculada; lançamento só por estorno
    const un = await call('POST', `/api/finance/bank-statements/lines/${byDoc('4000006').id}/unlink`, { reason: 'conferência errada (teste)' });
    expect(un.statusCode, un.body).toBe(200);
    const un2 = await call('POST', `/api/finance/bank-statements/lines/${byDoc('4000007').id}/unlink`, { reason: 'teste' });
    expect(un2.statusCode).toBe(422);
    const re = await call('POST', `/api/finance/bank-statements/lines/${byDoc('4000006').id}/match`, { transactionId: byDoc('4000006').transactionId });
    expect(re.statusCode, re.body).toBe(200);
    // estornando o lançamento do aluguel, a linha volta a ficar pendente
    const rv = await call('POST', `/api/finance/transactions/${al.json().transactionId}/reverse`, { reason: 'lançado na categoria errada (teste)' });
    expect(rv.statusCode, rv.body).toBe(201);
    data = await get();
    expect(byDoc('4000007').status).toBe('pendente');

    // linhas do extrato são imutáveis
    await expect(getPool().query('UPDATE bank_statement_lines SET amount = 1 WHERE account_id = $1', [acc])).rejects.toThrow();
  });

  it('lê OFX', async () => {
    const tag = randomUUID().slice(0, 6);
    const acc = (await call('POST', '/api/finance/accounts', { kind: 'banco', name: `Banco OFX ${tag}`, openingBalance: '0.00', openingDate: '2026-01-01' })).json().id;
    const ofx = `OFXHEADER:100\nDATA:OFXSGML\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKACCTFROM><BANKID>0237<ACCTID>${tag}</BANKACCTFROM><BANKTRANLIST>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260305120000[-3:BRT]<TRNAMT>25.50<FITID>A1<MEMO>PIX RECEBIDO<NAME>CLIENTE FICTICIO</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260306<TRNAMT>-10.00<FITID>A2<MEMO>TARIFA</STMTTRN>
</BANKTRANLIST><LEDGERBAL><BALAMT>15.50</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    const r = await call('POST', '/api/finance/bank-statements/import', { accountId: acc, base64: b64(ofx) });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ linesTotal: 2, linesNew: 1 + 1 });
    const again = await call('POST', '/api/finance/bank-statements/import', { accountId: acc, base64: b64(ofx) });
    expect(again.json().linesNew).toBe(0);
  });
});
