# 0010 — SQL explícito sobre MikroORM, sem entidades mapeadas

Status: aceito

O MikroORM 6 cuida de conexão, pool, transações (`em.fork().transactional`) e migrations versionadas e reversíveis. Não há entidades mapeadas (`entities: []`). Os repositórios executam SQL explícito com `em.getConnection().execute(..., em.getTransactionContext())`, e o domínio é rehidratado por factories `rehydrate`.

**Motivo**
O caminho crítico depende de `select ... for update`, `insert ... on conflict do nothing returning`, `for update skip locked` e de um `update ... where id = ? and version = ?`. Escritos em SQL, esses comandos ficam visíveis e auditáveis. Com uma unit of work e entidades mapeadas, os locks e o `on conflict` ficariam escondidos atrás da sessão.

**Alternativa descartada**
- Entidades mapeadas com unit of work: mais código de mapeamento e menos controle sobre os locks.

**Trade-off aceito**
- Há mais SQL para manter, e o SQL pode divergir do domínio. Isso é coberto pelos testes de integração contra PostgreSQL real.
- O enunciado prefere MikroORM, e a escolha foi justificada no ARCHITECTURE. O desvio de uso (sem entidades) é deliberado e precisa de ADR.
