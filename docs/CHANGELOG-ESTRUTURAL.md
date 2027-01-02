# Registro de mudanças estruturais

Toda alteração de banco de dados ou arquitetura é registrada aqui antes da implementação,
com impacto e estratégia de preservação de dados.

## 0001_fundacao — Fase 1 (2026-11-03)
- **O quê:** criação das tabelas `roles`, `permissions`, `role_permissions`, `users`,
  `user_permission_overrides`, `sessions`, `audit_log`, `app_settings`, `schema_migrations`.
- **Dados estruturais:** 5 perfis e 27 permissões (catálogo de todas as fases). Nenhum dado comercial.
- **Impacto:** banco novo; não há dados a preservar.
- **Garantias:** `audit_log` imutável (UPDATE/DELETE/TRUNCATE bloqueados por trigger);
  `users` sem DELETE (apenas desativação).

## 0002_estoque — Fase 2 (2026-11-03)
- **O quê:** `units`, `categories`, `products`, `product_price_history`, `locations`, `freezers`,
  `product_location_params`, `lots`, `stock_movements`, `stock_movement_lines`, `product_cost_history`,
  `stock_balances`, `inventory_counts`, `inventory_count_lines`, view `stock_integrity_check`.
- **Dados estruturais:** 5 unidades (UN, CX, PCT, KG, L); estoque central; 20 freezers Eskimo
  (ESK-01 a ESK-20) e 10 próprios (PROP-01 a PROP-10), com capacidade e local em branco.
  Nenhum produto, categoria, quantidade ou valor.
- **Impacto:** somente tabelas novas; nenhuma tabela da Fase 1 alterada. Sem perda de dados.
- **Garantias:** movimentações, linhas, histórico de custo e de preço imutáveis (trigger);
  produtos e localizações sem DELETE; saldo nunca negativo (CHECK); idempotência por chave única;
  um estorno por movimentação (UNIQUE); uma contagem aberta por local (índice parcial).

## 0003_financeiro — Fase 3 (2026-11-03)
- **O quê:** `financial_accounts`, `financial_categories`, `payment_methods`, `financial_titles`,
  `financial_installments`, `cash_sessions`, `financial_transactions`, `installment_settlements`,
  `transaction_reconciliations`, view `financial_account_balances`.
- **Dados estruturais:** categorias listadas no escopo do projeto (Vendas, Outras receitas, Aluguel, Energia
  elétrica, Água, Funcionários, Fornecedores, Compras, Manutenção, Taxas de cartão, Impostos, Serviços,
  Despesas diversas) + "Quebras de caixa" e "Sobras de caixa" (usadas no fechamento); 7 formas de pagamento
  com taxa e prazo **nulos** (exceto dinheiro: 0%). Nenhuma conta, saldo ou lançamento.
- **Impacto:** somente tabelas novas. Sem alteração das Fases 1–2. Sem perda de dados.
- **Garantias:** movimentações e composição das liquidações imutáveis (trigger); títulos, parcelas, contas,
  categorias e sessões sem DELETE; idempotência por chave única; um estorno por movimentação (UNIQUE);
  uma sessão aberta por caixa (índice parcial); caixa físico nunca negativo.
- **Pendências conscientes:** importação de extrato OFX/CSV para conciliação automática fica para a Fase 7;
  nesta fase a conciliação é a marcação manual de cada movimentação conferida.

## 0004_compras — Fase 4 (2026-11-03)
- **O quê:** `suppliers`, `purchase_orders`, `purchase_order_lines`, `purchase_receipts`, `purchase_receipt_lines`;
  configuração `purchases.params` (categoria "Compras" para a conta a pagar e destino padrão "CENTRAL").
- **Dados estruturais:** nenhum fornecedor, pedido ou valor.
- **Alteração de código existente (sem mudança de dados):** `finance.service` passou a expor `createTitleInDb` e
  `cancelTitleInDb` para que o recebimento gere/cancele a conta a pagar na mesma transação do estoque.
  Títulos ganharam o preenchimento de `source_type`/`source_id` (colunas já existentes desde a 0003).
- **Garantias:** recebimento atômico (estoque + custo médio + conta a pagar); UNIQUE de nota por fornecedor/número/série
  e por chave NF-e (exceto recebimentos estornados); `CHECK` total da nota = itens + frete + outros − desconto;
  linhas de recebimento imutáveis; recebimento sem conta a pagar exige motivo; pedidos, recebimentos e fornecedores sem DELETE.

## 0005_pdv — Fase 5, etapa 1 (2026-11-03)
- **O quê:** `pdv_connectors`, `pdv_sync_runs`, `pdv_raw_events`, `product_external_codes`, `stock_allocation_rules`,
  `sales`, `sale_items`, `sale_payments`, `pdv_daily_consolidations`, `pdv_issues`; configuração `pdv.params`
  (mapa tPag da NFC-e → formas de pagamento).
- **Dados estruturais:** dois conectores DESATIVADOS: "importação de XML de NFC-e" e "API WebSempre (aguardando
  documentação)". Nenhuma venda, endpoint ou credencial.
- **Alteração de cálculo (sem mudança de dados):** no DRE e no CMV do dashboard, o estorno de um movimento de estoque
  passa a ser atribuído ao período do movimento ORIGINAL (venda cancelada sai do mesmo mês da venda).
- **Garantias:** venda única por conector + chave da NFC-e; conteúdo bruto imutável e deduplicado por hash;
  baixa de estoque só por regra (ou distribuição manual), uma única vez por venda (idempotência + UNIQUE);
  consolidação única por dia × forma de pagamento; vendas, itens e pagamentos sem DELETE.
- **Pendente (etapa 2):** adaptador de API/webhook da WebSempre — depende da documentação oficial e de testes reais.

## 0006_despesas_recorrentes — Financeiro: despesas fixas mensais (2026-11-03)
- **Motivo:** vale-refeição e vale-alimentação são pagos antecipadamente no início de cada mês a todos os funcionários.
- **O quê:** `recurring_expenses` (modelo: descrição, categoria, favorecido, forma de pagamento, valor mensal
  OPCIONAL, dia do vencimento 1–28, mês inicial/final, ativo) e `recurring_expense_runs` (registro imutável de cada
  mês gerado, chave modelo × mês). `financial_titles.source_type` passa a aceitar `'recorrente'`.
- **Dados estruturais:** categorias de despesa "Vale-refeição" e "Vale-alimentação" (grupo Pessoal do DRE).
  Nenhum modelo e nenhum valor são criados — a loja cadastra com os valores reais.
- **Regras:** uma conta a pagar por modelo e mês (UNIQUE + chave de idempotência); competência no dia 1º do mês do
  benefício; sem valor informado não gera conta (aparece como "a definir"); mudança de valor vale só para meses
  ainda não gerados; modelos não podem ser apagados (somente desativados). Geração automática na inicialização do
  servidor e a cada hora (mês atual; a partir do dia 25 também o seguinte), além do botão "Gerar contas agora".
- **Sem alteração** em dados existentes.

## 0007_carrinhos — Carrinhos de picolé para aluguel (2026-11-03)
- **Motivo:** além dos freezers, a loja tem carrinhos de picolé que são alugados.
- **O quê:** `locations.kind` passa a aceitar `'carrinho'` (cada carrinho é um local de estoque); tabela `carts`
  (número, propriedade, situação, localização) e `cart_rentals` (locatário, retirada, devolução prevista, valor e
  periodicidade opcionais, vínculo com a conta a receber, devolução). `financial_titles.source_type` aceita
  `'aluguel_carrinho'`. Permissão `freezers.manage` passa a cobrir carrinhos e aluguéis.
- **Dados estruturais:** 8 carrinhos (CARR-01 a CARR-08, propriedade Eskimo — editável); categoria de receita
  "Aluguel de carrinhos" (Outras receitas no DRE). Nenhum locatário, valor ou estoque criado.
- **Garantias:** no máximo um aluguel em aberto por carrinho (índice único parcial); aluguel imutável e sem DELETE —
  só a devolução é registrada, uma vez (gatilho); aluguel idempotente; conta a receber gerada uma única vez e só com
  valor informado e permissão do financeiro; carrinho alugado não vai para manutenção/inativo; inativo exige carrinho vazio.

## 0008_alertas — Central de alertas (Fase 7, parte 1) (2026-11-04)
- **O quê:** `products.alert_percent` (percentual próprio de alerta de estoque frágil; NULL = padrão geral) e
  configuração `alerts.params` (`payablesDueDays` = 7, `fragileStockPercent` = 20).
- **Alertas (calculados na hora, nada é gravado):** contas a pagar vencidas e a vencer em N dias; contas a receber
  atrasadas; estoque frágil (estoque total ≤ X% do estoque máximo/referência); abaixo do mínimo; validade vencida ou
  próxima; carrinhos com devolução atrasada; despesas fixas sem valor; pendências do PDV; produtos sem estoque de
  referência (informativo). Cada grupo respeita a permissão do usuário.
- **Telas:** página Notificações, contador no menu e faixa de alertas no Dashboard; campo "% de alerta" no produto.

## 0009_despesas_variaveis — Importação da planilha de despesas fixas (2026-11-04)
- **Motivo:** a loja controla as despesas fixas do mês em planilha (DESCRIÇÃO, VALOR, VENCIMENTO, DATA DE PGTO,
  FORMA DE PGTO, BANCO, STATUS); algumas se repetem com valor que muda todo mês (Simples Nacional, FGTS, INSS, energia).
- **O quê:** `recurring_expenses.variable_amount` (valor variável: sem valor fixo; o valor de cada mês é informado à
  parte e nunca repetido). Novas categorias de despesa: Vale-transporte e Encargos sociais (FGTS/INSS) — grupo Pessoal;
  Contabilidade e Sistemas e software — Administrativas; Internet e telefone e Segurança e monitoramento — Ocupação.
- **Funcionalidades:** Financeiro → Despesas fixas → "Importar planilha" (prévia editável, nada gravado antes da
  confirmação; divide linhas "VA R$x e VT R$y" quando a soma confere; confere o total da planilha; avisa datas suspeitas;
  ignora despesas já cadastradas); baixa das despesas já pagas na conta escolhida; "Informar valor" do mês para as variáveis.
- **Dados:** os dados da planilha (nomes e salários) NÃO ficam no código: são enviados pela tela, direto para o banco.

## 0010_exclusao_despesas — Alterações e exclusões somente pelo Proprietário (2026-11-04)
- **Regra:** alterar ou excluir o que já foi lançado é exclusivo do perfil **Proprietário** — verificado pelo PERFIL,
  não por permissão, para que não possa ser liberado individualmente a outro usuário. Vale para: editar/excluir
  despesas fixas; editar e cancelar contas a pagar/receber; estornar pagamentos/recebimentos; editar categorias
  (afetam o DRE) e contas financeiras; alterar as regras de alertas. Lançar continua com quem tem `finance.manage`.
- **O quê:** `recurring_expenses.deleted_at/deleted_by/delete_reason` — exclusão LÓGICA (nada é apagado; o
  registro some da lista e deixa de gerar contas; opcionalmente cancela as contas em aberto dele a partir do mês atual).
- **Auditoria:** toda alteração exige **motivo** e grava antes, depois, motivo, usuário, data/hora e IP;
  cancelamentos gravam o título completo antes da mudança.

## 0011_saldo_inicial_opcional — Conta única, sem cadastro obrigatório (2026-11-05)
- **Motivo:** a loja usa uma única conta bancária e não quer ser obrigada a cadastrar conta/saldo antes de lançar.
- **O quê:** `financial_accounts.opening_balance` passa a aceitar NULL (= saldo inicial não informado); a visão
  `financial_account_balances` ganha `opening_known`. Sem saldo inicial, o sistema mostra apenas a movimentação
  registrada (com aviso) e não bloqueia pagamentos por "saldo insuficiente". O saldo pode ser informado depois
  (uma vez, auditado), e aí o saldo exibido passa a ser o real. Caixa físico continua exigindo o valor inicial.
- **Importação:** sem nenhuma conta cadastrada, a conta da coluna BANCO da planilha é criada automaticamente
  (sem saldo) para registrar os pagamentos; havendo uma conta só, ela é usada automaticamente.
- **Telas:** conta única já vem selecionada nos pagamentos; "não informado" e "só movimentação" sinalizados.
- **Complemento (sem mudança estrutural):** pagar/receber sem escolher conta — com uma conta ativa, usa ela; sem
  nenhuma, cria a "Conta principal" sem saldo inicial (auditado). Conta sem saldo inicial não bloqueia datas
  anteriores; ao informar o saldo depois, a data dele deve ser até a primeira movimentação.

## Relatórios (Fase 7, parte 2) — sem mudança de banco (2026-11-05)
- **20 relatórios** em Gestão → Relatórios, todos lidos dos dados reais, com limitações informadas no rodapé:
  Financeiro (contas a pagar, a receber, movimentação financeira, despesas por categoria, DRE, DRE mês a mês,
  despesas fixas do mês); Estoque (posição por produto, por local, movimentações, perdas/avarias/vencidos, validades,
  inventários); Compras (recebidas, por fornecedor); Vendas (por dia, por forma de pagamento, produtos mais vendidos);
  Carrinhos (aluguéis); Controle (auditoria).
- **Exportação:** Excel (.xlsx com cabeçalho da loja, período, formatos de moeda/data, totais, filtros e observações)
  e PDF pela impressão do navegador (A4 paisagem). Toda exportação é registrada na auditoria (`report.exported`).
- **Permissões:** `reports.view` + a permissão da área (ex.: financeiro exige `finance.view`; DRE exige também
  `dashboard.financial`; custo só com `products.view_cost`).

## Carga inicial pelo PDF de inventário do PDV — sem mudança de banco (2026-11-05)
- **Estoque → Importar inventário do PDV (PDF):** lê o relatório "INVENTÁRIO" do sistema do PDV (código, descrição,
  unidade, quantidade, custo unitário e total), confere com os totais do rodapé e mostra prévia editável.
- **Ao confirmar:** cadastra os produtos que faltam (código interno = código do PDV; categoria sugerida pela descrição),
  vincula o código ao conector do PDV e lança um único "Estoque inicial" no local escolhido com o custo do PDF.
  Idempotente por nº + data do inventário. Produto que já tem estoque não é alterado. Item sem custo só entra com custo
  informado. Preço de venda não vem no PDF (fica para cadastro).
- **Dependência nova:** `pdfjs-dist` (leitura de texto do PDF, no servidor).
- **Complemento (05/11):** na prévia, regra por categoria "o valor do PDF é preço de venda; custo = preço − X%"
  (ex.: Picolés −42%), que também grava o preço de venda; quantidade, custo e preço editáveis por item
  (quantidade no formato brasileiro). A auditoria registra a regra e cada valor alterado em relação ao PDF.
- **Complemento (05/11):** o importador também lê o **inventário com custo e preço de venda** (CÓDIGO, PRODUTO, UND, QTD.,
  VR. CUSTO, TOTAL CUSTO, VR. VENDA, TOTAL VENDA; rodapé "TOTAL GERAL"), gravando custo e preço de venda. Inventários com
  a mesma base (nº + data) não podem ser importados duas vezes.

## 0012_frente_caixa — Frente de caixa (PDV próprio) e planilha com GTIN (2026-11-05)
- **Planilha de estoque (.xlsx):** o importador de inventário aceita a planilha Código | GTIN | Produto | Und | Qtd. |
  Vr. Custo | Vr. Venda (linha TOTAL GERAL para conferência). Grava o **GTIN** (dígito verificador conferido; GTIN
  repetido ou de outro produto não é gravado) e, para produtos já cadastrados, **completa** GTIN e preço que faltarem,
  sem alterar o estoque.
- **Frente de caixa** (menu Operação → Caixa (PDV), tela cheia): leitor de código de barras (GTIN) ou código interno,
  "3*código" para quantidade, busca por nome (F2), desconto com motivo (acima de 10% só o Proprietário), pagamento em
  dinheiro com troco, Pix, débito, crédito e dividido, cupom de 80 mm "não é documento fiscal", vendas da sessão,
  reimpressão, cancelamento (somente Proprietário, com motivo: devolve estoque e estorna o dinheiro), abertura e
  fechamento "às cegas" por caixa.
- **O quê (banco):** `pos_terminals` (caixa físico → conta caixa com fundo de troco e locais de estoque em ordem);
  conector "Caixa da loja" (`provider 'eskimo'`, `mode 'caixa'`, ativado ao cadastrar o 1º caixa); `sales` ganha
  terminal, sessão de caixa, operador e dados de cancelamento; `sale_payments` ganha troco e título quitado; sequência
  de numeração das vendas; permissões `pos.operate` (Proprietário, Gerente, Funcionário) e `pos.manage`.
- **Regras:** preço sempre do cadastro; venda idempotente (internet instável não duplica); dinheiro entra na hora no
  caixa (receita de vendas, competência do dia); cartão/Pix entram na consolidação diária como contas a receber;
  estoque baixa pelas regras de produto/categoria ou pelos locais do caixa (sem saldo: venda concluída e pendência
  aberta). As vendas do caixa entram nos relatórios de vendas, no dashboard e no CMV/DRE.
- **Fiscal:** não há emissão de NFC-e nesta etapa (cupom identificado como não fiscal); estrutura pronta para integrar.

## 0013_recibo_cliente — Recibo de venda do caixa (2026-11-05)
- **Recibo de venda** para impressora térmica 80 mm no formato prático do cupom da loja (empresa, CNPJ, IE/IM,
  endereço, telefone; itens com código, descrição, QT, UN, valor e total; totais; forma de pagamento e troco; nº da
  venda, caixa, data/hora, operador e cliente). Identificado como **"RECIBO DE VENDA — NÃO É DOCUMENTO FISCAL"**: não
  reproduz elementos do DANFE NFC-e (chave de acesso, QR Code da SEFAZ, protocolo). Impressão automática opcional e 2ª via.
- **O quê:** `sales.customer_name` e `sales.customer_document` (opcionais, só quando o cliente pede; CPF/CNPJ só dígitos);
  dados da empresa para o recibo em Configurações (IE, IM, endereço, telefone, mensagem do rodapé).
- **Caixa:** cliente (F10) e consulta de preço (F3), como no caixa anterior da loja.


## 0014_socios — Financeiro › Sócios (2026-11-05)
- **O quê:** tabelas `partners` (sócios, participação opcional em %) e `partner_entries` (lançamentos
  `aporte` = investimento/gasto do sócio pela empresa; `acerto` = pagamento de um sócio a outro).
- **Regra:** saldo do sócio = aportes − (total investido × % do sócio) + acertos pagos − acertos recebidos.
  Sem % definidos = partes iguais (50-50 com dois sócios). Negativo = quanto deve; o sistema sugere o acerto.
- **Acesso:** exclusivo do perfil Proprietário (API por perfil — não liberável por permissão; aba oculta para os demais).
- **Dados estruturais:** nenhum sócio ou valor pré-cadastrado.
- **Impacto:** somente tabelas novas; nada existente alterado. Sem perda de dados.
- **Garantias:** lançamentos imutáveis (trigger) — só o cancelamento com motivo é permitido, uma vez; sem DELETE
  em sócios e lançamentos; idempotência por chave única; tudo auditado (`partners.*`); sócio com lançamentos
  ativos não pode ser desativado.

## Caixa por operador (2026-11-05, sem migration)
- **Cadastro do caixa:** código e nome automáticos (CX01/Caixa 1, CX02/Caixa 2…); estoque das vendas = estoque geral
  (outro local só como opção avançada). Basta informar o fundo de troco.
- **Sessão por operador:** só quem abriu o caixa vende e fecha; um operador não abre dois caixas ao mesmo tempo;
  gerente/proprietário pode fechar o caixa esquecido de outro, com motivo (registrado no fechamento e na auditoria).
- **Tela:** nome do operador logado no topo; caixa aberto por outra pessoa fica bloqueado com aviso; após fechar e
  conferir, opção "Sair (próximo operador)" para o próximo fazer login e abrir o próprio caixa.

## Fundo de troco na abertura do caixa (2026-11-06, sem migration)
- O cadastro do caixa não pede mais fundo de troco (gaveta criada com saldo 0).
- Na abertura, o dinheiro contado pelo operador passa a ser o fundo do turno: a diferença para o saldo anterior da
  gaveta é lançada como **suprimento** (conta da loja → gaveta) ou **retirada/sangria** (gaveta → conta da loja), na
  sessão aberta — movimentação entre contas próprias, sem efeito na DRE. O fechamento confere fundo + vendas em dinheiro.
