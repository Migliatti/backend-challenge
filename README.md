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
bun run test:unit         # src/**/*.test.ts (inclui a checagem de camadas), sem containers
bun run test:int          # test/integration/: postgres + localstack (compose.test.yml), derruba com down -v mesmo em falha
bun run test:concurrency  # test/concurrency/: mesmo stack, suíte de concorrência
bun run test              # = test:unit && test:int && test:concurrency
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
| `PENDING_REFERENCE_POLL_MS` | `1000` | Intervalo do reprocessamento de `PENDING_REFERENCE` (papel `pending-worker`; `0` desliga). |
| `LOG_LEVEL` | `info` (`silent` com `NODE_ENV=test`) | Nível mínimo dos logs JSON no stdout: `fatal`, `error`, `warn`, `info`, `debug`, `trace` ou `silent`. |
| `INSTANCE_ID` | um id novo a cada boot | Identifica o processo em cada linha de log (campo `instanceId`); letras, dígitos, `.`, `_`, `:` ou `-`. |

**Logs.** Cada linha é JSON com `level`, `time`, `msg`, `role` e `instanceId`, e carrega o `correlationId` da requisição (recebido em `X-Correlation-Id` ou gerado) e os ids conhecidos da transação (`transactionId`, `walletId`, `providerId`). Valores monetários (`amount`, `money`, `balance`, `balanceBefore`, `balanceAfter`) e corpos de requisição são redigidos por uma regra central (`REDACTED_KEYS` em `src/infrastructure/observability/nest-logger.ts`).

As filas são configuradas por **nome**, não por URL. Os nomes são validados como FIFO (`*.fifo`) e a URL de cada fila é resolvida com `GetQueueUrl` sobre o `SQS_ENDPOINT`, na hora do uso. Assim o mesmo ambiente sobe com LocalStack ou SQS real trocando só o endpoint. O trade-off está em [ARCHITECTURE.md](ARCHITECTURE.md).

## Documentação

- [CHALLENGE.md](CHALLENGE.md): enunciado original do desafio.
- [ARCHITECTURE.md](ARCHITECTURE.md): decisões, trade-offs, interpretações do enunciado e limitações.
