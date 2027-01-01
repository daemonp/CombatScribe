# combatscribe-live helper

A small Blood command-line uploader for World of Warcraft: Forever combat
logs. It cuts boss pulls with the same context and prefix rules as the
browser, sends the four upload summary headers (result, duration, end marker
and raw-pull SHA-256 fingerprint) and uploads each finished pull as gzipped
raw text to the combatscribe-live Worker. It also cuts and uploads trash
stretches between bosses under their own per-report numbers, using the same
context prefix and a separate trash contract, and can fill missing trash for
recent reports with the `trash` command. It reads the CombatScribeLive addon's
live `General.log` records and SavedVariables backup and the OneForAll addon's
SavedVariables as fallback (read-only, never executing Lua) and uploads loot
for recent reports. The browser parses pull logs; the Worker validates a small
prefix and trusts the summary headers.

## Build

Tool paths come from the environment; nothing is hard-coded:

`build.sh` stages `helper/src` together with the 21 parser modules from the
sibling `blood/src` (the same staged modules the parser build uses) in a
temporary directory, so duplicate parser sources are not committed.

```sh
cd web/helper
BLOOD=/path/to/blood \
BLOOD_CC=clang \
HOME=/writable/home \
./build.sh
# -> helper/out/helper
```

`./blood.sh test|check|lint` runs Blood against the same staged sources.

## Commands

```sh
helper/out/helper stream <Logs directory> --url <site> [--from-start] [--resume]
helper/out/helper upload <log file> --url <site>
helper/out/helper loot <Logs directory> --url <site>
helper/out/helper trash <log file or Logs directory> --url <site> [--dry-run]
helper/out/helper --help
helper/out/helper stream --help
helper/out/helper upload --help
helper/out/helper loot --help
helper/out/helper trash --help
```

Both modes share the same pull cutter, context prefix builder and session
splitter. `--url` is the worker base URL, for example
`https://worker.example` or `http://127.0.0.1:8787`. Plain `http://` is
accepted only for `127.0.0.1` and `localhost`; a base URL with a query or
fragment is rejected. Help goes to stdout with exit 0; usage errors go to
stderr with exit 2.

Uploads use `X-Edit-Key`, not a token file. The helper generates a random
128-bit key (32 lowercase hex characters) per raid from the OS random source,
writes it to the private 0600 state/private report record before the first
upload and passes it to curl through a transient 0600 `--config` file. The key
never appears in argv, stdout or stderr. Upload mode keeps its key in memory
and only adds a 0600 recent-report record under `reports/`; it never reads or
writes the stream `state`, pending or failed files, so it is safe alongside a
running stream.

Both modes run the staged CombatScribe parser on each finished pull (the same
wasm parser the browser uses) and send the deduced roster as
`X-Pull-Roster`: player names and classes only, no pets or NPCs, sorted by
class then name. The Worker validates and sorts it again; a roster failure
never blocks a pull upload.

### stream

`stream` follows the newest `WoWCombatLog*.txt` in `<Logs directory>`, chosen
by modification time, and polls about once a second.

Reports follow one dungeon run. A finished pull is assigned using its
`ENCOUNTER_START` map id (last field), its raid flag (`ENCOUNTER_START` group
size field is 10 or more; 10-player Blackrock Spire logs as 5) and the most
common `Creature-0-<server>-<map>-<uid>-...` or `Vehicle-0-...` GUID within
the pull whose map matches the encounter map. A new report starts on a
different map, a different (server, uid) copy for non-raids, a raid copy
change when a boss already killed in the current report is pulled again, or
a gap of more than 4 hours between finished pulls. A pull with no usable
matching creature GUID has an unknown copy, never triggers the copy split and
keeps the last known copy. Incomplete or oversized pulls never affect
splitting. The same rules are used by `upload` and the browser uploader.

