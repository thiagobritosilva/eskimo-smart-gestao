-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0074: venda do caixa sem saldo deixa o estoque negativo
-- O cliente já levou o produto; a NF-e de entrada às vezes é lançada depois. A venda do caixa baixa mesmo sem saldo
-- e o saldo SEM LOTE do local fica negativo até a entrada da nota (que o regulariza somando no mesmo saldo).
-- Saldos com lote (validade) continuam nunca negativos; reserva só existe sobre saldo positivo.
-- Todas as demais saídas (transferência, perda, ajuste, manual) continuam bloqueadas no serviço sem saldo.
-- =====================================================================
ALTER TABLE stock_balances DROP CONSTRAINT IF EXISTS stock_balances_quantity_check;
ALTER TABLE stock_balances DROP CONSTRAINT IF EXISTS stock_balances_check;
ALTER TABLE stock_balances ADD CONSTRAINT stock_balances_quantity_check CHECK (quantity >= 0 OR lot_id IS NULL);
ALTER TABLE stock_balances ADD CONSTRAINT stock_balances_check CHECK (reserved_qty >= 0 AND (reserved_qty = 0 OR reserved_qty <= quantity));
