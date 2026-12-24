-- Aluguel de carrinho de cortesia (brinde): valor 0 é permitido. NULL continua sendo "valor não informado".
-- Com total zero (aluguel + frete) não há conta a receber: fica só a reserva (e o termo, no caixa).
ALTER TABLE cart_rentals DROP CONSTRAINT cart_rentals_amount_check;
ALTER TABLE cart_rentals ADD CONSTRAINT cart_rentals_amount_check CHECK (amount >= 0);
