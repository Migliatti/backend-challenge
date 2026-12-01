# Technical Challenge — Distributed Wagering Processor

## Bem-vindo à Jungle Gaming 🦧

A **Jungle Gaming** é uma software house especializada em iGaming — desenvolvemos plataformas de cassino online com tecnologia de ponta: NestJS, Bun, TanStack, DDD e arquitetura orientada a eventos. Somos apaixonados por engenharia de software e acreditamos que grandes produtos nascem de grandes times.

Este desafio é a porta de entrada para fazer parte desse time. Ele foi desenhado para refletir problemas reais do nosso dia a dia: sistemas distribuídos, tempo real, precisão monetária, experiência de usuário e arquitetura bem pensada.

Não esperamos perfeição — esperamos raciocínio claro, código limpo e decisões justificadas. Mostre como você pensa e como você constrói.

---

## 1. Visão geral

Construa um serviço financeiro distribuído que processe transações de apostas recebidas de múltiplos provedores de jogos.

Este desafio **não** avalia CRUD nem familiaridade superficial com NestJS. A avaliação é centrada em:

- correção financeira;
- concorrência entre múltiplas instâncias;
- idempotência persistente;
- consistência entre saldo materializado e ledger;
- processamento assíncrono e recuperação após falhas;
- clareza das decisões técnicas.

O sistema deve permanecer correto quando mensagens forem **duplicadas**, entregues **fora de ordem** ou processadas **simultaneamente**.

---

## 2. Autenticação — a cargo do candidato

Esta seção vem antes do resto justamente para você dimensionar o timebox: **autenticação não vale pontos** na tabela de avaliação (seção 14) e não deve competir com correção financeira, concorrência e idempotência. O desafio **não prescreve** um mecanismo — a escolha, o desenho e a implementação são de sua responsabilidade, e serão discutidos na apresentação.

Se você implementar, a expectativa é **integrar um Identity Provider externo**, não escrever autenticação artesanal. Nada de tabela própria de usuários com hash de senha. Sugestões que sobem bem em Docker Compose:

**Keycloak** (mais comum no mercado, OIDC completo) e **Zitadel** (mais leve, API-first) são pontos de partida razoáveis; qualquer IdP equivalente serve.

Se você optar por **não** implementar, isso é aceito: documente a decisão no `ARCHITECTURE.md`, descreva o desenho que adotaria e deixe o ponto de extensão explícito no código (por exemplo um `AuthGuard` no-op ou um `ProviderIdentityPort`).

Escopo do que a autenticação **não** cobre neste desafio: os endpoints de health ficam abertos, e mensagens vindas da fila são tratadas como canal interno confiável — mas a identidade do provedor contida na mensagem continua sujeita às mesmas validações de domínio.

---

## 3. Contexto do domínio

Provedores enviam operações associadas a uma rodada:

```
BET → WIN | LOSS | REFUND | ROLLBACK
```

A entrega é **at-least-once**. Portanto assuma que:

- a mesma operação pode chegar várias vezes;
- uma operação dependente pode chegar antes da operação referenciada;
- várias instâncias podem tocar a mesma wallet ao mesmo tempo;
- o processo pode morrer antes ou depois do commit;
- eventos podem ser publicados mais de uma vez;
- PostgreSQL e SQS podem ficar temporariamente indisponíveis.

**Invariantes globais:** o sistema não pode duplicar créditos, duplicar débitos, perder eventos confirmados ou permitir saldo negativo.

---

## 4. Stack

### Obrigatória

| Item | Escolha |
|---|---|
| Runtime / package manager / test runner | **Bun 1.x** |
| Linguagem | **TypeScript** em modo estrito |
| Framework | **NestJS** |
| Banco | **PostgreSQL** |
| Mensageria | **AWS SQS** via **LocalStack** ou **MiniStack** |
| Orquestração local | **Docker Compose** |
| Migrations | versionadas e reversíveis |

### ORM

Use **uma** das opções:

- **MikroORM — preferencial** (Unit of Work e Identity Map explícitos, `EntityManager.transactional()`, `LockMode`);
- **TypeORM** — aceito.

**Prisma e outros ORMs estão fora do escopo.** A escolha, o mapeamento do `Money` e a estratégia transacional adotada devem ser justificados em `ARCHITECTURE.md`.

## 5. Restrições invioláveis

1. Não usar `number`, `float` ou `double` para dinheiro.
2. Não usar cache em memória como garantia de idempotência.
3. Não confiar apenas em SQS FIFO para garantir consistência.
4. Não publicar eventos antes do commit da transação financeira.
5. Não sobrescrever nem excluir lançamentos do ledger.
6. Não usar lock global compartilhado por todas as wallets.
7. Não implementar saldo como `read → calculate → update` sem controle de concorrência.
8. A solução deve estar correta com **múltiplas instâncias** da aplicação.
9. As garantias de unicidade, imutabilidade e não-negatividade descritas na seção 6 devem ser aplicadas **no schema do banco**, não apenas em código de aplicação. O desenho do schema, das constraints e dos índices é parte do que está sendo avaliado.

---

