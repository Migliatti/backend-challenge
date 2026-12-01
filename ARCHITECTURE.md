# ARCHITECTURE

Decisões, motivos, alternativas descartadas, trade-offs e limitações do processador distribuído de wagering, descritos como estão no código. Vocabulário de domínio: [GLOSSARY.md](GLOSSARY.md). Cada decisão relevante tem uma ADR própria em [`docs/adr/`](docs/adr/).

## Índice de decisões (ADRs)

| ADR | Decisão | Seção |
|---|---|---|
| [0001](docs/adr/0001-lock-pessimista-por-wallet.md) | Lock pessimista por Wallet (`select ... for update`) | Concorrência |
| [0002](docs/adr/0002-idempotencia-persistente-por-provider.md) | Idempotência persistente, com escopo por Provider | Idempotência |
| [0003](docs/adr/0003-um-codigo-papeis-por-processo.md) | Um código, um papel por processo (`ROLE`) | Visão geral |
| [0004](docs/adr/0004-uma-reversal-por-referencia.md) | Uma Reversal por Referência, de qualquer tipo | Correção financeira |
| [0005](docs/adr/0005-eventos-no-topico-sns.md) | Destino dos eventos: tópico SNS `wagering-events` (implementação divergente) | Mensageria |
| [0006](docs/adr/0006-pending-reference-worker-com-lease.md) | Worker de PENDING_REFERENCE com lease e fence | Mensageria e falhas |
| [0007](docs/adr/0007-politica-de-pending-reference.md) | Política de pendentes: backoff, 10 tentativas, TTL de 15 min | Mensageria e falhas |
| [0008](docs/adr/0008-ledger-append-only-com-seq.md) | Ledger append-only, com sequência por Wallet | Correção financeira |
| [0009](docs/adr/0009-outbox-e-inbox-na-mesma-transacao.md) | Inbox e outbox na mesma transação do efeito financeiro | Mensageria e falhas |
| [0010](docs/adr/0010-sql-explicito-sobre-mikroorm.md) | SQL explícito sobre MikroORM, sem entidades mapeadas | Modelagem |
| [0011](docs/adr/0011-money-em-centavos-bigint.md) | Money persistido como centavos inteiros (`bigint`) | Correção financeira |
| [0012](docs/adr/0012-classificacao-de-falhas.md) | Classificação de falhas: rejeição, transitória ou permanente | Idempotência e falhas |
| [0013](docs/adr/0013-carteira-desconhecida-rejeitada-com-persistencia.md) | Carteira desconhecida é REJECTED e fica persistida | Modelagem |
| [0014](docs/adr/0014-autenticacao-adiada-com-ponto-de-extensao.md) | Autenticação adiada, com ponto de extensão | Autenticação |
| [0015](docs/adr/0015-observabilidade-logs-e-metricas.md) | Logs com contexto automático e métricas com catálogo fixo | Observabilidade |

## Visão geral e papéis

Um único código roda em quatro papéis, escolhidos pela variável `ROLE` (ADR 0003). Todo papel expõe `GET /health/live`, `GET /health/ready` e `GET /metrics`. Só `api` liga a porta pública (`PORT`); os workers usam a `OPS_PORT`, interna.

| Papel (`ROLE`) | Função | Entrada | Escala |
|---|---|---|---|
| `api` | HTTP do Provider: wallets, submissões, consultas, reconciliação | HTTP | réplicas atrás de balanceador |
| `consumer` | Consome `wager-transactions.fifo` pelo mesmo caso de uso do HTTP | SQS | réplicas concorrentes |
| `outbox` | Publica os eventos gravados na outbox | tabela `outbox_messages` | réplicas com `SKIP LOCKED` |
| `pending-worker` | Reavalia transações `PENDING_REFERENCE` | tabela `wager_transactions` | réplicas com lease e fence |

Fluxo de uma Wager Transaction, do ponto de entrada até a outbox:

```mermaid
flowchart LR
  P["Provider"] -->|"POST /wagering/transactions"| API["papel api"]
  P -->|"WagerTransactionRequested"| Q["SQS wager-transactions.fifo"]
  Q --> CON["papel consumer"]
  API --> TX
  CON --> TX
  subgraph TX ["Transação SQL única (uma por submissão)"]
    direction TB
    L["lock FOR UPDATE da Wallet"] --> IB["inbox (só SQS)"]
    IB --> WT["wager_transactions + wallet_ledger_entries + saldo"]
    WT --> OB["outbox_messages"]
  end
  TX -->|"commit"| DB[("PostgreSQL")]
  DB -.->|"linhas não publicadas"| OUT["papel outbox"]
  OUT -->|"at-least-once"| EV["SQS wallet-events.fifo (destino atual, ADR 0005)"]
  PW["papel pending-worker"] -->|"varredura com lease"| TX
```

Na API, a resposta HTTP e o `ack` do SQS só acontecem depois do commit. A publicação de eventos é sempre posterior ao commit (restrição 4).

## Correção financeira

**Mapeamento e acesso a dados.** MikroORM 6 cuida de conexão, pool, transações e migrations reversíveis, mas não há entidades mapeadas: os repositórios executam SQL explícito dentro da transação (ADR 0010). O motivo é que o caminho crítico depende de `select ... for update`, `on conflict do nothing returning`, `for update skip locked` e de updates condicionados. **Alternativa descartada:** unit of work com entidades mapeadas, que escondem esses locks atrás da sessão.

