# 0009 — Inbox e outbox gravadas na mesma transação do efeito financeiro

Status: aceito

A inbox (`inbox_messages`, chave `(consumer_name, message_id)`) e as linhas da outbox (`outbox_messages`) são gravadas na mesma transação SQL da alteração de saldo e do lançamento. Ou tudo é confirmado, ou nada é. Um evento nunca é publicado antes do commit (restrição 4).

O publisher é um processo separado (papel `outbox`). Ele reivindica linhas vencidas com `FOR UPDATE SKIP LOCKED` e um lease de 30 s em `next_attempt_at`; publica; e então marca `published_at` ou reagenda com backoff (`attempts`). Se o processo morrer entre a reivindicação e a marcação, o lease expira e outra instância retoma a linha. A entrega é **at-least-once**, e o consumidor deduplica pelo `eventId`. A outbox **não desiste**: não há limite de tentativas. Ao publicar, `MessageDeduplicationId` recebe o id da linha e `MessageGroupId` recebe o `aggregateId`.

**Alternativa descartada**
- Publicar depois do commit, no mesmo fluxo da requisição: perde o evento se o processo morrer entre o commit e a publicação.

**Consequências**
- Consumidores precisam tolerar repetições (dedupe por `eventId`).
- As tabelas de inbox e outbox não têm limpeza automática; crescem com o volume (ver ARCHITECTURE.md, Limitações).
- Destino do publish: ADR 0005.
