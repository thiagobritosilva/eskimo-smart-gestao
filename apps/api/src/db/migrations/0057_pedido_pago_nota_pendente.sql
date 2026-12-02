-- Pedido pago no caixa (venda para entrega futura): pagamento recebido e mercadoria separada na hora; a NFC-e é emitida
-- depois (na entrega), pelo botão "Emitir nota". Enquanto pendente, aparece nos avisos do Proprietário.
ALTER TABLE sales ADD COLUMN fiscal_deferred boolean NOT NULL DEFAULT false;
