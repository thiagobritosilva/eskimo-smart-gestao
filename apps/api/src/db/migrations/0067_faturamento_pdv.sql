-- Faturamento diário do caixa (relatório do PDV, ex.: "fat028" — quantidade de vendas e valor total por dia e por caixa).
-- Serve para a análise de entradas e saídas da operação quando o extrato do banco não cobre o período
-- (ex.: dias entre a posse da empresa e o primeiro extrato disponível) e para comparar o vendido com o que entrou.
-- Importações e linhas são imutáveis; reimportar um dia com valor diferente cria uma nova importação e
-- vale a mais recente (o histórico das anteriores permanece).
CREATE TABLE pdv_revenue_imports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_name    text,
  file_hash    text NOT NULL UNIQUE,
  period_from  date NOT NULL,
  period_to    date NOT NULL CHECK (period_to >= period_from),
  days         int NOT NULL CHECK (days > 0),
  sales_count  int NOT NULL CHECK (sales_count >= 0),
  total        numeric(14,2) NOT NULL CHECK (total >= 0),
  imported_by  uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  imported_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE pdv_revenue_days (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id      uuid NOT NULL REFERENCES pdv_revenue_imports(id) ON DELETE RESTRICT,
  register_code  text NOT NULL,
  register_name  text NOT NULL,
  sale_date      date NOT NULL,
  sales_count    int NOT NULL CHECK (sales_count >= 0),
  amount         numeric(14,2) NOT NULL CHECK (amount >= 0),
  UNIQUE (import_id, register_code, sale_date)
);
CREATE INDEX pdv_revenue_days_date_idx ON pdv_revenue_days (sale_date, register_code);
CREATE TRIGGER pdv_revenue_imports_immutable BEFORE UPDATE OR DELETE ON pdv_revenue_imports
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER pdv_revenue_days_immutable BEFORE UPDATE OR DELETE ON pdv_revenue_days
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
