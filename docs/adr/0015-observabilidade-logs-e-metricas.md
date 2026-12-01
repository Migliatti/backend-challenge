# 0015 — Logs estruturados com contexto automático e métricas com catálogo fixo

Status: aceito

**Logs.** Cada linha é JSON (pino). O contexto da unidade de trabalho (requisição HTTP, mensagem SQS, tentativa do worker, lote da outbox) é propagado por `AsyncLocalStorage`, então `correlationId`, `messageId`, `transactionId`, `walletId` e `providerId` aparecem sem serem passados a cada chamada. A redação é central: as chaves `amount`, `money`, `balance`, `balanceBefore`, `balanceAfter`, `body` e `payload` são substituídas por `[Redacted]` em qualquer profundidade.

**Métricas.** Todas as métricas são declaradas num único catálogo (`CATALOG`, `src/infrastructure/observability/metrics.ts`), com nomes e rótulos fixos. Os rótulos permitidos são `channel`, `kind`, `status`, `failure_code`, `reason`, `result` e `role`. Nenhum identificador de entidade vira rótulo, porque cada valor criaria uma série nova. Os gauges que espelham o banco (outbox, pendentes de referência) são amostrados pelo papel dono, não a cada scrape. As métricas são por instância; agregar entre réplicas é tarefa do scraper.

**Alternativa**
- OpenTelemetry e tracing distribuído: opcionais no enunciado; fora desta entrega.

**Consequência**
- Métricas e logs são diagnóstico. Nunca são fonte de verdade financeira.
