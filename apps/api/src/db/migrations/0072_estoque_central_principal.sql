-- Estoque central volta a ser o estoque principal; freezers passam a ser só organização.
-- O "mapa do freezer" diz quais produtos (e quanto) estão guardados em cada freezer, para arrumar e repor.
-- NÃO é estoque oficial: vendas, compras, NF-e e ajustes mexem só no estoque (stock_balances).
-- A transferência do saldo dos freezers para o central é feita pelo proprietário (ação auditada, estornável),
-- que também liga a chave app_settings 'stock.central_main'.
CREATE TABLE freezer_map (
  location_id  uuid NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  product_id   uuid NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  quantity     numeric(14,3) NOT NULL CHECK (quantity >= 0),
  updated_by   uuid REFERENCES users(id) ON DELETE RESTRICT,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (location_id, product_id)
);
CREATE INDEX freezer_map_product_idx ON freezer_map (product_id);
