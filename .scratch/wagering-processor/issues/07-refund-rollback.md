# 07: REFUND e ROLLBACK com referência presente

**What to build:** `REFUND` reverte uma BET PROCESSED; `ROLLBACK` reverte BET, WIN ou REFUND PROCESSED, aplicando o movimento inverso. A referência é resolvida por `(providerId, referenceExternalTransactionId)`.

**Blocked by:** 06

**Status:** done

- [x] `referenceExternalTransactionId` obrigatório
- [x] Referência deve ter mesmo provider, player, wallet, moeda e rodada
- [x] Valor igual ao da referência; reversão parcial rejeitada
- [x] Cada referência revertida no máximo uma vez por tipo (garantido no banco)
- [x] Reversão que deixaria saldo negativo → REJECTED com `failureCode` distinto de saldo insuficiente em BET
- [x] Conflito de moeda testado
