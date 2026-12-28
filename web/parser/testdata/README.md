# Parser test data

All inputs are small extracts of public, already-anonymised test fixtures.
No real player names or account data are included.

| File | Source | License |
| --- | --- | --- |
| `sfk_boss_tail.txt` | `sylvanai/tests/fixtures/logs/real/forever_sfk_boss_tail.txt` (verbatim) | MIT |
| `acl_fenrus_pull.txt` | `sylvanai/tests/fixtures/logs/acl_on_dungeon_boss.txt`: lines 1 and 4 (`COMBAT_LOG_VERSION`, latest `ZONE_CHANGE` before the pull) plus lines 836-1175 (the Fenrus the Devourer encounter) | MIT |
| `context_prefix_pull.txt` | `wowdps/crates/core/fixtures/sample.txt`: lines 1, 2 and 9 (`COMBAT_LOG_VERSION`, `ZONE_CHANGE`, earlier `SPELL_SUMMON`) plus lines 14-72 (the Ashen Warden encounter), shaped like the helper's per-pull context prefix | MIT / Apache-2.0 |

Extracts come from the public `sylvanai` and `wowdps` fixture trees. Their
licences are reproduced in `parser/LICENSE` (CombatScribe) and
`parser/third_party/wowdps-LICENSE-MIT`.

## Expected outputs

`*.expected.json` are the byte-for-byte output of `scribe_parse_json` from a
native Linux build of the same `parser/` package (Blood 0.0.20), produced by:

```sh
BLOOD=/path/to/blood BLOOD_CC=clang ./parser/build-native.sh
python3 -I parser/tools/native_parse.py parser/out/libscribe_parser.so \
  parser/testdata/sfk_boss_tail.txt > parser/testdata/sfk_boss_tail.expected.json
```

The wasm test asserts equality with these native reference outputs.
