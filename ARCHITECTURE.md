# ARCHITECTURE

Decisões, trade-offs e limitações do wagering processor, descritos como estão no código.

## Stack e organização

- NestJS 10 + Bun, PostgreSQL 16, SQS e SNS (LocalStack) — `docker-compose.yml` (dev) e `compose.test.yml` (postgres e localstack de teste).
- Camadas em `src/`: `domain/` (regras puras), `application/` (casos de uso), `infrastructure/` (SQL, migrations, SQS, logger, métricas) e `interface/` (controllers HTTP, consumidor SQS, workers agendados). `src/config.ts` valida a configuração no boot; `src/app.factory.ts` é a composição.
- `src/domain/**`: regras puras (Money, Wallet, WagerTransaction, `applyTransaction`, failureCodes, hash, política de pendentes), testadas sem banco. Não importa NestJS, ORM nem AWS SDK (checado por `src/architecture.test.ts`).

## ORM e mapeamento do Money

- **MikroORM 6** (`src/infrastructure/database/mikro-orm.config.ts`) é usado para conexão, pool, transações (`em.fork().transactional`) e **migrations** versionadas (`src/infrastructure/database/migrations`, `transactional` + `allOrNothing`).
- Não há entidades mapeadas (`entities: []`): os repositórios executam SQL explícito via `em.getConnection().execute(..., em.getTransactionContext())`. Motivo: o caminho crítico depende de `SELECT ... FOR UPDATE`, `ON CONFLICT DO NOTHING ... RETURNING`, `FOR UPDATE SKIP LOCKED` e update condicionado por versão — mais claro e auditável em SQL do que via unit-of-work. O domínio é rehidratado manualmente (`Wallet.rehydrate`, `WagerTransaction`).
- **Money** (`src/domain/money/money.ts`): imutável, `bigint` em centavos, escala fixa 2, moeda ISO de 3 letras. Entrada só por string decimal (`Money.from("25.00","BRL")`); rejeita float, notação científica, >2 casas e negativos. No banco: colunas `*_cents bigint` + `currency char(3)`; conversão por `toCents`/`fromCents` nos repositórios. Nunca há `number` de ponto flutuante no caminho do dinheiro.

## Estratégia transacional e de lock

Toda escrita que aplica uma Wager Transaction a uma wallet passa pelo **Ledger Write** (`src/infrastructure/wagering/ledger-write.ts`, classe `LedgerWrite`), o único módulo que conhece a ordem do protocolo. Os dois escritores do ledger — `PostgresWagerSubmissionStore` (submissões de HTTP e da fila, pela porta `WagerSubmissionStore`) e `PendingReferenceRepository` (adaptador Postgres do `PendingReferenceReprocessor`, agendado por `PendingReferenceWorker`, em `pending-reference.worker.ts`) — passam apenas uma **decisão**: um callback que altera os objetos de domínio em memória e devolve o lançamento de saldo e, se houver, o `retryAt`. Cada submissão ou resolução roda numa única transação SQL, nesta ordem:

1. `set local lock_timeout` e depois `select * from wallets where id = ? for update` — **lock pessimista por wallet**. Serializa todos os escritores do ledger daquela wallet (HTTP, consumidor SQS, reprocessador de pendentes); wallets distintas não competem.
2. Só na resolução de pendentes: releitura da linha com `for update` e a **guarda** opcional (cerca de lease: o token da linha tem de ser o do claim). Só na submissão: insert no inbox (`ON CONFLICT DO NOTHING`, idempotência de fila).
3. Referência de REFUND, ROLLBACK ou WIN, carregada sob o lock (`loadReference`).
4. A decisão aplica a regra de domínio (`applyTransaction`).
5. Gravação da transação: na submissão, um único `insert` com o estado final (`ON CONFLICT DO NOTHING` é a idempotência); na resolução, `update` do desfecho ou só o reagendamento (`reference_attempts`, `next_reference_attempt_at`) quando a linha continua pendente. Depois, o lançamento em `wallet_ledger_entries` e o `update wallets ... where id = ? and version = ?`. A **checagem de versão** é cinto-e-suspensório: sob o lock nunca deveria falhar; se falhar vira `TEMPORARILY_UNAVAILABLE` (503) e a transação inteira é desfeita. Quem chama nunca toca em `version`.
6. Eventos do outbox, montados pelo próprio módulo a partir do estado final, na mesma transação.