**Money.** `Money` (`src/domain/money/money.ts`) é imutável, aceita string decimal com até duas casas e moeda ISO-4217, e opera com inteiros. Nenhum `number` de ponto flutuante passa pelo caminho do dinheiro. No banco, cada valor ocupa `*_cents bigint` mais `currency char(3)`, convertido por `toCents`/`fromCents` (ADR 0011). A história 26 da Spec 6 escreve `NUMERIC(19,2)`; a divergência está registrada na ADR 0011 e na seção de divergências.

**Estratégia transacional.** Toda escrita que aplica uma Wager Transaction a uma Wallet passa pelo **Ledger Write** (`src/infrastructure/wagering/ledger-write.ts`, classe `LedgerWrite`), o único módulo que conhece a ordem do protocolo. Os dois escritores do ledger, `PostgresWagerSubmissionStore` (submissões de HTTP e da fila, pela porta `WagerSubmissionStore` do caso de uso) e `PendingReferenceRepository` (adaptador do `PendingReferenceReprocessor`, agendado pelo papel `pending-worker`), passam só uma **decisão**: um callback que altera os objetos de domínio em memória e devolve o lançamento de saldo e, se houver, o `retryAt`. Cada submissão ou resolução roda numa única transação SQL:

1. `set local lock_timeout` com `WAGER_LOCK_TIMEOUT_MS` (padrão 5000 ms).
2. `select * from wallets where id = ? for update`: lock pessimista por Wallet (ADR 0001). A espera é medida em `wallet_lock_wait_seconds{channel}`, com `channel` = `http`, `sqs` ou `worker`, conforme quem chamou.
3. Só na resolução de pendentes: releitura da linha com `for update` e a guarda opcional (cerca de lease: o token da linha tem de ser o do claim). Só na submissão: insert na inbox, na mesma transação (ADR 0009).
4. Referência de REFUND, ROLLBACK ou WIN, carregada sob o lock.
5. A decisão aplica a regra de domínio (`applyTransaction`).
6. Gravação da transação: na submissão, um único insert com o estado final e `on conflict do nothing` (idempotência, ADR 0002); na resolução, o update do desfecho, ou só o reagendamento quando a linha continua pendente. Depois, o lançamento em `wallet_ledger_entries` e `update wallets ... where id = ? and version = ?`, a checagem de versão sob o lock.
7. Eventos gravados na outbox, montados a partir do estado final da transação e da Wallet, com o `correlation_id` da unidade de trabalho que escreveu.

Se qualquer passo levantar erro transitório, a transação inteira é desfeita e nada é persistido (503). Erro permanente desfaz a transação e grava `FAILED` numa transação separada (ADR 0012); esse registro é `LedgerWrite.recordFailed`: uma transação própria, com a mesma inserção da linha da transação, sem lançamento, sem alteração de saldo e sem evento. Não passa pela sequência acima. Uma duplicata (chave ou `external_transaction_id` já existentes, ou mensagem de inbox já vista) não grava transação, lançamento, carteira nem outbox (uma mensagem de inbox nova ainda grava sua linha de inbox): o escritor resolve o original fora da transação. `wager-persistence.ts` ficou só com as primitivas SQL compartilhadas (`exec`, `setLockTimeout` e as formas das linhas). A cobertura direta do módulo (decisão, commit único, inbox, duplicata, carteira inexistente, PENDING_REFERENCE e guarda) está em `test/integration/ledger-write.int.test.ts`.

**Caso de uso de submissão.** `WagerSubmission` (`src/application/wagering/wager-submission.ts`) aplica uma Wager Transaction recebida por HTTP ou pela fila uma única vez por Idempotency-Key do provider, e responde qualquer repetição com o resultado original (ADR 0002). Replay, o 503 de original ainda em voo, o conflito de payload (409), a regra de domínio e o registro `FAILED` de um erro permanente são decididos nele. Erro transitório é relançado como foi levantado, sem nada persistido. Erro permanente que nem o `FAILED` consegue gravar também é relançado como foi levantado, sem registro. Os adaptadores só traduzem: o HTTP em status e `Retry-After`, a fila em disposição (`dispositionFor`). A persistência entra pela porta `WagerSubmissionStore`, implementada por `PostgresWagerSubmissionStore` (escritas pelo Ledger Write, consulta da original em SQL); os testes unitários usam um fake em memória. Métricas e logs de desfecho saem do caso de uso, pela porta `SubmissionObserver` (ver Observabilidade). `WageringRepository` é só a composição usada pelo controller, pelo consumidor e pelos testes. Testes: `src/application/wagering/wager-submission.test.ts`, `test/integration/wager-submission.store.int.test.ts` (contrato do adaptador) e `test/integration/submission-outcomes.int.test.ts` (status HTTP e disposição SQS por classe de erro).

A camada `application/` orquestra por portas: `PendingReferenceReprocessor` depende só da interface `PendingReferenceStore` (consulta de vencidos, lock da wallet, escrita do desfecho e do outbox ficam no adaptador em `src/infrastructure/wagering/pending-reference.repository.ts`). Política, tamanho do lote e lease chegam por parâmetro (`PendingReferenceSettings`); a montagem fica em `createPendingReferenceReprocessor`, em `src/app.factory.ts` (raiz de composição), usada pelo papel `pending-worker` e pelos testes de integração. `src/architecture.test.ts` falha se `application/` importar `infrastructure/` ou `interface/`.

**Regras de negócio.**

