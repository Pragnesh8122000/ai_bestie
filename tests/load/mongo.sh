#!/usr/bin/env bash
# Throwaway local MongoDB for load tests: 127.0.0.1:27027, data under tests/load/.data.
#   tests/load/mongo.sh start | stop | wipe
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DATA="$ROOT/tests/load/.data/mongo"
case "${1:-start}" in
  start)
    mkdir -p "$DATA"
    # --fork is unsupported on macOS, so background it ourselves.
    nohup mongod --dbpath "$DATA" --port 27027 --bind_ip 127.0.0.1 \
      --logpath "$ROOT/tests/load/.data/mongod.log" >/dev/null 2>&1 &
    for _ in $(seq 1 50); do
      nc -z 127.0.0.1 27027 2>/dev/null && { echo "mongod running on 127.0.0.1:27027"; exit 0; }
      sleep 0.2
    done
    echo "mongod did not start; see tests/load/.data/mongod.log"; exit 1 ;;
  stop)
    # `mongod --shutdown` is Linux-only; SIGTERM is a clean shutdown everywhere.
    pkill -TERM -f "mongod --dbpath $DATA" 2>/dev/null || true
    for _ in $(seq 1 50); do
      pgrep -f "mongod --dbpath $DATA" >/dev/null || { echo "mongod stopped"; exit 0; }
      sleep 0.2
    done
    echo "mongod still running"; exit 1 ;;
  wipe)
    "$0" stop; rm -rf "$DATA"; echo "data wiped" ;;
  *) echo "usage: $0 start|stop|wipe"; exit 2 ;;
esac
