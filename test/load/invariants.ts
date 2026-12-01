/**
 * Facts gathered by the runner after the load stops and the outbox and SQS have drained
 * (see invariant-queries.ts). Every count is over the wallets and transactions created by this run.
 */
export interface InvariantFacts {
  completedOperations: number;
  /** Wallets whose stored balance differs from the balance rebuilt from the ledger. */
  ledgerDriftWallets: number;
  /** (wallet, transaction) pairs with more than one ledger entry. */
  duplicateLedgerEntries: number;
  negativeBalanceWallets: number;
  unpublishedOutboxMessages: number;
  /**
   * PROCESSED or REJECTED transactions without their own outbox event (WagerTransactionProcessed
   * or WagerTransactionRejected, aggregate = the transaction). FAILED emits none today: see
   * `expectedEventType`.
   */
  terminalWithoutOutboxEvent: number;
  /** PROCESSED transactions that moved money but have no WalletBalanceChanged event for them. */
  processedWithoutBalanceEvent: number;
  /** PENDING or PENDING_REFERENCE transactions still open after the drain. */
  openTransactions: number;
  /** Idempotency keys that resolved to more than one transaction id. */
  divergentIdempotencyKeys: number;
  /** Responses the generator should never provoke (400, 404). Informational: see `Check.informational`. */
  unexpectedResponses: number;
  reconciliation: { checked: number; divergent: number; failed: number };
  sqs: { sent: number; unterminal: number };
}

/** One verifiable statement about the run. */
export interface Check {
  id: string;
  title: string;
  passed: boolean;
  detail: string;
  /** Stories of issue #7 this check verifies (18 to 21). Empty for checks added beyond them. */
  stories: readonly number[];
  /** Reported in the report but never fails the run, even when it does not pass. */
  informational: boolean;
}

/** The checks that decide the run's exit code: every failed check that is not informational. */
export function failingChecks(checks: readonly Check[]): Check[] {
  return checks.filter((c) => !c.passed && !c.informational);
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

interface CheckSpec {
  id: string;
  title: string;
  stories: readonly number[];
  failures: number;
  failDetail: string;
  passDetail: string;
  informational?: boolean;
}

function check(spec: CheckSpec): Check {
  const passed = spec.failures === 0;
  return {
    id: spec.id,
    title: spec.title,
    passed,
    detail: passed ? spec.passDetail : spec.failDetail,
    stories: spec.stories,
    informational: spec.informational ?? false,
  };
}

/**
 * The run's checks. Performance numbers never enter here: there is no RPS or latency threshold,
 * only financial correctness and the completeness of the work. `failingChecks` picks the ones
 * that fail the run.
 */
export function evaluateInvariants(f: InvariantFacts): Check[] {
  const sqsRan = f.sqs.sent > 0;
  const eventFailures = f.terminalWithoutOutboxEvent + f.processedWithoutBalanceEvent;
  const eventDetail = [
    f.terminalWithoutOutboxEvent > 0
      ? plural(f.terminalWithoutOutboxEvent, 'transação terminal sem evento', 'transações terminais sem evento')
      : '',
    f.processedWithoutBalanceEvent > 0
      ? plural(f.processedWithoutBalanceEvent, 'transação processada sem evento de saldo', 'transações processadas sem evento de saldo')
      : '',
  ].filter(Boolean).join('; ');

  return [
    {
      id: 'execution',
      title: 'Operações concluídas',
      passed: f.completedOperations > 0,
      detail: `${f.completedOperations} operações concluídas`,
      stories: [],
      informational: false,
    },
    check({
      id: 'ledger',
      title: 'Saldo da wallet = saldo reconstruído pelo ledger',
      stories: [18],
      failures: f.ledgerDriftWallets,
      failDetail: plural(f.ledgerDriftWallets, 'wallet divergente', 'wallets divergentes'),
      passDetail: 'todas as wallets do run conferem',
    }),
    check({
      id: 'duplicate-entries',
      title: 'Nenhum Ledger Entry duplicado por transação',
      stories: [19],
      failures: f.duplicateLedgerEntries,
      failDetail: plural(f.duplicateLedgerEntries, 'transação com mais de um lançamento', 'transações com mais de um lançamento'),
      passDetail: 'nenhum lançamento duplicado',
    }),
    check({
      id: 'negative',
      title: 'Nenhum saldo negativo',
      stories: [19],
      failures: f.negativeBalanceWallets,
      failDetail: plural(f.negativeBalanceWallets, 'wallet com saldo negativo', 'wallets com saldo negativo'),
      passDetail: 'nenhum saldo negativo',
    }),
    check({
      id: 'outbox-drained',
      title: 'Outbox drenada depois da carga',
      stories: [20],
      failures: f.unpublishedOutboxMessages,
      failDetail: `${plural(f.unpublishedOutboxMessages, 'mensagem não publicada', 'mensagens não publicadas')} no prazo`,
      passDetail: 'todas as mensagens publicadas',
    }),
    check({
      id: 'events',
      title: 'Toda transação terminal tem seus eventos no outbox',
      stories: [20],
      failures: eventFailures,
      failDetail: eventDetail,
      passDetail: 'todos os eventos presentes',
    }),
    check({
      id: 'open-transactions',
      title: 'Nenhuma transação PENDING ou PENDING_REFERENCE ao fim',
      stories: [],
      failures: f.openTransactions,
      failDetail: plural(f.openTransactions, 'transação em aberto', 'transações em aberto'),
      passDetail: 'nenhuma transação em aberto',
    }),
    check({
      id: 'idempotency',
      title: 'Cada Idempotency-Key resolve a uma única transação',
      stories: [],
      failures: f.divergentIdempotencyKeys,
      failDetail: plural(f.divergentIdempotencyKeys, 'chave com mais de uma transação', 'chaves com mais de uma transação'),
      passDetail: 'uma transação por chave',
    }),
    check({
      id: 'responses',
      title: 'Nenhuma resposta inesperada (400/404) a requisição válida',
      stories: [],
      failures: f.unexpectedResponses,
      failDetail: plural(f.unexpectedResponses, 'resposta inesperada', 'respostas inesperadas'),
      passDetail: 'nenhuma resposta inesperada',
      informational: true,
    }),
    {
      id: 'reconciliation',
      title: 'Reconciliação amostrada consistente',
      passed: f.reconciliation.divergent === 0 && f.reconciliation.failed === 0,
      detail: f.reconciliation.checked === 0
        ? 'nenhuma wallet amostrada'
        : f.reconciliation.divergent + f.reconciliation.failed === 0
          ? `${f.reconciliation.checked} wallets consistentes`
          : `${f.reconciliation.divergent} divergentes, ${f.reconciliation.failed} com falha de requisição (de ${f.reconciliation.checked})`,
      stories: [21],
      informational: false,
    },
    {
      id: 'sqs',
      title: 'Toda mensagem SQS chegou a estado terminal',
      passed: f.sqs.unterminal === 0,
      detail: !sqsRan
        ? 'cenário sqs não executado'
        : f.sqs.unterminal === 0
          ? `${f.sqs.sent} mensagens terminais`
          : `${f.sqs.unterminal} de ${f.sqs.sent} mensagens sem estado terminal`,
      stories: [],
      informational: false,
    },
  ];
}
