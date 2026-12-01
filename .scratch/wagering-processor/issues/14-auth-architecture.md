# 14: Ponto de extensão de auth e ARCHITECTURE.md

**What to build:** Decisão de autenticação aplicada (AuthGuard no-op/`ProviderIdentityPort` ou IdP externo como Keycloak) e `ARCHITECTURE.md` com as decisões, trade-offs e limitações do projeto.

**Blocked by:** 12

**Status:** done

- [x] Health continua aberto; identidade do provider da mensagem segue validada no domínio
- [x] ARCHITECTURE.md cobre ORM e mapeamento do Money, estratégia transacional e de lock, transições de estado, failureCodes, mapa HTTP, hash de idempotência, TTL de pendentes e auth
