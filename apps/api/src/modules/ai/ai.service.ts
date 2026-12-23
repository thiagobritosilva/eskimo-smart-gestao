/**
 * Fase 6 — Assistente IA (somente leitura).
 * Regras (decididas pelo Proprietário):
 *  - provedor único: Anthropic (Claude), pelo SDK oficial;
 *  - só Proprietários usam;
 *  - nenhum dado pessoal vai ao provedor: as ferramentas devolvem só agregados de negócio
 *    (vendas, produtos, DRE por grupo, estoque); nomes de clientes, funcionários, fornecedores,
 *    CPF/CNPJ, telefone e endereço nunca entram. CPF/CNPJ/telefone/e-mail digitados na pergunta são mascarados;
 *  - a IA chama os mesmos serviços de leitura das telas, nunca o banco direto, e não altera nada;
 *  - cada chamada de ferramenta é registrada em ai_tool_calls (imutável); sem dado → status "sem_dados".
 */
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { getPool, withTransaction } from '../../db/pool.js';
import { decryptSecret, encryptSecret } from '../../lib/crypto.js';
import { writeAudit, type AuditContext } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { addDays, todaySP } from '../../lib/money.js';
import { salesAnalysis, monthlyRanking } from '../sales-analysis/sales-analysis.service.js';
import { dre, financeSnapshot } from '../finance/finance.reports.js';
import { profitability } from '../profitability/profitability.service.js';
import { reorderReport } from '../stock/reorder.js';

export const AI_MODELS = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'] as const;
export type AiModel = (typeof AI_MODELS)[number];
export interface AiConfig { enabled: boolean; model: AiModel; daily_limit: number }

const DEFAULT_CONFIG: AiConfig = { enabled: false, model: 'claude-opus-5-6', daily_limit: 40 };
const MAX_TOOL_ROUNDS = 8;
const PER_MINUTE = 5;

// ------------------------------------------------------------------ cliente (substituível nos testes)
type BetaCreate = Anthropic['beta']['messages']['create'];
export interface AiClient { beta: { messages: { create: BetaCreate } } }
let clientFactory: (apiKey: string) => AiClient = (apiKey) => new Anthropic({ apiKey, timeout: 120_000, maxRetries: 2 });
/** Somente para testes: troca o cliente da Anthropic por um simulado. */
export function __setAiClientFactory(f: ((apiKey: string) => AiClient) | null) {
  clientFactory = f ?? ((apiKey) => new Anthropic({ apiKey, timeout: 120_000, maxRetries: 2 }));
}

// ------------------------------------------------------------------ configuração e chave
export async function getAiConfig(): Promise<AiConfig> {
  const r = (await getPool().query<{ value: Partial<AiConfig> }>(`SELECT value FROM app_settings WHERE key = 'ai.config'`)).rows[0];
  const v = { ...DEFAULT_CONFIG, ...(r?.value ?? {}) };
  if (!AI_MODELS.includes(v.model)) v.model = DEFAULT_CONFIG.model;
  return v;
}

export async function aiStatus(userId: string) {
  const cfg = await getAiConfig();
  const key = (await getPool().query<{ last4: string; updated_at: string }>(`SELECT last4, updated_at FROM ai_secrets WHERE key = 'anthropic_api_key'`)).rows[0];
  const used = await usedToday(userId);
  return { ...cfg, models: AI_MODELS, key: key ? { configured: true, last4: key.last4, updated_at: key.updated_at } : { configured: false }, used_today: used };
}

