#!/usr/bin/env bash
set -euo pipefail
args=()
for arg in "$@"; do
  if [[ "$arg" == "-fno-gnu-inline-asm" ]]; then
    continue
  fi
  args+=("$arg")
done
exec /usr/bin/clang "${args[@]}"
