# Review fixes for spec/1-foundation (diff 471436f...HEAD)

Fix all of these on one branch. Keep every suite green.

## Spec axis
1. api role cannot scale: `app` publishes fixed host port in docker-compose.yml → `--scale app=3` collides. Make api scalable to 3+ (e.g. separate scalable api service without fixed host port, or a port range / reverse proxy — pick the simplest) and add a compose test asserting it.
2. Add a test proving an unknown ROLE makes the real process exit non-zero (boot.int.test.ts) if not already present.
3. Worker Compose healthchecks probe /health/live; switch them to /health/ready (keep start_period sensible).
4. metrics.ts: module-level registry + collectDefaultMetrics at import; make default-metric registration idempotent so two apps in one process don't throw.
5. Config validates queue NAMES and resolves URLs via GetQueueUrl, while spec says "queue URLs": keep design, document it in README config section.

## Standards axis
6. application/wagering/pending-reference.reprocessor.ts runs raw SQL and imports concrete infrastructure. Move SQL/persistence behind a port or into infrastructure persistence; application keeps orchestration. Add an architecture-test rule that application/ does not import infrastructure/ (if feasible without large churn; otherwise state why in ARCHITECTURE.md).
7. Remove `SQS_CONSUMER_ENABLED` / `sqsConsumerEnabled` — ROLE decides (update tests/env/docs).
8. Postgres lock-code classification duplicated (`isLockConflict` in metrics.ts vs `classifyInfraError`). One shared table, out of the metrics module.
9. config.ts: `httpUrl`/`databaseUrl` duplicated shape → one url helper; single `isRole` type guard.
10. Reprocessor: use `WagerTransactionStatus.PendingReference` instead of `'PENDING_REFERENCE'` literals; rename `d`/`r` to descriptive names.
