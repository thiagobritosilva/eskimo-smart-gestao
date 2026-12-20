import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { splitGtinFromDescription, validGtin } from '../stock/inventory-xlsx.parser.js';
import type { NfeDoc, NfeItem } from './nfe.parser.js';

/**
 * Leitura do PDF da NF-e (DANFE) — quando o fornecedor não mandou o XML.
 *
 * O DANFE é só a representação impressa da NF-e (o documento fiscal é o XML). Por isso a leitura é conservadora:
 * - número, série, modelo e CNPJ do emitente vêm da CHAVE DE ACESSO (dígito verificador conferido), não do layout;
 * - autorização: exige o protocolo de autorização impresso; "SEM VALOR FISCAL"/homologação é recusado;
 * - itens: lidos da tabela "DADOS DOS PRODUTOS / SERVIÇOS" (modelo clássico em colunas e o modelo com IBS/CBS);
 *   cada item é conferido (quantidade × valor unitário = valor total) e a soma dos itens tem de bater com o
 *   "valor total dos produtos" da nota. Se não bater, a importação é recusada — nada é inventado nem ajustado.
 * Só lê; não grava nada.
 */

interface Tok { x: number; y: number; w: number; s: string; page: number }
interface Row { y: number; toks: Tok[] }

const MONEY = /^-?\d{1,3}(?:\.\d{3})*,\d{2,4}$|^-?\d+,\d{2,4}$/;
const QTY = /^\d{1,3}(?:\.\d{3})*(?:,\d{1,4})?$|^\d+(?:,\d{1,4})?$/;
const LABEL = /^(CST|CFOP|CSOSN|ICMS|IPI|IS|IBS.*|CBS)$/i;
const DATE = /\b(\d{2})\/(\d{2})\/(\d{4})\b/;
/** "1.234,56" → "1234.56"; "0, 00" (alguns emissores) → "0.00" */
const br = (s: string) => s.replace(/\s+/g, '').replace(/\./g, '').replace(',', '.');
const fix = (s: string, places: number) => Number(br(s)).toFixed(places);
const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();

async function readTokens(data: Uint8Array): Promise<Tok[]> {
  let doc;
  try {
    doc = await getDocument({ data, isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0 }).promise;
  } catch {
    throw new Error('Não foi possível abrir o PDF. Envie o PDF original da nota (DANFE) ou, melhor, o arquivo XML.');
  }
  const out: Tok[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    for (const it of content.items as { str: string; transform: number[]; width: number }[]) {
      const s = it.str.replace(/\s+/g, ' ').trim();
      if (!s) continue;
      // números com espaço no meio ("0, 00") viram um só token
      out.push({ x: it.transform[4]!, y: it.transform[5]!, w: it.width, s: /^[\d.,\s]+$/.test(s) ? s.replace(/\s+/g, '') : s, page: p });
    }
  }
  await doc.destroy();
  return out;
}

/** Agrupa em linhas (mesma altura, tolerância de 2,5 pt), de cima para baixo. */
function rowsOf(toks: Tok[]): Row[] {
  const sorted = [...toks].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: Row[] = [];
  for (const t of sorted) {
    const r = rows[rows.length - 1];
    if (r && Math.abs(r.y - t.y) <= 2.5) r.toks.push(t);
    else rows.push({ y: t.y, toks: [t] });
  }
  for (const r of rows) r.toks.sort((a, b) => a.x - b.x);
  return rows;
}

/**
 * Junta palavras da mesma linha que o PDF separou em pedaços ("V." "TOTAL" "DA" "NOTA" → "V. TOTAL DA NOTA"):
 * une quando o espaço entre elas é do tamanho de um espaço de texto (cerca de um caractere).
 */
function phrasesOf(toks: Tok[]): Tok[] {
  const out: Tok[] = [];
  for (const r of rowsOf(toks)) {
    const merged: Tok[] = [];
    for (const t of r.toks) {
      const prev = merged[merged.length - 1];
      if (prev && prev.page === t.page) {
        const charW = Math.max(prev.w / Math.max(prev.s.length, 1), t.w / Math.max(t.s.length, 1));
        const gap = t.x - (prev.x + prev.w);
        if (gap > -1 && gap < charW * 1.3) { merged[merged.length - 1] = { x: prev.x, y: prev.y, page: prev.page, w: t.x + t.w - prev.x, s: `${prev.s} ${t.s}` }; continue; }
      }
      merged.push({ ...t });
    }
    out.push(...merged);
  }
  return out;
}

