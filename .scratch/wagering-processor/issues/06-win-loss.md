# 06: WIN e LOSS

**What to build:** `WIN` credita a wallet com lançamento `CREDIT` (podendo referenciar a BET da rodada); `LOSS` registra o resultado como PROCESSED sem mover saldo nem gerar ledger.

**Blocked by:** 04

**Status:** ready-for-agent

- [ ] WIN gera exatamente um CREDIT e incrementa `version`
- [ ] LOSS não altera saldo, `version` nem ledger
- [ ] Idempotência e replay funcionam para ambos
- [ ] Testes de unidade das regras
