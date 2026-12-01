# 04: BET via HTTP com idempotência persistente

**What to build:** `POST /wagering/transactions` com header `Idempotency-Key` obrigatório processa um `BET`: debita a wallet, grava transação e lançamento `DEBIT` atomicamente e responde com status e saldo. Repetição idêntica devolve o resultado original com `idempotentReplay: true`; mesma key com payload diferente é conflito.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] `payloadHash` = hash de JSON canônico (chaves ordenadas) dos campos de negócio; algoritmo documentado
- [ ] Idempotência garantida por constraint no banco, não por memória
- [ ] Saldo insuficiente → `REJECTED` com `failureCode`, sem ledger
- [ ] `OPENING` não pode ser submetido
- [ ] Taxonomia de `failureCode` definida e mapa de status HTTP distinguindo payload inválido, conflito de idempotência, rejeição de negócio, pendente e falha transitória
- [ ] Testes de unidade das transições e do conflito de payload
