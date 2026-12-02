-- Pedido (pré-venda): data prevista de pagamento. O valor dos pedidos abertos entra no Financeiro como PREVISÃO de entrada
-- (fluxo de caixa previsto e painel em Contas a receber) — não é título, não é receita na DRE e não pode ser recebido:
-- o recebimento acontece quando o pedido passa no caixa (venda + NFC-e).
ALTER TABLE pos_orders ADD COLUMN expected_payment_date date;
