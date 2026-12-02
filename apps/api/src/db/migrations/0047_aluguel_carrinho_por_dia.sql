-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0047: aluguel de carrinho por dia (reservas)
-- Antes: um carrinho com aluguel "em aberto" ficava ocupado de hoje até a devolução (uma reserva futura bloqueava tudo).
-- Agora: cada aluguel ocupa só os dias reservados (retirada → devolução prevista/feita). O mesmo carrinho pode ter várias
-- reservas futuras, desde que os dias não se sobreponham — garantido pelo banco (restrição de exclusão).
-- Reserva pode ser cancelada (com motivo); nada é apagado.
-- =====================================================================
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE cart_rentals
  ADD COLUMN cancelled_at  timestamptz,
  ADD COLUMN cancelled_by  uuid REFERENCES users(id) ON DELETE RESTRICT,
  ADD COLUMN cancel_reason text;

DROP INDEX IF EXISTS cart_rentals_one_open;

-- dias ocupados: da retirada até a devolução feita (ou prevista; sem previsão = até devolver)
ALTER TABLE cart_rentals ADD CONSTRAINT cart_rentals_sem_sobreposicao EXCLUDE USING gist (
  cart_id WITH =,
  daterange(started_on, coalesce(returned_on, expected_return, 'infinity'::date), '[]') WITH &&
) WHERE (cancelled_at IS NULL);

-- alterações permitidas: registrar a devolução (uma vez) ou cancelar a reserva (uma vez, se não devolvida)
CREATE OR REPLACE FUNCTION cart_rentals_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Aluguel de carrinho não pode ser apagado.' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.returned_on IS NOT NULL OR OLD.cancelled_at IS NOT NULL
     OR (to_jsonb(NEW) - ARRAY['returned_on', 'return_notes', 'returned_by', 'returned_at', 'cancelled_at', 'cancelled_by', 'cancel_reason'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['returned_on', 'return_notes', 'returned_by', 'returned_at', 'cancelled_at', 'cancelled_by', 'cancel_reason'])
     OR (NEW.returned_on IS NOT NULL AND NEW.cancelled_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Aluguel de carrinho é imutável; só a devolução ou o cancelamento da reserva podem ser registrados.' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