- Lançamentos sem conta escolhida ignoram as gavetas dos caixas (vão para a conta da loja), evitando o erro
  "Escolha a conta" depois de cadastrar caixas.

## Sócios — regra de divisão (2026-11-06, sem migration)
- Definição do proprietário: o dinheiro dos sócios vai todo para a empresa. Para ficar na proporção, quem investiu menos
  **completa investindo a diferença na empresa** (não paga ao outro sócio).
- Cálculo: meta total = maior (investido ÷ % do sócio); cota = meta × %; saldo = investido − cota (negativo = falta investir).
  Ex.: 110.000 × 35.000 (50-50) → meta 220.000 → o segundo sócio deve investir 75.000.
- A tela sugere "Fulano deve investir R$ X na empresa" com o botão que já abre o lançamento de investimento.
  Acertos diretos entre sócios lançados antes continuam válidos (contam para quem pagou e saem de quem recebeu).

## Pesquisa geral (2026-11-06, sem migration)
- Rota `GET /api/search?q=` (somente leitura): produtos (nome sem acento, código interno, GTIN, marca — com estoque
  e preço), freezers/carrinhos, contas a pagar/receber (descrição, favorecido, nº), fornecedores (nome/CNPJ),
  pedidos de compra (nº), usuários e sócios (só Proprietário). Cada grupo respeita a permissão do perfil.
- Campo de pesquisa no topo do Dashboard e no "Pesquisar… (Ctrl K)"; o resultado abre direto o produto, o título
  financeiro, o freezer/carrinho ou o pedido.

## 0015_cancelar_caixa — cancelar abertura e excluir caixa (2026-11-06)
- **O quê:** `cash_sessions.status` ganha `cancelada` (+ `cancel_reason`, `cancelled_by`, `cancelled_at`);
  `pos_terminals` ganha `deleted_at`, `deleted_by`, `delete_reason`.
- **Cancelar abertura (somente Proprietário, com motivo):** só sem nenhuma venda/movimentação na sessão; o fundo de
  troco lançado na abertura é desfeito por estorno; a sessão fica "cancelada" (não é apagada).
- **Excluir caixa (somente Proprietário, com motivo):** só com o caixa fechado; o caixa some da lista e não pode mais
  ser usado; saldo restante da gaveta volta para a conta da loja (transferência); vendas e fechamentos antigos permanecem.
- **Impacto:** colunas novas e ampliação de CHECK; nenhum dado existente alterado. Tudo auditado.

## 0016_nfe_entrada — entrada de mercadoria pelo XML da NF-e (2026-11-06)
- **O quê:** tabela `supplier_product_codes` (código do produto no fornecedor → produto); `products.needs_gtin`
  (produto cadastrado pela nota sem GTIN; trigger zera o aviso quando o código de barras é informado);
  `purchase_orders.source` ('manual' | 'nfe').
- **Fluxo:** Compras/Estoque › "Entrada por NF-e (XML)": prévia → confirmação numa única transação:
  fornecedor reconhecido pelo CNPJ (ou cadastrado), produtos reconhecidos pelo GTIN (não alterados) ou pelo código
  do fornecedor; novos com GTIN cadastrados; sem GTIN cadastrados com aviso em Notificações; conversão de
  embalagem (caixa → unidades); pedido gerado pela nota + recebimento (estoque, custo médio com rateio de frete/
  impostos/desconto, conta a pagar pelas duplicatas).
- **Garantias:** só nota autorizada (protocolo 100/150); a mesma chave não entra duas vezes; aviso se o destinatário
  não é o CNPJ da loja; tudo auditado (`purchase.nfe_imported`); estorno pelo recebimento, como as demais compras.
- **Impacto:** tabela/colunas novas; nenhum dado existente alterado. `receive` passou a ter a versão `receiveInDb`.

## 0018_ifood — canal iFood (2026-11-08)
- **Contexto:** pedidos do iFood (Plano Entrega) não passam no caixa nem no PDV; ainda não há relatório real do iFood
  para definir o layout de importação. Esta etapa cria a base que funciona desde o 1º pedido.
- **O quê:** permissões `ifood.operate`/`ifood.manage`; conector `ifood/pedidos` (ativado no 1º pedido); categoria
  "Comissão e taxas iFood"; `app_settings.ifood.params` (comissão %, taxa de pagamento %, prazo de repasse — em branco
  até o Proprietário informar); tabelas `ifood_menu_items`/`ifood_menu_components` (cardápio → produtos, combos),
  `ifood_orders` (pedido imutável; só cancelamento e vínculo ao repasse) e `ifood_repasses` (imutável).
- **Fluxo:** pedido → venda (tabela `sales`, entra no faturamento/dashboard) → baixa do estoque pelos componentes
  (regra por produto/categoria, local padrão ou estoque central). Repasse: compara esperado × recebido (diferença exige
  motivo) e lança receita bruta por dia do pedido + comissão/taxas como despesa, quitadas na data do repasse.
- **Garantias:** nº do pedido não entra duas vezes; sem percentuais configurados o pedido exige taxas informadas
  (nada é estimado); cancelamento só antes do repasse, devolve o estoque; tudo auditado.
- **Próximo passo:** importar o relatório do Portal do Parceiro para esta mesma estrutura, quando houver o 1º arquivo.

## Conciliação do período (2026-11-08, sem migration)
- **Financeiro › Conciliação** e relatório **"Conciliação do período"** (Excel/PDF): por dia, semana (seg–dom),
  quinzena (1–15 / 16–fim) ou mês. Somente leitura.
- **Confere:** vendas por canal (Caixa, PDV, iFood); cada sessão de caixa (esperado × contado; caixa esquecido aberto);
  cartão/Pix (vendido × lançado em contas a receber × recebido; dias não consolidados; recebíveis vencidos sem baixa);
  iFood (pedidos × repasse, atraso pelo prazo do contrato; diferenças dos repasses); contas (movimentos não conferidos
  com o extrato); estoque (vendas sem baixa, pendências do PDV); parcelas a pagar vencidas sem pagamento.
- Cada item: OK / Atenção / Pendente, com explicação e link "Resolver".

## iFood — cardápio pelos produtos (2026-11-08, sem migration)
- O item do cardápio é definido pelos **produtos que saem do estoque**; o nome é montado automaticamente
  ("Picolé Uva" ou "3× Picolé Uva + 1× Pote"). Nome próprio continua opcional. Código do iFood saiu da tela.
- `ifood.params.markupPercent` (acréscimo do iFood, informado pelo Proprietário): sugere o preço do item a partir do
  preço da loja, arredondado para o próximo final ,90.

## 0019_ifood_no_caixa — relatório do caixa por forma de pagamento + iFood (2026-11-08)
- **O quê:** `ifood_orders.cash_session_id` — pedido do iFood fica ligado ao caixa aberto de quem o lançou.
- **Relatório do caixa** (fechamento, Financeiro › Caixa › "Relatório" e impressão 80 mm): vendas separadas em
  Dinheiro, Pix, Débito, Crédito (e outras, se houver), canceladas, iFood despachado no turno (pedido a pedido),
  total geral (caixa + iFood) e conferência do dinheiro (fundo + vendas em dinheiro + sangrias/suprimentos = esperado
  × contado). O operador vê o próprio; financeiro/gerência vê todos.
- **Caixa (PDV):** botão "Pedido iFood" para lançar o pedido sem sair do caixa; painel "Nesta sessão" com as 4 formas
  sempre visíveis e a linha do iFood.
- **Relatórios:** novo "Fechamentos de caixa" (por período, uma coluna por forma de pagamento + iFood).

## 0020_venda_apos_fechamento — venda lançada depois do fechamento do caixa (2026-11-10)
- **Situação:** cliente atendido após o fechamento, venda passada só na maquininha.
- **O quê:** `sales.late_reason/late_registered_by/late_registered_at`; `pdv_daily_consolidations.supplement`
  (o mesmo dia/forma de pagamento pode ter consolidação complementar; a unicidade passou a incluir `supplement`).
- **Regras:** Financeiro › Caixa › histórico › "Lançar venda" em sessão **fechada** do caixa; somente quem tem
  `finance.manage` ou o Proprietário; motivo obrigatório (auditoria `pos.sale_late`); data/hora entre a abertura do
  caixa e agora (pode ser de dia anterior); só Pix/débito/crédito (dinheiro não, porque a gaveta já foi conferida — vai
  no próximo caixa aberto). Preço do cadastro; baixa de estoque normal; entra no relatório daquele caixa marcada como
  lançada depois; conferência do dinheiro não muda. Se o dia já foi consolidado, a próxima consolidação gera um título
  complementar em contas a receber (nada se perde).

## Caixa — valor recebido em dinheiro e troco (2026-11-16, sem migration, só tela)
- No pagamento em Dinheiro: campo "Valor recebido do cliente" (opcional), botões rápidos (valor exato e notas que
  cobrem o que falta) e "Troco a devolver" calculado enquanto o operador digita. O troco já era gravado na venda
  (`sale_payments.change_amount`) e impresso no recibo; a gaveta recebe só o valor da compra.

## 0021_vendas_externas — vendedor externo / repositor (2026-11-16)
- **O quê:** permissões `external.operate` (Proprietário, Gerente, Funcionário) e `external.manage` (Proprietário,
  Gerente); tabelas `ext_clients` (pontos de venda) e `ext_visits` (visita imutável; só cancelamento com motivo e
  baixa do retorno).
- **Fluxo:** Operação › Vendas externas: Rota de hoje (retornos de hoje/atrasados, com ligar e registrar visita),
  Visitas, Pontos de venda e Resumo. Visita: objetivo (comodato, reposição, carrinho, prospecção, pós-venda) e
  resultado (vendeu → o quê e valor; não vendeu → motivo; retornar → data). Nova visita ao mesmo ponto baixa o retorno.
  Localização opcional, capturada só no momento do registro.
- **Acesso:** vendedor vê e registra as próprias visitas; gerência vê todas, cancela e acompanha o resumo
  (visitas, conversão, comodatos, reposição, carrinho, motivos de não venda).
- **Não altera** estoque nem financeiro (controle comercial).

## Senha provisória a partir de 4 caracteres (2026-11-17, sem migration)
- Ao criar ou redefinir usuário, a senha **provisória** aceita a partir de 4 caracteres (ex.: 4 números).
- Continua obrigatória a troca no primeiro acesso, e a senha **definitiva** mantém a regra forte
  (mínimo 10 caracteres, com letras e números). Bloqueio por tentativas de login inalterado.

## 0022_perfis_externos — perfis de rua (2026-11-17)
- Novos perfis: **Vendedor externo e repositor** (`VENDEDOR_EXTERNO`) e **Motorista e repositor** (`MOTORISTA`), com
  dashboard, produtos, estoque (consulta e movimentação para reposição), alertas e Vendas externas. Sem financeiro,
  compras, usuários ou configurações. Troca de perfil de usuário existente: Usuários › Editar (auditado).

## 0023_unifica_perfil_rua (2026-11-17)
- "Vendedor externo e repositor" e "Motorista e repositor" unificados em **Vendedor externo, motorista e repositor**
  (`VENDEDOR_EXTERNO`). Usuários que estivessem como `MOTORISTA` foram movidos (registro na auditoria) e o perfil
  `MOTORISTA` foi removido. Permissões inalteradas.

## 0024_gerente_financeiro — números sensíveis só para Proprietário, Gerente e Financeiro (2026-11-17)
- **Gerente** passa a ter `finance.view` e `dashboard.financial` por padrão (consulta; lançar continua exigindo concessão).
- **Perfis operacionais** (Funcionário/caixa, Estoquista, Vendedor externo/motorista) deixam de ver:
  - Dashboard: total de vendas, valor do estoque (custo e venda), gráficos de vendas por dia/mês, mais/menos vendidos,
    desempenho por categoria e distribuição do estoque em valor (agora exigem `dashboard.financial` / `products.view_cost`).
  - Estoque/freezers/compras: `sale_value`, valores de notas de compra (total, mercadorias, frete, outros, descontos)
    — incluídos no mascaramento de custos (só quem tem `products.view_cost`).
  - iFood: resumo (vendas, taxas, repasse) e taxas/repasse por pedido; o operador vê só os pedidos que ele lançou e não
    informa taxas (usa os percentuais do contrato).
  - Carrinhos: valor do aluguel (só com `finance.view` ou para quem lançou aquele aluguel).
  - Caixa: totais e vendas do turno de OUTRO operador (só o próprio, gerência ou financeiro).
- Continuam vendo o que é deles: vendas do próprio caixa/turno e relatório do próprio caixa, as próprias visitas e
  vendas externas, os pedidos do iFood que lançaram.

## 0025_entrega_financeiro — fechamento do caixa com envelope para o financeiro (2026-11-21)
- **O quê:** `app_settings.pos.params.cashFund` (fundo de troco que fica no caixa; padrão R$ 100,00, editável em
  Financeiro › Caixa); tabela `cash_handovers` (envelope: declarado pelo caixa × recebido pelo financeiro; imutável após
  a conferência); conta "Tesouraria (cofre)" criada automaticamente no primeiro fechamento.
- **Fechamento (Caixa/PDV):** contagem por cédula/moeda (opcional; a soma precisa bater) ou total; o sistema mostra
  OK / falta / sobra (quebra ou sobra lançada como antes), calcula o envelope = contado − fundo e faz a sangria de
  fechamento gaveta → Tesouraria na mesma transação. Comprovante 80 mm (impressora térmica, ex.: Elgin i8) com
  vendas por forma de pagamento, iFood, conferência do dinheiro, cédulas, envelope e linhas de assinatura.
- **Financeiro › Caixa › Envelopes:** conferir (valor recebido; diferença exige motivo e vira quebra/sobra na
  tesouraria). Pendências aparecem na Conciliação. `closeCashSession` ganhou a versão `closeCashSessionInDb`.

## 0026_comentario_venda — comentário do caixa na venda e correção da forma de pagamento (2026-11-21)
- **O quê:** tabelas `sale_notes` (comentário do caixa; imutável, só a resolução é registrada uma vez) e
  `sale_payment_corrections` (histórico imutável das correções). O trigger de `sale_payments` passa a aceitar
  somente a troca de `method_code`/`nfce_code`/`card_brand` feita pela operação de correção (variável de transação
  `eskimo.payment_correction`); qualquer outra alteração ou exclusão continua bloqueada.
- **Regra:** o caixa confere só o dinheiro. Pix/débito/crédito errado → o operador comenta a venda (durante o turno
  em "Vendas" ou no fechamento em "Revisar as vendas"). Só financeiro (`finance.manage`) ou Proprietário corrigem a
  forma de pagamento, com motivo, auditoria (`pos.sale_payment_corrected`) e resolução do comentário. Valor da venda
  não muda; dinheiro não é corrigido por aqui; venda já consolidada em Contas a receber é ajustada no recebível.
- **Relatório/comprovante do caixa:** passa a listar todas as vendas do turno (formas, comentários e correções).
  Comentários pendentes aparecem em Financeiro › Caixa e na Conciliação.
- **Impacto:** somente tabelas novas e troca do trigger de `sale_payments`; nenhum dado alterado.

## 0027_ponto — registro de ponto (controle interno de jornada) (2026-11-21)
- **O quê:** permissões `timeclock.punch` (Proprietário, Gerente, Funcionário, Estoquista, Vendedor externo) e
  `timeclock.manage` (Proprietário, Gerente); tabelas `time_punches` (marcação imutável, NSR sequencial, hora do
  servidor, dia no fuso de São Paulo, IP/navegador, hash SHA-256 encadeado com a marcação anterior) e
  `time_punch_adjustments` (pedido de ajuste com motivo; só a decisão é registrada, uma vez).
- **Fluxo:** cada usuário, com o próprio login, abre "Ponto" e bate entrada → saída para o almoço → volta do almoço →
  saída (o sistema sugere a próxima; nunca bloqueia marcação). Toque duplo em até 2 min não duplica. Comprovante
  imprimível por marcação. Esquecimento/erro: pedido de ajuste → gestor aprova (vira marcação "incluída por ajuste",
  identificada no espelho) ou recusa com motivo; ninguém aprova o próprio ajuste (exceto o Proprietário).
- **Espelho de ponto:** mensal por empregado, com horas trabalhadas, intervalo e alertas da CLT (art. 71: intervalo
  < 1h ou > 2h; art. 59: > 10h no dia; art. 66: < 11h entre jornadas; marcação incompleta); impressão com assinaturas.
  Gestor: quadro "Equipe hoje", ajustes e espelho de todos; conferência da corrente de hashes (`/timeclock/verify`).
- **Impacto:** somente tabelas e permissões novas; nenhum dado existente alterado.

## 0028_ponto_localizacao — localização obrigatória no ponto (2026-11-21)
- **O quê:** `time_punches` ganha `latitude`, `longitude`, `accuracy_m`; restrição `time_punches_app_location`
  (NOT VALID: vale para as novas marcações) exige localização em toda marcação feita pelo app. A localização entra
  no hash encadeado (marcações antigas, sem localização, continuam conferindo). Parâmetro opcional
  `app_settings.timeclock.params` (latitude/longitude da loja + raio em metros), configurado em Ponto › Local da loja.
- **Regra:** o navegador lê o GPS só no instante da marcação (sem rastreamento contínuo). Sem localização, o servidor
  recusa e orienta a permitir a localização; impossibilidade técnica → pedido de ajuste ao gestor. Fora do raio da
  loja: a marcação é registrada e sinalizada (alerta no espelho, alfinete vermelho), nunca bloqueada.
- **Impacto:** colunas novas e nulas; nenhum dado existente alterado.

## 0029_ponto_so_proprietario — gestão do ponto exclusiva do Proprietário (2026-11-21)
- **O quê:** remove `timeclock.manage` do Gerente (e de concessões individuais). No servidor, a gestão do ponto passa a
  ser verificada pelo PERFIL Proprietário (permissão individual não libera): quadro "Equipe hoje", ajustes
  (lançar/aprovar/recusar), espelho e comprovantes de outros usuários, local da loja e conferência da corrente.
- **Demais usuários (inclusive Gerente):** apenas "Meu ponto" — bater o próprio ponto, ver o próprio espelho e
  comprovantes e pedir ajuste do próprio ponto.
- **Impacto:** só permissões; nenhuma marcação ou pedido de ajuste alterado.

## Mapa do ponto (sem migration) (2026-11-21)
- **O quê:** mapa interativo (Leaflet + OpenStreetMap) nas telas do Proprietário: "Equipe hoje" (todas as marcações
  do dia) e "Espelho de ponto" de um empregado (marcações do mês). Cores por tipo de marcação, círculo de precisão do
  GPS, raio da loja tracejado e anel vermelho para marcação fora do raio; o alfinete de cada marcação centraliza o mapa.
- **Segurança:** a política de conteúdo (CSP) libera apenas imagens de `https://tile.openstreetmap.org`.
  Os dados das marcações continuam saindo só do servidor do sistema e só para o Proprietário.
- **Dependência nova:** `leaflet` 1.9.4 (web).

## Cerca virtual do ponto (sem migration) (2026-11-22)
- **Regra:** pelo app, o ponto só é aceito dentro do raio da loja, para TODOS os perfis (inclusive vendedor externo).
  Tolerância = precisão informada pelo GPS do aparelho, limitada a 100 m (distância − tolerância ≤ raio).
  Fora do raio: marcação recusada (nada é gravado) com a distância na mensagem. Sem local da loja configurado:
  ninguém bate ponto (mensagem orienta o Proprietário).
- **Local da loja** passa a ser obrigatório: `PUT /timeclock/params` exige latitude, longitude e raio (20 a 5.000 m);
  não pode ser apagado, só alterado (auditado).
- **Exceção legítima** (rota externa, GPS sem sinal): pedido de ajuste com motivo, decidido pelo Proprietário.

## 0030_cadastro_por_link — cadastro de usuário por link com aprovação do Proprietário (2026-11-23)
- **O quê:** `signup_links` (link com validade de 1 a 30 dias e limite opcional de usos; guardado cifrado AES-256-GCM
  e procurado pelo hash SHA-256; pode ser desativado) e `signup_requests` (pedido com nome, e-mail, celular,
  hash Argon2id da senha escolhida pela pessoa, consentimento LGPD, IP/navegador; imutável — só a decisão é registrada).
