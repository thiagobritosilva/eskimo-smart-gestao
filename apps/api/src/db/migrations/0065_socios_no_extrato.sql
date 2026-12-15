-- Sócios no extrato do banco: Pix de sócio para a empresa = APORTE (não é receita);
-- Pix da empresa para sócio = RETIRADA/distribuição de lucros (fora do resultado) ou pró-labore (despesa de pessoal).

-- novo grupo do DRE para receitas que NÃO são resultado: aporte de sócios
ALTER TABLE financial_categories DROP CONSTRAINT financial_categories_dre_group_check;
ALTER TABLE financial_categories ADD CONSTRAINT financial_categories_dre_group_check CHECK (dre_group IN (
  'receita_vendas', 'outras_receitas', 'receita_financeira', 'deducoes',
  'despesa_pessoal', 'despesa_ocupacao', 'despesa_comercial', 'despesa_administrativa',
  'despesa_manutencao', 'despesa_financeira', 'impostos',
  'compras_mercadorias', 'investimentos', 'distribuicao_lucros', 'aporte_socios'));
ALTER TABLE financial_categories DROP CONSTRAINT financial_categories_check;
ALTER TABLE financial_categories ADD CONSTRAINT financial_categories_check CHECK (
  (kind = 'receita' AND dre_group IN ('receita_vendas', 'outras_receitas', 'receita_financeira', 'aporte_socios'))
  OR (kind = 'despesa' AND dre_group NOT IN ('receita_vendas', 'outras_receitas', 'receita_financeira', 'aporte_socios')));

INSERT INTO financial_categories (kind, name, dre_group)
SELECT v.kind, v.name, v.grp FROM (VALUES
  ('receita', 'Aporte de sócios', 'aporte_socios'),
  ('despesa', 'Retirada de sócios', 'distribuicao_lucros'),
  ('despesa', 'Pró-labore', 'despesa_pessoal')
) AS v(kind, name, grp)
WHERE NOT EXISTS (SELECT 1 FROM financial_categories c WHERE c.kind = v.kind AND lower(c.name) = lower(v.name));

-- grupo "Sócios" no filtro do extrato
ALTER TABLE bank_counterparty_rules DROP CONSTRAINT bank_counterparty_rules_group_code_check;
ALTER TABLE bank_counterparty_rules ADD CONSTRAINT bank_counterparty_rules_group_code_check CHECK (group_code IN (
  'maquininha', 'ifood', 'pix_cliente', 'transferencia_propria', 'socio', 'rendimento', 'outras_entradas',
  'aluguel', 'folha', 'fornecedor', 'contas_consumo', 'impostos', 'boleto', 'tarifa', 'outras_saidas'));
