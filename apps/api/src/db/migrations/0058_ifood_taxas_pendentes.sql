-- Pedido iFood lançado pelo caixa sem os percentuais do contrato configurados: não bloqueia mais o caixa.
-- O pedido entra (estoque baixado, relatório do turno) com as taxas "pendentes" (zero) até a gerência configurar/ajustar.
ALTER TABLE ifood_orders DROP CONSTRAINT IF EXISTS ifood_orders_fees_source_check;
ALTER TABLE ifood_orders ADD CONSTRAINT ifood_orders_fees_source_check CHECK (fees_source IN ('percentual', 'informado', 'pendente'));
