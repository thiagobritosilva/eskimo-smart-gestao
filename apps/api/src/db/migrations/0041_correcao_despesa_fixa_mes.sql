-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0041: correção do valor de um mês de despesa fixa
-- Ex.: VR/VT passou a variar pela escala de cada funcionário, mas a conta do mês já tinha sido gerada
-- com o valor fixo antigo. A correção cancela a conta em aberto (com motivo) e lança outra com o valor certo;
-- nada é apagado e cada correção fica registrada (imutável).
-- =====================================================================
CREATE TABLE recurring_expense_corrections (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recurring_id  uuid NOT NULL REFERENCES recurring_expenses(id) ON DELETE RESTRICT,
  month         date NOT NULL CHECK (extract(day FROM month) = 1),
  old_title_id  uuid NOT NULL REFERENCES financial_titles(id) ON DELETE RESTRICT,
  new_title_id  uuid NOT NULL UNIQUE REFERENCES financial_titles(id) ON DELETE RESTRICT,
  old_amount    numeric(14,2) NOT NULL,
  amount        numeric(14,2) NOT NULL CHECK (amount > 0),
  reason        text NOT NULL CHECK (length(trim(reason)) >= 3),
  created_by    uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (recurring_id, month) REFERENCES recurring_expense_runs(recurring_id, month) ON DELETE RESTRICT
);
CREATE INDEX recurring_expense_corrections_month_idx ON recurring_expense_corrections (recurring_id, month, created_at DESC);
CREATE TRIGGER recurring_expense_corrections_immutable BEFORE UPDATE OR DELETE ON recurring_expense_corrections
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
