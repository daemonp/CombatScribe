# CombatScribe live web version

A self-hosted web version of CombatScribe's parser for World of Warcraft:
Forever combat logs. Three pieces:

- `parser/`: the CombatScribe Blood parser compiled to WebAssembly, plus a
  streaming JSON wrapper and extra report data for the browser UI.
- `worker/`: a Cloudflare Worker that stores one gzipped raw file per boss pull
  in R2, validates only a small upload prefix, serves raw downloads/list
  metadata, and serves the public session list, browser upload and report
  pages. Parsing runs in the viewer's browser, not in the Worker.
- `helper/`: a Blood command-line program that follows a live combat log,
  splits boss pulls, prepends the context lines the parser needs, sends the
  upload summary headers, and uploads each finished pull to the Worker.
- `addon/CombatScribeLive/`: a small WoW: Forever addon that turns on combat
  logging in dungeons and raids and writes loot records to `General.log`
  (with a recent-loot SavedVariables backup) for the helper.

## Privacy and access

- **Everything is public by default.** `GET /` lists all sessions (zone, time,
  bosses with per-boss kills/wipes, fight time, player roster and live
  heartbeat state) and links to reports. Anyone with a report URL
  (`/r/<raidId>`) can view that raid, including all player and pet **character
  names**, abilities, damage, healing, deaths and event logs. The session list
  refreshes quietly every 30 seconds while any visible run is live and every
  60 seconds otherwise, pauses when the tab is hidden, refreshes immediately
  on focus, and stops after 30 minutes without changes. The report page uses
  the same rules with 15 seconds while its run is live and 60 seconds
  otherwise, and shows a LIVE badge from the same list response.
- **Uploads are open by default** (`PUBLIC_UPLOADS: "true"` in
  `worker/wrangler.example.jsonc`). Set `"PUBLIC_UPLOADS": "false"` in your
  `wrangler.jsonc` and redeploy to make the service read-only: all uploads
  and heartbeats from the browser and helper are refused and the home page
  shows "Public uploads are currently closed". Existing sessions stay listed
  and viewable.
- **Uploads are public data.** Browser and helper uploads can include boss
  fights and trash stretches, and uploaded raw logs contain combat log text
  including character names. Anyone with the report link or the session list
  can read them. There is no sign-in, and `noindex` headers are not access
  control.
- **Loot is public too.** When the helper is given a game `Logs` folder with
  the CombatScribeLive addon (`General.log` and/or `SavedVariables`) or
  OneForAll SavedVariables as fallback, or when `helper loot` runs, it uploads
  item drops and rolls for recent reports: item id, name, quality, roll time,
  roll ID, receiver/winner, and each player's name, class, choice and roll. No
  gold, account or realm folder names, trash counts or other addon data are
  sent. Reports with no loot keep the Loot tab hidden; the tab and boss-drop
  lists render all text with `textContent` and make no external requests.
- Only logs from the selected boss pulls are kept in R2; the full log file is
  never uploaded. Uploads are rate-limited per Cloudflare location and capped
  per day/total. Each raid is claimed by the first upload's `X-Edit-Key`; the
  Worker stores only its SHA-256 hash. Rosters are validated untrusted input
  (max 40 players, name and class whitelist) and only ever rendered as text.
- **Waiting-for-first-boss placeholder is R2 presence, not a guess.** While the
  helper stream is inside a dungeon or raid before that visit's first boss is
  uploaded, the addon's presence records (or combat-log `ZONE_CHANGE` fallback)
  update a small `presence/<presenceId>.json` object. The session list shows a
  non-link row at the top with a LIVE badge, dungeon name (or no name when the
  zone name is unusable), group roster and "waiting for first boss"; pulls show
  "fighting <boss>" with a server-timed clock. The helper sends keep-alive
  updates about every 60 s while inside and a delete on normal stop; a crashed
  or disconnected helper's row expires after 3 minutes by timestamp on read.
  Once a boss of the visit uploads to a report (the upload's optional
  `X-Presence-Id` header marks the same presence in the same upload request),
  the placeholder disappears and later fighting/waiting state appears on that
  report's own row instead. Placeholders never link to a report.
- **Live status is a heartbeat, not a guess.** `helper stream` posts a
  heartbeat about every 60 seconds only after the raid is claimed and only
  while the combat log has grown in the last ten minutes. A session is live
  when its heartbeat is under three minutes old and not ended. Browser uploads
  and `helper upload` are never live. Heartbeats are stored under
  `raids/<raidId>/status.json` so the session list reads them in the same
  bounded per-raid list as pulls and rosters.
- Non-local `http://` requests are redirected to `https://`.

## Layout

```
parser/            parser wrapper and build scripts
  src/             modern_parser.blood, wasm_wrapper.blood, live_ext.blood only
  build.sh         stages ../../blood/src + src, builds out/scribe_parser.wasm
  build-native.sh  native cdylib for regenerating testdata/*.expected.json
  stage-src.sh     copies the 20 unchanged parser modules from ../../blood/src
  out/             committed scribe_parser.wasm (tests and dev need no Blood)
  test/            parser tests against native reference JSON
  testdata/        public pull fixtures and *.expected.json
worker/            TypeScript Worker (API, home page, report page, no framework)
  wrangler.example.jsonc   template config with placeholder values
  scripts/dev.mjs  creates wrangler.jsonc from the example if missing, runs wrangler dev
  scripts/sync-parser-assets.mjs  builds hashed public/assets and src/parser-assets.ts
  scripts/build-gear-lookup.mjs   deploy-time EverlookDB download -> compact split Gear lookup assets
  data/gear-traits.json  committed talent entry id -> client spell id / max rank map (ids only)
  public/assets/   committed hashed wasm, parser worker, report/home scripts and styles; generated gear-*.json lookup assets are git-ignored
  public/_headers  immutable cache headers for hashed assets (and no-store for gear-lookup.json)
  src/index.ts     API routes, upload prefix check/streaming storage, raw GET, list
  src/loot.ts      loot document validation, deterministic union and serialization
  src/logmeta.ts   bounded gzip/UTF-8/Forever upload prefix scanner
  src/home.ts      / HTML shell (external hashed home script/styles)
  src/report.ts    /r/:raidId HTML shell (external hashed report script/styles)
  src/client/      report/home scripts, styles, markup, pull cutter
  src/browser/     browser parser Web Worker and main-thread parser/cache runtime
  test/            Worker HTTP, browser and unit tests
addon/CombatScribeLive/  WoW addon: combat logging and loot records for the helper
addon/test/run.lua       Lua 5.1 addon tests with an API stub
helper/            Blood live-log tailer and uploader (plus loot sync)
  src/loot.blood   OneForAll reader, addon loot matching and report matching
  src/addonloot.blood CombatScribeLive log/SavedVariables reader and line parser
  src/reports.blood private recent-report records for late loot and keys
  src/lootsync.blood file-change watcher and loot uploads
  stage-src.sh     stages helper/src plus blood/src parser modules for build
```

## Install the loot addon

1. Copy the `web/addon/CombatScribeLive` folder into
   `World of Warcraft/_forever_/Interface/AddOns/` (so
   `Interface/AddOns/CombatScribeLive/CombatScribeLive.toc` exists).
