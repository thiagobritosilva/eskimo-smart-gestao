import { createHash } from 'node:crypto';
import { Errors } from '../../lib/errors.js';

/**
 * Leitura do extrato do banco. Formatos aceitos:
 *  - Bradesco "Excel (.XMLS)": planilha XML (SpreadsheetML) com Data | Lançamento | Dcto. | Crédito | Débito | Saldo.
 *    Lê as seções de lançamentos (inclusive "Últimos Lançamentos"); ignora SALDO ANTERIOR, linhas "Total"
 *    e a tabela "Saldos Invest Fácil" (saldo de aplicação, não é movimento).
 *  - OFX (qualquer banco): blocos <STMTTRN>.
 * Nada é inventado: cada linha vem exatamente como o banco informou.
 */

export interface StatementLine {
  lineKey: string;
  postedOn: string;   // AAAA-MM-DD
  eventOn: string;    // data da operação (REM/DES dd/mm), senão = postedOn
  kind: string;
  counterparty: string | null;
  detail: string;
  doc: string | null;
  direction: 'entrada' | 'saida';
  amountCents: number;
  balanceAfterCents: number | null;
}

export interface ParsedStatement {
  bank: string;
  bankRef: string | null;
  sha256: string;
  periodFrom: string | null;
  periodTo: string | null;
  closingBalanceCents: number | null;
  lines: StatementLine[];
}

const decode = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');

/** "1.234,56" | "-1,49" → centavos com sinal; vazio → null */
function brMoney(s: string | undefined): number | null {
  const t = (s ?? '').trim();
  if (!t) return null;
  const m = /^(-)?\s*([\d.]+),(\d{2})$/.exec(t);
  if (!m) throw Errors.badRequest(`Valor não reconhecido no extrato: "${t}".`);
  const cents = Number(m[2]!.replace(/\./g, '')) * 100 + Number(m[3]);
  return m[1] ? -cents : cents;
}

const brDate = (s: string) => {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s.trim());
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};

/** Data da operação "dd/mm" no fim do texto; o ano é o do lançamento (ou o anterior, na virada do ano). */
function eventDate(text: string, posted: string): { rest: string; date: string } {
  const m = /\s+(\d{2})\/(\d{2})\s*$/.exec(text);
  if (!m) return { rest: text.trim(), date: posted };
  const [py, pm] = posted.split('-').map(Number) as [number, number];
  const mm = Number(m[2]);
  const y = mm > pm ? py - 1 : py;
  const d = `${y}-${m[2]}-${m[1]}`;
  // só aceita a data se for válida e não posterior ao lançamento
  const ok = !Number.isNaN(new Date(`${d}T12:00:00Z`).getTime()) && d <= posted;
  return { rest: text.slice(0, m.index).trim(), date: ok ? d : posted };
}

/** Linhas da planilha SpreadsheetML respeitando ss:Index e ss:MergeAcross (colunas 1..N). */
function spreadsheetRows(xml: string): string[][] {
  const rows: string[][] = [];
  const rowRe = /<Row\b[^>]*?(?:\/>|>([\s\S]*?)<\/Row>)/g;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(xml))) {
    const cells: string[] = [];
    let col = 1;
    const cellRe = /<Cell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Cell>)/g;
    let cm: RegExpExecArray | null;
    const body = rm[1] ?? '';
    while ((cm = cellRe.exec(body))) {
      const attrs = cm[1] ?? '';
      const idx = /ss:Index="(\d+)"/.exec(attrs);
      if (idx) col = Number(idx[1]);
      const data = /<Data\b[^>]*?(?:\/>|>([\s\S]*?)<\/Data>)/.exec(cm[2] ?? '');
      cells[col - 1] = decode((data?.[1] ?? '').replace(/<[^>]+>/g, ''));
      const merge = /ss:MergeAcross="(\d+)"/.exec(attrs);
      col += 1 + (merge ? Number(merge[1]) : 0);
    }
    rows.push(Array.from(cells, (c) => c ?? ''));
  }
  return rows;
}

function withKeys(lines: Omit<StatementLine, 'lineKey'>[], keyOf: (l: Omit<StatementLine, 'lineKey'>) => string): StatementLine[] {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    const base = keyOf(l);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { ...l, lineKey: n === 1 ? base : `${base}#${n}` };
  });
}

