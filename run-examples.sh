#!/usr/bin/env bash

# Run every scenario in examples/ and stop on the first failure.
# Usage: bash run-examples.sh
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

RUNNER="node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts"
passed=0

for yaml in examples/*.yaml; do
    # Skip files that aren't top-level scenarios (e.g. secrets.example.yaml).
    if ! grep -qm1 '^scenario:' "$yaml"; then
        printf 'SKIP  %s  (not a scenario)\n\n' "$yaml"
        continue
    fi

    printf 'RUN   %s\n' "$yaml"
    if $RUNNER "$yaml"; then
        printf 'PASS  %s\n\n' "$yaml"
        passed=$((passed + 1))
    else
        printf 'FAIL  %s\n' "$yaml"
        exit 1
    fi
done

printf 'All %d scenario(s) passed.\n' "$passed"
