-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0086: fechamento de caixa revisado depois de uma correção
-- O fechamento original (esperado/contado/diferença da hora) nunca muda. O relatório passa a mostrar também o
-- esperado e a diferença REVISADOS, somando as correções lançadas depois na mesma sessão (ex.: venda registrada em
-- dinheiro e paga no cartão; Pix de aluguel lançado na gaveta por engano).
-- 1) A contagem pode ser corrigida mais de uma vez (cada correção fica registrada; vale a última).
-- 2) cash_session_receipt_moves: recebimento em Pix/cartão que entrou na gaveta por engano e foi movido para a conta
--    certa (imutável, com motivo).
-- =====================================================================
ALTER TABLE cash_session_recounts DROP CONSTRAINT IF EXISTS cash_session_recounts_session_id_key;
CREATE INDEX IF NOT EXISTS cash_session_recounts_session ON cash_session_recounts (session_id, created_at);

CREATE TABLE IF NOT EXISTS cash_session_receipt_moves (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id          uuid NOT NULL REFERENCES cash_sessions(id) ON DELETE RESTRICT,
  transaction_id      uuid NOT NULL UNIQUE REFERENCES financial_transactions(id) ON DELETE RESTRICT,
  new_transaction_id  uuid NOT NULL REFERENCES financial_transactions(id) ON DELETE RESTRICT,
  to_account_id       uuid NOT NULL REFERENCES financial_accounts(id) ON DELETE RESTRICT,
  amount              numeric(14,2) NOT NULL CHECK (amount > 0),
  reason              text NOT NULL CHECK (length(trim(reason)) >= 5),
  created_by          uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cash_session_receipt_moves_session ON cash_session_receipt_moves (session_id);
DROP TRIGGER IF EXISTS cash_session_receipt_moves_immutable ON cash_session_receipt_moves;
CREATE TRIGGER cash_session_receipt_moves_immutable BEFORE UPDATE OR DELETE ON cash_session_receipt_moves FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
