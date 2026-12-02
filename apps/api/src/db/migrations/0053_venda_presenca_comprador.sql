-- Indicador de presença do comprador na NF-e (indPres), escolhido na venda a cliente.
-- 1 = presencial na loja; 3 = não presencial, teleatendimento (telefone/WhatsApp); 9 = não presencial, outros.
-- (5 = presencial fora do estabelecimento é para venda ambulante e exige NF de remessa referenciada — não usado.)
ALTER TABLE sales ADD COLUMN buyer_presence text CHECK (buyer_presence IN ('1', '3', '9'));
