import Anthropic from '@anthropic-ai/sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { addDays, todaySP } from '../src/lib/money.js';
import { __setAiClientFactory, maskPersonalData, runTool, type AiClient } from '../src/modules/ai/ai.service.js';
import { asRole, setupApp } from './helpers.js';

// Provedor SIMULADO: nenhum teste chama a Anthropic de verdade. Chave fictícia.
const FAKE_KEY = 'sk-ant-api03-TESTE_FICTICIO_0000000000000000000000abcd';

let app: FastifyInstance;
let owner: { id: string; cookie: string };
let gerente: { cookie: string };
let func: { cookie: string };
const call = (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, payload, headers: { cookie } });

type Req = { model: string; messages: { role: string; content: unknown }[]; tools: { name: string }[]; fallbacks?: unknown; betas?: string[] };
let sent: Req[] = [];
let script: ((req: Req) => unknown)[] = [];
function fake(): AiClient {
  return {
    beta: {
      messages: {
        create: (async (req: Req) => {
          sent.push(JSON.parse(JSON.stringify(req)));
          const step = script.shift();
          if (!step) throw new Error('roteiro do teste acabou');
          return step(req);
        }) as unknown as AiClient['beta']['messages']['create'],
      },
    },
  };
}
const msg = (content: unknown[], stop: string) => ({ id: 'msg_x', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content, stop_reason: stop, usage: { input_tokens: 100, output_tokens: 20 } });
const toolUse = (name: string, input: unknown, id = 'toolu_1') => msg([{ type: 'text', text: 'Vou consultar.' }, { type: 'tool_use', id, name, input }], 'tool_use');
const text = (t: string) => msg([{ type: 'text', text: t }], 'end_turn');

beforeAll(async () => {
  app = await setupApp();
  owner = await asRole(app, 'PROPRIETARIO');
  gerente = await asRole(app, 'GERENTE');
  func = await asRole(app, 'FUNCIONARIO');
  __setAiClientFactory(() => fake());
});
afterAll(async () => {
  __setAiClientFactory(null);
  await app.close();
  await closePool();
});

