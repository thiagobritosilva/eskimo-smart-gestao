# API de leitura externa (tokens de API)

Criação e revogação: **Configurações › Tokens de API** (somente Proprietário). O token aparece **uma única vez**; o sistema guarda
só o hash SHA-256 e um prefixo (`esk_xxxxxxxx…`) para identificação.

## Uso
Envie em toda requisição: `Authorization: Bearer esk_…` (só `GET`/`HEAD`; qualquer outro método → 403).

```
curl -H "Authorization: Bearer esk_…" https://SEU-DOMINIO/api/token-info
```

## Escopos
- **Proprietário**: lê o que o proprietário que criou lê (financeiro, custos, clientes, notas). Deixa de valer se o criador for
  desativado ou deixar de ser proprietário.
- **Limitado**: só as áreas marcadas (painel, produtos, estoque, vendas, compras, notificações, relatórios, custos, indicadores
  financeiros, financeiro) — nunca mais do que o criador tem.

## Sempre bloqueado para tokens
`/api/auth`, `/api/api-tokens`, `/api/ai`, `/api/settings`, `/api/signup-links`, `/api/fiscal/overview`, `/api/users`, `/api/audit`.

## Rotas úteis (exemplos)
`/api/token-info`, `/api/products`, `/api/products/inventory-sheet.xlsx`, `/api/stock/reorder`, `/api/dashboard`, `/api/sales-analysis/...`.

## Controle
Criação e revogação vão para a auditoria; a lista mostra último uso, IP e contagem de usos. Validade: 30/90/365 dias ou sem
validade (até revogar). Revogação é imediata e definitiva.
