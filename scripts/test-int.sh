#!/usr/bin/env bash
# Usage: bash scripts/test-int.sh <test-path> [extra bun test args]
#
# Starts the test stack (postgres from compose.test.yml, localstack from
# docker-compose.yml), runs `bun test <test-path>`, and always tears both down
# (down -v), even when tests fail. Honours COMPOSE_PROJECT_NAME, POSTGRES_PORT
# and LOCALSTACK_PORT so several stacks can run side by side.
set -uo pipefail

TEST_PATH="${1:?usage: scripts/test-int.sh <test-path> [bun test args]}"
shift

export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-wagering-test}"
export POSTGRES_PORT="${POSTGRES_PORT:-15432}"
export LOCALSTACK_PORT="${LOCALSTACK_PORT:-14566}"

cleanup() {
  docker compose -f compose.test.yml down -v --remove-orphans >/dev/null 2>&1
  docker compose -f docker-compose.yml down -v --remove-orphans >/dev/null 2>&1
}
trap cleanup EXIT

docker compose -f compose.test.yml up -d --wait postgres || exit 1
docker compose -f docker-compose.yml up -d --wait localstack || exit 1
bun test "$TEST_PATH" "$@"
