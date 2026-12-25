-- Tokens de API para LEITURA externa (só GET). O valor do token nunca é guardado: só o hash SHA-256 e um prefixo para identificar.
-- escopo 'proprietario' = lê o que o proprietário que criou lê; 'limitado' = só as permissões de leitura escolhidas.
CREATE TABLE api_tokens (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  scope          text NOT NULL CHECK (scope IN ('proprietario', 'limitado')),
  permissions    text[] NOT NULL DEFAULT '{}',
  token_hash     bytea NOT NULL UNIQUE,
  token_prefix   text NOT NULL,
  created_by     uuid NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz,
  last_used_at   timestamptz,
  last_used_ip   text,
  use_count      bigint NOT NULL DEFAULT 0,
  revoked_at     timestamptz,
  revoked_by     uuid REFERENCES users(id),
  revoke_reason  text,
  CHECK (scope = 'proprietario' OR cardinality(permissions) > 0),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE INDEX api_tokens_active_idx ON api_tokens (created_at DESC) WHERE revoked_at IS NULL;
