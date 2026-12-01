# 11: Referências fora de ordem (PENDING_REFERENCE)

**What to build:** REFUND/ROLLBACK cuja referência ainda não existe ficam `PENDING_REFERENCE` e geram `WagerTransactionPendingReference`. Um worker agendado reprocessa com backoff exponencial; ao esgotar o limite/TTL, rejeita com `failureCode` de referência inexistente e publica o evento.

**Blocked by:** 07, 09

**Status:** ready-for-agent

- [ ] Referência que chega depois destrava o pendente e aplica a reversão uma única vez
- [ ] Limite de tentativas/TTL definido e justificado
- [ ] Seguro com múltiplas instâncias do worker
- [ ] Teste: ROLLBACK/REFUND entregue antes da referência
