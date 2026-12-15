-- Sócio que recebe vendas da empresa em conta pessoal (maquininha no nome dele) e repassa para a conta da empresa.
-- Com a marcação, o Pix desse sócio para a empresa é classificado no extrato como VENDAS (repasse da maquininha),
-- não como aporte. Pagamentos da empresa ao sócio continuam como "Sócios".
ALTER TABLE partners ADD COLUMN receives_company_sales boolean NOT NULL DEFAULT false;
