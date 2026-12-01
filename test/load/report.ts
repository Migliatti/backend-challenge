import { failingChecks, type Check } from './invariants';
import { OUTCOMES, type Outcome } from './outcome';
import type { LoadOptions, ScenarioName } from './options';
import type { Summary } from './stats';

export interface EnvironmentInfo {
  startedAt: string;
  commit: string;
  os: string;
  cpu: string;
  cores: number;
  memoryGb: number;
  bunVersion: string;
  postgresVersion: string;
  postgresImage: string;
  localstackImage: string;
}

export interface SqsReport {
  sent: number;
  measured: number;
  /** Time from sending a message to observing its transaction in a terminal status. */
  timeToTerminal: Summary | null;
  queueDepthMax: number;
  dlqDepth: number;
  unterminal: number;
}

export interface ScenarioReport {
  name: ScenarioName;
  rate: number;
  warmupS: number;
  durationS: number;
  dispatched: number;
  measuredOps: number;
  completedInWindow: number;
  throughput: number;
  /** Client-side latency from the scheduled time, per operation label. */
  latency: Record<string, Summary | null>;
  outcomes: Record<Outcome, number>;
  statuses: Record<string, number>;
  /** How late the client itself dispatched operations (saturation of the load generator). */
  lateness: Summary | null;
  /** Counter deltas over the measurement window, summed over every replica. */
  server: { deltas: Record<string, number>; meanServerLatencyMs: number | null };
  outbox: {
    /** Largest lag seen by the 1s sampler (age of the oldest unpublished message). */
    maxLagMs: number;
    /** Lag read at the end of the measurement window, while the load has just stopped. */
    endLagMs: number;
    maxPending: number;
    endPending: number;
    drainMs: number | null;
  };
  postgres: { maxActive: number; maxLockWaiters: number };
  sqs?: SqsReport;
}

export interface RunReport {
  options: LoadOptions;
  environment: EnvironmentInfo;
  scenarios: ScenarioReport[];
  checks: Check[];
  finishedAt: string;
}

const DASH = '—';
const num = (n: number, digits = 1) => (Number.isInteger(n) ? String(n) : n.toFixed(digits));
const ms = (s: Summary | null, field: keyof Summary) => (s ? num(s[field]) : DASH);
const TITLES: Record<ScenarioName, string> = {
  distributed: 'Wallets distribuídas',
  hot: 'Hot wallet',
  mixed: 'Misto e realista',
  sqs: 'Fila SQS',
};

function latencyRows(latency: Record<string, Summary | null>): string[] {
  const rows = ['| Operação | n | p50 | p95 | p99 | max |', '|---|---:|---:|---:|---:|---:|'];
  for (const [label, s] of Object.entries(latency)) {
    rows.push(`| ${label} | ${s ? s.count : 0} | ${ms(s, 'p50')} | ${ms(s, 'p95')} | ${ms(s, 'p99')} | ${ms(s, 'max')} |`);
  }
  return rows;
}

