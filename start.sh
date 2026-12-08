#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

PORT=${SUB2API_HELPER_PORT:-8787}
HOST=127.0.0.1
URL="http://${HOST}:${PORT}"

is_helper() {
  local response
  response=$(curl -fsS --max-time 1 "${URL}/api/health" 2>/dev/null) || return 1
  [[ "$response" =~ \"service\"[[:space:]]*:[[:space:]]*\"sub2api-oauth-helper\" &&
     "$response" =~ \"ok\"[[:space:]]*:[[:space:]]*true ]]
}

if (: <"/dev/tcp/${HOST}/${PORT}") 2>/dev/null; then
  if is_helper; then
    echo "Sub2API OAuth Helper 已在运行，可访问 ${URL}"
    exit 0
  fi
  echo "端口 ${PORT} 已被占用。请停止占用进程，或运行 SUB2API_HELPER_PORT=8788 ./start.sh。" >&2
  exit 1
fi

uv run --python 3.12 uvicorn app.main:app --host "$HOST" --port "$PORT" &
SERVER_PID=$!

cleanup() {
  if kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

ready=false
for _ in $(seq 1 40); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "服务启动进程提前退出。请查看上方错误，检查 uv、Python 3.12 和端口 ${PORT}。" >&2
    exit 1
  fi
  if is_helper; then
    ready=true
    break
  fi
  sleep 0.25
done

if [[ "$ready" != true ]] || ! kill -0 "$SERVER_PID" 2>/dev/null; then
  echo "服务就绪检查超时。请查看上方日志并重新运行 ./start.sh。" >&2
  exit 1
fi

echo "Sub2API OAuth Helper 已启动: ${URL}"
if command -v open >/dev/null 2>&1; then
  open "$URL" >/dev/null 2>&1 || true
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$URL" >/dev/null 2>&1 || true
fi

wait "$SERVER_PID"