| Kind | Efeito no saldo | Lançamento | Regra principal |
|---|---|---|---|
| BET | débito | 1 DEBIT | rejeitada se o saldo não cobrir o valor (`INSUFFICIENT_FUNDS`) |
| WIN | crédito | 1 CREDIT | com referência, aponta para uma BET `PROCESSED` da mesma Rodada |
| LOSS | nenhum | nenhum | registra a rodada sem mover saldo; aceita `0.00` |
| REFUND | crédito | 1 CREDIT | reverte uma BET `PROCESSED`, uma única vez (ADR 0004) |
| ROLLBACK | inverso da referência | 1 lançamento invertido | referencia BET, WIN ou REFUND, uma única vez |
| OPENING | crédito | 1 CREDIT | interno: criado com a Wallet, nunca submetido |

Valores de BET, WIN, REFUND e ROLLBACK precisam ser maiores que zero. Valores negativos são sempre `VALIDATION_ERROR`. REFUND e ROLLBACK exigem `referenceExternalTransactionId`; a referência é resolvida por `(providerId, referenceExternalTransactionId)` e precisa ter o mesmo provider, player, wallet, moeda e Rodada. O valor da reversão deve ser igual ao da referência: reversão parcial está fora do escopo.

**Ledger.** `wallet_ledger_entries` é append-only: triggers bloqueiam `UPDATE`, `DELETE` e `TRUNCATE`, e cada lançamento tem `seq` por Wallet, atribuído por trigger e usado na paginação (ADR 0008). Um lançamento errado nunca é editado: a correção é uma nova operação.

**Reconciliação.** `POST /wallets/:walletId/reconciliation` recalcula o saldo a partir do ledger e compara com o saldo armazenado. É somente leitura: uma divergência gera a métrica `wallet_reconciliation_divergence_total` e o log `reconciliation.divergence` (nível `error`, com o sinal da diferença, sem os saldos). Nada é corrigido automaticamente.

**Invariante final.** Os testes de concorrência e de carga verificam `wallet.balance == saldo reconstruído pelo ledger`, e `wallet.balance >= 0`.

## Concorrência

A unidade de concorrência é a Wallet (ADR 0001). Duas submissões na mesma Wallet se serializam no `for update`; Wallets distintas não se bloqueiam. A checagem de versão no update é só um cinto-e-suspensório, e a falha dela vira 503. A escolha entre lock pessimista, otimista e update atômico foi decidida pelo trade-off descrito na ADR 0001.

**Cenário obrigatório: saldo 100.00 contra duas apostas de 80.00.** O teste `two simultaneous 80.00 BETs on 100.00` (`test/concurrency/concurrency.int.test.ts`) dispara as duas submissões em paralelo. Sequência esperada:

1. A transação A trava a Wallet, lê 100.00, debita 80.00, grava o lançamento DEBIT e confirma. Saldo 20.00.
2. A transação B espera o lock. Quando obtém, relê a Wallet já com o saldo confirmado por A (20.00), não cabe 80.00, e a operação é gravada como `REJECTED` com `INSUFFICIENT_FUNDS`, sem lançamento.

Resultado observado: exatamente uma BET `PROCESSED`, uma `REJECTED`, saldo final 20.00 e exatamente um lançamento de débito. Um retry com a mesma chave devolve o resultado gravado e não debita de novo.

**Outros cenários cobertos** (`test/concurrency/`): a mesma BET enviada 50 vezes em paralelo debita uma vez; muitas BETs distintas em uma Wallet nunca deixam saldo negativo; Wallets distintas progridem em paralelo; REFUND duplo ou REFUND com ROLLBACK simultâneos creditam uma vez; a mesma Idempotency-Key enviada a duas Wallets ao mesmo tempo resulta em uma `PROCESSED` e um `IDEMPOTENCY_CONFLICT`; e o pending-worker, com workers mortos com SIGKILL no meio de um lote, resolve cada linha uma vez.

**Custo.** O lock é a fonte de limite de throughput por Wallet. Uma hot wallet serializa todas as operações; o cenário `hot` do teste de carga mede esse custo (`docs/load-test/REFERENCE.md`).

## Idempotência e falhas

**Replay e Conflito.** `Idempotency-Key` é obrigatória. A unicidade é `(provider_id, idempotency_key)` e `(provider_id, external_transaction_id)` no banco, não em memória (ADR 0002). Mesma chave com o mesmo `payloadHash` (SHA-256 do JSON canônico dos campos de negócio; `"25"` e `"25.00"` têm o mesmo hash) é Replay: devolve o status e o saldo gravados, com `idempotentReplay: true`. Mesma chave com payload diferente é Conflito (409). Se a linha original existe mas ainda não tem saldo gravado (corrida residual), a resposta é 503 e o cliente reenvia.

**Máquina de estados** (`src/domain/wallet/wager-transaction.ts`). As transições aceitas pelo domínio:

```mermaid
stateDiagram-v2
  [*] --> PENDING
  PENDING --> PROCESSED
  PENDING --> REJECTED
  PENDING --> FAILED
  PENDING --> PENDING_REFERENCE
  PENDING_REFERENCE --> PROCESSED
  PENDING_REFERENCE --> REJECTED
  PENDING_REFERENCE --> FAILED
  PROCESSED --> [*]
  REJECTED --> [*]
  FAILED --> [*]
```

`PROCESSED`, `REJECTED` e `FAILED` são terminais: qualquer transição a partir deles lança `InvalidTransactionStateError`. `PENDING_REFERENCE -> PENDING_REFERENCE` também é proibido. Na prática, `FAILED` é gravado direto pelo caminho da submissão, após o rollback da transação de processamento.

**Taxonomia de Failure Codes** (fonte única: `src/domain/wagering/failure-code.ts`). Cada código cai em uma classe de resultado, e cada classe tem exatamente um status HTTP:

