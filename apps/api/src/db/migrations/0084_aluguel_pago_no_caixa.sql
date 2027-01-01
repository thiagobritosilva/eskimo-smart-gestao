-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0084: quanto do aluguel de carrinho o cliente pagou no caixa (e em que forma)
-- No caixa o aluguel é pago junto com os produtos, na hora. Em débito/crédito/Pix a conta a receber do aluguel fica em aberto
-- como REPASSE da operadora (igual às vendas em cartão), mas o CLIENTE já pagou: estas colunas registram isso para o pedido
-- impresso e as telas. Só adiciona colunas (aluguéis antigos: calculado pela observação da conta); nada é alterado.
-- =====================================================================
ALTER TABLE cart_rentals ADD COLUMN IF NOT EXISTS paid_at_pos numeric(14,2);
ALTER TABLE cart_rentals ADD COLUMN IF NOT EXISTS paid_at_pos_method text REFERENCES payment_methods(code);
