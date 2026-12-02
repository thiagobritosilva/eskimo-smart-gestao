-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0055: Pedido (pré-venda) no caixa
-- O cliente aprova o pedido antes; a mercadoria é SEPARADA na hora (transferência para o local "Separado para pedidos"),
-- garantindo que existe. O pedido não recebe pagamento e não é venda: quando aprovado, é passado no caixa e vira venda
-- normal (pagamento + NFC-e), com baixa a partir do local separado. Cancelado, a mercadoria volta ao local de origem.
-- =====================================================================
ALTER TABLE locations DROP CONSTRAINT IF EXISTS locations_kind_check;
ALTER TABLE locations ADD CONSTRAINT locations_kind_check CHECK (kind IN ('central', 'freezer', 'carrinho', 'reserva'));
INSERT INTO locations (code, kind, name, sort_order)
SELECT 'SEPARADO', 'reserva', 'Separado para pedidos', 900 WHERE NOT EXISTS (SELECT 1 FROM locations WHERE kind = 'reserva');

CREATE SEQUENCE pos_order_number_seq;
CREATE TABLE pos_orders (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number               bigint NOT NULL UNIQUE,
  terminal_id          uuid NOT NULL REFERENCES pos_terminals(id) ON DELETE RESTRICT,
  customer_name        text CHECK (customer_name IS NULL OR length(trim(customer_name)) BETWEEN 2 AND 120),
  customer_document    text CHECK (customer_document IS NULL OR customer_document ~ '^(\d{11}|\d{14})$'),
  customer_phone       text CHECK (customer_phone IS NULL OR length(customer_phone) <= 30),
  notes                text CHECK (notes IS NULL OR length(notes) <= 500),
  total_amount         numeric(14,2) NOT NULL CHECK (total_amount > 0),
  status               text NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto', 'vendido', 'cancelado')),
  reserve_movement_id  uuid NOT NULL REFERENCES stock_movements(id) ON DELETE RESTRICT,
  sale_id              uuid UNIQUE REFERENCES sales(id) ON DELETE RESTRICT,
  sold_at              timestamptz,
  cancelled_at         timestamptz,
  cancelled_by         uuid REFERENCES users(id) ON DELETE RESTRICT,
  cancel_reason        text,
  release_movement_id  uuid REFERENCES stock_movements(id) ON DELETE RESTRICT,
  idempotency_key      text NOT NULL UNIQUE,
  created_by           uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at           timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'vendido') = (sale_id IS NOT NULL AND sold_at IS NOT NULL)),
  CHECK ((status = 'cancelado') = (cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL AND release_movement_id IS NOT NULL))
);
CREATE INDEX pos_orders_open_idx ON pos_orders (created_at) WHERE status = 'aberto';
CREATE TABLE pos_order_items (
  order_id    uuid NOT NULL REFERENCES pos_orders(id) ON DELETE RESTRICT,
  line_no     integer NOT NULL CHECK (line_no > 0),
  product_id  uuid NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  quantity    numeric(14,3) NOT NULL CHECK (quantity > 0),
  unit_price  numeric(14,2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (order_id, line_no)
);
CREATE TRIGGER pos_order_items_immutable BEFORE UPDATE OR DELETE ON pos_order_items FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
-- pedido: imutável, exceto UMA mudança de situação (aberto → vendido ou aberto → cancelado)
CREATE OR REPLACE FUNCTION pos_orders_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Pedido não pode ser apagado (cancele com motivo).' USING ERRCODE = 'P0001'; END IF;
  IF OLD.status <> 'aberto' OR NEW.status = 'aberto'
     OR (to_jsonb(NEW) - ARRAY['status', 'sale_id', 'sold_at', 'cancelled_at', 'cancelled_by', 'cancel_reason', 'release_movement_id'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'sale_id', 'sold_at', 'cancelled_at', 'cancelled_by', 'cancel_reason', 'release_movement_id']) THEN
    RAISE EXCEPTION 'Pedido é imutável; apenas a venda ou o cancelamento (uma vez) são registrados.' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pos_orders_guard BEFORE UPDATE OR DELETE ON pos_orders FOR EACH ROW EXECUTE FUNCTION pos_orders_guard();
ALTER TABLE sales ADD COLUMN pos_order_id uuid UNIQUE REFERENCES pos_orders(id) ON DELETE RESTRICT;