## 6. Modelo de domínio

Nomes e assinaturas podem ser adaptados, desde que as garantias sejam preservadas.

### 6.0 Regra de modelagem

- Construtor `private` ou `protected` + **factories estáticas** (`create`, `from`, `rehydrate`);
- a reidratação a partir do banco usa a factory `rehydrate`, que **não** revalida regras de transição — apenas reconstrói estado já persistido.

Os blocos abaixo são **esqueletos de referência**: o que importa é que o estado seja encapsulado e as transições sejam explícitas.

### 6.1 Money

```ts
// DTO — interface é adequada aqui
interface MoneyProps {
  amount: string;   // decimal string, ex.: "25.00"
  currency: string; // ISO-4217
}

class Money {
  private constructor(
    private readonly value: Decimal,
    public readonly currency: string,
  ) {}

  static from(props: MoneyProps): Money;
  static zero(currency: string): Money;

  add(other: Money): Money;
  subtract(other: Money): Money;
  negate(): Money;

  isZero(): boolean;
  isPositive(): boolean;
  isNegative(): boolean;
  isLessThan(other: Money): boolean;
  equals(other: Money): boolean;

  toJSON(): MoneyProps;
  toString(): string;

  private assertSameCurrency(other: Money): void;
}
```

`Money` é **imutável**: toda operação retorna uma nova instância.

Regras:

- `amount` é **recebido e serializado como string decimal**, sempre com escala fixa de **2** casas;
- operações entre moedas diferentes lançam erro de domínio;
- entradas inválidas são rejeitadas: `NaN`, `Infinity`, notação científica, string vazia, mais de 2 casas decimais, valores negativos em contratos de entrada;
- o domínio **não** depende de tipos monetários do ORM nem de decorators do NestJS;
- na persistência, valor e moeda podem ocupar colunas separadas, desde que a representação seja exata e reidratada como `Money`.

Para reduzir escopo, **todo o desafio pode assumir uma única moeda (`BRL`)**, desde que o modelo continue multi-moeda e os conflitos de moeda sejam testados.

Formato nos contratos:

```json
{ "amount": "25.00", "currency": "BRL" }
```

### 6.2 Wallet (Aggregate Root)

```ts
class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: {
    id: string;
    playerId: string;
    initialBalance: Money;
  }): Wallet;

  /** Reconstrução a partir da persistência — não revalida transições. */
  static rehydrate(state: WalletState): Wallet;

  get balance(): Money { return this._balance; }
  get version(): number { return this._version; }
  get updatedAt(): Date { return this._updatedAt; }

  // Aplicam a movimentação mantendo saldo e ledger consistentes entre si.
  // Assinatura e retorno são decisão sua.
  debit(/* ... */): /* ... */;
  credit(/* ... */): /* ... */;

  private assertSameCurrency(money: Money): void;
}
```

Invariantes:

- no máximo **uma wallet por `playerId` + `currency`**;
- saldo nunca negativo;
- **toda alteração de saldo tem um lançamento correspondente no ledger** (e vice-versa);
- operações concorrentes não podem causar lost update;
- a moeda da operação deve ser igual à moeda da wallet;
- `version` inicia em `1` após a criação e **incrementa somente quando o saldo muda**.

`version` é sugerido para optimistic locking, mas outra estratégia é aceita se justificada.

### 6.3 WagerTransaction

```ts
enum WagerTransactionKind {
  Opening  = "OPENING",   // interno: crédito de abertura da wallet
  Bet      = "BET",
  Win      = "WIN",
  Loss     = "LOSS",
  Refund   = "REFUND",
  Rollback = "ROLLBACK",
}

enum WagerTransactionStatus {
  Pending          = "PENDING",            // aceita, ainda não aplicada
  PendingReference = "PENDING_REFERENCE",  // aguardando a transação referenciada
  Processed        = "PROCESSED",          // aplicada (terminal)
  Rejected         = "REJECTED",           // violação de regra de negócio (terminal)
  Failed           = "FAILED",             // erro permanente de infraestrutura (terminal, auditável)
}

class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    /** id no provedor — não o id interno */
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId?: string,
    private _failureCode?: FailureCode,
    private _processedAt?: Date,
  ) {}

  /** Nasce em PENDING. Valida a exigência de referência por kind. */
  static create(props: CreateWagerTransactionProps): WagerTransaction;
  static rehydrate(state: WagerTransactionState): WagerTransaction;

  get status(): WagerTransactionStatus { return this._status; }
  get referenceTransactionId(): string | undefined { return this._referenceTransactionId; }
  get failureCode(): FailureCode | undefined { return this._failureCode; }
  get processedAt(): Date | undefined { return this._processedAt; }

  // ---- transições (lançam InvalidTransactionStateError se o estado atual for terminal)
  markProcessed(referenceTransactionId: string | undefined, at: Date): void;
  markPendingReference(): void;
  reject(code: FailureCode): void;
  fail(code: FailureCode): void;

  // ---- consultas de domínio
  isTerminal(): boolean;
  affectsBalance(): boolean;      // false para LOSS
  requiresReference(): boolean;   // true para REFUND e ROLLBACK
  matchesPayload(payloadHash: string): boolean;
  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection;
}
```

