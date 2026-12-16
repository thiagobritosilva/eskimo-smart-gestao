-- Produto que fica SÓ no estoque central (ex.: bebidas): não vai para freezer, então a contagem dos freezers nunca o
-- atualiza. Com a marcação, ele sai do aviso "ainda tem saldo no estoque central — quer zerar?" e não pode ser zerado
-- por esse atalho (o saldo dele no central é o estoque real). Contagem/ajuste continuam normais pelo inventário do central.
ALTER TABLE products ADD COLUMN central_only boolean NOT NULL DEFAULT false;
