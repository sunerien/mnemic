#!/usr/bin/env bash
set -euo pipefail

project=${1-demo}
if [[ $# -gt 1 || -z $project || ( $project == -* && $project != --workspace && $project != --all ) ]]; then
  echo "Usage: ./start.sh [project | --workspace | --all]" >&2
  exit 2
fi
unset CDPATH
root=$(cd "$(dirname "$0")" && pwd)
if ! command -v go >/dev/null; then
  echo "Mnemic requires Go 1.25 or later to build." >&2
  exit 1
fi

# Only the build runs in the checkout. The viewer binds to the caller's cwd.
CGO_ENABLED=0 go build -C "$root" -trimpath -o bin/mnemic ./cmd/mnemic
binding=(--project "$project")
if [[ $project == --workspace ]]; then
  binding=(--workspace)
  project=workspace
elif [[ $project == --all ]]; then
  binding=(--all)
  project="registered projects"
else
  "$root/bin/mnemic" init "${binding[@]}" >/dev/null
fi
echo "Opening the $project viewer. Keep the link private. Press Ctrl+C to stop." >&2
exec "$root/bin/mnemic" web "${binding[@]}" --open