- **Fluxo:** Proprietário gera o link em Usuários › Cadastro por link (copiar ou enviar por WhatsApp). A pessoa abre
  `/cadastro/<token>`, preenche e cria a senha (política completa: 10+ caracteres, letras e números). O pedido fica
  pendente (alerta em Notificações, só para o Proprietário). Aprovar = escolher a função (perfil) → usuário criado e
  auditado (`user.created`, origem "cadastro por link"); recusar = motivo obrigatório e o hash da senha é apagado.
- **Segurança:** rotas públicas com limite de tentativas por IP; nenhum acesso é liberado sem aprovação; perfil IA não
  pode ser atribuído; e-mail já cadastrado ou com pedido pendente é recusado. Gestão exclusiva do Proprietário (perfil).
- **Também:** alerta de ajustes de ponto pendentes em Notificações (Proprietário).

## Senha do cadastro por link (sem migration) (2026-11-23)
- A senha criada pela pessoa no cadastro por link passa a exigir apenas 4 caracteres (sem exigência de letras e
  números), a pedido do Proprietário (`signupPasswordSchema`). Continua guardada só como hash Argon2id; o login segue
  protegido por limite de tentativas por IP e bloqueio temporário após tentativas erradas.
- **Troca de senha (Perfil e 1º acesso):** também passa a aceitar a partir de 4 caracteres, sem exigência de tipos.
  A regra forte (10+ caracteres, letras e números) fica só no script de instalação que cria o primeiro Proprietário.

## 0031_funcionario_so_caixa_e_ponto — tela inicial do Funcionário (2026-11-23)
- **Permissões:** o perfil Funcionário (caixa/atendente) fica só com `timeclock.punch`, `pos.operate` e
  `ifood.operate`. Saem `dashboard.view`, `alerts.view`, `stock.view`, `stock.move`, `products.view` e
  `external.operate`. A venda continua baixando o estoque e lançando o dinheiro no caixa (o sistema faz isso
  internamente); dentro do caixa ele continua com consulta de preço, pedido do iFood, comentários e fechamento.
  Concessões individuais (Usuários › Permissões) não foram alteradas.
- **Tela inicial:** quem não tem Dashboard vê "Início" com dois botões grandes — **Bater ponto** (com a próxima
  marcação e a última do dia) e **Abrir caixa**. Quem tem Dashboard vê os mesmos atalhos no topo dele.

## 0032_estoquista_caixa — Estoquista também opera caixa (2026-11-23)
- **O quê:** perfil Estoquista recebe `pos.operate` e `ifood.operate` (mantém as permissões de estoque). No caixa,
  vale a mesma regra dos demais operadores: só o próprio turno, sem financeiro. Os atalhos "Bater ponto" e
  "Abrir caixa" aparecem no topo do dashboard dele.

## Mapa do ponto: correção do bloqueio do OpenStreetMap (sem migration) (2026-11-25)
- **Problema:** as imagens do mapa apareciam como "Access blocked". O sistema envia `Referrer-Policy: no-referrer`
  (padrão de segurança) e a política de uso do OpenStreetMap exige identificar o site de origem.
- **Correção:** só as imagens do mapa (Leaflet `referrerPolicy: 'strict-origin-when-cross-origin'`) enviam a ORIGEM
  do site (ex.: `https://eskimovicentepires.tech/`), sem caminho nem dados da página. O restante continua sem referer.

## 0033_ponto_hora_extra — marcações de hora extra (2026-11-25)
- **O quê:** novos tipos de marcação `entrada_extra` e `saida_extra` (marcações e pedidos de ajuste). Depois da
  Saída, o botão do ponto sugere "Entrada de hora extra" e, em seguida, "Saída de hora extra" (pode repetir).
- **Espelho:** novas colunas "Hora extra" (ex.: 17:10–19:40), "Normais", "Extras" e "Total", também na impressão;
  totais do mês separados. Alerta quando a hora extra do dia passa de 2h (art. 59 da CLT). O quadro "Equipe hoje"
  mostra "Em hora extra". Descanso entre jornadas passa a contar a partir da última saída (normal ou de hora extra).
- **Impacto:** só amplia os tipos aceitos; nenhuma marcação existente é alterada.

## 0034_fechamento_outro_sistema — fechamento com vendas feitas no outro sistema (2026-11-26)
- **Para a fase de implantação:** o operador abre o caixa no Eskimo com o fundo de troco, vende no sistema antigo e,
  no fechamento, informa os totais do turno por forma (dinheiro, débito, crédito, Pix, outros; nº de vendas e
  observação opcionais). Tabela `cash_session_declarations` (uma por sessão, imutável, auditada).
- **Dinheiro:** entra na gaveta antes da conferência (transferência a partir da conta transitória
  "Vendas do outro sistema (a conciliar)", tipo suprimento — sem efeito na DRE). O fechamento às cegas segue igual:
  esperado = fundo + dinheiro; fica o fundo (R$ 100) e o restante vai no envelope ao financeiro.
- **Não é faturamento:** nada vira venda no Eskimo (evita contar em dobro com a importação do PDV). Cartão e Pix
  ficam registrados para conferência. A conta transitória é excluída da escolha automática de conta.
- **Relatório/comprovante 80 mm:** bloco "Vendas no outro sistema"; total geral do turno inclui o declarado.
- **Conciliação:** "Outro sistema — declarado pelos caixas × importado do PDV" por forma de pagamento.

## Ponto esquecido: aviso e correção rápida (sem migration) (2026-11-26)
- **Aviso (Notificações, só Proprietário):** "Ponto sem saída (esquecimento)" — dias dos últimos 30 (antes de hoje)
  em que a última marcação do empregado ficou aberta (entrada, volta do almoço, entrada de hora extra ou saída para o
  almoço), com o que falta bater e a última marcação. Some quando já existe ajuste pendente ou o dia é corrigido.
- **Correção:** cada aviso abre "Ajuste para um empregado" já preenchido (empregado, data e marcação faltante); o
  Proprietário informa o horário confirmado e o motivo e pode **lançar e aprovar no mesmo passo** (`approveNow`,
  só Proprietário). No espelho, dia com marcação incompleta mostra o botão "Corrigir".
- **Notificações:** cada linha com link agora é clicável; datas dos avisos de cadastro/ajuste corrigidas.

## 0035_excluir_usuario — excluir usuário (2026-11-26)
- **Somente o Proprietário** (perfil), com motivo; não exclui a si mesmo nem o último Proprietário ativo.
- **Dois modos automáticos:** sem nenhum registro em nenhuma tabela (checagem por todas as chaves estrangeiras que
  apontam para `users`, exceto sessões e permissões individuais do próprio usuário) → **apagado** de verdade;
  com histórico → **exclusão lógica**: `deleted_at/by/reason`, desativado, sessões encerradas, e-mail original em
  `deleted_email` e o e-mail liberado para novo cadastro; o nome permanece nos registros (guarda legal).
- O DELETE no banco continua bloqueado, exceto pela operação auditada (`user.deleted`). Usuário excluído não pode ser
  editado/reativado; some da lista e da pesquisa ("Mostrar excluídos" para o Proprietário). O espelho de ponto
  continua acessível para ex-funcionários (inativos/excluídos) em Ponto › Espelho.

## Caixa: cadastro pelo operador e fechamento em 3 passos (sem migration) (2026-11-26)
- **Cadastro de caixa:** quem opera caixa (Funcionário, Estoquista) cadastra um caixa novo com o padrão (código/nome
  automáticos, estoque geral, gaveta vazia) e já entra nele para abrir. Opções avançadas continuam com gerente/Proprietário.
- **Fechamento em 3 passos:** (1) vendas no outro sistema (lista simples por forma, com total), (2) dinheiro na gaveta
  (total em um campo; contagem por cédula opcional), (3) conferir e "Confirmar e fechar o caixa". Enter só avança de
  campo/passo; o caixa só fecha no botão final.
- **Correções do "caixa fechou sozinho":** (a) Enter em qualquer campo enviava o formulário e fechava o caixa;
  (b) a janela de fechamento fechava ao clicar fora/Esc (agora não, `Modal dismissible={false}`); (c) a atualização
  automática (30 s) trocava a tela e sumia com o resultado — agora o resultado fica até o operador tocar em OK/Sair;
  (d) o leitor de código "roubava" o cursor dos campos de janelas abertas por clique — corrigido para todas as janelas.

## 0036_anular_ajuste_ponto — anular ajuste de ponto e trava de duplicidade (2026-11-26)
- **Anular:** o Proprietário anula um ajuste aprovado, com motivo (`time_punch_voids`, imutável). A marcação incluída
  pelo ajuste passa a ser desconsiderada (espelho, horas, quadro do dia, avisos), mas não é apagada; aparece como
  "anulado" com motivo, quem e quando (lista de ajustes, espelho impresso e "Meus pedidos"). Auditoria
  `timeclock.adjustment_voided`. Marcações feitas pelo empregado no app não podem ser anuladas.
- **Duplicidade:** pedido/aprovação de ajuste é recusado se já existir a mesma marcação (mesmo tipo, até 5 min de
  diferença) não anulada, ou um pedido igual pendente.

## 0037_fiscal_base — NFC-e fase 1: configuração e dados fiscais (2026-11-26)
- **Provedor:** Focus NFe (certificado A1 e CSC ficam no painel do provedor).
- **Produtos:** colunas `ncm`, `cest`, `cfop`, `tax_code` (CSOSN/CST) e `tax_origin`, validadas; seção "Dados fiscais" no
  cadastro. NCM do fornecedor (NF-e de entrada) aproveitado como sugestão — inclusive nos produtos já importados.
- **Configuração (Configurações › Nota fiscal, só Proprietário):** ambiente (homologação/produção), série, regime e
  checklist do que falta. Tokens da Focus NFe em `fiscal_secrets`, **cifrados** (AES-256-GCM); a tela só mostra os
  4 últimos caracteres; auditoria registra a troca, nunca o valor. Emissão continua desligada (fase 2).

## 0038_nfce_emissao — NFC-e fase 2: emissão pela Focus NFe (2026-11-26)
- **Tabelas:** `fiscal_documents` (uma NFC-e por venda do caixa; referência fixa na Focus = reenvio idempotente;
  situação pendente/autorizada/rejeitada/cancelada; número, série, chave, protocolo, QR Code, JSON enviado e resposta;
  sem exclusão) e `fiscal_events` (histórico imutável: envio, autorização, rejeição, falha, consulta, cancelamento).
- **Emissão:** com a emissão ligada (Configurações › Nota fiscal; exige CNPJ, regime e token do ambiente), cada venda do
  caixa emite NFC-e logo após ser gravada. Itens com NCM/CFOP/CSOSN-CST/CEST/origem do produto; pagamentos 01/03/04/17
  (cartão com maquininha não integrada), valor entregue + troco; CPF/CNPJ do cliente. Em homologação, a descrição do
  1º item segue a regra "SEM VALOR FISCAL". Produto sem dado fiscal → rejeitada localmente (não envia).
- **Falhas:** sem comunicação → pendente; reenvio automático a cada 3 min (servidor) e manual (Proprietário); o reenvio
  consulta antes de emitir (resposta perdida não duplica a nota). Rejeição da SEFAZ → motivo registrado; alerta para o
  Proprietário em Notificações.
- **Cancelamento:** cancelar a venda com NFC-e autorizada cancela a nota na SEFAZ (motivo ≥ 15 caracteres); se a SEFAZ
  recusar, a venda não é cancelada.
- **Impressão:** DANFE NFC-e 80 mm com chave, protocolo e QR Code; XML baixado pelo servidor (o token nunca vai ao navegador).
- **Testes:** API da Focus simulada (o ambiente de desenvolvimento não acessa a Focus). `FOCUS_HOMOLOGACAO_URL` existe só
  para apontar a um simulador local; não é usada em produção.

## 0039_vendas_clientes_nfe — Vendas a clientes (freezer/carrinho) com NF-e modelo 55 (2026-11-27)
- **Motivo:** clientes de freezer (comodato) e carrinho compram fora do caixa — inclusive a reposição dos freezers, que
  passa a ser do cliente (venda, transfere a propriedade). O escritório/Proprietário lança a venda e emite NF-e.
- **Permissão:** `wholesale.manage` (Proprietário e Gerente). Cancelamento: somente o Proprietário (pelo perfil).
- **Clientes:** o mesmo cadastro dos pontos de venda (`ext_clients`), com colunas fiscais novas: tipo (PJ/PF), CNPJ/CPF
  (só dígitos, único), razão social, IE e indicador (1 contribuinte, 2 isento, 9 não contribuinte), endereço
  (logradouro, número, complemento, bairro, município, UF, CEP, código IBGE — DF preenche Brasília/5300108), e-mail.
  Colunas novas e opcionais: nenhum dado existente é alterado.
- **Venda:** tabela `sales` comum, canal interno "Vendas a clientes (NF-e)" (`pdv_connectors` modo `atacado`, ativado na
  primeira venda), `document_model = 'NFE'`, numeração própria (`wholesale_sale_number_seq`). Colunas novas em `sales`:
  `client_id`, `stock_location_id` (de onde sai o estoque — a regra de baixa usa este local primeiro) e `delivered`.
  Preço por item editável (preço combinado com o revendedor), desconto rateado. Idempotente pela chave do envio.
- **Financeiro:** conta a receber criada na hora (categoria de receita de vendas, origem `pdv`): à vista → já quitada
  na conta escolhida; a prazo → parcelas com vencimento (soma deve fechar o total; vencimento depois de hoje). A venda
  fica marcada como consolidada, para a consolidação diária não lançar o recebível de novo. A conciliação de canais
  rotula "Vendas a clientes (NF-e)" e não a mistura com "Outro sistema".
- **NF-e (Focus NFe, `/v2/nfe`):** `fiscal_documents.model = '55'`. Processamento assíncrono (consulta até autorizar;
  o reenvio automático de 3 em 3 min continua as pendentes). Destinatário com CNPJ/CPF, IE/indicador e endereço;
  `consumidor_final` = 1 para não contribuinte; presença 5 / frete por conta do emitente quando a loja entrega;
  a prazo → fatura e duplicatas. Cadastro incompleto → rejeitada localmente (não envia), corrige e reenvia.
  DANFE (PDF) e XML baixados pelo servidor (o token nunca vai ao navegador).
- **Cancelamento:** devolve o estoque, estorna recebimentos e cancela o título, cancela a NF-e na SEFAZ por último
  (motivo ≥ 15 caracteres; se a SEFAZ recusar, nada é desfeito). Fora do prazo legal: nota de devolução (não automatizada).
- **Tela:** Operação › Vendas a clientes (vendas, nova venda, clientes com dados fiscais).

## 0040_baixa_a_custo — Baixa de produtos a preço de custo (somente Proprietários) (2026-12-01)
- **Tipos de movimentação novos** (`stock_movements.movement_type`): `retirada_socio` e `brinde`. Não aparecem na
  movimentação manual — só pela tela própria (Estoque › Baixa a preço de custo), restrita ao perfil Proprietário.
- **Tabela `cost_outs`** (imutável): tipo (retirada dos sócios, brinde/degustação/doação, venda a preço de custo),
  finalidade, sócio/beneficiário/comprador, local de origem, total ao custo, movimento de estoque e venda vinculados.
  Idempotente pela chave do envio. Correção = cancelamento com motivo (estorno), nada é apagado.
- **Valor:** custo médio do produto gravado no movimento. Produto sem custo é recusado (o sistema não inventa valor).
- **Retirada dos sócios:** sai do estoque do local escolhido; no DRE fica **fora do resultado**, como
  "Retiradas dos sócios em mercadoria (ao custo)" — não é venda nem despesa da empresa.
- **Brinde/degustação/doação:** sai ao custo e entra no DRE em despesas operacionais
  ("Brindes, degustação e doações").
- **Venda a preço de custo:** venda comum (canal interno "Vendas a preço de custo", `pdv_connectors` modo `custo`,
  `document_model = 'CUSTO'`, numeração própria) com preço = custo médio; recebimento quitado na conta escolhida,
  baixa de estoque do local escolhido e **NFC-e** (CPF opcional). Cancelamento estorna estoque e recebimento e
  cancela a NFC-e na SEFAZ por último.
- **Outros ajustes:** consumo médio (sugestão de compras) passa a considerar retiradas e brindes; conciliação rotula o
  canal e não o mistura com "Outro sistema".

## 0041_correcao_despesa_fixa_mes — Correção do valor de um mês de despesa fixa (2026-12-01)
- **Correção de erro:** ao editar uma despesa fixa marcando "O valor muda todo mês", o servidor atribuía a coluna `amount`
  duas vezes no mesmo UPDATE e a alteração falhava (erro interno). Agora o valor é atribuído uma única vez.
- **Tabela `recurring_expense_corrections`** (imutável): mês, conta anterior e nova, valor anterior e novo, motivo, autor.
- **"Corrigir valor do mês"** (Financeiro › Despesas fixas): quando a conta do mês já foi gerada (ex.: com o valor fixo
  antigo do VR/VT, que passou a variar pela escala), cancela essa conta ainda **não paga** com o motivo e lança outra com
  o valor certo. Conta já paga: estorne o pagamento antes. O valor do mês exibido passa a ser o da última correção.

## Venda a preço de custo no caixa aberto (2026-12-01) — sem migration
- A venda a preço de custo pode **entrar num caixa aberto** (como uma venda do caixa): vincula à sessão do caixa
  (`sales.pos_terminal_id`/`cash_session_id`), aceita vários pagamentos (crédito, débito, Pix, dinheiro) e troco.
  Dinheiro entra na gaveta (quitado na conta do caixa); cartão/Pix ficam para a consolidação diária (Contas a receber
  com prazo e taxa da forma de pagamento). Aparece no resumo e no fechamento do caixa e na NFC-e com troco.
- Continua existindo "Direto numa conta". Cancelamento: se o cartão/Pix já foi consolidado, ajustar o recebível antes.

## 0042_agenda — Agenda com lembretes; raio do ponto até 5 m (2026-12-01)
- **Tabelas:** `calendar_events` (título, descrição, início/fim, dia inteiro, visibilidade só eu/Proprietários/equipe,
  repetição semanal/mensal/anual com "repetir até", lembrete em minutos; sem exclusão — cancelamento com motivo) e
  `calendar_reminder_dismissals` (lembrete dispensado por usuário e ocorrência).
- **Regras:** todo usuário tem a própria agenda; eventos para a equipe só Proprietário/Gerente; para os Proprietários só
  Proprietário. Quem criou edita; o Proprietário edita os compartilhados. Vencimentos de contas a pagar/receber em
  aberto aparecem para quem vê o Financeiro. Fuso de Brasília; dia inteiro lembra às 8h.
- **Notificações:** aviso no canto da tela (consulta a cada minuto, todos os perfis), notificação do navegador (com
  permissão) e grupo "Lembretes da agenda" em Notificações.
- **Ponto:** raio mínimo da loja passa de 20 m para **5 m** (configurado pelo Proprietário em Ponto); a tolerância pela
  precisão do GPS passa de até 100 m para **até 20 m**, para que o raio pequeno tenha efeito.

## 0043_baixa_custo_unificada — Baixa a preço de custo unificada (2026-12-01)
- Um único formulário para os três motivos (retirada dos sócios, brinde/degustação/doação, venda a preço de custo),
  com os mesmos campos: local, produtos, quem, CPF e **pagamento**.
- **Pagamento** opcional na retirada e no brinde ("sem pagamento", "entrar no caixa aberto" ou "direto numa conta");
  obrigatório na venda. Com pagamento, a baixa vira venda ao custo (caixa/financeiro/NFC-e) e mantém o motivo; sem
  pagamento, é só a saída do estoque ao custo (retirada fora do resultado no DRE; brinde como despesa).
- **Banco:** restrições de `cost_outs` trocadas: `cost_outs_venda_tem_venda` (venda exige venda vinculada) e
  `cost_outs_tem_movimento` (toda baixa tem movimento de estoque ou venda). Nenhum dado alterado.

## 0044_desconto_socios_caixa — "Desconto sócios" no caixa (2026-12-02)
- **Tabela `pos_owner_authorizations`:** autorização emitida quando um sócio (Proprietário ativo) digita a própria senha no
  caixa aberto — caixa, sessão, sócio, operador, validade (15 min), IP e venda em que foi usada. Uso único; sem exclusão;
  só o registro de uso pode ser preenchido, uma vez (trigger).
