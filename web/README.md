# CombatScribe live web version

A self-hosted web version of CombatScribe's parser for World of Warcraft:
Forever combat logs. Three pieces:

- `parser/`: the CombatScribe Blood parser compiled to WebAssembly, plus a
  streaming JSON wrapper and extra report data for the browser UI.
- `worker/`: a Cloudflare Worker that stores one gzipped raw file per boss pull
  in R2, parses pulls on demand with the wasm parser, and serves a public
  session list, browser upload and report pages.
- `helper/`: a Blood command-line program that follows a live combat log,
  splits boss pulls, prepends the context lines the parser needs, and uploads
  each finished pull to the Worker.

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
  src/index.ts     API routes, upload handlers, R2, wasm driver, class icons
  src/home.ts      / session list and browser upload shell
  src/report.ts    /r/:raidId report shell; src/client/ holds styles and scripts
  test/            Worker HTTP, browser and unit tests
helper/            Blood live-log tailer and uploader
```

## Build the parser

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
still run. `node test/screenshots.mjs` captures UI states into a temp dir when
Chromium is available.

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

## Deploy to your own Cloudflare account

1. Create an R2 bucket in your account (the example uses
   `combatscribe-dev-logs`; use the same name in your config).
2. Copy the example config and edit it:

   ```sh
   cd web/worker
   cp wrangler.example.jsonc wrangler.jsonc
   ```

   Set `account_id` to your account id, set `r2_buckets[0].bucket_name` to
   your bucket, pick unique positive `ratelimits` namespace ids, and
   optionally add a custom-domain `routes` entry. Set `PUBLIC_UPLOADS` to
   `"false"` if you want to close browser uploads.
3. Set the ingest token secret and deploy:

   ```sh
   npx wrangler secret put INGEST_TOKEN
   npm run dev -- --remote   # optional check
   npx wrangler deploy
   ```

4. Build the helper and point it at your deployment:

   ```sh
   cd web/helper
   BLOOD=/path/to/blood BLOOD_CC=clang HOME=/some/writable/home ./build.sh
   ./out/helper "/path/to/WoW/Logs" \
     --url https://your-worker.example \
     --token-file /path/to/token-file
   ```

   The token file must contain the same `INGEST_TOKEN` secret. The helper
   prints the report link after each upload. Keep the built helper binary out
   of git.

## Licences

- CombatScribe parser: MIT (`parser/LICENSE`).
- wowdps test fixture licence: MIT
  (`parser/third_party/wowdps-LICENSE-MIT`).
- OpenMono font: SIL Open Font License
  (`worker/src/fonts/OpenMono-OFL`).
- The rest of CombatScribe: MIT (root `LICENSE`).
