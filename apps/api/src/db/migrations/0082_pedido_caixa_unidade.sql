-- Pedido de compra em CAIXA ou UNIDADE. O estoque e o recebimento continuam em unidades do produto (quantity/unit_cost);
-- o que foi pedido em caixas fica guardado como digitado (order_qty, order_unit_cost) com o fator usado (units_per_box).
ALTER TABLE purchase_orders ADD COLUMN order_unit text NOT NULL DEFAULT 'UN' CHECK (order_unit IN ('UN', 'CX'));
ALTER TABLE purchase_order_lines
  ADD COLUMN order_unit      text NOT NULL DEFAULT 'UN' CHECK (order_unit IN ('UN', 'CX')),
  ADD COLUMN units_per_box   numeric(14,3) CHECK (units_per_box > 0),
  ADD COLUMN order_qty       numeric(14,3) CHECK (order_qty > 0),
  ADD COLUMN order_unit_cost numeric(14,4) CHECK (order_unit_cost >= 0),
  ADD CONSTRAINT purchase_order_lines_box_chk CHECK (order_unit = 'UN' OR (units_per_box IS NOT NULL AND order_qty IS NOT NULL AND order_unit_cost IS NOT NULL));
