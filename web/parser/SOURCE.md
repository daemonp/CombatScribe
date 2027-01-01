# Parser provenance

- Source: CombatScribe upstream, commit `a8034e608bea53064f596a56d177f3c4edf35566`.
- The 20 unchanged parser modules are not committed here. `build.sh` and
  `build-native.sh` run `stage-src.sh`, which copies them from `../../blood/src`
  in the CombatScribe checkout at build time:

  `boss.blood combat.blood consumable_data.blood consumable_tables.blood damage.blood event_log.blood filtering.blood forever_data.blood forever_tables.blood healing.blood helpers.blood modern.blood parse_state.blood post_process.blood raid_data.blood raid_tables.blood timeline.blood timeline_builder.blood timestamp.blood types.blood`

  They are not edited by the web version, including for the live UI
  extensions.
- `src/modern_parser.blood` is a mechanical extraction of `parse_log`'s loop
  state and body into `ParseCursor` (`parse_begin`, `ParseCursor.feed_line`,
  `ParseCursor.finish`); `parse_log` feeds the same lines through the same
  functions. No parsing logic changed.
- `src/wasm_wrapper.blood` exports `scribe_parse_json`, which parses one pull
  and writes JSON (encounter, players, pet owners, deaths, timelines and the
  live extensions below), plus the streaming exports `scribe_stream_begin` / `scribe_stream_feed` /
  `scribe_stream_finish` / `scribe_stream_free`. It also adds the lazily
  consumed live exports `scribe_stream_finish_detail`,
  `scribe_stream_finish_timeline`, `scribe_stream_finish_auras`,
  `scribe_stream_finish_gear_buffs`, `scribe_stream_prepare_events` and
  `scribe_events_next`.
  `scribe_stream_finish_gear_buffs` is a separate call so the main/detail/
  timeline/aura/event JSON stays byte-identical and does not grow. It returns
  per-player equipment slots, permanent/temporary enchant ids, bonus ids,
  talent `(node, entry, rank)` triples, aura ids at pull, canonical world buff
  ids and world buff losses (`death`/`dispelled`/`unknown`; `unknown` when the
  log proves neither) from `COMBATANT_INFO` and aura/death/dispel events.
  Players with no valid `COMBATANT_INFO` are `status: "unknown"` with null
  fields. `scribe_parse_json` delegates to the streaming path and keeps
  byte-identical output with `scribe_stream_finish`. `scribe_root` stays as
  the package entry anchor.
- `src/live_ext.blood` is a new web-only module. It computes the extra report
  data that CombatScribe's desktop UI extension adds only in its `ui_*` files,
  against the staged parser types:

  - per-player damage-with-pets / personal damage (`petDamage`), damage taken,
    raw/effective/overheal healing, healing taken and `MitigationSummary`
    fields. Friendly player-vs-player damage remains excluded from damage
    done, as in the pull JSON.
  - `/detail` response: player info, opener sequence, ability tables, damage
    taken, healing taken, mitigation (including defensive buff names),
    spells by target, resurrections, avoidance, buffs, consumables and deaths.
  - `utility` summary rows for dispels, interrupts, deaths, resurrections,
    absorbs, avoidance and buff uptime counts.
  - timed consumable uses and detail consumable grouping.
  - event log fields, key-event filter (`BIG_HIT_THRESHOLD=2000`), death-window
    leading events and death log rows.
  - the compact 1-second timeline buckets, with the same rules as
    `timeline_builder.blood` except that damage done to teammates is excluded
    from the damage series so it reconciles with the existing `damage` fields.
    A private `is_pet_target` copy mirrors `timeline_builder.blood` (it is
    private there).
- Trash stretches (logs with no `ENCOUNTER_START`/`ENCOUNTER_END` lines) are
  parsed as one encounter with `name: null`, `boss: false`, `kill: false`, and
  a fighting-time `duration`: combat events no more than 15 seconds apart stay
  in one segment, gaps over 15 seconds without combat are excluded, and the
  main/lazy timeline buckets use the same compressed fighting axis. No
  encounter is invented and pull-mode parsing stays byte-identical. Pets,
  feign death and Spirit of Redemption death correction use the same parser
  paths as bosses.
- `package.blood` is the minimal manifest (`scribe-parser`, no capabilities,
  `ffi.symbols: ["scribe_*"]`).
- Licences: `LICENSE` is CombatScribe's MIT licence;
  `third_party/wowdps-LICENSE-MIT` is the wowdps MIT licence carried by
  CombatScribe.
- Build: `./build.sh` (wasm via `BLOOD`, `BLOOD_CC`, `BLOOD_WASM_LD`, Blood
  0.0.20). `./build-native.sh` builds the same package as a native cdylib for
  generating `testdata/*.expected.json`. `out/scribe_parser.wasm` is committed
  so the Worker and tests run without a Blood toolchain.