/** Valor impresso logo abaixo de um rótulo (campos do DANFE: rótulo pequeno em cima, valor embaixo). */
function below(toks: Tok[], label: Tok, test: (s: string) => boolean = () => true): Tok | null {
  // a célula do rótulo vai do rótulo até o próximo rótulo à direita na mesma linha (valores costumam vir alinhados à direita)
  const next = toks.filter((t) => t.page === label.page && t !== label && Math.abs(t.y - label.y) <= 2 && t.x > label.x + label.w - 1).sort((a, b) => a.x - b.x)[0];
  const right = next ? next.x + 2 : Infinity;
  let best: Tok | null = null;
  let bestScore = Infinity;
  for (const t of toks) {
    if (t === label || t.page !== label.page) continue;
    const dy = label.y - t.y;
    if (dy < 3 || dy > 16) continue;
    if (t.x < label.x - 4 || t.x + t.w > right + 2) continue;
    if (!test(t.s)) continue;
    const score = dy * 3 + Math.abs(t.x - label.x) * 0.1;
    if (score < bestScore) { best = t; bestScore = score; }
  }
  return best;
}

function findLabel(toks: Tok[], re: RegExp, after?: Tok | null): Tok | null {
  return toks.find((t) => re.test(norm(t.s)) && (!after || t.page > after.page || (t.page === after.page && t.y < after.y))) ?? null;
}

function keyDv(k43: string): number {
  let sum = 0;
  let w = 2;
  for (let i = k43.length - 1; i >= 0; i--) { sum += Number(k43[i]) * w; w = w === 9 ? 2 : w + 1; }
  const r = sum % 11;
  return r < 2 ? 0 : 11 - r;
}

export interface DanfeExtra { homologation: boolean; protocol: string | null; checks: string[] }

