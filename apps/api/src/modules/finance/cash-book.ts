import ExcelJS from 'exceljs';
import { getPool } from '../../db/pool.js';
import { fromCents, toCents } from '../../lib/money.js';

/**
 * Livro caixa: todas as entradas e saídas de dinheiro (razão financeiro imutável), em ordem cronológica, com saldo anterior,
 * saldo após cada lançamento, totais e saldo final. Estornos aparecem como lançamentos próprios (nada é apagado).
 * Sem conta escolhida (consolidado), transferências/sangrias/suprimentos entre contas próprias ficam de fora — elas se anulam.
 */
const TZ = 'America/Sao_Paulo';
const localDate = (col: string) => `(${col} AT TIME ZONE '${TZ}')::date`;
const INTERNAL = `('transferencia', 'sangria', 'suprimento')`;
export const MAX_ROWS = 5000;
/** centavos de um valor que pode ser negativo (saldo) */
const sc = (v: string) => (v.trim().startsWith('-') ? -toCents(v.trim().slice(1)) : toCents(v));
const KIND: Record<string, string> = {
  liquidacao: 'Pagamento/recebimento', transferencia: 'Transferência', sangria: 'Sangria', suprimento: 'Suprimento',
  ajuste_caixa: 'Ajuste de fechamento', estorno: 'Estorno', abertura: 'Saldo inicial da conta',
};

export interface CashBookFilters { from: string; to: string; accountId?: string }
export interface CashBookRow {
  id: string; number: string | null; date: string; occurredAt: string; kind: string; kindLabel: string; description: string;
  category: string | null; counterparty: string | null; document: string | null; account: string; paymentMethod: string | null;
  entrada: string | null; saida: string | null; saldo: string; reversed: boolean; userName: string | null; titleId: string | null;
}

