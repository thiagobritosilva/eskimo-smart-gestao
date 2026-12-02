-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0052: fechamento de caixa com conferência automática
-- O sistema preenche os totais do turno por forma de pagamento (o caixa não altera, só confere).
-- Se algo não bate, o caixa deixa um comentário na forma de pagamento (esta tabela) ou na venda (sale_notes);
-- os proprietários/financeiro corrigem e registram a resolução. Comentário é imutável; só a resolução (uma vez).
-- =====================================================================
CREATE TABLE cash_session_method_notes (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id     uuid NOT NULL REFERENCES cash_sessions(id) ON DELETE RESTRICT,
  method_code    text NOT NULL CHECK (method_code ~ '^[a-z_]+$'),   -- forma de pagamento ou 'ifood'
  method_name    text NOT NULL,
  system_amount  numeric(14,2) NOT NULL,                             -- valor que o sistema mostrou ao caixa
  system_count   integer NOT NULL DEFAULT 0,
  note           text NOT NULL CHECK (length(trim(note)) >= 3),
  created_by     uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at     timestamptz NOT NULL DEFAULT now(),
  resolved_at    timestamptz,
  resolved_by    uuid REFERENCES users(id) ON DELETE RESTRICT,
  resolution     text,
  CHECK ((resolved_at IS NULL) = (resolution IS NULL))
);
CREATE INDEX cash_session_method_notes_session_idx ON cash_session_method_notes (session_id);
CREATE INDEX cash_session_method_notes_open_idx ON cash_session_method_notes (created_at) WHERE resolved_at IS NULL;
CREATE OR REPLACE FUNCTION cash_session_method_notes_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Comentário não pode ser apagado.' USING ERRCODE = 'P0001'; END IF;
  IF OLD.resolved_at IS NOT NULL
     OR (to_jsonb(NEW) - ARRAY['resolved_at', 'resolved_by', 'resolution']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['resolved_at', 'resolved_by', 'resolution']) THEN
    RAISE EXCEPTION 'Comentário é imutável; apenas a resolução (uma vez) é registrada.' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cash_session_method_notes_guard BEFORE UPDATE OR DELETE ON cash_session_method_notes FOR EACH ROW EXECUTE FUNCTION cash_session_method_notes_guard();
