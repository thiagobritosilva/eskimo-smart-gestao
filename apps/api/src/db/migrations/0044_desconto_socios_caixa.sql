-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0044: "Desconto sócios" no caixa
-- O sócio (Proprietário) digita a própria senha no caixa aberto; o sistema emite uma autorização de uso único
-- (15 minutos, só para aquele caixa) e a venda sai com os itens a preço de custo (desconto por item).
-- =====================================================================
CREATE TABLE pos_owner_authorizations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  terminal_id   uuid NOT NULL REFERENCES pos_terminals(id) ON DELETE RESTRICT,
  session_id    uuid NOT NULL REFERENCES cash_sessions(id) ON DELETE RESTRICT,
  owner_id      uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  requested_by  uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  used_sale_id  uuid UNIQUE REFERENCES sales(id) ON DELETE RESTRICT,
  used_at       timestamptz,
  ip            text
);
CREATE TRIGGER pos_owner_authorizations_no_delete BEFORE DELETE ON pos_owner_authorizations FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
-- só o registro de uso pode ser preenchido (uma vez)
CREATE OR REPLACE FUNCTION pos_owner_authorizations_guard() RETURNS trigger AS $$
BEGIN
  IF OLD.used_sale_id IS NOT NULL OR NEW.id <> OLD.id OR NEW.terminal_id <> OLD.terminal_id OR NEW.session_id <> OLD.session_id
     OR NEW.owner_id <> OLD.owner_id OR NEW.requested_by <> OLD.requested_by OR NEW.created_at <> OLD.created_at OR NEW.expires_at <> OLD.expires_at THEN
    RAISE EXCEPTION 'Autorização de desconto sócios é imutável (só o uso é registrado, uma vez).';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER pos_owner_authorizations_guard BEFORE UPDATE ON pos_owner_authorizations FOR EACH ROW EXECUTE FUNCTION pos_owner_authorizations_guard();

ALTER TABLE sales ADD COLUMN owner_discount_by uuid REFERENCES users(id) ON DELETE RESTRICT;
