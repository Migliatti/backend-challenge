# Glossário

Vocabulário do wagering processor, tal como aparece no código. Os nomes de identificadores ficam como no código; as definições estão em português, como no restante da documentação. Ver `docs/agents/domain.md` para o uso deste arquivo.

## Ledger Write

Módulo de infraestrutura que é o **único** caminho de escrita que aplica uma Wager Transaction a uma wallet. Código: `src/infrastructure/wagering/ledger-write.ts`, classe `LedgerWrite`.

O escritor passa uma **decisão** (callback) que altera os objetos de domínio em memória e devolve um **desfecho**: lançamento de saldo (`entry`) e, quando a transação fica `PENDING_REFERENCE`, o próximo instante de consulta (`retryAt`). O módulo faz o resto, numa única transação SQL:

1. `lock_timeout` e o lock de linha da wallet (`for update`);
2. para resolução de pendentes, a releitura da linha e a **guarda** opcional (a cerca de lease);
3. para submissões, o insert no inbox (idempotência de fila);
4. a referência de REFUND, ROLLBACK ou WIN, carregada sob o lock;
5. a decisão, que aplica a regra de domínio;
6. a gravação da transação, do lançamento no ledger e da wallet com checagem de versão;
7. os eventos do outbox, montados a partir do estado final.

Quem chama nunca lê nem altera `version`. Escritores: `PostgresWagerSubmissionStore` (submissões de HTTP e da fila, pela porta `WagerSubmissionStore`) e `PendingReferenceRepository` (resolução de `PENDING_REFERENCE`). Também pertence ao módulo o registro `FAILED` (`recordFailed`, em transação própria, sem lançamento). Fora do módulo ficam a claim e o lease do reprocessador (entram como guarda) e o `WalletRepository`, que apenas compartilha o construtor de eventos do outbox.

Não confundir com o **ledger** (`wallet_ledger_entries`), a tabela de lançamentos append-only que o módulo grava.

## Wager Submission

Caso de uso da camada de aplicação que aplica uma Wager Transaction recebida (por HTTP ou pela fila) **uma única vez** por Idempotency-Key do provider, e responde qualquer repetição com o resultado original. Código: `src/application/wagering/wager-submission.ts`, classe `WagerSubmission`, método `submitTransaction`.

É o caso de uso que decide a replay (duplicata, `idempotentReplay: true`), o 503 de original ainda em voo, o conflito de payload (409), a regra de domínio (aplicada ou `REJECTED`) e o registro `FAILED` de um erro permanente. Erro transitório é relançado como foi levantado (os adaptadores o traduzem em 503 ou em retry), sem nada persistido; erro permanente que nem o registro `FAILED` consegue gravar também é relançado como foi levantado, sem registro, e a mensagem pode ser reenviada. Erros de domínio saem como `WageringError`. O caso de uso também registra as métricas e os logs de desfecho, pela porta `SubmissionObserver`.

Persistência pela porta `WagerSubmissionStore`: o adaptador Postgres (`PostgresWagerSubmissionStore`, em `src/infrastructure/wagering/wager-submission.store.ts`) delega as escritas ao Ledger Write e faz a consulta da original; os testes unitários usam um fake em memória. Os adaptadores HTTP e SQS só traduzem o resultado ou o erro (`WageringError`) em status HTTP ou disposição da fila.

## Wager Transaction

Uma operação de aposta enviada por um provider, identificada por `(provider_id, external_transaction_id)` e por `idempotency_key` (único por provider). Tipos (`kind`):

- `BET` debita; `WIN` credita; `LOSS` registra o resultado sem mover saldo;
- `REFUND` e `ROLLBACK` são reversões (ver **Reversal**);
- `OPENING` é interna (provider `internal`), uma por wallet, gerada na abertura com saldo positivo, e não pode ser submetida.

Estados (`status`): `PENDING` (ainda não aplicada), `PENDING_REFERENCE`, `PROCESSED`, `REJECTED` e `FAILED`. Estados terminais não mudam. Código: `src/domain/wallet/wager-transaction.ts`.

## Reversal

Wager Transaction de tipo `REFUND` ou `ROLLBACK`, que desfaz o efeito de uma transação de referência já `PROCESSED`. `REFUND` referencia uma `BET`; `ROLLBACK` referencia `BET`, `WIN` ou `REFUND` (`REVERSIBLE` em `src/domain/wagering/apply-transaction.ts`).

Regras, todas verificadas antes de qualquer escrita:

- a referência tem o mesmo provider, player, wallet, round e moeda (senão `REFERENCE_MISMATCH`), e está `PROCESSED` de um tipo permitido (senão `REFERENCE_KIND_INVALID`);
- o valor é exatamente o da referência: não há reversão parcial (`AMOUNT_MISMATCH`);
- cada referência é revertida no máximo uma vez, de qualquer tipo (`REFERENCE_ALREADY_REVERSED`). No banco, o índice único parcial `wager_transactions_reversal_once_uq` sobre `reference_transaction_id` (com `status = 'PROCESSED'` e `kind in ('REFUND', 'ROLLBACK')`) é a garantia final;
- um REFUND ou ROLLBACK sem referência é inválido (`400`, e barrado pelo `CHECK wager_transactions_reversal_has_reference`).

O efeito é um único lançamento que inverte o da referência: crédito se a referência debitou, débito se ela creditou.

## PENDING_REFERENCE

Estado de uma Wager Transaction (REFUND, ROLLBACK, ou WIN com referência) cuja referência ainda não chegou. A submissão responde `202`. O worker `pending-worker` reconsulta a referência com backoff exponencial, guardado em `reference_attempts` e `next_reference_attempt_at`, e expira a transação após `PENDING_REFERENCE_MAX_ATTEMPTS` consultas ou o TTL contado desde `pending_reference_since`, o que vier primeiro. Expirada, vira `REJECTED` com `REFERENCE_NOT_FOUND`.

A chegada da referência não acorda a transação pendente: quem a resolve é o worker, na primeira varredura em que ela estiver devida. A resolução roda sob o lock da wallet, e só age quem ainda detém o último lease (`pending_reference_lease_token`). Ver `ARCHITECTURE.md`, seção PENDING_REFERENCE.

## Outbox

Tabela `outbox_messages`, com os eventos de integração gravados **na mesma transação** da mudança financeira que os produziu (por Ledger Write). Eventos: `WagerTransactionProcessed`, `WalletBalanceChanged` (quando há lançamento que move saldo), `WagerTransactionRejected`, `WagerTransactionPendingReference`. Transações `FAILED` não geram evento.

O `OutboxPublisher` reivindica lotes com `FOR UPDATE SKIP LOCKED` e um lease, publica no SQS FIFO e marca como publicado. A entrega é at-least-once: o consumidor deduplica pelo `eventId`, que é o `id` da linha. Código: `src/infrastructure/outbox/outbox.publisher.ts`.