While stream is running, a split sends an ended heartbeat for the old report,
starts a new report with its own key and pull numbers from 1, mentions the new
run in one line with the new link, and keeps old pending pulls uploading to
the old report with its key. Shutdown lists every report from the session.
Stream tails `General.log` in the same Logs folder live (handling appended
blocks, half-written lines, an emptied/rotated file and existing lines at
startup) and stats all characters' `SavedVariables/CombatScribeLive.lua` and
`OneForAll.lua` files about once a second without re-reading unchanged files.
When loot changes it matches and uploads for recent reports whose keys it
holds, including old reports from earlier runs or after a split. It checks at
startup and on Ctrl+C. Loot work runs after fight uploads and never blocks
them. Temporary loot failures (network errors, 429, 5xx) are retried with
exponential backoff 1, 2, 4, 8, 16, 30 s capped, honouring `Retry-After`.
Permanent refusals (400, 403, 404, 409, such as a deleted report or refused
key) back off as well, then give up for that report with one
`warning: giving up loot upload` line instead of retrying and warning forever
for the rest of the stream process; a restart may try once more.
The run identity (map, copy, killed bosses, last pull end) is stored in state;
`--resume` behaves the same across splits and old state without an identity
adopts the first resumed pull without splitting.

#### Trash stretches in stream

Trash is uploaded separately from boss pulls under `PUT
/api/raids/<raid>/trash/<n>`, with its own number space `1..999` per report.
The body is gzipped text: one `COMBAT_LOG_VERSION` line plus the same context
prefix as a pull (latest `ZONE_CHANGE`, capped `SPELL_SUMMON` and
`COMBATANT_INFO` lines), followed by the raw trash lines. No
`ENCOUNTER_START`/`ENCOUNTER_END` markers are included. Headers are
`X-Edit-Key`, optional `X-Pull-Roster`, `X-Trash-Start-Ms`, `X-Trash-End-Ms`,
`X-Trash-Map` and `X-Trash-Fingerprint` (SHA-256 of the uncompressed body).
Times use the same epoch-ms basis as a pull's recorded start.

A stretch starts when entering an instance or at the `ENCOUNTER_END` of the
last open encounter, and ends at the next `ENCOUNTER_START`. Lines inside any
active encounter never enter trash. Overlapping bosses follow start/end IDs:
trash starts only after the last open encounter ends. A `/reload` (new
`COMBAT_LOG_VERSION`, same-map `ZONE_CHANGE`) keeps one stretch. Leaving the
instance does not end a stretch (graveyard run, `/reload`); outside lines are
omitted, and re-entering the same map within 10 minutes continues it. A
different instance map, a run split, or more than 10 minutes outside ends it.
The 10-minute boundary is the leave timestamp plus 10 minutes. A leftover
encounter with no `ENCOUNTER_END` does not swallow trash forever: for trash
boundaries it is treated as closed 20 minutes after its `ENCOUNTER_START` (the
same stale limit the pull cutter uses), and at the next `ENCOUNTER_START` it
also closes like a left/restarted encounter. Lines inside those 20 minutes
are still omitted.

A stretch is kept only when it contains at least 20 damage events between a
group member/pet and an enemy NPC, judged from the combat-log unit flags (not
names, so accented names work); otherwise it is dropped without using a
number. Near the 32 MiB raw cap (once the body reaches 24 MiB) a stretch is
split at a combat gap of at least 2 seconds into another numbered stretch;
there is also a hard boundary fallback before overflow. Each piece repeats
the context prefix and is independently kept/dropped by the 20-event rule.
Raw bodies over 32 MiB and gzipped bodies over 8 MiB are never uploaded.

Trash belongs to the run report of the next boss cut (or the current run for
a tail that ends on leaving/map timeout). A stretch between bosses is held
until that next boss cut decides same-run/new-run ownership; this includes
copy-based splits. Trash before the first boss waits locally until the first
boss upload claims the report: the uploader only sends trash for a report
that is claimed locally (current report) or has a recent-report record with a
successful fight (older report). An incomplete or oversized boss cut does
not drop held stretches; they wait for the next complete boss cut in the run.
A run with no completed boss never uploads trash or creates a report. Boss
uploads always go first; trash is spawned as an asynchronous curl request and
never blocks or delays boss, loot, presence or heartbeat uploads.

