-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0049: alterar venda a cliente
-- Alterar = cancelar a venda original (com motivo) e lançar a venda corrigida, numa única operação; a nova venda guarda
-- qual venda ela substitui (histórico preservado; estoque, recebíveis e NF-e acompanham).
-- =====================================================================
ALTER TABLE sales ADD COLUMN replaces_sale_id uuid UNIQUE REFERENCES sales(id) ON DELETE RESTRICT;
