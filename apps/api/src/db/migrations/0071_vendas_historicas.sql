-- Vendas HISTÓRICAS importadas das NFC-e (ex.: o mês já fechado que foi mandado ao contador).
-- Servem para os relatórios e a análise de vendas (produtos, dias, horários, lucro por produto), mas:
--  * NÃO baixam estoque: o saldo atual já foi conferido pela contagem dos freezers depois dessas vendas
--    (baixar agora tiraria do estoque uma mercadoria que já saiu e já foi descontada na contagem);
--  * NÃO geram contas a receber na consolidação diária: o dinheiro dessas vendas já entrou (extrato, maquininhas)
--    e o faturamento do período já está no Financeiro pelo relatório do caixa.
ALTER TABLE sales ADD COLUMN historical boolean NOT NULL DEFAULT false;
CREATE INDEX sales_sold_at_status_idx ON sales (status, sold_at);
