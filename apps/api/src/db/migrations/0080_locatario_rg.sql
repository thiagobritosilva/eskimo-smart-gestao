-- Locatário pessoa física pode se identificar pelo RG (no lugar do CPF) no aluguel avulso e no caixa.
-- O RG não substitui o CPF/CNPJ na NF-e (destinatário). Guardado como digitado (normalizado: maiúsculas, sem espaços extras).
ALTER TABLE cart_rentals ADD COLUMN renter_rg text CHECK (renter_rg IS NULL OR length(renter_rg) BETWEEN 3 AND 20);
ALTER TABLE ext_clients ADD COLUMN rg text CHECK (rg IS NULL OR length(rg) BETWEEN 3 AND 20);
