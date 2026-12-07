-- Troca de produto no caixa depois do pagamento: o cliente devolve itens de uma venda já feita e leva outros.
-- A venda original NÃO é alterada (histórico imutável). A troca registra:
--   * a devolução dos itens (entrada de estoque "devolução de cliente"), pelo preço pago na venda original;
--   * uma NOVA venda com os itens levados, paga com o "crédito de troca" (valor devolvido) + diferença, se houver.
-- "Crédito de troca" é forma de pagamento interna: não é dinheiro nem recebível (não entra na gaveta nem na consolidação).
INSERT INTO payment_methods (code, name, fee_percent, settlement_days, is_active, sort_order)
SELECT 'troca', 'Crédito de troca', 0, 0, false, 99
WHERE NOT EXISTS (SELECT 1 FROM payment_methods WHERE code = 'troca');

CREATE SEQUENCE pos_exchange_number_seq;
CREATE TABLE pos_exchanges (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number             bigint NOT NULL UNIQUE DEFAULT nextval('pos_exchange_number_seq'),
  original_sale_id   uuid NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  new_sale_id        uuid NOT NULL UNIQUE REFERENCES sales(id) ON DELETE RESTRICT,
  credit_amount      numeric(14,2) NOT NULL CHECK (credit_amount > 0),
  return_movement_id uuid NOT NULL UNIQUE REFERENCES stock_movements(id) ON DELETE RESTRICT,
  reason             text NOT NULL CHECK (length(btrim(reason)) >= 3),
  created_by         uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pos_exchanges_original_idx ON pos_exchanges (original_sale_id);
CREATE TRIGGER pos_exchanges_immutable BEFORE UPDATE OR DELETE ON pos_exchanges FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE pos_exchange_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  exchange_id  uuid NOT NULL REFERENCES pos_exchanges(id) ON DELETE RESTRICT,
  product_id   uuid NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  quantity     numeric(14,3) NOT NULL CHECK (quantity > 0),
  unit_price   numeric(14,4) NOT NULL CHECK (unit_price >= 0),  -- preço líquido pago na venda original
  amount       numeric(14,2) NOT NULL CHECK (amount >= 0),
  unit_cost    numeric(14,4)                                    -- custo gravado na baixa da venda original
);
CREATE INDEX pos_exchange_items_ex_idx ON pos_exchange_items (exchange_id);
CREATE TRIGGER pos_exchange_items_immutable BEFORE UPDATE OR DELETE ON pos_exchange_items FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