- **`sales.owner_discount_by`:** sócio que autorizou o desconto da venda.
- **Regra:** com a autorização, cada item da venda sai a **preço de custo** (custo médio; desconto por item = preço − custo;
  custo maior que o preço mantém o preço). Item sem custo bloqueia a venda. Não soma com outro desconto. Não vale em
  venda lançada depois do fechamento nem em outro caixa. Senha errada é recusada e registrada na auditoria
  (limite de 5 tentativas por minuto). Recibo e NFC-e mostram o desconto.

## 0045_desconto_socios_degustacao — Caixa: degustação, iFood bipado, CPF na nota e impressão (2026-12-02)
- **Desconto sócios → degustação:** com a senha do sócio, os itens bipados podem sair como **retirada para degustação**
  (baixa a preço de custo, sem pagamento e sem nota, registrada como "Degustação para clientes" em nome do sócio, com o
  caixa e o operador na observação). `pos_owner_authorizations.used_cost_out_id` registra a baixa; uma autorização é
  usada uma única vez (venda **ou** degustação).
- **Pedido iFood com produtos bipados:** o pedido do iFood aceita o próprio produto do estoque (além do item do cardápio);
  no caixa, "Finalizar como pedido iFood" lança os itens bipados como iFood (baixa de estoque; valor no repasse).
- **CPF na nota:** ao finalizar, o caixa pergunta se o cliente quer CPF/CNPJ na NFC-e antes do pagamento.
- **Impressão:** recibo, NFC-e, relatório do caixa e comprovante de ponto passam a imprimir por um quadro oculto,
  acionado pelo sistema (antes o script de impressão dentro da janela era bloqueado pela política de segurança do site).

## 0046_aluguel_carrinho_todos — Aluguel de carrinhos na agenda, para todos (2026-12-02)
- **Permissão `carts.rent`** para todos os perfis (exceto o assistente de IA): registrar aluguel e devolução de carrinho.
  Antes exigia `freezers.manage`. Lançar o valor em Contas a receber continua exigindo o financeiro (`finance.manage`).
- **Agenda:** aluguéis aparecem como retirada, devolução prevista (ou "ATRASADO") e devolvido; botão "Aluguel de carrinho"
  e lista "Carrinhos alugados agora" com "Registrar devolução". O valor só aparece para o financeiro e para quem lançou.
- **Tela inicial do funcionário:** atalho "Aluguel de carrinho" e "Agenda".

## 0047_aluguel_carrinho_por_dia — Aluguel de carrinho por dia (reservas) (2026-12-02)
- **Antes:** um aluguel "em aberto" deixava o carrinho ocupado de hoje até a devolução; uma reserva futura bloqueava
  todos os dias e o carrinho aparecia como "Alugado" já hoje.
- **Agora:** cada aluguel ocupa só os dias reservados (retirada → devolução prevista; sem previsão = 1 dia; devolução feita
  encerra o período). O mesmo carrinho aceita várias reservas em datas diferentes. O banco impede dias sobrepostos
  (restrição de exclusão `cart_rentals_sem_sobreposicao`, extensão `btree_gist`); o índice "um aluguel em aberto" saiu.
- **Cancelar reserva** (com motivo): colunas `cancelled_at/by`, `cancel_reason`; conta a receber vinculada é cancelada
  junto (exige o financeiro). A trava do histórico passa a permitir só devolução **ou** cancelamento, uma vez.
- **Disponibilidade por dia:** `/carts/availability/days` (livres/total por dia) e `/carts/availability` (carrinhos livres no
  período). Tela Carrinhos: faixa dos próximos 14 dias, situação do dia escolhido, próximas reservas com cancelamento.
  Agenda: formulário mostra só carrinhos livres nos dias escolhidos; lista de aluguéis em andamento e próximas reservas.

## 0048_clientes_importados — Importação de clientes do sistema anterior; correção ao salvar cliente (2026-12-02)
- **Correção:** salvar cliente com CPF/CNPJ de tamanho errado ou CEP incompleto dava "erro interno" (restrição do banco);
  nome repetido dava "Registro duplicado". Agora: mensagem clara, validação dos dígitos verificadores do CPF/CNPJ,
  CEP com 8 dígitos, aviso de nome já existente (no mesmo bairro) e e-mail em branco aceito.
- **Importar XML do sistema anterior** (Vendas a clientes › Clientes): lê o XML exportado (ex.: "fat009_1" — código, razão
  social, nome fantasia, CNPJ/CPF, logradouro, bairro, cidade, telefone, última venda). Prévia antes de gravar, com avisos
  (CPF/CNPJ inválido ou repetido no arquivo → importa sem documento; nome repetido → acrescenta o código) e opção de
  desmarcar registros (genéricos como "consumidor" já vêm desmarcados). Brasília → município/UF/IBGE preenchidos.
- **`ext_clients.legacy_code`** (único): código no sistema anterior — reenviar o mesmo arquivo não duplica (também confere CNPJ/CPF).

## 0049_alterar_venda_cliente — Alterar venda a cliente (2026-12-02)
- **Alterar venda** (somente Proprietário): o formulário abre com os dados da venda; ao salvar, numa única transação a venda
  original é cancelada (motivo "Venda alterada: …"; estoque devolvido, recebimento estornado, título cancelado) e a venda
  corrigida é lançada, ligada à original (`sales.replaces_sale_id`). A NF-e da original é cancelada na SEFAZ **por último**
  (irreversível): se a SEFAZ recusar (ex.: fora do prazo), nada é gravado. A NF-e da nova venda é emitida em seguida.
- Telas mostram "Esta venda substitui a nº X" e "Venda alterada: substituída pela nº Y". Nada é apagado.

## 0050_venda_frete_aluguel — Frete e aluguel de carrinho na venda a cliente (2026-12-02)
- **`sales.freight_amount`** (≥ 0): frete cobrado do cliente. Entra no total da venda e da NF-e
  (`valor_frete` rateado entre os itens proporcionalmente ao valor; `modalidade_frete` 0 = emitente quando a loja entrega, 9 sem frete).
  As parcelas a prazo somam o total **com** frete.
- **`cart_rentals.sale_id`**: aluguel de carrinho lançado junto com a venda. **Não entra na NF-e** (locação de bem móvel não é
  circulação de mercadoria nem serviço tributável — SV 31/STF); vira título próprio na categoria "Aluguel de carrinhos",
  com a mesma forma de pagamento da venda (à vista: quitado na mesma conta; a prazo: vence com a 1ª parcela).
  Reserva o carrinho por dia (mesma regra de sobreposição da 0047) e aparece na Agenda.
- Cancelar/alterar a venda cancela o aluguel vinculado (se ainda não devolvido) e estorna/cancela o título do aluguel. Nada é apagado.
- Espelho da nota: "Valor do frete" preenchido; locação descrita em informações complementares como cobrada à parte.

## 0051_venda_prazo_hoje — Boleto/prazo vencendo no dia da venda (2026-12-02)
- **`sales.payment_term`** ('avista' | 'prazo'): a condição escolhida fica gravada na venda a cliente. Antes, "a prazo" era deduzido
  de vencimento > data da venda, o que impedia registrar boleto para o próprio dia.
- Agora o vencimento pode ser **hoje** (só data passada é recusada). A venda continua a prazo: título em aberto, duplicata na NF-e
  e `indicador_pagamento` 1. Vendas antigas (campo nulo) seguem a regra anterior.

## 0052_fechamento_comentario_forma — fechamento de caixa com conferência automática (2026-12-02)
- **Passo 1 do fechamento agora é "Conferir vendas":** os totais do turno por forma de pagamento (dinheiro, Pix, débito,
  crédito, outras usadas e iFood) vêm **preenchidos pelo sistema** e não podem ser alterados pelo caixa
  (`GET /pos/terminals/:id/closing-check` — quem abriu, gerente ou Proprietário). A lista das vendas do turno aparece logo
  abaixo, com "Comentar" em cada venda (comentário de venda já existente, `sale_notes`).
- **Comentário por forma de pagamento:** tabela `cash_session_method_notes` (imutável; só a resolução, uma vez, pelo
  financeiro/Proprietário), gravada **na mesma transação do fechamento**, com o valor e a quantidade que o sistema mostrou ao caixa.
  Aparece no relatório do turno, no comprovante impresso, no painel "Comentários dos caixas" do Financeiro, na conciliação
  e no novo aviso do Proprietário "Comentários dos caixas para conferir" (formas e vendas).
- Passo "Vendas feitas no outro sistema" **removido** da tela (a implantação terminou; o servidor continua aceitando para histórico).
- Passo 2 (dinheiro na gaveta, contagem às cegas) e passo 3 (finalizar) seguem iguais. Nenhum valor é alterado pelo caixa;
  correções continuam pelo financeiro/Proprietário ("Corrigir pagamento", com motivo e auditoria).

## Venda a prazo com aluguel: boletos cobrem venda + aluguel (sem migration) (2026-12-02)
- Na venda a cliente **a prazo** com aluguel de carrinho, as parcelas (boletos) agora somam o **total a receber**
  (venda com frete + aluguel). Botões 1x–4x e mudanças de frete/aluguel/produtos refazem as parcelas automaticamente.
- No servidor, cada parcela é repartida na proporção venda/aluguel (centavos de arredondamento na última parcela da venda):
  a parte da venda vira o título da venda e a **duplicata da NF-e** (a NF-e não inclui a locação); a parte do aluguel vira as
  parcelas do título "Aluguel de carrinhos", com os mesmos vencimentos. Ao alterar a venda, as parcelas voltam somadas por vencimento.
- Compatível: parcelas que somam só a venda continuam aceitas (aluguel vence com a 1ª parcela).
- Espelho e tela da venda mostram a **cobrança ao cliente** (valor de cada boleto = parte da venda + parte do aluguel, por
  vencimento) e, separadas, as **duplicatas da nota** (só a parte da venda, já com o frete).
- **Ajuste (pedido do usuário):** os boletos ficam **exatamente com os valores digitados**. Em vez do rateio proporcional,
  o aluguel sai inteiro do(s) **último(s)** boleto(s); a sobra de cada boleto é a duplicata da NF-e (as duplicatas nunca passam
  do valor da nota — Lei 5.474/68). No espelho, cada duplicata mostra também o valor do boleto ao cliente.
- Espelho: com aluguel junto, o quadro passa a ser **"Fatura / boletos"** com apenas o valor total de cada boleto
  (sem discriminar venda/locação); informações complementares só dizem que a locação não integra a nota e é cobrada
  nos mesmos boletos. As duplicatas reais da NF-e (parte da venda) continuam no XML/DANFE autorizado.

## Venda a cliente: emitir NF-e agora ou só o espelho (sem migration) (2026-12-02)
- No formulário da venda (nova ou alteração): **"Emitir NF-e agora"** (padrão) ou **"Só o espelho (emitir a NF-e depois)"**
  (`emitNfe: false`). A venda é registrada normalmente (estoque, financeiro, espelho); a NF-e não é enviada. Auditoria
  `wholesale.nfe_deferred`.
- **Não dispensa a nota:** a venda aparece como "Só espelho · NF-e não emitida" e, com a emissão ligada, no novo aviso do
  Proprietário **"Vendas a clientes sem NF-e"** (também lista NF-e pendente/rejeitada) até ser emitida pelo botão
  "Emitir NF-e" da venda. A mercadoria só pode circular com a NF-e autorizada.

## Produtos: dados fiscais em lote (sem migration) (2026-12-02)
- **Produtos › "Dados fiscais em lote"** (quem cadastra produtos): filtro por nome/código/categoria, "só os incompletos",
  marcar todos ou um a um, e aplicar **NCM, CFOP, CSOSN/CST, CEST e origem** de uma vez (`POST /products/fiscal-bulk`).
  Só os campos preenchidos são alterados; mesma validação do cadastro; tudo numa transação; cada produto auditado
  (`product.updated`) + resumo `product.fiscal_bulk`.
- A mensagem "Produto(s) sem dados fiscais" da NF-e/NFC-e agora indica onde completar.

## 0053_venda_presenca_comprador — presença do comprador na NF-e (2026-12-02)
- Correção da rejeição SEFAZ "Operação presencial, fora do estabelecimento e não informada NF referenciada": venda com
  entrega ia com `indPres = 5` (reservado à venda ambulante, que exige NF de remessa referenciada).
- **`sales.buyer_presence`** ('1' na loja, '3' telefone/WhatsApp, '9' outro não presencial), escolhido no campo
  **"Pedido feito"** da venda a cliente. Padrão: entrega → 3, retirada → 1. Vendas antigas (nulo) seguem o mesmo padrão,
  então basta reenviar a nota rejeitada.

## NF-e/NFC-e: grupo de PIS/COFINS por item (sem migration) (2026-12-02)
- Correção da rejeição SEFAZ "NF-e sem grupo do PIS": cada item passa a levar PIS e COFINS. No **Simples Nacional**
  (recolhidos no DAS): CST **49** (outras operações de saída), sem base/valor. Regime normal: emissão bloqueada localmente
  com aviso, até o contador definir CST e alíquotas por produto.

## NF-e alinhada à nota do sistema anterior (sem migration) (2026-12-02)
- Natureza da operação: "VENDA DE MERCADORIA ADQUIRIDA OU RECEBIDA DE TERCEIROS" (NF-e e espelho), como nas notas já emitidas.
- Simples Nacional: informações complementares levam "DOCUMENTO EMITIDO POR ME OU EPP OPTANTE PELO SIMPLES NACIONAL. NAO GERA
  DIREITO A CREDITO FISCAL DE IPI." (LC 123/2006, art. 26; Res. CGSN 140/2018, art. 59) — NF-e e NFC-e.
- Referência da nota anterior (sem dados no repositório): picolés com NCM 21050010, CSOSN 102, CFOP 5102, origem 0; série 001.

## NF-e sem duplicatas quando há aluguel nos mesmos boletos (sem migration) (2026-12-02)
- Venda a prazo com aluguel de carrinho cobrado nos mesmos boletos: a NF-e sai **sem o grupo Fatura/Duplicatas** (opcional no
  layout); pagamento continua "a prazo" (boleto) com o valor da nota. Assim o DANFE não mostra parcelas diferentes dos boletos
  (venda + locação), que ficam no espelho e nos boletos. Vendas sem aluguel continuam com duplicatas.

## Notas emitidas: PDF (DANFE) além do XML (sem migration) (2026-12-02)
- Configurações › Nota fiscal › Notas emitidas: botão **PDF (DANFE)** ao lado do XML (autorizadas e canceladas); coluna mostra
  NF-e ou NFC-e; XML baixa com o nome do modelo certo. Venda a cliente: "NF-e em PDF (DANFE)" e **XML** (Proprietário).
- `GET /fiscal/documents/:id/danfe` devolve o tipo conforme o conteúdo (NF-e em PDF; DANFE da NFC-e que a Focus entrega em HTML).

## DANFE no layout clássico, gerado do XML autorizado (sem migration) (2026-12-02)
- `GET /fiscal/documents/:id/danfe-data`: lê o **XML autorizado** (nfeProc) da Focus e devolve os dados do DANFE (emitente,
  destinatário, itens com EAN, totais incl. PIS/COFINS/V.Tot.Trib., fatura/duplicatas, transporte/volumes, protocolo, infCpl).
  Nada é recalculado: o DANFE reflete exatamente a nota autorizada.
- Tela: "DANFE (imprimir / PDF)" na venda a cliente e "PDF (DANFE)" em Notas emitidas desenham o DANFE retrato no estilo da
  nota do sistema anterior (código de barras CODE-128C da chave, tarja "SEM VALOR FISCAL" em homologação e "NF-e CANCELADA"
  quando cancelada). O DANFE da Focus continua disponível ("DANFE modelo Focus").

## 0054_aluguel_na_nfe — aluguel do carrinho na NF-e como "outras despesas acessórias" (2026-12-02)
- Na venda a cliente, o aluguel do carrinho pode ser cobrado **na NF-e** (padrão nas vendas novas) ou **fora** (locação à parte).
- **Na NF-e:** o valor vai em `sales.other_amount` → `vOutro` da nota, rateado nos itens (`valor_outras_despesas`), e entra no
  total da nota e na conta a receber da venda (sem título de aluguel separado). As **duplicatas são iguais aos boletos**.
  Informações complementares: "Outras despesas acessórias: cessão do carrinho X (datas) para comercialização dos produtos desta
  nota". Fundamento: importância acessória cobrada do adquirente (LC 87/96, art. 13, § 1º, II, "a") — validar com o contador.
- **`cart_rentals.billed_in_sale`** (check: só com venda e sem título próprio): a reserva por dia do carrinho continua valendo
  (Agenda, sobreposição); cancelar/alterar a venda cancela a reserva.
- Fora da NF-e: comportamento anterior (conta própria "Aluguel de carrinhos", NF-e sem duplicatas quando cobrado nos mesmos boletos).
- Espelho: "Outras despesas" preenchido e texto nas informações complementares; tela da venda mostra a linha "Outras despesas — carrinho".

## 0055_pedidos_caixa — Pedido (pré-venda) no caixa (2026-12-02)
- **Gerar pedido (cliente aprovar)** no caixa: com os itens bipados, informa cliente/telefone/CPF-CNPJ/obs. (opcionais) e imprime
  o pedido A4 ("PEDIDO PARA APROVAÇÃO DO CLIENTE — NÃO É DOCUMENTO FISCAL").
- **Baixa na hora:** a mercadoria sai do estoque do caixa (locais do terminal, em ordem) para o novo local **"Separado para
  pedidos"** (`locations.kind = 'reserva'`), por transferência auditada. Sem saldo suficiente, o pedido não é gerado. Não há
  pagamento nem venda nem nota no pedido.
- **Passar no caixa** (Pedidos › pedido aberto): carrega itens e **preços do pedido** (travados); o pagamento e a **NFC-e** saem na
  finalização; a venda (`sales.pos_order_id`) baixa a partir do "Separado" (sem baixar duas vezes). Pedido vira "vendido".
- **Cancelar pedido** (com motivo; quem fez, gerente ou Proprietário): estorno da separação, a mercadoria volta ao local de origem.
  Cancelar a venda de um pedido também devolve a mercadoria ao local de origem.
- Tabelas `pos_orders` (imutável; só uma mudança de situação: vendido ou cancelado) e `pos_order_items` (imutável).
- Aviso do Proprietário: "Pedidos separados aguardando o cliente" (atenção a partir de 3 dias).

## 0056_pedido_previsao_financeiro — valor do pedido no Financeiro (previsão de entrada) (2026-12-02)
- Pedido do caixa ganha **previsão de pagamento** (`pos_orders.expected_payment_date`, padrão hoje; não aceita data passada).
- O valor dos pedidos abertos entra no Financeiro como **previsão de entrada**: soma no "previsto a receber" do **fluxo de caixa**
  (na data prevista) e aparece no painel "Pedidos do caixa — previsão de entrada" em Contas a receber (`GET /finance/order-forecast`).
- **Não** é título a receber nem receita na DRE e não pode ser baixado no Financeiro: o recebimento (com a NFC-e) acontece quando o
  pedido passa no caixa — assim a venda não é contada duas vezes e não há recebimento sem nota. Pedido vendido ou cancelado sai da previsão.