`PROCESSED`, `REJECTED` e `FAILED` são **terminais**: uma transação que chegou a um deles não muda mais de estado, e tentar transicioná-la é erro de programação, não caminho de negócio. Defina e documente as transições válidas.

- `OPENING` é **interno**: não pode ser submetido pela API nem pela fila.
- A mesma idempotency key com payload diferente é **conflito**, não replay.

### 6.4 WalletLedgerEntry (imutável)

```ts
enum LedgerDirection { Debit = "DEBIT", Credit = "CREDIT" }

class WalletLedgerEntry {
  private constructor(
    public readonly id: string,
    public readonly walletId: string,
    public readonly transactionId: string,
    public readonly direction: LedgerDirection,
    public readonly money: Money,
    public readonly balanceBefore: Money,
    public readonly balanceAfter: Money,
    public readonly createdAt: Date,
  ) {}

  static create(props: CreateLedgerEntryProps): WalletLedgerEntry;
  static rehydrate(state: LedgerEntryState): WalletLedgerEntry;

  /** balanceBefore ± money === balanceAfter. Verificada na factory. */
  isBalanced(): boolean;
}
```

**Sem campos mutáveis e sem métodos de transição** — a imutabilidade é estrutural, não uma convenção. `create` valida a aritmética do lançamento.

- Uma transação financeira produz **no máximo um lançamento por wallet**.
- Operações sem efeito no saldo (`LOSS`, e qualquer transação `REJECTED`) **não geram lançamento**.
- Ledger de **partidas dobradas** (*double-entry bookkeeping*) é diferencial opcional, não requisito.

### 6.5 Inbox e Outbox

```ts
class InboxMessage {
  private constructor(
    public readonly messageId: string,
    public readonly consumerName: string,
    public readonly payloadHash: string,
    public readonly receivedAt: Date,
    private _processedAt?: Date,
  ) {}

  static receive(props: ReceiveInboxProps): InboxMessage;
  static rehydrate(state: InboxMessageState): InboxMessage;

  get processedAt(): Date | undefined { return this._processedAt; }

  isProcessed(): boolean;
  markProcessed(at: Date): void;
}

class OutboxMessage {
  private constructor(
    public readonly id: string,
    public readonly aggregateId: string,
    public readonly eventType: string,
    public readonly payload: Readonly<Record<string, unknown>>,
    public readonly occurredAt: Date,
    private _attempts: number,
    private _nextAttemptAt?: Date,
    private _publishedAt?: Date,
  ) {}

  static enqueue(event: IntegrationEvent<unknown>): OutboxMessage;
  static rehydrate(state: OutboxMessageState): OutboxMessage;

  get attempts(): number { return this._attempts; }
  get nextAttemptAt(): Date | undefined { return this._nextAttemptAt; }
  get publishedAt(): Date | undefined { return this._publishedAt; }

  isPending(): boolean;
  isDue(now: Date): boolean;
  markPublished(at: Date): void;
  /** incrementa attempts e calcula o próximo nextAttemptAt (backoff) */
  scheduleRetry(now: Date): void;
}
```

Inbox, alteração financeira, ledger e outbox participam da **mesma transação SQL**.

---

## 7. Regras de negócio

| Operação | Efeito no saldo | Ledger | Regra principal |
|---|---|---|---|
| `BET` | débito | 1 entrada `DEBIT` | rejeitar se saldo insuficiente |
| `WIN` | crédito | 1 entrada `CREDIT` | pode referenciar a `BET` da mesma rodada |
| `LOSS` | nenhum | nenhuma | registra o resultado sem mover saldo |
| `REFUND` | crédito | 1 entrada `CREDIT` | reverte uma `BET` `PROCESSED`, uma única vez |
| `ROLLBACK` | inverso da referência | 1 entrada invertida | reverte uma transação `PROCESSED`, uma única vez |

Regras adicionais:

1. `REFUND` e `ROLLBACK` exigem `referenceExternalTransactionId`.
2. A referência é resolvida por `(providerId, referenceExternalTransactionId)` e deve pertencer ao **mesmo provider, player, wallet, moeda e rodada**.
3. `REFUND` só referencia `BET`. `ROLLBACK` referencia `BET`, `WIN` ou `REFUND`.
4. Uma referência não pode ser revertida duas vezes pelo mesmo tipo de operação.
5. O valor de `REFUND`/`ROLLBACK` deve ser **igual** ao valor da referência (reversão parcial está fora de escopo).
6. Transação `REJECTED` não altera saldo nem gera ledger.
7. Repetir uma operação já processada retorna **o resultado original**, incluindo o saldo observado naquele momento.
8. Referência ausente → persistir como `PENDING_REFERENCE` e reprocessar depois (ver 7.1).
9. Reversão que produziria saldo negativo é **rejeitada explicitamente**, com um `failureCode` distinto do de uma aposta sem saldo — são situações operacionalmente diferentes — e permanece auditável.

Qualquer interpretação adicional adotada deve ser documentada.