| Classe | HTTP | Failure codes | Persistido? |
|---|---|---|---|
| PROCESSED | 200 | — | sim (`PROCESSED`) |
| PENDING | 202 | — (inclui `PENDING_REFERENCE`) | sim |
| VALIDATION_ERROR | 400 | `VALIDATION_ERROR` (chave ausente ou vazia, payload inválido, kind `OPENING`, cursor inválido) | não |
| NOT_FOUND | 404 | `TRANSACTION_NOT_FOUND`; `WALLET_NOT_FOUND` apenas em GET de wallet | não |
| IDEMPOTENCY_CONFLICT | 409 | `IDEMPOTENCY_CONFLICT` | não |
| BUSINESS_REJECTION | 422 | `INSUFFICIENT_FUNDS`, `CURRENCY_MISMATCH`, `WALLET_NOT_FOUND` (carteira inexistente ou playerId que não é dono, `balance: null`, ADR 0013), `REFERENCE_MISMATCH`, `REFERENCE_KIND_INVALID` (também para referência não `PROCESSED`), `AMOUNT_MISMATCH`, `REFERENCE_ALREADY_REVERSED`, `REVERSAL_WOULD_OVERDRAW`, `REFERENCE_NOT_FOUND` | sim (`REJECTED`) |
| PERMANENT_FAILURE | 500 | `PERMANENT_PROCESSING_ERROR` | sim (`FAILED`, em transação separada) |
| TRANSIENT_FAILURE | 503 + `Retry-After: 1` | `TEMPORARILY_UNAVAILABLE` | não: reenviar com a mesma chave é seguro |

Rejeições de negócio são persistidas e o Replay devolve o mesmo 422. `REVERSAL_WOULD_OVERDRAW` é um código distinto de `INSUFFICIENT_FUNDS` porque são situações operacionais diferentes: a primeira vem de um estorno, a segunda de uma aposta.

**Classificação de erros de infraestrutura** (`src/infrastructure/wagering/infra-error.ts`, tabela de SQLSTATE em `src/infrastructure/database/sqlstate.ts`). Transitórios: `08xxx` (conexão), `40001` (serialização), `40P01` (deadlock), `55P03` (lock timeout), classes `53xxx` e `57P`, e erros de Node `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EPIPE`, além de mensagens que contêm `timeout` ou `connect` (heurística mantida do classificador anterior). Todo o resto é permanente (ADR 0012).

**Lock timeout.** Cada transação de processamento faz `set local lock_timeout`. Um detentor do lock além desse tempo vira `55P03` → 503, e a requisição não fica pendurada. Coberto por `test/integration/lock-timeout.int.test.ts`.

## Mensageria e falhas

**Inbox e outbox.** A inbox (`(consumer_name, message_id)`) e as linhas da outbox são gravadas na mesma transação do efeito financeiro. O publisher do papel `outbox` reivindica linhas vencidas com `FOR UPDATE SKIP LOCKED` e lease de 30 s; publica; marca `published_at` ou reagenda com backoff. Entrega é at-least-once e a outbox não desiste de publicar (ADR 0009). Consumidores deduplicam pelo `eventId`.

**Eventos publicados.** Cada estado terminal gera um evento com a Wager Transaction como agregado:

| Evento | Quando |
|---|---|
| `WagerTransactionProcessed` | toda transação `PROCESSED`, inclusive LOSS e OPENING |
| `WalletBalanceChanged` | somente quando o saldo muda (inclusive OPENING) |
| `WagerTransactionRejected` | `REJECTED`, inclusive `REFERENCE_NOT_FOUND` por expiração |
| `WagerTransactionPendingReference` | referência ausente |

`FAILED` não emite evento (ADR 0012). O envelope segue a classe abstrata `IntegrationEvent` (`src/domain/events/integration-event.ts`), com `eventType` e `version` no tipo; `data` carrega valores monetários como string decimal.

**Destino dos eventos.** A decisão (ADR 0005) é o tópico SNS `wagering-events`, com a fila de teste assinante já provisionada. A implementação atual publica na fila FIFO `wallet-events.fifo` (`SqsEventSink`). Esta divergência está registrada na ADR 0005 e na seção de divergências abaixo. A ordem entre eventos não é garantida; `walletVersion` é a referência para ordenar eventos de uma Wallet.

**Consumidor SQS.** Fila `wager-transactions.fifo`, com DLQ `wager-transactions-dlq.fifo`. Cada mensagem passa por `parseEnvelope` (README §10: `messageId` não vazio, `type === "WagerTransactionRequested"`, `occurredAt` ISO-8601) e `parseTransaction`, e depois pelo mesmo `submitTransaction` do HTTP. A disposição depende da classe do erro (`dispositionFor`):

| Resultado | Disposição |
|---|---|
| PROCESSED, REJECTED, FAILED, 404, 409 (conflito de idempotência) | `ack`, após o commit |
| Transitório (503), erro não classificado e erro permanente que não pôde ser gravado como `FAILED` | `retry`: `visibility = 1 s × 2^(n-1)`, teto de 15 min, até `SQS_MAX_ATTEMPTS` (5) |
| Envelope inválido, JSON malformado, payload inválido | DLQ imediatamente |
| Retry esgotado | DLQ |

A DLQ é alimentada pela aplicação: a mensagem é copiada e depois apagada da fila principal. O `RedrivePolicy` configurado no LocalStack também aponta para a DLQ, com `maxReceiveCount` 5. Em `SIGTERM`, o consumidor termina a mensagem em andamento e devolve a visibilidade das que não começou (`ChangeMessageVisibility 0`). Redelivery não duplica efeitos: a inbox é gravada na mesma transação e o Replay devolve o resultado original.

