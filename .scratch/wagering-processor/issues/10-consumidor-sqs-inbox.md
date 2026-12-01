# 10: Consumidor SQS com inbox

**What to build:** Mensagens `WagerTransactionRequested` da fila são processadas pelo mesmo use case do HTTP, com deduplicação por inbox persistente `(consumerName, messageId)` na mesma transação SQL de wallet, ledger e outbox.

**Blocked by:** 09

**Status:** done

- [x] Ack somente após commit
- [x] Erro de negócio → terminal + ack; transitório → retry com backoff; permanente → DLQ após limite
- [x] Em SIGTERM conclui mensagens em andamento ou devolve visibilidade
- [x] Redelivery não duplica efeitos
- [x] Testes de integração de inbox, redelivery, retry e DLQ com LocalStack real
