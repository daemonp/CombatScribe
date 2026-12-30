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
  An unreadable `IsLoggingCombat` keeps retrying on that schedule and then
  warns once. It checks again about 30 s after entering and at
  `ENCOUNTER_START`, re-enabling with one chat line when needed. It never
  turns logging off, never calls `LoggingCombat(false)`, never mentions
  `/reload` and registers no `COMBAT_LOG_EVENT*` events.
- Manual off: a drop to logging off after a confirmed on is respected only
  when there was no loading screen, no reload, and no addon CVar/logging
  change in between. If the addon itself changed the CVar/logging in that
  visit, it cannot reliably tell a client-side drop from the user turning it
  off, so it prefers keeping logging on. `/cslive off` is the reliable way to
  stop automatic logging for the rest of that visit; a new visit resets it.
- Loot is recorded only inside a dungeon or raid instance, with the instance
  map id (`GetInstanceInfo` map value) and a visit id (new on each entry) in
  every record. Group rolls come from `START_LOOT_ROLL` plus the client's
  localized `LOOT_ROLL_*` global strings (`%s`/`%d`, positional arguments and
  the loot history prefix are supported); a loot-history link id matching an
  open roll id picks that roll when two copies of an item are rolled at once.
  Unrolled loot comes from the client's `LOOT_ITEM*` strings (uncommon+ only,
  including master loot). Own names use the full name from `UnitName`'s
  surname when known; `You` and the bare first name map only for the player,
  never for a namesake. Class knowledge from group scans is kept when names
  are hidden (secret) and cleared only on a completely new group or a list
  over 300 entries.
- A roll is written when it finishes (winner or all passed); a reused roll id
  in the same session gets a new record key instead of dropping the loot;
  unrolled items are grouped over about two seconds; later changes to an
  earlier item resend an update. Nothing is written when there is nothing new.

## Presence messages

The addon writes a `P` record on entering a dungeon/raid, leaving it, debounced
group changes (at most about one a minute), `ENCOUNTER_START` and
`ENCOUNTER_END`. There is no periodic heartbeat from the addon. Records use the
same `CSL1` framing, 80-byte chunks, djb2 checksum and 657-line filler as loot;
the old helper ignores unknown non-`R` lines safely. Only map id, instance
name, visit id, times, encounter id/name and group member names/classes are
included:

```
P|<session>|<key>|<state>|<mapId>|<visitId>|namehex|atMs|encId|encNamehex|fightStartMs|players
```

`state` is `w` waiting, `n` waiting next, `f` fighting, or `o` outside.
Normal leaving sends `o`; logout/power loss does not emit a special outside
record (the helper's 10/20 minute sign-of-life window clears it), avoiding a
`/reload` flicker.
`players` is `;`-separated `namehex:class`. Names noted before entering are
kept when unit names are secret inside instances; secret zone/encounter values
become empty/`Unknown boss` without errors. Reload inside an instance restores
the visit and mid-fight state from the local SavedVariables snapshot (within an
hour), and leaving clears it.

## Log line format

Tagged lines are written with `C_Log.LogMessage`:

```
CSL1|<session>|<seq>|<part>/<total>|<checksum>|<hex payload>
```

- `CSL1`: tag and format version 1.
- `session`: 16 lowercase hex chars, new per addon load.
- `seq`: decimal message sequence starting at 1.
- `part/total`: parts of one payload (chunks of at most 80 payload bytes).
  Every data line is at most 220 characters.
- `checksum`: 8 lowercase hex digits, djb2 (h = h * 33 + byte mod 2^32) over
  the whole payload before hex encoding.
- `hex payload`: lowercase hex of the raw UTF-8 payload.

A payload is newline-separated record lines:

```
R|<session>|<key>|r|l|id|namehex|quality|rollAtMs|rollId|mapId|visitId|winnerhex|players
```

`r` is a group roll, `l` an unrolled item (receiver in `winner`, empty
players). `mapId` is the instance map id and `visitId` the visit number in
that session. `players` is `;`-separated `namehex:class:choice:roll` tokens,
with empty class/choice/roll omitted. Strings are UTF-8 hex. After a
successful flush the addon writes 657 `CSLPAD` lines of 100 characters each
(65,700 bytes, over 64 KiB plus one line without the client prefix), and the
newest 200 completed record lines are kept in `CombatScribeLiveDB.recent` as
a SavedVariables backup.

## Tests

```sh
lua5.1 web/addon/test/run.lua
```

Uses invented data only and a small Lua 5.1 stub of the WoW APIs the addon
touches.