### 7.1 Referências fora de ordem

- Transações `PENDING_REFERENCE` são reprocessadas por um **worker agendado** com backoff exponencial.
- Limite de tentativas ou TTL definido e justificado por você.
- Esgotado o limite: `REJECTED` com um `failureCode` que identifique a referência inexistente, e evento correspondente publicado.

### 7.2 Códigos de falha

Toda rejeição precisa carregar um `failureCode` estável e legível por máquina, suficiente para o provedor decidir se reenvia, corrige o payload ou desiste. A taxonomia é sua — defina-a e documente-a.

---

## 8. Concorrência e ordenação

A **unidade de concorrência é a `walletId`**.

A solução deve manter a correção quando:

- duas apostas disputam o mesmo saldo;
- múltiplos workers recebem operações da mesma wallet;
- wallets diferentes são processadas em paralelo;
- **três ou mais instâncias** rodam simultaneamente.

A estratégia é sua escolha — pessimistic locking, optimistic locking com retry limitado, update atômico condicionado ou uma combinação — e deve ser justificada em `ARCHITECTURE.md`.

Recursos de ordenação e deduplicação do broker são **otimização**, não a garantia final: o banco continua responsável pelas invariantes.

### Cenário obrigatório

Saldo inicial `100.00 BRL`. Duas apostas de `80.00 BRL` processadas simultaneamente.

Resultado esperado:

- exatamente uma aposta `PROCESSED`;
- a outra `REJECTED` por saldo insuficiente;
- saldo final `20.00 BRL`;
- exatamente **um** lançamento de débito no ledger;
- nenhum retry duplica o débito.

---

## 9. API HTTP

Autenticação dos endpoints abaixo: ver **seção 2**.

### Criar wallet

```http
POST /wallets
```

```json
{
  "playerId": "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
  "initialBalance": { "amount": "1000.00", "currency": "BRL" }
}
```

O saldo inicial, quando maior que zero, gera uma transação interna `OPENING` **na mesma transação SQL**, com lançamento `CREDIT` correspondente no ledger.

```json
{
  "id": "0192f291-27dd-7d3f-8071-5f8685deef37",
  "playerId": "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
  "balance": { "amount": "1000.00", "currency": "BRL" },
  "version": 1
}
```

Criar wallet duplicada para o mesmo `playerId` + `currency` deve falhar como conflito.

### Consultas

```http
GET /wallets/:walletId
GET /wallets/:walletId/ledger?cursor=...&limit=50   # cursor estável e opaco
GET /wagering/transactions/:transactionId
GET /providers/:providerId/wagering/transactions/:externalTransactionId
```

### Submeter transação

```http
POST /wagering/transactions
Idempotency-Key: provider-a:transaction-123
```

```json
{
  "providerId": "provider-a",
  "externalTransactionId": "transaction-123",
  "playerId": "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
  "walletId": "0192f291-27dd-7d3f-8071-5f8685deef37",
  "roundId": "round-987",
  "gameId": "fortune-chimp",
  "kind": "BET",
  "money": { "amount": "25.00", "currency": "BRL" }
}
```

```json
{
  "transactionId": "0192f298-345e-7e38-af88-e43f851a819d",
  "status": "PROCESSED",
  "balance": { "amount": "975.00", "currency": "BRL" },
  "idempotentReplay": false
}
```

**Idempotência:**

- o header `Idempotency-Key` é obrigatório e é a fonte da verdade;
- default recomendado: `"{providerId}:{externalTransactionId}"`;
- `payloadHash` = hash de um **JSON canônico** (chaves ordenadas) do subconjunto de campos de negócio — o header e metadados de transporte não entram no hash. O algoritmo deve estar documentado;
- requisição idêntica → mesma resposta, `idempotentReplay: true`;
- mesma key com payload diferente → conflito, e **não** replay.

**Status HTTP:** o mapeamento é decisão sua, mas a API precisa distinguir com clareza — e de forma consistente entre todos os endpoints — payload inválido, conflito de idempotência, rejeição por regra de negócio, aceite com processamento pendente e falha transitória de infraestrutura. Colapsar essas situações em um mesmo código obriga o provedor a interpretar mensagem de erro para decidir se pode reenviar.

### Reconciliação

```http
POST /wallets/:walletId/reconciliation
```

```json
{
  "walletId": "0192f291-27dd-7d3f-8071-5f8685deef37",
  "storedBalance":     { "amount": "975.00", "currency": "BRL" },
  "calculatedBalance": { "amount": "975.00", "currency": "BRL" },
  "difference":        { "amount": "0.00",   "currency": "BRL" },
  "consistent": true,
  "checkedEntries": 42
}
```

Divergências **não** são corrigidas silenciosamente: devem ser logadas, contabilizadas em métrica e sinalizadas na resposta.

### Health checks

```http
GET /health/live     # processo vivo
GET /health/ready    # PostgreSQL e SQS alcançáveis
```

Os endpoints de health **não** devem exigir autenticação.

---

## 10. Processamento por SQS

Filas:

```
wager-transactions.fifo
wager-transactions-dlq.fifo
```

Mensagem:

