# 0007 — Política de PENDING_REFERENCE: backoff, 10 tentativas e TTL de 15 min

Status: aceito

Após `n` buscas sem sucesso, a próxima ocorre em `min(1 s × 2^n, 60 s)`. A operação desiste ao atingir **10 buscas** ou **15 min** desde que ficou pendente, o que vier primeiro. Desistir significa `REJECTED` com `REFERENCE_NOT_FOUND` e um evento `WagerTransactionRejected`. Erros transitórios de infraestrutura não contam como busca. Os limites são configuráveis por ambiente: `PENDING_REFERENCE_MAX_ATTEMPTS`, `PENDING_REFERENCE_TTL_MS`, `PENDING_REFERENCE_BACKOFF_BASE_MS`, `PENDING_REFERENCE_BACKOFF_FACTOR` e `PENDING_REFERENCE_BACKOFF_CAP_MS`.

**Por que estes números**
Uma Referência fora de ordem, em geral, chega em segundos. Com os padrões, as 10 buscas cobrem cerca de 5 min (1+2+4+8+16+32+60+60+60+60 s = 303 s), então o limite de tentativas costuma vencer antes do TTL. O TTL de 15 min é o teto da espera do Provider quando o backoff ou o limite forem reconfigurados para algo mais longo.

**Alternativa descartada**
- Só TTL, sem limite de buscas: com um backoff curto, a quantidade de buscas por operação fica sem teto.

**Consequências**
- Expiração é terminal: o Replay da mesma chave devolve `REFERENCE_NOT_FOUND`, com o saldo do momento da expiração. Se o Provider reenviar a operação com outra chave, ela é avaliada de novo.
