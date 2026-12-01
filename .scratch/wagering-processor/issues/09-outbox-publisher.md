# 09: Transactional outbox e publisher

**What to build:** Toda transação financeira grava seus eventos de integração (`WagerTransactionProcessed`, `WagerTransactionRejected`, `WalletBalanceChanged`) na outbox na mesma transação SQL. Um worker publica pendentes; vários publishers concorrentes funcionam sem perda nem duplicação indefinida.

**Blocked by:** 04

**Status:** ready-for-agent

- [ ] `IntegrationEvent` abstrata com subclasse por evento (`eventType` e `version` no tipo); `data` usa `MoneyProps`
- [ ] `WalletBalanceChanged` só quando o saldo muda; LOSS gera apenas Processed
- [ ] Nenhum evento publicado antes do commit
- [ ] Retry com backoff (`attempts`, `nextAttemptAt`)
- [ ] Testes: dois publishers na mesma outbox; processo morre após commit e outra instância publica