```json
{
  "messageId": "msg-123",
  "type": "WagerTransactionRequested",
  "occurredAt": "2026-07-29T15:00:00.000Z",
  "data": {
    "providerId": "provider-a",
    "externalTransactionId": "transaction-123",
    "idempotencyKey": "provider-a:transaction-123",
    "playerId": "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
    "walletId": "0192f291-27dd-7d3f-8071-5f8685deef37",
    "roundId": "round-987",
    "gameId": "fortune-chimp",
    "kind": "BET",
    "money": { "amount": "25.00", "currency": "BRL" }
  }
}
```

O consumidor deve:

- reutilizar **o mesmo use case** da entrada HTTP;
- deduplicar via **inbox persistente** por `(consumerName, messageId)`;
- fazer `ack` **somente após o commit**;
- distinguir erros de **negócio** (terminal, ack), **transitórios** (retry com backoff) e **permanentes** (DLQ);
- respeitar um limite de tentativas antes da DLQ;
- em `SIGTERM`, concluir mensagens em andamento ou devolver a visibilidade;
- suportar redelivery sem duplicar efeitos.

---

## 11. Transactional Outbox

A persistência da transação, a alteração de saldo, o lançamento no ledger, o registro de inbox (quando a entrada for SQS) e o evento de integração precisam ser **atômicos**: ou tudo é confirmado junto, ou nada é.

Um **worker** publica os eventos pendentes e precisa funcionar com múltiplos publishers concorrentes, sem perder nem duplicar indefinidamente.

Cenário que precisa funcionar:

1. o PostgreSQL confirma o commit;
2. o processo morre antes de publicar;
3. outra instância assume o trabalho;
4. o evento é publicado;
5. uma publicação duplicada continua segura para o consumidor.

### Eventos mínimos

| Evento | Quando |
|---|---|
| `WagerTransactionProcessed` | qualquer transação aplicada, inclusive `LOSS` |
| `WagerTransactionRejected` | transação rejeitada por regra de negócio |
| `WalletBalanceChanged` | **somente** quando o saldo muda |
| `WagerTransactionPendingReference` | referência ausente |

Envelope — **classe abstrata**, com uma subclasse concreta por evento:

```ts
interface IntegrationEventProps<T> {
  eventId: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: Date;
  data: T;
}

abstract class IntegrationEvent<T> {
  abstract readonly eventType: string;
  abstract readonly version: number;

  readonly eventId: string;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly occurredAt: Date;
  readonly data: Readonly<T>;

  protected constructor(props: IntegrationEventProps<T>) { /* ... */ }

  /** Envelope serializado gravado no payload da outbox. */
  toJSON(): {
    eventId: string;
    eventType: string;
    aggregateId: string;
    correlationId: string;
    causationId?: string;
    occurredAt: string;   // ISO-8601
    version: number;
    data: T;
  };
}
```

Exemplo de subclasse — o `eventType` e a `version` ficam **no tipo**, não em uma string solta no call site:

```ts
interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = "WalletBalanceChanged";
  readonly version = 1;

  static from(wallet: Wallet, entry: WalletLedgerEntry, ctx: EventContext): WalletBalanceChanged;
}
```

`data` carrega `MoneyProps` (string decimal), nunca a instância de `Money` — o payload precisa ser JSON estável e versionável.

---

## 12. Observabilidade

Obrigatório:

- **logs estruturados** (JSON) com `correlationId`, `messageId`, `transactionId`, `walletId`, `providerId`;
- **sem** dados sensíveis ou payloads financeiros completos nos logs;
- **métricas** cobrindo, no mínimo: transações por status, duplicatas detectadas, retries, mensagens em DLQ, conflitos de lock, outbox lag e latência de processamento;
- **health checks** separados para liveness e readiness.

OpenTelemetry e dashboard são opcionais.

---

## 13. Testes obrigatórios

### Unidade

- operações e validações de `Money` (escala, arredondamento, entradas inválidas);
- invariantes da `Wallet`;
- regras de `BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`;
- conflito de moeda;
- idempotency key com payload divergente.

### Integração (PostgreSQL e LocalStack/MiniStack reais em containers)

- migrations e constraints;
- atomicidade entre wallet, ledger, inbox e outbox;
- inbox e redelivery;
- publishers concorrentes sobre a mesma outbox;
- retry e DLQ;
- recuperação após reinicialização.

### Concorrência (paralelismo real, não mocks sequenciais)

1. a mesma aposta enviada **50 vezes em paralelo** → um único débito;
2. operações concorrentes disputando o saldo da mesma wallet (cenário da seção 8);
3. wallets distintas processadas em paralelo;
4. **≥ 3 processos/instâncias** simultâneos;
5. worker morto **depois do commit e antes do ack**;
6. dois publishers sobre a mesma outbox;
7. `ROLLBACK` ou `REFUND` entregue antes da referência;
8. reinício do serviço com comprovação da consistência final.

**Invariante final de todos os testes:**

```
wallet.balance == saldo reconstruído pelo ledger
```

---

## 14. Avaliação — 100 pontos

