-- Correção da contagem de um fechamento de caixa (ex.: o operador não contou o troco da abertura).
-- Somente Proprietário, com motivo; uma por sessão. O fechamento original não é alterado: a correção lança um ajuste
-- de caixa (sobra/quebra) pela diferença entre a nova contagem e a informada, e fica registrada aqui (imutável).
CREATE TABLE cash_session_recounts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id       uuid NOT NULL UNIQUE REFERENCES cash_sessions(id) ON DELETE RESTRICT,
  previous_counted numeric(14,2) NOT NULL,
  new_counted      numeric(14,2) NOT NULL CHECK (new_counted >= 0),
  adjustment       numeric(14,2) NOT NULL CHECK (adjustment <> 0),
  reason           text NOT NULL CHECK (length(trim(reason)) >= 10),
  transaction_id   uuid NOT NULL REFERENCES financial_transactions(id) ON DELETE RESTRICT,
  created_by       uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER cash_session_recounts_immutable BEFORE UPDATE OR DELETE ON cash_session_recounts FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