Responses match the pull rules with trash-specific cases: 200 stores or
idempotently accepts the same `n` and fingerprint; 409 is kept pending when
it says the report has no boss upload yet, while a 409 number conflict moves
the local file to `failed/<raid>-trash-<n>.txt.gz`; 403 keeps it pending with
the server reason and advice; 413/other 4xx move it to `failed/`; 429/503 and
network errors retry with exponential backoff (1, 2, 4, 8, 16, 30 s capped,
honouring `Retry-After`) independent of the boss queue. A 404 `not found`
stops all trash attempts for this process with one line until restart (old
servers without the endpoint), keeping pending files and leaving boss
uploads alone. Trash success is printed as `uploaded trash <n>: <link>`.
Pending trash does not affect the shutdown exit code or the boss summary.

Numbers are the deterministic 1-based ordinal of accepted stretches in each
run report (the same order in stream, `upload` and `trash`). Dropped
low-damage stretches and covered stretches do not renumber later ones. If
stream and `trash` both upload the same stretch they use the same `n` and
fingerprint, so the server's idempotent 200 path handles the race and a
different-fingerprint collision cannot be produced by the helper. A
`SIGKILL` or `SIGTERM` restart continues an open stretch: while a stretch is
active its prefix/raw body is snapshotted under `trash-active/<raid>/` keyed by
the saved log offset, and held stretches are files under `trash-held/`; both
are reconciled on `--resume`, so a stretch is neither lost nor duplicated.

- Every start creates a new report and edit key by default. It skips pulls
  already finished at startup and keeps an in-progress pull to upload when it
  ends (the old `--new` behaviour; `--new` is now a usage error).
- `--resume` continues the last saved report with the same edit key and
  catches up on pulls that finished while the helper was stopped. It is
  explicit, so the four hour startup limit does not apply. If there is nothing
  to resume (no state, no key, corrupt state) or the saved report belongs to a
  different `--url`, the helper exits 2 with a plain message and the command
  to start a new report instead; it never silently starts one. State saved
  before the site URL was recorded is still resumable and gains the URL on
  resume.
- `--from-start` starts a new report and reads the newest log from the top,
  uploading pulls already present in that log and future pulls to the new
  report. `--resume` and `--from-start` together are a usage error.
- When the previous report had a fight under four hours ago, a default start
  prints one line to stderr saying a new report was started, that `--resume`
  continues the previous one and its report link. The previous report's
  state snapshot is kept in `previous` while the new report has no successful
  upload, so a later `--resume` reaches the previous report, not an unused
  new one.

The report link is printed at start and after every successful upload
(stdout). Errors and retry notices go to stderr. Uploads use the system `curl`
with `--disable` as its first argument, so `~/.curlrc` cannot enable redirects
or verbose output.

Stream presence reads the addon's `P` records from the same live `General.log`
and falls back to combat-log `ZONE_CHANGE` lines when no addon records are
present (`mapId`, quoted name, last field difficulty id; 0 is outside; an empty
or unusable name becomes an empty zone). The newest inside-instance state is
accepted when it is under 4 hours old and the logs show a sign of life; a
pre-start stream started long after zoning in therefore still shows the row.
While inside, presence is only kept alive while the combat log or `General.log`
grew in the last 10 minutes (20 minutes while fighting). When logs stop growing
(game crash, logout or power loss), the row is cleared and kept as the last
known inside state; a later log growth revives it unless a newer outside state
arrived. Normal stop/leave deletes immediately. The addon does not send outside
on `PLAYER_LOGOUT` to avoid a `/reload` flicker; the sign-of-life timeout covers
that case.

Presence HTTP responses are judged by status, not curl exit code: 2xx succeeds;
400 and 403 stop until the visible state changes and then try once; 429 uses
`Retry-After`; other failures back off 5, 10, 20, 40, then 60 seconds. Failed
deletes retry with the same backoff and are dropped after 3 minutes (the Worker
has expired them by then). All presence requests are asynchronous and never
block or fail fight/loot uploads. Uploads pass `X-Presence-Id` and
`X-Presence-Key` so the Worker attaches the visit to the report in the same
upload request; the helper does not change its run-splitting decision. When the
helper has presence information and knows the player left the instance, it
stops live heartbeats and sends one ended heartbeat; helpers without presence
information keep the existing log-growth heartbeat rule. State files are
unchanged and remain compatible with older versions.

