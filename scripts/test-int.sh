#!/usr/bin/env bash
# Starts postgres + localstack, runs the integration suite in test/, and always
# tears the stack down (down -v), even when tests fail.
# Honours COMPOSE_PROJECT_NAME, POSTGRES_PORT and LOCALSTACK_PORT so several
# stacks can run side by side. Extra args are passed to `bun test`.
set -uo pipefail

export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-wagering-test}"
export POSTGRES_PORT="${POSTGRES_PORT:-15432}"
export LOCALSTACK_PORT="${LOCALSTACK_PORT:-14566}"

cleanup() { docker compose down -v --remove-orphans >/dev/null 2>&1; }
trap cleanup EXIT

docker compose up -d --wait postgres localstack || exit 1
bun test ./test "$@"