export async function setAiConfig(input: Partial<AiConfig>, userId: string, ctx: AuditContext) {
  return withTransaction(async (db) => {
    const before = await getAiConfig();
    const after: AiConfig = { ...before, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as AiConfig;
    await db.query(`INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ('ai.config', $1, $2, now())
                    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [JSON.stringify(after), userId]);
    await writeAudit(db, ctx, { action: 'settings.updated', entity: 'setting', entityId: 'ai.config', before, after });
    return after;
  });
}

/** Grava (ou troca) a chave da API da Anthropic — cifrada; devolve só os 4 últimos caracteres. */
export async function setAiKey(key: string, userId: string, ctx: AuditContext) {
  const k = key.trim();
  if (!/^sk-ant-[A-Za-z0-9_-]{20,200}$/.test(k)) throw Errors.badRequest('Chave inválida: copie a chave completa do Console da Anthropic (começa com "sk-ant-").');
  return withTransaction(async (db) => {
    const last4 = k.slice(-4);
    await db.query(
      `INSERT INTO ai_secrets (key, value_enc, last4, updated_by, updated_at) VALUES ('anthropic_api_key', $1, $2, $3, now())
       ON CONFLICT (key) DO UPDATE SET value_enc = EXCLUDED.value_enc, last4 = EXCLUDED.last4, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [encryptSecret(k), last4, userId],
    );
    // auditoria registra a troca, nunca o valor
    await writeAudit(db, ctx, { action: 'ai.key_updated', entity: 'ai_secret', entityId: 'anthropic_api_key', metadata: { last4 } });
    return { configured: true, last4 };
  });
}

export async function removeAiKey(ctx: AuditContext) {
  return withTransaction(async (db) => {
    const r = await db.query(`DELETE FROM ai_secrets WHERE key = 'anthropic_api_key'`);
    if (!r.rowCount) throw Errors.notFound('Chave não cadastrada.');
    await writeAudit(db, ctx, { action: 'ai.key_removed', entity: 'ai_secret', entityId: 'anthropic_api_key' });
    return { removed: true };
  });
}

async function readAiKey(): Promise<string | null> {
  const r = (await getPool().query<{ value_enc: string }>(`SELECT value_enc FROM ai_secrets WHERE key = 'anthropic_api_key'`)).rows[0];
  return r ? decryptSecret(r.value_enc) : null;
}

// ------------------------------------------------------------------ proteção de dados pessoais
/** Mascara CPF, CNPJ, telefone e e-mail digitados na pergunta antes de enviá-la ao provedor. */
export function maskPersonalData(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[e-mail removido]')
    .replace(/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g, '[CNPJ removido]')
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, '[CPF removido]')
    .replace(/\(\d{2}\)\s?9?\d{4}-?\d{4}\b|\b(\d{2}\s?)?9\d{4}-?\d{4}\b/g, '[telefone removido]');
}

// ------------------------------------------------------------------ ferramentas (somente leitura)
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'data no formato AAAA-MM-DD');
const period = z.object({ de: ymd, ate: ymd });
type ToolResult = { status: 'ok' | 'sem_dados'; fonte: string; periodo?: string; dados?: unknown; motivo?: string };
interface ToolDef { description: string; schema: z.ZodTypeAny; input_schema: Anthropic.Beta.BetaTool['input_schema']; run: (a: never) => Promise<ToolResult> }

const periodSchema = (extra: Record<string, unknown> = {}, required: string[] = []) => ({
  type: 'object' as const,
  properties: { de: { type: 'string', description: 'Data inicial, AAAA-MM-DD' }, ate: { type: 'string', description: 'Data final, AAAA-MM-DD' }, ...extra },
  required: ['de', 'ate', ...required],
  additionalProperties: false,
});
const label = (de: string, ate: string) => `${de} a ${ate}`;

