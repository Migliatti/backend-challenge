#!/usr/bin/env bash
# Usage: bash scripts/test-load.sh [load options]   (run `bun run test:load -- --help` for the list)
#
# Starts its own stack (postgres + localstack from compose.test.yml) under a separate compose
# project and separate ports, so it never touches the dev stack or the integration stack. Runs
# `bun run test/load/cli.ts` against it, and always tears the stack down (down -v), even on failure.
# Honours COMPOSE_PROJECT_NAME, POSTGRES_PORT and LOCALSTACK_PORT.
set -uo pipefail

export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-wagering-load}"
export POSTGRES_PORT="${POSTGRES_PORT:-25432}"
export LOCALSTACK_PORT="${LOCALSTACK_PORT:-24566}"

cleanup() {
  docker compose -f compose.test.yml down -v --remove-orphans >/dev/null 2>&1
}
trap cleanup EXIT

docker compose -f compose.test.yml up -d --wait postgres localstack || exit 1
bun run test/load/cli.ts "$@"
