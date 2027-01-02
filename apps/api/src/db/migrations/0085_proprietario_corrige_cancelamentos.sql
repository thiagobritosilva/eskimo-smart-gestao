-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0085: o Proprietário corrige lançamentos que antes ficavam travados
-- 1) Venda do caixa em cartão/Pix já consolidada em Contas a receber: o cancelamento lança uma conta a PAGAR de
--    devolução ao cliente (grupo "Deduções" do DRE), a abater do repasse da operadora. Nada é apagado.
-- 2) Devolução de carrinho registrada por engano: o Proprietário desfaz a devolução (ou cancela o aluguel devolvido).
--    Os dados da devolução desfeita ficam guardados em cart_rental_return_undos (imutável); o banco só aceita limpar a
--    devolução de um aluguel se esse registro tiver sido gravado na mesma transação.
-- =====================================================================
INSERT INTO financial_categories (kind, name, dre_group)
SELECT 'despesa', 'Devoluções e cancelamentos de vendas', 'deducoes'
WHERE NOT EXISTS (SELECT 1 FROM financial_categories WHERE kind = 'despesa' AND lower(name) = lower('Devoluções e cancelamentos de vendas'));

CREATE TABLE IF NOT EXISTS cart_rental_return_undos (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rental_id     uuid NOT NULL REFERENCES cart_rentals(id) ON DELETE RESTRICT,
  returned_on   date NOT NULL,
  return_notes  text,
  returned_by   uuid REFERENCES users(id) ON DELETE RESTRICT,
  returned_at   timestamptz,
  reason        text NOT NULL CHECK (length(trim(reason)) >= 5),
  undone_by     uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  undone_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cart_rental_return_undos_rental ON cart_rental_return_undos (rental_id);
DROP TRIGGER IF EXISTS cart_rental_return_undos_immutable ON cart_rental_return_undos;
CREATE TRIGGER cart_rental_return_undos_immutable BEFORE UPDATE OR DELETE ON cart_rental_return_undos FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE OR REPLACE FUNCTION cart_rentals_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  k text[] := ARRAY['returned_on', 'return_notes', 'returned_by', 'returned_at', 'cancelled_at', 'cancelled_by', 'cancel_reason'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Aluguel de carrinho não pode ser apagado.' USING ERRCODE = 'P0001';
  END IF;
  -- desfazer devolução (Proprietário): só volta a "em aberto" se a devolução anterior foi guardada nesta transação
  -- (ou, no mesmo comando, desfaz e cancela: aluguel devolvido cancelado pelo Proprietário)
  IF OLD.returned_on IS NOT NULL AND OLD.cancelled_at IS NULL AND NEW.returned_on IS NULL
     AND (NEW.cancelled_at IS NULL OR (NEW.cancelled_by IS NOT NULL AND NEW.cancel_reason IS NOT NULL))
     AND NEW.return_notes IS NULL AND NEW.returned_by IS NULL AND NEW.returned_at IS NULL
     AND (to_jsonb(NEW) - k) IS NOT DISTINCT FROM (to_jsonb(OLD) - k)
     AND EXISTS (SELECT 1 FROM cart_rental_return_undos u WHERE u.rental_id = OLD.id AND u.returned_on = OLD.returned_on AND u.undone_at = now()) THEN
    RETURN NEW;
  END IF;
  IF OLD.returned_on IS NOT NULL OR OLD.cancelled_at IS NOT NULL
     OR (to_jsonb(NEW) - k) IS DISTINCT FROM (to_jsonb(OLD) - k)
     OR (NEW.returned_on IS NOT NULL AND NEW.cancelled_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Aluguel de carrinho é imutável; só a devolução ou o cancelamento da reserva podem ser registrados.' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
