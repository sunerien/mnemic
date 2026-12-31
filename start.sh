#!/usr/bin/env bash
set -euo pipefail

project=${1-demo}
if [[ $# -gt 1 || $project == -* || -z $project ]]; then
  echo "Usage: ./start.sh [project]" >&2
  exit 2
fi
unset CDPATH
cd "$(dirname "$0")"
if ! command -v go >/dev/null; then
  echo "Mnemic requires Go 1.25 or later to build." >&2
  exit 1
fi

CGO_ENABLED=0 go build -trimpath -o bin/mnemic ./cmd/mnemic
./bin/mnemic init --project "$project" >/dev/null
echo "Opening the $project viewer. Keep the link private. Press Ctrl+C to stop." >&2
exec ./bin/mnemic web --project "$project" --open
