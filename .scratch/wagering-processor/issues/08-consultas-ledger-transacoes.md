# 08: Consultas de ledger e transações

**What to build:** `GET /wallets/:walletId/ledger` paginado com cursor estável e opaco; `GET /wagering/transactions/:transactionId` e `GET /providers/:providerId/wagering/transactions/:externalTransactionId`.

**Blocked by:** 04

**Status:** done

- [x] Cursor estável sob inserções concorrentes; `limit` com teto
- [x] Índices adequados para as consultas
- [x] 404 consistente com o mapa de status
