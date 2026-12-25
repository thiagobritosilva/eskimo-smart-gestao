import { randomBytes } from 'node:crypto';
import { getPool, withTransaction } from '../../db/pool.js';
import { writeAudit, type AuditContext } from '../../lib/audit.js';
import { sha256 } from '../../lib/crypto.js';
import { Errors } from '../../lib/errors.js';
import type { AuthUser } from '../auth/auth.service.js';
import { loadEffectivePermissions, OWNER_ROLE } from '../auth/permissions.js';

/** Permissões de LEITURA que um token limitado pode receber (nada de escrita, auditoria, usuários ou configurações). */
export const READ_PERMISSIONS: { code: string; label: string; sensitive?: boolean }[] = [
  { code: 'dashboard.view', label: 'Painel (indicadores de vendas e estoque)' },
  { code: 'products.view', label: 'Produtos (cadastro e preço de venda)' },
  { code: 'stock.view', label: 'Estoque (saldos, movimentos, reposição)' },
  { code: 'sales.view', label: 'Vendas (inclui nome/CPF do cliente quando informado)', sensitive: true },
  { code: 'purchases.view', label: 'Compras e fornecedores' },
  { code: 'alerts.view', label: 'Notificações' },
  { code: 'reports.view', label: 'Relatórios' },
  { code: 'products.view_cost', label: 'Custos e margens', sensitive: true },
  { code: 'dashboard.financial', label: 'Indicadores financeiros do painel', sensitive: true },
  { code: 'finance.view', label: 'Financeiro (contas, caixa, extratos)', sensitive: true },
];
export const LIMITED_DEFAULT = ['dashboard.view', 'products.view', 'stock.view'];
const READ_CODES = new Set(READ_PERMISSIONS.map((p) => p.code));
export const TOKEN_PREFIX = 'esk_';

/** Rotas que nenhum token acessa, nem o de proprietário (login, tokens, IA, configurações, convites, XML fiscal). */
export const BLOCKED_FOR_TOKENS = ['/api/auth', '/api/api-tokens', '/api/ai', '/api/settings', '/api/signup-links', '/api/fiscal/overview', '/api/users', '/api/audit'];

export interface CreateInput { name: string; scope: 'proprietario' | 'limitado'; permissions?: string[]; expiresInDays: number | null }

function requireOwner(actor: AuthUser) {
  if (actor.roleCode !== OWNER_ROLE || actor.apiToken) throw Errors.forbidden('Somente o Proprietário cria ou revoga tokens de API.');
}

export async function createApiToken(actor: AuthUser, input: CreateInput, ctx: AuditContext) {
  requireOwner(actor);
  const perms = input.scope === 'limitado' ? [...new Set(input.permissions ?? [])] : [];
  if (input.scope === 'limitado') {
    if (!perms.length) throw Errors.badRequest('Escolha ao menos uma área de leitura para o token limitado.');
    const bad = perms.filter((p) => !READ_CODES.has(p));
    if (bad.length) throw Errors.badRequest(`Permissão não disponível para token: ${bad.join(', ')}.`);
  }
  const raw = TOKEN_PREFIX + randomBytes(30).toString('base64url');
  const prefix = raw.slice(0, 12);
  return withTransaction(async (db) => {
    const r = (await db.query<{ id: string; created_at: string; expires_at: string | null }>(
      `INSERT INTO api_tokens (name, scope, permissions, token_hash, token_prefix, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + make_interval(days => $7::int) END)
       RETURNING id, created_at, expires_at`,
      [input.name.trim(), input.scope, perms, sha256(raw), prefix, actor.id, input.expiresInDays],
    )).rows[0]!;
    await writeAudit(db, ctx, { action: 'api_token.created', entity: 'api_token', entityId: r.id, after: { name: input.name.trim(), scope: input.scope, permissions: perms, prefix, expires_at: r.expires_at } });
    // o valor completo só existe nesta resposta: não é guardado nem registrado em log
    return { id: r.id, token: raw, prefix, name: input.name.trim(), scope: input.scope, permissions: perms, expiresAt: r.expires_at };
  });
}

