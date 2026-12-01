# 0006 — Worker de PENDING_REFERENCE com lease e fence

Status: aceito

Quando a Referência de uma Reversão ou de um Ganho ainda não existe, a operação fica `PENDING_REFERENCE`. A chegada da Referência **não acorda** as dependentes: quem as resolve é o papel `pending-worker`, em varreduras a cada `PENDING_REFERENCE_POLL_MS` (padrão 500 ms).

Cada varredura tem duas etapas:
1. Numa transação curta, arrenda um lote de linhas vencidas com `FOR UPDATE SKIP LOCKED`, empurrando `next_reference_attempt_at` para `PENDING_REFERENCE_LEASE_MS` (padrão 30 s) à frente.
2. Cada linha é processada em transação própria: trava a Wallet (mesma ordem de lock do submit, ADR 0001), relê a linha e age só se o `pending_reference_lease_token` ainda for o seu. Esse é o **fence**: um arrendamento que expirou enquanto esperava o lock encontra outro token e não faz nada.

Um erro transitório desfaz só a linha daquela transação, não consome tentativa, e a linha volta a ser devida quando o lease expira. Se uma instância morre, suas linhas são retomadas por outra depois do lease.

**Alternativa descartada**
- Acordar as dependentes dentro da transação da Referência: aumentaria o trabalho da submissão e acoplaria duas operações financeiras numa só transação. Não foi implementada.

**Consequências**
- A latência de resolução inclui até um intervalo de varredura e o backoff da política (ADR 0007).
- Várias instâncias do `pending-worker` podem rodar; cada linha é resolvida uma vez.
