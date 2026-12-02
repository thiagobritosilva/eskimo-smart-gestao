-- Condição de pagamento gravada na venda a cliente: permite boleto/prazo vencendo no próprio dia
-- (antes "a prazo" era deduzido de vencimento > data da venda). Vendas antigas ficam NULL e seguem a regra antiga.
ALTER TABLE sales ADD COLUMN payment_term text CHECK (payment_term IN ('avista', 'prazo'));
