# Teste de carga: relatório de referência

**Status: pendente.** Este arquivo vai receber o relatório de uma execução completa de `bun run test:load` (com os padrões) e a análise escrita à mão: gargalos, efeito do hot wallet frente ao cenário distribuído, e limitações do experimento (por exemplo, o LocalStack não representa a latência de um SQS real).

Como gerar:

1. `bun run test:load` na raiz do repositório, em uma máquina sem outra carga relevante.
2. Copiar `reports/load/<data-hora>/report.md` para cá. O relatório já traz o commit e o ambiente da execução.
3. Escrever a análise abaixo do relatório.
