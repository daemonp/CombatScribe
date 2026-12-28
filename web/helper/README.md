# combatscribe-live helper

A small Blood command-line tailer for the newest World of Warcraft: Forever
combat log. It cuts boss pulls, prepends the context lines the parser needs, sends the
upload summary headers (result, duration, end marker, raw-pull SHA-256
fingerprint) and uploads each finished pull as gzipped raw text to the
combatscribe-live Worker. The browser parses pull logs; the Worker only
validates a small prefix and trusts these summary headers.

## Build

Tool paths come from the environment; nothing is hard-coded:

```sh
cd web/helper
BLOOD=/path/to/blood \
BLOOD_CC=clang \
HOME=/writable/home \
./build.sh
# -> helper/out/helper
```

## Run

```sh
helper/out/helper <Logs directory> \
  --url <worker base URL> \
  --token-file <token file> \
  [--from-start] [--new]
```

`<Logs directory>` is the game's `Logs` directory (quote it if it contains
spaces). The helper looks for `WoWCombatLog*.txt`, chooses the newest by
modification time, and polls about once a second.

Options:

- `--url <url>` worker base URL, for example `https://worker.example` or
  `http://127.0.0.1:8787`. Plain `http://` is accepted only for `127.0.0.1`
  and `localhost`; a base URL with a query or fragment is rejected.
- `--token-file <file>` file holding the `INGEST_TOKEN`. Trailing CR/LF is
  stripped; whitespace, quotes, backslashes and control bytes in the token are
  rejected. The helper warns when the token file is readable or writable by
  group/others.
- `--from-start` always starts a new raid id and reads the newest log from the
  top, even when saved state exists, uploading pulls already present in that
  log and future pulls to the new raid. Without it, pulls already finished at
  startup are skipped for a new raid, while a pull already in progress is kept
  and uploaded when it finishes.
- `--new` forces a new raid id even if the last pull was under 4 hours ago.
  Like an expired raid or a missing state, a new raid skips pulls already
  finished at startup (including pulls that finished while the helper was
  stopped, and pulls in a newer log that already existed at startup) unless
  `--from-start` is given.

The report link is printed at start and again after every successful upload
(stdout). Errors and retry notices go to stderr. Uploads use the system `curl`
with `--disable` as its first argument (so `~/.curlrc` cannot enable redirects
or verbose output); Blood's http/TLS packages are not used. The token is
passed to curl through a transient 0600 `--config` file, never argv, output or
the state file. The token file is re-read before every upload attempt, so a
corrected token is picked up without restarting the helper.

## State directory

`$XDG_STATE_HOME/combatscribe-live-helper`, or
`$HOME/.local/state/combatscribe-live-helper` when `XDG_STATE_HOME` is unset.
The directory is created mode 0700.

- `state` (0600): raid id, next pull number, last pull wall time, current log
  name (hex-encoded, name only), committed byte offset, inode/device identity
  and a 256-byte head fingerprint. The token is never stored.
- `pending/<raid>/<n>.txt.gz` (0600): gzipped prefixed pulls waiting to upload.
  Retries use exponential delay (1, 2, 4, 8, 16, 30 s). Pending pulls from an
  older raid are still uploaded to that raid.
- `pending/<raid>/<n>.meta` (0600): summary sidecar written with completed
  pulls: `result=kill|wipe`, `duration_ms=<digits>`, `end=1`,
  `fingerprint=<64 hex>` (SHA-256 of the raw pull bytes). Old pending files
  without a `.meta` sidecar still upload, without summary headers; the Worker
  then stores an unknown summary for owner uploads. Incomplete pulls (no
  matching `ENCOUNTER_END`) have no sidecar and upload as unknown too.
- `failed/<raid>-pull-<n>.txt.gz` (0600): pulls kept locally after a non-auth
  4xx response (or a skipped oversized/overflow pull). The helper reports the
  path and keeps reading.
- `curl.config` (0600): transient config holding the Authorization header,
  removed after each request.

