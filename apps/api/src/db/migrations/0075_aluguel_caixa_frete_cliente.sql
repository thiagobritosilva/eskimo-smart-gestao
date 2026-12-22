-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0075: aluguel de carrinho no caixa — frete, cliente e pagamento único
-- * frete (entrega/retirada do carrinho pela loja): cobrado junto com a locação, fora da NFC-e (a NFC-e não admite
--   frete cobrado do consumidor), na mesma conta a receber do aluguel; "delivered" diz se a loja entrega o carrinho;
-- * client_id: o locatário é cadastrado automaticamente em Clientes (pelo CPF/CNPJ) e fica ligado ao aluguel.
-- Colunas novas entram na imutabilidade do aluguel (a trava compara todas as colunas fora das de devolução/cancelamento).
-- =====================================================================
ALTER TABLE cart_rentals ADD COLUMN IF NOT EXISTS freight_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (freight_amount >= 0);
ALTER TABLE cart_rentals ADD COLUMN IF NOT EXISTS delivered boolean NOT NULL DEFAULT false;
ALTER TABLE cart_rentals ADD COLUMN IF NOT EXISTS client_id uuid REFERENCES ext_clients(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS cart_rentals_client_idx ON cart_rentals (client_id) WHERE client_id IS NOT NULL;
