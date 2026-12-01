# 01: Esqueleto Bun + NestJS + Postgres + LocalStack com health checks

**What to build:** `docker compose up` sobe a aplicação NestJS (Bun, TypeScript estrito), PostgreSQL e LocalStack com as filas `wager-transactions.fifo` e `wager-transactions-dlq.fifo`. `GET /health/live` responde que o processo está vivo; `GET /health/ready` só fica OK quando PostgreSQL e SQS estão alcançáveis. Ambos sem autenticação. Base de ORM (MikroORM preferencial) e migrations versionadas e reversíveis prontas para uso.

**Blocked by:** None (can start immediately)

**Status:** done (pending Docker verification: no Docker on implementer host)

- [ ] Compose sobe app, Postgres e LocalStack com filas criadas automaticamente
- [ ] `/health/live` e `/health/ready` respondem; ready falha se PG ou SQS caírem
- [ ] Comandos de migrate up/down funcionam
- [x] Harness de teste de integração contra containers reais (não mocks), rodando via `bun test`
- [x] README com setup e comandos