| Área | Pontos | O que será observado |
|---|---|---|
| Correção financeira | 20 | `Money`, saldo, ledger, reversões, reconciliação |
| Concorrência | 20 | lost updates, hot wallet, múltiplas instâncias, locks |
| Idempotência | 15 | dedup persistente, replay, payload conflitante |
| Mensageria e falhas | 15 | inbox, outbox, retry, DLQ, crash recovery, shutdown |
| Modelagem e arquitetura | 10 | invariantes encapsuladas em classes, boundaries, portas, simplicidade |
| Testes | 10 | integração real, races, determinismo, cobertura de falhas |
| Observabilidade | 5 | logs, métricas, health checks, diagnóstico |
| Documentação | 5 | `README.md` com setup e comandos, `ARCHITECTURE.md` com decisões, trade-offs e limitações |

### Falhas eliminatórias

- `number` para dinheiro;
- saldo negativo causado por race;
- débito ou crédito duplicado;
- idempotência apenas em memória;
- solução correta somente com uma instância;
- publicação de evento antes do commit;
- ausência de ledger auditável;
- testes que substituem completamente PostgreSQL e SQS por mocks.

### Diferenciais opcionais

Teste de carga também conta como diferencial. Se fizer, exponha como `bun run test:load` e registre ambiente, metodologia, throughput, p50/p95/p99, taxa de erro, conflitos de concorrência e outbox lag. Não há meta de RPS — a qualidade do experimento e a honestidade da análise pesam mais que o número bruto.

---

## Setup e comandos (implementação)

Pré-requisitos: Bun 1.x e Docker (Compose v2).

```bash
bun install
cp .env.example .env            # opcional: portas do host (POSTGRES_PORT, LOCALSTACK_PORT)
docker compose up -d --build    # migrate (one-shot: aplica migrations e sai) + app + PostgreSQL + LocalStack (filas wager-transactions*.fifo, tópico SNS wagering-events e fila de teste criados no init)
API=$(docker compose port app 3000)   # a API publica porta efêmera (cada réplica tem a sua)
curl http://$API/health/live
curl http://$API/health/ready   # 200 só com PostgreSQL e SQS alcançáveis, senão 503
```

Migrations (MikroORM, versionadas e reversíveis, em `src/infrastructure/database/migrations`):

```bash
bun run migration:up
bun run migration:down          # reverte a última; `bun run migration:down all` reverte tudo
bun run migration:create <nome>
```

Com Compose, as migrations rodam no serviço `migrate` (one-shot, `docker-compose.yml`); o `app` só sobe depois que ele termina com sucesso, então réplicas nunca disputam a criação do schema.

Testes (integração contra containers reais, sem mocks):

```bash
bun run typecheck
bun run test:unit         # src/**/*.test.ts (inclui a checagem de camadas) e test/load/**/*.test.ts, sem containers
bun run test:int          # test/integration/: postgres + localstack (compose.test.yml), derruba com down -v mesmo em falha
bun run test:concurrency  # test/concurrency/: mesmo stack, suíte de concorrência
bun run test               # = test:unit && test:int && test:concurrency
bun run test:load         # teste de carga (stack próprio, manual, não roda na CI): ver "Teste de carga" abaixo
# stacks paralelas: COMPOSE_PROJECT_NAME=x POSTGRES_PORT=15445 LOCALSTACK_PORT=14579 bun run test:int
```

Sem containers, os testes de integração falham logo com uma mensagem pedindo `bun run test:int`. O CI (`.github/workflows/ci.yml`) roda typecheck, `test:unit`, `test:int` e `test:concurrency` a cada push.

Configuração inválida (`ROLE` desconhecido, `DATABASE_URL` que não é postgres, porta ou nome de fila FIFO malformados) faz o processo sair com código não-zero no boot, listando todos os problemas.

### Configuração (variáveis de ambiente)

Lidas em `src/config.ts`; os padrões servem ao desenvolvimento local.

