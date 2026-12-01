# 11: Referências fora de ordem (PENDING_REFERENCE)

**What to build:** REFUND/ROLLBACK cuja referência ainda não existe ficam `PENDING_REFERENCE` e geram `WagerTransactionPendingReference`. Um worker agendado reprocessa com backoff exponencial; ao esgotar o limite/TTL, rejeita com `failureCode` de referência inexistente e publica o evento.

**Blocked by:** 07, 09

**Status:** done

- [x] Referência que chega depois destrava o pendente e aplica a reversão uma única vez
- [x] Limite de tentativas/TTL definido e justificado
- [x] Seguro com múltiplas instâncias do worker
- [x] Teste: ROLLBACK/REFUND entregue antes da referência