## 0057_pedido_pago_nota_pendente — pedido pago no caixa, nota na entrega (2026-12-02)
- "Gerar pedido" tem duas saídas: **Só separar (cliente vai aprovar)** — como antes — e **Cliente pagou — receber agora**
  (venda para entrega futura): o pedido é gerado (mercadoria separada/baixada) e o pagamento é recebido na hora no caixa
  (venda real, entra no Financeiro e na gaveta), com impressão do **comprovante "PEDIDO PAGO"** ("não é documento fiscal; a nota
  fiscal é emitida e entregue junto com a mercadoria").
- **`sales.fiscal_deferred`**: a NFC-e dessa venda não é enviada na hora; fica **pendente** até "Emitir nota (entrega)" em
  Caixa › Pedidos › Vendidos/pagos (`POST /pos/sales/:id/emit-nfce`, auditado). Só vale para venda de pedido.
- Aviso do Proprietário **"Pedidos pagos com nota fiscal pendente"** (com a emissão ligada; crítico a partir de 1 dia), até a
  NFC-e ser autorizada.

## Cancelamentos somente pelos Proprietários (sem migration) (2026-12-02)
- **Cancelar pedido** do caixa passa a ser só do Proprietário (antes: quem fez o pedido ou o gerente também). Botão oculto para os demais.
- Já eram só do Proprietário: cancelar venda do caixa (cancela a NFC-e junto), cancelar/alterar venda a cliente (cancela a NF-e),
  cancelar abertura de caixa. Não há cancelamento de nota separado da venda.

## Pedido pago no fechamento do caixa (sem migration) (2026-12-02)
- Confirmado e testado: o pedido pago é **venda da sessão** em que foi recebido — entra nos totais por forma da conferência do
  fechamento, o dinheiro entra no esperado da gaveta e o caixa fecha sem diferença. Pedido só separado (sem pagamento) não mexe no caixa.
- Lista de vendas do turno (fechamento e "Vendas") mostra "Pedido nº X" e, se for o caso, "nota pendente".

## Caixa: só "pedido pago" (sem migration) (2026-12-02)
- Para não confundir os caixas, "Gerar pedido pago" é a única opção: separa/baixa a mercadoria, recebe o pagamento na hora
  (venda do dia, entra no fechamento) e a nota sai na entrega (Pedidos › Emitir nota). Removidos da tela "Só separar" e a
  previsão de pagamento.
- Pedido cujo pagamento não foi concluído (ex.: janela de pagamento fechada) fica em Pedidos › "Aguardando pagamento" →
  "Receber pagamento" (também com nota na entrega); o Proprietário pode cancelar. Aviso e painel do Financeiro renomeados.

## Aviso de nova versão nas telas abertas (sem migration) (2026-12-02)
- Telas que ficam abertas o dia todo (caixa) mantinham a versão antiga até recarregar. Agora, a cada 2 minutos e ao voltar para
  a aba, o sistema compara o script publicado (index.html, sem cache) com o carregado; havendo versão nova, mostra a faixa
  "Nova versão do sistema disponível" com o botão **Atualizar agora** (não recarrega sozinho, para não perder venda em andamento).

## 0058_ifood_taxas_pendentes — caixa não trava no pedido iFood (2026-12-02)
- Antes: sem os percentuais do contrato do iFood configurados, o pedido lançado pelo caixa era **recusado** ("peça ao gerente").
- Agora: o pedido entra (estoque baixado, relatório do turno) com **taxas pendentes** (`fees_source = 'pendente'`, comissão e
  taxa zero — nada é inventado) e o Proprietário recebe o aviso "Pedidos iFood sem taxas do contrato" para configurar em
  iFood › Configurações. Com os percentuais configurados, o cálculo segue como antes.

## Caixa: pedido iFood com produtos do estoque e pesquisa que lança na venda (sem migration) (2026-12-02)
- **Aba "Pedido iFood"** (caixa e página iFood): além dos itens do cardápio, agora dá para **bipar** o código (3*código = 3 un.)
  ou **pesquisar** o produto e clicar para incluir. Não bloqueia mais sem cardápio cadastrado nem sem percentuais do contrato
  (taxas pendentes); o gerente pode informar as taxas do pedido.
- **Consultar preço (F3)**: cada item tem "Adicionar à venda". **Buscar (F2)**: Enter lança o primeiro item com preço; item sem
  preço mostra "sem preço — cadastre em Produtos".

## Relatórios de vendas por caixa e por operador (sem migration) (2026-12-03)
- Relatórios › Vendas, com filtros **Caixa** e **Operador** (além do período), exportação Excel/PDF:
  - **Vendas por caixa e dia** e **Vendas por operador e dia**: vendas, dinheiro (já sem o troco), Pix, débito, crédito, outras,
    descontos, total vendido, ticket médio, canceladas (qtd. e valor) e iFood lançado no turno.
  - **Vendas dos caixas (detalhado)**: venda por venda com data/hora, caixa, operador, nº, pagamento, valor, situação, pedido e nota fiscal.
- `GET /reports/options/caixa` (caixas e operadores). Acesso: quem tem relatórios + vendas (Proprietários); operador de caixa não acessa.

## Comprovante de pedido em bobina 80 mm (sem migration) (2026-12-04)
- O comprovante do pedido do caixa ("PEDIDO PAGO Nº X") passa a sair no **formato de bobina térmica 80 mm** (Elgin i8 e
  similares), igual ao recibo do caixa (antes saía em A4): dados da loja, nº do pedido/venda, cliente, itens, total, **formas de
  pagamento e troco**, "NÃO É DOCUMENTO FISCAL" e campo de assinatura. A API do pedido devolve os pagamentos da venda.
- **Correção (impressora térmica):** o Chrome não aceita `@page { size: 80mm auto }` e imprimia na folha padrão (A4/Carta),
  saindo uma folha grande quase em branco. Agora `printHtml` detecta os comprovantes de 80 mm, monta o quadro com 80 mm de
  largura, mede a altura real do conteúdo e define a página com o tamanho exato (80 mm × altura, sem margens). Vale para o
  pedido, o recibo de venda e o cupom NFC-e.

## 0059_correcao_contagem_caixa — troco da abertura no fechamento (2026-12-04)
- Caso real (Caixa 5): abertura com R$ 100 de troco, vendas de R$ 79,49 em dinheiro; esperado R$ 179,49 e o operador informou
  só R$ 79,49 (não contou o troco) → "falta de R$ 100". A regra é a mesma em todos os caixas (troco único em Configurações do caixa).
- **Prevenção:** no passo "Dinheiro na gaveta" o fechamento mostra "Este caixa foi aberto com R$ X de troco — esse valor entra na
  contagem"; se o valor contado for menor que o troco da abertura, pede confirmação antes de seguir (`closing-check` devolve
  `openingCounted`).
- **Correção pelo Proprietário:** "Corrigir contagem do fechamento" no relatório do turno (`POST /finance/cash-sessions/:id/recount`,
  motivo ≥ 10 caracteres, uma vez por sessão). O fechamento original não muda; é lançado um ajuste de caixa (sobra/quebra) pela
  diferença e registrado em `cash_session_recounts` (imutável), com auditoria. O relatório mostra a contagem corrigida e a diferença final.

## Entrada por XML: corrigir item reconhecido errado e reimportar nota estornada (sem migration) (2026-12-05)
- Caso real: item "MONS MANGO LOCO LT 6X473ML" (cód. 9054) foi reconhecido como outro produto e a tela não deixava trocar
  ("já cadastrado"). Agora cada item reconhecido tem: **Usar o reconhecido**, **Não é esse — é outro produto já cadastrado** ou
  **Não é esse — cadastrar produto novo** (`createNew`). O código do fornecedor passa a apontar para o produto escolhido.
- **GTIN no produto certo:** ao dizer que o item reconhecido não é aquele produto, o GTIN da nota sai do produto errado (que fica
  "sem GTIN" nas Notificações) e vai para o produto novo ou para o escolhido (se ele ainda não tiver código). Auditoria
  `product.gtin_moved` / `product.gtin_set`.
- **Correção:** reimportar uma nota **estornada** dava "Registro duplicado" (a chave de idempotência continuava a da importação
  estornada). Agora cada reimportação após estorno usa chave própria.
- Notas recebidas: atalho "Estornar…" em cada linha (abre o pedido, onde fica o botão de estorno).
- Estornar a nota de um pedido **gerado pelo XML** (sem outro recebimento ativo) cancela esse pedido junto.
- **Unidades por embalagem automáticas:** item da nota em caixa/fardo (CX, FD…) com cadastro em UN (ou produto novo) tem o fator
  lido da descrição — "LT 12X310ML" = 12, "PET 9X2L" = 9, "15X500" = 15 — com aviso "lido da descrição: confira". Antes ficava 1
  (entrava 1 lata por caixa e o custo unitário saía o da caixa).

## Caixas abertos: acompanhamento pelos Proprietários (sem migration) (2026-12-05)
- Financeiro › Caixa: cada caixa aberto mostra sessão, **quem abriu e quando**, troco da abertura, **vendas do turno até agora**
  (quantidade e total) e o dinheiro esperado na gaveta; botão **"Acompanhar turno (vendas ao vivo)"** abre o relatório do turno
  em andamento (por forma de pagamento, cada venda, iFood, sangrias/suprimentos), atualizado a cada 30 s.
- `GET /finance/accounts` devolve `open_session` (nº, abertura, operador, troco, vendas e total).

## Agenda: corrigir ou apagar itens errados (sem migration) (2026-12-05)
- Cada item do dia ganhou ações conforme a origem:
  - **Evento:** "Editar / excluir" (como antes).
  - **Conta a pagar/receber:** "Abrir / alterar" abre a própria conta no Financeiro (`?titulo=`), onde se altera vencimento/valor ou
    cancela com motivo. Conta de venda a cliente: orienta a usar "Alterar venda".
  - **Aluguel de carrinho avulso:** "Devolução" e "Cancelar" (com motivo) direto na agenda. Aluguel que faz parte de uma venda a
    cliente não é cancelado por aqui (a API recusa): altera-se ou cancela-se pela venda.
- Nada é apagado de verdade: cancelamentos ficam no histórico com motivo e usuário.

## 0060_correcao_custo_medio (2026-12-05)
- **O quê:** `product_cost_history` ganha `reason` e `changed_by`; nova rota `POST /products/:id/avg-cost`
  (somente Proprietário, motivo ≥ 10 caracteres). Cadastro do produto avisa quando o custo médio difere
  mais de 50% do custo de aquisição (causa típica: XML com o preço da caixa lançado como 1 unidade).
- **Impacto:** colunas novas e anuláveis; registros antigos preservados. Restrição: registro sem movimento
  de estoque exige motivo e autor.
- **Garantias:** histórico de custo continua imutável (correção = novo registro); auditoria
  `product.avg_cost_corrected`; estoque e lançamentos financeiros não são alterados.

## Rentabilidade — Fase 7 (2026-12-06, sem migration)
- **O quê:** módulo `profitability` (`GET /profitability?from&to&idleDays`) e tela "Rentabilidade":
  margem por produto/categoria/canal, giro e cobertura de estoque, valor parado e ponto de equilíbrio.
- **Fontes:** receita = valor líquido dos itens vendidos (vendas concluídas); custo = custo médio gravado na
  baixa de estoque da própria venda; estoque pelo custo médio atual; ponto de equilíbrio a partir do DRE gerencial.
- **Acesso:** `reports.view` + `products.view_cost`; ponto de equilíbrio também exige acesso financeiro.
- **Garantias:** somente leitura; itens sem custo e divergências com o financeiro aparecem como ressalva
  (nada é estimado sem aviso).

## 0061_troca_caixa — Troca de produto depois do pagamento (2026-12-07)
- **O quê:** forma de pagamento interna `troca` ("Crédito de troca", inativa para escolha manual, tPag 05);
  sequência `pos_exchange_number_seq`; tabelas `pos_exchanges` (venda original, venda nova única, crédito > 0,
  movimentação de devolução única, motivo, autor) e `pos_exchange_items` (produto, quantidade, preço pago, custo histórico).
- **Fluxo:** no caixa, "Troca de produto" (pelo nº do recibo ou pela lista de Vendas) escolhe o que o cliente devolve;
  o crédito (valor efetivamente pago pelo item, com desconto rateado) abate a nova venda e o cliente paga só a diferença.
  O item devolvido volta ao estoque por `devolucao_cliente` (mesmo local e lote da baixa original). A venda original
  não é alterada. Crédito maior que a nova venda é recusado (devolução em dinheiro = cancelamento pelo Proprietário).
  Vendas envolvidas em troca não podem ser canceladas isoladamente.
- **Reflexos:** o pagamento `troca` fica fora da consolidação em contas a receber, da conciliação, dos totais
  de vendas (painel) e de "outros" no relatório de fechamentos; a rentabilidade lança a devolução como linha negativa.
- **Caixa (sem migração):** pagamento em 2 formas explícito ("Cliente vai pagar em 2 formas"), com troco quando a 2ª é dinheiro.
- **Impacto:** somente tabelas e registros novos; nenhum dado existente alterado.
- **Garantias:** `pos_exchanges` e `pos_exchange_items` imutáveis (trigger); devolução limitada ao saldo não devolvido
  de cada item (venda original travada com FOR UPDATE); idempotência pela chave da nova venda.

## 0062_estoquista_precos — Estoquista edita produtos e preço de venda (2026-12-09)
- **O quê:** o perfil `ESTOQUISTA` recebe `products.manage` (cadastro de produtos e preço de venda). Descrição do perfil atualizada.
- **Limites mantidos:** sem `products.view_cost`, a API descarta qualquer alteração de custo enviada por ele e não mostra custo;
  finalizar contagem, estoque inicial, ajuste e estorno continuam com Gerente/Proprietário (`stock.adjust`) — segregação de funções.
  Ele já tinha entrada por compra (`stock.move`), contagem (`stock.count`) e perdas (`stock.loss`).
- **Impacto:** só uma linha em `role_permissions`; nenhum dado alterado. Toda troca de preço continua em `product_price_history` (imutável), com o usuário.

## 0063_estoquista_ajuste — Estoque unificado e correção de quantidade (2026-12-14)
- **O quê:** o perfil `ESTOQUISTA` recebe `stock.adjust` (por decisão do proprietário: "estoquista e proprietários"). Passa a corrigir
  quantidade, finalizar contagem, lançar estoque inicial e estornar movimentação. Continua sem ver custo (`products.view_cost`).
- **API (sem tabela nova):** `POST /stock/set-quantity` — informa a quantidade contada de um produto num local; o sistema calcula a
  diferença e grava um `ajuste_inventario` (referência `CORRECAO-SALDO`) com motivo obrigatório (≥ 5 caracteres), saldo do sistema e
  contado no histórico. Diferença zero não gera lançamento; idempotente pela chave.
- **Web:** Produtos, Estoque e Inventário viram uma só página "Estoque e produtos" (`/estoque`), com Entrada, Saída, Corrigir e Editar
  na linha do produto e abas Histórico, Contagens e Validades. `/produtos` e `/inventario` redirecionam.
- **Impacto:** uma linha em `role_permissions` e a descrição do perfil; nenhum dado alterado. Nada é sobrescrito: a correção é uma
  movimentação nova, imutável, com usuário e auditoria, e pode ser estornada.

## (sem migração) — Estoque central baseado nos freezers (2026-12-15)
- **Corrigir quantidade em freezer/carrinho:** opção (marcada por padrão) "Zerar o estoque central deste produto". O saldo livre do
  central vira zero num `ajuste_inventario` separado (referência `ZERA-CENTRAL`), na mesma transação da correção.
- **Contagem completa de freezer:** ao finalizar, opção (marcada por padrão) de zerar o central dos produtos contados.
- **Pendentes:** `GET /stock/central-pending` lista os produtos que ainda têm saldo no central; a página "Estoque e produtos" avisa e
  pergunta se quer zerar; `POST /stock/central-zero` (stock.adjust, motivo obrigatório, idempotente) zera os escolhidos.
- **Caixa:** o aviso mostra os caixas que dão baixa só no central; o proprietário/gerente pode, ali, fazer o caixa dar baixa nos
  freezers (ordem do cadastro) e no central por último (`PATCH /pos/terminals/:id`, já existente, auditado).
- **Garantias:** nada é apagado; quantidade reservada no central não é tocada; cada zeragem pode ser estornada no Histórico.

## (sem migração) — Estoque central = total dos freezers (2026-12-15)
- **Regra do negócio (proprietário):** picolé e sorvete estão sempre em algum freezer; o "estoque central" não é um local físico,
  é a soma dos freezers. O saldo próprio do central só guarda o que ainda não foi atualizado pela contagem (dado do sistema antigo).
- **Página do freezer:** botão "Atualizar quantidade" (e "Atualizar" em cada produto) usa a correção com zeragem do central;
  "Adicionar" (entrada) e transferência para freezer ganham a opção, marcada por padrão, de zerar o central dos produtos lançados
  (`POST /stock/movements` com `zeroCentral`, exige `stock.adjust`, mesma transação, idempotente).
- **Exibição:** `GET /locations` traz `freezers_total` no central; `GET /stock/freezer-totals` dá o total por produto e em quais
  freezers está (custo oculto para quem não vê custo). O cartão e a página do central mostram esse total; o que está só no central
  aparece à parte, com link para revisar e zerar.
- **Impacto:** nenhuma tabela alterada; nada é apagado.

## (sem migração) — Saídas e entradas pelos freezers (2026-12-15)
- **Saídas (caixa, iFood, venda a cliente, baixa a preço de custo):** onde o local é o "estoque central", a baixa sai dos freezers
  na ordem do cadastro e, por último, do saldo antigo do central (`expandCentral`/`distributeOut` em `stock/freezer-first.ts`).
  Locais já escolhidos (um freezer específico, carrinho) não mudam. Falta de saldo continua bloqueando, com mensagem clara.
- **Telas de venda a cliente e baixa a custo:** a opção do central aparece como "Todos os freezers (estoque central)" e o saldo
  mostrado é o total dos freezers.
- **Entradas (recebimento de pedido e importação de NF-e):** a tela exige escolher em qual freezer a mercadoria foi guardada.
  A API mantém o destino padrão para integrações antigas.
- **Testes antigos ajustados:** onde mediam "o estoque central", passam a medir o total (central + freezers), que é a nova regra.
- **Impacto:** nenhuma tabela alterada; histórico intacto.

## (sem migração) — Financeiro: Contas do mês e lembrete de vencimento (2026-12-15)
- **Aba "Contas do mês"** (Financeiro): contas a pagar mês a mês (◀ ▶), com totais do mês, já pago, em aberto e vencido; filtro
  Todas / Em aberto / Pagas; "Marcar como paga" usa a baixa existente (escolhe a conta de onde saiu o dinheiro); "Nova conta".
  Contas de meses anteriores que ficaram sem pagar aparecem no mês atual, em vermelho.
- **Cores:** vermelho = vencida; amarelo = vence em até 2 dias (hoje, amanhã, em 2 dias); verde = paga, com data e conta.
- **Lembrete:** faixa no topo do Financeiro e do Dashboard com as vencidas (vermelho) e as que vencem em até 2 dias (amarelo).
- **API:** `GET /finance/installments` passa a trazer `paid_at` e `paid_account` (último pagamento não estornado).
- **Impacto:** nenhuma tabela alterada; pagamentos continuam imutáveis e corrigidos só por estorno.

## 0064_extrato_bancario — Financeiro: importação do extrato do banco (2026-12-15)
- **O quê:** `bank_statement_imports` (cada arquivo importado: conta, banco, agência/conta lida do arquivo, período, saldo final do banco),
  `bank_statement_lines` (cada lançamento do banco: data do lançamento, data da operação, tipo, remetente/destinatário, documento,
  entrada/saída, valor, saldo após), `bank_line_links` (vínculo da linha com o movimento do financeiro: conferido, lançado, baixa ou
  transferência) e `bank_counterparty_rules` (regras por nome: grupo do filtro, nome exibido e categoria sugerida).
- **Formatos:** Bradesco "Excel (.XMLS)" (planilha XML; lê também "Últimos Lançamentos"; ignora SALDO ANTERIOR, Total e a tabela de
  saldos do Invest Fácil) e OFX de qualquer banco.
- **Sem duplicidade:** chave única por conta (data + documento + sentido + valor; no OFX, o FITID). Reenviar o mesmo período ou um
  extrato sobreposto só acrescenta o que é novo. O mesmo extrato (agência/conta) não pode ir para outra conta do sistema.
- **Sem contar duas vezes:** ao importar, a linha que tem um único movimento correspondente no financeiro (mesma conta, sentido e valor,
  data até 3 dias antes/1 depois) é apenas conferida. As demais ficam "fora do financeiro" até o usuário escolher: lançar como
  receita/despesa (cria a conta já paga na data do extrato), dar baixa numa conta a pagar/receber existente (com taxa da maquininha
  ou juros), transferência entre contas da empresa (não entra no resultado) ou apontar o movimento que já existe.
- **Filtro/relatório:** de onde veio (maquininhas por adquirente — Cielo, Stone, Rede, Getnet…; Pix de clientes; transferências
  próprias; rendimentos) e para onde foi (aluguel, salários, fornecedores, contas de consumo, impostos, boletos, tarifas, Pix enviado);
  entradas por dia da semana (pela data da operação); saldo do banco × saldo no sistema.