After a raid is claimed by its first successful upload, stream mode sends a
heartbeat about every 60 seconds while the combat log has grown in the last
ten minutes: `POST /api/raids/<raid>/heartbeat` with the raid's edit key and
`{"state":"live"}`. A heartbeat is spawned asynchronously with its own
transient 0600 config, never blocks or delays fight uploads, never touches
the pending queue and fails silently. On shutdown it tries one
`{"state":"ended"}` within the grace period. Upload mode and browser uploads
never heartbeat.

Two signals are watched:

- First `SIGINT` or `SIGTERM`: stop following the log, finish an upload in
  progress, try completed waiting fights once within a total ten second grace,
  print the fights uploaded this run and report links, then exit 0 when
  nothing is waiting. If fights are still waiting it prints the count, says
  they upload next time and exits nonzero. When nothing was uploaded to the
  current report it prints `no boss fights were uploaded` instead of a link.
- Second `SIGINT`/`SIGTERM`: quit at once with exit 130. Pending files and
  state stay valid because pending writes and state updates are atomic.

### loot

`loot <Logs directory> --url <site>` reads `CombatScribeLive` SavedVariables
(and existing lines of `<Logs directory>/General.log`) plus the game's
OneForAll files under `<Logs directory>/../WTF/Account/<account>/<realm>/<character>/SavedVariables/`
and sends any new loot for recent reports whose edit keys are in the private
`reports/` records for that site. It prints one plain line per report
(`loot for <link>: sent N item(s)` / `up to date (N item(s))` / `none`). If
neither addon has data it prints one plain message and exits 0; a truncated or
oversized OneForAll file with no addon data is skipped with a plain message,
and stored loot is never erased because the Worker unions uploads. A failed
upload prints a plain line and exits 1; other reports are still attempted.

### trash

`trash <log file or Logs directory> --url <site> [--dry-run]` scans one
complete Forever log (or the newest `WoWCombatLog*.txt` in a Logs directory),
cuts its runs with the same cutter/grouping as `upload`, and fills missing
trash for reports whose records exist in the private `reports/` directory for
that site URL. A run matches a report when the exact recorded start ms of at
least one boss fight in the record equals a pull start in that run. For each
matching report it reads `GET /api/raids/<raid>` and uses the returned `trash`
list (`n`, `startMs`, `endMs`, `size`) before uploading anything:

- A stretch fully contained in one site stretch is `already present` and
  skipped. Any other strict interval overlap with a site stretch is also never
  uploaded (rather than double counting those seconds): it prints
  `trash <pos> for <link>: overlaps existing stretch on site; skipped` and
  leaves the site entry untouched.
- A trailing stretch that is still open at EOF is left for the stream when the
  log looks live: the last log line timestamp is within 120 seconds of now, or
  the file size/mtime changed during the scan. It is also left for the stream
  when the latest complete boss `ENCOUNTER_END` is within 15 minutes of now and
  the latest `ZONE_CHANGE` says the player is still inside the instance. Those
  lines say `trailing stretch skipped` with the reason. An old, closed log
  uploads its trailing stretch normally.
- The preferred slot is the stretch's 1-based accepted position in the log.
  If that slot is on the site, already reserved by `trash-pending/`, or is the
  running stream's next `trash_next` (read-only from `state`) for a stretch
  stream already passed or a shifted numbering, the helper allocates a
  fallback slot from 999 downward. Fallback skips site slots, pending slots,
  the current report's preferred positions, already chosen fallback slots, the
  stream's saved `trash_next`, and the site's highest slot + 1 guess. The
  running stream's next slot is read from its saved state (and pending files),
  so the helper never takes that next slot; the low-to-high stream progression
  and high-to-low fallback keep the two allocations apart. No stream state or
  pending files are written.

It sends missing stretches with `PUT /api/raids/<raid>/trash/<n>` using the
report's stored edit key, then prints `uploaded trash <n>: <link>`;
`--dry-run` prints `would upload`/`already present`/skip lines and sends no
PUT. A second run uploads nothing when every stretch is covered but still
prints overlap skips. `409` conflicts are reported, `403` gives the same
advice as uploads, `404 not found` stops with one line, and temporary
429/5xx/network errors retry bounded five times. It only reads `reports/`,
never writes `state`, `previous`, `pending/`, `trash-pending/` or
`trash-held/`, uses temporary files outside the state directory, and is safe
to run while stream is running.

