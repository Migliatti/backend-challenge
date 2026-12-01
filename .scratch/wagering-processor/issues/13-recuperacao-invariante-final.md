# 13: Recuperação após reinício e invariante final

**What to build:** Prova de que o sistema volta consistente após falhas: worker morto depois do commit e antes do ack, reinício do serviço e indisponibilidade temporária de PG/SQS.

**Blocked by:** 10, 11

**Status:** ready-for-agent

- [ ] Teste: worker morto após commit e antes do ack → sem efeito duplicado
- [ ] Teste: reinício do serviço com consistência final comprovada
- [ ] Invariante `wallet.balance == saldo reconstruído pelo ledger` verificada em todos os testes de integração e concorrência
