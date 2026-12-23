-- Fase 6 — Assistente IA (somente leitura, só Proprietários, provedor único: Anthropic/Claude).
-- Conversas, mensagens e chamadas de ferramenta são histórico imutável (não se altera nem se apaga).
-- A chave da API fica cifrada (APP_ENCRYPTION_KEY), como os tokens fiscais; nunca volta para a tela.

CREATE TABLE ai_secrets (
  key         text PRIMARY KEY CHECK (key IN ('anthropic_api_key')),
  value_enc   text NOT NULL,
  last4       text NOT NULL,
  updated_by  uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ai_conversations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  provider    text NOT NULL DEFAULT 'anthropic' CHECK (provider = 'anthropic'),
  title       text NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_conversations_user_idx ON ai_conversations (user_id, started_at DESC);
CREATE TRIGGER ai_conversations_immutable BEFORE UPDATE OR DELETE ON ai_conversations FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- content: o texto mostrado na tela (pergunta digitada / resposta final).
-- payload: blocos trocados com o provedor (inclui tool_use / tool_result), para continuar a conversa.
CREATE TABLE ai_messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq              bigint GENERATED ALWAYS AS IDENTITY,
  conversation_id  uuid NOT NULL REFERENCES ai_conversations(id) ON DELETE RESTRICT,
  role             text NOT NULL CHECK (role IN ('user', 'assistant')),
  content          text NOT NULL,
  payload          jsonb NOT NULL,
  visible          boolean NOT NULL DEFAULT true,
  model            text,
  tokens_in        integer,
  tokens_out       integer,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_messages_conv_idx ON ai_messages (conversation_id, seq);
CREATE TRIGGER ai_messages_immutable BEFORE UPDATE OR DELETE ON ai_messages FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE ai_tool_calls (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES ai_conversations(id) ON DELETE RESTRICT,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  tool_name        text NOT NULL,
  arguments        jsonb NOT NULL,
  status           text NOT NULL CHECK (status IN ('ok', 'sem_dados', 'erro')),
  result_summary   text NOT NULL,
  duration_ms      integer NOT NULL,
  occurred_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_tool_calls_conv_idx ON ai_tool_calls (conversation_id, occurred_at);
CREATE TRIGGER ai_tool_calls_immutable BEFORE UPDATE OR DELETE ON ai_tool_calls FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

INSERT INTO app_settings (key, value) VALUES
  ('ai.config', '{"enabled": false, "model": "claude-opus-5-6", "daily_limit": 40}')
ON CONFLICT (key) DO NOTHING;