**PENDING_REFERENCE.** Quando a Referência não existe, a operação fica `PENDING_REFERENCE` (202). O papel `pending-worker` varre a cada `PENDING_REFERENCE_POLL_MS` (500 ms), arrenda um lote com lease de 30 s e resolve cada linha numa transação própria pelo Ledger Write, com a Wallet travada e o fence de token (ADR 0006). Política (ADR 0007): backoff `min(1 s × 2^n, 60 s)`, desiste após 10 buscas ou 15 min desde que ficou pendente, o que vier primeiro. Desistir é `REJECTED` com `REFERENCE_NOT_FOUND`. Os cinco limites são configuráveis (`PENDING_REFERENCE_MAX_ATTEMPTS`, `PENDING_REFERENCE_TTL_MS`, `PENDING_REFERENCE_BACKOFF_BASE_MS`, `PENDING_REFERENCE_BACKOFF_FACTOR`, `PENDING_REFERENCE_BACKOFF_CAP_MS`). O tamanho do lote é `PENDING_REFERENCE_BATCH_SIZE` (50) e o lease é `PENDING_REFERENCE_LEASE_MS` (30 000).

Enquanto pendente, `GET` da transação mostra `referenceAttempts` e `nextReferenceAttemptAt`, nos dois lookups (por `transactionId` e por provider/`externalTransactionId`), que devolvem o mesmo corpo. A primeira busca começa com `referenceAttempts` 0, e cada busca sem referência incrementa o contador e empurra `nextReferenceAttemptAt` para a frente. Durante o arrendamento, `nextReferenceAttemptAt` mostra o fim do lease. Esses dois campos somem quando a transação é resolvida. Replay de pendente devolve 202 com o saldo do momento em que ficou pendente; depois da resolução, devolve o desfecho final com o saldo gravado na resolução, não o saldo atual. Expiração é terminal: um replay depois de desistir devolve o `REFERENCE_NOT_FOUND` como rejeição (422, `idempotentReplay: true`) com o saldo da expiração, mesmo que a Wallet tenha mudado depois. Cobertura: `test/integration/pending-replay.int.test.ts`.

**Indisponibilidade.** `test/integration/outage.int.test.ts` derruba e volta o Postgres e o SQS: durante a queda, `/health/ready` responde 503 e as submissões viram 503; depois da volta, o processamento retoma, a invariante se mantém e a outbox publica o que ficou pendente. `test/integration/recovery.int.test.ts` cobre a recuperação após reinício.

## Modelagem e schema

**Domínio.** Factories `create`, `open` e `rehydrate`, com construtor privado. `rehydrate` reconstrói estado persistido sem revalidar transições. As regras puras (Money, Wallet, WagerTransaction, `applyTransaction`, failure codes, hash, política de pendentes) não importam NestJS, ORM nem AWS SDK, o que é checado por `src/architecture.test.ts`. `application/` não importa `infrastructure/` nem `interface/`.

**Schema.** Todas as invariantes de unicidade, imutabilidade e não-negatividade estão no banco (restrição 9); o código é a segunda linha.

| Tabela | Constraint | Invariante protegida |
|---|---|---|
| `wallets` | `unique (player_id, currency)` | no máximo uma Wallet por Player e moeda |
| `wallets` | `balance_cents >= 0` | saldo nunca negativo |
| `wallets` | `version integer default 1 check (version >= 1)` | versão começa em 1 e só cresce |
| `wallets` | `currency ~ '^[A-Z]{3}$'` | moeda ISO de três letras |
| `wager_transactions` | `unique (provider_id, external_transaction_id)` | id externo único por Provider |
| `wager_transactions` | unique index `(provider_id, idempotency_key)` | idempotência por Provider (ADR 0002) |
| `wager_transactions` | `unique (id, wallet_id)` | alvo da FK composta do ledger |
| `wager_transactions` | `kind in (...)`, `status in (...)` | apenas tipos e estados válidos |
| `wager_transactions` | `amount_cents >= 0` | valor nunca negativo (o lançamento exige `> 0`) |
| `wager_transactions` | `check (kind <> 'OPENING' or provider_id = 'internal')` | OPENING é interno |
| `wager_transactions` | unique index parcial `(wallet_id) where kind = 'OPENING'` | uma abertura por Wallet |
| `wager_transactions` | `check (kind not in ('REFUND','ROLLBACK') or reference_external_transaction_id is not null)` | reversão sempre aponta para uma referência |
| `wager_transactions` | unique index parcial `(reference_transaction_id) where status = 'PROCESSED' and kind in ('REFUND','ROLLBACK')` | uma Reversal por Referência (ADR 0004) |
| `wager_transactions` | `reference_transaction_id references wager_transactions(id)` | a referência existe |
| `wager_transactions` | `result_balance_cents >= 0` | o saldo gravado para o Replay nunca é negativo |
| `wager_transactions` | `reference_attempts >= 0` | contador de buscas nunca negativo |
| `wager_transactions` | `check (status <> 'PENDING_REFERENCE' or (reference_attempts, next_reference_attempt_at, pending_reference_since all not null))` | pendente tem agenda completa |
| `wager_transactions` | trigger `wager_transactions_wallet_must_exist` | só `REJECTED` + `WALLET_NOT_FOUND` aponta para Wallet inexistente (ADR 0013) |
| `wager_transactions` | índices parciais de pendentes | varredura barata do pending-worker |
| `wallet_ledger_entries` | `direction in ('DEBIT','CREDIT')` | direção válida |
| `wallet_ledger_entries` | `amount_cents > 0` | lançamento sempre move valor (LOSS não gera lançamento) |
| `wallet_ledger_entries` | `balance_before_cents >= 0`, `balance_after_cents >= 0` | saldos registrados nunca negativos |
| `wallet_ledger_entries` | `balance_after_cents = balance_before_cents ± amount_cents` | aritmética do lançamento é exata |
| `wallet_ledger_entries` | `unique (transaction_id, wallet_id)` | no máximo um lançamento por transação e Wallet |
| `wallet_ledger_entries` | FK composta `(transaction_id, wallet_id) references wager_transactions(id, wallet_id)` | o lançamento é da Wallet da transação |
| `wallet_ledger_entries` | `unique (wallet_id, seq)` + trigger de `seq` | ordem contínua e única por Wallet (ADR 0008) |
| `wallet_ledger_entries` | triggers de `UPDATE`, `DELETE`, `TRUNCATE` | ledger imutável |
| `outbox_messages` | `attempts >= 0`; índice parcial em `next_attempt_at where published_at is null` | contador válido; varredura de pendentes barata |
| `outbox_messages` | coluna `correlation_id varchar(128)`, nula | não é invariante: guarda o id de correlação da unidade de trabalho que gravou o evento, para o publisher logar o mesmo id da API. Fica fora do payload e do domínio (só infraestrutura); linhas anteriores à migração têm `null` |
| `inbox_messages` | PK `(consumer_name, message_id)` | redelivery não reaplica o efeito |