### upload

`upload` reads one combat log file incrementally (never holding the whole file
in memory), cuts the same pulls and splits sessions with the same map, run
copy, raid-exception and four hour gap rules as stream and the browser upload
(`groupSessions`). Each session gets its own new raid id and edit key, one
report. It also cuts trash stretches with the same rules and uploads them
after every boss session's pulls are done (bosses always first), using each
session's deterministic numbering. A duplicate session uploads no bosses and
no trash (existing duplicate behaviour), so it cannot collide with or overlap
trash already on the report. A fresh upload always has an empty report and
starts slots at 1; its last EOF stretch is part of that one-shot snapshot
(new report, no later stream writes to it), while the fill-in command leaves a
live trailing stretch to stream. On an old server a trash `404 not found`
stops trash attempts with one line and the command still succeeds for the
uploaded bosses. Duplicate detection still checks the first pull fingerprint of each
session, so reports uploaded before run splitting are found when the first
fight is unchanged.
Before uploading a session it checks `/api/sessions/check?fp=<fingerprint>`
for the first pull; a duplicate prints the existing report link and uploads
nothing. It prints per-pull progress and each report line, then a short
summary and one `report:` line per session. Exit 0 means every session was
uploaded or already existed. When the log sits in a game `Logs` folder
(`<game>/Logs/<file>.txt` with a sibling `WTF` folder), `upload` also matches
CombatScribeLive records (SavedVariables and existing `General.log`) and
OneForAll rolls for the reports it uploaded or found as duplicates whose key
is held in the recent-report records, and sends their loot. It prints one
`loot uploaded:` line per changed report. Network errors, 429 and 5xx retry a
bounded five times, honouring `Retry-After`; 403/quota/closed responses show
the server reason and stop without endless retry; other failures give a
failure summary and nonzero exit. Missing files, directories, non-Forever
logs, empty logs and logs with no boss pulls are reported clearly with nonzero
exit.

## Loot matching in the helper

The primary source is the CombatScribeLive addon: tagged `CSL1|<session>|<seq>|<part>/<total>|<checksum>|<hex payload>`
lines in `General.log` and the same `R|...` record lines in
`SavedVariables/CombatScribeLive.lua`. Lines are untrusted input: tag, format
version, session, sequence, part numbering, hex encoding and checksum are
validated before records are parsed, bounded, validated and merged by
session/key. Split parts are reassembled; filler `CSLPAD` lines are ignored.
Records carry Unix milliseconds, so the log timestamp has no year requirement.
New records contain `mapId` (instance map id) and `visitId`.
Unrolled items have a receiver in `winner`, no `players`, and `rollId: null`.

Exact addon-to-report rule:

1. The addon record must have `mapId > 0` and equal the report record's stored
   `map_id` (captured from the pull's `ENCOUNTER_START`/`ZONE_CHANGE` map in
   `upload`, `stream` pending metadata, and active report records). Reports
   without a stored map id (older records) do not accept addon records;
   OneForAll matching is unchanged.
2. A recorded kill on that map within -1 s to +15 s of the record time
   attaches its pull (nearest kill, deterministic tie break).
3. A pending kill on that map in the same report attaches immediately with
   the pending boss name in `source` and `pull: null`; its later real pull
   replaces the null pull and clears `source`.
4. Any other record with the same addon `session|visitId` as a kill/pending
   match on the same map follows that report when the visit maps
   unambiguously to one report.
5. Otherwise it must fit a report of the same map by time: from its first
   fight start minus 15 minutes to its last fight end plus 15 minutes. Two
   reports of the same map split at the midpoint between the previous
   report's last kill end and the next report's first kill end (all fight
   ends for a report with no kill). If no report fits, the record is not
   uploaded.

When both CombatScribeLive and OneForAll have the same drop (item id and
non-null roll id within 3 s), players merge by name; a bare first name merges
with exactly one full name starting with it only when choice and roll agree
or are missing (same rule in the Worker), so own-name variants do not double
and a namesake or conflicting data stays separate.

