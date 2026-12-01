# 0002 — Idempotência persistente, com escopo por Provider

Status: aceito

A Chave de idempotência e o id externo da operação são únicos **por Provider no banco**: índices `wager_transactions_provider_idempotency_key_uq (provider_id, idempotency_key)` e `(provider_id, external_transaction_id)`. O insert usa `on conflict do nothing`; uma duplicata concorrente espera no índice até a primeira transação confirmar e então é resolvida por busca. Mesma chave com o mesmo `payloadHash` (SHA-256 do JSON canônico dos campos de negócio) é um Replay, que devolve o status e o saldo gravados em `result_balance_cents`. Mesma chave com payload diferente é Conflito de idempotência (409). Nenhuma parte dessa garantia vive em memória.

**Alternativas descartadas**
- Chave global, sem escopo por Provider: trocada pela migration `Migration20261201130000_idempotency_per_provider`. Duas Providers que usam a mesma chave são submissões independentes, não Replay nem Conflito.
- Cache em memória como garantia de idempotência: proibido (restrição 2) e não sobrevive a réplicas.
