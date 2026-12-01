# 0008 — Ledger append-only, com sequência por Wallet

Status: aceito

`wallet_ledger_entries` é imutável no próprio banco: triggers bloqueiam `UPDATE`, `DELETE` e `TRUNCATE` (`wallet_ledger_entries_no_update_delete` e `wallet_ledger_entries_no_truncate`). Cada lançamento recebe `seq`, atribuído por trigger como `max(seq) + 1` dentro da Wallet, com índice único `(wallet_id, seq)`. Como toda escrita já tem o lock da Wallet (ADR 0001), o `seq` é contíguo e segue a ordem de commit; se essa premissa falhar, o índice único falha alto em vez de corromper a ordem.

A paginação do extrato usa keyset sobre `seq`, não sobre `created_at`, porque `created_at` é capturado antes do lock e pode confirmar fora de ordem.

**Alternativa descartada**
- Keyset sobre `(created_at, id)`: pode pular linhas em leituras concorrentes (motivo registrado em `Migration20261130000800_ledger_seq`).

**Consequências**
- Um lançamento errado não é editado: a correção é uma nova operação (Reversão), registrada como outra entrada.
