#!/usr/bin/env bash
# Local macOS development using the Quickstart database.
set -euo pipefail
cd "$(dirname "$0")"

fail() { echo "$*" >&2; exit 1; }
umask 077
if command -v brew >/dev/null; then
  for version in 18 17; do
    bin="$(brew --prefix)/opt/postgresql@$version/bin"
    if [[ -x "$bin/pg_ctl" ]]; then export PATH="$bin:$PATH"; break; fi
  done
fi
for tool in pnpm pg_isready psql pg_ctl curl lsof; do
  command -v "$tool" >/dev/null || fail "缺少 $tool，请检查本地开发环境。"
done
[[ -d apps/web/node_modules && -d apps/server/node_modules ]] || pnpm install --frozen-lockfile

export HOST=127.0.0.1 PORT=3000
export CORS_ORIGIN=http://127.0.0.1:5173 VITE_API_BASE_URL=http://127.0.0.1:3000
# Pin migrations and the server to the same local database, even with a remote URL in .env.
export DATABASE_URL=postgres://mnemic@127.0.0.1:5432/mnemic
for port in 3000 5173; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null; then
    fail "端口 $port 已被占用，请先检查是否已启动。"
  fi
done

# Only target the native local cluster. No launch agent or changes to shell profiles.
ready() { pg_isready -q -h 127.0.0.1 -p 5432 -U mnemic -d mnemic; }
owned_pg=""
# Give each watcher its own process group so pnpm's children exit too.
set -m
jobs_started=()
cleanup() {
  trap '' INT TERM HUP
  for pid in "${jobs_started[@]:-}"; do
    [[ -n "$pid" ]] || continue
    kill -TERM -- "-$pid" 2>/dev/null || true
  done
  wait || true
  if [[ -n "$owned_pg" ]]; then pg_ctl -D "$owned_pg" -m fast -w stop; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

launch() {
  "$@" &
  jobs_started+=("$!")
}
wait_for() {
  for i in {1..120}; do
    kill -0 "$1" 2>/dev/null || fail "$2 启动失败。"
    if curl --noproxy '*' -fs --max-time 1 "$2" >/dev/null; then return; fi
    sleep 0.25
  done
  fail "$2 未就绪，请检查上方启动日志。"
}

if ! ready; then
  command -v brew >/dev/null || fail "请先启动本地 PostgreSQL。"
  data="$(brew --prefix)/var/postgresql@${version}"
  [[ -f "$data/PG_VERSION" ]] || fail "请先安装并初始化 PostgreSQL 和 pgvector。"
  pg_ctl -D "$data" -l /dev/null -o "-h 127.0.0.1 -p 5432" -w start
  owned_pg="$data"
fi

# Homebrew's default local authentication. Do not change existing role passwords.
if ! psql -Xw "$DATABASE_URL" -Atqc 'select 1' >/dev/null 2>&1; then
  psql -Xw -h 127.0.0.1 -p 5432 -U "$(id -un)" -d postgres -v ON_ERROR_STOP=1 <<'SQL'
SELECT 'CREATE ROLE mnemic LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='mnemic') \gexec
SELECT 'CREATE DATABASE mnemic OWNER mnemic' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname='mnemic') \gexec
SQL
fi
if [[ "$(psql -Xw "$DATABASE_URL" -Atqc "select count(*) from pg_extension where extname='vector'")" != 1 ]]; then
  psql -Xw -h 127.0.0.1 -p 5432 -U "$(id -un)" -d mnemic -v ON_ERROR_STOP=1 -c "CREATE EXTENSION IF NOT EXISTS vector"
fi
pnpm --filter @mnemic/shared run build
pnpm --filter @mnemic/server db:migrate
pnpm --filter @mnemic/server exec tsx scripts/bootstrap-local.ts

export VITE_LOCAL_SETUP=1
cd apps/web
launch ./node_modules/.bin/vite --host 127.0.0.1 --port 5173 --strictPort
wait_for "${jobs_started[0]}" "$CORS_ORIGIN"
unset MNEMIC_AUTH_TOKEN MNEMIC_MASTER_KEY
cd ../server
launch node --import tsx --env-file=../../.env src/index.ts --local-setup
cd ../..
wait_for "${jobs_started[1]}" http://127.0.0.1:3000/health
echo "Web $CORS_ORIGIN  |  API $VITE_API_BASE_URL/docs  |  Ctrl+C 停止前后端"
while kill -0 "${jobs_started[0]}" && kill -0 "${jobs_started[1]}"; do sleep 1; done
fail "开发服务意外退出。"
