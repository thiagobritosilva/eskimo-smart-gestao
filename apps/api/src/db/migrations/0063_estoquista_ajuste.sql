-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0063: Estoquista corrige o saldo (ajuste de inventário)
-- Pedido do Proprietário: estoque, contagem e produtos numa tela só, e o Estoquista (com os Proprietários)
-- pode corrigir a quantidade manualmente — ex.: contagem que diverge do sistema antigo preenchido errado.
-- A correção nunca edita saldo: lança um "ajuste_inventario" com a diferença, o motivo e o usuário (imutável).
-- Com stock.adjust o Estoquista também finaliza contagens, lança estoque inicial e estorna movimentações (tudo auditado).
-- =====================================================================
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code = 'stock.adjust'
WHERE r.code = 'ESTOQUISTA'
ON CONFLICT DO NOTHING;
UPDATE roles SET description = 'Estoque completo (entradas, saídas, perdas, contagens e correção de quantidade com motivo), cadastro de produtos e preço de venda (sem ver custo) e caixa: opera o próprio caixa e lança pedidos do iFood. Sem acesso ao financeiro.'
WHERE code = 'ESTOQUISTA';
