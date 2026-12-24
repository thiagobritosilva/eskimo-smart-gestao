import type { PoolClient } from 'pg';
import { getPool } from '../../db/pool.js';
import { writeAudit } from '../../lib/audit.js';
import { isValidCnpj, isValidCpf } from '../../lib/document.js';
import type { Actor } from '../stock/stock.service.js';
import { Errors } from '../../lib/errors.js';

/**
 * Clientes no caixa e nos carrinhos (cadastro único de Clientes — ext_clients):
 * - busca para o operador escolher um cliente já cadastrado (PF ou PJ), sem precisar da permissão de Vendas a clientes;
 * - cadastro automático do cliente identificado (nome + CPF/CNPJ válido) na venda, no pedido e no aluguel de carrinho.
 * Dado pessoal (LGPD): guarda só o necessário para a nota, o termo e a cobrança; nunca sobrescreve o cadastro existente
 * (só completa campos vazios).
 */
export interface PosClient {
  id: string; name: string; legal_name: string | null; person_type: string | null; document: string | null; rg?: string | null; phone: string | null; address: string | null;
  email: string | null; street: string | null; street_number: string | null; complement: string | null; district: string | null;
  city: string | null; uf: string | null; cep: string | null; ie: string | null; ie_indicator: string | null;
}

/** Dados de cadastro (os mesmos campos de Clientes) informados no aluguel do carrinho. */
export interface ClientDetails {
  legalName?: string | null; email?: string | null; street?: string | null; streetNumber?: string | null; complement?: string | null;
  district?: string | null; city?: string | null; uf?: string | null; cep?: string | null;
  /** PJ: situação da IE (1 contribuinte, 2 isento, 9 não contribuinte) e o número (só contribuinte) */
  ieIndicator?: string | null; ie?: string | null;
}
const DETAIL_COLS: [keyof ClientDetails, string][] = [
  ['legalName', 'legal_name'], ['email', 'email'], ['street', 'street'], ['streetNumber', 'street_number'], ['complement', 'complement'],
  ['district', 'district'], ['city', 'city'], ['uf', 'uf'], ['cep', 'cep'], ['ieIndicator', 'ie_indicator'], ['ie', 'ie'],
];
const onlyDigits = (v: string) => v.replace(/\D/g, '');

/** Normaliza os campos (CEP só dígitos, UF maiúscula, e-mail válido); no DF o município é Brasília. */
export function cleanDetails(d: ClientDetails | null | undefined): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [k, col] of DETAIL_COLS) {
    let v = d?.[k]?.trim() || null;
    if (v && k === 'cep') v = onlyDigits(v).length === 8 ? onlyDigits(v) : null;
    if (v && k === 'uf') v = /^[A-Za-z]{2}$/.test(v) ? v.toUpperCase() : null;
    if (v && k === 'email') v = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v : null;
    if (v && k === 'ieIndicator') v = ['1', '2', '9'].includes(v) ? v : null;
    if (v && k === 'ie') v = onlyDigits(v) || null;
    out[col] = v;
  }
  if (out.ie_indicator !== '1') out.ie = null; // IE só para contribuinte
  if (out.uf === 'DF') out.city = out.city || 'Brasília';
  return out;
}

/** Endereço em uma linha (termo e histórico do aluguel). */
export function addressLine(d: ClientDetails | null | undefined): string | null {
  const c = cleanDetails(d);
  const cep = c.cep ? `CEP ${c.cep.slice(0, 5)}-${c.cep.slice(5)}` : null;
  const parts = [[c.street, c.street_number].filter(Boolean).join(', '), c.complement, c.district, [c.city, c.uf].filter(Boolean).join('/'), cep];
  return parts.filter((x) => x && x.trim()).join(' — ') || null;
}

export async function searchPosClients(q: string): Promise<PosClient[]> {
  const term = q.trim();
  if (term.length < 2) return [];
  const doc = onlyDigits(term);
  const { rows } = await getPool().query<PosClient>(
    `SELECT id, name, legal_name, person_type, document, rg, phone, email, street, street_number, complement, district, city, uf, cep, ie, ie_indicator,
            coalesce(address, nullif(concat_ws(', ', nullif(concat_ws(' ', street, street_number), ''), complement, district,
                     nullif(concat_ws('/', city, uf), '')), '')) AS address
     FROM ext_clients
     WHERE is_active AND (lower(name) LIKE $1 OR lower(coalesce(legal_name, '')) LIKE $1 OR ($2 <> '' AND length($2) >= 3 AND (document LIKE '%' || $2 || '%' OR regexp_replace(coalesce(rg, ''), '\D', '', 'g') LIKE '%' || $2 || '%')))
     ORDER BY (document = $2) DESC, (lower(name) LIKE $3) DESC, name LIMIT 15`,
    [`%${term.toLowerCase()}%`, doc, `${term.toLowerCase()}%`],
  );
  return rows;
}

