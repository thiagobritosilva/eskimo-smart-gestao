-- Conferência com o saldo real: numa data, o Proprietário informa o que existe de verdade (saldo de cada conta,
-- outros valores fora do sistema, a receber e dívidas reais). O sistema grava junto, na mesma fotografia, os números
-- que ele próprio calcula para a mesma data, e mostra a diferença "a explicar". Não altera nenhum lançamento.
CREATE TABLE finance_reality_checks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  check_date   date NOT NULL,
  snapshot     jsonb NOT NULL,
  notes        text,
  created_by   uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX finance_reality_checks_date_idx ON finance_reality_checks (check_date DESC, created_at DESC);
CREATE TRIGGER finance_reality_checks_immutable BEFORE UPDATE OR DELETE ON finance_reality_checks
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
