-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0083: Estoquista vende a clientes, faz vendas externas e aluga carrinhos
-- Pedido do Proprietário: quem opera como Estoquista (ex.: no caixa) também lança Vendas a clientes (NF-e),
-- Vendas externas e aluguel de carrinhos. Cancelar ou alterar venda continua exclusivo do Proprietário
-- (checado pelo perfil, não por permissão) — no caixa, com a senha do Proprietário digitada na hora.
-- =====================================================================
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code IN ('wholesale.manage', 'external.operate', 'carts.rent', 'stock.view')
WHERE r.code = 'ESTOQUISTA'
ON CONFLICT DO NOTHING;
UPDATE roles SET description = 'Estoque completo (entradas, saídas, perdas, contagens e correção de quantidade com motivo), cadastro de produtos e preço de venda (sem ver custo), caixa (opera o próprio caixa e lança pedidos do iFood), Vendas a clientes com NF-e, Vendas externas e aluguel de carrinhos. Sem acesso ao financeiro; cancelar venda só com a senha do Proprietário.'
WHERE code = 'ESTOQUISTA';