export const TOOLS: Record<string, ToolDef> = {
  vendas_resumo: {
    description: 'Resumo das vendas concluídas num período (até 12 meses): faturamento, nº de vendas, ticket médio, comparação com o período anterior, canais, formas de pagamento, dias da semana, horários e os 30 produtos mais vendidos (com custo e lucro quando o custo é conhecido). Fonte: tela Análise de vendas.',
    schema: period.extend({ incluir_vendas_a_clientes: z.boolean().optional() }),
    input_schema: periodSchema({ incluir_vendas_a_clientes: { type: 'boolean', description: 'Incluir as vendas a clientes (atacado/NF-e). Padrão: não.' } }),
    run: async (a: { de: string; ate: string; incluir_vendas_a_clientes?: boolean }) => {
      const r = await salesAnalysis({ from: a.de, to: a.ate, includeWholesale: !!a.incluir_vendas_a_clientes, showCost: true });
      const fonte = 'Análise de vendas';
      if (!r.totals.sales) return { status: 'sem_dados', fonte, periodo: label(a.de, a.ate), motivo: 'Nenhuma venda concluída registrada no período.' };
      return {
        status: 'ok', fonte, periodo: label(a.de, a.ate),
        dados: {
          totais: r.totals, periodo_anterior: r.previous, canais: r.channels, pagamentos: r.payments,
          dias_da_semana: r.weekdays, horarios: r.hours.filter((h) => h.sales > 0),
          produtos_mais_vendidos: r.products.slice(0, 30).map(({ key: _k, productId: _p, ...p }) => p),
          produtos_sem_cadastro: r.unlinked, cobertura_de_custo: r.coverage,
        },
      };
    },
  },
  produtos_ranking_mensal: {
    description: 'Ranking mês a mês dos 15 produtos mais vendidos (quantidade) nos últimos N meses até o mês informado. Fonte: Análise de vendas › ranking mensal.',
    schema: z.object({ mes: z.string().regex(/^\d{4}-\d{2}$/), meses: z.number().int().min(1).max(12) }),
    input_schema: { type: 'object', properties: { mes: { type: 'string', description: 'Último mês, AAAA-MM' }, meses: { type: 'integer', description: 'Quantos meses (1 a 12)' } }, required: ['mes', 'meses'], additionalProperties: false },
    run: async (a: { mes: string; meses: number }) => {
      const r = await monthlyRanking(a.mes, a.meses, false);
      const fonte = 'Análise de vendas (ranking mensal)';
      if (!r.products.length) return { status: 'sem_dados', fonte, periodo: `${r.months[0]} a ${a.mes}`, motivo: 'Nenhuma venda nos meses pedidos.' };
      return { status: 'ok', fonte, periodo: `${r.months[0]} a ${a.mes}`, dados: { meses: r.months, produtos: r.products.map(({ key: _k, ...p }) => p) } };
    },
  },
  dre: {
    description: 'DRE gerencial (estimada) do período, por grupos: receita, deduções, CMV, lucro bruto, despesas por grupo e resultado. Aportes de sócios e compras de mercadorias ficam fora do resultado. Fonte: Financeiro › DRE.',
    schema: period,
    input_schema: periodSchema(),
    run: async (a: { de: string; ate: string }) => {
      const r = await dre(getPool(), a.de, a.ate);
      const fonte = 'Financeiro › DRE (estimada)';
      const lines = r.lines.filter((l) => l.kind !== 'line').map(({ label: l, value, kind }) => ({ linha: l, valor: value, tipo: kind }));
      if (!lines.some((l) => Number(l.valor) !== 0)) return { status: 'sem_dados', fonte, periodo: label(a.de, a.ate), motivo: 'Sem receitas nem despesas lançadas no período.' };
      // o detalhe por categoria e as ressalvas com nomes de despesas não vão ao provedor (podem conter nomes de pessoas)
      return { status: 'ok', fonte, periodo: label(a.de, a.ate), dados: { linhas: lines, completa: r.complete, base: r.basis, ressalvas: r.caveats.length } };
    },
  },
  financeiro_resumo: {
    description: 'Posição financeira: saldo em caixa e bancos, despesas do dia e do período, contas a pagar e a receber em aberto e vencidas. Fonte: Financeiro (painel).',
    schema: period,
    input_schema: periodSchema(),
    run: async (a: { de: string; ate: string }) => {
      const r = await financeSnapshot(getPool(), a.de, a.ate);
      const fonte = 'Financeiro (painel)';
      if (!r.accounts_caixa && !r.accounts_banco && !r.titles) return { status: 'sem_dados', fonte, motivo: 'Nenhuma conta financeira nem lançamento cadastrado.' };
      return {
        status: 'ok', fonte, periodo: label(a.de, a.ate),
        dados: {
          saldo_caixa: r.cash, saldo_bancos: r.bank, contas_bancarias_sem_saldo_inicial: r.bank_unknown_opening,
          despesas_hoje: r.exp_today, despesas_periodo: r.exp_period,
          a_pagar_em_aberto: r.pay_open, a_pagar_vencido: r.pay_overdue, a_receber_em_aberto: r.rec_open, a_receber_vencido: r.rec_overdue,
        },
      };
    },
  },
  rentabilidade: {
    description: 'Rentabilidade do período: receita, CMV, lucro e margem; os produtos que mais e menos lucram; valor em estoque, giro e produtos parados há 30+ dias. Fonte: Gestão › Rentabilidade.',
    schema: period,
    input_schema: periodSchema(),
    run: async (a: { de: string; ate: string }) => {
      const r = await profitability(a.de, a.ate, 30, { finance: false });
      const fonte = 'Rentabilidade';
      if (!r.summary.sales && r.summary.stock_value === '0.00') return { status: 'sem_dados', fonte, periodo: label(a.de, a.ate), motivo: 'Sem vendas e sem estoque valorizado.' };
      const strip = (rows: unknown) => (Array.isArray(rows) ? rows.slice(0, 15).map((x) => { const { productId: _p, ...rest } = x as Record<string, unknown>; return rest; }) : rows);
      const rr = r as unknown as Record<string, unknown>;
      const pick: Record<string, unknown> = {};
      for (const k of Object.keys(rr)) if (!['period', 'idle_days'].includes(k)) pick[k] = strip(rr[k]);
      return { status: 'ok', fonte, periodo: label(a.de, a.ate), dados: pick };
    },
  },
  estoque_reposicao: {
    description: 'Situação do estoque para reposição: produtos em falta, abaixo do mínimo e perto do mínimo, com saída dos últimos 30 dias, quantidade pendente em pedidos e sugestão de compra. Fonte: Estoque › Reposição. Posição atual (sem período).',
    schema: z.object({}).passthrough(),
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      const r = await reorderReport();
      const fonte = 'Estoque › Reposição';
      if (!r.rows.length) return { status: 'sem_dados', fonte, motivo: 'Nenhum produto ativo cadastrado.' };
      const rows = r.rows.filter((x) => x.status !== 'ok' && x.status !== 'sem_minimo').slice(0, 60)
        // fornecedor fica de fora (pode ser pessoa física)
        .map((x) => ({ produto: x.product_name, codigo: x.internal_code, tipo: x.kind, situacao: x.status, estoque: x.stock_qty, minimo: x.min_used, saida_30d: x.out_30d, pendente_pedidos: x.pending_qty, sugestao_compra: x.suggested_qty, custo_referencia: x.reference_cost }));
      return { status: 'ok', fonte, periodo: `posição em ${todaySP()}`, dados: { resumo: r.summary, itens: rows } };
    },
  },
};

