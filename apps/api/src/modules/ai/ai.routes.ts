import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { auditCtx, requireOwner } from '../../lib/http.js';
import { parse, uuidSchema } from '../../lib/validation.js';
import * as svc from './ai.service.js';

export async function aiRoutes(app: FastifyInstance) {
  // decisão do Proprietário: o assistente é exclusivo dos Proprietários
  const owner = requireOwner('O Assistente IA é exclusivo dos Proprietários.');
  app.get('/ai/status', { preHandler: owner }, async (req) => svc.aiStatus(req.auth!.id));
  app.put('/ai/config', { preHandler: owner }, async (req) => {
    const b = parse(z.object({
      enabled: z.boolean().optional(),
      model: z.enum(svc.AI_MODELS).optional(),
      daily_limit: z.number().int().min(1).max(500).optional(),
    }), req.body);
    return svc.setAiConfig(b, req.auth!.id, auditCtx(req));
  });
  app.put('/ai/key', { preHandler: owner }, async (req) => {
    const b = parse(z.object({ key: z.string().min(1).max(300) }), req.body);
    return svc.setAiKey(b.key, req.auth!.id, auditCtx(req));
  });
  app.delete('/ai/key', { preHandler: owner }, async (req) => svc.removeAiKey(auditCtx(req)));
  app.post('/ai/chat', { preHandler: owner }, async (req) => {
    const b = parse(z.object({ conversationId: uuidSchema.nullable().optional(), message: z.string().min(1).max(2000) }), req.body);
    return svc.chat(req.auth!.id, b);
  });
  app.get('/ai/conversations', { preHandler: owner }, async (req) => svc.listConversations(req.auth!.id));
  app.get('/ai/conversations/:id', { preHandler: owner }, async (req) => {
    const p = parse(z.object({ id: uuidSchema }), req.params);
    return svc.getConversation(req.auth!.id, p.id);
  });
}
