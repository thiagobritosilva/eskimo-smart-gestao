import type { PoolClient } from 'pg';
import { getPool } from '../../db/pool.js';
import { writeAudit } from '../../lib/audit.js';
import { isValidCnpj, isValidCpf } from '../../lib/document.js';
import type { Actor } from '../stock/stock.service.js';

/**
 * Clientes no caixa (cadastro único de Clientes — ext_clients):
 * - busca para o operador escolher um cliente já cadastrado (PF ou PJ), sem precisar da permissão de Vendas a clientes;
 * - cadastro automático do cliente identificado (nome + CPF/CNPJ válido) na venda, no pedido e no aluguel de carrinho.
 * Dado pessoal (LGPD): guarda só o necessário para a nota, o termo e a cobrança; nunca sobrescreve o cadastro existente.
 */
export interface PosClient {
  id: string; name: string; legal_name: string | null; person_type: string | null; document: string | null; phone: string | null; address: string | null;
}

export async function searchPosClients(q: string): Promise<PosClient[]> {
  const term = q.trim();
  if (term.length < 2) return [];
  const doc = term.replace(/\D/g, '');
  const { rows } = await getPool().query<PosClient>(
    `SELECT id, name, legal_name, person_type, document, phone,
            coalesce(address, nullif(concat_ws(', ', nullif(concat_ws(' ', street, street_number), ''), complement, district,
                     nullif(concat_ws('/', city, uf), '')), '')) AS address
     FROM ext_clients
     WHERE is_active AND (lower(name) LIKE $1 OR lower(coalesce(legal_name, '')) LIKE $1 OR ($2 <> '' AND length($2) >= 3 AND document LIKE '%' || $2 || '%'))
     ORDER BY (document = $2) DESC, (lower(name) LIKE $3) DESC, name LIMIT 15`,
    [`%${term.toLowerCase()}%`, doc, `${term.toLowerCase()}%`],
  );
  return rows;
}

/**
 * Procura o cliente pelo CPF/CNPJ; já cadastrado: só completa telefone/endereço vazios. Novo: cadastra (com auditoria).
 * Sem nome ou com documento inválido, não cadastra (a venda segue normalmente) e devolve null.
 */
export async function upsertPosClient(
  db: PoolClient, actor: Actor, name: string | null | undefined, document: string | null | undefined, phone: string | null | undefined, address: string | null | undefined, origin: string,
): Promise<string | null> {
  const doc = (document ?? '').replace(/\D/g, '');
  if (doc.length === 11 ? !isValidCpf(doc) : doc.length === 14 ? !isValidCnpj(doc) : true) return null;
  const ph = phone?.trim() || null; const ad = address?.trim() || null;
  const found = (await db.query<{ id: string; phone: string | null; address: string | null }>('SELECT id, phone, address FROM ext_clients WHERE document = $1 FOR UPDATE', [doc])).rows[0];
  if (found) {
    if ((!found.phone && ph) || (!found.address && ad)) {
      await db.query('UPDATE ext_clients SET phone = coalesce(phone, $2), address = coalesce(address, $3) WHERE id = $1', [found.id, ph, ad]);
      await writeAudit(db, actor.audit, { action: 'wholesale.client_updated', entity: 'ext_client', entityId: found.id, before: found, after: { phone: found.phone ?? ph, address: found.address ?? ad }, metadata: { origem: origin } });
    }
    return found.id;
  }
  const nm = name?.trim() ?? '';
  if (nm.length < 2) return null;
  // nome é único no cadastro (com o bairro): homônimo com outro documento recebe o final do documento no nome
  const taken = (await db.query(`SELECT 1 FROM ext_clients WHERE lower(name) = lower($1) AND coalesce(district, '') = ''`, [nm])).rowCount;
  const finalName = (taken ? `${nm} (${doc.length === 11 ? 'CPF' : 'CNPJ'} final ${doc.slice(-4)})` : nm).slice(0, 200);
  const row = (await db.query<{ id: string }>(
    `INSERT INTO ext_clients (name, document, person_type, ie_indicator, phone, address, notes, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [finalName, doc, doc.length === 14 ? 'PJ' : 'PF', doc.length === 14 ? null : '9', ph, ad, `Cadastrado automaticamente: ${origin}.`, actor.userId],
  )).rows[0]!;
  await writeAudit(db, actor.audit, { action: 'wholesale.client_created', entity: 'ext_client', entityId: row.id, after: { name: finalName, document: doc, phone: ph, address: ad }, metadata: { origem: origin } });
  return row.id;
}
