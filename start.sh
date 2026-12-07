#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

PORT=8787
HOST=127.0.0.1
URL="http://${HOST}:${PORT}"

uv run --python 3.12 uvicorn app.main:app --host "$HOST" --port "$PORT" &
SERVER_PID=$!

cleanup() {
  if kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup INT TERM EXIT

for _ in $(seq 1 30); do
  if curl -fsS "${URL}/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

echo "Sub2API OAuth Helper 已启动: ${URL}"
if command -v open >/dev/null 2>&1; then
  open "$URL" >/dev/null 2>&1 || true
fi

wait "$SERVER_PID"
