#!/usr/bin/env bash

# Run every scenario in examples/ and report results even if some fail.
# Usage: bash run-examples.sh
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

RUNNER="node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts"

# Parallel arrays: files[], statuses[]
files=()
statuses=()

for yaml in examples/*.yaml; do
    # Skip files that aren't top-level scenarios (e.g. secrets.example.yaml).
    if ! grep -qm1 '^scenario:' "$yaml"; then
        printf 'SKIP  %s  (not a scenario)\n\n' "$yaml"
        continue
    fi

    printf 'RUN   %s\n' "$yaml"
    if $RUNNER "$yaml"; then
        printf 'PASS  %s\n\n' "$yaml"
        files+=("$yaml")
        statuses+=("PASS")
    else
        printf 'FAIL  %s\n\n' "$yaml"
        files+=("$yaml")
        statuses+=("FAIL")
    fi
done

# Summary table
printf '\n%-6s  %s\n' "Result" "File"
printf '%-6s  %s\n' "------" "----"
passed=0
failed=0
for i in "${!files[@]}"; do
    printf '%-6s  %s\n' "${statuses[$i]}" "${files[$i]}"
    if [[ "${statuses[$i]}" == "PASS" ]]; then
        passed=$((passed + 1))
    else
        failed=$((failed + 1))
    fi
done
printf '\n%d passed, %d failed.\n' "$passed" "$failed"

[[ $failed -eq 0 ]]
