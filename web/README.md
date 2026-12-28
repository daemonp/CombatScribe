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
  bosses, kills/wipes, fight time) and links to reports. Anyone with a report
  URL (`/r/<raidId>`) can view that raid, including all player and pet
  **character names**, abilities, damage, healing, deaths and event logs.
- **Browser uploads are open by default** (`PUBLIC_UPLOADS: "true"` in
  `worker/wrangler.example.jsonc`). Set `"PUBLIC_UPLOADS": "false"` in your
  `wrangler.jsonc` and redeploy to close anonymous browser uploads; the owner
  `INGEST_TOKEN` still uploads from the helper. The home page then shows
  "Public uploads are currently closed".
- **Uploads are public data.** Browser and helper uploads only include boss
  fights, not trash, but uploaded pulls contain combat log text including
  character names. Anyone with the report link or the session list can read
  them. There is no sign-in, and `noindex` headers are not access control.
- Only logs from the selected boss pulls are kept in R2; the full log file is
  never uploaded. Anonymous uploads are rate-limited per Cloudflare location
  and capped per day/total. The Worker stores only a hash of browser edit keys.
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
cp .dev.vars.example .dev.vars   # optional for dev; put any local dummy token in it
npm run dev                      # http://127.0.0.1:8787
```

`npm run dev` creates `worker/wrangler.jsonc` from
`worker/wrangler.example.jsonc` on first run if it does not exist. Both
`wrangler.jsonc` and `.dev.vars` are gitignored. The Worker reads the ingest
token from the `INGEST_TOKEN` secret binding; a local dummy value is enough for
dev and tests.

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

Helper unit tests need Blood 0.0.20 and clang (see `helper/README.md`):

```sh
cd web/helper
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/some/writable/home \
  /path/to/blood test
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/some/writable/home \
  /path/to/blood check
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/some/writable/home \
  /path/to/blood lint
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
- `vars.PUBLIC_UPLOADS` (`"true"`/`"false"`) and the `INGEST_TOKEN` secret
  (`npx wrangler secret put INGEST_TOKEN`).
- `"observability": {"enabled": false, "logs": {"enabled": false}}`.

Then deploy and build the helper:

```sh
cd web/worker
npx wrangler secret put INGEST_TOKEN
npx wrangler deploy

cd web/helper
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/some/writable/home ./build.sh
./out/helper "/path/to/WoW/Logs" \
  --url https://your-worker.example \
  --token-file /path/to/token-file
```

The token file must contain the same `INGEST_TOKEN` secret. The helper prints
the report link after each upload and sends the pull summary headers. Keep the
built helper binary out of git.

## Browser parsing, static assets and caching

- The Worker no longer parses logs or writes parsed caches. The report page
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
  locally in the worker from the same wasm exports and query semantics as the
  old endpoints (paging/filtering/order/window/type validation), and the
  viewer's parsed result always wins over the stored upload summary when they
  disagree.
- `GET /api/raids/:raidId` returns per-fight list metadata (`pull`, `size`,
  `etag`, `uploaded`, `boss`, `zone`, `result`, `startMs`, `durationMs`) from
  R2 custom metadata so the rail and pull table render boss/result/duration
  before parsing; unknown legacy results are shown as Unknown, never guessed.
- `GET /api/raids/:raidId/pulls/:n/raw` streams the stored gzip bytes directly
  from R2 (no Worker decompression/recompression; `encodeBody: "manual"`,
  `Content-Type: application/gzip`, no `Content-Encoding`) with `ETag`/
  `If-None-Match` (304), `X-Content-Type-Options: nosniff`,
  `Content-Disposition: attachment`, `X-Robots-Tag: noindex, nofollow` and
  `Referrer-Policy: no-referrer`.

## Upload contract and what the server verifies

`PUT /api/raids/:raidId/pulls/:n`

- `raidId`: exactly 32 lowercase hex characters. Knowing it allows viewing
  the report; changing pulls requires `Authorization: Bearer <INGEST_TOKEN>`
  or the browser-created raid's `X-Edit-Key`. Missing/wrong auth or
  cross-origin requests store nothing.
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
  Partial/invalid sets are rejected with 400 and the payload is never echoed.
  Owner-token uploads from older helpers may omit all four (summary stays
  unknown/empty, never guessed); anonymous uploads require all four.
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

Success: `201` with `{"ok":true,"pull":n,"size":<stored bytes>,"etag":"\"<md5>\""}`.

Other routes:

- `GET /api/raids/:raidId` -> `{"pulls":[{pull,size,etag,uploaded,boss,zone,result,startMs,durationMs}]}`
  sorted by pull number. Unknown raids return an empty list.
- `GET /api/sessions`, `GET /api/sessions/check?fp=...`, `GET /api/config`,
  `GET /r/:raidId`, `GET /`, `GET /favicon.svg`,
  `GET /assets/class-icons/:class.png`, `GET /assets/fonts/*` keep their
  public behavior; sessions list aggregate stored pull metadata.
- Server-side parsed/lazy routes (`GET /api/raids/:raidId/pulls/:n`,
  `/detail`, `/timeline`, `/auras`, `/events`, `/deaths`) are removed: GET on
  the pull path returns 405 `Allow: PUT`, the old lazy paths 404, and no
  parser wasm is bundled or run in the Worker.

## Old R2 objects to clean up later

Parsed objects written by older deployments remain in R2 and are no longer
read or written. Their key prefix is:

```
raids/<raidId>/parsed/<nnn>/<old PARSER_VERSION>/
  <etag>.json
  timeline.json
  auras.json
  detail/<sha256(player)>.json
  events/manifest.json
  events/<chunk>.ndjson
```

They can be listed/deleted later with that `raids/.../parsed/` prefix (they are
unreachable from the UI and do not affect new uploads).

## Known limits

- Local development only; nothing here deploys or provisions R2.
- Viewing has no auth beyond the 128-bit raid id in the URL. Public session
  listing and browser uploads are open by design; abuse limits are approximate
  and there is no account system. Cloudflare Access can be plugged into
  `src/identity.ts` later.
- The browser parser cap is 32 MiB decompressed / 8 MiB compressed. Streaming
  avoids a raw-log copy in JS/wasm, but parser `LogData` grows with the pull;
  the worker keeps at most the active pull state (one fight), not all fights.
- Upload validation only checks the fixed prefix; chunked uploads without
  `Content-Length` buffer up to 8 MiB; owner uploads without headers are
  accepted as unknown summaries. The browser enforces full gzip/UTF-8/32 MiB
  limits when parsing.
- IndexedDB cache is bounded (64 MiB, LRU) and fail-open; private windows or
  full storage simply disable persistent caching for that session.
- Local CPU measurements in `/proc` include local workerd HTTP/R2/static-asset
  process work as well as Worker script CPU, so they are not Cloudflare
  production CPU accounting; they show growth/no growth relative to a trivial
  baseline route and a baseline Worker streaming the same body into R2.

## Licences

- CombatScribe parser: MIT (`parser/LICENSE`).
- wowdps test fixture licence: MIT
  (`parser/third_party/wowdps-LICENSE-MIT`).
- OpenMono font: SIL Open Font License
  (`worker/src/fonts/OpenMono-OFL`).
- The rest of CombatScribe: MIT (root `LICENSE`).
