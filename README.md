# Distributed Wagering Processor

Serviço financeiro que processa transações de apostas (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) de múltiplos provedores de jogos: saldo por wallet, ledger append-only, idempotência persistente e processamento assíncrono por SQS.

- **Enunciado original:** [CHALLENGE.md](CHALLENGE.md)
- **Decisões, trade-offs e limitações:** [ARCHITECTURE.md](ARCHITECTURE.md)

## Pré-requisitos

- [Bun](https://bun.sh) 1.x (o CI usa 1.2.23)
- Docker com Compose v2 (`docker compose version`)

## Subir o stack

```bash
bun install
cp .env.example .env            # opcional: portas do host (POSTGRES_PORT, LOCALSTACK_PORT)
docker compose up -d --build    # migrate (one-shot: aplica migrations e sai) + app + PostgreSQL + LocalStack (filas wager-transactions*.fifo, tópico SNS wagering-events e fila de teste criados no init)
API=$(docker compose port app 3000)   # a API publica porta efêmera (cada réplica tem a sua)
curl http://$API/health/live
curl http://$API/health/ready   # 200 só com PostgreSQL e SQS alcançáveis, senão 503
```

`GET /health/ready` responde o estado e a latência de cada dependência, por exemplo:

```json
{ "status": "ok", "checks": { "postgres": { "state": "up", "latencyMs": 4 }, "sqs": { "state": "up", "latencyMs": 12 } } }
```

O `docker-compose.yml` sobe estes serviços:

| Serviço | Função |
|---|---|
| `postgres` | PostgreSQL 16 (banco `wagering`) |
| `localstack` | SQS e SNS; as filas e o tópico são criados por `localstack/init-sqs.sh` |
| `migrate` | one-shot: aplica as migrations e sai. Os demais serviços só sobem depois que ele termina com sucesso |
| `app` | API HTTP (`ROLE=api`) |
| `consumer`, `outbox`, `pending-worker` | papéis de worker (ver [Papéis e escala](#papéis-e-escala)) |

Para rodar mais de um stack na mesma máquina, use `-p` e portas diferentes:

```bash
POSTGRES_PORT=15432 LOCALSTACK_PORT=14566 docker compose -p meu-stack up -d --build
```

## Migrations

As migrations são versionadas e reversíveis (MikroORM) e ficam em `src/infrastructure/database/migrations`. Fora do Compose, rode-as contra o `DATABASE_URL` configurado:

```bash
bun run migration:up
bun run migration:down          # reverte a última; `bun run migration:down all` reverte tudo
bun run migration:create <nome>
```

Com Compose, as migrations rodam sozinhas no serviço `migrate`; não é preciso executá-las à mão.

## Papéis e escala

Um único código; a variável `ROLE` escolhe o módulo que sobe (ver [ARCHITECTURE.md](ARCHITECTURE.md)). Todo papel expõe `GET /health/live`, `GET /health/ready` e `GET /metrics`.

| `ROLE` | Função | Porta de health e métricas | Porta no host |
|---|---|---|---|
| `api` | API HTTP pública (wallets, transações, consultas, reconciliação) | `PORT` (3000) | efêmera: `docker compose port app 3000` |
| `consumer` | Consome `wager-transactions.fifo` | `OPS_PORT` (3001) | nenhuma |
| `outbox` | Publica os eventos do outbox | `OPS_PORT` (3001) | nenhuma |
| `pending-worker` | Reprocessa transações `PENDING_REFERENCE` | `OPS_PORT` (3001) | nenhuma |

Nenhum papel fixa porta no host: a API publica uma porta efêmera por réplica e os workers não publicam porta alguma (só `OPS_PORT`, interna), então réplicas não colidem.

Escala de qualquer papel, no Compose:

```bash
docker compose up -d --wait --scale app=3 --scale consumer=3 --scale outbox=3 --scale pending-worker=3
```

Um processo de um papel fora do Compose (o `PORT` é ignorado por workers):

```bash
ROLE=consumer OPS_PORT=3001 bun run start   # worker
ROLE=api PORT=3000 bun run start            # API HTTP
```

## Testes

```bash
bun run typecheck
bun run test:unit         # src/**/*.test.ts (inclui a checagem de camadas) e test/load/**/*.test.ts, sem containers
bun run test:int          # test/integration/: postgres + localstack (compose.test.yml), derruba com down -v mesmo em falha
bun run test:concurrency  # test/concurrency/: mesmo stack, suíte de concorrência
bun run test               # = test:unit && test:int && test:concurrency
bun run test:load         # teste de carga (stack próprio, manual, não roda na CI): ver "Teste de carga" abaixo
# stacks paralelas: COMPOSE_PROJECT_NAME=x POSTGRES_PORT=15445 LOCALSTACK_PORT=14579 bun run test:int
```

| Comando | O que roda | Containers |
|---|---|---|
| `bun run typecheck` | `tsc --noEmit` | não |
| `bun run test:unit` | `src/**/*.test.ts` (inclui a checagem de camadas) | não |
| `bun run test:int` | `test/integration/`: migrations, atomicidade, inbox, outbox, retry, DLQ, recuperação | postgres + localstack (`compose.test.yml`) |
| `bun run test:concurrency` | `test/concurrency/`: races reais sobre o mesmo stack | postgres + localstack (`compose.test.yml`) |
| `bun run test` | `test:unit && test:int && test:concurrency` | sim |

- Os testes de integração e de concorrência sobem o stack de teste, rodam e derrubam com `down -v`, mesmo em caso de falha.
- Sem containers, os testes de integração falham logo com uma mensagem pedindo `bun run test:int`.
- Stacks paralelas: `COMPOSE_PROJECT_NAME=x POSTGRES_PORT=15445 LOCALSTACK_PORT=14579 bun run test:int`.
- `test/integration/readme.int.test.ts` executa os comandos deste README (subir o stack, migrar, rodar uma suíte) e falha se algum deles quebrar. Ele exige Docker e sobe um stack próprio (projeto `wagering-readme-smoke`).
- O CI (`.github/workflows/ci.yml`) roda typecheck, `test:unit`, `test:int` e `test:concurrency` a cada push.

Regra dos testes de integração: o ledger é append-only e não pode ser truncado, então os testes **não dependem de banco limpo** nem de ordem. Cada teste cria seus próprios dados com IDs únicos (`createTestWallet` em `test/harness.ts`) e toda asserção filtra pelos próprios IDs.

Helper multi-processo (`test/processes.ts`): `spawnRole(role, cfg)` sobe um processo `bun` real do papel e só retorna quando `GET /health/ready` responde 200; `spawnRoles(role, n, cfg)` faz o mesmo para N réplicas. `handle.stop('SIGTERM')` encerra limpo; `handle.stop('SIGKILL')` simula crash.

### Teste de carga (`bun run test:load`)

Diferencial opcional (issue #7). Um experimento manual e reproduzível: sobe um stack próprio (Postgres e LocalStack em um projeto Compose separado, nas portas `POSTGRES_PORT` e `LOCALSTACK_PORT`, padrão `25432` e `24566`, derrubado com `down -v` ao fim), inicia cada papel como processo real em réplicas, executa os cenários em sequência e grava um relatório em markdown. Não há meta de RPS nem limite de latência: o veredito depende só das invariantes.

```bash
bun run test:load                                  # execução completa (~12 min com os padrões)
bun run test:load -- --smoke                       # poucos segundos por cenário; também roda em test:int
bun run test:load -- --replicas-api=2 --rate=300   # parâmetros sobrescrevem os padrões
```

| Parâmetro | Padrão | Significado |
|---|---|---|
| `--replicas-api`, `--replicas-consumer`, `--replicas-outbox`, `--replicas-pending` | `3` | réplicas de cada papel |
| `--warmup` | `30` | segundos de aquecimento **de cada cenário**, descartados das medições (o aquecimento não acontece só uma vez no início do run: cada cenário começa com o seu) |
| `--duration` | `120` | segundos medidos por cenário |
| `--rate` | `200` | operações/s alvo nos cenários HTTP (`distributed`, `hot`, `mixed`) |
| `--sqs-rate` | `50` | mensagens/s alvo no cenário `sqs` |
| `--wallets` | `200` | wallets por cenário (`hot` usa uma só) |
| `--seed` | `wagering-load-1` | semente dos ids externos, Idempotency Keys e escolhas |
| `--scenarios` | todos | subconjunto de `distributed,hot,mixed,sqs` |
| `--drain-timeout` | `60` | segundos para outbox e SQS terminarem depois da carga |
| `--reconciliation-sample` | `20` | wallets reconciliadas ao fim |
| `--report-dir` | `reports/load` | pasta onde é criada `<data-hora>/report.md` |
| `--smoke` | | perfil curto: 1 réplica por papel, 3s por cenário, 10 wallets |

Os cenários:

- `distributed`: BET e WIN espalhados por muitas wallets (sem disputa por lock).
- `hot`: as mesmas operações, todas na mesma wallet: o custo do lock pessimista no pior caso (ADR 0001).
- `mixed`: BET, WIN, LOSS, REFUND e ROLLBACK, com replays, conflitos de Idempotency Key (409), reversões enviadas antes da referência (`PENDING_REFERENCE`) e BETs sem saldo de propósito (422).
- `sqs`: mensagens `WagerTransactionRequested` na fila `wager-transactions.fifo`; mede o tempo até a transação ficar terminal, a profundidade da fila e a DLQ.

Cada cenário mede throughput, latências p50/p95/p99 por tipo de operação, classes de resultado (sucesso, rejeição de negócio, 409, 503, 500, erro de rede, inesperado), deltas de `/metrics` somados entre todas as réplicas de todos os papéis (conflitos de lock, duplicatas, erros), lag da outbox (máximo e ao fim da carga), tempo de drenagem da outbox, e atividade do Postgres. O relatório não mede o tempo de espera por lock: traz conflitos e conexões esperando por lock. O histograma `wallet_lock_wait_seconds` (Spec 6) fica em `/metrics`. Ao fim, consultas SQL conferem as invariantes nas wallets do próprio run: saldo igual ao ledger, nenhum lançamento duplicado por transação, nenhum saldo negativo, outbox drenada, eventos presentes (cada transação `PROCESSED` tem seu `WagerTransactionProcessed`, cada `REJECTED` tem seu `WagerTransactionRejected`, e cada `PROCESSED` que moveu dinheiro tem um `WalletBalanceChanged`; `FAILED` não gera evento hoje e não é exigido), nenhuma transação em aberto, uma transação por Idempotency Key, e uma reconciliação amostrada consistente. Mensagens SQS precisam ter chegado a estado terminal. As invariantes das histórias 18 a 21 do issue #7 são as de saldo/ledger, duplicatas e saldo negativo (18 e 19), outbox e eventos (20) e reconciliação (21); as demais são extras. A verificação de respostas inesperadas (400/404) é informativa: aparece no relatório, mas não altera o código de saída.

O processo sai com `0` se todas as invariantes valerem e com `1` se alguma falhar, independentemente dos números de desempenho. Os ids gerados seguem a seed, mas os tempos dependem da máquina.

O relatório fica em `reports/load/<AAAAMMDD-HHMMSS>/report.md` (pasta fora do git) e traz ambiente, parâmetros, metodologia, uma tabela-resumo, detalhes por cenário e a tabela de invariantes. O relatório de referência, com análise escrita à mão, fica em [`docs/load-test/REFERENCE.md`](docs/load-test/REFERENCE.md) e ainda está pendente de uma execução completa.

## Variáveis de ambiente

Lidas em `src/config.ts`; os padrões servem ao desenvolvimento local. Configuração inválida (`ROLE` desconhecido, `DATABASE_URL` que não é postgres, porta ou nome de fila FIFO malformados) faz o processo sair com código não-zero no boot, listando todos os problemas.

| Variável | Padrão | Papel |
|---|---|---|
| `ROLE` | `api` | Papel do processo: `api`, `consumer`, `outbox` ou `pending-worker`. É o único seletor de módulo. |
| `PORT` | `3000` | Porta pública; só o papel `api` a liga. |
| `OPS_PORT` | `3001` | Porta de health e métricas dos papéis de worker. |
| `DATABASE_URL` | `postgres://app:app@localhost:$POSTGRES_PORT/wagering` | `postgres://` ou `postgresql://`. Erros não ecoam a URL (ela pode carregar credenciais). |
| `AWS_REGION` | `us-east-1` | Região do SQS. |
| `SQS_ENDPOINT` | `http://localhost:$LOCALSTACK_PORT` | `http://` ou `https://`; LocalStack em desenvolvimento. |
| `SQS_QUEUE_NAME` | `wager-transactions.fifo` | Nome da fila FIFO de transações (consumida pelo papel `consumer`). |
| `SQS_DLQ_NAME` | `wager-transactions-dlq.fifo` | Nome da DLQ FIFO da fila de transações. |
| `SQS_EVENTS_QUEUE_NAME` | `wallet-events.fifo` | Nome da fila FIFO de eventos de wallet. |
| `SQS_MAX_ATTEMPTS` | `5` | Tentativas de uma mensagem com falha transitória ou não classificada antes de ir para a DLQ. |
| `READY_TIMEOUT_MS` | `3000` | Orçamento de cada checagem de dependência em `GET /health/ready`. |
| `OUTBOX_POLL_MS` | `1000` | Intervalo de publicação do outbox (papel `outbox`). |
| `PENDING_REFERENCE_POLL_MS` | `500` | Intervalo da varredura de `PENDING_REFERENCE` (papel `pending-worker`; `0` desliga). |
| `PENDING_REFERENCE_BATCH_SIZE` | `50` | Linhas arrendadas e processadas por varredura do `pending-worker`. Inteiro de 1 a 1000. |
| `PENDING_REFERENCE_LEASE_MS` | `30000` | Tempo em que uma varredura reserva as linhas que arrendou; se a instância morrer, outra as retoma depois dele. Inteiro positivo, até 7 dias. |
| `PENDING_REFERENCE_MAX_ATTEMPTS` | `10` | Consultas da referência, feitas pelo worker, que não a encontram antes de `REJECTED` com `REFERENCE_NOT_FOUND`. Inteiro de 1 a 1000. |
| `PENDING_REFERENCE_TTL_MS` | `900000` | TTL (15 min) contado desde que a transação ficou `PENDING_REFERENCE`; o que vier primeiro com o limite de tentativas expira a transação. |
| `PENDING_REFERENCE_BACKOFF_BASE_MS` | `1000` | Atraso da primeira consulta após a submissão; cada atraso seguinte é multiplicado pelo fator. |
| `PENDING_REFERENCE_BACKOFF_FACTOR` | `2` | Fator do backoff exponencial (inteiro de 1 a 10; `1` mantém o atraso constante). |
| `PENDING_REFERENCE_BACKOFF_CAP_MS` | `60000` | Teto de cada atraso do backoff. |
| `LOG_LEVEL` | `info` (`silent` com `NODE_ENV=test`) | Nível mínimo dos logs JSON no stdout: `fatal`, `error`, `warn`, `info`, `debug`, `trace` ou `silent`. |
| `INSTANCE_ID` | um id novo a cada boot | Identifica o processo em cada linha de log (campo `instanceId`); letras, dígitos, `.`, `_`, `:` ou `-`. |

**Logs.** Cada linha é JSON com `level`, `time`, `msg`, `role` e `instanceId`, e carrega o `correlationId` da requisição (recebido em `X-Correlation-Id` ou gerado) e os ids conhecidos da transação (`transactionId`, `walletId`, `providerId`). Valores monetários (`amount`, `money`, `balance`, `balanceBefore`, `balanceAfter`) e corpos de requisição são redigidos por uma regra central (`REDACTED_KEYS` em `src/infrastructure/observability/nest-logger.ts`).

As filas são configuradas por **nome**, não por URL. Os nomes são validados como FIFO (`*.fifo`) e a URL de cada fila é resolvida com `GetQueueUrl` sobre o `SQS_ENDPOINT`, na hora do uso. Assim o mesmo ambiente sobe com LocalStack ou SQS real trocando só o endpoint. O trade-off está em [ARCHITECTURE.md](ARCHITECTURE.md).

## Documentação

- [CHALLENGE.md](CHALLENGE.md): enunciado original do desafio.
- [ARCHITECTURE.md](ARCHITECTURE.md): decisões, trade-offs, interpretações do enunciado e limitações.
