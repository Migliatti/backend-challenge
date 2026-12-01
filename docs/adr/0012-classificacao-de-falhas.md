# 0012 — Classificação de falhas: rejeição, transitória ou permanente

Status: aceito

Toda falha cai em uma de três classes, cada uma com destino fixo:

- **Negócio** → `REJECTED` persistido (422). No SQS, a mensagem é confirmada (ack).
- **Transitória** → 503 com `Retry-After: 1`, **nada persistido**. Inclui perda de conexão, serialização, deadlock, lock timeout, classes `53xxx` e `57P`, e mensagens com `timeout` ou `connect` (heurística mantida do classificador anterior). Reenviar com a mesma chave é seguro. No SQS, a mensagem volta à fila com backoff.
- **Permanente** → a transação de processamento é desfeita. Numa transação separada, a operação é gravada como `FAILED` (500, `PERMANENT_PROCESSING_ERROR`) com o saldo corrente, sem lançamento e sem alterar saldo. Se essa gravação também falhar, o erro original sobe.

`FAILED` não emite evento: não houve efeito financeiro que um consumidor precise acompanhar, e o Provider já recebeu o 500. A contagem aparece em `wager_transactions_total{status="FAILED"}`.

**Por que a transitória não vira estado final**
Um erro de infraestrutura não diz nada sobre a operação. Gravá-la como `FAILED` impediria o Provider de reenviá-la com a mesma chave.

**Alternativa descartada**
- Emitir um evento para `FAILED`: não implementado. O lugar seria `recordFailed`, na mesma transação que grava o estado. A história 31 da Spec 6 cita um evento extra `WagerTransactionFailed`, que não existe no código; a divergência está registrada no ARCHITECTURE.md.
