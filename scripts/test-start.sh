#!/usr/bin/env bash
# Exercise the launcher from outside the checkout without opening a real browser.
set -euo pipefail
unset CDPATH
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
pid=
cleanup() {
  if [[ -n "$pid" ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
  fi
  rm -rf "${tmp:?}"
}
trap cleanup EXIT

cd "$tmp"
export MNEMIC_HOME="$tmp/test data" PATH="$tmp:$PATH" DISPLAY=:0
cat > open <<'STUB'
#!/bin/sh
printf '%s\n' "$1" > "$OPEN_RESULT"
exit "$OPEN_STATUS"
STUB
chmod +x open
ln -s open xdg-open

start() {
  export OPEN_STATUS=$1
  shift
  export OPEN_RESULT="$tmp/link"
  : > "$OPEN_RESULT"
  "$root/start.sh" "$@" > output 2> errors &
  pid=$!
  for ((i=0; i<600; i++)); do
    if ! kill -0 "$pid" 2>/dev/null; then
      cat errors >&2
      return 1
    fi
    if [[ -s "$OPEN_RESULT" ]] && { [[ "$OPEN_STATUS" == 0 ]] || grep -q 'open the link manually' errors; }; then
      break
    fi
    sleep 0.1
  done
  if [[ "$OPEN_STATUS" == 1 ]]; then
    grep -q 'open the link manually' errors
  fi
  local url
  url=$(cat "$OPEN_RESULT")
  [[ "$url" == http://127.0.0.1:*/#?* && "$url" == "$(cat output)" ]]
  # The viewer must stay available when opening the browser fails.
  curl --noproxy '*' -fsS --max-time 5 "${url%%#*}" | grep -q Mnemic
  kill -TERM "$pid"
  wait "$pid"
  pid=
  if [[ "$OPEN_STATUS" == 0 ]] && grep -q 'open the link manually' errors; then
    return 1
  fi
}

start 0
printf '%s' 'Use SQLite' | "$root/bin/mnemic" retain --project demo --confirm >/dev/null
start 1 demo
"$root/bin/mnemic" list --project demo | grep -q 'Use SQLite'
start 0 atlas
[[ $("$root/bin/mnemic" list --project atlas) == '[]' ]]
if "$root/start.sh" ../invalid >/dev/null 2>&1; then
  exit 1
fi

# Resolve the caller's workspace before switching to the build directory.
mkdir -p workspace/src
git init -q workspace
cd workspace/src
"$root/bin/mnemic" init --workspace --confirm >/dev/null
start 0 --workspace
start 0 --all
"$root/bin/mnemic" list --workspace | grep -qx '\[\]'
