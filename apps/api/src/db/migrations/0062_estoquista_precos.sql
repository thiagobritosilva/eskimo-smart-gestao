-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0062: Estoquista altera o cadastro de produtos (preço de venda)
-- Pedido do Proprietário: o estoquista passa a editar produtos (preço de venda, nome, código, unidade, dados fiscais).
-- O CUSTO continua fora do alcance dele (sem products.view_cost a API descarta o campo de custo).
-- A FINALIZAÇÃO da contagem (ajuste do saldo) continua com Gerente/Proprietário (stock.adjust), por
-- segregação de funções: quem conta não aprova a própria diferença. Toda troca de preço fica em
-- product_price_history (imutável) com o usuário.
-- =====================================================================
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code = 'products.manage'
WHERE r.code = 'ESTOQUISTA'
ON CONFLICT DO NOTHING;
UPDATE roles SET description = 'Estoque (entradas por compra, contagens, perdas), cadastro de produtos e preço de venda (sem ver custo) e caixa: opera o próprio caixa e lança pedidos do iFood. A contagem é finalizada por Gerente/Proprietário. Sem acesso ao financeiro.'
WHERE code = 'ESTOQUISTA';
