-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0048: importação de clientes do sistema anterior (XML)
-- Código do cliente no sistema anterior: torna a importação repetível sem duplicar (o mesmo arquivo pode ser enviado de novo).
-- =====================================================================
ALTER TABLE ext_clients ADD COLUMN legacy_code text;
CREATE UNIQUE INDEX ext_clients_legacy_code_uq ON ext_clients (legacy_code) WHERE legacy_code IS NOT NULL;
