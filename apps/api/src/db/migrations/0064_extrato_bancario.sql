-- Extrato bancário importado (Bradesco .XMLS / OFX).
-- As linhas do extrato são a "fotografia" do banco: imutáveis e sem duplicidade (chave por conta).
-- O vínculo da linha com o financeiro fica em tabela própria (lançada, baixa de conta, transferência
-- ou apenas conferida com um movimento que já existia) — assim nada é contado duas vezes.

CREATE TABLE bank_statement_imports (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES financial_accounts(id) ON DELETE RESTRICT,
  bank             text NOT NULL,
  bank_ref         text,                       -- agência/conta lida do arquivo
  file_name        text,
  file_sha256      text NOT NULL,
  period_from      date,
  period_to        date,
  closing_balance  numeric(14,2),              -- saldo final informado pelo banco
  lines_total      int NOT NULL,
  imported_by      uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  imported_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bank_statement_imports_account_idx ON bank_statement_imports (account_id, imported_at);
CREATE TRIGGER bank_statement_imports_immutable BEFORE UPDATE OR DELETE ON bank_statement_imports
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE bank_statement_lines (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     uuid NOT NULL REFERENCES financial_accounts(id) ON DELETE RESTRICT,
  import_id      uuid NOT NULL REFERENCES bank_statement_imports(id) ON DELETE RESTRICT,
  line_key       text NOT NULL,
  posted_on      date NOT NULL,                -- data do lançamento no banco
  event_on       date NOT NULL,                -- data da operação (ex.: Pix de sábado lançado na segunda)
  kind           text NOT NULL,                -- ex.: PIX RECEBIDO, PIX ENVIADO, TARIFA...
  counterparty   text,                         -- remetente/destinatário
  detail         text NOT NULL,                -- texto completo do banco
  doc            text,
  direction      text NOT NULL CHECK (direction IN ('entrada', 'saida')),
  amount         numeric(14,2) NOT NULL CHECK (amount > 0),
  balance_after  numeric(14,2),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, line_key)
);
CREATE INDEX bank_statement_lines_period_idx ON bank_statement_lines (account_id, posted_on);
CREATE TRIGGER bank_statement_lines_immutable BEFORE UPDATE OR DELETE ON bank_statement_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Vínculo linha do extrato ↔ movimento do financeiro. Um movimento só pode servir a uma linha.
-- Vale o vínculo cujo movimento não foi estornado; desfazer = estornar o movimento (lançado/baixa/
-- transferência) ou desvincular a conferência (com auditoria).
CREATE TABLE bank_line_links (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  line_id         uuid NOT NULL REFERENCES bank_statement_lines(id) ON DELETE RESTRICT,
  transaction_id  uuid NOT NULL UNIQUE REFERENCES financial_transactions(id) ON DELETE RESTRICT,
  how             text NOT NULL CHECK (how IN ('conferido', 'lancado', 'baixa', 'transferencia')),
  linked_by       uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  linked_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bank_line_links_line_idx ON bank_line_links (line_id);

-- Regras por remetente/destinatário: em qual grupo do filtro entra e a categoria sugerida.
CREATE TABLE bank_counterparty_rules (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match        text NOT NULL UNIQUE,           -- início do nome, normalizado (maiúsculas, sem acento)
  group_code   text NOT NULL CHECK (group_code IN (
                 'maquininha', 'ifood', 'pix_cliente', 'transferencia_propria', 'rendimento', 'outras_entradas',
                 'aluguel', 'folha', 'fornecedor', 'contas_consumo', 'impostos', 'boleto', 'tarifa', 'outras_saidas')),
  label        text,                           -- ex.: "Cielo", "Aluguel da loja"
  category_id  uuid REFERENCES financial_categories(id) ON DELETE RESTRICT,
  updated_by   uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