Um duplicado (chave ou `external_transaction_id` já existentes, ou mensagem de inbox já vista) não produz efeito: o escritor resolve o original fora da transação. O registro `FAILED` (erro permanente, abaixo) também é escrito pelo Ledger Write (`recordFailed`), numa transação própria, com a mesma inserção da linha da transação; não há lançamento nem evento. Os termos estão em `GLOSSARY.md`; a cobertura direta do módulo (decisão, commit único, inbox, duplicata, carteira inexistente, PENDING_REFERENCE e guarda) está em `test/integration/ledger-write.int.test.ts`. `wager-persistence.ts` ficou só com as primitivas SQL compartilhadas (`exec`, `setLockTimeout` e as formas das linhas).

O caso de uso de submissão, `WagerSubmission` (`src/application/wagering/wager-submission.ts`), tem o mesmo desenho: replay, 503 de original em voo, política de `FAILED` e classificação do erro ficam nele, e o adaptador Postgres (`PostgresWagerSubmissionStore`) só delega ao Ledger Write e faz a consulta da original. As métricas e os logs de desfecho saem do caso de uso, pela porta `SubmissionObserver` (implementada em `src/infrastructure/wagering/submission-telemetry.ts`). `WageringRepository` é só a composição usada pelo controller, pelo consumidor e pelos testes, e não tem política. O caso de uso emite `WageringError` para os desfechos de domínio e relança os erros de infraestrutura como foram levantados, de modo que os adaptadores os classificam como antes (`classifyInfraError` no HTTP, `dispositionFor` na fila; um `SyntaxError` sem registro continua indo para a DLQ). A tradução para HTTP e SQS fica nos adaptadores. Testes: `src/application/wagering/wager-submission.test.ts` (fake em memória), `test/integration/wager-submission.store.int.test.ts` (contrato do adaptador) e `test/integration/submission-outcomes.int.test.ts` (status HTTP e disposição SQS por classe de erro).

A camada `application/` orquestra por portas: `PendingReferenceReprocessor` depende só da interface `PendingReferenceStore` (consulta de vencidos, lock da wallet, escrita do desfecho e do outbox ficam no adaptador em `src/infrastructure/wagering/pending-reference.repository.ts`). Política, tamanho do lote e lease chegam por parâmetro (`PendingReferenceSettings`); a montagem fica em `createPendingReferenceReprocessor`, em `src/app.factory.ts` (raiz de composição), usada pelo papel `pending-worker` e pelos testes de integração. `src/architecture.test.ts` falha se `application/` importar `infrastructure/` ou `interface/`.