/** Completa só os campos vazios do cadastro (telefone e os de ClientDetails); nunca sobrescreve. */
export async function fillClientBlanks(db: PoolClient, actor: Actor, clientId: string, phone: string | null, details: ClientDetails | null | undefined, origin: string) {
  const c = cleanDetails(details);
  const before = (await db.query<Record<string, string | null>>(
    `SELECT phone, ${DETAIL_COLS.map(([, col]) => col).join(', ')} FROM ext_clients WHERE id = $1 FOR UPDATE`, [clientId])).rows[0];
  if (!before) return;
  const set: Record<string, string> = {};
  if (!before.phone && phone) set.phone = phone;
  for (const [, col] of DETAIL_COLS) if (!before[col] && c[col]) set[col] = c[col]!;
  // IE só acompanha a situação "contribuinte" (a gravada ou a que está sendo completada agora)
  if (set.ie && (set.ie_indicator ?? before.ie_indicator) !== '1') delete set.ie;
  const keys = Object.keys(set);
  if (!keys.length) return;
  const ibge = set.uf === 'DF' ? `, ibge_code = coalesce(ibge_code, '5300108')` : '';
  await db.query(`UPDATE ext_clients SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}${ibge} WHERE id = $1`, [clientId, ...keys.map((k) => set[k])]);
  await writeAudit(db, actor.audit, { action: 'wholesale.client_updated', entity: 'ext_client', entityId: clientId, before, after: set, metadata: { origem: origin } });
}

/**
 * Procura o cliente pelo CPF/CNPJ; já cadastrado: só completa os campos vazios. Novo: cadastra (com auditoria).
 * Sem nome ou com documento inválido, não cadastra (a venda segue normalmente) e devolve null.
 */
/** RG do locatário (pessoa física): maiúsculas, só letras/números/ponto/hífen/barra; precisa ter ao menos 3 dígitos. Vazio = null. */
export function normRg(raw: string | null | undefined): string | null {
  const v = (raw ?? '').toUpperCase().replace(/[^0-9A-Z./\- ]/g, '').replace(/\s+/g, ' ').trim();
  if (!v) return null;
  if ((v.match(/\d/g) ?? []).length < 3 || v.length > 20) throw Errors.badRequest('RG inválido: informe o número do RG (com o órgão emissor, se quiser, ex.: 1234567 SSP/DF).');
  return v;
}

export async function upsertPosClient(
  db: PoolClient, actor: Actor, name: string | null | undefined, document: string | null | undefined, phone: string | null | undefined, address: string | null | undefined, origin: string,
  details?: ClientDetails | null,
): Promise<string | null> {
  const doc = onlyDigits(document ?? '');
  if (doc.length === 11 ? !isValidCpf(doc) : doc.length === 14 ? !isValidCnpj(doc) : true) return null;
  const ph = phone?.trim() || null; const ad = address?.trim() || null;
  const found = (await db.query<{ id: string; phone: string | null; address: string | null }>('SELECT id, phone, address FROM ext_clients WHERE document = $1 FOR UPDATE', [doc])).rows[0];
  if (found) {
    if (details) {
      await fillClientBlanks(db, actor, found.id, ph, details, origin);
    } else if ((!found.phone && ph) || (!found.address && ad)) {
      await db.query('UPDATE ext_clients SET phone = coalesce(phone, $2), address = coalesce(address, $3) WHERE id = $1', [found.id, ph, ad]);
      await writeAudit(db, actor.audit, { action: 'wholesale.client_updated', entity: 'ext_client', entityId: found.id, before: found, after: { phone: found.phone ?? ph, address: found.address ?? ad }, metadata: { origem: origin } });
    }
    return found.id;
  }
  const nm = name?.trim() ?? '';
  if (nm.length < 2) return null;
  const c = cleanDetails(details);
  // nome é único no cadastro (com o bairro): homônimo com outro documento recebe o final do documento no nome
  const taken = (await db.query(`SELECT 1 FROM ext_clients WHERE lower(name) = lower($1) AND lower(coalesce(district, '')) = lower($2)`, [nm, c.district ?? ''])).rowCount;
  const finalName = (taken ? `${nm} (${doc.length === 11 ? 'CPF' : 'CNPJ'} final ${doc.slice(-4)})` : nm).slice(0, 200);
  const row = (await db.query<{ id: string }>(
    `INSERT INTO ext_clients (name, document, person_type, ie_indicator, phone, address, notes, created_by,
                              legal_name, email, street, street_number, complement, district, city, uf, cep, ibge_code, ie)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING id`,
    [finalName, doc, doc.length === 14 ? 'PJ' : 'PF', doc.length === 14 ? c.ie_indicator : '9', ph, details ? null : ad, `Cadastrado automaticamente: ${origin}.`, actor.userId,
      c.legal_name, c.email, c.street, c.street_number, c.complement, c.district, c.city, c.uf, c.cep, c.uf === 'DF' ? '5300108' : null, doc.length === 14 ? c.ie : null],
  )).rows[0]!;
  await writeAudit(db, actor.audit, { action: 'wholesale.client_created', entity: 'ext_client', entityId: row.id, after: { name: finalName, document: doc, phone: ph, address: ad, ...c }, metadata: { origem: origin } });
  return row.id;
}
