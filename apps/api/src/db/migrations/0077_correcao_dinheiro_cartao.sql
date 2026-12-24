-- Correção da forma de pagamento: dinheiro → Pix/cartão (venda do caixa).
-- O caixa registrou dinheiro, mas o cliente pagou no cartão/Pix. Na correção auditada, o recebimento em dinheiro é
-- estornado e a conta "dinheiro" cancelada; nasce a conta a receber da maquininha, e o pagamento passa a apontar para ela.
-- Por isso, além da forma (method_code/nfce_code/card_brand), a correção pode trocar o título ligado (settled_title_id).
CREATE OR REPLACE FUNCTION sale_payments_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND current_setting('eskimo.payment_correction', true) = 'on'
     AND (to_jsonb(NEW) - ARRAY['method_code', 'nfce_code', 'card_brand', 'settled_title_id'])
       = (to_jsonb(OLD) - ARRAY['method_code', 'nfce_code', 'card_brand', 'settled_title_id']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Registro imutável: correção somente pela operação auditada.' USING ERRCODE = 'P0001';
END $$;