function scenarioSection(s: ScenarioReport): string[] {
  const lines: string[] = [
    `### ${TITLES[s.name]} (\`${s.name}\`)`,
    '',
    `Taxa alvo ${s.rate} ops/s, aquecimento ${s.warmupS}s (descartado), medição ${s.durationS}s. ` +
      `Throughput ${num(s.throughput)} ops/s, ${s.completedInWindow} concluídas na janela de ${s.measuredOps} agendadas.`,
    '',
    '**Latência (do horário agendado), em ms**',
    '',
    ...latencyRows(s.latency),
    '',
    '**Resultados por classe**',
    '',
    '| Classe | n |',
    '|---|---:|',
    ...OUTCOMES.map((o) => `| ${o} | ${s.outcomes[o]} |`),
    '',
    `Status HTTP: ${Object.entries(s.statuses).map(([k, v]) => `${k} × ${v}`).join(', ') || DASH}.`,
    '',
    '**Servidor (Δ no período, somado entre réplicas)**',
    '',
    ...Object.entries(s.server.deltas).map(([k, v]) => `- ${k}: ${v}`),
    `- latência média de processamento no servidor: ${s.server.meanServerLatencyMs === null ? DASH : `${num(s.server.meanServerLatencyMs)} ms`}`,
    '',
    `Outbox: lag máximo ${s.outbox.maxLagMs} ms, lag ao fim da carga ${s.outbox.endLagMs} ms, ` +
      `pendentes máximos ${s.outbox.maxPending}, pendentes ao fim ${s.outbox.endPending}, ` +
      `tempo para drenar ${s.outbox.drainMs === null ? 'excedeu o prazo' : `${Math.round(s.outbox.drainMs)} ms`}.`,
    '',
    `Postgres (amostrado a cada 1s): conexões ativas máximas ${s.postgres.maxActive}, ` +
      `conexões esperando por lock máximas ${s.postgres.maxLockWaiters} (tempo de espera não disponível: ver Metodologia).`,
    '',
    `Atraso de despacho do cliente (p99): ${ms(s.lateness, 'p99')} ms.`,
  ];
  if (s.sqs) {
    const q = s.sqs;
    lines.push(
      '',
      '**Mensagens SQS**',
      '',
      `Enviadas ${q.sent} (medidas ${q.measured}). Tempo até terminal (ms): p50 ${ms(q.timeToTerminal, 'p50')}, ` +
        `p95 ${ms(q.timeToTerminal, 'p95')}, p99 ${ms(q.timeToTerminal, 'p99')}, max ${ms(q.timeToTerminal, 'max')}. ` +
        `Profundidade máxima da fila ${q.queueDepthMax}, DLQ ao fim ${q.dlqDepth}, sem estado terminal ${q.unterminal}.`,
    );
  }
  return lines;
}

function checkResult(c: Check): string {
  if (c.passed) return 'OK';
  return c.informational ? 'INFORMATIVA (não reprova)' : 'FALHOU';
}

