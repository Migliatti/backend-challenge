# 12: Reconciliação e observabilidade

**What to build:** `POST /wallets/:walletId/reconciliation` compara saldo armazenado com o reconstruído pelo ledger e sinaliza divergências sem corrigi-las. Logs JSON estruturados e métricas operacionais.

**Blocked by:** 08, 10

**Status:** ready-for-agent

- [ ] Resposta com stored, calculated, difference, consistent, checkedEntries
- [ ] Divergência é logada e contabilizada em métrica
- [ ] Logs com correlationId, messageId, transactionId, walletId, providerId, sem payload financeiro completo
- [ ] Métricas: transações por status, duplicatas, retries, DLQ, conflitos de lock, outbox lag, latência
