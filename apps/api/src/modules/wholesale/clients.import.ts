import { XMLParser } from 'fast-xml-parser';
import { getPool, withTransaction } from '../../db/pool.js';
import { writeAudit } from '../../lib/audit.js';
import { isValidCnpj, isValidCpf } from '../../lib/document.js';
import { Errors } from '../../lib/errors.js';
import type { Actor } from '../stock/stock.service.js';

/**
 * Importação de clientes do sistema anterior (XML exportado — ex.: "fat009_1": código, razão social, nome fantasia,
 * CNPJ/CPF, logradouro, bairro, cidade, telefone, data da última venda). Prévia antes de gravar; repetível sem duplicar
 * (código do sistema anterior e CNPJ/CPF). Dados que o arquivo não tem (número, CEP, UF fora do DF, IE) ficam para completar.
 */
export interface LegacyRow {
  line: number; code: string | null; name: string; legalName: string | null; document: string | null; docNote: string | null;
  phone: string | null; street: string | null; district: string | null; city: string | null; uf: string | null; lastSale: string | null;
  action: 'criar' | 'ja_importado' | 'ja_cadastrado'; note: string | null; finalName: string;
}

const key = (k: string) => k.normalize('NFD').replace(/[^A-Za-z]/g, '').toLowerCase();
const FIELD: Record<string, keyof Raw> = {
  cdigo: 'code', codigo: 'code', razosocial: 'legal', razaosocial: 'legal', nomefantasia: 'fantasy', fantasia: 'fantasy',
  cnpjcpf: 'doc', cpfcnpj: 'doc', cnpj: 'doc', cpf: 'doc', logradouro: 'street', endereco: 'street', bairro: 'district',
  cidade: 'city', municipio: 'city', uf: 'uf', estado: 'uf', telefone: 'phone', fone: 'phone', celular: 'phone',
  dtltimavenda: 'lastSale', dtultimavenda: 'lastSale', ultimavenda: 'lastSale',
};
interface Raw { code?: string; legal?: string; fantasy?: string; doc?: string; street?: string; district?: string; city?: string; uf?: string; phone?: string; lastSale?: string }

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const clean = (v: unknown) => (v == null ? '' : String(v).replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ENT[e]!).replace(/\s+/g, ' ').trim());
const title = (s: string) => s.toLowerCase().replace(/(^|\s)(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
const isBrasilia = (c: string) => /^bras[ií]lia$/i.test(c.normalize('NFC')) || c.toUpperCase() === 'BRASILIA';

function phoneOf(v: string) {
  const d = v.replace(/\D/g, '');
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  return d ? v.replace(/^_+/, '') : null;
}

export function parseLegacyClients(xml: string): Raw[] {
  let doc: Record<string, unknown>;
  try {
    doc = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: true, processEntities: false }).parse(xml) as Record<string, unknown>;
  } catch { throw Errors.badRequest('Arquivo XML inválido.'); }
  // acha a lista de registros: o maior array de objetos dentro da raiz
  let best: Record<string, unknown>[] = [];
  const walk = (o: unknown, depth: number) => {
    if (!o || typeof o !== 'object' || depth > 4) return;
    for (const v of Object.values(o as Record<string, unknown>)) {
      const arr = Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : [];
      if (arr.length > best.length && arr.every((x) => x && typeof x === 'object') && arr.some((x) => Object.keys(x as object).some((k) => FIELD[key(k)]))) best = arr as Record<string, unknown>[];
      walk(v, depth + 1);
    }
  };
  walk(doc, 0);
  if (!best.length) throw Errors.badRequest('Não encontrei clientes no XML (campos esperados: razão social/nome fantasia, CNPJ/CPF, endereço...).');
  return best.map((r) => {
    const out: Raw = {};
    for (const [k, v] of Object.entries(r)) { const f = FIELD[key(k)]; if (f && !out[f]) out[f] = clean(v); }
    return out;
  });
}

