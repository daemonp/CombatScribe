#!/usr/bin/env bash
# Stage helper sources with the CombatScribe parser modules from blood/src.
# Usage: stage-src.sh <destination-src-dir>
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
upstream="$repo_root/blood/src"
dest="${1:?usage: stage-src.sh <destination-src-dir>}"

PARSER_FILES=(
  boss.blood
  combat.blood
  consumable_data.blood
  consumable_tables.blood
  damage.blood
  event_log.blood
  filtering.blood
  forever_data.blood
  forever_tables.blood
  healing.blood
  helpers.blood
  modern.blood
  modern_parser.blood
  parse_state.blood
  post_process.blood
  raid_data.blood
  raid_tables.blood
  timeline.blood
  timeline_builder.blood
  timestamp.blood
  types.blood
)

missing=0
for f in "${PARSER_FILES[@]}"; do
  if [ ! -f "$upstream/$f" ]; then
    echo "error: missing upstream parser module: $upstream/$f" >&2
    echo "  helper builds from a CombatScribe checkout (blood/src beside web/)" >&2
    missing=1
  fi
done
if [ "$missing" -ne 0 ]; then
  exit 2
fi

mkdir -p "$dest"
for f in "${PARSER_FILES[@]}"; do
  cp "$upstream/$f" "$dest/$f"
done
for f in "$here"/src/*.blood; do
  cp "$f" "$dest/$(basename "$f")"
done