The fallback reader parses `OneForAllCharDB.runs` from every character's
`SavedVariables/OneForAll.lua` under the game `WTF/Account` tree. Each run is
matched to report records by boss name and kill time (within 5 minutes). A
roll `t` is Unix seconds; combat-log timestamps are local wall clock, so the
helper converts each report kill's local timestamp with the machine timezone
and DST rules. Boss drops are rolls from 1 second before to 15 seconds after a
kill's `ENCOUNTER_END`; on the full real data 54 boss drops fell inside 15 s
(53 at 0.0-3.6 s, one late drop at 10.9 s) and the nearest other roll was at
27.0 s (next at 30.0 s), so 15 s cleanly separates them. Other rolls in a
matched addon run are Trash and other. Rolls from runs with no uploaded report
are dropped. A roll that follows a kill still pending in the helper queue is
deferred until the next check after the pull uploads, so it is stored once on
its real pull; any other roll in a matched run is sent. If a roll falls in the
same -1 to +15 s window after an addon kill with no uploaded combat-log pull,
it gets that addon boss name in `source` with `pull: null`; a later real pull
replaces the null pull and clears the source. If one addon run merged two
reports we split, boss drops attach to the matching kill and other rolls split
at the midpoint between the reports' matched kills. Duplicate rolls across
characters merge with player and class union. Only item
id/name/quality/roll time/roll ID/source, pull, winner and each player's
name/class/choice/roll are uploaded. Roll IDs from the game's
`START_LOOT_ROLL` are unique within a run, strictly increasing within a play
session but reset and repeat between sessions (real data: 129 distinct IDs,
816 cross-run repeats), so identity is item + time + roll ID; old rolls with
no ID keep copies apart by their order in the same document. When the same
drop is present in both CombatScribeLive and OneForAll, their roll times may
differ by about one second: helper matching merges them once keeping the
OneForAll identity/time, and the Worker also merges same item id + roll id
within a 3 s window so previously stored OneForAll loot is never doubled when
addon data arrives later.

## State directory

`$XDG_STATE_HOME/combatscribe-live-helper`, or
`$HOME/.local/state/combatscribe-live-helper` when `XDG_STATE_HOME` is unset.
The directory is created mode 0700 and is used by stream, upload and loot.

- `state` (0600): schema version 2, current raid id, current edit key, saved
  `site_url`, run identity (`run_initialized`, `run_map_id`, `run_copy`,
  `run_last_end_ms` and `run_killed_hex` boss names for the raid exception),
  any edit keys still needed for older pending raids, `claimed`, next pull
  number, last pull wall time, current log name (hex-encoded, name only),
  committed byte offset, inode/device identity and a 256-byte head fingerprint.
  The edit key is written before the first upload to a new raid. State from
  before run identity existed adopts the first resumed pull without splitting.
- `previous` (0600): snapshot of the last claimed report (same format as
  `state`) kept when a default start or a stream split creates a new report.
  It is used by `--resume` only while the active report has no uploads and no
  fights assigned yet, and is cleared once a resume or new claim succeeds.
  Older state files without `site_url` are accepted as resumable.
- `pending/<raid>/<n>.txt.gz` (0600): gzipped prefixed pulls waiting to upload.
  Pulls for an older raid upload with that raid's own key.
- `pending/<raid>/<n>.meta` (0600): summary sidecar written with completed
  pulls: `result=kill|wipe`, `duration_ms=<digits>`, `end=1`,
  `fingerprint=<64 hex>` (SHA-256 of the raw pull bytes) and optional
  `roster=<percent-encoded X-Pull-Roster value>`. Pulls missing valid metadata
  are moved to `failed/` with a message and are not uploaded.
- `failed/<raid>-pull-<n>.txt.gz` (0600): pulls kept locally after a 4xx
  response, a skipped oversized/overflow pull, or an old pending file from a
  state without edit keys. The helper reports the path and keeps reading.
- `failed/<raid>-trash-<n>.txt.gz` (0600): trash kept after a permanent
  rejection (409 number conflict, 413 or other 4xx), number overflow or
  compressed overflow.