export async function parseDanfePdf(data: Uint8Array): Promise<NfeDoc & { danfe: DanfeExtra }> {
  if (!(data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46)) throw new Error('O arquivo não é um PDF.');
  const toks = await readTokens(data);
  const all = toks.map((t) => t.s).join(' ');
  const N = norm(all);
  if (!toks.length) throw new Error('O PDF não tem texto (parece uma imagem escaneada). Envie o PDF original gerado pelo emissor ou o XML da nota.');
  if (!/DANFE|DOCUMENTO AUXILIAR DA NOTA FISCAL/.test(N)) throw new Error('Este PDF não parece um DANFE (documento auxiliar da NF-e). Envie o DANFE ou o XML da nota.');
  if (/DANFE NFC-E|CONSUMIDOR ELETRONICA/.test(N)) throw new Error('Este PDF é de NFC-e (cupom ao consumidor), não de NF-e de compra.');

  // ---- chave de acesso (fonte do número, série, modelo e CNPJ do emitente)
  const keys = [...all.matchAll(/(?<!\d)(\d{4}(?:[ .]?\d{4}){10})(?!\d)/g)].map((m) => m[1]!.replace(/\D/g, '')).filter((k) => k.length === 44);
  const accessKey = keys.find((k) => keyDv(k.slice(0, 43)) === Number(k[43])) ?? null;
  if (!accessKey) throw new Error(keys.length ? 'A chave de acesso do PDF não confere (dígito verificador). Confira o arquivo ou envie o XML.' : 'Chave de acesso não encontrada no PDF. Envie o XML da nota.');
  const model = accessKey.slice(20, 22);
  const series = String(Number(accessKey.slice(22, 25)));
  const number = String(Number(accessKey.slice(25, 34)));
  const emitterDoc = accessKey.slice(6, 20);

  // ---- autorização
  const homologation = /SEM VALOR FISCAL|AMBIENTE DE HOMOLOGACAO/.test(N);
  const protLabel = findLabel(toks, /PROTOCOLO DE AUTORIZACAO/);
  let protocol: string | null = null;
  let protDate: string | null = null;
  const protText = protLabel ? (below(toks, protLabel, (s) => /\d{15}/.test(s))?.s ?? '') : (all.match(/PROTOCOLO[^0-9]{0,40}(\d{15}[^0-9]{1,5}\d{2}[/-]\d{2}[/-]\d{4}(?: \d{2}:\d{2}(?::\d{2})?)?)/i)?.[1] ?? '');
  const pm = protText.match(/(\d{15})/);
  if (pm) protocol = pm[1]!;
  const pd = protText.match(/(\d{2})[/-](\d{2})[/-](\d{4})(?:\s+(\d{2}:\d{2}(?::\d{2})?))?/);
  if (pd) protDate = `${pd[3]}-${pd[2]}-${pd[1]}T${(pd[4] ?? '12:00:00').padEnd(8, ':00')}-03:00`;

  // ---- cabeçalho (rótulos e valores procurados nas palavras originais e nas frases reconstruídas)
  const ph = phrasesOf(toks);
  const val = (re: RegExp, test?: (s: string) => boolean, after?: Tok | null) => {
    for (const list of [toks, ph]) {
      const labels = list.filter((t) => re.test(norm(t.s)) && (!after || t.page > after.page || (t.page === after.page && t.y < after.y)));
      for (const l of labels) {
        const v = below(list, l, test)?.s ?? null;
        if (v) return v;
      }
    }
    return null;
  };
  const destHead = findLabel(toks, /^DESTINATARIO/);
  const issueRaw = val(/^DATA D[AE] EMISSAO/, (s) => DATE.test(s));
  const im = issueRaw?.match(DATE);
  const issuedAt = im ? `${im[3]}-${im[2]}-${im[1]}T12:00:00-03:00` : protDate ?? new Date().toISOString();
  const operation = val(/^NATUREZA DA OPERACAO/);
  const ieEmit = val(/^INSCRICAO ESTADUAL$/, (s) => /^[\d.\-/]+$|^ISENTO$/i.test(s));
  const recipientRaw = destHead ? val(/^CNPJ ?\/ ?CPF/, (s) => /\d/.test(s), destHead) : null;
  const recipientDocument = recipientRaw ? recipientRaw.replace(/\D/g, '') || null : null;
  const recv = all.match(/RECEBEMOS DE (.+?) OS PRODUTOS/i);
  // emitente: nome no canhoto; endereço no quadro "IDENTIFICAÇÃO DO EMITENTE" (abaixo do nome, à esquerda do DANFE)
  const name = recv?.[1]?.trim() || 'Fornecedor';
  const nameTok = toks.find((t) => t.page === 1 && norm(t.s) === norm(name));
  const danfeTok = findLabel(toks, /^DANFE$/);
  const addrLines = nameTok ? rowsOf(toks.filter((t) => t.page === 1 && t.y < nameTok.y && t.y > nameTok.y - 50 && t.x + t.w < (danfeTok?.x ?? 240) - 5)).map((r) => r.toks.map((t) => t.s).join(' ')) : [];
  const cityLine = addrLines.find((l) => / - [A-Z]{2}\b|\/[A-Z]{2}$/.test(l));
  const cm = cityLine?.match(/([^/-]+)\/([A-Z]{2})$/) ?? cityLine?.match(/^(.+?) - ([A-Z]{2})\b/);
  const addrJoined = addrLines.join(' ');
  const zip = (addrJoined.match(/\b(\d{2}\.?\d{3}-\d{3})\b/)?.[1] ?? addrJoined.match(/CEP:?\s*(\d{8})\b/)?.[1])?.replace(/\D/g, '') ?? null;
  const phone = addrLines.join(' ').match(/Fone(?:\/Fax)?:?\s*([()\d\s-]{8,})/i)?.[1]?.trim() ?? null;
  const address = addrLines.filter((l) => l !== cityLine && !/Fone/i.test(l)).join(' ').replace(/\s*-\s*\d{2}\.?\d{3}-\d{3}\s*$/, '').trim() || null;

  // ---- totais
  const isMoney = (s: string) => MONEY.test(s.replace(/^R\$\s*/, ''));
  /** valor de um total: abaixo do rótulo (padrão), no mesmo texto do rótulo ("TOTAL DA NOTA 291,50") ou à direita na mesma linha */
  const moneyOf = (re: RegExp): string | null => {
    const v = val(re, isMoney);
    if (v) return fix(v.replace(/^R\$\s*/, ''), 2);
    for (const list of [toks, ph]) {
      for (const l of list.filter((t) => re.test(norm(t.s)))) {
        const inl = l.s.match(/(?:R\$\s*)?(\d{1,3}(?:\.\d{3})*,\d{2}|\d+,\d{2})\s*$/);
        if (inl) return fix(inl[1]!, 2);
        const right = list.filter((t) => t.page === l.page && Math.abs(t.y - l.y) <= 2.5 && t.x > l.x + l.w - 1 && t.x < l.x + l.w + 160).sort((a, b) => a.x - b.x)[0];
        if (right && isMoney(right.s)) return fix(right.s.replace(/^R\$\s*/, ''), 2);
      }
    }
    return null;
  };
  const money = (re: RegExp) => moneyOf(re) ?? '0.00';
  // nota: "VALOR TOTAL DA NOTA", "V. TOTAL DA NOTA", "VALOR TOTAL DA NF", "VL. TOTAL NF-E", "TOTAL DA NOTA"...
  const INVOICE = /^(V\.?|VL\.?|VLR\.?|VALOR)?\s*(TOTAL|TOT\.?)\s*(DA\s*)?(NOTA|NF(-?E)?)\b(?!\s*E\b)/;
  const PRODUCTS = /^(V\.?|VL\.?|VLR\.?|VALOR)?\s*(TOTAL|TOT\.?)\s*(DOS\s*)?PRODUTOS\b(?!\s*E\b)/;
  let invoice = moneyOf(INVOICE);
  // canhoto: "... EMISSÃO: 10/12/2026 VALOR TOTAL: R$ 291,50 ..."
  if (!invoice) { const c = all.match(/VALOR TOTAL:?\s*R\$\s*(\d{1,3}(?:\.\d{3})*,\d{2}|\d+,\d{2})/i); if (c) invoice = fix(c[1]!, 2); }
  const totals = {
    products: moneyOf(PRODUCTS) ?? '0.00',
    discount: money(/^DESCONTO$/),
    freight: money(/^VALOR DO FRETE/),
    insurance: money(/^VALOR DO SEGURO/),
    other: money(/^OUTRAS DESPESAS/),
    st: money(/^(VALOR DO ICMS SUBST|VALOR DO ICMS ST$)/),
    ipi: money(/^(VALOR TOTAL IPI|VALOR DO IPI)$/),
    ii: money(/^(V\. IMP\. IMPORTACAO|VALOR DO II)/),
    invoice: invoice ?? '0.00',
  };
  if (totals.invoice === '0.00') throw new Error('Valor total da nota não encontrado no PDF. Envie o XML da nota (ou mande este PDF para o suporte ajustar a leitura deste modelo de DANFE).');
  const c = (v: string) => Math.round(Number(v) * 100);
  // total dos produtos não impresso de forma legível: usa a fórmula da NF-e (vNF = vProd − vDesc + vST + vFrete + vSeg + vOutro + vII + vIPI)
  let productsDerived = false;
  if (totals.products === '0.00') {
    const p = c(totals.invoice) + c(totals.discount) - c(totals.st) - c(totals.freight) - c(totals.insurance) - c(totals.other) - c(totals.ii) - c(totals.ipi);
    if (p > 0) { totals.products = (p / 100).toFixed(2); productsDerived = true; }
  }

  // ---- duplicatas (quadro FATURA / DUPLICATA)
  const fatHead = findLabel(toks, /^FATURA/);
  const fatEnd = toks.find((t) => fatHead && t.page === fatHead.page && t.y < fatHead.y && /^(CALCULO DO IMPOSTO|TOTAL DOS PRODUTOS|TOTAL DO ICMS)/.test(norm(t.s)));
  const installments: NfeDoc['installments'] = [];
  if (fatHead) {
    const area = toks.filter((t) => t.page === fatHead.page && t.y < fatHead.y && t.y > (fatEnd?.y ?? fatHead.y - 60));
    const amounts = area.filter((t) => MONEY.test(t.s.replace(/^R\$\s*/, '')));
    for (const d of area.filter((t) => DATE.test(t.s) && /^\d{2}\/\d{2}\/\d{4}$/.test(t.s))) {
      // modelo "VENCIMENTO | VALOR" (valor à direita na mesma linha) ou "Venc. / Valor" (valor logo abaixo)
      const right = amounts.filter((a) => Math.abs(a.y - d.y) <= 2.5 && a.x > d.x).sort((a, b) => a.x - b.x)[0];
      const under = amounts.filter((a) => d.y - a.y > 2 && d.y - a.y < 14 && Math.abs(a.x - d.x) < 40).sort((a, b) => (d.y - a.y) - (d.y - b.y))[0];
      const a = right ?? under;
      if (!a) continue;
      const [, dd, mm, yy] = d.s.match(DATE)!;
      installments.push({ number: String(installments.length + 1).padStart(3, '0'), dueDate: `${yy}-${mm}-${dd}`, amount: fix(a.s.replace(/^R\$\s*/, ''), 2) });
    }
  }

  // ---- itens
  const checks: string[] = [];
  if (productsDerived) checks.push('O "valor total dos produtos" não foi lido no PDF: foi calculado pelo total da nota, frete, descontos e impostos — confira.');
  const items = readItems(toks, checks);
  if (!items.length) throw new Error('Não foi possível ler os itens da nota no PDF. Envie o XML da nota.');
  let sumItems = items.reduce((s, i) => s + Math.round(Number(i.total) * 100), 0);
  const declared = Math.round(Number(totals.products) * 100);
  const discCents = Math.round(Number(totals.discount) * 100);
  const tol = Math.max(2, items.length);
  // Alguns emissores imprimem o "valor total" do item já líquido do desconto (soma dos itens = produtos − desconto).
  // Nesse caso o valor bruto é quantidade × unitário e o desconto do item é a diferença.
  if (declared && discCents > 0 && Math.abs(sumItems - declared) > tol && Math.abs(sumItems - (declared - discCents)) <= tol) {
    const gross = items.map((i) => Math.round(Number(i.quantity) * Number(i.unitPrice) * 100));
    const grossSum = gross.reduce((a, b) => a + b, 0);
    if (items.every((i) => Number(i.unitPrice) > 0) && Math.abs(grossSum - declared) <= tol) {
      items.forEach((it, k) => {
        const net = Math.round(Number(it.total) * 100);
        const g = gross[k] ?? net;
        it.discount = ((g - net) / 100).toFixed(2);
        it.total = (g / 100).toFixed(2);
      });
      for (let k = checks.length - 1; k >= 0; k--) if (/^Item \d+ .*≠/.test(checks[k] ?? '')) checks.splice(k, 1);
      checks.push('No DANFE o valor de cada item está impresso já com o desconto: o sistema registrou o valor bruto (quantidade × unitário) e o desconto de cada item, conferindo com o total dos produtos e o desconto da nota.');
      sumItems = grossSum;
    }
  }
  if (declared && Math.abs(sumItems - declared) > Math.max(2, items.length)) {
    throw new Error(`A soma dos itens lidos do PDF (R$ ${(sumItems / 100).toFixed(2).replace('.', ',')}) não bate com o valor total dos produtos da nota (R$ ${totals.products.replace('.', ',')}). O PDF não pôde ser lido com segurança — envie o XML da nota.`);
  }

  return {
    accessKey, model, number, series, issuedAt,
    authorized: !!protocol && !homologation,
    protocolStatus: homologation ? 'homologacao' : protocol ? 'protocolo no DANFE' : null,
    operation, type: /\b0 - ENTRADA\b/.test(N) && !/\b1 - SAIDA\b/.test(N) ? '0' : null,
    supplier: { document: emitterDoc, name, tradeName: null, stateRegistration: ieEmit, address, city: cm?.[1]?.trim() ?? null, state: cm?.[2] ?? null, zip, phone },
    recipientDocument, items, totals, installments,
    danfe: { homologation, protocol, checks },
  };
}

