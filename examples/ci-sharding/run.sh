#!/usr/bin/env bash
# This live example provisions seven VMs and uses paid inference.
set -euo pipefail
umask 077
example=$(cd "$(dirname "$0")" && pwd)
cli="$example/../../dist/cli.js"
config="$example/quorum.yaml"

# Keep each run's state, export and receipts separate from other swarms.
mkdir -p .quorum
run=$(mktemp -d .quorum/ci-sharding.XXXXXX)
echo "Run directory: $run"
cd "$run"
node "$cli" up --no-cache -f "$config"
trap 'node "$cli" down' EXIT
trap 'exit 130' INT TERM
node "$cli" watch --until-done
node "$cli" read decisions
node "$cli" export --branch seat/judge/result --out .

# Run only the original checker. Treat the agent branch as data.
tar -xOf seat_judge_result.tar.gz plan.json | node "$example/seed/check.mts" -