- `trash-pending/<raid>/<n>.txt.gz` and `n.meta` (0600): gzipped final trash
  stretches waiting for upload, separate from `pending/`. The `.meta` sidecar
  holds epoch start/end ms, map id, raw SHA-256 fingerprint, raw size and
  optional percent-encoded roster. The queue is bounded to 32 pending/held
  stretches total; new accepted stretches past the cap are reported and
  skipped (numbering still advances so later numbers stay deterministic).
- `trash-held/` (0600): completed stretches waiting for the next boss cut to
  decide their report (stretch ended at a boss START or in a pre-boss map).
  They are copied into `trash-pending/` and removed only after the state save
  commits their numbers.
- `trash-active/<raid>/<offset>.body` and `.meta` (0600): snapshot of the one
  currently open stretch at the saved log offset (prefix+raw body and tracker
  boundary/damage/outside state), capped by the 32 MiB raw body limit. Older
  offsets are removed after each successful state save. The state file records
  the active snapshot offset as `trash_active_offset`; old helpers ignore the
  new `trash_next` and `trash_active_offset` keys and new helpers accept old
  files without them (`trash_next=1`, offset 0), so state stays readable both
  ways with 6a820d3. Resuming a 6a820d3 state rebuilds the open trash stretch
  and zone state by replaying the log prefix up to the saved offset, loads the
  site's existing trash read-only to pick the first free slot, and skips any
  future stretch overlapping a site stretch, so a mid-run switch does not
  truncate, duplicate or collide with the report's existing trash.
- `reports/<raid_id>` (0600, directory `reports/` 0700): bounded recent-report
  records (64 newest by last fight) with raid id, edit key, site URL, fight
  pulls with kill times/boss/result, the instance map id and the last loot
  hash. Pending kills in `pending/*.meta` (including `map_id`) are used to
  defer OneForAll rolls that follow them and to name pending kill drops from
  CombatScribeLive. Stream also keeps an active report record with its map id
  before its first fight upload so live addon loot can be sent. Used by
  `stream`, `upload` and `loot` to send late loot after a run ends or the
  helper stops.
- `curl.config` and `heartbeat.config` (0600): transient configs holding
  `X-Edit-Key` for fight uploads, loot uploads and heartbeats, removed after
  each request.

A state file from version 1 has no edit key. A default start migrates it
cleanly by starting a new report, printing one line and moving all old pending
files to `failed/`, so nothing loops or is lost. `--resume` refuses a state
with no edit key and leaves its files untouched.

A default start always creates fresh 128-bit raid id and edit key values from
the OS. `--resume` reuses the saved report and key. On resume the helper
rescans the log prefix up to the saved byte offset to rebuild context, then
reads from that offset and catches up on pulls that finished while the helper
was stopped, without renumbering or skipping. A pull still open at shutdown
was not committed past its start, so it is re-read. Pending pulls for any
older report still upload to that report with its own retained edit key,
whichever way the helper is started. The state file is written only when its
contents change.

## Limits and parsing rules

- Pulls run from `ENCOUNTER_START` through a matching `ENCOUNTER_END`
  inclusive. Incomplete pulls (no matching end) are skipped with one plain
  message; they are not sent or retried. A new `ENCOUNTER_START` or a log-file
  switch closes an open pull as incomplete. Trash is cut separately and never
  contains encounter markers or lines inside active encounters.
- Context prepended to each pull, built from lines before the pull: one
  `COMBAT_LOG_VERSION` (falling back to the first pull line's timestamp if the
  log had no header), the latest `ZONE_CHANGE`, then the newest
  `SPELL_SUMMON` per summoned-unit GUID (capped at 64, oldest evicted) and the
  latest `COMBATANT_INFO` per player GUID (capped at 256), merged in original
  log order. Pull lines follow.
- A mid-file `COMBAT_LOG_VERSION` (for example from `/reload`) is ordinary
  context; it never splits an open encounter.
- Complete lines are decoded only after their newline arrives, so chunked
  reads may split a line or a UTF-8 character safely. Complete lines with
  invalid UTF-8 are decoded lossily; CRLF is normalised to LF.
- Worker limits are enforced before upload: raw pull text over 32 MiB is
  reported and dropped, gzipped pull over 8 MiB is reported and saved under
  `failed/`, and pull numbers over 999 are reported, saved and skipped. No pull
  is ever truncated and sent.
