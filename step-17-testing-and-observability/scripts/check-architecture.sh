#!/usr/bin/env bash
set -euo pipefail

# Lexical guard only: this cannot catch runtime data flow, SQL semantics,
# authorization bugs, secrets already present in external systems, or model behaviour.

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
src="$root/src"
failed=0

for required in "$root/ARCHITECTURE.md" "$root/OBSERVABILITY.md" "$src/observability.ts" "$root/evals/prompts.json"; do
  if [[ ! -f "$required" ]]; then
    echo "FAIL architecture prerequisites: missing $required"
    failed=1
  fi
done

if rg -n 'from ["'"']pg["'"']|require\(["'"']pg["'"']\)' "$src/server.ts" "$src/index.ts" "$root/widgets"; then
  echo "FAIL rule 1: tools, transport and widgets may not import pg directly; use database helpers"
  failed=1
fi

if rg -n --glob '*.ts' 'console\.(log|warn|error)\([^)]*(authorization|token|secret|password|DATABASE_URL|connectionString)' "$src"; then
  echo "FAIL rule 4/5: possible secret-bearing log outside the observability contract"
  failed=1
fi

if [[ "$failed" -ne 0 ]]; then
  exit 1
fi
echo "PASS architecture checks: required boundaries and observability guard are present"