async function build(xml: string) {
  const raws = parseLegacyClients(xml);
  const db = getPool();
  const existing = (await db.query<{ id: string; name: string; district: string | null; document: string | null; legacy_code: string | null }>(
    'SELECT id, name, district, document, legacy_code FROM ext_clients',
  )).rows;
  const byCode = new Set(existing.map((e) => e.legacy_code).filter(Boolean));
  const byDoc = new Map(existing.filter((e) => e.document).map((e) => [e.document!, e.name]));
  const names = new Set(existing.map((e) => `${e.name.toLowerCase()}|${(e.district ?? '').toLowerCase()}`));
  const docsInFile = new Map<string, string>();
  const rows: LegacyRow[] = raws.map((r, i) => {
    const name = (r.fantasy || r.legal || '').slice(0, 120);
    const digits = (r.doc ?? '').replace(/\D/g, '');
    let document: string | null = null; let docNote: string | null = null;
    if (digits) {
      const ok = digits.length === 11 ? isValidCpf(digits) : digits.length === 14 ? isValidCnpj(digits) : false;
      if (!ok) docNote = `CPF/CNPJ inválido no arquivo (${r.doc}) — importado sem documento`;
      else if (docsInFile.has(digits)) docNote = `Mesmo CNPJ/CPF de "${docsInFile.get(digits)}" no arquivo — importado sem documento`;
      else document = digits;
    }
    const city = r.city ? (isBrasilia(r.city) ? 'Brasília' : title(r.city)) : null;
    const uf = r.uf ? r.uf.toUpperCase().slice(0, 2) : city === 'Brasília' ? 'DF' : null;
    let action: LegacyRow['action'] = 'criar'; let note: string | null = null;
    if (r.code && byCode.has(r.code)) { action = 'ja_importado'; note = 'Já importado antes (mesmo código)'; }
    else if (document && byDoc.has(document)) { action = 'ja_cadastrado'; note = `Já cadastrado como "${byDoc.get(document)}"`; }
    const district = r.district ? title(r.district) : null;
    let finalName = name || `Cliente ${r.code ?? i + 1}`;
    if (action === 'criar') {
      if (document) docsInFile.set(document, finalName);
      const k = (n: string) => `${n.toLowerCase()}|${(district ?? '').toLowerCase()}`;
      if (names.has(k(finalName))) finalName = `${finalName} (cód. ${r.code ?? i + 1})`.slice(0, 120);
      names.add(k(finalName));
    }
    return {
      line: i + 1, code: r.code || null, name, legalName: r.legal || null, document, docNote, phone: r.phone ? phoneOf(r.phone) : null,
      street: r.street || null, district, city, uf, lastSale: r.lastSale || null, action, note, finalName,
    };
  });
  return rows;
}

export async function previewLegacyClients(xml: string) {
  const rows = await build(xml);
  return {
    rows,
    summary: {
      total: rows.length,
      criar: rows.filter((r) => r.action === 'criar').length,
      jaCadastrados: rows.filter((r) => r.action !== 'criar').length,
      semDocumento: rows.filter((r) => r.action === 'criar' && !r.document).length,
      comAvisos: rows.filter((r) => r.action === 'criar' && (r.docNote || r.finalName !== r.name)).length,
    },
  };
}

export async function importLegacyClients(actor: Actor, xml: string, skipLines: number[] = []) {
  if (!actor.permissions.includes('wholesale.manage')) throw Errors.forbidden();
  const skip = new Set(skipLines);
  const rows = (await build(xml)).filter((r) => r.action === 'criar' && !skip.has(r.line));
  return withTransaction(async (db) => {
    let created = 0;
    for (const r of rows) {
      const notes = [`Importado do sistema anterior${r.code ? ` (código ${r.code})` : ''}${r.lastSale ? `; última venda ${r.lastSale}` : ''}.`, r.docNote].filter(Boolean).join(' ');
      const res = await db.query(
        `INSERT INTO ext_clients (name, legal_name, person_type, document, ie_indicator, street, district, city, uf, ibge_code, phone, notes, legacy_code, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT DO NOTHING`,
        [r.finalName, r.legalName, r.document ? (r.document.length === 14 ? 'PJ' : 'PF') : null, r.document,
          r.document?.length === 11 ? '9' : null, r.street, r.district, r.city, r.uf, r.uf === 'DF' ? '5300108' : null, r.phone, notes, r.code, actor.userId],
      );
      created += res.rowCount ?? 0;
    }
    await writeAudit(db, actor.audit, { action: 'wholesale.clients_imported', entity: 'ext_client', metadata: { created, selected: rows.length, skipped: skipLines.length } });
    return { created };
  });
}
