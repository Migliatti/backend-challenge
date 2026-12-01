# 12: Reconciliação e observabilidade

**What to build:** `POST /wallets/:walletId/reconciliation` compara saldo armazenado com o reconstruído pelo ledger e sinaliza divergências sem corrigi-las. Logs JSON estruturados e métricas operacionais.

**Blocked by:** 08, 10

**Status:** done

- [x] Resposta com stored, calculated, difference, consistent, checkedEntries
- [x] Divergência é logada e contabilizada em métrica
- [x] Logs com correlationId, messageId, transactionId, walletId, providerId, sem payload financeiro completo
- [x] Métricas: transações por status, duplicatas, retries, DLQ, conflitos de lock, outbox lag, latência