- **Garantias:** imports e linhas imutáveis (trigger); vínculo vale enquanto o movimento não for estornado (estornar o lançamento
  devolve a linha para "pendente"); desfazer conferência exige motivo e é auditado; tudo auditado.
- **Privacidade:** o arquivo do banco não é guardado (só as linhas); nenhum extrato real no repositório (testes com dados fictícios).
- **Impacto:** somente tabelas novas; nada existente alterado.

## 0065_socios_no_extrato — Extrato do banco: sócios e empresa (2026-12-15)
- **O quê:** novo grupo do DRE `aporte_socios` (receita que NÃO é resultado: entrada de capital do sócio); categorias
  "Aporte de sócios" (fora do DRE), "Retirada de sócios" (distribuição de lucros, fora do DRE) e "Pró-labore" (despesa de pessoal),
  criadas só se não existirem; grupo "Sócios (aportes e retiradas)" no filtro do extrato.
- **Reconhecimento automático:** Pix de/para quem está cadastrado na aba Sócios vira grupo "Sócios" (nome comparado por palavras:
  o banco corta o nome e às vezes inclui "da/de"); a razão social da empresa (Configurações) reconhece transferências entre contas
  próprias também pelo primeiro nome distintivo (ex.: outra razão/nome fantasia da mesma empresa).
- **Aporte pelo extrato:** ao lançar o Pix do sócio como "Aporte de sócios", o Proprietário pode registrar também o investimento na
  aba Sócios (mesma operação, auditada, sem duplicar).
- **Impacto:** CHECKs de `financial_categories` e `bank_counterparty_rules` ampliados (nenhum valor existente deixa de ser aceito);
  DRE e tendência de despesas passam a manter "aporte de sócios" fora do resultado. Nenhum dado alterado.

## 0066_fechamento_blocos — Financeiro: "Entradas e saídas" da operação, fechada em blocos (2026-12-15)
- **Regra do negócio:** a empresa foi assumida numa data (definida pelo Proprietário; caso real: 08/11/2026) com caixa R$ 0 e
  dívidas R$ 0. A análise mostra só o que a OPERAÇÃO gerou desde então.
- **Nova aba "Entradas e saídas"** (Financeiro): blocos de semana, quinzena ou mês com entradas por origem (categoria) e por forma de
  pagamento, saídas por categoria, resultado do bloco, caixa gerado acumulado, dívidas novas, contas a pagar/receber em aberto no fim
  do bloco (considerando só pagamentos até aquela data) e posição da operação (caixa gerado + a receber − a pagar).
- **Fora da operação:** sócios (aporte e retirada/distribuição — a dívida entre sócios é assunto deles), transferências entre contas
  da empresa, sangria/suprimento e movimentos estornados (original + estorno se anulam).
- **Fechamento:** `finance_block_closures` guarda a fotografia imutável do bloco (quem, quando, observação). Se depois entrar um
  lançamento atrasado ou estorno com data no período, o bloco aparece como "Fechado — mudou depois" com a diferença campo a campo;
  fechar de novo exige o motivo. Avisa quando há lançamentos do extrato do banco do período ainda pendentes.
- **Configuração:** `app_settings` chave `finance.operation` (data de início), alterável só pelo Proprietário (auditado).
- **Impacto:** somente tabela nova; nenhum lançamento é alterado pelo fechamento.

## Relatório de reposição do estoque (sem migração) — 2026-12-15
- **O quê:** botão "Relatório de reposição" e aba "Reposição / inventário" no Estoque: todos os produtos ativos com o saldo
  total (soma de todos os freezers e depósitos), mínimo, já pedido (pedidos de compra abertos), saídas dos últimos 30 dias,
  sugestão de compra e último fornecedor. Exporta Excel e imprime.
- **Regra de alerta:** picolé abaixo de 300 un. e sorvete abaixo de 10 un. (padrão; ajustável). Tipo reconhecido pela categoria
  ou pelo nome (PICOLÉ / SORVETE, POTE, MASSA, BALDE, GELATO). Se o cadastro do produto tiver mínimo próprio maior, vale o maior.
  Situações: em falta (saldo ≤ 0), comprar (abaixo do mínimo), perto do mínimo (até 20% acima), OK, sem mínimo.
- **Sugestão:** até o estoque máximo (ou 2× o mínimo) − saldo − já pedido, arredondada para caixa fechada. A "Sugestão de compra"
  de Compras passou a usar a mesma regra (antes só o mínimo do cadastro).
- **Configuração:** `app_settings` chave `stock.reorder` {picole, sorvete, nearPercent}; alteração exige `stock.adjust` ou
  `products.manage` e fica na auditoria. Custos ocultos para quem não tem `products.view_cost`.
- **Impacto:** nenhuma tabela nova ou alterada; relatório somente leitura.

## 0067_faturamento_pdv — vendas do caixa na análise de entradas e saídas (2026-12-15)
- **O quê:** `pdv_revenue_imports` e `pdv_revenue_days` (imutáveis): importação do relatório de faturamento diário do PDV
  (XML, ex.: "fat028" — quantidade de vendas e valor total por dia e por caixa). O arquivo é recusado se a soma dos dias não
  bater com o total do caixa e o total geral do próprio relatório, se tiver data no futuro ou dia repetido.
- **Reimportação:** mesmo arquivo é ignorado (hash); dia com valor diferente cria nova importação e vale a mais recente — a
  anterior continua no histórico e a troca fica na auditoria (antes/depois por dia).
- **Análise "Entradas e saídas":** cada bloco passa a mostrar VENDIDO (faturamento por competência: relatório do caixa e, nos
  dias sem relatório, as NFC-e do PDV), quantidade de vendas, ticket médio, recebido de vendas no caixa/banco, resultado pelo
  faturamento (vendido + outras entradas − saídas pagas) e "vendido e ainda não visto no caixa/banco" (acumulado). Dias antes
  da data de início ficam guardados, mas fora da análise. O vendido NÃO soma em "Entrou" (seria contar a venda duas vezes).
- **Fechamento:** a fotografia do bloco passa a guardar o vendido; relatório corrigido depois aparece como diferença.
- **Motivo:** a posse foi em 05/11/2026 e o extrato do banco disponível começa em 24/11/2026; o relatório do caixa cobre o período.
- **Impacto:** somente tabelas novas; nenhum lançamento financeiro é criado pela importação.
- **Base das entradas de vendas (opção do Proprietário, `finance.operation.salesBasis`, auditada):** "Relatório do caixa" faz
  o valor vendido contar como dinheiro que entrou no dia da venda (para períodos sem extrato do banco); nesse modo os
  recebimentos de vendas lançados no financeiro e as vendas a receber não somam de novo. "Dinheiro recebido" (padrão) conta
  o que efetivamente caiu no caixa/banco. Não cria lançamento — muda só a leitura da análise; o fechamento grava a base usada.

## Regra alterada: aportes dos sócios entram no fluxo da empresa (sem migração) — 2026-12-15
- **Decisão do Proprietário:** na análise "Entradas e saídas", aporte de sócio passa a contar como ENTRADA e retirada/distribuição
  como SAÍDA (dinheiro que efetivamente entrou/saiu da empresa), e os valores continuam destacados em cada bloco.
- **Não muda:** o DRE (aporte é capital, não receita; retirada não é despesa) e as dívidas da operação (contas entre sócios
  continuam fora). Nenhum lançamento é alterado.
- **Efeito em blocos já fechados:** os que tinham aporte/retirada aparecem como "Fechado — mudou depois"; fechar de novo exige
  o motivo (ex.: "mudança da regra dos aportes").

