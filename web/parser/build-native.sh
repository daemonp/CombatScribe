#!/usr/bin/env bash
# Optional: build the same parser package as a native shared library so the
# testdata/*.expected.json reference outputs can be regenerated.
#
# The 20 unchanged CombatScribe parser modules are copied from
# ../../blood/src at build time via stage-src.sh.
#
# Environment overrides:
#   BLOOD            Blood compiler binary (default: blood on PATH)
#   BLOOD_CC         C compiler used by Blood (default: clang on PATH)
#
# Output: <web>/parser/out/libscribe_parser.so
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out_dir="${PARSER_OUT_DIR:-$here/out}"
mkdir -p "$out_dir"
out_dir="$(cd "$out_dir" && pwd)"
out="$out_dir/libscribe_parser.so"
BLOOD_BIN="${BLOOD:-blood}"
BLOOD_CC_BIN="${BLOOD_CC:-clang}"

missing=0
for pair in "BLOOD:$BLOOD_BIN" "BLOOD_CC:$BLOOD_CC_BIN"; do
  name="${pair%%:*}"
  value="${pair#*:}"
  if ! command -v "$value" >/dev/null 2>&1; then
    echo "error: $name not found: $value" >&2
    missing=1
  fi
done
if [ "$missing" -ne 0 ]; then
  exit 2
fi

stage="$(mktemp -d "${TMPDIR:-/tmp}/scribe-parser-native.XXXXXX")"
cleanup() {
  rm -rf "$stage"
}
trap cleanup EXIT

cp "$here/package.blood" "$stage/"
"$here/stage-src.sh" "$stage/src"

export BLOOD_CC="$BLOOD_CC_BIN"
cd "$stage"
"$BLOOD_BIN" build combat_scribe.scribe_root --emit cdylib --release -o "$out"
echo "built $out"
