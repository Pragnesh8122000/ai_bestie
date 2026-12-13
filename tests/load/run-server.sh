#!/usr/bin/env bash
# Start the PRODUCTION BUILD of the API in load-test mode against local mocks.
#   tests/load/run-server.sh [KEY=VALUE ...]   (extra vars override .env.loadtest)
# Requires: npm run build -w server; tests/load/mongo.sh start; mocks running.
# `env -i` starts from an empty environment, so real provider keys from the
# developer's shell are never inherited; config skips dotenv when LOAD_TEST=1.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ENV_FILE="$ROOT/tests/load/.env.loadtest"
mapfile_vars=()
while IFS= read -r line; do
  [[ -z "$line" || "$line" == \#* ]] && continue
  mapfile_vars+=("$line")
done < "$ENV_FILE"
exec env -i PATH="$PATH" HOME="$HOME" "${mapfile_vars[@]}" "$@" \
  node "$ROOT/server/dist/loadtest/entry.js"
