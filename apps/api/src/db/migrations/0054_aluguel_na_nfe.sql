-- Aluguel de carrinho cobrado DENTRO da NF-e como "outras despesas acessórias" (vOutro), quando o carrinho é cedido
-- para comercialização dos produtos vendidos (LC 87/96, art. 13, § 1º, II, "a"). O valor fica em sales.other_amount e entra
-- na conta a receber da venda; a reserva do carrinho continua em cart_rentals, sem título próprio.
ALTER TABLE cart_rentals ADD COLUMN billed_in_sale boolean NOT NULL DEFAULT false;
ALTER TABLE cart_rentals ADD CONSTRAINT cart_rentals_billed_in_sale_ck CHECK (NOT billed_in_sale OR (sale_id IS NOT NULL AND title_id IS NULL));
