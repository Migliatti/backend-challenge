# 03: Criar e consultar wallet com crédito OPENING

**What to build:** `POST /wallets` cria uma wallet; saldo inicial > 0 gera transação interna `OPENING` e lançamento `CREDIT` no ledger na mesma transação SQL. `GET /wallets/:walletId` retorna saldo e `version`. Primeira fatia do modelo `Wallet`, `WagerTransaction` e `WalletLedgerEntry` (construtores privados, `create`/`rehydrate`).

**Blocked by:** 01, 02

**Status:** ready-for-agent

- [ ] Constraints no schema: única wallet por `playerId+currency`, saldo ≥ 0, ledger imutável (sem UPDATE/DELETE), no máximo um lançamento por transação por wallet
- [ ] Wallet duplicada → conflito HTTP
- [ ] `version` = 1 após criação
- [ ] `WalletLedgerEntry.create` valida `before ± money == after`
- [ ] Testes de integração das migrations e constraints