| Variável | Padrão | Papel |
|---|---|---|
| `ROLE` | `api` | Papel do processo: `api`, `consumer`, `outbox` ou `pending-worker`. É o único seletor de módulo: não há interruptor separado para consumir SQS. |
| `PORT` | `3000` | Porta pública; só o papel `api` a liga. |
| `OPS_PORT` | `3001` | Porta de health e métricas dos papéis de worker. |
| `DATABASE_URL` | `postgres://app:app@localhost:$POSTGRES_PORT/wagering` | `postgres://` ou `postgresql://`. Erros não ecoam a URL (ela pode carregar credenciais). |
| `AWS_REGION` | `us-east-1` | Região do SQS. |
| `SQS_ENDPOINT` | `http://localhost:$LOCALSTACK_PORT` | `http://` ou `https://`; LocalStack em desenvolvimento. |
| `SQS_QUEUE_NAME` | `wager-transactions.fifo` | Nome da fila FIFO de transações (consumida pelo papel `consumer`). |
| `SQS_DLQ_NAME` | `wager-transactions-dlq.fifo` | Nome da DLQ FIFO da fila de transações. |
| `SQS_EVENTS_QUEUE_NAME` | `wallet-events.fifo` | Nome da fila FIFO de eventos de wallet. |
| `SQS_MAX_ATTEMPTS` | `5` | Tentativas de uma mensagem com falha transitória ou não classificada antes de ir para a DLQ. |
| `READY_TIMEOUT_MS` | `3000` | Orçamento de cada checagem de dependência em `GET /health/ready`. |
| `OUTBOX_POLL_MS` | `1000` | Intervalo de publicação do outbox (papel `outbox`). |
| `PENDING_REFERENCE_POLL_MS` | `500` | Intervalo da varredura de `PENDING_REFERENCE` (papel `pending-worker`; `0` desliga). |
| `PENDING_REFERENCE_BATCH_SIZE` | `50` | Linhas arrendadas e processadas por varredura do `pending-worker`. Inteiro de 1 a 1000. |
| `PENDING_REFERENCE_LEASE_MS` | `30000` | Tempo em que uma varredura reserva as linhas que arrendou; se a instância morrer, outra as retoma depois dele. Inteiro positivo, até 7 dias. |
| `PENDING_REFERENCE_MAX_ATTEMPTS` | `10` | Consultas da referência, feitas pelo worker, que não a encontram antes de `REJECTED` com `REFERENCE_NOT_FOUND`. Inteiro de 1 a 1000. |
| `PENDING_REFERENCE_TTL_MS` | `900000` | TTL (15 min) contado desde que a transação ficou `PENDING_REFERENCE`; o que vier primeiro com o limite de tentativas expira a transação. |
| `PENDING_REFERENCE_BACKOFF_BASE_MS` | `1000` | Atraso da primeira consulta após a submissão; cada atraso seguinte é multiplicado pelo fator. |
| `PENDING_REFERENCE_BACKOFF_FACTOR` | `2` | Fator do backoff exponencial (inteiro de 1 a 10; `1` mantém o atraso constante). |
| `PENDING_REFERENCE_BACKOFF_CAP_MS` | `60000` | Teto de cada atraso do backoff. |

**Filas por nome, não por URL.** As variáveis `SQS_*_NAME` recebem nomes de fila, validados como FIFO (`*.fifo`). A URL de cada fila não é configurada: o processo a resolve a partir do nome com `GetQueueUrl` sobre o `SQS_ENDPOINT`, na hora do uso (consumidor, publicação do outbox e a checagem da fila principal em `/health/ready`). Assim o mesmo ambiente sobe com LocalStack ou SQS real trocando só o endpoint, e a URL nunca fica desatualizada em relação ao nome. Trade-off: cada uso resolve a URL de novo (uma chamada extra ao SQS por operação; em `/health/ready`, dentro do `READY_TIMEOUT_MS`).

### Papéis (`ROLE`)

Um único código; o papel escolhido por `ROLE` define qual módulo sobe (ADR 0003). Todo papel expõe `GET /health/live`, `GET /health/ready` e `GET /metrics`.

| `ROLE` | Função | Porta de health e métricas | Porta no host |
|---|---|---|---|
| `api` | API HTTP pública (wallets, transações, consultas, reconciliação) | `PORT` (3000) | efêmera: `docker compose port app 3000` |
| `consumer` | Consome `wager-transactions.fifo` | `OPS_PORT` (3001) | nenhuma |
| `outbox` | Publica os eventos do outbox | `OPS_PORT` (3001) | nenhuma |
| `pending-worker` | Reprocessa transações `PENDING_REFERENCE` | `OPS_PORT` (3001) | nenhuma |

Nenhum papel fixa porta no host: a API publica uma porta efêmera por réplica e papéis de worker não publicam porta alguma (só `OPS_PORT` interna), então réplicas não colidem. Escala de qualquer papel:

```bash
docker compose up -d --wait --scale app=3 --scale consumer=3 --scale outbox=3 --scale pending-worker=3
```

Comandos úteis de processo único (fora do Compose):

```bash
ROLE=consumer OPS_PORT=3001 bun run start   # worker; PORT é ignorada
ROLE=api PORT=3000 bun run start            # API HTTP
```

**Helper multi-processo dos testes** (`test/processes.ts`): `spawnRole(role, cfg)` sobe um processo `bun` real do papel e só retorna quando `GET /health/ready` responde 200; `spawnRoles(role, n, cfg)` faz o mesmo para N réplicas, com portas distintas garantidas dentro do processo de teste. `handle.stop('SIGTERM')` encerra limpo (esperado: saída 0 ou sinal SIGTERM) e `handle.stop('SIGKILL')` simula crash. `stopAll()` encerra o que restar, em `afterEach`:

```ts
const replicas = await spawnRoles('consumer', 3, testConfig());
await replicas[0]!.stop('SIGKILL');   // crash de uma réplica
await stopAll();                      // afterEach
```

Smoke test do helper: `test/integration/processes.int.test.ts` (3 processos chegam a `ready` e encerram com `SIGTERM`).

