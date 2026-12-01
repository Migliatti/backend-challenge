# 0013 — Carteira desconhecida é REJECTED e fica persistida

Status: aceito

Uma Wallet inexistente, ou um `playerId` que não é dono dela, resulta em `REJECTED` com `WALLET_NOT_FOUND` (422), com `balance: null`. As duas situações são indistinguíveis para o Provider, para não revelar a existência de carteiras de outros Players. A linha é persistida para que o Replay da mesma chave devolva o mesmo resultado.

Como essa linha aponta para uma carteira que pode não existir, a FK `wager_transactions.wallet_id -> wallets` foi trocada por um trigger (`wager_transactions_wallet_must_exist`, `Migration20261201120000`). O trigger só aceita um vínculo inexistente na combinação `REJECTED` + `WALLET_NOT_FOUND`. Os lançamentos mantêm a FK. O saldo dessas linhas é gravado como nulo (`discloseBalanceFor`), inclusive no Replay.

Um GET de Wallet inexistente continua 404.

**Alternativa descartada**
- Responder 404 sem persistir: o Replay da mesma chave não teria resultado armazenado, e a resposta revelaria a diferença entre carteira inexistente e carteira de outro Player.

**Consequência**
- O `down()` da migration recria a FK e falha se já existirem essas linhas. Ele nunca apaga linhas de auditoria; reverter exige decidir a retenção fora da migration.
