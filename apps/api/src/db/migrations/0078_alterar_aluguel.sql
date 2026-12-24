-- Alterar aluguel de carrinho: o aluguel continua imutável. A alteração cancela a reserva (com motivo) e lança uma nova,
-- ligada à original por replaces_id — histórico completo do que o cliente pediu e do que mudou.
ALTER TABLE cart_rentals ADD COLUMN replaces_id uuid REFERENCES cart_rentals(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX cart_rentals_replaces_uq ON cart_rentals (replaces_id) WHERE replaces_id IS NOT NULL;
