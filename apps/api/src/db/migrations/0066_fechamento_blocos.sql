-- Análise de entradas e saídas da OPERAÇÃO desde a data em que a empresa foi assumida (caixa 0, dívidas 0),
-- fechada em blocos (semana, quinzena ou mês). O fechamento grava uma "fotografia" imutável dos números do bloco;
-- se algo do período mudar depois (lançamento atrasado, estorno), a análise mostra a diferença em relação ao fechado.
CREATE TABLE finance_block_closures (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  granularity  text NOT NULL CHECK (granularity IN ('semana', 'quinzena', 'mes')),
  period_from  date NOT NULL,
  period_to    date NOT NULL CHECK (period_to >= period_from),
  snapshot     jsonb NOT NULL,
  notes        text,
  closed_by    uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  closed_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX finance_block_closures_period_idx ON finance_block_closures (period_from, period_to, closed_at);
CREATE TRIGGER finance_block_closures_immutable BEFORE UPDATE OR DELETE ON finance_block_closures
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
