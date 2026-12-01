# 0004 — Uma Reversal por Referência

Status: aceito

Uma Referência aceita no máximo uma Reversão **processada**, de qualquer tipo (REFUND ou ROLLBACK). O banco garante isso com o índice único parcial `wager_transactions_reversal_once_uq (reference_transaction_id) where status = 'PROCESSED' and kind in ('REFUND', 'ROLLBACK')`. O domínio checa a mesma regra sob o lock da Wallet e devolve `REFERENCE_ALREADY_REVERSED`. Rejeições não entram na contagem, porque ficam auditáveis mas não alteram o saldo.

A primeira versão do índice era por tipo (`Migration20261130000700`); a `Migration20261130001200` a trocou pela versão atual.

**Por que mais restritivo que o enunciado**
O enunciado (regra 4) só proíbe a dupla reversão pelo mesmo tipo. Um REFUND e um ROLLBACK da mesma Aposta creditam o mesmo valor, então aceitar os dois dobraria o crédito. Esta é a interpretação registrada para a história 31 da Spec 6.

**Alternativa descartada**
- Unicidade por tipo (leitura literal do enunciado): permite a dupla creditação descrita acima.