export async function listApiTokens(actor: AuthUser) {
  requireOwner(actor);
  const { rows } = await getPool().query(
    `SELECT t.id, t.name, t.scope, t.permissions, t.token_prefix AS prefix, t.created_at, t.expires_at, t.last_used_at, t.last_used_ip, t.use_count::int,
            t.revoked_at, t.revoke_reason, u.name AS created_by_name, ru.name AS revoked_by_name,
            (t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > now())) AS active
     FROM api_tokens t JOIN users u ON u.id = t.created_by LEFT JOIN users ru ON ru.id = t.revoked_by
     ORDER BY (t.revoked_at IS NULL) DESC, t.created_at DESC`,
  );
  return { tokens: rows, readPermissions: READ_PERMISSIONS, limitedDefault: LIMITED_DEFAULT };
}

export async function revokeApiToken(actor: AuthUser, id: string, reason: string, ctx: AuditContext) {
  requireOwner(actor);
  await withTransaction(async (db) => {
    const t = (await db.query<{ name: string; revoked_at: string | null }>('SELECT name, revoked_at FROM api_tokens WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!t) throw Errors.notFound('Token não encontrado.');
    if (t.revoked_at) throw Errors.businessRule('Este token já foi revogado.');
    await db.query('UPDATE api_tokens SET revoked_at = now(), revoked_by = $2, revoke_reason = $3 WHERE id = $1', [id, actor.id, reason.trim()]);
    await writeAudit(db, ctx, { action: 'api_token.revoked', entity: 'api_token', entityId: id, metadata: { name: t.name, reason: reason.trim() } });
  });
}

/**
 * Autentica um token de API. Devolve um usuário "somente leitura": o proprietário que criou (escopo proprietário) ou só as
 * permissões escolhidas (limitado), nunca mais do que o criador tem hoje. Criador desativado ou que deixou de ser
 * proprietário invalida o token.
 */
export async function authenticateApiToken(raw: string, ip: string): Promise<AuthUser | null> {
  if (!raw.startsWith(TOKEN_PREFIX) || raw.length > 100) return null;
  const pool = getPool();
  const row = (await pool.query<{ id: string; name: string; scope: 'proprietario' | 'limitado'; permissions: string[]; last_used_at: Date | null;
    user_id: string; email: string; role_code: string; role_name: string }>(
    `SELECT t.id, t.name, t.scope, t.permissions, t.last_used_at, u.id AS user_id, u.email, r.code AS role_code, r.name AS role_name
     FROM api_tokens t JOIN users u ON u.id = t.created_by JOIN roles r ON r.id = u.role_id
     WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > now()) AND u.is_active`,
    [sha256(raw)],
  )).rows[0];
  if (!row || row.role_code !== OWNER_ROLE) return null;
  if (!row.last_used_at || Date.now() - row.last_used_at.getTime() > 60_000) {
    await pool.query('UPDATE api_tokens SET last_used_at = now(), last_used_ip = $2, use_count = use_count + 1 WHERE id = $1', [row.id, ip]);
  } else {
    await pool.query('UPDATE api_tokens SET use_count = use_count + 1 WHERE id = $1', [row.id]);
  }
  const ownerPerms = await loadEffectivePermissions(pool, row.user_id);
  const permissions = row.scope === 'proprietario' ? ownerPerms : row.permissions.filter((p) => READ_CODES.has(p) && ownerPerms.includes(p));
  return {
    id: row.user_id, name: `Token de API: ${row.name}`, email: row.email,
    roleCode: row.scope === 'proprietario' ? row.role_code : 'API_LEITURA', roleName: row.scope === 'proprietario' ? `${row.role_name} (token de leitura)` : 'Token de leitura limitado',
    permissions, mustChangePassword: false, sessionId: '', apiToken: { id: row.id, name: row.name, scope: row.scope },
  };
}