export async function cashBook(f: CashBookFilters) {
  const db = getPool();
  const acc = f.accountId ? 'AND a.id = $3' : '';
  const params: unknown[] = [f.from, f.to];
  if (f.accountId) params.push(f.accountId);
  const internal = f.accountId ? '' : `AND t.kind NOT IN ${INTERNAL}`;
  const account = f.accountId
    ? (await db.query<{ name: string; kind: string }>('SELECT name, kind FROM financial_accounts WHERE id = $1', [f.accountId])).rows[0] ?? null
    : null;

  const opening = (await db.query<{ v: string }>(
    `SELECT (coalesce((SELECT sum(a.opening_balance) FROM financial_accounts a WHERE a.opening_date < $1::date ${f.accountId ? 'AND a.id = $2' : ''}), 0)
           + coalesce((SELECT sum(CASE t.direction WHEN 'entrada' THEN t.amount ELSE -t.amount END)
                       FROM financial_transactions t JOIN financial_accounts a ON a.id = t.account_id
                       WHERE ${localDate('t.occurred_at')} < $1::date ${internal} ${f.accountId ? 'AND a.id = $2' : ''}), 0))::text AS v`,
    f.accountId ? [f.from, f.accountId] : [f.from],
  )).rows[0]!.v;

  const { rows } = await db.query<{
    id: string; number: string | null; d: string; occurred_at: string; kind: string; description: string; direction: 'entrada' | 'saida'; amount: string;
    category: string | null; counterparty: string | null; document: string | null; account: string; payment_method: string | null;
    reversed: boolean; user_name: string | null; title_id: string | null;
  }>(
    `SELECT * FROM (
       SELECT t.id::text, t.number::text, ${localDate('t.occurred_at')}::text AS d, t.occurred_at::text, t.kind, t.description, t.direction, t.amount::text,
              coalesce(c.name, tc.name, (SELECT coalesce(oc.name, otc.name) FROM financial_transactions o
                LEFT JOIN installment_settlements os ON os.transaction_id = o.id LEFT JOIN financial_installments oi ON oi.id = os.installment_id
                LEFT JOIN financial_titles ot ON ot.id = oi.title_id LEFT JOIN financial_categories otc ON otc.id = ot.category_id
                LEFT JOIN financial_categories oc ON oc.id = o.category_id WHERE o.id = t.reverses_id)) AS category, ti.counterparty, ti.document, a.name AS account, pm.name AS payment_method,
              EXISTS (SELECT 1 FROM financial_transactions x WHERE x.reverses_id = t.id) AS reversed, u.name AS user_name, ti.id::text AS title_id
       FROM financial_transactions t
       JOIN financial_accounts a ON a.id = t.account_id
       LEFT JOIN installment_settlements s ON s.transaction_id = t.id
       LEFT JOIN financial_installments i ON i.id = s.installment_id
       LEFT JOIN financial_titles ti ON ti.id = i.title_id
       LEFT JOIN financial_categories tc ON tc.id = ti.category_id
       LEFT JOIN financial_categories c ON c.id = t.category_id
       LEFT JOIN payment_methods pm ON pm.code = t.payment_method_code
       LEFT JOIN users u ON u.id = t.user_id
       WHERE ${localDate('t.occurred_at')} BETWEEN $1::date AND $2::date ${internal} ${acc}
       UNION ALL
       SELECT 'abertura-' || a.id, NULL, a.opening_date::text, (a.opening_date::timestamp AT TIME ZONE '${TZ}')::text, 'abertura',
              'Saldo inicial — ' || a.name, CASE WHEN a.opening_balance >= 0 THEN 'entrada' ELSE 'saida' END, abs(a.opening_balance)::text,
              NULL, NULL, NULL, a.name, NULL, false, NULL, NULL
       FROM financial_accounts a WHERE a.opening_balance <> 0 AND a.opening_date BETWEEN $1::date AND $2::date ${acc}
     ) x ORDER BY occurred_at, (kind = 'abertura') DESC, number::bigint NULLS FIRST
     LIMIT ${MAX_ROWS + 1}`,
    params,
  );
  const truncated = rows.length > MAX_ROWS;
  let bal = sc(opening);
  let inc = 0;
  let out = 0;
  const items: CashBookRow[] = rows.slice(0, MAX_ROWS).map((r) => {
    const c = toCents(r.amount);
    if (r.direction === 'entrada') { bal += c; inc += c; } else { bal -= c; out += c; }
    return {
      id: r.id, number: r.number, date: r.d, occurredAt: r.occurred_at, kind: r.kind, kindLabel: KIND[r.kind] ?? r.kind, description: r.description,
      category: r.category, counterparty: r.counterparty, document: r.document, account: r.account, paymentMethod: r.payment_method,
      entrada: r.direction === 'entrada' ? r.amount : null, saida: r.direction === 'saida' ? r.amount : null, saldo: fromCents(bal),
      reversed: r.reversed, userName: r.user_name, titleId: r.title_id,
    };
  });
  // resumo por dia (mesma base)
  const days = new Map<string, { date: string; entradas: number; saidas: number; saldo: number; qtd: number }>();
  for (const it of items) {
    const d = days.get(it.date) ?? { date: it.date, entradas: 0, saidas: 0, saldo: 0, qtd: 0 };
    d.entradas += it.entrada ? toCents(it.entrada) : 0;
    d.saidas += it.saida ? toCents(it.saida) : 0;
    d.saldo = sc(it.saldo);
    d.qtd += 1;
    days.set(it.date, d);
  }
  return {
    from: f.from, to: f.to, account: account ? { id: f.accountId, ...account } : null, consolidated: !f.accountId,
    openingBalance: fromCents(sc(opening)), totalEntradas: fromCents(inc), totalSaidas: fromCents(out), closingBalance: fromCents(bal),
    count: items.length, truncated,
    days: [...days.values()].map((d) => ({ date: d.date, qtd: d.qtd, entradas: fromCents(d.entradas), saidas: fromCents(d.saidas), saldo: fromCents(d.saldo) })),
    items,
  };
}

const br = (ymd: string) => ymd.split('-').reverse().join('/');

