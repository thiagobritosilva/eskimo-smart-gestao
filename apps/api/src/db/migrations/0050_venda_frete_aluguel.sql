-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0050: frete e aluguel de carrinho na venda a cliente
--   * frete: integra a NF-e (valor do frete) e o total da venda;
--   * aluguel de carrinho: locação de bem móvel — não é venda de mercadoria (fora da NF-e); vira uma reserva do carrinho
--     (agenda/disponibilidade) e uma conta a receber própria ("Aluguel de carrinhos"), ligadas à venda.
-- =====================================================================
ALTER TABLE sales ADD COLUMN freight_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (freight_amount >= 0);
ALTER TABLE cart_rentals ADD COLUMN sale_id uuid REFERENCES sales(id) ON DELETE RESTRICT;
CREATE INDEX cart_rentals_sale_idx ON cart_rentals (sale_id) WHERE sale_id IS NOT NULL;
