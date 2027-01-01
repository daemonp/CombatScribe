#!/usr/bin/env bash
# Build the combatscribe-live helper. Parser sources come from ../../blood/src
# at build time, staged beside the helper modules.
#
# Tool paths come from the environment; nothing is hard-coded:
#   BLOOD      Blood compiler binary (default: blood on PATH)
#   BLOOD_CC   C compiler used by Blood (default: clang on PATH)
# Output: <helper>/out/helper
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out_dir="${HELPER_OUT_DIR:-$here/out}"
out="$out_dir/helper"

BLOOD_BIN="${BLOOD:-blood}"
BLOOD_CC_BIN="${BLOOD_CC:-clang}"

missing=0
check_tool() {
  local name="$1" value="$2"
  if ! command -v "$value" >/dev/null 2>&1; then
    echo "error: $name not found: $value" >&2
    echo "  set $name to the tool path" >&2
    missing=1
  fi
}
check_tool BLOOD "$BLOOD_BIN"
check_tool BLOOD_CC "$BLOOD_CC_BIN"
if [ "$missing" -ne 0 ]; then
  exit 2
fi

mkdir -p "$out_dir"
stage="$(mktemp -d "${TMPDIR:-/tmp}/combatscribe-helper-build.XXXXXX")"
tmp="$out.tmp.$$"
cleanup() {
  rm -f "$tmp"
  rm -rf "$stage"
}
trap cleanup EXIT
cp "$here/package.blood" "$stage/"
"$here/stage-src.sh" "$stage/src"
export BLOOD_CC="$BLOOD_CC_BIN"
cd "$stage"
"$BLOOD_BIN" build helper.main --release -o "$tmp"
if [ ! -s "$tmp" ]; then
  echo "error: build produced no output at $out" >&2
  exit 1
fi
chmod +x "$tmp"
mv -f "$tmp" "$out"
trap - EXIT
rm -rf "$stage"
echo "built $out ($(wc -c < "$out") bytes)"