export async function cashBookXlsx(f: CashBookFilters, company: { name: string | null; document: string | null }, issuedBy: string | null) {
  const b = await cashBook(f);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Eskimo Smart Gestão';
  const ws = wb.addWorksheet('Livro caixa', { pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 }, views: [{ state: 'frozen', ySplit: 5 }] });
  ws.columns = [
    { key: 'data', width: 11 }, { key: 'num', width: 8 }, { key: 'hist', width: 44 }, { key: 'cat', width: 22 }, { key: 'doc', width: 16 },
    { key: 'conta', width: 18 }, { key: 'forma', width: 14 }, { key: 'ent', width: 14 }, { key: 'sai', width: 14 }, { key: 'saldo', width: 15 },
  ];
  const money = '#,##0.00;[Red]-#,##0.00';
  ws.mergeCells('A1:J1');
  ws.getCell('A1').value = `LIVRO CAIXA — ${company.name ?? ''}${company.document ? ` — CNPJ ${company.document}` : ''}`;
  ws.getCell('A1').font = { bold: true, size: 13 };
  ws.mergeCells('A2:J2');
  ws.getCell('A2').value = `Período: ${br(b.from)} a ${br(b.to)} · ${b.account ? `Conta: ${b.account.name}` : 'Todas as contas (consolidado, sem transferências internas)'} · Emitido em ${new Date().toLocaleString('pt-BR', { timeZone: TZ })}${issuedBy ? ` por ${issuedBy}` : ''}`;
  ws.getCell('A2').font = { size: 9, color: { argb: 'FF555555' } };
  const header = ws.getRow(5);
  header.values = ['Data', 'Nº', 'Histórico', 'Categoria', 'Documento', 'Conta', 'Forma', 'Entrada', 'Saída', 'Saldo'];
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF8B1A1A' } }; });
  const op = ws.getRow(4);
  op.values = [br(b.from), '', 'SALDO ANTERIOR', '', '', '', '', null, null, Number(b.openingBalance)];
  op.font = { bold: true, italic: true };
  op.getCell(10).numFmt = money;
  for (const it of b.items) {
    const hist = `${it.description}${it.counterparty ? ` — ${it.counterparty}` : ''}${it.kind === 'estorno' ? ' (estorno)' : ''}${it.reversed ? ' [estornado]' : ''}`;
    const r = ws.addRow([br(it.date), it.number ?? '', hist, it.category ?? it.kindLabel, it.document ?? '', it.account, it.paymentMethod ?? '',
      it.entrada ? Number(it.entrada) : null, it.saida ? Number(it.saida) : null, Number(it.saldo)]);
    [8, 9, 10].forEach((i) => { r.getCell(i).numFmt = money; });
    r.getCell(8).font = { color: { argb: 'FF047857' } };
    r.getCell(9).font = { color: { argb: 'FFB91C1C' } };
    if (it.reversed || it.kind === 'estorno') r.font = { italic: true, color: { argb: 'FF777777' } };
  }
  const tot = ws.addRow(['', '', 'TOTAIS DO PERÍODO', '', '', '', '', Number(b.totalEntradas), Number(b.totalSaidas), Number(b.closingBalance)]);
  tot.font = { bold: true };
  [8, 9, 10].forEach((i) => { tot.getCell(i).numFmt = money; tot.getCell(i).border = { top: { style: 'thin' } }; });
  ws.addRow([]);
  ws.addRow(['', '', `Saldo anterior ${Number(b.openingBalance).toLocaleString('pt-BR', { minimumFractionDigits: 2 })} + entradas ${Number(b.totalEntradas).toLocaleString('pt-BR', { minimumFractionDigits: 2 })} − saídas ${Number(b.totalSaidas).toLocaleString('pt-BR', { minimumFractionDigits: 2 })} = saldo final ${Number(b.closingBalance).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`]).font = { size: 9 };
  if (b.truncated) ws.addRow(['', '', `ATENÇÃO: período com mais de ${MAX_ROWS} lançamentos; reduza o período para ver todos.`]).font = { bold: true, color: { argb: 'FFB91C1C' } };
  ws.addRow([]);
  ws.addRow(['', '', 'Responsável: ______________________________', '', '', 'Conferido por: ______________________', '', '', 'Data: ___/___/____']);
  ws.headerFooter.oddFooter = '&LLivro caixa&CPágina &P de &N&R' + br(b.from) + ' a ' + br(b.to);
  return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), book: b };
}
