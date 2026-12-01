# Processador distribuído de wagering

Serviço financeiro que recebe apostas de Providers, aplica o efeito sobre o saldo de cada Wallet e mantém o ledger que comprova esse saldo. Este glossário define só a linguagem do domínio; decisões de implementação estão em `docs/adr/`.

## Atores e contas

**Provider**:
Operador de jogos que envia Wager Transactions em nome de seus Players. Cada Provider tem o próprio espaço de identificadores (chave de idempotência e id externo).
_Evitar_: operador, cliente, parceiro

**Player**:
Jogador que faz as apostas. Dono de exatamente uma Wallet por moeda.
_Evitar_: usuário, cliente, conta

**Wallet**:
Carteira de um Player em uma moeda. Guarda o Saldo e é a unidade de concorrência: todas as Wager Transactions de uma Wallet são aplicadas em série.
_Evitar_: conta, saldo (quando se quer dizer a carteira inteira)

**Saldo**:
Valor disponível na Wallet naquele momento. Nunca fica negativo.
_Evitar_: balance (em texto de domínio), total

## Valores e registros

**Money**:
Quantia em uma moeda ISO-4217, com exatamente duas casas decimais. Não existe valor monetário sem moeda.
_Evitar_: valor (quando a moeda importa), amount sem moeda

**Ledger**:
Sequência de lançamentos de todas as Wallets. Cada alteração de saldo tem um lançamento correspondente e nenhum lançamento é alterado ou apagado.
_Evitar_: extrato, histórico

**Lançamento** (Ledger Entry):
Registro de uma única alteração de saldo de uma Wallet, causada por uma Wager Transaction: direção (débito ou crédito), valor e saldo antes e depois.
_Evitar_: movimentação, registro

**Abertura** (Opening):
Crédito interno que cria uma Wallet com saldo inicial positivo. É uma Wager Transaction de tipo interno, não submetível por Providers.
_Evitar_: depósito, saldo inicial (como operação)

**Reconciliação**:
Conferência entre o Saldo de uma Wallet e o saldo recalculado a partir do Ledger. Divergência é um incidente, não algo a corrigir automaticamente.
_Evitar_: correção de saldo

## Operações de aposta

**Wager Transaction**:
Uma operação enviada por um Provider sobre uma Wallet, ligada a uma Rodada. Tem um tipo (Kind) e um Estado.
_Evitar_: aposta (quando se quer dizer qualquer tipo), transação (sem qualificar)

**Rodada** (Round):
Partida de um jogo à qual as operações de um Player se agrupam. Toda operação pertence a uma Rodada, e uma Referência só vale dentro da mesma Rodada.
_Evitar_: jogo, partida

**Aposta** (BET):
Débito que coloca dinheiro em jogo. Rejeitada se o Saldo não cobrir o valor.

**Ganho** (WIN):
Crédito de prêmio. Pode referenciar a Aposta da mesma Rodada.

**Perda** (LOSS):
Registro de que a Rodada terminou sem prêmio. Não move saldo e não gera Lançamento.

**Reembolso** (REFUND):
Reversão de uma Aposta: devolve o valor integral ao Saldo.

**Rollback**:
Reversão de uma Aposta, Ganho ou Reembolso. Desfaz o efeito da Referência sobre o Saldo.
_Evitar_: estorno (sinônimo para não usar aqui)

**Reversão** (Reversal):
Termo geral para Reembolso e Rollback: operação que desfaz o efeito de outra Wager Transaction. Só vale para uma Referência do mesmo Provider, Player, Wallet, Rodada e moeda, e devolve o valor integral dela: não há reversão parcial.

**Referência** (Reference):
Wager Transaction anterior, identificada pelo id do Provider, que uma Reversão ou um Ganho aponta. Uma Referência pode ser revertida no máximo uma vez.
_Evitar_: origem, pai

**Replay**:
Reenvio de uma operação já recebida com a mesma chave de idempotência e o mesmo conteúdo. Devolve o resultado original, inclusive o saldo observado naquele momento.
_Evitar_: duplicata (que sugere uma segunda operação)

**Chave de idempotência** (Idempotency-Key):
Identificador que o Provider escolhe para uma operação. Repetir a chave com o mesmo conteúdo é um Replay; com conteúdo diferente é um Conflito de idempotência.

**Conflito de idempotência**:
Mesma chave de idempotência usada com conteúdo diferente. O Provider não deve reenviar a operação.

**Código de falha** (Failure Code):
Identificador estável e legível por máquina do motivo de uma rejeição ou erro. Permite ao Provider decidir se reenvia, corrige o conteúdo ou desiste.
_Evitar_: mensagem de erro, motivo

## Estados

**Pendente**:
Operação aceita e ainda não aplicada.

**Pendente de referência** (PENDING_REFERENCE):
Reversão ou Ganho cuja Referência ainda não chegou. Espera e é reavaliada até a Referência aparecer ou o prazo acabar.
_Evitar_: fila, aguardando (sem termo fixo)

**Processada** (PROCESSED):
Operação aplicada ao Saldo. Estado final.

**Rejeitada** (REJECTED):
Operação recusada por regra de negócio. Estado final e auditável; não altera o Saldo.

**Falha** (FAILED):
Operação que não pôde ser aplicada por erro permanente de infraestrutura. Estado final e auditável; não altera o Saldo.
_Evitar_: erro (para o estado persistido)

## Mensageria

**Evento de integração** (Integration Event):
Fato publicado para outros sistemas depois que uma alteração financeira é confirmada. Carrega um id próprio, para que o consumidor deduplique.
_Evitar_: mensagem (quando se fala do fato de negócio)

**Entrega at-least-once**:
Garantia de que cada operação recebida ou evento publicado chega pelo menos uma vez. Consumidores devem tolerar repetições.
