-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0073: aluguel de carrinho pelo caixa (PDV)
-- O caixa pode alugar um carrinho junto com a venda dos produtos. O termo de locação sai preenchido com os dados do
-- locatário; o endereço fica gravado no próprio aluguel (a venda do caixa não tem cadastro de cliente).
-- A coluna entra na imutabilidade do aluguel (a trava compara todas as colunas fora das de devolução/cancelamento).
-- =====================================================================
ALTER TABLE cart_rentals ADD COLUMN IF NOT EXISTS renter_address text CHECK (renter_address IS NULL OR length(renter_address) <= 300);
