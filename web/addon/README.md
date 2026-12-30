# CombatScribeLive addon

Small WoW: Forever addon (no libraries) that turns on combat logging in
dungeons/raids and records group rolls and unrolled uncommon-or-better loot
for the helper.

## Install

Copy the `CombatScribeLive` folder into
`Interface/AddOns/CombatScribeLive/` under the game folder and restart the
client. No setup, settings or slash-command configuration is needed.
`/cslive` prints combat-logging state, items recorded and the last write time.

## Behaviour

- In dungeons and raids after login, `/reload` and entering, it checks
  `C_ChatInfo.IsLoggingCombat()` and, when needed, sets
  `advancedCombatLogging` to `1` with `SetCVar`, turns logging on with
  `LoggingCombat(true)`, checks both values again and retries on a bounded
  schedule (first attempt after 0.5 s, then around 5, 10, 15, 22 and 30 s).
  It never turns logging off, never calls `LoggingCombat(false)`, respects a
  manual off during the same visit and warns once after about 30 s if logging
  could not be enabled. It never mentions `/reload` and registers no
  `COMBAT_LOG_EVENT*` events.
- Group rolls come from `START_LOOT_ROLL` plus the client's localized
  `LOOT_ROLL_*` global strings (`%s`/`%d`, positional arguments and the loot
  history prefix are supported). Unrolled loot comes from the client's
  `LOOT_ITEM*` strings (uncommon+ only, including master loot). Own names
  from `You` or a realm/first-name form map to the player name; secret values
  are ignored safely.
- A roll is written when it finishes (winner or all passed); unrolled items
  are grouped over about two seconds; later changes to an earlier item resend
  an update. Nothing is written when there is nothing new.

## Log line format

Tagged lines are written with `C_Log.LogMessage`:

```
CSL1|<session>|<seq>|<part>/<total>|<checksum>|<hex payload>
```

- `CSL1`: tag and format version 1.
- `session`: 16 lowercase hex chars, new per addon load.
- `seq`: decimal message sequence starting at 1.
- `part/total`: parts of one payload (chunks of at most 512 payload bytes).
- `checksum`: 8 lowercase hex digits, djb2 (h = h * 33 + byte mod 2^32) over
  the whole payload before hex encoding.
- `hex payload`: lowercase hex of the raw UTF-8 payload.

A payload is newline-separated record lines:

```
R|<session>|<key>|r|l|id|namehex|quality|rollAtMs|rollId|winnerhex|players
```

`r` is a group roll, `l` an unrolled item (receiver in `winner`, empty
players). `players` is `;`-separated `namehex:class:choice:roll` tokens, with
empty class/choice/roll omitted. Strings are UTF-8 hex. After a successful
flush the addon writes 16 `CSLPAD` lines of 4096 bytes each (64 KiB) so the
client flushes `General.log`, and the newest 200 completed record lines are
kept in `CombatScribeLiveDB.recent` as a SavedVariables backup.

## Tests

```sh
lua5.1 web/addon/test/run.lua
```

Uses invented data only and a small Lua 5.1 stub of the WoW APIs the addon
touches.
