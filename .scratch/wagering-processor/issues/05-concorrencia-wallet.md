# 05: Concorrência por wallet

**What to build:** Processamento correto com várias instâncias e workers tocando a mesma wallet ao mesmo tempo, sem lock global. A estratégia (pessimista, otimista com retry limitado ou update condicionado) é escolhida e justificada.

**Blocked by:** 04

**Status:** ready-for-agent

- [ ] Saldo 100.00, duas BETs de 80.00 simultâneas → uma PROCESSED, uma REJECTED, saldo 20.00, um único DEBIT
- [ ] Mesma aposta enviada 50× em paralelo → um único débito
- [ ] Wallets distintas processadas em paralelo sem se bloquear
- [ ] Teste com ≥ 3 processos/instâncias reais
- [ ] `version` incrementa só quando o saldo muda
- [ ] Invariante `saldo == ledger` verificada ao final