function toolList(): Anthropic.Beta.BetaTool[] {
  return Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, input_schema: t.input_schema }));
}

/** Executa uma ferramenta e grava o registro imutável. Nunca lança: erro vira tool_result com is_error. */
export async function runTool(conversationId: string, userId: string, name: string, input: unknown) {
  const started = Date.now();
  const def = TOOLS[name];
  let status: 'ok' | 'sem_dados' | 'erro' = 'erro';
  let content: string;
  let summary: string;
  if (!def) {
    content = JSON.stringify({ erro: `Ferramenta desconhecida: ${name}` }); summary = 'ferramenta desconhecida';
  } else {
    const parsed = def.schema.safeParse(input ?? {});
    if (!parsed.success) {
      content = JSON.stringify({ erro: 'Argumentos inválidos', detalhes: parsed.error.issues.map((i) => i.message) }); summary = 'argumentos inválidos';
    } else {
      try {
        const r = await def.run(parsed.data as never);
        status = r.status;
        content = JSON.stringify(r);
        summary = r.status === 'sem_dados' ? `sem dados: ${r.motivo ?? ''}` : `ok (${r.fonte}${r.periodo ? `, ${r.periodo}` : ''})`;
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'erro';
        content = JSON.stringify({ erro: msg }); summary = `erro: ${msg}`.slice(0, 300);
      }
    }
  }
  await getPool().query(
    `INSERT INTO ai_tool_calls (conversation_id, user_id, tool_name, arguments, status, result_summary, duration_ms) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [conversationId, userId, name, JSON.stringify(input ?? {}), status, summary.slice(0, 500), Date.now() - started],
  );
  return { content, isError: status === 'erro' };
}

// ------------------------------------------------------------------ conversa
const SYSTEM = `Você é o assistente de gestão da ESKIMO SMART GESTÃO, o sistema de uma franquia de sorvetes Eskimo (loja, carrinhos, vendas a clientes, iFood).
Responda em português do Brasil, de forma direta, para o Proprietário.
Regras:
- Use somente os números devolvidos pelas ferramentas. Nunca invente, estime ou complete valores. Se uma ferramenta devolver status "sem_dados" ou erro, diga claramente que não há dados para aquilo.
- Toda resposta com números informa a fonte (campo "fonte") e o período consultado.
- Você só consulta; não pode alterar, lançar, cancelar nem emitir nada. Se pedirem uma ação, explique em que tela do sistema o Proprietário faz isso.
- Você não recebe dados pessoais (nomes de clientes, funcionários ou fornecedores, CPF, CNPJ, telefone, endereço) e não deve pedi-los.
- Valores monetários estão em reais; escreva no formato R$ 1.234,56. Quantidades podem ter 3 casas decimais.
- Interprete datas relativas ("ontem", "este mês", "semana passada") a partir da data de hoje informada na mensagem do usuário.`;

type MsgRow = { role: 'user' | 'assistant'; payload: unknown };

async function usedToday(userId: string): Promise<number> {
  return (await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ai_messages m JOIN ai_conversations c ON c.id = m.conversation_id
     WHERE c.user_id = $1 AND m.role = 'user' AND m.visible AND (m.created_at AT TIME ZONE 'America/Sao_Paulo')::date = $2::date`,
    [userId, todaySP()])).rows[0]!.n;
}

