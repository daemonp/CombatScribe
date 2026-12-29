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

## Privacy and access

- **Everything is public by default.** `GET /` lists all sessions (zone, time,
  bosses with per-boss kills/wipes, fight time, player roster and live
  heartbeat state) and links to reports. Anyone with a report URL
  (`/r/<raidId>`) can view that raid, including all player and pet **character
  names**, abilities, damage, healing, deaths and event logs. The session list
  refreshes quietly about every 30 seconds while the tab is visible.
- **Uploads are open by default** (`PUBLIC_UPLOADS: "true"` in
  `worker/wrangler.example.jsonc`). Set `"PUBLIC_UPLOADS": "false"` in your
  `wrangler.jsonc` and redeploy to make the service read-only: all uploads
  and heartbeats from the browser and helper are refused and the home page
  shows "Public uploads are currently closed". Existing sessions stay listed
  and viewable.
- **Uploads are public data.** Browser and helper uploads only include boss
  fights, not trash, but uploaded pulls contain combat log text including
  character names. Anyone with the report link or the session list can read
  them. There is no sign-in, and `noindex` headers are not access control.
- Only logs from the selected boss pulls are kept in R2; the full log file is
  never uploaded. Uploads are rate-limited per Cloudflare location and capped
  per day/total. Each raid is claimed by the first upload's `X-Edit-Key`; the
  Worker stores only its SHA-256 hash. Rosters are validated untrusted input
  (max 40 players, name and class whitelist) and only ever rendered as text.
- **Live status is a heartbeat, not a guess.** `helper stream` posts a
  heartbeat about every 60 seconds only after the raid is claimed and only
  while the combat log has grown in the last ten minutes. A session is live
  when its heartbeat is under three minutes old and not ended. Browser uploads
  and `helper upload` are never live.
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
  public/assets/   committed hashed wasm, parser worker, report/home scripts and styles
  public/_headers  immutable cache headers for hashed assets
  src/index.ts     API routes, upload prefix check/streaming storage, raw GET, list
  src/logmeta.ts   bounded gzip/UTF-8/Forever upload prefix scanner
  src/home.ts      / HTML shell (external hashed home script/styles)
  src/report.ts    /r/:raidId HTML shell (external hashed report script/styles)
  src/client/      report/home scripts, styles, markup, pull cutter
  src/browser/     browser parser Web Worker and main-thread parser/cache runtime
  test/            Worker HTTP, browser and unit tests
helper/            Blood live-log tailer and uploader
  stage-src.sh     stages helper/src plus blood/src parser modules for build
```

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
for local development or tests.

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

Then deploy and build the helper:

```sh
cd web/worker
npx wrangler deploy

cd web/helper
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/some/writable/home ./build.sh
./out/helper stream "/path/to/WoW/Logs" \
  --url https://your-worker.example
# or upload one saved log:
./out/helper upload "/path/to/WoWCombatLog.txt" \
  --url https://your-worker.example
```

The helper generates a random 128-bit edit key per raid and stores it only in
the private state file (stream mode). It prints the report link after each
upload and sends the pull summary headers. Keep the built helper binary out of
git.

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
- `GET /api/raids/:raidId` returns per-fight list metadata (`pull`, `size`,
  `etag`, `uploaded`, `boss`, `zone`, `result`, `startMs`, `durationMs`) from
  R2 custom metadata so the rail and pull table render boss/result/duration
  before parsing; empty legacy metadata is shown as Unknown, never guessed.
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
- `sessions/<invertedStart>-<raidId>.json`: immutable session anchor with
  metadata used for the public list.
- `fingerprints/<64hex>.json`: duplicate-upload index pointing at a raid.
- `usage/shard/<nn>.json`: 64 fixed anonymous usage shard counters.
- `heartbeats/<raidId>.json`: tiny heartbeat object; metadata has `v="1"`,
  `at=<server ms>`, `ended="0"|"1"`. Written only for an existing raid
  record with the matching edit key; never creates a record.
- `rosters/<raidId>/<nnn>.json`: one roster per stored pull; metadata has
  `v="1"`, `r=<compact JSON [[name,class],...]>` (at most 3000 bytes). The
  session roster is the union across its fight rosters.

Cost shape, against R2's free tier (1M Class A writes/lists and 10M Class B
reads per month):

- A four-hour raid with a heartbeat every 60 seconds is 240 heartbeats =
  240 Class A writes plus 240 Class B reads (`GET record` to check the key
  hash); about 0.024% of the monthly Class A allowance and 0.0024% of Class B.
- A session list request covering 50 sessions costs 53 R2 list operations
  (1 anchor list, 50 per-session pull-metadata lists, 1 heartbeat list and
  1 roster list); heartbeat and roster state add two list operations in total,
  not one read per session. The heartbeat endpoint is a small body
  parse plus two SHA-256 operations and one record read plus one small write;
  it stays well under 10 ms CPU. Roster parsing at list time is bounded by
  the 3000-byte metadata cap.

The report page does not show a live badge: it polls pull metadata every
five seconds, so adding heartbeat state there would add a per-report R2 read
on every poll.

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

- Optional `X-Pull-Roster`: percent-encoded JSON array of `[name, class]`
  pairs from the real parser. Names allow Unicode letters/marks/numbers plus
  apostrophe, hyphen and inner spaces, up to 32 code points and 64 UTF-8
  bytes; classes are the nine report classes (`warrior`, `paladin`, `hunter`,
  `rogue`, `priest`, `shaman`, `mage`, `warlock`, `druid`). Invalid entries
  are dropped, the count is capped at 40, the stored value at 3000 bytes and
  a malformed header is ignored without failing the pull upload.

Success: `201` with `{"ok":true,"pull":n,"size":<stored bytes>,"etag":"\"<md5>\""}`.

Other routes:

- `GET /api/raids/:raidId` -> `{"pulls":[{pull,size,etag,uploaded,boss,zone,result,startMs,durationMs}]}`
  sorted by pull number. Unknown raids return an empty list.
- `POST /api/raids/:raidId/heartbeat`: `X-Edit-Key` required, body is exactly
  `{"state":"live"}` or `{"state":"ended"}` (at most 64 bytes, no other
  fields, server clock only), rate limited via the upload rate binding. It
  returns 403 for an unclaimed raid, an old owner-only record, a wrong key or
  when `PUBLIC_UPLOADS=false`; it never creates or claims a raid. Success is
  `200 {"ok":true,"state":"live|ended","serverNow":<ms>}`.
- `GET /api/sessions` returns `{sessions, nextCursor, now}`. Each session
  includes `live`, `heartbeatAt`, `heartbeatEnded`, `lastBossEndMs`,
  `bossResults` (per-boss kills/wipes) and the union `roster`
  (`[{name,class}]`). The page computes live status and the "last boss N min
  ago" text from the server `now` value, not the viewer's clock.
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
  `Content-Length` buffer up to 8 MiB. The browser enforces full gzip/UTF-8/32
  MiB limits when parsing.
- IndexedDB cache is bounded (64 MiB, LRU) and fail-open; private windows or
  full storage simply disable persistent caching for that session.

## Licences

- CombatScribe parser: MIT (`parser/LICENSE`).
- wowdps test fixture licence: MIT
  (`parser/third_party/wowdps-LICENSE-MIT`).
- OpenMono font: SIL Open Font License
  (`worker/src/fonts/OpenMono-OFL`).
- The rest of CombatScribe: MIT (root `LICENSE`).