**Migrations.** Versionadas e reversíveis (`bun run migration:up` e os `down()`). Um `down()` nunca apaga linhas de auditoria: `Migration20261201120000` e `Migration20261201130000` falham quando reverter exigiria apagar dados. `test/integration/migrations.int.test.ts` cobre up → down → up e a reversão completa.

## Autenticação

Não há integração com Identity Provider nesta entrega (ADR 0014). O ponto de extensão é explícito: `ProviderIdentityPort.authenticate(headers) -> ProviderPrincipal | null` e `ProviderAuthGuard` (`src/interface/auth/provider-auth.guard.ts`), aplicados às rotas de wallets, wagering, consultas e reconciliação. O adapter atual, `AllowAllProviderIdentity`, é registrado sob `PROVIDER_IDENTITY`. Health e `/metrics` ficam sem guard.

O desenho que seria adotado: Keycloak ou Zitadel no Compose, client-credentials por Provider, validação de JWT por JWKS (issuer, audience, expiração) e uma claim mapeada para `providerIds`. Um `providerId` do payload fora de `principal.providerIds` resulta em 403. Mensagens SQS são canal interno e não passam pelo guard, mas o `providerId` delas continua sujeito às validações de domínio.

## Interpretações do enunciado

Interpretações adotadas, com o motivo. Cada uma aparece também na história 31 da Spec 6 e nas Notas adicionais das Specs 2 a 5.

1. **Uma Reversal por Referência, de qualquer tipo** (ADR 0004). O enunciado só proíbe repetição do mesmo tipo; REFUND e ROLLBACK da mesma BET dobrariam o crédito.
2. **Player que não é dono da Wallet é `WALLET_NOT_FOUND`** (ADR 0013), no mesmo código de uma Wallet inexistente, para não vazar a existência de carteiras alheias.
3. **Referência que não é `PROCESSED` é `REFERENCE_KIND_INVALID`.** Uma referência que chega `REJECTED` ou `FAILED` encerra a pendência do dependente na primeira varredura em que ele estiver devido, não no instante em que a referência chega: a chegada não acorda dependentes (ADR 0006).
4. **Erros transitórios não consomem tentativas de PENDING_REFERENCE** (ADR 0007). Nas mensagens SQS, erros transitórios consomem as tentativas de recebimento até `SQS_MAX_ATTEMPTS`, depois vão para a DLQ.
5. **Envelope inválido vai para a DLQ** (`VALIDATION_ERROR`), para ficar auditável. **Conflito de idempotência é `ack`**, não DLQ: ver divergências abaixo.
6. **OPENING emite `WagerTransactionProcessed` e `WalletBalanceChanged`**, porque altera o saldo de uma Wallet recém-criada.
7. **FAILED não emite evento** (ADR 0012): não há efeito financeiro a acompanhar, e o Provider já recebeu o 500. A história 31 cita um evento extra `WagerTransactionFailed`; ele não existe no código (ver divergências).
8. **Replay de transação rejeitada permanece rejeitado**, com o mesmo 422 e o mesmo saldo gravado (o saldo não é revelado para `WALLET_NOT_FOUND`).
9. **Reversão que deixaria o saldo negativo é `REVERSAL_WOULD_OVERDRAW`**, distinto de `INSUFFICIENT_FUNDS`.
10. **LOSS aceita `0.00`**: não move saldo e não gera lançamento (README §7).
11. **Ordem de eventos não é garantida**; `walletVersion` é a referência para ordenar eventos de uma Wallet.
12. **A outbox nunca desiste**: uma publicação que falha é reagendada com backoff, indefinidamente.

## Observabilidade

**Logs.** Cada linha é JSON (pino), uma por evento, com os campos `level`, `time` (ISO-8601), `msg`, `role` e `instanceId`. Dentro de uma unidade de trabalho, as linhas também levam os ids do contexto: `correlationId`, `messageId`, `transactionId`, `walletId` e `providerId`, sem que cada chamada os passe (ADR 0015). Exemplo de linha de uma BET processada:

