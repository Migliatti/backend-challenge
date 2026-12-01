# 08: Consultas de ledger e transações

**What to build:** `GET /wallets/:walletId/ledger` paginado com cursor estável e opaco; `GET /wagering/transactions/:transactionId` e `GET /providers/:providerId/wagering/transactions/:externalTransactionId`.

**Blocked by:** 04

**Status:** ready-for-agent

- [ ] Cursor estável sob inserções concorrentes; `limit` com teto
- [ ] Índices adequados para as consultas
- [ ] 404 consistente com o mapa de status
