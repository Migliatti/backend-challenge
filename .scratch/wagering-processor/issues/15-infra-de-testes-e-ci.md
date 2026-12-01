# 15: Infra de testes e CI

**What to build:** A suíte roda com um comando, separa unidade de integração, não depende de ordem nem de banco limpo e roda em CI a cada push. Hoje `bun test` sem containers falha com `ECONNREFUSED`, não há CI, e `migrations.int.test.ts` faz down/up no mesmo banco dos demais testes.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] Scripts `test:unit` (só `src/**/*.test.ts`, sem infra) e `test:int` (sobe `postgres` + `localstack` via compose com `--wait`, roda `test/`, derruba com `down -v` mesmo em falha); `test` roda os dois
- [ ] Sem containers, os testes de integração falham com mensagem clara ("rode `bun run test:int`"), não com `ECONNREFUSED` cru
- [ ] `migrations.int.test.ts` usa um database próprio (criado e removido pelo teste), sem tocar o schema usado pelos outros arquivos
- [ ] Testes de integração não dependem de banco limpo: helper no harness para criar wallet de teste com IDs únicos, e asserções filtram pelos próprios IDs (nada de contar linhas globais). Documentar a regra no README, pois o ledger é append-only e não pode ser truncado
- [ ] Workflow GitHub Actions (`.github/workflows/ci.yml`): instala Bun, `bun install --frozen-lockfile`, typecheck, `test:unit`, `test:int` contra Postgres e LocalStack
- [ ] README atualizado com os comandos de teste
