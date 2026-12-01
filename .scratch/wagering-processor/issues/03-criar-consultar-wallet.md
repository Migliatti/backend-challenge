# 03: Criar e consultar wallet com crédito OPENING

**What to build:** `POST /wallets` cria uma wallet; saldo inicial > 0 gera transação interna `OPENING` e lançamento `CREDIT` no ledger na mesma transação SQL. `GET /wallets/:walletId` retorna saldo e `version`. Primeira fatia do modelo `Wallet`, `WagerTransaction` e `WalletLedgerEntry` (construtores privados, `create`/`rehydrate`).

**Blocked by:** 01, 02

**Status:** done

- [x] Constraints no schema: única wallet por `playerId+currency`, saldo ≥ 0, ledger imutável (sem UPDATE/DELETE), no máximo um lançamento por transação por wallet
- [x] Wallet duplicada → conflito HTTP
- [x] `version` = 1 após criação
- [x] `WalletLedgerEntry.create` valida `before ± money == after`
- [x] Testes de integração das migrations e constraints
