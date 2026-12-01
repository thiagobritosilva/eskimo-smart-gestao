-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0040: baixa de produtos a preço de custo (somente Proprietários)
--   * retirada/consumo dos sócios (sai do estoque ao custo; não é venda nem despesa: fica fora do resultado);
--   * brinde, degustação ou doação (sai ao custo como despesa comercial no DRE);
--   * venda a preço de custo (venda comum ao custo médio: recebimento no financeiro e NFC-e).
-- Correção = estorno/cancelamento com motivo; o registro é imutável.
-- =====================================================================
ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_movement_type_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_movement_type_check CHECK (movement_type IN (
  'entrada_inicial', 'entrada_compra', 'saida_venda', 'transferencia',
  'perda', 'avaria', 'vencido', 'devolucao_cliente', 'devolucao_fornecedor',
  'ajuste_inventario', 'estorno', 'retirada_socio', 'brinde'));

ALTER TABLE pdv_connectors DROP CONSTRAINT IF EXISTS pdv_connectors_mode_check;
ALTER TABLE pdv_connectors ADD CONSTRAINT pdv_connectors_mode_check CHECK (mode IN ('arquivo_nfce', 'api', 'webhook', 'caixa', 'pedidos', 'atacado', 'custo'));
INSERT INTO pdv_connectors (provider, mode, name, is_enabled, stock_mode)
SELECT 'eskimo', 'custo', 'Vendas a preço de custo', false, 'baixar' -- ativado na primeira venda a custo
WHERE NOT EXISTS (SELECT 1 FROM pdv_connectors WHERE provider = 'eskimo' AND mode = 'custo');
CREATE SEQUENCE IF NOT EXISTS cost_sale_number_seq;

CREATE TABLE cost_outs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number           bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  kind             text NOT NULL CHECK (kind IN ('retirada_socio', 'brinde', 'venda_custo')),
  purpose          text CHECK (purpose IS NULL OR purpose IN ('brinde', 'degustacao', 'doacao')),
  beneficiary      text,
  location_id      uuid NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  total_cost       numeric(14,2) NOT NULL CHECK (total_cost >= 0),
  movement_id      uuid REFERENCES stock_movements(id) ON DELETE RESTRICT,
  sale_id          uuid UNIQUE REFERENCES sales(id) ON DELETE RESTRICT,
  notes            text,
  idempotency_key  text NOT NULL UNIQUE,
  created_by       uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'brinde') = (purpose IS NOT NULL)),
  CHECK ((kind = 'venda_custo') = (sale_id IS NOT NULL)),
  CHECK (kind = 'venda_custo' OR movement_id IS NOT NULL)
);
CREATE INDEX cost_outs_created_idx ON cost_outs (created_at DESC);
CREATE TRIGGER cost_outs_immutable BEFORE UPDATE OR DELETE ON cost_outs FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