const inFlight = new Set<string>();
const recent = new Map<string, number[]>();

export async function listConversations(userId: string) {
  return (await getPool().query(
    `SELECT c.id, c.title, c.started_at, (SELECT count(*)::int FROM ai_messages m WHERE m.conversation_id = c.id AND m.visible) AS messages
     FROM ai_conversations c WHERE c.user_id = $1 ORDER BY c.started_at DESC LIMIT 50`, [userId])).rows;
}

export async function getConversation(userId: string, id: string) {
  const c = (await getPool().query(`SELECT id, title, started_at FROM ai_conversations WHERE id = $1 AND user_id = $2`, [id, userId])).rows[0];
  if (!c) throw Errors.notFound('Conversa não encontrada.');
  const messages = (await getPool().query(
    `SELECT id, role, content, model, created_at FROM ai_messages WHERE conversation_id = $1 AND visible ORDER BY seq`, [id])).rows;
  const tools = (await getPool().query(
    `SELECT tool_name, arguments, status, result_summary, duration_ms, occurred_at FROM ai_tool_calls WHERE conversation_id = $1 ORDER BY occurred_at`, [id])).rows;
  return { ...c, messages, tools };
}

function textOf(content: Anthropic.Beta.BetaContentBlock[]): string {
  return content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map((b) => b.text).join('\n').trim();
}

export async function chat(userId: string, input: { conversationId?: string | null; message: string }) {
  const message = input.message.trim();
  if (!message) throw Errors.badRequest('Digite uma pergunta.');
  const cfg = await getAiConfig();
  if (!cfg.enabled) throw Errors.businessRule('O assistente está desligado. Ligue-o em "Configurar" nesta tela.');
  const apiKey = await readAiKey();
  if (!apiKey) throw Errors.businessRule('Cadastre a chave da API da Anthropic em "Configurar" nesta tela.');
  if ((await usedToday(userId)) >= cfg.daily_limit) throw Errors.businessRule(`Limite diário de ${cfg.daily_limit} perguntas atingido. Ele volta amanhã (ou ajuste em "Configurar").`);
  const now = Date.now();
  const times = (recent.get(userId) ?? []).filter((t) => now - t < 60_000);
  if (times.length >= PER_MINUTE) throw Errors.businessRule('Muitas perguntas em sequência. Aguarde um minuto.');
  if (inFlight.has(userId)) throw Errors.businessRule('Aguarde a resposta da pergunta anterior.');
  recent.set(userId, [...times, now]);
  inFlight.add(userId);
  try {
    return await converse(userId, cfg, apiKey, input.conversationId ?? null, message);
  } finally {
    inFlight.delete(userId);
  }
}