/** Markdown report of one run (in Portuguese, like the README). Pure: all data comes in `r`. */
export function renderReport(r: RunReport): string {
  const e = r.environment;
  const o = r.options;
  const failed = failingChecks(r.checks);
  const informational = r.checks.filter((c) => !c.passed && c.informational);
  const verdict = failed.length === 0 ? 'APROVADO' : 'REPROVADO';
  const replicas = Object.entries(o.replicas).map(([role, n]) => `${role}=${n}`).join(', ');

  const summary = [
    '| Cenário | Taxa alvo | Throughput (ops/s) | Medidas | Business | Conflict | 503 | 500 | Rede | Inesperado |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...r.scenarios.map((s) => {
      const measured = s.measuredOps;
      return `| ${s.name} | ${s.rate} | ${num(s.throughput)} | ${measured} | ${s.outcomes.business} | ${s.outcomes.conflict} | ` +
        `${s.outcomes.transient} | ${s.outcomes.server} | ${s.outcomes.network} | ${s.outcomes.unexpected} |`;
    }),
  ];

  return [
    '# Teste de carga',
    '',
    `**Veredito: ${verdict}** (${r.checks.length - failed.length} de ${r.checks.length} verificações sem falha` +
      `${informational.length > 0 ? `; ${informational.length} informativa(s) fora do veredito` : ''}). ` +
      'Não há limite de desempenho: o veredito depende só das invariantes financeiras e da completude do trabalho.',
    '',
    `Gerado em ${r.finishedAt} a partir de ${e.commit}. Início: ${e.startedAt}.`,
    '',
    '## Ambiente',
    '',
    `- CPU: ${e.cpu}, ${e.cores} núcleos, ${num(e.memoryGb)} GB de memória`,
    `- Sistema operacional: ${e.os}`,
    `- Bun ${e.bunVersion}, ${e.postgresVersion} (imagem \`${e.postgresImage}\`), LocalStack \`${e.localstackImage}\``,
    `- Réplicas: ${replicas}`,
    '',
    '## Parâmetros',
    '',
    `- Seed: \`${o.seed}\`${o.smoke ? ' (perfil --smoke)' : ''}`,
    `- Cenários: ${o.scenarios.join(', ')}`,
    `- Aquecimento ${o.warmupMs / 1000}s, duração ${o.durationMs / 1000}s por cenário`,
    `- Taxa HTTP ${o.rate} ops/s, taxa SQS ${o.sqsRate} msg/s, ${o.wallets} wallets por cenário`,
    `- Prazo de drenagem ${o.drainTimeoutMs / 1000}s, reconciliação amostrada em ${o.reconciliationSample} wallets`,
    '',
    '## Metodologia',
    '',
    '- Carga em taxa aberta: cada operação tem horário agendado (`início + i / taxa`) e é disparada nele, sem esperar a anterior. A latência é medida desde o horário agendado, então filas no cliente entram no número.',
    '- Aquecimento de cada cenário descartado: nenhuma amostra de latência ou delta de métrica dele entra no resultado.',
    '- Latências: amostras exatas guardadas no cliente, percentil pelo método do posto mais próximo (nearest-rank).',
    '- Métricas do servidor: `GET /metrics` de todas as réplicas de todos os papéis (api, consumer, outbox, pending-worker), lido no início e no fim da janela de medição. Contadores são somados entre réplicas; o delta é a diferença entre as duas leituras somadas.',
    '- Esperas por lock: o Spec 6 expõe só o contador `wager_lock_conflicts_total`, sem histograma nem timer de espera por lock. Este relatório traz, portanto, somente conflitos (delta do contador) e conexões esperando por lock do Postgres (`pg_stat_activity`, `wait_event_type = Lock`, a cada 1s). O tempo de espera por lock não é medido.',
    '- Outbox: lag máximo e pendentes máximos vêm do gauge de `/metrics` a cada 1s, lido de uma réplica (os gauges descrevem o banco inteiro, somá-los contaria a mesma fila várias vezes). Lag ao fim da carga é o gauge lido no fim da janela de medição. O tempo de drenagem começa quando a carga termina.',
    '- Postgres: conexões ativas e conexões esperando por lock de `pg_stat_activity` a cada 1s.',
    '- Invariantes: consultas SQL ao fim, restritas às wallets criadas por este run, e reconciliação via API em uma amostra. A coluna "Histórias" aponta as verificações que cobrem as histórias 18 a 21 do issue #7; as demais são extras. "Informativa" não reprova o run.',
    '- Seed: ids externos, Idempotency Keys, valores e escolhas são derivados da seed, então duas execuções com a mesma seed enviam as mesmas requisições. O tempo de cada uma depende da máquina.',
    '',
    '## Resumo',
    '',
    ...summary,
    '',
    '## Cenários',
    '',
    ...r.scenarios.flatMap((s) => [...scenarioSection(s), '']),
    '## Invariantes',
    '',
    '| Verificação | Histórias | Resultado | Detalhe |',
    '|---|---|---|---|',
    ...r.checks.map((c) => `| ${c.title} | ${c.stories.length > 0 ? c.stories.join(', ') : 'extra'} | ${checkResult(c)} | ${c.detail} |`),
    '',
    '## Limitações',
    '',
    '- Cliente, API, workers, Postgres e LocalStack rodam na mesma máquina, disputando CPU. O atraso de despacho mostra quando o próprio gerador saturou.',
    '- O tempo de espera por lock não está disponível: o Spec 6 não expõe histograma nem timer para isso. Só conflitos (contador) e conexões esperando por lock são reportados.',
    '- LocalStack não reproduz a latência de um SQS real; os tempos de fila são de referência local.',
    '- Os números dependem da máquina e da execução; a seed reproduz o pedido, não o tempo.',
    '',
  ].join('\n');
}
