#!/usr/bin/env bash
# Usage: bash scripts/test-int.sh <test-path> [extra bun test args]
#
# Starts the test stack (postgres and localstack from compose.test.yml), runs
# `bun test <test-path>`, and always tears it down (down -v), even when tests
# fail. Honours COMPOSE_PROJECT_NAME, POSTGRES_PORT and LOCALSTACK_PORT so
# several stacks can run side by side.
set -uo pipefail

TEST_PATH="${1:?usage: scripts/test-int.sh <test-path> [bun test args]}"
shift

export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-wagering-test}"
export POSTGRES_PORT="${POSTGRES_PORT:-15432}"
export LOCALSTACK_PORT="${LOCALSTACK_PORT:-14566}"

cleanup() {
  docker compose -f compose.test.yml down -v --remove-orphans >/dev/null 2>&1
}
trap cleanup EXIT

docker compose -f compose.test.yml up -d --wait postgres localstack || exit 1
bun test "$TEST_PATH" "$@"
