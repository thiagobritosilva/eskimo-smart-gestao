-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0045: "Desconto sócios" também para retirada de degustação
-- No caixa, com a senha do sócio, os itens bipados podem sair como DEGUSTAÇÃO para clientes (baixa a preço de custo,
-- sem pagamento e sem nota), além da venda a preço de custo. A autorização registra a baixa em que foi usada.
-- =====================================================================
ALTER TABLE pos_owner_authorizations ADD COLUMN used_cost_out_id uuid UNIQUE REFERENCES cost_outs(id) ON DELETE RESTRICT;
ALTER TABLE pos_owner_authorizations ADD CONSTRAINT pos_owner_authorizations_um_uso CHECK (used_sale_id IS NULL OR used_cost_out_id IS NULL);

CREATE OR REPLACE FUNCTION pos_owner_authorizations_guard() RETURNS trigger AS $$
BEGIN
  IF OLD.used_sale_id IS NOT NULL OR OLD.used_cost_out_id IS NOT NULL OR NEW.id <> OLD.id OR NEW.terminal_id <> OLD.terminal_id
     OR NEW.session_id <> OLD.session_id OR NEW.owner_id <> OLD.owner_id OR NEW.requested_by <> OLD.requested_by
     OR NEW.created_at <> OLD.created_at OR NEW.expires_at <> OLD.expires_at THEN
    RAISE EXCEPTION 'Autorização de desconto sócios é imutável (só o uso é registrado, uma vez).';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
