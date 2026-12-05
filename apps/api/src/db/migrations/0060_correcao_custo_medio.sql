-- Correção do custo médio pelo Proprietário (ex.: entrada de XML com custo da caixa lançado como unidade).
-- O histórico de custo continua imutável: a correção é um NOVO registro, sem movimento de estoque, com motivo e autor.
ALTER TABLE product_cost_history ADD COLUMN reason text;
ALTER TABLE product_cost_history ADD COLUMN changed_by uuid REFERENCES users(id) ON DELETE RESTRICT;
ALTER TABLE product_cost_history ADD CONSTRAINT product_cost_history_manual_ck
  CHECK (movement_id IS NOT NULL OR (reason IS NOT NULL AND length(btrim(reason)) >= 10 AND changed_by IS NOT NULL));
