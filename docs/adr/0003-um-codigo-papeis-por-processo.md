# 0003 — Um código, um papel por processo

Status: aceito

Há um único código. A variável `ROLE` escolhe o módulo que o processo sobe: `api`, `consumer`, `outbox` ou `pending-worker` (`src/config.ts`; a montagem de cada papel está em `src/app.factory.ts`). Todo papel expõe `/health/live`, `/health/ready` e `/metrics`. Só `api` liga a porta pública; os workers servem health e métricas na `OPS_PORT`, interna, então réplicas não colidem. Cada papel escala sozinho (`--scale` no Compose).

O worker de pendentes de referência é um desses papéis: seu mecanismo está na ADR 0006 e sua política na ADR 0007.

**Consequências**
- A fronteira entre papéis é de processo: a mesma base de código roda todos, e a regra de camadas (`src/architecture.test.ts`) vale para todos.
- Um deploy atualiza todos os papéis juntos; a escala é independente.
