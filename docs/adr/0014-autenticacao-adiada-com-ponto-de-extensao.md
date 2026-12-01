# 0014 — Autenticação adiada, com ponto de extensão explícito

Status: aceito

Esta entrega não integra um Identity Provider. O enunciado diz que autenticação não pontua e não deve competir com correção financeira, concorrência e idempotência. O ponto de extensão existe: `ProviderIdentityPort.authenticate(headers) -> ProviderPrincipal | null` e `ProviderAuthGuard` (`src/interface/auth/provider-auth.guard.ts`), aplicados às rotas de wallets, wagering, consultas e reconciliação. O adapter atual, `AllowAllProviderIdentity`, é registrado sob `PROVIDER_IDENTITY`. Health e `/metrics` ficam sem guard.

**Desenho que seria adotado**
Keycloak ou Zitadel no Compose, com client-credentials por Provider. Um adapter valida o JWT por JWKS (issuer, audience, expiração) e mapeia uma claim para `providerIds`. Se o `providerId` do payload não estiver em `principal.providerIds`, a resposta é 403.

**Mensagens SQS** são canal interno confiável e não passam pelo guard, mas o `providerId` delas continua sujeito às validações de domínio.
