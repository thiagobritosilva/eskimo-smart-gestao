-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0046: aluguel de carrinhos para todos + agenda
-- Todos os perfis (exceto o assistente de IA) registram aluguel e devolução de carrinho; os aluguéis aparecem na Agenda
-- (retirada e devolução prevista). Lançar conta a receber continua exigindo o financeiro.
-- =====================================================================
INSERT INTO permissions (code, module, description) VALUES
  ('carts.rent', 'carrinhos', 'Registrar aluguel e devolução de carrinho (aparece na agenda)')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code = 'carts.rent' WHERE r.code <> 'IA'
ON CONFLICT DO NOTHING;
