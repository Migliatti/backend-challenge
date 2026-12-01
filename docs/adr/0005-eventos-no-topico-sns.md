# 0005 — Destino dos eventos: tópico SNS `wagering-events`

Status: aceito; implementação divergente (ver "Situação atual")

Os eventos de integração são publicados no tópico SNS padrão (não FIFO) `wagering-events`, que entrega a uma fila assinante. O tópico e a fila de teste `wagering-events-test` são criados em `localstack/init-sqs.sh`, e o Compose só fica saudável depois que a assinatura existe. Consumidores deduplicam pelo `eventId`. A ordem entre eventos não é garantida: para ordenar eventos de uma Wallet, o consumidor usa `walletVersion`.

**Situação atual**
O publisher (`SqsEventSink`, em `src/infrastructure/outbox/outbox.publisher.ts`) envia os eventos para a fila FIFO `wallet-events.fifo` (variável `SQS_EVENTS_QUEUE_NAME`), não para o tópico. O tópico existe e tem assinante, mas nenhum código publica nele. Esta ADR registra o destino decidido. Para fechar a divergência é preciso trocar o publisher para SNS ou revisar esta decisão.

**Alternativa**
- Fila FIFO por agregado (a implementação atual): dá ordem por agregado, mas a Spec 5 escolheu o tópico como destino.
