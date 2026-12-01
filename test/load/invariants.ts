/**
 * Facts gathered by the runner after the load stops and the outbox and SQS have drained
 * (see run.ts). Every count is over the wallets and transactions created by this run.
 */
export interface InvariantFacts {
  completedOperations: number;
  /** Wallets whose stored balance differs from the balance rebuilt from the ledger. */
  ledgerDriftWallets: number;
  /** (wallet, transaction) pairs with more than one ledger entry. */
  duplicateLedgerEntries: number;
  negativeBalanceWallets: number;
  unpublishedOutboxMessages: number;
  /** PROCESSED, REJECTED or FAILED transactions with no outbox row for them. */
  terminalWithoutOutboxEvent: number;
  /** PENDING or PENDING_REFERENCE transactions still open after the drain. */
  openTransactions: number;
  /** Idempotency keys that resolved to more than one transaction id. */
  divergentIdempotencyKeys: number;
  /** Responses the generator should never provoke (400, 404). */
  unexpectedResponses: number;
  reconciliation: { checked: number; divergent: number; failed: number };
  sqs: { sent: number; unterminal: number };
}

/** One verifiable statement about the run. The verdict is non-zero exit if any fails. */
export interface Check {
  id: string;
  title: string;
  passed: boolean;
  detail: string;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The run's pass/fail. Performance numbers never enter here: there is no RPS or latency
 * threshold, only financial correctness and the completeness of the work.
 */
export function evaluateInvariants(f: InvariantFacts): Check[] {
  const check = (id: string, title: string, failures: number, failDetail: string, passDetail: string): Check => ({
    id,
    title,
    passed: failures === 0,
    detail: failures === 0 ? passDetail : failDetail,
  });
  const sqsRan = f.sqs.sent > 0;

  return [
    {
      id: 'execution',
      title: 'Operações concluídas',
      passed: f.completedOperations > 0,
      detail: `${f.completedOperations} operações concluídas`,
    },
    check('ledger', 'Saldo da wallet = saldo reconstruído pelo ledger', f.ledgerDriftWallets,
      `${plural(f.ledgerDriftWallets, 'wallet divergente', 'wallets divergentes')}`,
      'todas as wallets do run conferem'),
    check('duplicate-entries', 'Nenhum Ledger Entry duplicado por transação', f.duplicateLedgerEntries,
      `${plural(f.duplicateLedgerEntries, 'transação com mais de um lançamento', 'transações com mais de um lançamento')}`,
      'nenhum lançamento duplicado'),
    check('negative', 'Nenhum saldo negativo', f.negativeBalanceWallets,
      `${plural(f.negativeBalanceWallets, 'wallet com saldo negativo', 'wallets com saldo negativo')}`,
      'nenhum saldo negativo'),
    check('outbox-drained', 'Outbox drenada depois da carga', f.unpublishedOutboxMessages,
      `${plural(f.unpublishedOutboxMessages, 'mensagem não publicada', 'mensagens não publicadas')} no prazo`,
      'todas as mensagens publicadas'),
    check('events', 'Toda transação terminal tem evento no outbox', f.terminalWithoutOutboxEvent,
      `${plural(f.terminalWithoutOutboxEvent, 'transação terminal sem evento', 'transações terminais sem evento')}`,
      'todos os eventos presentes'),
    check('open-transactions', 'Nenhuma transação PENDING ou PENDING_REFERENCE ao fim', f.openTransactions,
      `${plural(f.openTransactions, 'transação em aberto', 'transações em aberto')}`,
      'nenhuma transação em aberto'),
    check('idempotency', 'Cada Idempotency-Key resolve a uma única transação', f.divergentIdempotencyKeys,
      `${plural(f.divergentIdempotencyKeys, 'chave com mais de uma transação', 'chaves com mais de uma transação')}`,
      'uma transação por chave'),
    check('responses', 'Nenhuma resposta inesperada (400/404) a requisição válida', f.unexpectedResponses,
      `${plural(f.unexpectedResponses, 'resposta inesperada', 'respostas inesperadas')}`,
      'nenhuma resposta inesperada'),
    {
      id: 'reconciliation',
      title: 'Reconciliação amostrada consistente',
      passed: f.reconciliation.divergent === 0 && f.reconciliation.failed === 0,
      detail: f.reconciliation.checked === 0
        ? 'nenhuma wallet amostrada'
        : f.reconciliation.divergent + f.reconciliation.failed === 0
          ? `${f.reconciliation.checked} wallets consistentes`
          : `${f.reconciliation.divergent} divergentes, ${f.reconciliation.failed} com falha de requisição (de ${f.reconciliation.checked})`,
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
    },
  ];
}