2. Restart the game client.
3. No configuration or slash-command setup is needed. In dungeons and raids
   the addon turns on combat logging (including advanced logging when needed),
   checks logging again after about 30 s and at encounter starts, and records
   group rolls and unrolled uncommon-or-better loot only inside instances
   with the instance map id and a visit id. `/cslive` prints logging status,
   the number of items recorded and the last write time; `/cslive off` stops
   automatic logging changes for that visit. The helper reads the addon's
   `Logs/General.log` live and its `SavedVariables/CombatScribeLive.lua`
   backup; OneForAll SavedVariables are still read as a fallback.


## Build the parser and hashed assets

`web/parser/out/scribe_parser.wasm` is committed so the Worker, dev server
and parser tests work from a clean clone without a Blood toolchain. To rebuild
it (Blood 0.0.20, clang and wasm-ld), from the repository root:

```sh
cd web/parser
BLOOD=/path/to/blood \
BLOOD_CC=clang \
BLOOD_WASM_LD=/path/to/wasm-ld \
LD_LIBRARY_PATH=/path/to/lld/lib \
HOME=/some/writable/home \
./build.sh
# -> parser/out/scribe_parser.wasm
```

`build.sh` copies the 20 unchanged CombatScribe parser modules from
`../../blood/src` and combines them with `parser/src/` in a temporary staging
directory, so duplicates are not committed. It fails if `blood/src` is
missing. See `parser/SOURCE.md` for provenance.

After rebuilding the parser or editing files under `worker/src/client/` or
`worker/src/browser/`, regenerate and commit the hashed static assets:

```sh
cd web/worker
npm run sync-assets   # writes public/assets/*, public/_headers, src/parser-assets.ts
```

### Gear lookup table (deploy time only)

