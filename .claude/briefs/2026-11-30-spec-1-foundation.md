# Brief: Spec 1 — Fundação (gap-close on wagering-processor)

- Spec: GitHub issue Migliatti/backend-challenge#1. Tickets: sub-issues #12, #14, #15, #16, #17, #18 (each has acceptance criteria; [x] = already satisfied by existing code, [ ] = to do).
- Base: existing implementation from branch `wagering-processor` (PR #44). Work is REFACTOR/EXTEND of that code, not greenfield. Don't break existing tests.
- Integration branch: `spec/1-foundation`.
- Done = every unchecked acceptance box in a ticket is satisfied and proven by tests (unit / integration against real Postgres+LocalStack, no mocks for those).
- Issue tracker conventions: docs/agents/issue-tracker.md. Always `--repo Migliatti/backend-challenge`.
