# 0001 — Lock pessimista por Wallet

Status: aceito

Toda escrita no ledger de uma Wallet (submissão HTTP, consumidor SQS e worker de pendentes de referência) começa com `select ... from wallets where id = ? for update`, na mesma transação SQL que aplica a operação. Assim cada Wallet é serializada, e Wallets distintas não se bloqueiam. A coluna `version` sobe a cada mudança de saldo e é checada no `update ... where id = ? and version = ?`, mas só como cinto-e-suspensório: sob o lock a checagem nunca deveria falhar, e se falhar a operação vira `TEMPORARILY_UNAVAILABLE` (503) e é desfeita. A espera pelo lock tem tempo limite (`WAGER_LOCK_TIMEOUT_MS`, padrão 5000 ms): vencido o prazo, a requisição responde 503 em vez de ficar pendurada.

**Alternativas descartadas**
- Lock otimista com retry limitado: cada conflito numa Wallet disputada repete a transação inteira; numa hot wallet isso custa mais que a fila do lock pessimista.
- Lock global compartilhado por todas as Wallets: proibido pelo enunciado (restrição 6).

**Consequências**
- Throughput de uma Wallet é de uma escrita por vez. Hot wallets serializam; o cenário `hot` do teste de carga mede esse custo (`docs/load-test/REFERENCE.md`).
- Saldo negativo é impedido por dois mecanismos: o lock (checagem de domínio sob o lock) e o `CHECK (balance_cents >= 0)`.