- Stream retries network errors, 429 and 5xx with exponential backoff (1, 2,
  4, 8, 16, 30 s) and honours `Retry-After`. A 403/quota/closed response shows
  the server reason and advice, keeps the pull pending and schedules a retry.
  Other 4xx responses move the pull to `failed/` and continue. Up to 8 uploads
  are attempted per poll tick; a single curl attempt is bounded by
  `--connect-timeout 3 --max-time 60` (or the remaining shutdown grace).

## Known limits

- File replacement detection uses inode/device plus a hash of the first 256
  bytes once the file has at least 256 bytes; truncation is detected when the
  size falls below the read offset. Rewriting the same inode with a different
  body longer than the old offset and the same first 256 bytes is not detected.
- Context caps are fixed at 64 summons and 256 players. A log with no
  `COMBAT_LOG_VERSION` before a pull gets a minimal synthesized header with the
  pull's first timestamp.
- Uploading is synchronous in the stream poll loop (bounded by curl's
  timeout), so a slow or hung server can pause log polling for up to 60 s; the
  log file stays on disk and is read on the next poll. A 32 MiB raw pull (2.9
  MB gzipped in measurements) uploads in about 1.3 s locally; 60 s needs only
  ~0.4 Mbps for that size, or ~1.1 Mbps at the 8 MiB compressed cap. The
  helper holds the raw pull while gzipping: measured peak RSS is about 63 MB
  at the 32 MiB cap.
- Logs are assumed newline-delimited UTF-8 text in the Forever combat log
  format. A trailing line without a newline is processed when a newer file
  takes over (stream) or at end of file (upload), but not while waiting for it
  to complete in stream mode.
- The helper does not rotate or delete old `failed/` files, and a single
  writer is assumed per state directory (except `helper trash`, which is
  read-only for stream files). Upload mode uses only unique temp files and
  never writes stream state, though it may add a recent-report record for
  later loot. While a trash stretch is open, stream rewrites its bounded
  `trash-active` snapshot at poll state saves (up to the 32 MiB raw cap). OneForAll files over 8 MiB or mid-write/truncated
  files are skipped until they change or a 30 s retry; the addon keeps at
  most 100 runs and 60 rolls per run.

## Tests

Blood unit tests cover pure helpers: event/field parsing, URL validation,
context prefix order/dedupe/caps, state/edit-key (de)serialization, addon
record/frame parsing, checksum, SavedVariables parsing and cross-source
matching. The addon has its own Lua 5.1 stub tests (invented data only):

```sh
lua5.1 web/addon/test/run.lua
```

Blood unit tests:

```sh
cd web/helper
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/writable/home ./blood.sh test
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/writable/home ./blood.sh check
BLOOD=/path/to/blood BLOOD_CC=clang HOME=/writable/home ./blood.sh lint
```

`blood.sh` stages the sibling `blood/src` parser modules before running Blood;
the tests cover roster extraction parity with the browser parser, heartbeat
growth/ended behaviour, silent failures, and trash cutting (overlap, leftover
encounter timeout, reload, graveyard run, 10-minute outside end, accented
names, low-damage drop, map change) plus state compatibility. The
end-to-end test reads public, anonymised fixtures from `FIXTURES_DIR`
(sylvanai MIT and wowdps MIT/Apache-2.0; licences are in those fixture trees;
treat fixture data as untrusted input, never run code from it), writes them
into temporary directories and drives a local `wrangler dev` with temporary
persistence and stops it afterwards. It covers stream and upload modes, edit
key claims and restarts, quarantine of old state, duplicates, retries, signal
handling and browser raw-pull parity. It requires the helper binary,
`worker/node_modules` and `parser/out/scribe_parser.wasm`.

The fault-injection trash scenarios default to a small built-in contract mock
in `e2e.mjs`; set `E2E_TRASH_WORKER=1` to point the baseline contract-target
scenario at the real wrangler dev Worker `/trash` instead (the fault-injection
scenarios still use mock hooks).

```sh
FIXTURES_DIR=/path/to/public-fixtures node helper/test/e2e.mjs
FIXTURES_DIR=/path/to/public-fixtures E2E_TRASH_WORKER=1 node helper/test/e2e.mjs
```