**Regra dos testes de integração:** o ledger é append-only e não pode ser truncado, então os testes **não dependem de banco limpo** nem de ordem. Cada teste cria seus próprios dados com IDs únicos (`createTestWallet` em `test/harness.ts`) e toda asserção filtra pelos próprios IDs — nunca contar linhas globais. Testes que precisam de um schema próprio (ex.: `migrations.int.test.ts`) criam e removem um database descartável.

### Teste de carga (`bun run test:load`)

Diferencial opcional (issue #7). Um experimento manual e reproduzível: sobe um stack próprio (Postgres e LocalStack em um projeto Compose separado, nas portas `POSTGRES_PORT` e `LOCALSTACK_PORT`, padrão `25432` e `24566`, derrubado com `down -v` ao fim), inicia cada papel como processo real em réplicas, executa os cenários em sequência e grava um relatório em markdown. Não há meta de RPS nem limite de latência: o veredito depende só das invariantes.

```bash
bun run test:load                                  # execução completa (~12 min com os padrões)
bun run test:load -- --smoke                       # poucos segundos por cenário; também roda em test:int
bun run test:load -- --replicas-api=2 --rate=300   # parâmetros sobrescrevem os padrões
```

| Parâmetro | Padrão | Significado |
|---|---|---|
| `--replicas-api`, `--replicas-consumer`, `--replicas-outbox`, `--replicas-pending` | `3` | réplicas de cada papel |
| `--warmup` | `30` | segundos de aquecimento **de cada cenário**, descartados das medições (o aquecimento não acontece só uma vez no início do run: cada cenário começa com o seu) |
| `--duration` | `120` | segundos medidos por cenário |
| `--rate` | `200` | operações/s alvo nos cenários HTTP (`distributed`, `hot`, `mixed`) |
| `--sqs-rate` | `50` | mensagens/s alvo no cenário `sqs` |
| `--wallets` | `200` | wallets por cenário (`hot` usa uma só) |
| `--seed` | `wagering-load-1` | semente dos ids externos, Idempotency Keys e escolhas |
| `--scenarios` | todos | subconjunto de `distributed,hot,mixed,sqs` |
| `--drain-timeout` | `60` | segundos para outbox e SQS terminarem depois da carga |
| `--reconciliation-sample` | `20` | wallets reconciliadas ao fim |
| `--report-dir` | `reports/load` | pasta onde é criada `<data-hora>/report.md` |
| `--smoke` | | perfil curto: 1 réplica por papel, 3s por cenário, 10 wallets |

Os cenários:

- `distributed`: BET e WIN espalhados por muitas wallets (sem disputa por lock).
- `hot`: as mesmas operações, todas na mesma wallet: o custo do lock pessimista no pior caso (ADR 0001).
- `mixed`: BET, WIN, LOSS, REFUND e ROLLBACK, com replays, conflitos de Idempotency Key (409), reversões enviadas antes da referência (`PENDING_REFERENCE`) e BETs sem saldo de propósito (422).
- `sqs`: mensagens `WagerTransactionRequested` na fila `wager-transactions.fifo`; mede o tempo até a transação ficar terminal, a profundidade da fila e a DLQ.

Cada cenário mede throughput, latências p50/p95/p99 por tipo de operação, classes de resultado (sucesso, rejeição de negócio, 409, 503, 500, erro de rede, inesperado), deltas de `/metrics` somados entre todas as réplicas de todos os papéis (conflitos de lock, duplicatas, erros), lag da outbox (máximo e ao fim da carga), tempo de drenagem da outbox, e atividade do Postgres. O tempo de espera por lock não é medido: o Spec 6 expõe só o contador de conflitos, sem histograma nem timer de espera, então o relatório traz conflitos e conexões esperando por lock. Ao fim, consultas SQL conferem as invariantes nas wallets do próprio run: saldo igual ao ledger, nenhum lançamento duplicado por transação, nenhum saldo negativo, outbox drenada, eventos presentes (cada transação `PROCESSED` tem seu `WagerTransactionProcessed`, cada `REJECTED` tem seu `WagerTransactionRejected`, e cada `PROCESSED` que moveu dinheiro tem um `WalletBalanceChanged`; `FAILED` não gera evento hoje e não é exigido), nenhuma transação em aberto, uma transação por Idempotency Key, e uma reconciliação amostrada consistente. Mensagens SQS precisam ter chegado a estado terminal. As invariantes das histórias 18 a 21 do issue #7 são as de saldo/ledger, duplicatas e saldo negativo (18 e 19), outbox e eventos (20) e reconciliação (21); as demais são extras. A verificação de respostas inesperadas (400/404) é informativa: aparece no relatório, mas não altera o código de saída.

O processo sai com `0` se todas as invariantes valerem e com `1` se alguma falhar, independentemente dos números de desempenho. Os ids gerados seguem a seed, mas os tempos dependem da máquina.

O relatório fica em `reports/load/<AAAAMMDD-HHMMSS>/report.md` (pasta fora do git) e traz ambiente, parâmetros, metodologia, uma tabela-resumo, detalhes por cenário e a tabela de invariantes. O relatório de referência, com análise escrita à mão, fica em [`docs/load-test/REFERENCE.md`](docs/load-test/REFERENCE.md) e ainda está pendente de uma execução completa.