describe('Assistente IA (Fase 6)', () => {
  it('é exclusivo dos Proprietários (Gerente e Funcionário recebem 403)', async () => {
    for (const u of [gerente, func]) {
      expect((await call(u.cookie, 'GET', '/api/ai/status')).statusCode).toBe(403);
      expect((await call(u.cookie, 'POST', '/api/ai/chat', { message: 'quanto vendi hoje?' })).statusCode).toBe(403);
      expect((await call(u.cookie, 'PUT', '/api/ai/key', { key: FAKE_KEY })).statusCode).toBe(403);
    }
  });

  it('chave: valida, guarda cifrada, nunca devolve nem audita o valor', async () => {
    expect((await call(owner.cookie, 'PUT', '/api/ai/key', { key: 'abc' })).statusCode).toBe(400);
    const r = await call(owner.cookie, 'PUT', '/api/ai/key', { key: FAKE_KEY });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ configured: true, last4: 'abcd' });
    const st = await call(owner.cookie, 'GET', '/api/ai/status');
    expect(st.json().key).toMatchObject({ configured: true, last4: 'abcd' });
    expect(st.body).not.toContain('TESTE_FICTICIO');
    const enc = (await getPool().query(`SELECT value_enc FROM ai_secrets`)).rows[0]!.value_enc as string;
    expect(enc).not.toContain('TESTE_FICTICIO');
    const audit = await getPool().query(`SELECT * FROM audit_log WHERE action = 'ai.key_updated'`);
    expect(audit.rowCount).toBeGreaterThan(0);
    expect(JSON.stringify(audit.rows)).not.toContain('TESTE_FICTICIO');
  });

  it('desligado: não chama o provedor', async () => {
    const r = await call(owner.cookie, 'POST', '/api/ai/chat', { message: 'oi' });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.message).toMatch(/desligado/);
    expect(sent).toHaveLength(0);
  });

  it('pergunta → ferramenta → resposta; mascara CPF/telefone e registra a chamada (imutável)', async () => {
    expect((await call(owner.cookie, 'PUT', '/api/ai/config', { enabled: true, daily_limit: 40 })).statusCode).toBe(200);
    const de = '2019-01-01'; const ate = '2019-01-31'; // período sem vendas → "sem_dados"
    script = [() => toolUse('vendas_resumo', { de, ate }), () => text('Não há vendas registradas em jan/2019 (fonte: Análise de vendas).')];
    sent = [];
    const r = await call(owner.cookie, 'POST', '/api/ai/chat', { message: 'Quanto vendi em jan/2019? meu CPF 529.982.247-25, fone (61) 99876-5432' });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.answer).toMatch(/Não há vendas/);
    expect(sent).toHaveLength(2);
    // nada pessoal vai ao provedor
    const all = JSON.stringify(sent);
    expect(all).not.toContain('529.982.247-25');
    expect(all).not.toContain('99876-5432');
    expect(all).toContain('[CPF removido]');
    // modelo padrão, fallback e só ferramentas de leitura
    expect(sent[0]!.model).toBe('claude-opus-5-6');
    expect(sent[0]!.fallbacks).toBe('default');
    expect(sent[0]!.tools.map((t) => t.name).sort()).toEqual(['dre', 'estoque_reposicao', 'financeiro_resumo', 'produtos_ranking_mensal', 'rentabilidade', 'vendas_resumo']);
    // 2ª chamada leva o tool_result com status sem_dados
    const last = sent[1]!.messages.at(-1)!;
    expect(JSON.stringify(last.content)).toContain('sem_dados');
    const calls = await getPool().query(`SELECT * FROM ai_tool_calls WHERE conversation_id = $1`, [body.conversationId]);
    expect(calls.rows).toHaveLength(1);
    expect(calls.rows[0]).toMatchObject({ tool_name: 'vendas_resumo', status: 'sem_dados' });
    await expect(getPool().query(`UPDATE ai_tool_calls SET status = 'ok' WHERE conversation_id = $1`, [body.conversationId])).rejects.toThrow(/imutável/);
    await expect(getPool().query(`DELETE FROM ai_messages WHERE conversation_id = $1`, [body.conversationId])).rejects.toThrow(/imutável/);

    // continua a conversa: o histórico (com tool_use/tool_result) vai inteiro, na ordem
    script = [() => text('Certo.')];
    sent = [];
    const r2 = await call(owner.cookie, 'POST', '/api/ai/chat', { conversationId: body.conversationId, message: 'e fevereiro?' });
    expect(r2.statusCode).toBe(200);
    expect(sent[0]!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    const conv = await call(owner.cookie, 'GET', `/api/ai/conversations/${body.conversationId}`);
    expect(conv.json().messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(conv.json().tools).toHaveLength(1);
    expect((await call(owner.cookie, 'GET', '/api/ai/conversations')).json()[0].id).toBe(body.conversationId);
    // outro Proprietário não vê a conversa
    const other = await asRole(app, 'PROPRIETARIO');
    expect((await call(other.cookie, 'GET', `/api/ai/conversations/${body.conversationId}`)).statusCode).toBe(404);
  });

  it('ferramentas não devolvem dados pessoais de clientes', async () => {
    const people = (await getPool().query<{ n: string | null; d: string | null }>(
      `SELECT customer_name AS n, customer_document AS d FROM sales WHERE customer_name IS NOT NULL OR customer_document IS NOT NULL
       UNION SELECT name, document FROM ext_clients`)).rows;
    const conv = (await getPool().query<{ id: string }>(`SELECT id FROM ai_conversations WHERE user_id = $1 LIMIT 1`, [owner.id])).rows[0]!.id;
    const today = todaySP();
    const outs: string[] = [];
    for (const [name, args] of [
      ['vendas_resumo', { de: addDays(today, -360), ate: today, incluir_vendas_a_clientes: true }],
      ['produtos_ranking_mensal', { mes: today.slice(0, 7), meses: 12 }],
      ['dre', { de: addDays(today, -360), ate: today }],
      ['financeiro_resumo', { de: addDays(today, -30), ate: today }],
      ['rentabilidade', { de: addDays(today, -360), ate: today }],
      ['estoque_reposicao', {}],
    ] as const) {
      const r = await runTool(conv, owner.id, name, args);
      expect(r.isError, `${name}: ${r.content.slice(0, 200)}`).toBe(false);
      outs.push(r.content);
    }
    const blob = outs.join('\n');
    expect(blob).toMatch(/"status":"(ok|sem_dados)"/);
    for (const p of people) {
      if (p.n && p.n.length >= 6) expect(blob, p.n).not.toContain(p.n);
      if (p.d && p.d.length >= 11) expect(blob, p.d).not.toContain(p.d);
    }
    // argumentos inválidos viram erro registrado, sem derrubar a conversa
    const bad = await runTool(conv, owner.id, 'dre', { de: 'ontem' });
    expect(bad.isError).toBe(true);
    expect((await getPool().query(`SELECT status FROM ai_tool_calls WHERE tool_name = 'dre' AND status = 'erro'`)).rowCount).toBeGreaterThan(0);
  });

  it('chave recusada pela Anthropic vira mensagem clara', async () => {
    script = [() => { throw new Anthropic.AuthenticationError(401, { type: 'error' }, 'invalid x-api-key', new Headers()); }];
    const r = await call(owner.cookie, 'POST', '/api/ai/chat', { message: 'teste' });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.message).toMatch(/recusou a chave/);
  });

  it('limite diário por Proprietário', async () => {
    const used = (await call(owner.cookie, 'GET', '/api/ai/status')).json().used_today as number;
    expect(used).toBe(3);
    await call(owner.cookie, 'PUT', '/api/ai/config', { daily_limit: 3 });
    sent = [];
    const r = await call(owner.cookie, 'POST', '/api/ai/chat', { message: 'mais uma' });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.message).toMatch(/Limite diário de 3/);
    expect(sent).toHaveLength(0);
    await call(owner.cookie, 'PUT', '/api/ai/config', { daily_limit: 40 });
  });

  it('mascara dados pessoais sem estragar datas e valores', () => {
    expect(maskPersonalData('cliente 123.456.789-09 e 11.222.333/0001-81, email a.b@c.com.br, cel 61 98765-4321'))
      .toBe('cliente [CPF removido] e [CNPJ removido], email [e-mail removido], cel [telefone removido]');
    expect(maskPersonalData('vendas de 2024-2025 entre 2026-01-01 e 2026-03-31, R$ 1.234,56')).toBe('vendas de 2024-2025 entre 2026-01-01 e 2026-03-31, R$ 1.234,56');
  });
});