```json
{"level":"info","time":"2026-12-01T15:00:00.000Z","msg":"wager.processed","role":"api","instanceId":"api-1","correlationId":"req-7f3a","transactionId":"0192f2a1-...","walletId":"0192f291-...","providerId":"provider-a","channel":"http","kind":"BET","status":"PROCESSED","durationMs":12}
```

Campos em `correlationId`: o `X-Correlation-Id` recebido é respeitado quando seguro (`^[A-Za-z0-9._:-]{1,128}$`), senão um UUID é gerado; ele é devolvido na resposta. No consumidor SQS, o `correlationId` é o `messageId` do envelope do produtor. Na outbox, é o id gravado na linha pela unidade de trabalho que a escreveu, então o publisher loga o mesmo id da API.

**Exceção ao `messageId`.** A #48 pede `messageId` em toda linha de worker. As linhas com mensagem de origem o carregam: o consumidor SQS (id da mensagem SQS, ou o `messageId` do envelope como `correlationId`) e o publisher da outbox (id do evento). As tentativas do pending-worker não têm mensagem: a transação é lida da tabela, não de uma fila. Essas linhas são identificadas pelo `transactionId` e pelo `walletId` do contexto, e o `messageId` fica ausente. Nenhum id é inventado para preencher o campo.

**Redação.** As chaves `amount`, `money`, `balance`, `balanceBefore`, `balanceAfter`, `body` e `payload` são substituídas por `[Redacted]` em qualquer profundidade. Mensagens de erro de domínio não carregam valores. A reconciliação loga só o sinal da diferença.

**Nível.** `LOG_LEVEL` (padrão `info`). A classe do erro (`errorClass`, tipo `ErrorClass`) define o nível de falhas: `client` (requisição com problema: validação, id desconhecido, conflito de chave, rejeição de negócio) e `transient` logam em `warn`; `permanent` loga em `error`. Sucessos e replays são `info`. Todo log de falha passa por `errorClassOf` e `levelFor` (`src/infrastructure/observability/error-class.ts`). Duas fontes têm classe fixa, e não derivada do erro: a disposição da fila (retentativa é `transient`, DLQ é `permanent`) e a publicação da outbox (uma falha é sempre retentada, logo `transient`). A divergência de reconciliação loga em `error` sem `errorClass`, porque nada é classificado.

**Catálogo de mensagens de log**

| `msg` | Nível | Quando |
|---|---|---|
| `wager.processed` | info | resultado de uma Wager Transaction nova (`kind`, `status`, `failureCode`, `durationMs`) |
| `wager.duplicate` | info | Replay de uma submissão já vista |
| `wager.failed` | warn ou error | falha de submissão, com `channel`, `failureCode` e `errorClass` |
| `sqs.retry` | warn | mensagem devolvida à fila para nova tentativa |
| `sqs.dlq` | error | mensagem movida para a DLQ |
| `sqs.cycle_failed` | warn ou error | falha no ciclo de recebimento |
| `outbox.published` | info | evento publicado |
| `outbox.publish_failed` | warn | tentativa de publicação falhou; será repetida |
| `outbox.batch_failed` | warn ou error | falha ao processar um lote da outbox |
| `pending_reference.attempt_failed` | warn ou error | uma busca de referência falhou |
| `pending_reference.sweep_failed` | warn ou error | erro numa varredura do pending-worker (`errorClass`; só a classe é logada, nunca a mensagem) |
| `reconciliation.divergence` | error | saldo armazenado diferente do ledger (sem `errorClass`) |

**Desfechos de submissão.** Uma submissão, por HTTP ou pela fila, é registrada uma única vez: o caso de uso a reporta pela porta `SubmissionObserver`, e o adaptador (`src/infrastructure/wagering/submission-telemetry.ts`) chama `recordOutcome` ou `recordError` de `src/infrastructure/wagering/wagering.outcome.ts`, as mesmas funções que o pending-worker usa. Um mesmo desfecho move as mesmas séries e escreve a mesma linha de log em qualquer canal. Uma requisição ou mensagem que nem chega a ser parseada (`VALIDATION_ERROR` antes da submissão) nunca passa pelo caso de uso; quem a registra é o controller ou o consumidor, com `recordError`.

**Métricas.** `GET /metrics` em todos os papéis, no formato de texto do Prometheus, com as métricas padrão do processo (CPU, memória, event loop). As métricas da aplicação são declaradas em um único catálogo (`src/infrastructure/observability/metrics.ts`). Rótulos permitidos: `channel` (`http`, `sqs`, `worker`), `kind`, `status`, `failure_code`, `reason`, `result` e `role`. Nenhum id de entidade é rótulo.

