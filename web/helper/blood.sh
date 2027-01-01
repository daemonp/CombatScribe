#!/usr/bin/env bash
# Run Blood check/test/lint on the helper with parser modules staged.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BLOOD_BIN="${BLOOD:-blood}"
BLOOD_CC_BIN="${BLOOD_CC:-clang}"
stage="$(mktemp -d "${TMPDIR:-/tmp}/combatscribe-helper-test.XXXXXX")"
cleanup() {
  rm -rf "$stage"
}
trap cleanup EXIT
cp "$here/package.blood" "$stage/"
"$here/stage-src.sh" "$stage/src"
export BLOOD_CC="$BLOOD_CC_BIN"
cd "$stage"
"$BLOOD_BIN" "$@"
