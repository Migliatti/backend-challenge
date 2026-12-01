# 10: Consumidor SQS com inbox

**What to build:** Mensagens `WagerTransactionRequested` da fila são processadas pelo mesmo use case do HTTP, com deduplicação por inbox persistente `(consumerName, messageId)` na mesma transação SQL de wallet, ledger e outbox.

**Blocked by:** 09

**Status:** ready-for-agent

- [ ] Ack somente após commit
- [ ] Erro de negócio → terminal + ack; transitório → retry com backoff; permanente → DLQ após limite
- [ ] Em SIGTERM conclui mensagens em andamento ou devolve visibilidade
- [ ] Redelivery não duplica efeitos
- [ ] Testes de integração de inbox, redelivery, retry e DLQ com LocalStack real