function parseBradesco(xml: string): Omit<ParsedStatement, 'sha256'> {
  const rows = spreadsheetRows(xml);
  let bankRef: string | null = null;
  const raw: Omit<StatementLine, 'lineKey'>[] = [];
  let inSection = false;
  let closing: number | null = null;
  for (const r of rows) {
    const c0 = (r[0] ?? '').trim();
    const ref = /Ag[êe]ncia:\s*(\d+)\s+Conta:\s*([\d-]+)/i.exec(r.join(' '));
    if (ref && !bankRef) bankRef = `Ag. ${ref[1]} · C/C ${ref[2]}`;
    if (c0 === 'Data') { inSection = /lan[çc]amento/i.test(r[1] ?? '') && /cr[ée]dito/i.test(r.join(' ')); continue; }
    if (!inSection) continue;
    if (/^total$/i.test(c0)) {
      const vals = r.filter((v) => /\d,\d{2}$/.test(v.trim()));
      if (vals.length) closing = brMoney(vals[vals.length - 1]);
      inSection = false;
      continue;
    }
    const posted = brDate(c0);
    if (!posted) continue;
    const text = (r[1] ?? '').replace(/\r/g, '');
    const [first = '', ...more] = text.split('\n');
    const kind = first.replace(/\s+/g, ' ').trim();
    if (/^SALDO\b/i.test(kind)) continue; // SALDO ANTERIOR / SALDO INVEST FÁCIL
    const credit = brMoney(r[3]);
    const debit = brMoney(r[4]);
    const value = credit ?? debit;
    if (value == null || value === 0) continue;
    const second = more.join(' ').replace(/\s+/g, ' ').trim();
    const ev = eventDate(second, posted);
    const party = /^(REM|DES):\s*(.+)$/i.exec(ev.rest);
    const counterparty = party ? party[2]!.trim() : (/^(TARIFA|RENTAB)/i.test(kind) ? null : (ev.rest || null));
    raw.push({
      postedOn: posted,
      eventOn: ev.date,
      kind,
      counterparty,
      detail: [kind, second].filter(Boolean).join(' — '),
      doc: (r[2] ?? '').trim() || null,
      direction: credit != null && credit > 0 ? 'entrada' : 'saida',
      amountCents: Math.abs(value),
      balanceAfterCents: brMoney(r[5]),
    });
  }
  if (!raw.length) throw Errors.badRequest('Nenhum lançamento encontrado no arquivo. Use o extrato do Bradesco em Excel (.XMLS) ou um arquivo OFX.');
  const lines = withKeys(raw, (l) => `${l.postedOn}|${l.doc ?? ''}|${l.direction}|${l.amountCents}`);
  const dates = lines.map((l) => l.postedOn).sort();
  return { bank: 'Bradesco', bankRef, periodFrom: dates[0]!, periodTo: dates[dates.length - 1]!, closingBalanceCents: closing, lines };
}

function parseOfx(src: string): Omit<ParsedStatement, 'sha256'> {
  const tag = (block: string, name: string) => {
    const m = new RegExp(`<${name}>([^<\\r\\n]*)`, 'i').exec(block);
    return m ? decode(m[1]!.trim()) : null;
  };
  const bankId = tag(src, 'BANKID');
  const acct = tag(src, 'ACCTID');
  const raw: Omit<StatementLine, 'lineKey'>[] = [];
  const fitids: string[] = [];
  for (const m of src.matchAll(/<STMTTRN>([\s\S]*?)(?:<\/STMTTRN>|(?=<STMTTRN>)|(?=<\/BANKTRANLIST>))/gi)) {
    const b = m[1]!;
    const dt = tag(b, 'DTPOSTED');
    const amt = tag(b, 'TRNAMT');
    if (!dt || !amt || !/^\d{8}/.test(dt)) continue;
    const posted = `${dt.slice(0, 4)}-${dt.slice(4, 6)}-${dt.slice(6, 8)}`;
    const v = Number(amt.replace(',', '.'));
    if (!Number.isFinite(v) || v === 0) continue;
    const memo = tag(b, 'MEMO') ?? '';
    const name = tag(b, 'NAME');
    const kind = (tag(b, 'TRNTYPE') ?? 'OUTROS').toUpperCase();
    raw.push({
      postedOn: posted, eventOn: posted, kind: memo || kind, counterparty: name || null,
      detail: [memo || kind, name].filter(Boolean).join(' — '),
      doc: tag(b, 'CHECKNUM') ?? tag(b, 'REFNUM'), direction: v > 0 ? 'entrada' : 'saida',
      amountCents: Math.round(Math.abs(v) * 100), balanceAfterCents: null,
    });
    fitids.push(tag(b, 'FITID') ?? '');
  }
  if (!raw.length) throw Errors.badRequest('Nenhum lançamento encontrado no arquivo OFX.');
  let i = 0;
  const lines = withKeys(raw, (l) => { const f = fitids[i++]; return f ? `ofx|${f}` : `${l.postedOn}|${l.doc ?? ''}|${l.direction}|${l.amountCents}`; });
  const bal = /<LEDGERBAL>[\s\S]*?<BALAMT>([-\d.,]+)/i.exec(src);
  const dates = lines.map((l) => l.postedOn).sort();
  return {
    bank: tag(src, 'ORG') ?? (bankId ? `Banco ${bankId}` : 'OFX'), bankRef: acct ? `${bankId ? `Banco ${bankId} · ` : ''}Conta ${acct}` : null,
    periodFrom: dates[0]!, periodTo: dates[dates.length - 1]!,
    closingBalanceCents: bal ? Math.round(Number(bal[1]!.replace(',', '.')) * 100) : null, lines,
  };
}

export function parseStatement(content: string): ParsedStatement {
  const sha256 = createHash('sha256').update(content).digest('hex');
  const head = content.slice(0, 4000);
  if (/<Workbook\b/i.test(content) && /urn:schemas-microsoft-com:office:spreadsheet/i.test(head)) return { ...parseBradesco(content), sha256 };
  if (/OFXHEADER|<OFX>/i.test(head)) return { ...parseOfx(content), sha256 };
  throw Errors.badRequest('Formato de extrato não reconhecido. Envie o extrato do Bradesco em Excel (.XMLS) ou um arquivo OFX.');
}