async function converse(userId: string, cfg: AiConfig, apiKey: string, conversationId: string | null, message: string) {
  const pool = getPool();
  const masked = maskPersonalData(message);
  let convId = conversationId;
  const history: Anthropic.Beta.BetaMessageParam[] = [];
  if (convId) {
    const own = (await pool.query(`SELECT 1 FROM ai_conversations WHERE id = $1 AND user_id = $2`, [convId, userId])).rowCount;
    if (!own) throw Errors.notFound('Conversa não encontrada.');
    const rows = (await pool.query<MsgRow>(`SELECT role, payload FROM ai_messages WHERE conversation_id = $1 ORDER BY seq`, [convId])).rows;
    for (const r of rows) history.push({ role: r.role, content: r.payload as Anthropic.Beta.BetaContentBlockParam[] } as Anthropic.Beta.BetaMessageParam);
  } else {
    convId = (await pool.query<{ id: string }>(`INSERT INTO ai_conversations (user_id, title) VALUES ($1, $2) RETURNING id`, [userId, masked.slice(0, 80)])).rows[0]!.id;
  }
  const today = todaySP();
  const userContent: Anthropic.Beta.BetaContentBlockParam[] = [{ type: 'text', text: `[Hoje é ${today}; ontem foi ${addDays(today, -1)}.]\n${masked}` }];
  const save = async (role: 'user' | 'assistant', content: string, payload: unknown, visible: boolean, extra: { model?: string; tin?: number; tout?: number } = {}) =>
    pool.query(`INSERT INTO ai_messages (conversation_id, role, content, payload, visible, model, tokens_in, tokens_out) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [convId, role, content, JSON.stringify(payload), visible, extra.model ?? null, extra.tin ?? null, extra.tout ?? null]);
  await save('user', masked, userContent, true);
  const messages: Anthropic.Beta.BetaMessageParam[] = [...history, { role: 'user', content: userContent }];

  const client = clientFactory(apiKey);
  let tin = 0; let tout = 0; let answer = ''; let model: string = cfg.model;
  for (let round = 0; ; round++) {
    let res: Anthropic.Beta.BetaMessage;
    try {
      res = await client.beta.messages.create({
        model: cfg.model,
        max_tokens: 16000,
        system: SYSTEM,
        tools: toolList(),
        messages,
        output_config: { effort: 'medium' },
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });
    } catch (e) {
      throw providerError(e);
    }
    tin += res.usage?.input_tokens ?? 0; tout += res.usage?.output_tokens ?? 0; model = res.model ?? model;
    if (res.stop_reason === 'tool_use' && round < MAX_TOOL_ROUNDS) {
      messages.push({ role: 'assistant', content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
      await save('assistant', '', res.content, false);
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const b of res.content) {
        if (b.type !== 'tool_use') continue;
        const r = await runTool(convId!, userId, b.name, b.input);
        results.push({ type: 'tool_result', tool_use_id: b.id, content: r.content, ...(r.isError ? { is_error: true } : {}) });
      }
      messages.push({ role: 'user', content: results });
      await save('user', '', results, false);
      continue;
    }
    if (res.stop_reason === 'tool_use') {
      // limite de rodadas: não executa mais nada e encerra com o que houver
      answer = textOf(res.content) || 'A pergunta exigiu consultas demais. Tente dividi-la em perguntas menores.';
      // não grava tool_use sem resposta (a próxima rodada da conversa quebraria)
      await save('assistant', answer, [{ type: 'text', text: answer }], true, { model, tin, tout });
      break;
    }
    if (res.stop_reason === 'refusal') answer = 'O provedor recusou responder a esta pergunta. Reformule ou consulte a tela correspondente do sistema.';
    else answer = textOf(res.content) || 'Sem resposta do assistente.';
    await save('assistant', answer, res.content, true, { model, tin, tout });
    break;
  }
  return { conversationId: convId, answer, model, tokens: { input: tin, output: tout } };
}

function providerError(e: unknown) {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return Errors.businessRule('A Anthropic recusou a chave cadastrada. Confira a chave em "Configurar".');
  if (e instanceof Anthropic.RateLimitError) return Errors.businessRule('Limite de uso da conta Anthropic atingido. Tente em alguns minutos.');
  if (e instanceof Anthropic.BadRequestError) return Errors.businessRule(`A Anthropic rejeitou o pedido: ${e.message}`.slice(0, 400));
  if (e instanceof Anthropic.APIConnectionError) return Errors.businessRule('Não foi possível conectar à Anthropic. Verifique a internet do servidor.');
  if (e instanceof Anthropic.APIError) return Errors.businessRule(`Erro do provedor (${e.status ?? '?'}). Tente novamente.`);
  return e instanceof Error ? e : new Error('Falha ao consultar o assistente.');
}