/** Tabela "DADOS DOS PRODUTOS / SERVIÇOS": colunas pelo cabeçalho; um item começa na linha que tem quantidade e valor total. */
function readItems(toks: Tok[], checks: string[]): NfeItem[] {
  const items: NfeItem[] = [];
  const pages = [...new Set(toks.map((t) => t.page))];
  for (const page of pages) {
    const pt = toks.filter((t) => t.page === page);
    const head = pt.find((t) => /^DADOS DOS PRODUTOS/.test(norm(t.s)));
    if (!head) continue;
    const descH = pt.find((t) => t.y < head.y && t.y > head.y - 25 && /^DESCRI/.test(norm(t.s)));
    if (!descH) continue;
    const H = pt.filter((t) => t.y <= descH.y + 5 && t.y >= descH.y - 9 && t !== head);
    const codeH = H.filter((t) => /^CODIGO|^PRODUTO$/.test(norm(t.s)) && t.x < descH.x);
    const ncmTok = H.find((t) => /^NCM/.test(norm(t.s)));
    const center = (t: { x: number; w: number }) => t.x + t.w / 2;
    const codeRight = codeH.length ? Math.max(...codeH.map((t) => t.x + t.w)) + 3 : -Infinity;
    const descRight = ncmTok ? ncmTok.x - 6 : Math.min(...H.filter((t) => t.x > descH.x + descH.w).map((t) => t.x)) - 4;
    // colunas à direita da descrição: rótulos empilhados ("VALOR" / "UNIT") formam uma coluna só
    const cols: { x1: number; x2: number; label: string }[] = [];
    for (const t of H.filter((h) => h.x >= descRight - 2).sort((a, b) => a.x - b.x)) {
      const c = cols.find((k) => t.x < k.x2 - 1 && t.x + t.w > k.x1 + 1);
      if (c) { c.x1 = Math.min(c.x1, t.x); c.x2 = Math.max(c.x2, t.x + t.w); c.label = `${c.label} ${norm(t.s)}`; } else cols.push({ x1: t.x, x2: t.x + t.w, label: norm(t.s) });
    }
    cols.sort((a, b) => a.x1 - b.x1);
    const colIdx = (re: RegExp, after = -1) => cols.findIndex((c, i) => i > after && re.test(c.label));
    const qtyC = colIdx(/QUANT|QTD|QTDE/);
    const unitC = colIdx(/UNIT/);
    const totalC = colIdx(/TOTAL/, unitC);
    const ncmC = colIdx(/NCM/);
    const unC = cols.findIndex((c) => /^(UN|UNID|UNIDADE|UND)$/.test(c.label));
    const discC = colIdx(/DESC/);
    if (qtyC < 0 || totalC < 0) continue;
    const headerBottom = Math.min(...H.map((t) => t.y));
    const end = pt.find((t) => t.y < headerBottom && /^(DADOS ADICIONAIS|CALCULO DO ISSQN|INFORMACOES COMPLEMENTARES)/.test(norm(t.s)));
    const body = pt.filter((t) => t.y < headerBottom - 2 && t.y > (end?.y ?? -1) + 2 && !/^SEM VALOR FISCAL$/i.test(t.s) && t.w < 300);
    const colOf = (t: Tok): number | 'code' | 'desc' => {
      if (t.x + t.w <= codeRight || (t.x < codeRight && center(t) < codeRight)) return 'code';
      if (t.x < descRight) return 'desc';
      let best = 0; let d = Infinity;
      cols.forEach((c, i) => { const dd = Math.abs((c.x1 + c.x2) / 2 - center(t)); if (dd < d) { d = dd; best = i; } });
      return best;
    };
    const same = (want: number, t: Tok) => want >= 0 && colOf(t) === want;
    let cur: (NfeItem & { _ok: boolean }) | null = null;
    for (const row of rowsOf(body)) {
      const qty = row.toks.find((t) => same(qtyC, t) && QTY.test(t.s));
      const total = row.toks.find((t) => same(totalC, t) && MONEY.test(t.s));
      if (qty && total) {
        if (cur) items.push(cur);
        const unitPrice = row.toks.find((t) => same(unitC, t) && MONEY.test(t.s));
        const code = row.toks.filter((t) => colOf(t) === 'code').map((t) => t.s).join(' ');
        const desc = row.toks.filter((t) => colOf(t) === 'desc' && !LABEL.test(t.s)).map((t) => t.s).join(' ');
        const ncm = row.toks.find((t) => same(ncmC, t) && /^\d{8}$/.test(t.s))?.s ?? null;
        const un = row.toks.find((t) => same(unC, t) && /^[A-Za-z][A-Za-z0-9]{0,5}$/.test(t.s))?.s ?? null;
        const disc = row.toks.find((t) => same(discC, t) && MONEY.test(t.s))?.s ?? null;
        cur = {
          line: items.length + 1, supplierCode: code || '', gtin: null, gtinRaw: null, description: desc,
          ncm, unit: (un ?? 'UN').toUpperCase(), quantity: fix(qty.s, 3), unitPrice: unitPrice ? fix(unitPrice.s, 4) : '0.0000', total: fix(total.s, 2),
          discount: disc ? fix(disc, 2) : '0.00', tribUnit: null, tribQuantity: null, _ok: true,
        };
        continue;
      }
      if (!cur) continue;
      // linhas seguintes do mesmo item: continuação da descrição, GTIN, [NCM ...], [UN], CFOP
      for (const t of row.toks) {
        const col = colOf(t);
        const ncmTag = t.s.match(/^\[?NCM:?\s*(\d{8})\]?(?:\s*\[[^\]]*\])*$/i);
        const unTag = t.s.match(/^\[([A-Za-z]{1,6})\]$/);
        if (ncmTag) { cur.ncm = ncmTag[1]!; continue; }
        if (unTag) { cur.unit = unTag[1]!.toUpperCase(); continue; }
        if (LABEL.test(t.s)) continue;
        if (col === 'desc' || col === 'code') {
          const g = t.s.replace(/^(EAN|GTIN|C[OÓ]D\.? ?BARRAS)[:\s]*/i, '');
          if (/^\d{8}$|^\d{12,14}$/.test(g) && validGtin(g)) { cur.gtin = g; cur.gtinRaw = g; continue; }
          if (col === 'desc') cur.description = `${cur.description} ${t.s}`.trim();
        }
      }
    }
    if (cur) items.push(cur);
  }
  // modelo IBS/CBS: o NCM aparece como "[NCM x]" (tratado acima); confere cada item
  return items.map((it, i) => {
    let descText = it.description.replace(/\s+/g, ' ').trim();
    let supplierCode = it.supplierCode;
    // DANFE sem coluna "código": o código vem no começo da descrição ("24033 - PICOLÉ ...")
    const cd = !supplierCode ? descText.match(/^([A-Z0-9][A-Z0-9./-]{0,19}) - (.+)$/i) : null;
    if (cd?.[1] && cd[2]) { supplierCode = cd[1]; descText = cd[2]; }
    descText = descText.replace(/\s+-$/, '');
    if (!supplierCode) supplierCode = String(i + 1);
    const split = splitGtinFromDescription(descText);
    const gtin = it.gtin ?? split.gtin;
    const q = Number(it.quantity); const u = Number(it.unitPrice); const t = Number(it.total);
    if (u > 0 && Math.abs(q * u - t) > Math.max(0.02, t * 0.005)) checks.push(`Item ${i + 1} (${split.description}): ${it.quantity} × ${it.unitPrice} ≠ ${it.total} — confira no PDF.`);
    const unitPrice = u > 0 ? it.unitPrice : q > 0 ? (t / q).toFixed(4) : '0.0000';
    const { _ok: _o, ...rest } = it as NfeItem & { _ok?: boolean };
    return { ...rest, supplierCode, line: i + 1, description: split.description || `Item ${i + 1}`, gtin, gtinRaw: it.gtinRaw ?? (gtin && !it.gtin ? gtin : null), unitPrice };
  });
}
