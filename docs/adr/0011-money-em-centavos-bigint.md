# 0011 — Money persistido como centavos inteiros (bigint)

Status: aceito

No domínio, `Money` é um valor imutável: string decimal de até duas casas na entrada, moeda ISO-4217, aritmética em inteiros. Em nenhum ponto do caminho do dinheiro há `number` de ponto flutuante. Na persistência, cada valor ocupa uma coluna `*_cents bigint` mais `currency char(3)`, convertido por `toCents` e `fromCents` (`src/infrastructure/database/money-mapper.ts`).

**Motivo**
As CHECKs de aritmética do ledger (`balance_after_cents = balance_before_cents ± amount_cents`) e de não-negatividade operam sobre inteiros exatos, sem depender de regras de escala do banco.

**Divergência de redação**
A história 26 da Spec 6 descreve o mapeamento como `NUMERIC(19,2)` + moeda. A implementação usa centavos inteiros. As duas representações são exatas; a escolha foi feita aqui e fica registrada para que ninguém a "corrija" sem uma decisão explícita.

**Alternativa**
- `NUMERIC(19,2)`: exata também, mas as CHECKs de aritmética dependem da escala do tipo.