Trade-off: lock pessimista dá throughput limitado por wallet (uma escrita por vez), mas elimina retries otimistas e garante saldo nunca negativo (também há `check (balance_cents >= 0)`). Lock/serialização/deadlock (`55P03`, `40001`, `40P01`) e falhas de conexão são classificados como transitórios (`classifyInfraError`, `src/infrastructure/wagering/infra-error.ts`), que lê a mesma tabela de SQLSTATE usada pela métrica de conflito de lock (`src/infrastructure/database/sqlstate.ts`). Classificação (ticket #24), em `classifyInfraError`:
- **Transitório → `TEMPORARILY_UNAVAILABLE` (503 + `Retry-After: 1`, nada persistido):** perda de conexão (`08xxx`, `ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, `EPIPE`), falha de serialização (`40001`), deadlock (`40P01`), lock timeout (`55P03`), e também as classes `53xxx` (recursos insuficientes, ex. `53300` too many connections) e `57P` (intervenção do operador, ex. `57P01` shutdown). Ampliamos o escopo do enunciado do ticket (que dizia "demais → permanente") para essas duas classes porque são indisponibilidade do Postgres que se resolve sozinha; quem reenvia com a mesma chave não corre risco. Um erro sem código cuja mensagem contém `timeout` ou `connect` também é tratado como transitório (heurística; mantida por compatibilidade com o classificador anterior).
- **Permanente → `PERMANENT_PROCESSING_ERROR` (500, persistido como `FAILED`):** qualquer outro SQLSTATE (ex. `23505`, `42P01`, `22P02`) e erros sem código.
- **Lock timeout:** cada transação de processamento faz `set local lock_timeout` (env `WAGER_LOCK_TIMEOUT_MS`, padrão 5000 ms). Um detentor do lock da wallet além desse tempo vira `55P03` → 503, em vez de pendurar a requisição. Coberto por `test/integration/lock-timeout.int.test.ts`.
- A mesma tabela de SQLSTATE (`src/infrastructure/database/sqlstate.ts`) alimenta a métrica de conflito de lock.

Indisponibilidade temporária de Postgres/SQS é coberta por `test/integration/outage.int.test.ts` (para o container e volta: 503 + `ready=503`, depois processamento retomado e invariante mantido; outbox re-tenta e publica).

## Ledger

- `wallet_ledger_entries` é **append-only**: triggers bloqueiam `UPDATE`, `DELETE` e `TRUNCATE`. Constraint garante `balance_after = balance_before ± amount`, uma entrada por (transação, wallet).
- **`seq` por wallet** atribuído por trigger `before insert` (`max(seq)+1`). Como todo escritor já tem o lock da wallet, `seq` é contíguo e em ordem de commit; índice único `(wallet_id, seq)` falha alto se isso for violado. A paginação do ledger usa `seq` (keyset) em vez de `created_at`, que é capturado antes do lock e pode commitar fora de ordem.
- Reconciliação (`POST /wallets/:id/reconciliation`) recompõe o saldo a partir do ledger e reporta divergência (métrica + log `error`).

## Transições de estado

`WagerTransaction` (`src/domain/wallet/wager-transaction.ts`): `PENDING -> PROCESSED | REJECTED | FAILED | PENDING_REFERENCE`; `PENDING_REFERENCE -> PROCESSED | REJECTED | FAILED`. Qualquer transição a partir de um estado terminal, e `PENDING_REFERENCE -> PENDING_REFERENCE`, lançam `InvalidTransactionStateError`. `affectsBalance()` é falso só para LOSS; `requiresReference()` é verdadeiro para REFUND e ROLLBACK. Estados terminais não mudam (`assertNotTerminal`). `OPENING` é interno (provider `internal`, um por wallet) e não pode ser submetido. Como todo crédito, ele gera `WagerTransactionProcessed` + `WalletBalanceChanged` na outbox, na mesma transação da criação da wallet.

- BET debita; WIN credita; LOSS não move saldo (registro de rodada).
- **Valor**: BET/WIN/REFUND/ROLLBACK exigem `amount > 0`; LOSS aceita `0.00` (não move saldo, README §7). Valores negativos são sempre `VALIDATION_ERROR`.
- REFUND referencia BET; ROLLBACK referencia BET, WIN ou REFUND. Referência precisa estar `PROCESSED`, com mesmo provider/player/wallet/round e moeda (divergência: `REFERENCE_MISMATCH`) e mesmo valor (sem reversão parcial). REFUND/ROLLBACK sem referência é `400` e também é barrado pelo CHECK `wager_transactions_reversal_has_reference`.
- WIN com referência exige um BET `PROCESSED` do mesmo Round (outro tipo ou não processado: `REFERENCE_KIND_INVALID`; outro Round/player/provider/wallet: `REFERENCE_MISMATCH`); referência ausente vira `PENDING_REFERENCE`.
- **Reversão única**: índice único parcial `(reference_transaction_id) where status='PROCESSED' and kind in ('REFUND','ROLLBACK')`. A checagem de domínio (`REFERENCE_ALREADY_REVERSED`) roda sob o lock; o índice é o backstop.
- **`FAILED`** (README §6.3, erro permanente de infraestrutura): um erro não classificado como transitório nem de domínio desfaz a transação SQL de processamento; em seguida, numa **transação separada** (`LedgerWrite.recordFailed`), a transação é gravada como `FAILED` com `failureCode = PERMANENT_PROCESSING_ERROR`, `processed_at` e o saldo corrente (sem lançamento, sem mudança de saldo). É terminal e auditável: o replay com a mesma chave devolve o mesmo `FAILED` (500). Se a própria gravação falhar, o erro original sobe (500 sem registro). Erros transitórios (503) nunca viram `FAILED`.

## failureCodes e mapa HTTP

Fonte única: `src/domain/wagering/failure-code.ts` (`OUTCOME_BY_FAILURE_CODE` + `HTTP_STATUS_BY_OUTCOME`).

| Classe | HTTP | failureCodes | Persistido? |
|---|---|---|---|
| PROCESSED | 200 | — | sim |
| PENDING (inclui PENDING_REFERENCE) | 202 | — | sim |
| VALIDATION_ERROR | 400 | `VALIDATION_ERROR` (Idempotency-Key ausente ou vazio, payload inválido, kind `OPENING`, cursor inválido) | não |
| NOT_FOUND | 404 | `WALLET_NOT_FOUND` (só em GET), `TRANSACTION_NOT_FOUND` | não |
| IDEMPOTENCY_CONFLICT | 409 | `IDEMPOTENCY_CONFLICT` | não |
| BUSINESS_REJECTION | 422 | `INSUFFICIENT_FUNDS`, `CURRENCY_MISMATCH`, `WALLET_NOT_FOUND` (carteira inexistente ou playerId que não é dono; sem saldo na resposta), `REFERENCE_MISMATCH`, `REFERENCE_KIND_INVALID` (também para referência não `PROCESSED`), `AMOUNT_MISMATCH`, `REFERENCE_ALREADY_REVERSED`, `REVERSAL_WOULD_OVERDRAW`, `REFERENCE_NOT_FOUND` | sim (`REJECTED`) |
| PERMANENT_FAILURE | 500 | `PERMANENT_PROCESSING_ERROR` | sim (`FAILED`), em transação separada após o rollback |
| TRANSIENT_FAILURE (categoria) | 503 | `TEMPORARILY_UNAVAILABLE`, com `Retry-After: 1` | não — reenviar com a mesma chave é seguro |

Rejeições de negócio são persistidas e o replay devolve o mesmo 422.

**Carteira desconhecida ou playerId que não é dono** (ambos `WALLET_NOT_FOUND`, 422, `REJECTED`): são indistinguíveis para o Provider, para não vazar a existência de carteiras de outros Players, e a resposta traz `balance: null`. A linha é persistida para que a mesma chave replay o resultado. A FK `wager_transactions.wallet_id -> wallets` foi substituída por um trigger (`Migration20261201120000_unknown_wallet_rejection`): só uma linha `REJECTED` com `WALLET_NOT_FOUND` pode referenciar uma carteira inexistente. O trigger dispara em `insert` e em `update of wallet_id, status, failure_code`, as únicas colunas que podem apontar a linha para uma carteira inexistente ou tirá-la desse estado. Os lançamentos mantêm a FK para `wallets`. `GET` de carteira inexistente continua 404: o código `WALLET_NOT_FOUND` é o mesmo nas duas superfícies, mas o `GET` usa a classe `NOT_FOUND` explicitamente, enquanto o mapa padrão do código é `BUSINESS_REJECTION` (422), igual à linha persistida pelo `POST`.

**Snapshot de saldo**: toda linha `WALLET_NOT_FOUND` tem `result_balance_cents` nulo (não só a resposta), para não vazar o saldo de uma carteira que o Provider talvez não possua. O replay da mesma chave também não devolve saldo. Essa regra fica em um único helper (`discloseBalanceFor`, em `failure-code.ts`), usado pela persistência, pelo caminho de processamento e pela resolução de duplicatas.

**Rollback da migração**: o `down()` de `Migration20261201120000_unknown_wallet_rejection` recria a FK `wager_transactions.wallet_id -> wallets`. Assim que existir uma linha `WALLET_NOT_FOUND` com carteira inexistente, a FK não pode ser recriada e o `down()` falha e fica bloqueado. Ele nunca apaga linhas de auditoria: reverter exige uma decisão explícita de retenção dessas linhas, tomada fora desta migração.

## Idempotência e hash do payload

- `Idempotency-Key` obrigatório; índice único `(provider_id, idempotency_key)` no banco (não em memória), mais unique `(provider_id, external_transaction_id)`. A chave é escopada por provider (`Migration20261201130000_idempotency_per_provider`): a mesma chave enviada por outro provider é uma submissão independente, não replay nem conflito.
- `payloadHash` v1 (`src/domain/wagering/payload-hash.ts`): `sha256:` + SHA-256 do JSON canônico dos campos de negócio (chaves ordenadas recursivamente, sem espaços, `undefined` omitido, Money normalizado — `"25"` e `"25.00"` têm o mesmo hash). A chave e metadados de transporte não entram no hash.
- Duplicata: o insert com `ON CONFLICT DO NOTHING` não retorna linha; fora da transação, `resolveDuplicate` busca a original. Mesma chave + mesmo hash → replay com o status/saldo originais (`result_balance_cents` gravado), `idempotentReplay: true`. Chave ou `externalTransactionId` iguais com payload diferente → 409.
- **503 "original still in flight"**: se a linha original existe mas ainda não tem `result_balance_cents` (caso de corrida residual), responde `TEMPORARILY_UNAVAILABLE` em vez de inventar um resultado; o cliente reenvia.

## PENDING_REFERENCE (TTL de pendentes)

REFUND/ROLLBACK (e WIN com referência) cuja referência ainda não chegou fica `PENDING_REFERENCE` (202). Política em `src/domain/wagering/pending-reference.ts`: backoff exponencial 1s, 2s, 4s… limitado a 60s, **no máximo 10 tentativas e TTL de 15 min** contados desde que a transação ficou pendente (`pending_reference_since`), o que vier primeiro; depois disso vira `REJECTED` com `REFERENCE_NOT_FOUND`. Os cinco limites são configuráveis por ambiente (padrões entre parênteses): `PENDING_REFERENCE_MAX_ATTEMPTS` (10), `PENDING_REFERENCE_TTL_MS` (900000), `PENDING_REFERENCE_BACKOFF_BASE_MS` (1000), `PENDING_REFERENCE_BACKOFF_FACTOR` (2) e `PENDING_REFERENCE_BACKOFF_CAP_MS` (60000). O arrendamento da varredura é configurável por `PENDING_REFERENCE_LEASE_MS` (30000). Com os padrões, as 10 consultas do worker cobrem cerca de 5 minutos, então o limite de tentativas costuma vencer antes do TTL; o TTL é o teto de espera quando o backoff ou o limite são reconfigurados para algo mais longo. `reference_attempts` conta só as consultas do worker que não acharam a referência e foram reagendadas: a primeira, feita pela própria submissão, não conta, erros transitórios de infraestrutura também não, e a consulta que esgota a política e expira a dependente não é gravada.

A agenda fica em `reference_attempts`, `next_reference_attempt_at` e `pending_reference_since`; um `CHECK` exige as três enquanto o status for `PENDING_REFERENCE`, e um índice parcial cobre a varredura. A chegada da referência não acorda as dependentes: processar uma BET não dispara nenhuma transação pendente. Quem resolve é sempre o worker, na primeira varredura em que a dependente estiver devida, depois do backoff. Se a referência chegou `PROCESSED`, a dependente é aplicada ou rejeitada pelas regras da Spec 3; se chegou `REJECTED` ou `FAILED`, a dependente vira `REJECTED` com `REFERENCE_KIND_INVALID` nessa varredura.

O `PendingReferenceWorker` (papel `pending-worker`) varre a cada `PENDING_REFERENCE_POLL_MS` (padrão 500 ms) em duas etapas. Primeiro, numa transação curta, arrenda um lote de linhas vencidas com `FOR UPDATE SKIP LOCKED`, empurrando `next_reference_attempt_at` `PENDING_REFERENCE_LEASE_MS` à frente como lease (padrão 30 s). Depois, cada id é processado numa transação própria: trava a wallet, relê a linha e só continua se ela ainda estiver `PENDING_REFERENCE`. Assim, várias instâncias não processam a mesma transação duas vezes, e a ordem de lock (wallet primeiro) é a mesma da Spec 3. Se uma instância morrer, suas linhas ficam arrendadas até o lease expirar e outra as retoma sem efeito duplicado. Cada arrendamento grava um token novo em `pending_reference_lease_token`, e a instância só age se o token ainda for o da linha depois de travar a wallet; assim, um lease que expirou enquanto a instância esperava o lock não repete a consulta (a instância que perdeu o lease apenas incrementa `pending_reference_lease_lost_total`). A espera pelo lock da wallet é limitada por `WAGER_LOCK_TIMEOUT_MS`, como nas submissões. Um erro transitório desfaz só a transação daquela linha, o restante do lote continua, e a linha volta a ser devida quando o lease expira, sem consumir tentativa; esses erros aparecem em `pending_reference_transient_errors_total`. `pending_reference_retries_total` e `pending_reference_expired_total` são incrementados só depois do commit, então uma escrita desfeita não conta. Um erro permanente é registrado no log (`pending_reference.sweep_failed`, só com o código) depois que o lote termina. O tamanho do lote vem de `PENDING_REFERENCE_BATCH_SIZE` (padrão 50). A resolução passa pelo mesmo Ledger Write das submissões (mesma carga da referência e mesma aplicação de `applyTransaction`), com a guarda de lease.

**Replay e consultas (ticket 42).** Reenviar uma submissão pendente devolve 202 `PENDING_REFERENCE` com `idempotentReplay: true` e o saldo do momento em que ficou pendente. Depois da resolução, o replay devolve o desfecho final (200 ou 422) com o saldo gravado na resolução, não o saldo atual, porque o Ledger Write grava a foto do saldo na mesma transação que resolve a linha. Expiração é terminal: o replay devolve o `REFERENCE_NOT_FOUND` com o saldo da expiração. Enquanto a transação está pendente, `GET /wagering/transactions/:id` e `GET /providers/:providerId/wagering/transactions/:externalTransactionId` mostram `referenceAttempts` e `nextReferenceAttemptAt`; esses campos somem quando a transação é resolvida. Durante o arrendamento de um lote, `nextReferenceAttemptAt` mostra o fim do lease (até `PENDING_REFERENCE_LEASE_MS` à frente), não a próxima tentativa real.

## Outbox

Eventos de integração entram em `outbox_messages` na mesma transação da mudança financeira. O publisher reivindica lotes com `FOR UPDATE SKIP LOCKED` e um **lease** (avança `next_attempt_at` em 30s); se a instância morrer entre claim e publish, o lease expira e outra retoma. Entrega é at-least-once (consumidores devem deduplicar pelo id do evento); falhas fazem backoff via `attempts`/`next_attempt_at`.

Cada estado terminal deixa um evento com a transação como agregado: `PROCESSED` → `WagerTransactionProcessed` (mais `WalletBalanceChanged` quando o lançamento move saldo), `REJECTED` → `WagerTransactionRejected`. **`FAILED` não publica evento**, por decisão: a transação de processamento foi desfeita, então não há efeito financeiro que um consumidor precise acompanhar; o provedor já recebeu o 500 de forma síncrona e pode repetir com a mesma chave; e a contagem de falhas aparece em `wager_transactions_total{status="FAILED"}`. Se um consumidor passar a precisar acompanhar falhas, o lugar de emitir o evento é `recordFailed`, na mesma transação que grava o `FAILED`.

## Consumidor SQS, inbox e DLQ

- Fila FIFO; cada mensagem passa por `parseEnvelope` + `parseTransaction` + `submitTransaction` (mesmas validações de domínio do HTTP).
- **Envelope** (README §10): `messageId` não vazio, `type === "WagerTransactionRequested"` e `occurredAt` ISO-8601 válido; caso contrário `VALIDATION_ERROR` → DLQ (permanente).
- **Inbox** `(consumer_name, message_id)` inserido na mesma transação dos efeitos: redelivery é detectado e não reaplica.
- Disposição (`dispositionFor`): resultados de negócio, replays e `FAILED` gravado (`REJECTED`, 404, 409, `FAILED` como resultado) → ack; `TEMPORARILY_UNAVAILABLE` **e erros não classificados** (inclusive um erro permanente que não pôde ser gravado como `FAILED`) → retry com backoff (`base * 2^(n-1)`, máx. 15 min) até `maxAttempts` (5), depois DLQ; JSON malformado e payload/envelope inválido → DLQ na hora.

## Autenticação

Decisão: **não integrar IdP** neste timebox (auth não pontua, README §2). O ponto de extensão está explícito em `src/interface/auth/provider-auth.guard.ts`:

- `ProviderIdentityPort.authenticate(headers) -> ProviderPrincipal | null` e `ProviderAuthGuard` (401 quando `null`), aplicado com `@UseGuards` nos controllers de wallets, wagering e queries, e por rota em `POST /wallets/:walletId/reconciliation`. **Endpoints operacionais ficam sem guard: `/health/live`, `/health/ready` e `/metrics`.**
- Adapter atual: `AllowAllProviderIdentity` (no-op, `providerIds: '*'`), registrado em `app.factory.ts` sob `PROVIDER_IDENTITY`.
- Desenho que adotaria: Keycloak/Zitadel no compose, client-credentials por provider; adapter que valida o JWT via JWKS (issuer, audience, expiração) e mapeia uma claim para `providerIds`; o controller rejeitaria (403) quando `providerId` do payload não estiver em `principal.providerIds`.
- Mensagens SQS são canal interno confiável (sem guard), mas o `providerId` da mensagem passa pelas mesmas validações de domínio (formato, unicidade `(provider, externalId)`, referência com mesmo provider, player/wallet coerentes).

## Observabilidade

- Métricas e logs de desfecho de submissão (`wager_transactions_total`, `wager_duplicates_total`, `wager_processing_latency_ms`, `wager_errors_total`, `wager_lock_conflicts_total`, `wager.processed`, `wager.duplicate`, `wager.failed`) são registrados pelo caso de uso. Validação do payload, que acontece antes da submissão, é registrada pelo controller e pelo consumidor, pelo mesmo `submissionTelemetry`.
- Logs JSON estruturados (`src/infrastructure/observability/logger.ts`) com `correlationId` (Idempotency-Key), `messageId`, `transactionId`, `walletId`, `failureCode`, `durationMs`.
- `GET /metrics`: `wager_transactions_total{status}`, `wager_duplicates_total`, `wager_errors_total{failureCode}`, `wager_lock_conflicts_total`, `wager_processing_latency_ms`, `outbox_pending`, `outbox_lag_ms`, `outbox_published_total`, `outbox_publish_failures_total`, `pending_reference_retries_total`, `pending_reference_expired_total`, `pending_reference_lease_lost_total`, `pending_reference_transient_errors_total`, `sqs_retries_total`, `sqs_dlq_total`, `reconciliations_total`, `reconciliation_divergences_total`.
- `GET /health/live` e `/health/ready` (checa Postgres e SQS; 503 se algum estiver fora).

## Teste de carga

- `bun run test:load` (`test/load/`): gerador próprio com carga em taxa aberta (latência medida desde o horário agendado), réplicas reais de cada papel e invariantes financeiras verificadas por SQL ao fim. Parâmetros e cenários estão no README, seção "Teste de carga".
- O veredito depende só das invariantes; não há limite de RPS ou latência.
- Relatório de referência, com análise escrita à mão: [`docs/load-test/REFERENCE.md`](docs/load-test/REFERENCE.md) (pendente de uma execução completa).

## Limitações e dívida técnica

- **Métricas em memória por instância** (`Metrics` com `Map`): somem no restart e não agregam entre réplicas; o caminho natural é Prometheus/OpenTelemetry.
- Throughput por wallet limitado pelo lock pessimista; hot wallets serializam.
- Outbox e SQS são at-least-once; não há exactly-once ponta a ponta.
- Autenticação é no-op (ver seção acima).
