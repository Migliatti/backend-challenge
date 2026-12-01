# 02: Value object Money

**What to build:** `Money` imutável, exato (sem `number`), escala fixa de 2 casas, multi-moeda, com factories `from`/`zero`, aritmética, comparações e serialização `{ amount: "25.00", currency: "BRL" }`. Independente de ORM e NestJS.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Rejeita NaN, Infinity, notação científica, string vazia, >2 casas, negativos em contratos de entrada
- [ ] Operações entre moedas diferentes lançam erro de domínio
- [ ] Toda operação retorna nova instância
- [ ] Testes de unidade de operações, escala e entradas inválidas