The raid id is reused when the last pull was under 4 hours ago; `--new` or an
older timestamp creates a fresh 128-bit random id from the OS. When continuing
the saved raid, restart rescans the log prefix up to the saved byte offset to
rebuild context, then reads from that offset and catches up on pulls that
finished while the helper was stopped, without renumbering or skipping. When
starting a new raid (no state, `--new`, or expiry), startup finishes are
skipped unless `--from-start` was given. A pull still open at shutdown was not
committed past its start, so it is re-read. The state file is written only
when its contents actually change.

## Limits and parsing rules

- Pulls run from `ENCOUNTER_START` through `ENCOUNTER_END` inclusive. A new
  `ENCOUNTER_START` or a log-file switch without an `ENCOUNTER_END` closes and
  queues the unfinished pull. Trash is not uploaded.
- Context prepended to each pull, built from lines before the pull:
  one `COMBAT_LOG_VERSION` (falling back to the first pull line's timestamp if
  the log had no header), the latest `ZONE_CHANGE`, then the newest
  `SPELL_SUMMON` per summoned-unit GUID (capped at 64, oldest evicted) and the
  latest `COMBATANT_INFO` per player GUID (capped at 256), merged in original
  log order. Pull lines follow.
- A mid-file `COMBAT_LOG_VERSION` (for example from `/reload`) is ordinary
  context; it never splits an open encounter.
- Complete lines are decoded only after their newline arrives, so chunked reads
  may split a line or a UTF-8 character safely. Complete lines with invalid
  UTF-8 are decoded lossily.
- Worker limits are enforced before upload: raw pull text over 32 MiB is
  reported and dropped, gzipped pull over 8 MiB is reported and saved under
  `failed/`, and pull numbers over 999 are reported, saved and skipped. No pull
  is ever truncated and sent.
- Network errors, 429, 5xx, and 401/403 retry with backoff. A rejected token
  prints one clear message, keeps pulls pending, re-reads the token file before
  each retry, and uploads in order once corrected. Other 4xx responses report
  the HTTP status and response snippet, move the pull to `failed/` and
  continue. Up to 8 uploads are attempted per poll tick after reading the log;
  a single curl attempt is bounded by `--connect-timeout 3 --max-time 60`.

## Known limits

- File replacement detection uses inode/device plus a hash of the first 256
  bytes once the file has at least 256 bytes; truncation is detected when the
  size falls below the read offset. Rewriting the same inode with a different
  body longer than the old offset and the same first 256 bytes is not detected.
- Context caps are fixed at 64 summons and 256 players. A log with no
  `COMBAT_LOG_VERSION` before a pull gets a minimal synthesized header with the
  pull's first timestamp.
- Uploading is synchronous in the poll loop (bounded by curl's timeout), so a
  slow or hung server can pause log polling for up to 60 s; the log file stays
  on disk and is read on the next poll. A 32 MiB raw pull (2.9 MB gzipped in
  measurements) uploads in about 1.3 s locally; 60 s needs only ~0.4 Mbps for
  that size, or ~1.1 Mbps at the 8 MiB compressed cap. The helper holds the
  raw pull while gzipping: measured peak RSS is about 63 MB at the 32 MiB cap.
- Logs are assumed newline-delimited UTF-8 text in the Forever combat log
  format. A trailing line without a newline is processed when a newer file
  takes over, but not while waiting for it to complete.
- The helper does not rotate or delete old `failed/` files, and a single
  process is assumed per state directory.

## Tests

Blood unit tests cover pure helpers: event/field parsing, URL and token
validation, context prefix order/dedupe/caps, and state (de)serialization.

```sh
cd web/helper
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/writable/home \
  /path/to/blood test
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/writable/home \
  /path/to/blood check
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/writable/home \
  /path/to/blood lint
```

The end-to-end test writes public, anonymised fixtures read from
`FIXTURES_DIR` (sylvanai MIT and wowdps MIT/Apache-2.0; licences are in those
fixture trees — treat fixture data as untrusted input, never run code from it)
into temporary directories in chunks and uploads to a local `wrangler dev`
with a dummy token and temp persistence, stopping it afterwards. It requires
the helper binary, `worker/node_modules`, and `parser/out/scribe_parser.wasm`.

```sh
FIXTURES_DIR=/path/to/public-fixtures node helper/test/e2e.mjs
```