| Métrica | Tipo | Rótulos | Descrição |
|---|---|---|---|
| `wager_transactions_total` | counter | channel, kind, status, failure_code | transações resolvidas |
| `wager_errors_total` † | counter | channel, failure_code | submissões que falharam sem resultado de transação |
| `idempotent_replays_total` | counter | channel | Replays |
| `inbox_duplicates_total` | counter | channel | mensagens já presentes na inbox |
| `idempotency_conflicts_total` | counter | channel | chaves reusadas com outro payload |
| `consumer_retries_total` | counter | reason | mensagens devolvidas para nova tentativa |
| `dlq_messages_total` | counter | reason | mensagens movidas para a DLQ |
| `wallet_lock_wait_seconds` | histogram | channel | tempo esperando o lock de Wallet, por canal que esperou (`http`, `sqs`, `worker`) |
| `wallet_lock_timeouts_total` | counter | channel | esperas de lock que estouraram o timeout, por canal |
| `wager_processing_duration_seconds` | histogram | channel, kind | tempo de processamento de uma submissão |
| `outbox_pending_events` | gauge | — | eventos não publicados (amostrado pelo papel `outbox`, a cada 1 s) |
| `outbox_lag_seconds` | gauge | — | idade do evento não publicado mais antigo |
| `outbox_publish_attempts_total` | counter | result | tentativas de publicação (`published`, `failed`) |
| `pending_reference_transactions` | gauge | — | transações `PENDING_REFERENCE` (amostrado pelo `pending-worker`) |
| `pending_reference_attempts_total` | counter | — | buscas de referência |
| `pending_reference_retries_total` † | counter | — | buscas que não acharam a referência e reagendaram |
| `pending_reference_expired_total` | counter | — | pendentes desistidos após a política |
| `pending_reference_lease_lost_total` † | counter | — | claims descartados porque o lease expirou |
| `pending_reference_transient_errors_total` † | counter | — | linhas desfeitas por erro transitório, sem consumir tentativa |
| `wallet_reconciliations_total` † | counter | — | reconciliações executadas |
| `wallet_reconciliation_divergence_total` | counter | — | reconciliações com divergência |

† Extras: métricas úteis à operação que não estão na lista do spec. As demais constam do spec (histórias 11 a 19). O catálogo declara as extras do mesmo jeito, e `metrics.test.ts` confere que são exatamente estas.

Os valores são por instância e não se agregam sozinhos entre réplicas: a agregação é do scraper (Prometheus). Métricas nunca são fonte de verdade financeira.

**Health.** `GET /health/live` responde `ok` sem tocar em dependências. `GET /health/ready` verifica Postgres (`select 1`) e a fila SQS (`GetQueueUrl` e `GetQueueAttributes`), com limite de `READY_TIMEOUT_MS` em cada verificação. Responde 200 quando as duas estão `up` e 503 caso contrário, com a latência em milissegundos de cada verificação:

```json
{"status":"ok","checks":{"postgres":{"state":"up","latencyMs":3},"sqs":{"state":"up","latencyMs":8}}}
```

**Testes de observabilidade.** Verificam o que um operador vê, nos processos reais: `test/integration/metrics.int.test.ts` (texto de `/metrics`, rótulos permitidos, nenhum id de entidade), `test/integration/business-metrics.int.test.ts` (cada cenário move o contador esperado), `test/integration/logs.int.test.ts` (stdout de cada linha JSON, redação, correlação) e `test/integration/log-context-roles.int.test.ts` (contexto em cada papel).

## Testes

- **Unidade** (sem banco): Money, Wallet, WagerTransaction, regras de BET, WIN, LOSS, REFUND e ROLLBACK, conflito de moeda, hash de payload divergente, política de pendentes.
- **Integração** (PostgreSQL e LocalStack reais, em containers): migrations e constraints, atomicidade de wallet, ledger, inbox e outbox, redelivery, retry e DLQ, recuperação após reinício.
- **Concorrência** (processos reais, não mocks sequenciais): os cenários da seção 8 do enunciado, com ao menos três réplicas, worker morto com SIGKILL entre o commit e o ack, e dois publishers sobre a mesma outbox.
- **Carga** (`bun run test:load`): gerador em taxa aberta, réplicas reais de cada papel e invariantes verificadas por SQL no fim. O relatório de referência está em [`docs/load-test/REFERENCE.md`](docs/load-test/REFERENCE.md).
- **Documentação**: `test/integration/readme.int.test.ts` executa os comandos do README (subir o stack, migrar, rodar uma suíte).

## Limitações e trade-offs

- **Throughput por Wallet** é limitado pelo lock pessimista: hot wallets serializam (ADR 0001).
- **Métricas em memória por instância** (registry do prom-client de cada processo): não agregam entre réplicas sem o scraper.
- **Resolução de PENDING_REFERENCE** só pelo worker: a latência inclui até um intervalo de varredura e o backoff (ADR 0006).
- **Sem limpeza** de `inbox_messages` nem de `outbox_messages`: as tabelas crescem com o volume.
- **Entrega at-least-once** em todos os canais; não há exactly-once de ponta a ponta. Consumidores deduplicam por `eventId`.
- **Ordem de eventos não é garantida**.
- **Sem ledger de partidas dobradas** (double-entry): diferencial opcional, fora do escopo.
- **Reconciliação só detecta**: uma divergência gera métrica e log, sem correção automática.
- **Autenticação é no-op** (ADR 0014).
- **FAILED não gera evento**: quem acompanha eventos não vê falhas permanentes, só o que foi aplicado ou rejeitado.

## Divergências conhecidas entre a especificação e o código

Pontos em que a Spec (issues #2 a #7 e as Notas adicionais) e o código divergem. Ficam registrados aqui até uma decisão explícita.

1. **Destino dos eventos.** A Spec 5 e a ADR 0005 definem o tópico SNS `wagering-events`. O publisher envia para a fila FIFO `wallet-events.fifo`, e o tópico não recebe publicações.
2. **Conflito de idempotência no SQS.** A Nota da Spec 5 pede DLQ para conflitos, para ficarem auditáveis. A implementação e o teste unitário (`wagering.consumer.test.ts`) usam `ack`, porque o conflito já fica registrado no log `wager.failed` e na métrica `idempotency_conflicts_total`.
3. **Evento `WagerTransactionFailed`.** A história 31 cita um evento extra para falhas permanentes. Não existe no código, e `FAILED` não emite evento (ADR 0012).
4. **Representação do Money.** A história 26 cita `NUMERIC(19,2)`. A implementação usa centavos `bigint` (ADR 0011).