## 0068_socio_repassa_vendas — sócio com maquininha no nome dele (2026-12-15)
- **O quê:** `partners.receives_company_sales` (padrão falso). Marcado pelo Proprietário na aba Sócios ("maquininha no nome
  dele?"), com motivo e auditoria.
- **Efeito:** no extrato do banco, o Pix desse sócio para a empresa passa a ser classificado como "Maquininhas e Pix das
  vendas" (repasse de vendas), não como aporte. Pagamentos da empresa ao sócio continuam em "Sócios".
- **Motivo:** parte das maquininhas está no CPF de um sócio; o dinheiro cai na conta dele e é repassado à empresa. Tratar como
  aporte inflaria o capital dos sócios e, com o vendido do relatório do caixa, contaria a mesma venda duas vezes.
- **Impacto:** coluna nova com padrão; nenhum lançamento alterado.
- **Ajuste (mesma data):** a marcação passou a ser "Pix dele para a empresa é venda?" — cobre também o sócio que paga, por
  Pix, o que consome na loja (é venda como a de qualquer cliente). No extrato: "Vendas — Pix de <sócio> (sócio)". Um aporte de
  verdade desse sócio pode ser ajustado na própria linha ("Resolver" › categoria Aporte de sócios).

## 0069_conferencia_saldo_real — conferir com o saldo real (2026-12-15)
- **O quê:** `finance_reality_checks` (imutável). Em "Entradas e saídas", o Proprietário informa numa data o que existe de
  verdade: saldo real de cada conta, outros valores fora do sistema (ex.: gaveta, conta não cadastrada), a receber e dívidas
  reais. Posição real = saldos + a receber − dívidas (a empresa começou com R$ 0).
- **Comparação na mesma fotografia:** saldo de cada conta no sistema NA DATA (saldo inicial + movimentos até a data), posição da
  operação calculada pelo sistema na data (a análise passou a aceitar uma data-limite), a receber e a pagar do sistema;
  diferença "a explicar" por conta e no total. Aportes/retiradas do período e a base das vendas ficam registrados.
- **Garantias:** não cria nem altera lançamento; data entre o início da operação e hoje; só o Proprietário registra; auditado.

## Pedido de venda sem valor fiscal — Vendas a clientes (2026-12-16)
- **O quê:** no detalhe da venda a cliente, botão "Imprimir pedido (sem valor fiscal)": documento A4 com dados da loja, do
  cliente (razão social, CNPJ/CPF, IE, endereço, contato), produtos (código, descrição, un., qtd., preço, desconto, total),
  totais, forma de pagamento, entrega, vencimentos, observações e quadro de aceite com declaração de recebimento e
  reconhecimento do valor + linhas de local, data, assinatura e nome/CPF de quem assina.
- **Garantias:** sem migração; não cria, altera nem substitui documento fiscal — o próprio pedido diz "documento sem valor
  fiscal" e remete à NF-e da venda (nº, série e chave quando autorizada; "homologação" quando for o caso). Venda cancelada sai
  com a marca "VENDA CANCELADA". A opção de vender sem nota continua inexistente.

## 0070_produto_so_central — produto que fica só no estoque central (2026-12-16)
- **O quê:** `products.central_only` (padrão: não). Para produtos que não vão para freezer (ex.: bebidas). Marca-se no
  cadastro do produto ("Fica só no estoque central") ou direto no aviso "Produtos ainda no estoque central" (botão
  "Fica só no central"; lista dos marcados com "Desmarcar"). Rota `POST /stock/central-only` (Estoquista, Gerente ou
  Proprietário), auditada (`product.central_only_on/off`).
- **Efeitos:** o produto marcado sai do aviso "ainda tem saldo no estoque central — quer zerar?"; nenhum atalho de
  "zerar o central" (aviso, correção em freezer, entrada em freezer, contagem completa de freezer) mexe no saldo dele;
  o "estoque central" exibido como total dos freezers passa a somar também o saldo do central desses produtos.
- **Garantias:** não cria nem altera movimentação; contagem e correção pelo inventário do próprio central continuam
  normais. Desmarcar devolve o produto ao aviso.

## 0071_vendas_historicas — NFC-e de mês fechado + Análise de vendas (2026-12-18)
- **O quê:** `sales.historical` (padrão: não) e índice `(status, sold_at)`. Importação de NFC-e com a opção **"Vendas antigas
  (período já fechado)"** (`historical: true` em `POST /pdv/import/nfce`): a venda entra nos relatórios e na Análise de
  vendas, mas **não baixa estoque** (o saldo atual já foi conferido pela contagem dos freezers depois dela) e **não entra na
  consolidação diária** (não gera conta a receber: o dinheiro já entrou e o faturamento do período já está no Financeiro pelo
  relatório do caixa). A tela marca a opção sozinha quando as notas são de mais de 2 dias atrás.
- **Importação do .zip:** a tela aceita o pacote do mês mandado ao contador (lê só os .xml, ignora os PDF) e envia em partes
  de 200 arquivos; reenviar não duplica nada.
- **Nota cancelada baixada depois do cancelamento** (XML com situação 101/151 no lugar da autorização): entra como venda
  **cancelada** (antes era rejeitada e o evento de cancelamento ficava como pendência aberta). Um XML que tinha sido rejeitado
  (ex.: CNPJ não cadastrado) pode ser reenviado e passa a ser processado; o conteúdo bruto não é regravado.
- **Análise de vendas** (`/analise-vendas`; API `GET /sales/analysis`, `/sales/analysis/ranking`, `/sales/analysis/xlsx`;
  permissão `sales.view`, custo/lucro só com `products.view_cost`): por mês — faturamento × mês anterior, vendas, ticket, itens,
  média por dia; produtos que mais e menos saem (quantidade, valor, preço médio, custo, lucro por unidade, lucro e margem);
  dias da semana (média dividida pelo número de dias daquele tipo no mês), horários e mapa dia × hora (para a escala da
  equipe); melhores/piores dias; formas de pagamento; ranking mês a mês (6 meses); planilha Excel.
- **Custo do lucro por produto:** o gravado na baixa da própria venda; sem baixa (vendas antigas), o **custo médio vigente na
  data da venda** (histórico de custo formado pelas notas de entrada); sem histórico, o custo atual do cadastro — a origem
  aparece em cada linha. Produto da nota sem vínculo com o cadastro aparece pelo nome, sem custo, com aviso para vincular.
- **Cobertura:** quando o relatório do caixa (fat028) do mês está importado, a análise mostra quantas vendas e quanto valor do
  relatório não têm NFC-e correspondente.
- **Garantias:** só leitura (a análise não lança nada); vendas canceladas fora do faturamento; nenhum dado real no repositório
  (testes com NFC-e fictícias).

## Caixa: quantidade digitável + termo de locação do carrinho por venda (2026-12-18) — sem migração
- **Caixa (PDV):** além do − e +, a quantidade de cada item é um campo digitável (Enter ou sair do campo confirma; Esc
  desfaz; inteiro de 1 a 9999; valor inválido mantém a quantidade anterior). Enquanto o campo está em uso, o leitor de código
  não "rouba" o cursor; ao confirmar, o cursor volta ao leitor. Pedido aprovado carregado continua com os itens travados.
- **Vendas a clientes — "Termo de locação do carrinho":** na venda que alugou carrinho (locação não cancelada), botão que
  imprime o termo de entrega e locação em A4, todo preenchido: locadora (dados da empresa), locatário (cadastro do cliente),
  carrinho, data de entrega (retirada) e devolução, nº de dias, valor (com extenso) e forma de pagamento (na NF-e como outras
  despesas ou à parte, com as parcelas), estado do carrinho na entrega ("ótimas condições"), pedido vinculado (produtos,
  quantidades e total), condições (CC arts. 565, 569 e 575), local/data e assinaturas da locadora, do locatário e de duas
  testemunhas (CPC art. 784, III), mais o quadro de devolução para preencher no recebimento.
- **API:** o detalhe da venda (`GET /wholesale/sales/:id`) passa a trazer `cart_name`, `cart_number` e `rental_number` no
  `cart_rental` (só leitura).
- **Garantias:** só impressão — nada é gravado; dados vêm do cadastro e da venda (nada inventado).
- **Ajuste (2026-12-19):** o termo de locação passa a incluir os acessórios que vão com o carrinho — **1 sombrite e 1 base do
  sombrite** — no bem locado, no quadro de estado na entrega, na declaração de recebimento, na cláusula de danos/extravio e no
  quadro de devolução.

## 0072_estoque_central_principal — estoque central volta a ser o estoque principal; freezers só organização (2026-12-20)
- **O quê:** tabela nova `freezer_map (location_id, product_id, quantity ≥ 0, updated_by, updated_at)` — o **mapa** do que está
  guardado em cada freezer, só para organização (não é estoque e não entra em custo, venda, compra ou NF-e). Configuração
  `stock.central_main` em `app_settings`.
- **Unificação (uma vez, só o Proprietário):** em Estoque e produtos › "Unificar no estoque central", com prévia por freezer.
  Lança **uma transferência** (`UNIFICA-CENTRAL`, idempotente, com lotes e custo preservados) de todo o saldo livre dos freezers
  para o central — central = saldo que já estava no central + soma dos freezers; freezers ficam zerados no estoque oficial.
  O mapa de cada freezer já nasce preenchido com o saldo daquele momento. Os caixas que davam baixa em freezers passam a dar
  baixa no central. Auditoria `stock.central_main_on`.
- **Depois da unificação:** vendas (caixa, iFood, vendas a clientes), compras, NF-e de entrada, contagens, correções e
  saídas a preço de custo usam só o estoque central. Lançamento manual para um freezer é recusado (422); devoluções
  automáticas (troca/cancelamento) que apontariam para um freezer vão para o central. As funções da regra antiga
  ("zerar o central", "pendências do central", contagem de freezer) ficam desligadas. A tela do freezer mostra o mapa
  ("Adicionar ao mapa"/"Atualizar", com auditoria `freezer_map.set`) e o histórico.
- **Impacto e preservação:** nada é apagado; o histórico de movimentações fica como está e a transferência pode ser
  estornada pelo Histórico. Sem a unificação, o sistema segue na regra antiga.

## 0073_aluguel_carrinho_no_caixa — caixa aluga carrinho junto com a venda (2026-12-20)
- **O quê:** coluna `cart_rentals.renter_address` (endereço do locatário, para o termo). No caixa, botão **"Alugar carrinho"**:
  locatário (nome e CPF/CNPJ obrigatórios, telefone e endereço), datas de retirada e devolução, carrinho livre no período
  (`GET /pos/carts/availability`, permissão do caixa), valor e forma de pagamento do aluguel.
- **Regras:** o aluguel **não entra na NFC-e** (locação de bem móvel não é venda de mercadoria — STF, Súmula Vinculante 31):
  vira conta a receber própria na categoria "Aluguel de carrinhos". Em dinheiro, é quitada na hora na conta do caixa (entra na
  gaveta e na conferência do fechamento); em Pix/cartão, fica a receber para o dia. Mesma trava de dias sobrepostos de
  Carrinhos/Vendas a clientes. Não se combina com troca, pedido ou venda depois do fechamento. Auditoria na própria venda.
- **Termo de locação:** botão no recibo e em Vendas › "Termo CARR-xx" — mesmo modelo de Vendas a clientes (com 1 sombrite e
  1 base do sombrite), vinculado à venda do caixa, com o pagamento do aluguel descrito.
- **Cancelamento da venda (Proprietário):** estorna o recebimento do aluguel, cancela a conta e cancela a reserva do carrinho.

## Entrada de NF-e também pelo PDF (DANFE) — sem migração (2026-12-20)
- **O quê:** a entrada de mercadoria por NF-e aceita, além do XML, o **PDF do DANFE** (`POST /purchases/nfe/preview|commit`
  com `pdf` em base64 no lugar de `xml`; um dos dois). Leitor novo `danfe.parser.ts` (pdfjs, já usado no inventário em PDF),
  para o modelo clássico em colunas e o modelo novo com IBS/CBS.
- **Conferências (nada é inventado):** número, série, modelo e CNPJ do emitente vêm da **chave de acesso** (dígito
  verificador conferido); exige o **protocolo de autorização** impresso; PDF de **homologação/"sem valor fiscal"** é recusado;
  cada item confere quantidade × valor unitário; a **soma dos itens tem de bater com o valor total dos produtos** — se não
  bater, o PDF é recusado e o sistema pede o XML. Mesma trava de nota já importada (pela chave), com o XML ou com o PDF.
- **Limites do PDF:** o DANFE costuma não trazer o GTIN de todos os itens; esses itens são reconhecidos pelo código do
  fornecedor (notas anteriores) ou cadastrados com aviso de "sem GTIN". A tela avisa que o documento fiscal é o XML e que o
  destinatário deve guardá-lo (Ajuste SINIEF 07/05), e marca a nota como "lida do PDF (DANFE)" com o protocolo.
- **Registro:** observação do recebimento e auditoria `purchase.nfe_imported` com `source: 'pdf'` e o protocolo.
- **Testes:** DANFEs **fictícios** gerados por `apps/api/test/fixtures/gerar-danfe-ficticio.cjs` (clássico, IBS/CBS,
  homologação e soma divergente). Nenhum PDF real vai para o repositório.

## DANFE em PDF: modelo de várias folhas e item com desconto já abatido — sem migração (2026-12-20)
- **Problema:** DANFE de NF-e da fábrica (4 folhas) era recusado com "Valor total da nota não encontrado no PDF": as folhas
  1 a 3 imprimem os totais como `*****` e só a última traz os valores; o leitor olhava apenas a primeira ocorrência.
- **Correções no `danfe.parser.ts`:** procura o rótulo em **todas as folhas** e só aceita valor monetário; rótulos com
  palavras separadas são reunidos; protocolo com data `dd-mm-aaaa`; cidade no formato `BAIRRO - CIDADE/UF`; CEP `CEP: 00000000`;
  código do produto no começo da descrição (`24033 - PICOLÉ ...`) quando não há coluna de código; `[NCM x] [cClassTrib y]`
  num único texto.
- **Valor do item líquido do desconto:** alguns emissores imprimem o "VLR TOTAL" do item já com o desconto (soma dos itens =
  produtos − desconto). Só nesse caso, e só se quantidade × unitário somar exatamente o total dos produtos, o sistema
  registra o valor bruto e o desconto de cada item (como no XML, `vProd`/`vDesc`) e avisa na prévia. Fora disso, a trava de
  soma divergente continua recusando o PDF.
- **Testes:** novo DANFE fictício `danfe-ficticio-fabrica.pdf` (2 folhas, `*****` na primeira, à vista, desconto nos itens).

## Entrada por NF-e: reconhece produto já cadastrado pelo nome — sem migração (2026-12-20)
- **Problema:** no DANFE em PDF da fábrica (sem GTIN) e na 1ª nota de um fornecedor, nenhum item era reconhecido: o sistema
  só procurava pelo GTIN, pelo código do fornecedor (gravado em notas anteriores) ou pelo código interno.
- **Agora:** item **sem GTIN** e sem código conhecido é procurado nos produtos ativos **pelo nome**:
  - **"pelo nome"** — nome igual, sem acento/pontuação/maiúsculas e ignorando a unidade no fim ("PICOLE FRUTA UVA UN");
  - **"pelo nome parecido — confira"** — todas as palavras do nome mais curto estão no outro (aceita abreviação de 3+
    letras: MEX = MEXICANO), os números (2L, 1L, 500ML) são iguais e só há um candidato claro; a prévia mostra aviso.
    Sabor diferente não casa ("POTE 2L CROCANTE" ≠ "POTE 2L BRIGADEIRO").
- O usuário continua podendo trocar o produto na prévia. Ao confirmar, o código do fornecedor fica gravado para o produto
  escolhido, e as próximas notas são reconhecidas pelo código.
- Item com GTIN que não existe no cadastro continua sendo produto novo (o GTIN da nota prevalece sobre o nome).

## 0074 — Venda do caixa sem saldo deixa o estoque negativo (2026-12-21)
- **Antes:** venda do caixa com saldo insuficiente passava, mas a baixa da venda inteira ficava "pendente" (nada saía do
  estoque) até alguém dar entrada e reprocessar.
- **Agora:** o cliente já levou o produto, então a venda do caixa **baixa sempre**: o que houver de saldo sai normalmente e o
  que faltar sai do **estoque central**, cujo saldo fica **negativo** até a entrada da NF-e (a entrada soma no mesmo saldo e
  o regulariza). A movimentação de venda registra tudo o que saiu e o motivo informa os itens vendidos sem saldo.
- **Banco (migration 0074):** `stock_balances.quantity` pode ser negativo **só no saldo sem lote**; saldo com lote (validade)
  continua nunca negativo; reserva só sobre saldo positivo.
- **Continua bloqueado sem saldo:** transferência, perda/avaria/vencido, ajuste, lançamento manual, venda a cliente, iFood e
  importação do PDV — só a venda do caixa (lançada pelo sistema, tipo `saida_venda`) aceita negativo.
- **Disponível líquido:** a checagem de saldo passou a usar o saldo líquido do local (um negativo sem lote desconta dos lotes).
- **Visibilidade:** saldo negativo em vermelho com "negativo · falta entrada da nota" no estoque; notificação crítica
  "Estoque negativo (vendido antes da entrada da nota)"; no caixa, o aviso diz que a venda passa e o estoque fica negativo.
  Listas de saldo, relatório de posição e inventário passaram a considerar saldos negativos (antes só `> 0`).
- **Custo:** a baixa grava o custo médio vigente (CMV real, não estimado); a entrada seguinte, com estoque negativo, passa a
  ser o novo custo médio.
- **Testes:** `pos-estoque-negativo.test.ts` (venda sem saldo, integridade, alerta, bloqueio das outras saídas, entrada
  regulariza, cancelamento, correção pela contagem); rentabilidade ajustada (CMV gravado em vez de estimado).

## 0075 — Aluguel de carrinho no caixa: pagamento único, frete, cliente automático e termo impresso (2026-12-22)
- **Valor final:** com aluguel, o total a pagar no caixa = **produtos + aluguel + frete**, num só pagamento (a tela mostra a
  composição). A parte do aluguel com frete sai de **um** dos pagamentos (o último que a cobre inteira) e vira a conta
  própria do aluguel; o resto paga os produtos (NFC-e). Troco calculado sobre o total. Pagamento dividido em que nenhuma
  forma cubra o aluguel inteiro é recusado com mensagem. A escolha separada "pagamento do aluguel" saiu do formulário.
- **Frete:** "Sem frete (retira na loja)" ou "Com frete (a loja entrega)" com valor (0 = grátis; com frete exige endereço).
  Cobrado junto com a locação, **fora da NFC-e** (a NFC-e não admite frete cobrado do consumidor), na mesma conta a
  receber "Aluguel de carrinhos" (descrição e observação discriminam aluguel e frete). Colunas `cart_rentals.freight_amount`
  e `cart_rentals.delivered` (migration 0075).
- **Cliente automático:** o locatário é cadastrado em Clientes pelo CPF/CNPJ (nome, documento, tipo PF/PJ, telefone,
  endereço, observação de origem, auditoria `wholesale.client_created`). Já cadastrado: só completa telefone/endereço vazios,
  sem sobrescrever. Homônimo com outro documento recebe o final do documento no nome. `cart_rentals.client_id` e
  `sales.client_id` ligam o cliente ao aluguel e à venda.
- **Termo:** impresso automaticamente ao finalizar a venda (botão para reimprimir continua no recibo e em Vendas); mostra o
  frete (entrega e retirada), o total locação + frete e "entregue pela locadora no endereço do(a) locatário(a)".
- **Testes:** `zz-caixa-carrinho.test.ts` reescrito (total único com troco, falta de pagamento, frete, cliente criado/sem
  duplicar, pix a receber, pagamento dividido, cancelamento estorna 180).

## Caixa: busca de cliente cadastrado, cadastro automático e nota impressa (2026-12-22, sem migration)
- **Busca:** `GET /pos/clients?q=` (permissão do caixa, sem precisar de Vendas a clientes) procura em Clientes por nome,
  razão social ou CPF/CNPJ (mín. 2 letras; documento com 3+ dígitos), só ativos, até 15. Componente `ClientPicker`
  em: aluguel de carrinho (preenche nome, documento, telefone, endereço), F10 Cliente, pergunta "CPF na nota?" e
  Gerar pedido pago. Para PJ, o nome que vai para a nota/termo é a razão social.
- **Cadastro automático** (`pos/clients.ts › upsertPosClient`, usado na venda, no pedido e no aluguel): com nome +
  CPF/CNPJ **válido** (dígitos verificadores), cadastra em Clientes (PF/PJ, auditoria `wholesale.client_created`);
  já cadastrado, só completa telefone/endereço vazios. Só o documento (sem nome) ou documento inválido: a venda vale e
  não cadastra. A venda fica ligada ao cliente (`sales.client_id`). Venda aceita `customerPhone`.
- **Nota impressa:** venda com CPF/CNPJ do cliente imprime a nota na hora (NFC-e autorizada; sem emissão ligada, o
  recibo), mesmo com a impressão automática desligada. Em Pedidos › Emitir nota, a NFC-e autorizada sai impressa.
- **Testes:** `zz-caixa-carrinho` (busca, PJ cadastrado e ligado, sem duplicar, sem nome/inválido não cadastra,
  pedido cadastra); CPF fictício do `zz-wholesale` trocado (o `pos.test` agora cadastra a cliente fictícia dele).

## NF-e: boleto vencendo no dia da emissão sem duplicata — Rejeição 853 (2026-12-22, sem migration)
- Venda a clientes a prazo com parcela (boleto) que vence no dia da emissão — ou antes, numa nota reenviada depois —
  era recusada pela SEFAZ: "Rejeição 853: Dados de cobrança não devem ser informados para pagamento à vista".
- Agora, se alguma parcela vence até a data de emissão, a NF-e sai **sem o grupo de cobrança** (fatura/duplicatas,
  grupo opcional); o pagamento segue informado como a prazo (indicador 1, boleto) e o título continua em aberto no
  financeiro. Parcelas futuras continuam saindo como duplicatas.
- O payload é remontado a cada tentativa: nota já rejeitada passa com **Reenviar** (Configurações › Nota fiscal).
- Teste `zz-wholesale` (vencendo hoje: sem duplicata/fatura, indicador 1).

## 0076_assistente_ia — Fase 6: Assistente IA (2026-12-23)
- **O quê:** tabelas `ai_secrets` (chave da API cifrada com `APP_ENCRYPTION_KEY`, como `fiscal_secrets`),
  `ai_conversations`, `ai_messages` e `ai_tool_calls`; configuração `ai.config` em `app_settings`
  (desligado por padrão, modelo `claude-opus-5-6`, limite de 40 perguntas/dia por Proprietário).
  Módulo `apps/api/src/modules/ai` (rotas `/api/ai/*`) e tela `/assistente` (substitui o aviso "previsto para a Fase 6").
- **Decisões do Proprietário:** provedor único Anthropic (Claude, SDK oficial `@anthropic-ai/sdk`); acesso só do perfil
  Proprietário (Gerente e demais recebem 403 e não veem o menu); **nenhum dado pessoal vai ao provedor**.
- **Somente leitura:** 6 ferramentas que chamam os mesmos serviços das telas (Análise de vendas, ranking mensal, DRE por grupos,
  painel financeiro, Rentabilidade, Reposição de estoque). Nenhuma escreve, lança, cancela ou emite nada.
- **Proteção de dados (LGPD):** as ferramentas devolvem só agregados de negócio; ficam de fora nomes de clientes,
  fornecedores e funcionários, CPF/CNPJ, telefone, endereço, o detalhe da DRE por categoria e as ressalvas com nomes de despesas.
  CPF, CNPJ, telefone e e-mail digitados na pergunta são mascarados antes do envio. O provedor também não recebe IDs internos.
- **Controle:** conversas, mensagens (inclusive os blocos trocados com o provedor) e cada chamada de ferramenta são imutáveis
  (trigger `forbid_mutation`); "sem dados" é registrado como tal e o modelo é instruído a dizer que não há dados, citando fonte e período;
  limite diário configurável + 5 perguntas/minuto + uma por vez; troca/remoção da chave auditada sem o valor (`ai.key_updated`/`ai.key_removed`).
  Cada Proprietário só vê as próprias conversas. Recusa do provedor tem fallback automático do servidor (`fallbacks: "default"`).
- **Diferença do plano original (docs/02):** sem `ai_clients`/tokens de acesso externo — o uso é só pela tela, por Proprietário autenticado.
- **Impacto:** somente tabelas novas; nada existente alterado. Sem perda de dados.
- **Testes:** `zz-assistente-ia.test.ts` (8 testes, provedor simulado — nenhum teste chama a Anthropic).

## Aluguel de carrinho como cadastro de cliente — tela Carrinhos (2026-12-24, sem migração)
- **O quê:** o formulário "Alugar" ganhou a busca no cadastro de Clientes (nome, razão social ou CPF/CNPJ) e os mesmos campos
  do cadastro: tipo (pessoa física / empresa), nome completo ou razão social + nome fantasia, CPF/CNPJ, telefone, e-mail, CEP,
  logradouro, número, complemento, bairro, município e UF (DF → Brasília, IBGE 5300108).
- **Regra:** com CPF/CNPJ válido o locatário é cadastrado em Clientes (PJ: nome fantasia como nome, razão social em `legal_name`;
  PF: indicador de IE "9") e o aluguel fica vinculado (`cart_rentals.client_id`, coluna da 0075); o endereço em uma linha vai para
  `cart_rentals.renter_address` (0073). Cliente escolhido na busca: vínculo direto e só os campos **vazios** são completados (nada é
  sobrescrito; documento diferente do cadastro é recusado; cadastro antigo sem documento recebe o CPF/CNPJ, se não pertencer a outro).
  CPF/CNPJ inválido ou outro documento (ex.: RG) é recusado com mensagem; sem documento o aluguel segue sem cadastro, como antes.
- **API:** `GET /api/carts/clients?q=` (permissão de alugar, sem exigir Vendas a clientes); `POST /api/carts/:id/rentals` aceita
  `clientId`, `renterLegalName`, `renterTradeName`, `renterEmail`, `renterCep`, `renterStreet`, `renterNumber`, `renterComplement`,
  `renterDistrict`, `renterCity`, `renterUf` e devolve `clientId`. Cadastro e complementos auditados (`wholesale.client_created/updated`).
- **Impacto:** nenhuma tabela alterada; aluguéis existentes intactos. **Testes:** `zz-aluguel-cadastro.test.ts` (6).

## Aluguel na tela Carrinhos: frete, pedido no caixa e carregamento de picolés (2026-12-24, sem migração)
- **Frete:** o formulário "Alugar" tem Sem frete / Com frete (valor; 0,00 = grátis). Grava `cart_rentals.freight_amount` e
  `delivered` (colunas da 0075); a conta a receber do aluguel soma aluguel + frete. Sem "Com frete" marcado, o valor é ignorado.
- **Lançar no caixa (produtos + nota):** leva ao caixa o carrinho, as datas, o valor, o frete e o cliente (com o cadastro completo).
  O operador bipa os picolés e recebe tudo num só pagamento; a nota fiscal sai só com os produtos, no nome do cliente
  (aluguel e frete fora da nota, Súmula Vinculante 31), e o termo é impresso ao finalizar. É o mesmo fluxo fiscal do caixa (0075).
  `POST /api/pos/sales` → `cartRental.clientDetails` (razão social, nome fantasia, e-mail, CEP e endereço) completa só os campos
  vazios do cadastro de Clientes. Exige `pos.operate`; sem ela, o botão não aparece.
- **Só registrar o aluguel:** depois de salvar, abre a página do carrinho com **Carregar picolés** (transferência Estoque central →
  carrinho). O botão também fica fixo na página do carrinho. Na devolução, as sobras voltam por Transferir.
- **Página do carrinho:** mostra "reservado para … (retirada em …)" quando o aluguel é de data futura (antes aparecia "disponível").
- **Impacto:** nenhuma tabela alterada. **Testes:** `zz-aluguel-pedido.test.ts` (2).

## Aluguel na tela Carrinhos: "Lançar pedido e faturar (NF-e)" direto no sistema (2026-12-24, sem migração)
- **O quê:** além de "Lançar no caixa", o formulário "Alugar" tem **Lançar pedido e faturar (NF-e)** (quem tem `wholesale.manage`).
  Cadastra ou atualiza o cliente em Clientes e abre a **venda a cliente** (Vendas a clientes) já com o cliente, o carrinho, as datas,
  o valor do aluguel e o frete. Escolhem-se os produtos e o pagamento (à vista ou a prazo/boleto) e a NF-e é emitida pelo fluxo
  existente (frete na NF-e; aluguel na nota como outras despesas acessórias ou fora dela, à escolha, como já era).
- **Cadastro:** `POST /api/carts/clients/register` (permissão de alugar) — exige CPF/CNPJ válido; cliente escolhido na busca é
  vinculado e só tem campos vazios completados; mesmo documento não duplica. A regra de vínculo foi extraída para
  `linkRenterClient` e é a mesma do registro do aluguel.
- **Inscrição estadual (PJ):** o formulário pede a situação da IE (contribuinte, isento, não contribuinte) e o número quando
  contribuinte, exigidos pela NF-e. Grava em `ext_clients.ie_indicator`/`ie` só se estiverem vazios; a IE só é gravada com a
  situação "contribuinte". Também vale para "Lançar no caixa" (`cartRental.clientDetails.ieIndicator/ie`).
- **Impacto:** nenhuma tabela alterada. **Testes:** `zz-aluguel-pedido.test.ts` (+1, IE no caixa).

## Carrinho não guarda estoque; produtos lançados no próprio aluguel (2026-12-24, sem migração)
- **Regra:** carrinho não tem estoque. Os picolés vão **vendidos ao locatário** junto com o aluguel. `createMovement` recusa
  qualquer lançamento do usuário com destino a um carrinho (entrada, transferência); devolução automática do sistema com destino a
  carrinho vai para o estoque central. Sair do carrinho continua permitido (para zerar o que ficou).
- **Aluguel com produtos na mesma janela:** Carrinhos › Alugar › **Adicionar produtos e faturar (NF-e)** cadastra o cliente e, sem
  sair da tela, abre a venda a cliente pré-preenchida (carrinho, datas, aluguel, frete). Inclui produtos e pagamento e registra:
  pedido + NF-e na hora (ou só espelho). Ao final mostra o pedido faturado. Removidos "Carregar picolés" e o redirecionamento.
- **Estoque antigo:** `POST /api/carts/:id/return-stock` (`stock.move`) devolve tudo o que está no carrinho ao estoque central numa
  transferência auditada (`cart.stock_returned`), idempotente pela chave da tela. A página do carrinho mostra só **Devolver tudo ao
  estoque central** quando há saldo (sem Adicionar/Atualizar/Transferir/Contagem); o cartão em Carrinhos avisa o saldo restante.
- **Testes:** `carts.test.ts` (recusa de entrada + devolução ao central); `zz-correcao-saldo` e `zz-estoquista-precos` passam a usar
  o estoque central (antes pegavam o primeiro local por código, que é um carrinho).

## Correção da forma de pagamento: dinheiro → Pix/cartão (2026-12-24, migração 0077)
- **Caso:** o caixa registrou dinheiro, mas o cliente pagou no cartão/Pix (comenta na venda). Antes, dinheiro não aparecia em
  "Corrigir pagamento". Agora o financeiro/Proprietário corrige pela lista de vendas do turno, com motivo, histórico e auditoria.
- **Efeito contábil (dentro de uma transação):**
  - estorna o recebimento em dinheiro e **cancela** a conta "dinheiro" da venda;
  - cria a **conta a receber** da forma correta (vencimento pelo prazo de repasse da forma), ligada ao pagamento;
  - **turno aberto:** a gaveta passa a esperar menos dinheiro (sem quebra no fechamento);
  - **turno fechado:** o fechamento já registrou a quebra; lança junto um ajuste de caixa de entrada no mesmo valor, ligado
    àquele turno, que a compensa. O saldo da gaveta não muda e o fechamento original fica como foi.
- **Limites:** venda com troco não é corrigida (o dinheiro saiu da gaveta); para trocar algo **para** dinheiro, cancela-se a venda.
- **0077:** a trava de imutabilidade de `sale_payments` passa a aceitar, só na operação auditada, a troca do título ligado.
- **Testes:** `zz-correcao-dinheiro.test.ts` (turno aberto, turno fechado com quebra compensada, venda com troco).

## Alterar aluguel de carrinho + total de produtos no pedido (2026-12-24, migração 0078)
- **Total dos produtos** no pedido (Vendas a clientes e Carrinhos › Adicionar produtos e faturar): unidades, itens e valor.
- **Alterar aluguel** (Carrinhos: "Alterar aluguel" no alugado; lápis nas próximas reservas). O aluguel continua imutável:
  `POST /api/cart-rentals/:id/replace` (`carts.rent`) cancela a reserva com o motivo "Alterado: …" e lança outra com os novos dados
  (carrinho, datas, valor, cobrança, frete, telefone, observações) e o mesmo locatário/cliente/endereço, ligada à original
  (`cart_rentals.replaces_id`, única). Conta a receber: a antiga é cancelada e outra é lançada (exige o financeiro; recebimento já
  registrado bloqueia). Conflito de datas recusa e nada muda. Idempotente. Auditoria `cart.rental_replaced`.
- Aluguel lançado com **pedido (Vendas a clientes)**: a alteração abre o próprio pedido para editar (Proprietário; o pedido é
  substituído como já era). Aluguel lançado no **caixa**: orienta cancelar a venda e lançar de novo.
- Formulários de aluguel: ao mudar a retirada, a devolução acompanha (mesma quantidade de dias).
- **Testes:** `zz-alterar-aluguel.test.ts`.

## Aluguel de carrinho de cortesia — valor 0 (2026-12-24, migração 0079)
- Antes, valor 0 batia na regra do banco (`amount > 0`) e a tela mostrava "Não foi possível concluir a operação".
- **0079:** `cart_rentals.amount >= 0` (0 = cortesia/brinde; NULL continua "não informado").
- Avulso (Carrinhos), no caixa e no pedido (Vendas a clientes): valor 0 é aceito. Com total zero (aluguel + frete) **não se
  lança conta a receber**; fica a reserva (e o termo, no caixa), com observação "aluguel de cortesia". Com frete cobrado, a conta
  a receber é só o frete. Valor negativo continua recusado.
- **Testes:** `zz-aluguel-pedido.test.ts` (os três caminhos).

## Locatário pessoa física pode usar RG (2026-12-24, migração 0080)
- **0080:** `cart_rentals.renter_rg` e `ext_clients.rg` (texto normalizado: maiúsculas, ex.: `1.234.567 SSP/DF`; precisa ter ao
  menos 3 dígitos).
- Carrinhos (Pessoa física) e caixa: campo **RG**; basta CPF **ou** RG para o aluguel avulso e para o aluguel no caixa (a NFC-e
  sai sem CPF quando só há RG). O termo de locação mostra o RG (linha "RG" e na assinatura do locatário). Cliente escolhido no
  cadastro ganha o RG se não tinha; a busca de clientes também acha pelo número do RG.
- **NF-e (Adicionar produtos e faturar):** continua exigindo CPF/CNPJ — o destinatário da NF-e não aceita RG.
- Termo do caixa em aluguel de cortesia: "Cortesia: cessão do carrinho sem cobrança de aluguel".
- **Testes:** `zz-aluguel-pedido.test.ts` (RG no avulso, no caixa, recusa sem documento, RG no cadastro).

## Avisos da própria tela apareciam como "Não foi possível concluir a operação" (2026-12-27)
- `errorMessage` (web/lib/api.ts) só mostrava o texto de erros vindos da API; validações feitas na tela (`throw new Error('…')`)
  caíam na mensagem genérica. Agora o texto aparece (falha de rede/bug continua genérica).
- Caso relatado: aluguel com RG sem CPF + "Adicionar produtos e faturar (NF-e)". A mensagem agora explica que a NF-e exige CPF
  e indica "Lançar no caixa" (NFC-e sem CPF, termo com RG) ou "Só registrar o aluguel".
- Também passam a aparecer: "PDF muito grande" (importação de NF-e), falha ao gerar Excel (Relatórios) e importação parcial (PDV).

## Proprietário lança venda no caixa aberto por outro operador (2026-12-27)
- Antes: "Este caixa está aberto por X. Para vender, ele precisa fechar o caixa e você abrir o seu" valia também para o proprietário.
- Agora o **proprietário** (só ele; gerente e funcionários continuam barrados) pode vender no caixa aberto: na tela do caixa
  ocupado, botão **"Lançar venda neste caixa (proprietário)"**. O cabeçalho mostra "No caixa de X (proprietário)" com "sair".
- A venda entra **no turno do operador** (mesma sessão, mesmo fechamento); o vendedor registrado é o proprietário e a auditoria
  `pos.sale` leva `ownerInOtherSession` (sessão e quem abriu). Dinheiro recebido vai para a gaveta desse caixa e é conferido no
  fechamento do operador.
- **Testes:** `zz-proprietario-no-caixa.test.ts`.
- Lista "Caixas abertos agora": para o proprietário, botão **"Lançar venda aqui"** em cada caixa aberto por outra pessoa
  (com 2+ caixas abertos, escolhe em qual vender, sem precisar trocar o caixa deste computador antes).

## Planilha de inventário (2026-12-25)
- Estoque e produtos › Produtos e saldos: botão **"Planilha de inventário"** (Excel), com os mesmos filtros da tela (busca,
  categoria, ativos/inativos/todos). `GET /api/products/inventory-sheet.xlsx` (permissão `products.view`).
- Colunas: código, cód. barras, produto, categoria, un., **estoque do sistema** (todos os locais, na hora da geração), preço,
  custo médio, margem — como na tela — + **CONTAGEM** (em branco, destacada) e **Diferença** (fórmula contagem − sistema),
  valor em estoque e diferença em R$ (custo), observação; totais e linha "Contado por / Conferido por / Data".
- Custo, margem e valores só saem para quem tem `products.view_cost`. Impressão: paisagem, cabeçalho repetido, numeração.
- A planilha só serve para contar: correções continuam em Estoque › Corrigir (com motivo e histórico).
- **Testes:** `zz-planilha-inventario.test.ts`.

## Tokens de API para leitura externa (2026-12-25, migração 0081)
- **0081:** `api_tokens` (nome, escopo `proprietario`/`limitado`, permissões, `token_hash` SHA-256, prefixo, validade, último
  uso/IP, contagem, revogação com motivo e responsável). O valor do token nunca é guardado nem registrado.
- `Authorization: Bearer esk_…` no `onRequest`: só GET/HEAD; rotas de login, tokens, IA, configurações, convites, usuários,
  auditoria e visão fiscal bloqueadas para qualquer token. Token limitado = permissões de leitura escolhidas ∩ permissões atuais
  do criador; token de proprietário invalida se o criador deixar de ser proprietário ou for desativado.
- Rotas: `GET/POST /api/api-tokens`, `POST /api/api-tokens/:id/revoke` (proprietário), `GET /api/token-info`.
- Tela: Configurações › Tokens de API (criar, ver uma única vez, copiar, revogar; último uso, IP e usos). Doc: `docs/API-LEITURA.md`.
- **Testes:** `zz-api-tokens.test.ts`.

## Livro caixa (2026-12-27, sem migração)
- Financeiro › **Livro caixa**: entradas e saídas de dinheiro em ordem cronológica, a partir do razão imutável
  (`financial_transactions`), com saldo anterior, saldo após cada lançamento, totais do período e saldo final. Filtro por conta
  ou consolidado (no consolidado, transferências/sangrias/suprimentos internos ficam de fora — se anulam). Saldo inicial da conta
  entra como linha na data de abertura. Estornos aparecem como lançamentos próprios (original fica marcado "estornado"), com a
  categoria do original.
- Visões "lançamento a lançamento" e "resumo por dia"; Excel (`GET /api/finance/cash-book.xlsx`, com cabeçalho da empresa, totais
  e linha de assinaturas) e impressão. `GET /api/finance/cash-book` (finance.view). Limite de 5.000 linhas por consulta (avisa).
- Botões "Lançar entrada" / "Lançar saída" (finance.manage) reaproveitam `POST /finance/titles` com `settleNow` (categoria,
  conta, forma, documento, contraparte; idempotente). Correção só por estorno (proprietário), com motivo.
- **Testes:** `zz-livro-caixa.test.ts` (saldo acumulado, estorno, transferência, saldo negativo, Excel, permissão).

## Pedido de compra em CX ou UN + impressão (2026-12-28, migração 0082)
- **0082:** `purchase_orders.order_unit` e, em `purchase_order_lines`, `order_unit` (UN/CX), `units_per_box`, `order_qty`,
  `order_unit_cost`. Estoque e recebimento continuam em unidades do produto (`quantity`/`unit_cost` convertidos); o pedido em
  caixas guarda o que foi digitado (nº de caixas, preço da caixa, un/cx usado). Caixa que gera unidade fracionada é recusada.
- Formulário do pedido: "Pedir em: Caixas/Unidades" (padrão CX) para todos os itens, com troca item a item; un/cx vem do cadastro
  (`products.qty_per_box`) e pode ser ajustado no pedido, com opção de gravar no cadastro (products.manage, auditado). Mostra a
  equivalência em unidades e o custo por unidade. Pedido gerado pela sugestão de compra entra em UN.
- **Imprimir pedido**: documento com dados da empresa, fornecedor, condições, itens com quantidade em CX/UN e equivalência em
  unidades, e linhas de assinatura. **Sem valores em reais** (o preço vem da tabela do fornecedor e pode mudar; a conferência é
  pela nota). Os custos seguem no sistema para conferência. `order_unit_cost` oculto para quem não vê custos.
- Compras › **Unidades por caixa**: busca, seleção em massa e aplicação da média (`POST /api/products/box-size`, products.manage,
  auditado por produto).
- **Testes:** `zz-pedido-caixa.test.ts`.

## Caixa: aluguel de carrinho pago em partes (2026-12-30, sem migração)
- No "Alugar carrinho" do caixa, além de **Tudo hoje, junto com a venda**, há **Parte hoje, restante depois** (como em Vendas a
  clientes): atalhos "50% hoje / 50% na entrega", "Tudo na entrega" e "+ outra data" (até 6 datas), cada uma com valor e forma prevista.
- `cartRental.remaining[] {dueDate, amount, methodCode}` em `POST /api/pos/sales`. A venda cobra hoje só os produtos + a parte de hoje
  do aluguel/frete; o aluguel vira **uma** conta a receber (Aluguel de carrinhos) com parcelas: a de hoje (vence hoje; em dinheiro já é
  baixada na gaveta do caixa) e as futuras nas datas combinadas. Recusa restante maior que o aluguel, data passada ou falta de pagamento.
- Comprovante e **termo de locação** descrevem o pagamento em partes (valor e data de cada parcela; "pago no ato" na de hoje).
- Cancelar a venda (Proprietário) cancela a conta do aluguel com todas as parcelas (com estorno do que entrou no caixa).
- **Testes:** `zz-caixa-aluguel-parcelado.test.ts`.

## Caixa e Carrinhos: aluguel mais claro e pagamento em partes em todo lugar (2027-01-01, sem migração)
- Caixa: a tela de pagamento mostra o aluguel incluído (total, parte de hoje e restante) com o botão **Ajustar pagamento do aluguel**
  (volta ao pagamento). Restante aceita Boleto e Transferência; atalho **2x no boleto (nada hoje)**.
- Comprovante na tela e recibo impresso: **TOTAL COBRADO** = produtos (nota fiscal) + aluguel/frete de hoje (termo, fora da nota).
- **Pedido pago** aceita aluguel (antes o servidor recusava): o comprovante do pedido mostra o aluguel, o frete, as parcelas e o total.
- Carrinhos › Alugar / Alterar aluguel: conta a receber **em partes** (50% agora / 50% na retirada, 2x no boleto, várias parcelas) —
  `installments[]` e `paymentMethodCode` em `POST /api/carts/:id/rentals` e `/api/cart-rentals/:id/replace`.
- O aluguel continua **fora da NFC-e** (locação de bem móvel não é circulação de mercadoria; SV 31/STF; vOutro integraria a base do ICMS).
- **Testes:** `zz-caixa-aluguel-parcelado.test.ts` (pedido pago com aluguel; Carrinhos em parcelas).

## 0083_estoquista_vendas_carrinhos — Caixa: aluguel de carrinho = venda a cliente com NF-e; senha do Proprietário no caixa (2027-01-01)
- **Caixa › Alugar carrinho (venda com NF-e):** abre o mesmo formulário de **Vendas a clientes** já com os produtos bipados, o cliente
  (pelo CPF/CNPJ, se cadastrado) e a conta do caixa. Cadastro completo do cliente (endereço, **CEP**, IE, e-mail), produtos, carrinho,
  datas e valor; o aluguel vai **na NF-e (modelo 55) como outras despesas acessórias** (vOutro — integra a base do ICMS/Simples) ou,
  se escolhido, fora da nota. De Carrinhos › Lançar no caixa o pré-preenchimento (carrinho, datas, valor, frete) segue para o mesmo formulário.
- **Entrada paga agora** na venda a prazo (`payment.downPayment {accountId, methodCode}`): a 1ª parcela vence hoje e é baixada na hora
  (ex.: botão **50% agora / 50% na retirada**); o restante fica a receber. Validação: 1ª parcela hoje e ao menos 2 parcelas.
- Permissão: quem tem `pos.operate` + `carts.rent` (operador do caixa) usa `/wholesale/options`, `/wholesale/clients` (listar/cadastrar),
  `GET /wholesale/sales/:id` e `POST /wholesale/sales` **somente com carrinho** (sem carrinho: 403). A lista de vendas segue restrita.
- **Migration 0083:** perfil **Estoquista** ganha `wholesale.manage` (Vendas a clientes), `external.operate` (Vendas externas),
  `carts.rent` e `stock.view` (Carrinhos). Só adiciona permissões; nenhum dado é alterado.
- **Cancelamento com a senha do Proprietário no caixa do operador** (`ownerId` + `ownerPassword` em `POST /api/pos/sales/:id/cancel`
  e `/api/wholesale/sales/:id/cancel`): sem trocar o usuário logado; a venda fica cancelada em nome do Proprietário (`cancelled_by`),
  a auditoria guarda `authorizedByOwner`, `requestedBy` e `viaPassword`; senha errada gera `pos.owner_password_denied`. Alterar venda
  continua só com login de Proprietário.
- **Testes:** `zz-caixa-aluguel-nfe.test.ts` (+ ajustes em `external.test.ts` e `zz-wholesale.test.ts` para a nova regra do Estoquista/caixa).

## Carrinhos: venda ligada ao aluguel no card, com pedido completo e nota (2027-01-01, sem migração)
- Card do carrinho alugado mostra a venda ligada: **produtos + aluguel (+ frete) = Total do pedido** (venda do caixa ou venda a cliente).
  `GET /api/carts` traz `sale_total` e `sale_other` no aluguel; para quem não vê o financeiro, ocultos como o valor do aluguel de terceiros.
- Botão **Venda / imprimir**: venda a cliente abre a venda (espelho da NF-e, pedido, termo, NF-e); venda do caixa abre o resumo com
  **Imprimir pedido (produtos + aluguel)** — documento não fiscal com os produtos, o aluguel inteiro, o frete, as parcelas e o total —,
  a NFC-e (só produtos) e o termo de locação. A NFC-e continua sem o aluguel (locação de bem móvel; SV 31/STF).
- **Testes:** `zz-caixa-aluguel-nfe.test.ts` (total da venda do caixa no card do carrinho).

## 0084_aluguel_pago_no_caixa — pedido impresso com o valor pago completo (2027-01-01)
- No caixa o aluguel é pago **junto com os produtos, na hora**. Em débito/crédito/Pix a conta a receber do aluguel continua em aberto
  como **repasse da operadora** (igual às vendas em cartão do caixa), mas o pedido mostrava "a pagar" e VALOR PAGO só dos produtos.
- **Migration 0084:** `cart_rentals.paid_at_pos` e `paid_at_pos_method` (quanto do aluguel o cliente pagou no caixa e a forma).
  Só adiciona colunas; aluguéis antigos são lidos pela observação da conta (sem "Restante" combinado = pago inteiro no caixa).
- Pedido impresso (Carrinhos › Venda / imprimir): forma de pagamento dos produtos **e do aluguel**, **TOTAL PAGO**, e "A pagar (aluguel)"
  só quando houve restante combinado. Resumo da venda: "Pago pelo cliente" e botão **Registrar recebimento do aluguel**
  (baixa em Contas a receber, quem tem `finance.manage`) apenas para o restante combinado.
- `GET /api/pos/sales/:id` → `cartRental.paid_at_pos`, `paid_at_pos_method_name` e, por parcela, `id` e `paid_method`.
- **Testes:** `zz-caixa-aluguel-nfe.test.ts` (débito no caixa conta como pago; baixa de restante com a forma real).

## Termo de locação com o valor total de tudo (2027-01-01, sem migração)
- Termo de entrega e locação de carrinho (caixa, Vendas a clientes e Carrinhos): novo quadro **Valor total (produtos + locação)** com
  produtos, locação, frete e **TOTAL GERAL** (por extenso). Na NF-e com o carrinho na nota, o total da venda já inclui a locação.
- Termo da venda do caixa: "Pago pelo(a) locatário(a)" com as formas (produtos + locação) e "A pagar" só se houver restante;
  aluguel pago em cartão/Pix no caixa aparece como **recebido no ato** (antes: "a confirmar no recebimento").

## 0085_proprietario_corrige_cancelamentos — Proprietário destrava duas correções (2027-01-02)
- **Venda do caixa em cartão/Pix já consolidada** em Contas a receber: antes o cancelamento era recusado. Agora o Proprietário
  cancela (no caixa ou em **Vendas PDV › Vendas › detalhe › Cancelar venda (Proprietário)**); o recebível consolidado do dia
  **não é alterado** (imutável) e é lançada uma **conta a pagar de devolução ao cliente** por forma de pagamento — categoria
  "Devoluções e cancelamentos de vendas" (grupo **Deduções** do DRE), contraparte "Clientes — PDV", vencimento no repasse da
  operadora, idempotente (`pdv` / `cancel:<venda>:<forma>`). Estoque, dinheiro, aluguel junto e NFC-e seguem o cancelamento normal.
  Auditoria `pos.sale_cancelled` com `refundsAfterConsolidation`.
- **Carrinho com devolução registrada por engano:** `POST /api/cart-rentals/:id/undo-return` (só Proprietário, motivo ≥ 5) e
  cancelamento de aluguel **já devolvido** (só Proprietário; aluguel de venda continua sendo cancelado pela venda). A devolução
  desfeita fica em **`cart_rental_return_undos`** (imutável); o gatilho `cart_rentals_guard` só aceita limpar a devolução se esse
  registro foi gravado na mesma transação. Desfazer é recusado se o carrinho já foi alugado de novo no período.
  Tela: Carrinhos › Histórico de aluguéis (botões "Desfazer devolução" / "Cancelar aluguel" e a linha "Devolução … desfeita por …").
- **Testes:** `zz-proprietario-corrige.test.ts` (3).

## 0086_fechamento_revisado — fechamento do caixa revisado depois de correções (2027-01-02)
- **Problema:** o esperado da gaveta ficava congelado no fechamento. Corrigir depois uma venda de Dinheiro para Cartão
  não mudava a "Falta". E um Pix de aluguel de carrinho recebido na conta-gaveta do caixa (a tela de aluguel pelo caixa
  sugeria essa conta) aumentava o esperado sem dinheiro físico. Isso levava a "corrigir a contagem" para zerar.
- **O quê:**
  - `cash_session_recounts` passa a aceitar mais de uma correção por sessão; vale a última. Todas ficam no histórico e a
    correção é recusada enquanto o caixa estiver aberto de novo.
  - Nova tabela `cash_session_receipt_moves`, imutável (trigger `forbid_mutation`): registra o recebimento lançado na
    gaveta por engano e movido para a conta certa pelo Proprietário, com motivo.
  - O relatório do caixa mostra o esperado, o contado e a diferença **revisados**: esperado do fechamento + estornos e
    recebimentos da sessão lançados depois do fechamento; contado = última correção. Também mostra as correções de forma
    de pagamento feitas depois do fechamento e os recebimentos que entraram na gaveta. O fechamento original continua
    gravado e aparece ao lado.
  - Regra nova: recebimento em Pix/cartão/boleto numa gaveta de caixa (conta ligada a um terminal) é recusado. Ali só
    entra dinheiro. A tela de Vendas a clientes só oferece contas de caixa quando a forma é dinheiro.
  - `POST /finance/cash-sessions/:id/move-receipt` (só Proprietário). Com a sessão fechada, a saída da gaveta é
    compensada por um ajuste na mesma sessão, então o saldo de hoje não muda, e o recebimento é baixado na conta certa
    com a data original. Com a sessão aberta, a baixa é estornada. Idempotente (`caixa:mover:<id>`) e auditado.
- **Preservação:** nada é apagado nem editado. Estornos, ajustes e novas baixas ficam vinculados e auditados.
