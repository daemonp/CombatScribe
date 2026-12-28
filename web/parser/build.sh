#!/usr/bin/env bash
# Build the CombatScribe parser to WebAssembly.
#
# The 20 unchanged CombatScribe parser modules are copied from
# ../../blood/src at build time; this directory only carries the web wrapper
# modules (modern_parser.blood, wasm_wrapper.blood, live_ext.blood).
#
# Tool paths come from the environment; nothing is hard-coded:
#   BLOOD          Blood compiler binary (default: blood on PATH)
#   BLOOD_CC       C compiler used by Blood (default: clang on PATH)
#   BLOOD_WASM_LD  wasm-ld linker binary (default: wasm-ld on PATH)
# HOME and LD_LIBRARY_PATH are passed through untouched.
#
# Output: <web>/parser/out/scribe_parser.wasm
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out_dir="${PARSER_OUT_DIR:-$here/out}"
mkdir -p "$out_dir"
out_dir="$(cd "$out_dir" && pwd)"
out="$out_dir/scribe_parser.wasm"

BLOOD_BIN="${BLOOD:-blood}"
BLOOD_CC_BIN="${BLOOD_CC:-clang}"
WASM_LD_BIN="${BLOOD_WASM_LD:-wasm-ld}"

missing=0
check_tool() {
  local name="$1" value="$2"
  if ! command -v "$value" >/dev/null 2>&1; then
    echo "error: $name not found: $value" >&2
    echo "  set $name to the tool path (and LD_LIBRARY_PATH if it needs shared libraries)" >&2
    missing=1
  fi
}
check_tool BLOOD "$BLOOD_BIN"
check_tool BLOOD_CC "$BLOOD_CC_BIN"
check_tool BLOOD_WASM_LD "$WASM_LD_BIN"
if [ "$missing" -ne 0 ]; then
  exit 2
fi

stage="$(mktemp -d "${TMPDIR:-/tmp}/scribe-parser-build.XXXXXX")"
cleanup() {
  rm -rf "$stage"
}
trap cleanup EXIT

cp "$here/package.blood" "$stage/"
"$here/stage-src.sh" "$stage/src"

export BLOOD_CC="$BLOOD_CC_BIN"
export BLOOD_WASM_LD="$(command -v "$WASM_LD_BIN")"
cd "$stage"
"$BLOOD_BIN" build combat_scribe.scribe_root \
  --emit cdylib \
  --target wasm32-unknown-unknown \
  --release \
  -o "$out"

if [ ! -s "$out" ]; then
  echo "error: build produced no output at $out" >&2
  exit 1
fi
echo "built $out ($(wc -c < "$out") bytes)"
