-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0043: baixa a preço de custo unificada
-- Retirada dos sócios e brinde/degustação/doação também podem ter pagamento (no caixa aberto ou numa conta):
-- nesse caso a baixa vira uma venda ao custo (financeiro + NFC-e), mantendo o motivo. Sem pagamento, continua
-- sendo só a saída do estoque ao custo. Venda a preço de custo continua exigindo pagamento.
-- =====================================================================
ALTER TABLE cost_outs DROP CONSTRAINT cost_outs_check1;  -- (kind = 'venda_custo') = (sale_id IS NOT NULL)
ALTER TABLE cost_outs DROP CONSTRAINT cost_outs_check2;  -- kind = 'venda_custo' OR movement_id IS NOT NULL
ALTER TABLE cost_outs ADD CONSTRAINT cost_outs_venda_tem_venda CHECK (kind <> 'venda_custo' OR sale_id IS NOT NULL);
ALTER TABLE cost_outs ADD CONSTRAINT cost_outs_tem_movimento CHECK (sale_id IS NOT NULL OR movement_id IS NOT NULL);