The Gear tab resolves item, enchant, spell and talent names from a compact
lookup table built at deploy time from the public EverlookDB data downloads
(<https://everlookdb.com/data.html>): `items.json`, `enchants.json` and
`spells.json`. Item, enchant and spell names and all game content belong to
Blizzard Entertainment; EverlookDB is credited on the Gear tab with a link to
its data downloads. The generated lookup files are not committed to git:

```sh
cd web/worker
npm run build-lookup                  # downloads the three JSON files, validates them, writes public/gear-lookup.json and hashed public/assets/gear-*.json
```

`public/gear-lookup.json` and `public/assets/gear-items.*.json`,
`gear-enchants.*.json` and `gear-talents.*.json` are git-ignored. The script
uses Node's fetch against `https://everlookdb.com/downloads/` by default; use
`--source-dir DIR` to read `items.json`, `enchants.json` and `spells.json` from
local files, `--out-dir DIR` to write elsewhere, `--build VERSION` to require a
specific game build, and `--traits FILE` for another talent id map. It checks
the three files share the same `build`, validates every field type, id, name,
quality, slot, enchant flag and talent entry, trims outer whitespace, rejects
control characters or conflicting duplicates, caps row counts and download
sizes, keeps only equipment-slot items the page can show, and escapes `<`,
`>`, `&`, U+2028 and U+2029 in the JSON output. The page also re-validates the
manifest and asset shapes and writes every name with `textContent`, never
HTML. If the downloads are malformed the build fails without writing a
partial manifest.

The lookup is split into three hashed same-origin assets so opening the Gear
tab does not fetch the old single ~550 KB combined file: `items` (about
117 KB gzipped for build 1.60.1.71619) is fetched when the Gear tab opens;
`enchants` and `talents` (about 5 KB and 6 KB gzipped) are fetched only when a
player row is expanded. `public/gear-lookup.json` is the small unhashed
manifest mapping those roles to the current hashed URLs.

Without a lookup table (a clean clone, tests, local dev) the page, parser,
worker build and tests all work: unknown items read `Item #id`, unknown
enchants read `Enchant #id`, unknown talents read `Talent #entry`, and the
missing-enchant count shows "item lookup unavailable" instead of a false 0.
The lookup is tied to the game build it was built from (`1.60.1.71619` for the
committed talent id map). Items, enchants, spells or talents added by a newer
game build stay `Item #id` / `Enchant #id` / `Talent #entry` (and unknown
items are never counted as missing enchants) until the deploy-time table is
rebuilt and redeployed against the new build; update
`web/worker/data/gear-traits.json` for new talent entries and commit that updated
id map as needed. `build-lookup` fails if the three EverlookDB files disagree on
the build string or if `--build` does not match.

The extra deploy-time step is `npm run deploy` (from `web/worker`): it builds
the lookup from the EverlookDB downloads and then runs `wrangler deploy`. If
the download or lookup build fails, it keeps the last built table in `public/`
if one exists, prints a warning, and deploys with that table. If no previous
lookup table exists, it stops before deploying rather than shipping without
item names. The plain `npx wrangler deploy` command still works when you
intentionally want the `Item #id` fallback (and `npm run build-lookup` still
only rebuilds the local table). Run `npm run sync-assets` first if parser or
client assets changed; it writes directly into `public/` so `sync-assets` does
not remove the gear assets.

## Run locally

Requires Node.js (with npm) and a checkout with `web/` and `blood/` beside each
other. No Cloudflare account is needed: `wrangler dev` uses local R2
simulation.

```sh
cd web/worker
npm ci
npm run dev                      # http://127.0.0.1:8787
```

`npm run dev` creates `worker/wrangler.jsonc` from
`worker/wrangler.example.jsonc` on first run if it does not exist. Both
`wrangler.jsonc` and `.dev.vars` are gitignored. No secret binding is needed
for local development or tests. The example config enables Workers Cache
(`"cache": { "enabled": true }`) for the short list cache; keep that block in
your `wrangler.jsonc`.

## Test

```sh
# parser: wasm output vs native reference JSON
node --test web/parser/test/*.test.mjs
# or, from web/worker:
npm run test:parser

# worker: spawns wrangler dev from a temp config generated from the example,
# runs HTTP/browser tests, then stops the server and its workerd children
cd web/worker
npm ci
npm test
npm run typecheck
```

Headless-browser tests skip when `chromium` is not on `PATH`; the HTTP tests
still run. `worker/test/browser-parser.test.mjs` covers corrupt/truncated
gzip, the 32 MiB decompressed cap, cancellation, cache hit/eviction/disabled
and missing-indexedDB fallback, stale asset hashes and missing
WebAssembly/DecompressionStream messages. `worker/test/extensions.test.mjs`
compares every browser-parsed view against parser output. `node
test/screenshots.mjs` captures UI states into a temp dir when Chromium is
available.

Helper builds and unit tests need Blood 0.0.20, clang and the sibling
`blood/src` parser modules (see `helper/README.md`):

```sh
cd web/helper
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/some/writable/home ./blood.sh test
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/some/writable/home ./blood.sh check
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/some/writable/home ./blood.sh lint
```

The helper end-to-end test additionally needs a built helper binary, the
Worker dependencies and `FIXTURES_DIR` pointing at the public `sylvanai/` and
`wowdps/` fixture trees:

```sh
FIXTURES_DIR=/path/to/public-fixtures node web/helper/test/e2e.mjs
```

The addon Lua tests run under Lua 5.1 with an invented-data API stub:

```sh
lua5.1 web/addon/test/run.lua
```

## Configuration and deploy

Copy the example config and edit it:

```sh
cd web/worker
cp wrangler.example.jsonc wrangler.jsonc
```

The example file (and your local `wrangler.jsonc`) needs:

- `assets.directory` (`"directory": "./public"`) for the hashed static assets;
  keep it in the config so `src/parser-assets.ts` URLs resolve without Worker
  invocations.
- an R2 binding named `LOGS` and a bucket you created (the example uses
  `combatscribe-dev-logs`; use the same name in `r2_buckets[0].bucket_name`).
- `account_id` set to your Cloudflare account id (placeholder in the example).
- unique positive `ratelimits` namespace ids for the `RATE_CREATE` and
  `RATE_UPLOAD` bindings.
- optional custom-domain `routes` if you do not want `workers.dev`.
- `vars.PUBLIC_UPLOADS` (`"true"`/`"false"`); `"false"` makes the service
  read-only.
- `"observability": {"enabled": false, "logs": {"enabled": false}}`.

Then deploy with the deploy-time lookup (recommended; see above) and build the
helper:

```sh
cd web/worker
npm run deploy          # builds the EverlookDB lookup, then wrangler deploy; keeps last table with a warning if the download fails
# or plain deploy (only when you intentionally want the Item #id fallback):
# npx wrangler deploy

cd web/helper
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/some/writable/home ./build.sh
./out/helper stream "/path/to/WoW/Logs" \
  --url https://your-worker.example
# stream starts a new report by default; add --resume to continue the last one
# or upload one saved log:
./out/helper upload "/path/to/WoWCombatLog.txt" \
  --url https://your-worker.example
./out/helper loot "/path/to/WoW/Logs" \
  --url https://your-worker.example
```

The helper generates a random 128-bit edit key per raid and stores it only in
the private 0600 report record/state. `stream` tails `Logs/General.log` live
and also watches `SavedVariables/CombatScribeLive.lua`; `upload` and `loot`
read the addon's SavedVariables (and existing `General.log`). OneForAll
`SavedVariables/OneForAll.lua` files remain the fallback. Matching loot is
sent for recent reports without delaying fight uploads; `loot` sends and
prints one plain line per report. No addon data is reported once and skipped.
Loot uploads are best-effort and never delay or break fight uploads.
`helper stream` starts a new report by
default, skips fights already finished at startup and prints a one-line
stderr hint with the previous link when the last report had a recent fight;
`--resume` continues the last saved report with its key and catches up fights
finished while stopped, refusing with exit 2 when there is nothing to resume
or the saved site URL differs. Helper stream/upload and browser upload split
one report per dungeon run: a new map, a new run copy from the pull's
matching-map creature GUIDs (with the raid exception for group size 10+ and a
repeated killed boss), or a gap of over 4 hours starts a new report, while a
pull without a usable creature GUID keeps the last copy. It prints the report
link after each upload, sends the pull summary headers, and keeps the built
helper binary out of git.

## Browser upload cutting: overlaps and trash

The home page uploader reuses `worker/src/client/pullcut.ts`, which now follows
the helper cutter's overlap rules (the helper fixes in `c33259c` and `6a820d3`):
up to 16 encounters stay active together, each pull's raw body keeps every line
logged while it is open except other encounters' `ENCOUNTER_START`/`END`
lines, stale/same-id/left/map-change rules close active pulls, and pulls are
numbered in END order (the first boss to end is pull 1). Start offsets, end
offsets and skip ranges let the page rebuild the same raw bytes from the file
slice without loading the whole log into memory.

Browser uploads also cut trash stretches and send them after a session's boss
pulls (so the report already has its first boss). A stretch runs from entering
the instance or the last open encounter's END to the next `ENCOUNTER_START`.
Leaving the instance does not end it, but a different instance map, a run split
(over 4 hours or a map/session split), or more than 10 minutes outside ends it.
Lines logged outside are left out of the raw bytes. A stretch is kept only
when it has at least 20 damage events between a group member or pet and an
enemy. Near the 32 MiB raw cap, the cutter splits at a combat gap (over 15
seconds without combat) so both parts stay under the cap. The page uploads each
session's stretches numbered 1.. in time order with `X-Trash-Start-Ms`,
`X-Trash-End-Ms`, `X-Trash-Map`, `X-Trash-Fingerprint` and the same edit key
and roster header as pulls; the upload preview lists the trash stretch count
and the home page copy says boss fights and qualifying trash stretches are
uploaded.

## Browser parsing, static assets and caching

- The Worker does not parse logs or store parsed results. The report page
  HTML shell is small and loads content-hashed `report.<hash>.js` and
  `report.<hash>.css` from `public/assets` (same for `home.<hash>.*`). Static
  assets are served by the Workers static-asset layer with
  `Cache-Control: public, max-age=31536000, immutable`; hashed directories are
  content-addressed and the parser wasm is served from our own origin.
- If an old tab or a page loaded during a rollout asks for a missing hashed
  asset (`/assets/<name>.<oldhash>.<ext>`), the Worker returns a temporary
  302 redirect to the current hashed asset of that type instead of 404, so
  lazily loaded parser worker/wasm/api assets do not break. HTML responses
  keep a strict CSP with `default-src 'none'`, `script-src 'self'
  'wasm-unsafe-eval'`, `worker-src 'self'`, `style-src 'self'` and no
  `unsafe-inline` (no nonce or inline script/style).
- The report page creates one dedicated Web Worker. The worker fetches
  `GET /api/raids/:raidId/pulls/:n/raw`, pipes the gzip bytes through
  `DecompressionStream('gzip')` and feeds the existing streaming wasm exports
  (`scribe_stream_begin/feed/finish` plus detail/timeline/auras/events
  exports). It enforces the 32 MiB decompressed cap in the worker with clear
  errors (corrupt/truncated gzip, bomb, truncated log, missing WebAssembly or
  DecompressionStream), parses selected pulls first, runs one heavy parse at a
  time, and is cancelled by terminating/replacing the worker when the selected
  fight changes. It keeps at most the active pull's wasm state, never all
  fights.
- Parsed and lazy views are cached in IndexedDB keyed by raid id, pull
  number, etag and parser version, with a 64 MiB size limit and LRU eviction.
  Cache is best-effort: if IndexedDB is unavailable, disabled or full, parsing
  still works from the network and the UI still renders. A re-uploaded pull
  has a new etag and bypasses old entries.
- Lazy views (`detail`, `timeline`, `auras`, `events`, `deaths`) are produced
  locally in the web worker from the same wasm exports, including paging,
  filtering, ordering and window/type validation, and the
  viewer's parsed result always wins over the stored upload summary when they
  disagree.
- The Timeline Dispel Activity chart draws one class-coloured lane per
  dispeller, sorted by count then name, with every parser dispel mark (no
  event cap), time/spell/target tooltips on hover and keyboard focus, a label
  column outside the plotted time axis, clickable names opening the Dispel
  Breakdown, and combined fight selections kept separated by boundary lines.
  Auras and alive lanes use the same aligned label column. The Utility
  Dispels/Decurses rows open the same breakdown (total, By Spell, Top Targets
  and the timed dispel list), the player detail Utility section shows spell,
  target and count summaries, and the Timeline and Events log filters spend
  Dispel like the other event types.
- The Consumes tab offers the four PR #4 views in order: Raid Overview
  (collapsible per-player rows with class icon/colour/total, canonical
  category order with coloured dots and totals, items sorted by count then
  name, and the exact use times in each expanded row), Player Breakdown
  (ranked bars that open the player's Consumable Usage detail), Encounter
  Matrix (player by used-category counts in category order, with a sticky
  player column that scrolls inside its own box at 390 px), and Timeline
  (category sidebar filter, Bars/Ticks mode, one class-coloured lane per
  category and player, bars for aura intervals and ticks for instant uses,
  hover/keyboard tooltips with exact times). It reuses the Timeline label
  column and lane code, shows the missing pre-pull uses note once, and lays
  combined fight selections end to end with boundary lines and a note that
  time between fights and trash are not shown. The existing main
  `consumableUses` and lazy `auras` intervals/consumeCategories already
  supply everything these views need, so no parser JSON change or
  PARSER_VERSION bump was required.
- The Gear tab (after Consumes on single-boss pages and the run overview, not
  on All Combat, All Kills or All Wipes) lazily parses a `gear` view per pull
  and loads the split lookup assets only when opened. A boss page lists one
  row per player with class-coloured name, average item level (mean of
  equipped slots excluding shirt and tabard, rounded down; same as the
  existing parser item level), missing enchants, world buff chips at pull and
  plain-word losses such as `lost Rallying Cry when they died at 1:12`.
  Expanded rows show gear by slot with quality-coloured names, item level,
  permanent enchant and temporary oil/stone, then talents by name and rank.
  The overview shows each player's latest known gear, slots changed between
  bosses, and a player-by-boss world-buff grid with losses; players with no
  `COMBATANT_INFO` say "not recorded", never "no gear" or "0 missing". The
  player detail gear count is a link to `#pull=N/gear/player=<name>` (or
  `#overview/gear/player=<name>` from combined views); gear tab links encode
  the open row in the hash, and live updates keep open rows, focus and scroll.
  Missing enchants are counted only for neck, chest, legs, feet, wrist, hands,
  back, main hand and off hand; counted slots without a permanent enchant say
  "Not enchanted" in amber. Head, shoulder and ranged are information only:
  they show an enchant when present and say nothing when empty (head/shoulder
  need quest/rare items; only 2.4% of worn ranged items have one). Shirt,
  waist, rings, trinkets, tabard, wands, relics and fishing poles can never
  carry a counted permanent enchant and show nothing in the enchant column.
  Temporary oils/stones do not satisfy the permanent enchant check. The top
  explanation is one line with a small "How this is counted" toggle for the
  detail.
- Report tabs are view-specific. Run overview shows Summary (default, the
  existing whole-run timeline, pull table, combined meters and deaths by
  player), Loot, Consumes, Gear, Deaths and Utility. All Combat shows Damage &
  Healing, Timeline and Events. All Kills and All Wipes show Damage & Healing,
  Utility, Death Log, Timeline, Consumes and Events. Single-boss pages keep
  Damage & Healing, Utility, Death Log, Timeline, Consumes, Gear, Loot and
  Events.
  The whole-run Loot, Consumes, Deaths and Utility tabs reuse the same shared
  panels and renderers as the other views. Consumes, Deaths and Utility wait
  until every fight has resolved using the normal pull queue and progress
  text; Summary still appears and updates while fights parse, and Loot renders
  without waiting for parses. Loot stays hidden when there is no loot and a
  live update adds it without changing the active tab. The tab strip follows
  the usual tablist roles, arrow/Home/End keys and `aria-selected`/tabpanel
  wiring. Live updates keep the active tab, scroll position, open items and
  the selected Consumes view.
- **Trash stretches.** A trash stretch is the log between bosses in one
  dungeon run, with its own number space 1..999 per report, separate from
  pull numbers. The fight rail shows trash entries in time order between the
  bosses, visually quieter, named "Trash" with its duration; opening one
  gives the usual Damage & Healing, Utility, Death Log, Timeline, Consumes,
  Gear and Events pages (no Loot tab) and `#trash=N` links. Trash logs have no
  encounter lines: the parser returns one stretch with `name: null`,
  `boss: false`, `kill: false` and a fighting-time duration. Fighting time is
  the sum of combat spans where consecutive combat events are no more than
  15 seconds apart; gaps over 15 seconds without combat are excluded, and
  DPS/HPS and the timeline use that fighting time instead of wall time. Pets,
  feign death and Spirit of Redemption death correction use the same parser
  paths as bosses.
- **Run overview Bosses / Trash / All switch.** When a report has trash, the
  overview shows a Bosses / Trash / All switch on Summary, Consumes, Deaths
  and Utility. It defaults to Bosses and every Bosses number is the same as
  before (test-covered). The choice is kept in the URL query as
  `?scope=trash` or `?scope=all` (absent for Bosses). Trash raw logs are never
  downloaded or parsed while the report stays in Bosses mode; switching to
  Trash or All, or opening a trash page, fetches and parses the needed
  stretches through the same capped browser worker and cache. Gear and Loot
  stay boss-oriented: Gear shows the latest boss gear and world buffs, and
  Loot already groups boss drops plus the trailing "Trash and other" group.
  Old reports without trash show no switch and look unchanged.
- **Overlapping boss pulls in Run overview.** When two uploaded boss pulls
  overlap in wall time, each pull page stays unchanged, but Run overview
  counts each shared second once across damage, healing, deaths, consumables,
  utility timed counts and the combined timeline: the earlier pull owns the
  shared window and the later pull's overview copy subtracts the events in
  it. Normal non-overlapping reports are unchanged.
- Hash links encode the view and non-default tab: `#overview` (Summary),
  `#overview/<tab>`, `#pull=N` (Damage & Healing), `#pull=N/<tab>`, and
  `#all`, `#kills`, `#wipes`, `#trash=N` (a trash stretch's own pages), `#<view>/<tab>`. Tab tokens are `summary`,
  `meters`, `loot`, `consumes`, `gear`, `utility`, `deathlog` (alias
  `deaths`), `timeline` and `events`. Gear links may append `/player=<url-encoded name>`
  to open that player's row, for example `#pull=2/gear/player=Thraxx-Nebula-US`. Default tabs are omitted from the hash. Tab changes
  push history entries so back and forward work, and old All Combat URLs for
  moved tabs (`#all/utility`, `#all/consumes`, `#all/deathlog`, `#all/loot`)
  open the matching overview tab.
- `GET /api/raids/:raidId` returns per-fight list metadata (`pull`, `size`,
  `etag`, `uploaded`, `boss`, `zone`, `result`, `startMs`, `durationMs`),
  each pull's `roster`, the `trash` stretches, plus `now`, `heartbeatAt`,
  `heartbeatEnded` and `live` for the report LIVE badge. It uses the same
  single raid list as the session list; empty legacy metadata is shown as
  Unknown, never guessed. Trash entries do not change pull numbers, kills,
  wipes or session-list counts.
- `GET /api/raids/:raidId/pulls/:n/raw` streams the stored gzip bytes directly
  from R2 (no Worker decompression/recompression; `encodeBody: "manual"`,
  `Content-Type: application/gzip`, no `Content-Encoding`) with `ETag`/
  `If-None-Match` (304), `X-Content-Type-Options: nosniff`,
  `Content-Disposition: attachment`, `X-Robots-Tag: noindex, nofollow` and
  `Referrer-Policy: no-referrer`.

## R2 storage layout and operation budget

Objects are stored in the `LOGS` bucket:

- `raids/<raidId>/record.json`: claim record (`v`, `created`, `editKeyHash`,
  optional anchor pointer).
- `raids/<raidId>/pulls/<nnn>.txt.gz`: gzipped raw pull bytes plus summary
  metadata (`v`, `boss`, `zone`, `res`, `start`, `dur`, `end`, `fp`).
- `raids/<raidId>/trash/<nnn>.txt.gz`: gzipped raw trash stretch bytes plus
  metadata (`v`, `start`, `end`, `map`, `fp`, optional roster `r`); separate
  numbering from pulls, listed in time order as `trash: [{n,startMs,endMs,size}]`.
- `sessions/<invertedStart>-<raidId>.json`: session anchor with metadata used
  for the public list. Anchor metadata also carries the precomputed raid
  summary in `sum`: either compact summary JSON when it fits the 8000-byte
  metadata budget, or `o:<16hex>` pointing at
  `summaries/<raidId>/<token>.json` for the rare oversized summary. A summary
  over the 64 KiB object cap stores `sum="x"` and falls back to bounded
  aggregation.
- `summaries/<raidId>/<token>.json`: oversized summary object (JSON) referenced
  by the anchor marker. Writes use a fresh token and only become visible after
  the conditional anchor update; the previous object is deleted after success.
- `live/<invertedStart>-<raidId>.json`: heartbeat mirror read by the session
  list; metadata has `v="1"`, `raid`, `at=<server ms>`, `ended="0"|"1"`.
  Heartbeats write this and `status.json` without touching the summary anchor.
- `presence/<presenceId>.json`: one active presence placeholder/visit per
  stream (`presenceId` 32 lowercase hex). Metadata has `v="1"`, `raid` (target
  report id), `map`, `zone`, `visit`, `state` (`waiting|waiting_next|fighting`),
  `boss`, `enc`, `start`, `up` (`0|1`, boss of this visit uploaded), `at`,
  `kh` (SHA-256 of the edit key for the claim) and `r` (roster JSON, same
  validation as pull rosters). Presence custom metadata is guaranteed to fit
  the 2048-byte R2 limit by dropping roster entries first (zone/boss/fields
  stay). An uploaded presence cannot be retargeted by a normal PUT; only an
  upload to another report with the presence headers can move it. The session
  list reads all active presence in one `list` with prefix `presence/`
  (following at most 4 cursors); expired objects (`at` older than 3 minutes)
  are ignored by timestamp and cleaned up on later creates. An unattached
  placeholder naming an existing report marks that older report
  `liveBlocked: true` and `live: false` so one player never shows two LIVE
  rows; the placeholder remains visible until the visit boss uploads.
- `fingerprints/<64hex>.json`: duplicate-upload index pointing at a raid.
- `usage/shard/<nn>.json`: 64 fixed anonymous usage shard counters.
- `raids/<raidId>/status.json`: tiny heartbeat object; metadata has `v="1"`,
  `at=<server ms>`, `ended="0"|"1"`. Written only for an existing raid
  record with the matching edit key; never creates a record.
- `raids/<raidId>/rosters/<nnn>.json`: one roster per stored pull; metadata has
  `v="1"`, `r=<compact JSON [[name,class],...]>` (at most 3000 bytes, sorted by
  class then name). The session roster is the union across its fight rosters.
- `raids/<raidId>/loot.json`: optional loot document for the whole report,
  `{"v":1,"items":[...]}` with only the fields below. Written by the edit-key
  holder and merged as a union with the existing object; missing or shrunk
  addon data never removes items already stored.

One `list` with prefix `raids/<raidId>/` returns pull and trash metadata,
`record.json`, rosters, `status.json` and loot version (etag) in a single Class A operation
(following R2 cursors with `include: ["customMetadata"]` for raids past 1000
keys). `GET /api/raids/:raidId` uses the same single list and includes
`lootVersion` (`null` or the loot object's etag); the session list response is
not changed. Polling the report listing therefore costs no extra R2 reads, and
the page fetches `GET /api/raids/:raidId/loot` only when `lootVersion` changes.

## Loot matching and stored shape

- Source: `Logs/General.log` (lines tagged by CombatScribeLive) and
  `SavedVariables/CombatScribeLive.lua` (`CombatScribeLiveDB.recent`) are the
  primary loot source; `SavedVariables/OneForAll.lua` (`OneForAllCharDB.runs`)
  is the fallback. The helper reads every character file on the PC and never
  executes Lua; parse failures (including mid-write files), oversized files or
  missing files keep already-known records and retry later. `General.log`
  lines are accepted only when the tag, version, session, sequence, part
  numbering and checksum validate; split parts are reassembled, half-written
  lines wait for a newline, an emptied/rotated file restarts at offset 0, and
  filler lines are ignored. The log line timestamp needs no year because
  records carry their own Unix time. Stream reads existing lines at startup;
  `upload` and `loot` read the SavedVariables backup and existing log.
- Each OneForAll run is matched to uploaded reports by boss name and run kill
  time (`run.ts` or old non-`clk` `run.t0` plus the kill duration), within five
  minutes. Boss drops are rolls starting from 1 s before to 15 s after a
  killer's `ENCOUNTER_END` (`roll.t * 1000` Unix ms against the local log
  timestamp converted through the machine timezone/DST); other rolls in a
  matched run are Trash and other for that report. In the full real data 54
  boss drops fell within 15 s (53 at 0-3.6 s and one late drop at 10.9 s) and
  the next closest roll was at 27.0 s (see the helper README for the measured
  distribution). An addon run that matches no uploaded report is dropped. If
  one addon run merged two reports we split, boss drops go to the report whose
  kill they follow and other rolls split at the midpoint between the two
  reports' matched kills. Duplicate rolls seen in several characters' files
  are merged by item/time/pull with players and classes unioned. `t` is Unix
  time while combat logs are local wall clock; conversion uses the local zone
  and DST, tested under a non-UTC `TZ`.
- CombatScribeLive records carry evidence of only one server/session visit:
  map id, visit id and Unix ms. The helper stores the instance map id on each
  report record. Addon records match a report only when map id is known and
  equal; kills use the same -1..+15 s window, pending kills attach with source
  right away, other records of a visit whose kill/pending matched follow that
  report, otherwise time must fit from first fight start -15 min to last
  fight end +15 min, split between two same-map reports at the midpoint
  between the previous report's last kill end and the next report's first
  kill end. Records fitting no report are dropped. Unrolled items have a
  receiver in `winner`, no players and `rollId: null`; the page shows
  "Received, no roll" when expanded.
- Stored JSON: `{"v":1,"items":[{"id","name","quality","rollAt","rollId","source","pull","winner","players":[{"name","class","choice","roll"}]}]}`
  where `quality` is 0-6, `rollAt` is Unix milliseconds, `rollId` is the
  addon roll ID or `null` for unrolled items or old rolls without one,
  `source` is a boss name for a drop after a kill with no uploaded
  combat-log pull (or `null`), `pull` is the kill pull number or `null` for
  Trash and other or source groups, `winner` is the receiver/winner name or
  `null` (unrolled items have a receiver in `winner` and an empty `players`
  list), class is the nine lowercase class names or `null`, choice is
  `need|greed|de|pass` or `null`, and roll is 1-100 or `null`. The Worker
  rejects any extra field, wrong type or value, over 256 KiB, over 200 items
  or over 40 players per item with 400/413. `PUT /api/raids/:raidId/loot`
  requires an existing raid record and its `X-Edit-Key`, uses the same upload
  rate limiter and anonymous storage caps, and merges with the stored
  document using conditional R2 writes so concurrent writers cannot lose
  items. Identity is item id + roll time + roll ID; `pull` and `source` are
  not identity and a real pull always wins over `null` (and clears or ignores
  `source`). Two non-null items with the same item id, roll id and roll times
  within 3 seconds are the same drop from different sources (addon vs
  OneForAll), merged deterministically keeping the earliest time; repeated
  roll IDs in later sessions are farther apart and stay separate. Items
  without a roll ID are kept apart by their order among identical item/time
  entries in the same document (stable when re-sent). `source` merges
  deterministically (non-null wins; two names choose the lexicographically
  smaller) and is cleared once a pull is known. It is idempotent
  (`changed:false` when the canonical union is unchanged).
- OneForAll rolls that follow a kill still waiting in the pending upload
  queue are deferred until the next check after the pull uploads, so they are
  stored once on its real pull. OneForAll rolls after an addon kill that
  Forever never logged as an encounter (or whose pull is unknown) get that
  boss name in `source` with `pull: null`; a later real pull replaces the null
  pull and clears the source. CombatScribeLive records require a known map id
  equal to the report's map id; kills use the -1..+15 s window, pending kills
  attach immediately with the pending boss name as `source` and `pull: null`,
  other records of a visit whose kill/pending matched follow that report, and
  otherwise time must fit first fight start -15 min to last fight end +15 min
  (same-map reports split at the midpoint between kill ends); records fitting
  none are dropped. When both the addon and OneForAll have the same drop,
  within 3 s and with the same roll ID, they merge once keeping the OneForAll
  identity/time. Inside an item a bare first player name merges with exactly
  one matching full name when choice and roll agree or are missing. Roll IDs
  are unique within a run but repeat between game sessions, so they are only
  used together with item id and roll time.
  `GET /api/raids/:raidId/loot` is public, `no-store`, and 404 when no loot
  exists. The page lists loot by boss pull in kill order, places source groups
  (addon bosses not in the combat log) by roll time among the bosses with a
  small "not in combat log" note, then Trash and other last; two source kills
  of the same name minutes apart stay separate groups. It shows each kill's
  drops with winner, colours quality and class, expands to everyone's
  choice/roll highest first, handles all passed and shows Still rolling only
  for an incomplete roll under five minutes old (older ones say No winner
  recorded), filters to the selected boss in pull view, keeps expanded items
  open across live loot updates, and hides the tab when there is no loot.

### Raid summaries and list reads

Uploading a pull recomputes the raid summary from its bounded raid list and
writes it with an etag-conditional anchor put; each attempt reads the anchor
etag before listing the raid, and each write changes the anchor body with a
random revision because a single-part R2 etag is only the MD5 of the body
(not custom metadata). Refused writes retry from a fresh head/list, so two
racing uploads cannot lose a fight or an updated roster. Re-uploading a pull
therefore refreshes the summary immediately. If all retries fail or the
refresh throws after the pull was stored, a best-effort conditional write
removes the summary so the next read aggregates from the raid list and
backfills immediately instead of trusting stale metadata for five minutes.

`GET /api/sessions` normally spends one Class A list on `sessions/` anchor
metadata, one Class A list on the matching `live/` range and one Class A list
on `presence/`, and no per-raid lists or reads. The presence list is one call
regardless of how many placeholders exist. Per hour of play inside an instance
the helper sends about 60 keep-alive presence writes (each a Class B `head`
and Class A conditional `put`), plus event/roster changes (debounced group
changes at most one a minute, two per boss encounter, enter/leave, and one
upload attachment per boss), so roughly 120-250 Class A writes and 60-120
Class B reads per hour plus 1 Class A list per uncached session-list origin
(at most 1 per 15 s, plus upload/presence change invalidations). Legacy anchors without `sum` fall back to the previous bounded
per-raid aggregation, then gain a conditional summary and live mirror (at most
20 backfilled entries per request). A stale summary (older than 5 minutes) is
revalidated from its raid list, at most one oldest-stale entry per uncached
origin request; re-uploads and summary-object/marker corruption repair
immediately, while direct R2 edits or deletions can remain reflected in list
metadata for at most the 5-minute trust window plus page rotation. Summaries
of deleted pulls are repaired by the same rotation; if all pulls of a raid
are deleted, revalidation removes its summary and the raid disappears from the
list. Summary objects of removed raids are left for normal R2 cleanup.

### Shared list cache

`GET /api/sessions` and `GET /api/raids/:raidId` sit behind a 15 second shared
cache keyed by path and query string. Two layers cover both deployment styles:
Workers Cache (`"cache": { "enabled": true }` in `wrangler.example.jsonc`)
caches cacheable `Cache-Control: public, max-age=0, s-maxage=15` responses on
any hostname including `*.workers.dev`, while the Cache API (`caches.default`)
also works on custom domains and routes. Cache hits still count as Worker
requests, but Workers Cache hits skip Worker execution and consume no CPU;
Cache API hits run the Worker briefly but do no R2 work. Uploads and
heartbeats purge/delete both layers, only status 200 responses are stored, and
every cache failure falls through to the origin. Error responses are never
cached. `?fresh=<ms>` bypasses the cache for focus and upload refreshes, but
the bypass is rate limited on the create limiter (10 per minute per hashed
client address, keyed separately from creates); denied bypass requests serve
the canonical shared-cache path with `Cache-Control: no-store`. Uploads
invalidate the shared cache, so the uploader still sees their own new run
immediately even when a bypass is denied.

### Cost shape for the target workload

Assumptions: one 4 hour raid night with 20 pulls, 40 people with a report
open and 10 with the session list open for all 4 hours, heartbeats every 60
seconds while live (240), 20 sessions in the bounded session-list page
(`SESSION_PAGE_SIZE`), and 3 nights per week (13 nights per month). Static
page assets and one-time page loads are excluded; they are negligible next
to polling. A report poll costs 1 Class A list (single raid list), and a
session-list origin computation costs 2 Class A lists (anchor metadata plus
the matching `live/` range) when summaries are present, with an extra Class B
get only for an oversized summary object. Legacy upgrades and the 5-minute
stale-summary revalidation are bounded one-time/background work. Shared cache
origins are bounded by one computation per 15 seconds per endpoint plus at
most one after each heartbeat invalidation, and 40 report viewers share one
`/api/raids/:raidId` cache entry.

| Metric | Before / raid night | After / raid night | Before / month | After / month | Free limit |
| --- | ---: | ---: | ---: | ---: | --- |
| Worker requests | 121,060 | 44,260 | 1,573,780 | 575,380 | 100,000 per day |
| R2 Class A (writes + lists) | 485,125 | 4,205 | 6,306,625 | 54,665 | 1,000,000 per month |
| R2 Class B (reads) | 1,119 | 1,139 | 14,547 | 14,807 | 10,000,000 per month |
| CPU per invocation | Local workerd synthetic only (not production): 20-session page x 20 pulls x 40-player rosters, 50-request mean 35.8 ms baseline vs 8.3 ms summary path (p50 31.4 vs 7.5 ms, p90 41.5 vs 10.0 ms, p99 54.4 vs 14.8 ms); see note | Cache hits ~0 ms (Workers Cache); local upload mean 13.3 ms baseline vs 17.3 ms with summary refresh (same local overhead) | Local synthetic only (not production) | Local synthetic only (not production) | 10 ms per invocation |

Details behind the totals: before, report polling is 115,200 requests at 5
seconds each with 2 Class A lists (pulls + rosters) = 230,400, and the
session list is 4,800 requests at 30 seconds with 53 lists = 254,400.
After, report polling is 38,400 requests at 15 seconds with at most 1,200
origin computations (960 at one per 15 seconds + 240 heartbeat invalidations)
= 1,200 Class A lists; the session list is 4,800 requests at 30 seconds with
at most 1,200 origin computations x 2 lists = 2,400; 240 heartbeats write
`status.json` + `live/` (480 Class A); and 20 uploads add a bounded raid list
+ conditional anchor summary put (125 Class A total vs 85 before). Raw pull
loads (40 viewers x 20 pulls = 800 Class B), 20 uploads (85 Class A + 99
Class B, the extra 20 Class B being summary-refresh anchor heads), and 240
heartbeats (240 Class B) complete the totals. Before exceeds the 100,000
request/day free cap on a raid night and uses about 6.3M of the 1M monthly
Class A allowance (overage is billed); after is under both, at about 5.5% of
the monthly Class A allowance, with Class B far under its free allowance.
R2 overage is billed if usage grows past the free tier.

CPU figures are **local workerd/wrangler synthetic measurements, not
production measurements**: the harness replayed the same 20-raid x 20-pull x
40-player state in the same workerd with real local R2 emulation and includes
local dev/emulation overhead (a trivial route costs ~2.9 ms locally). The
production 10 ms CPU limit applies per Cloudflare invocation; actual
production CPU must be checked in Cloudflare metrics, and the local values
above are useful only for relative comparisons (baseline vs summary path).
The summary refresh adds ~0.2 ms of JS work per upload in the in-workerd
harness; the rest of the upload delta is local R2 emulation ops. Workers Cache
hits skip Worker execution entirely.

## Upload contract and what the server verifies

`PUT /api/raids/:raidId/pulls/:n`

- `raidId`: exactly 32 lowercase hex characters. Knowing it allows viewing
  the report; changing pulls requires the raid's `X-Edit-Key` (32 lowercase
  hex characters). The first upload to an unused raid id claims it with that
  key; later uploads need the same key. `Authorization` is ignored. Missing or
  wrong keys, old owner-only records, legacy pulls without a record and
  cross-origin requests store nothing. With `PUBLIC_UPLOADS=false` every
  upload is refused with 403.
- `n`: integer 1-999, in the URL without padding. Stored key is
  `raids/<raidId>/pulls/<nnn>.txt.gz`.
- Body: gzip of one pull's raw UTF-8 log text, at most 8 MiB compressed. For
  requests with `Content-Length`, the Worker checks only the fixed-size prefix
  needed for validation via a tee branch, then streams the original body
  directly into R2 with its known length; short, over-limit or aborted bodies
  leave no partial object and never overwrite an existing pull. Chunked bodies
  without `Content-Length` use the bounded buffer fallback (8 MiB cap).
- Upload summary headers, all four together and strictly validated:
  `X-Pull-Result: kill|wipe`, `X-Pull-Duration-Ms` (non-negative integer,
  <= 24 h), `X-Pull-End: 1`, `X-Pull-Fingerprint` (64 lowercase hex).
  All four must be present and valid; partial/invalid sets are rejected with
  400 and the payload is never echoed. There is no headerless upload path.
- The Worker decompresses only a fixed prefix (up to 1 MiB) to check gzip,
  valid UTF-8, a Forever first line and to read `ZONE_CHANGE`,
  `ENCOUNTER_START` (boss, start timestamp) from the log itself. Helper
  context lines that push `ENCOUNTER_START` past 64 KiB up to the 1 MiB prefix
  cap are accepted; larger prefixes are rejected without decompressing the
  rest. The Worker does not parse the full pull and does not verify the
  compressed tail, full UTF-8 after `ENCOUNTER_START`, the 32 MiB decompressed
  cap (enforced in the browser), or that `ENCOUNTER_END` matches the start.
  A dishonest uploader could claim a result/duration/fingerprint/end that does
  not match the log, store a gzip bomb up to 8 MiB compressed (the browser
  rejects it over 32 MiB decompressed), or store corrupt tail bytes; the
  viewer parse wins over stored summary metadata when it disagrees.
- The list/rail metadata and session aggregation use the uploader-declared
  result/duration/fingerprint (plus log-derived zone/boss/start) from R2
  custom metadata, capped/cleaned below the 8 KB metadata limit. Session
  anchors and fingerprint indexes skip empty legacy fingerprints.
- Re-uploading a pull replaces the raw object; the etag changes and browser
  caches keyed on the old etag are bypassed.

- Optional `X-Presence-Id` (32 lowercase hex) and `X-Presence-Key` (the
  placeholder's edit key) attach that visit to the uploaded pull in the same
  Worker request: the presence object must already exist, the presence key
  (or the upload key) must match its stored hash, and then it is retargeted to
  this raid, marked uploaded and re-keyed to the upload key before the response
  and cache invalidation. Invalid/mismatched headers are ignored without
  failing the pull upload.
- Optional `X-Pull-Roster`: percent-encoded JSON array of `[name, class]`
  pairs from the real parser. Names allow Unicode letters/marks/numbers plus
  apostrophe, hyphen and inner spaces, up to 32 code points and 64 UTF-8
  bytes; classes are the nine report classes (`warrior`, `paladin`, `hunter`,
  `rogue`, `priest`, `shaman`, `mage`, `warlock`, `druid`). Invalid entries
  are dropped, the count is capped at 40, the stored value at 3000 bytes and
  a malformed header is ignored without failing the pull upload.

Success: `201` with `{"ok":true,"pull":n,"size":<stored bytes>,"etag":"\"<md5>\""}`.

Other routes:

- `GET /api/raids/:raidId` -> `{"pulls":[{pull,size,etag,uploaded,boss,zone,result,startMs,durationMs,roster}],trash:[{n,startMs,endMs,size}],now,heartbeatAt,heartbeatEnded,live,lootVersion}`
  pulls sorted by pull number, trash sorted by start time, cached for 15
  seconds (bypass with `?fresh=<ms>`). Unknown raids return an empty list.
- `PUT /api/raids/:raidId/trash/:n`: stores one trash stretch (n 1..999,
  `raids/<raidId>/trash/<nnn>.txt.gz`). `X-Edit-Key` must match an existing
  report that already has a boss upload (a fresh or pull-less report is 409,
  a wrong key 403); the same upload rate limiter and anonymous daily/total
  byte caps are used, with 413 over 8 MiB compressed. Required headers are
  `X-Trash-Start-Ms`, `X-Trash-End-Ms` (non-negative ms with end >= start),
  `X-Trash-Map` (non-negative integer) and `X-Trash-Fingerprint` (64 lowercase
  hex sha256 of the uncompressed body); `X-Pull-Roster` is validated like a
  pull roster. The body is gzip of the COMBAT_LOG_VERSION line plus the same
  context prefix a pull gets, then the raw log lines without any
  ENCOUNTER_START/END line. The Worker validates only the fixed 1 MiB prefix
  (gzip, UTF-8, Forever first line, COMBAT_LOG_VERSION first line, no
  encounter lines). Success is 200 `{"ok":true,"trash":n,"size":...,"etag":...}`;
  sending the same n and fingerprint again is idempotent 200 with the stored
  object, while the same n with another fingerprint is 409. Repeated
  conditional-write failure is 503.
- `GET /api/raids/:raidId/trash/:n/raw` streams the stored gzip bytes with the
  same headers, ETag/304, 404 and 405 behaviour as a pull raw route.
  `GET /api/raids/:raidId/trash/:n` returns 405 with `Allow: PUT`.
- `PUT /api/raids/:raidId/loot`: `X-Edit-Key` required, JSON body per the
  stored shape above, strict validation and caps (256 KiB, 200 items, 40
  players), existing raid record only, upload rate limiter and anonymous
  storage caps, deterministic union merge with conditional R2 retries (same
  item id + non-null roll id within 3 s merges as one source drop),
  idempotent. `GET /api/raids/:raidId/loot` returns the stored document
  publicly (`no-store`) or 404. Loot writes invalidate the raid's shared list
  cache entry so `lootVersion` advances; session list reads ignore loot
  objects.
- `POST /api/raids/:raidId/heartbeat`: `X-Edit-Key` required, body is exactly
  `{"state":"live"}` or `{"state":"ended"}` (at most 64 bytes, no other
  fields, server clock only), rate limited via the upload rate binding. It
  returns 403 for an unclaimed raid, an old owner-only record, a wrong key or
  when `PUBLIC_UPLOADS=false`; it never creates or claims a raid. Success is
  `200 {"ok":true,"state":"live|ended","serverNow":<ms>}`.
- `PUT /api/presence/:presenceId` with `X-Edit-Key` sets or refreshes one
  presence object. `DELETE /api/presence/:presenceId` clears it idempotently.
  First write claims the placeholder with the key hash; later writes require
  the same key, cross-origin writes and `PUBLIC_UPLOADS=false` are refused, and
  a placeholder pointing at an existing report requires that report's edit key.
  Bodies are strict JSON of exactly `{raid,map,zone,visit,state,boss,encounter,
  roster,fightMs,uploaded}`, at most 4096 bytes; fields are strictly validated,
  rosters use the 40-player report name/class rules, `uploaded:true` requires
  an existing report and matching key, a server clock stamps `at`/fight start,
  and at most 50 active placeholders may exist. Presence writes use the upload
  rate limiter with the `presence` action prefix and invalidate the session
  cache only when visible fields change.
- `GET /api/sessions` returns `{sessions, placeholders, nextCursor, now}`, cached for 15
  seconds (bypass with `?fresh=<ms>`). Each session includes `live`,
  `heartbeatAt`, `heartbeatEnded`, `lastBossEndMs`, `bossResults` (per-boss
  kills/wipes) and the union `roster` (`[{name,class}]`, sorted by class then
  name). The page computes live status and the "last boss N min ago" text
  from the server `now` value, not the viewer's clock. `placeholders` lists
  active, unattached visits as `{presenceId, zone, mapId, state, boss,
  startedAt, roster, updatedAt}` (never a link or report id). A session whose
  visit has uploaded a boss gains `presence: {state, boss, startedAt,
  encounterId}` and `live: true`; it does not also appear in `placeholders`.
- `GET /api/sessions/check?fp=...`, `GET /api/config`, `GET /r/:raidId`,
  `GET /`, `GET /favicon.svg`, `GET /assets/class-icons/:class.png`,
  `GET /assets/fonts/*` keep their public behavior; sessions list aggregate
  stored pull metadata. `GET /api/raids/:raidId` also includes each pull's
  `roster` (`[{name,class}]`) and `uploaded` remains the R2 upload time.
- There are no server-side parsed routes. `GET /api/raids/:raidId/pulls/:n`
  returns 405 with `Allow: PUT`, and no parser wasm is bundled or run in the
  Worker.

## Known limits

- Nothing here creates the R2 bucket or deploys for you.
- Viewing has no auth beyond the 128-bit raid id in the URL. Public session
  listing and browser uploads are open by design; abuse limits are approximate
  and there is no account system.
- The browser parser cap is 32 MiB decompressed / 8 MiB compressed. Streaming
  avoids a raw-log copy in JS/wasm, but parser `LogData` grows with the pull;
  the worker keeps at most the active pull state (one fight), not all fights.
- Upload validation only checks the fixed prefix; chunked uploads without
  `Content-Length` buffer up to 8 MiB. Trash uploads are buffered up to the
  same 8 MiB compressed cap and only their 1 MiB prefix is validated. The
  browser enforces full gzip/UTF-8/32 MiB limits when parsing pulls or trash.
  Anonymous daily/total byte caps count stored trash gzip bytes too, and
  unchanged duplicate trash uploads do not add usage.
- IndexedDB cache is bounded (64 MiB, LRU) and fail-open; private windows or
  full storage simply disable persistent caching for that session.
- Loot matching is heuristic: OneForAll keeps at most 100 runs/60 rolls per
  run; its rolls that match no uploaded report are dropped, and a roll that a
  player opened much later than 15 s after a kill is treated as Trash and
  other. CombatScribeLive records have no run kill list, so non-kill drops use
  the stored map id plus visit/time rule (15 minute margins around the
  report's fights) and drop when none fits; old report records without a map
  id do not accept addon records. The helper keeps at most 64 recent report
  records for late loot; older keys are pruned. Roll IDs come from the game's
  `START_LOOT_ROLL`; the addon stores them verbatim, they are unique within a
  run and reset or repeat between play sessions. The addon keeps the newest
  200 completed records in SavedVariables; `General.log` is read up to 16 MiB
  from the end on first look and lines longer than 128 KiB are dropped.
  Real-client language strings, event ordering, logging rate limits,
  loot-history link id meaning and SavedVariables write timing still need
  verification in the game.

## Licences

- CombatScribe parser: MIT (`parser/LICENSE`).
- wowdps test fixture licence: MIT
  (`parser/third_party/wowdps-LICENSE-MIT`).
- OpenMono font: SIL Open Font License
  (`worker/src/fonts/OpenMono-OFL`).
- Gear lookup data at deploy time: EverlookDB data downloads
  (<https://everlookdb.com/data.html>), built into git-ignored assets; see
  EverlookDB's credits and licences page
  (<https://everlookdb.com/credits.html>). WoW: Forever game content, item,
  enchant and spell names belong to Blizzard Entertainment. The committed
  `worker/data/gear-traits.json` only maps client talent entry ids to spell
  ids and max ranks.
- The rest of CombatScribe: MIT (root `LICENSE`).
