# 06: WIN e LOSS

**What to build:** `WIN` credita a wallet com lançamento `CREDIT` (podendo referenciar a BET da rodada); `LOSS` registra o resultado como PROCESSED sem mover saldo nem gerar ledger.

**Blocked by:** 04

**Status:** done

- [x] WIN gera exatamente um CREDIT e incrementa `version`
- [x] LOSS não altera saldo, `version` nem ledger
- [x] Idempotência e replay funcionam para ambos
- [x] Testes de unidade das regras
