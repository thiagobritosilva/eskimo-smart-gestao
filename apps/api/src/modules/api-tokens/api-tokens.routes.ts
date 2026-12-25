import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { auditCtx, requireOwner } from '../../lib/http.js';
import { Errors } from '../../lib/errors.js';
import { parse, uuidSchema } from '../../lib/validation.js';
import * as svc from './api-tokens.service.js';

export async function apiTokensRoutes(app: FastifyInstance) {
  const owner = requireOwner('Somente o Proprietário gerencia tokens de API.');
  app.get('/api-tokens', { preHandler: owner }, async (req) => svc.listApiTokens(req.auth!));
  app.post('/api-tokens', { preHandler: owner }, async (req, reply) => {
    const b = parse(z.object({
      name: z.string().trim().min(2, 'Dê um nome ao token (ex.: Planilha do contador).').max(80),
      scope: z.enum(['proprietario', 'limitado']),
      permissions: z.array(z.string().max(40)).max(20).optional(),
      expiresInDays: z.number().int().min(1).max(730).nullable(),
    }), req.body);
    reply.status(201);
    return svc.createApiToken(req.auth!, b, auditCtx(req));
  });
  app.post('/api-tokens/:id/revoke', { preHandler: owner }, async (req) => {
    const { id } = parse(z.object({ id: uuidSchema }), req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().min(3, 'Informe o motivo da revogação.').max(300) }), req.body);
    await svc.revokeApiToken(req.auth!, id, reason, auditCtx(req));
    return { ok: true };
  });
  // quem está usando o token (para o sistema externo conferir o acesso)
  app.get('/token-info', async (req) => {
    if (!req.auth?.apiToken) throw Errors.unauthorized('Envie o token no cabeçalho Authorization: Bearer esk_…');
    return { token: req.auth.apiToken, permissions: req.auth.permissions, readOnly: true };
  });
}
