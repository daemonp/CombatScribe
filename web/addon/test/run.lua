-- Lua 5.1 tests for CombatScribeLive with a small WoW API stub.
-- All names, items, players and numbers are invented.

local script_path = debug.getinfo(1, "S").source:sub(2)
local script_dir = script_path:match("^(.*)/[^/]+$") or "."
local addon_path = script_dir .. "/../CombatScribeLive/CombatScribeLive.lua"

local S = nil
local loaded = false
local Frames = {}
local Timers = {}
local secret_values = setmetatable({}, { __mode = "k" })

local function item_link(id, name, quality)
  local color = ({ [0] = "9d9d9d", [1] = "ffffff", [2] = "1eff00", [3] = "0070dd", [4] = "a335ee", [5] = "ff8000", [6] = "e6cc80" })[quality or 3]
  return "|cnIQ" .. tostring(quality or 3) .. ":|cff" .. color .. "|Hitem:" .. tostring(id) .. "::::::::60:1486::1:1:1234::::::|h[" .. name .. "]|h|r"
end

local function default_strings()
  return {
    YOU = "You",
    LOOT_ROLL_ROLLED_NEED = "%d for %s rolled by %s",
    LOOT_ROLL_ROLLED_NEED_ROLE_BONUS = "%d bonus for %s rolled by %s",
    LOOT_ROLL_ROLLED_GREED = "%d for %s greeded by %s",
    LOOT_ROLL_ROLLED_DE = "%d for %s disenchanted by %s",
    LOOT_ROLL_NEED_SELF = "You need %s",
    LOOT_ROLL_GREED_SELF = "You greed %s",
    LOOT_ROLL_DISENCHANT_SELF = "You disenchant %s",
    LOOT_ROLL_PASSED_SELF_AUTO = "You auto pass %s",
    LOOT_ROLL_PASSED_SELF = "You pass %s",
    LOOT_ROLL_YOU_WON_NO_SPAM_NEED = "You won with %d for %s",
    LOOT_ROLL_YOU_WON_NO_SPAM_NEED_OFF_SPEC = "You offspec won with %d for %s",
    LOOT_ROLL_YOU_WON_NO_SPAM_GREED = "You greed won with %d for %s",
    LOOT_ROLL_YOU_WON_NO_SPAM_DE = "You de won with %d for %s",
    LOOT_ROLL_WON_NO_SPAM_NEED = "%s won %d %s",
    LOOT_ROLL_WON_NO_SPAM_NEED_OFF_SPEC = "%s offspec won %d %s",
    LOOT_ROLL_WON_NO_SPAM_GREED = "%s greed won %d %s",
    LOOT_ROLL_WON_NO_SPAM_DE = "%s de won %d %s",
    LOOT_ROLL_LOST_ROLL = "You rolled %s %d %s",
    LOOT_ROLL_YOU_WON = "You won %s",
    LOOT_ROLL_ALL_PASSED = "All passed %s",
    LOOT_ROLL_NEED = "%s needs %s",
    LOOT_ROLL_GREED = "%s greeds %s",
    LOOT_ROLL_DISENCHANT = "%s disenchants %s",
    LOOT_ROLL_PASSED_AUTO_FEMALE = "%s auto passes %s",
    LOOT_ROLL_PASSED_AUTO = "%s auto passes %s",
    LOOT_ROLL_PASSED = "%s passes %s",
    LOOT_ROLL_WON = "%s won %s",
    LOOT_ITEM_SELF = "You receive loot: %s.",
    LOOT_ITEM_SELF_MULTIPLE = "You receive loot: %sx%d.",
    LOOT_ITEM = "%s receives loot: %s.",
    LOOT_ITEM_MULTIPLE = "%s receives loot: %sx%d.",
  }
end

local function reset(overrides)
  Frames = {}
  Timers = {}
  secret_values = setmetatable({}, { __mode = "k" })
  S = {
    clock = 0,
    wall_base = 1790000000,
    messages = {},
    prints = {},
    timers = Timers,
    frames = Frames,
    logging = { enabled = false, advanced = false },
    cvar = "0",
    cvar_calls = 0,
    cvar_drops_logging = false,
    logging_calls = 0,
    logging_ignored = 0,
    logging_ignore_count = 0,
    logging_fail = false,
    instance_type = "party",
    instance_id = 51,
    player_name = "Tester",
    player_full = "Tester",
    player_class = "MAGE",
    party = {},
    roll_links = {},
    roll_info = {},
    item_quality = {},
    c_log_fail = false,
    strings = default_strings(),
  }
  if overrides then
    for k, v in pairs(overrides) do
      if k == "strings" then
        for sk, sv in pairs(v) do S.strings[sk] = sv end
      elseif k == "logging" or k == "party" then
        S[k] = v
      else
        S[k] = v
      end
    end
  end

  local function fire_frame_events(event, ...)
    for i = 1, #Frames do
      local f = Frames[i]
      if f.events and f.events[event] and f.script then
        f.script(f, event, ...)
      end
    end
  end

  S.fire = fire_frame_events

  -- globals
  CombatScribeLive = nil
  CombatScribeLiveDB = { recent = {} }
  SLASH_CSLIVE1 = nil
  SlashCmdList = {}
  YOU = S.strings.YOU
  for k, v in pairs(S.strings) do _G[k] = v end

  issecretvalue = function(v)
    if type(v) ~= "table" and type(v) ~= "userdata" then return false end
    return secret_values[v] == true
  end
  issecrettable = function(v)
    return type(v) == "table" and secret_values[v] == true
  end

  CreateFrame = function()
    local f = { events = {} }
    function f:RegisterEvent(e) self.events[e] = true end
    function f:SetScript(name, fn) if name == "OnEvent" then self.script = fn end end
    Frames[#Frames + 1] = f
    return f
  end

  C_Timer = {
    After = function(delay, fn)
      Timers[#Timers + 1] = { due = S.clock + (tonumber(delay) or 0), fn = fn }
    end,
  }
  GetTime = function() return S.clock end
  time = function() return S.wall_base + math.floor(S.clock) end
  GetInstanceInfo = function()
    if S.instance_type == "none" then
      return "Outside", "none", 0, "", 0, 0, false, 0, 0
    end
    return "Test Instance", S.instance_type, 1, "Normal", 5, 0, false, S.instance_id, 5
  end
  UnitName = function(unit)
    if unit == "player" then return S.player_name end
    local p = S.party[unit]
    if p then return p.name end
    return nil
  end
  UnitFullName = function(unit)
    if unit == "player" then return S.player_full, nil end
    local p = S.party[unit]
    if p then return p.name, nil end
    return nil, nil
  end
  UnitClass = function(unit)
    if unit == "player" then return "Mage", S.player_class end
    local p = S.party[unit]
    if p then return p.name or "Warrior", p.class or "WARRIOR" end
    return nil, nil
  end
  IsInRaid = function() return false end
  GetNumGroupMembers = function()
    local n = 0
    for _ in pairs(S.party) do n = n + 1 end
    return n
  end
  C_ChatInfo = {
    IsLoggingCombat = function()
      return S.logging.enabled, S.logging.advanced
    end,
  }
  C_CVar = {
    SetCVar = function(name, value)
      S.cvar_calls = S.cvar_calls + 1
      if name ~= "advancedCombatLogging" or value ~= "1" then
        error("unexpected SetCVar " .. tostring(name) .. "=" .. tostring(value))
      end
      S.cvar = value
      S.logging.advanced = true
      if S.cvar_drops_logging then S.logging.enabled = false end
      return true
    end,
  }
  SetCVar = C_CVar.SetCVar
  LoggingCombat = function(value)
    S.logging_calls = S.logging_calls + 1
    S.last_logging_call = { value = value, at = S.clock }
    if value ~= true then error("LoggingCombat(false) must never be called") end
    if S.logging_ignore_count > 0 then
      S.logging_ignore_count = S.logging_ignore_count - 1
      return false
    end
    if S.logging_fail then return false end
    if S.logging.advanced then S.logging.enabled = true end
    return true
  end
  C_Log = {
    LogMessage = function(msg)
      if S.c_log_fail then error("log unavailable") end
      S.messages[#S.messages + 1] = msg
    end,
  }
  C_Item = {
    GetItemQualityByID = function(id)
      return S.item_quality[id]
    end,
  }
  GetLootRollItemLink = function(rollID) return S.roll_links[rollID] end
  GetLootRollItemInfo = function(rollID)
    local info = S.roll_info[rollID]
    if info then return info.texture, info.name, info.count or 1, info.quality end
    return nil, nil, nil, nil
  end
  print = function(...)
    local parts = {}
    for i = 1, select("#", ...) do parts[#parts + 1] = tostring(select(i, ...)) end
    S.prints[#S.prints + 1] = table.concat(parts, " ")
  end
  DEFAULT_CHAT_FRAME = { AddMessage = function(_, msg) S.prints[#S.prints + 1] = msg end }
  math.randomseed(4321)
  dofile(addon_path)
  loaded = true
  S.fire("ADDON_LOADED", "CombatScribeLive")
  S.fire("PLAYER_ENTERING_WORLD", false, false)
end

local function advance(dt)
  local target = S.clock + dt
  while true do
    local best_i, best_due = nil, nil
    for i = 1, #Timers do
      local t = Timers[i]
      if t and t.due <= target + 1e-9 and (best_due == nil or t.due < best_due) then
        best_i, best_due = i, t.due
      end
    end
    if not best_i then break end
    local t = table.remove(Timers, best_i)
    if t.due > S.clock then S.clock = t.due end
    t.fn()
  end
  S.clock = target
end

local function slash()
  SlashCmdList["CSLIVE"]()
end

local function from_hex(h)
  local out = {}
  for i = 1, #h, 2 do
    out[#out + 1] = string.char(tonumber(h:sub(i, i + 1), 16))
  end
  return table.concat(out)
end

local function checksum(s)
  local h = 5381
  for i = 1, #s do h = (h * 33 + s:byte(i)) % 4294967296 end
  return string.format("%08x", h)
end

-- Decode tagged payloads from captured C_Log messages. Returns arrays of
-- messages and decoded record tables, also verifies checksum/framing.
local function decode_messages()
  local buffers = {}
  local order = {}
  local raw = {}
  local filler_bytes = 0
  local filler_count = 0
  for i = 1, #S.messages do
    local msg = S.messages[i]
    raw[#raw + 1] = msg
    if msg:sub(1, 7) == "CSLPAD " then
      filler_count = filler_count + 1
      filler_bytes = filler_bytes + #msg
    elseif msg:sub(1, 5) == "CSL1|" then
      local tag, sid, seq, parttotal, chk, hex, rest = msg:match("^([^|]+)|([^|]+)|([^|]+)|([^|]+)|([^|]+)|([^|]*)(.*)$")
      assert(tag == "CSL1", "bad tag")
      assert(sid:match("^[0-9a-f]+$") and #sid == 16, "sid format")
      assert(seq:match("^%d+$"), "seq")
      local part, total = parttotal:match("^(%d+)/(%d+)$")
      assert(part and total, "part")
      assert(rest == "", "extra fields")
      local key = sid .. ":" .. seq
      local b = buffers[key]
      if not b then
        b = { sid = sid, seq = tonumber(seq), total = tonumber(total), chk = chk, parts = {}, hex = hex, got = 0 }
        buffers[key] = b
        order[#order + 1] = b
      end
      assert(b.total == tonumber(total), "total mismatch")
      assert(b.chk == chk, "chk mismatch")
      b.parts[tonumber(part)] = hex
      b.got = b.got + 1
    end
  end
  local records = {}
  local batches = {}
  for _, b in ipairs(order) do
    if b.got == b.total then
      local joined = {}
      for p = 1, b.total do joined[#joined + 1] = b.parts[p] or "" end
      local payload = from_hex(table.concat(joined))
      assert(checksum(payload) == b.chk, "payload checksum mismatch")
      local batch = {}
      for line in (payload .. "\n"):gmatch("(.-)\n") do
        if #line > 0 then
          local f = {}
          for piece in (line .. "|"):gmatch("(.-)|") do f[#f + 1] = piece end
          assert(#f == 11, "record field count: " .. line)
          assert(f[1] == "R", "record tag")
          local rec = {
            sid = f[2], key = f[3], kind = f[4], id = tonumber(f[5]),
            name = from_hex(f[6]), quality = tonumber(f[7]),
            rollAt = tonumber(f[8]), rollId = tonumber(f[9]),
            winner = f[10] ~= "" and from_hex(f[10]) or nil,
            players = {},
            line = line,
          }
          assert(#rec.sid == 16, "record sid")
          if f[11] ~= "" then
            for token in (f[11] .. ";"):gmatch("(.-);") do
              if #token > 0 then
                local tf = {}
                for piece in (token .. ":"):gmatch("(.-):") do tf[#tf + 1] = piece end
                assert(#tf == 4, "player fields")
                local p = {
                  name = from_hex(tf[1]),
                  class = tf[2] ~= "" and tf[2] or nil,
                  choice = tf[3] ~= "" and tf[3] or nil,
                  roll = tf[4] ~= "" and tonumber(tf[4]) or nil,
                }
                rec.players[p.name] = p
              end
            end
          end
          records[#records + 1] = rec
          batch[#batch + 1] = rec
        end
      end
      batches[#batches + 1] = { sid = b.sid, seq = b.seq, records = batch, parts = b.total }
    end
  end
  return records, batches, filler_bytes, filler_count, raw
end

local function assert_eq(a, b, msg)
  if a ~= b then
    error((msg or "assert_eq") .. ": expected " .. tostring(b) .. ", got " .. tostring(a), 2)
  end
end

local function start_roll(rollID, link, quality)
  S.roll_links[rollID] = link
  S.roll_info[rollID] = { name = link:match("%[(.-)%]"), quality = quality, texture = "x", count = 1 }
  S.fire("START_LOOT_ROLL", rollID, 60000, 1)
end

local function chat(text) S.fire("CHAT_MSG_LOOT", text, "", "", "", "", "", 0, 0, "", 0, 0, "", 0, false, false, false, nil) end

local tests = {}
local function test(name, fn) tests[#tests + 1] = { name = name, fn = fn } end

-- ---------------------------------------------------------------------------
-- Logging tests

test("logging turns on advanced CVar then logging and prints one line", function()
  reset()
  assert_eq(S.logging.enabled, false)
  advance(0.6)
  assert_eq(S.cvar_calls, 1, "set cvar once")
  assert_eq(S.logging_calls, 1, "logging call once")
  assert_eq(S.logging.enabled, true)
  assert_eq(S.logging.advanced, true)
  local on_lines = 0
  for _, p in ipairs(S.prints) do if p:find("combat logging is on", 1, true) then on_lines = on_lines + 1 end end
  assert_eq(on_lines, 1, "one on line")
  advance(60)
  assert_eq(S.cvar_calls, 1)
  assert_eq(S.logging_calls, 1)
  assert_eq(#S.messages, 0, "nothing logged for logging state")
  slash()
  local status = S.prints[#S.prints]
  assert(status:find("combat logging on", 1, true), status)
  assert(status:find("advanced on", 1, true), status)
  assert(status:find("items recorded: 0", 1, true), status)
  assert(status:find("last write: none", 1, true), status)
  assert_eq(#S.messages, 0)
end)

test("advanced CVar change dropping logging is not manual off; both true after retry", function()
  reset({ logging = { enabled = true, advanced = false }, cvar_drops_logging = true })
  advance(0.6)
  assert_eq(S.cvar_calls, 1, "cvar set once")
  assert_eq(S.logging_calls, 1, "logging requested after cvar dropped it")
  assert_eq(S.logging.enabled, true)
  assert_eq(S.logging.advanced, true)
  local on_lines = 0
  for _, p in ipairs(S.prints) do if p:find("combat logging is on", 1, true) then on_lines = on_lines + 1 end end
  assert_eq(on_lines, 1)
  advance(60)
  assert_eq(S.logging_calls, 1, "no extra calls")
end)

test("loading screen ignores LoggingCombat; retries are rate spaced then succeed", function()
  reset({ logging_ignore_count = 3 })
  advance(0.6)
  assert_eq(S.logging_calls, 1, "first attempt")
  assert_eq(S.logging.enabled, false)
  local calls = { S.last_logging_call.at }
  advance(5)
  assert_eq(S.logging_calls, 2)
  calls[#calls + 1] = S.last_logging_call.at
  advance(5)
  assert_eq(S.logging_calls, 3)
  calls[#calls + 1] = S.last_logging_call.at
  advance(5)
  assert_eq(S.logging_calls, 4)
  assert_eq(S.logging.enabled, true)
  calls[#calls + 1] = S.last_logging_call.at
  for i = 2, #calls do
    assert(calls[i] - calls[i - 1] >= 4.5, "spacing too tight: " .. tostring(calls[i] - calls[i - 1]))
  end
  local on_lines = 0
  for _, p in ipairs(S.prints) do if p:find("combat logging is on", 1, true) then on_lines = on_lines + 1 end end
  assert_eq(on_lines, 1)
  advance(60)
  assert_eq(S.logging_calls, 4, "stops after success")
end)

test("logging failure warns once around 30s without reload advice or off calls", function()
  reset({ logging_fail = true })
  advance(31)
  assert(S.logging_calls >= 1 and S.logging_calls <= 6, "bounded attempts: " .. tostring(S.logging_calls))
  local warnings = 0
  for _, p in ipairs(S.prints) do
    assert(not p:find("reload", 1, true), "no reload suggestion: " .. p)
    if p:find("could not turn on combat logging", 1, true) then warnings = warnings + 1 end
  end
  assert_eq(warnings, 1, "one warning")
  local calls = S.logging_calls
  advance(60)
  assert_eq(S.logging_calls, calls, "no retries after warning")
end)

test("outside instances nothing changes; manual off is respected during visit", function()
  reset({ instance_type = "none", logging = { enabled = false, advanced = false } })
  advance(60)
  assert_eq(S.cvar_calls, 0)
  assert_eq(S.logging_calls, 0)
  S.instance_type = "party"
  S.fire("PLAYER_ENTERING_WORLD", false, false)
  advance(0.6)
  assert_eq(S.logging.enabled, true)
  local calls = S.logging_calls
  -- Player turns logging off during the same visit.
  S.logging.enabled = false
  S.fire("ZONE_CHANGED_NEW_AREA")
  advance(60)
  assert_eq(S.logging_calls, calls, "does not turn it back on in same visit")
  assert_eq(S.logging.enabled, false)
  slash()
  local status = S.prints[#S.prints]
  assert(status:find("combat logging off", 1, true), status)
  -- A reload is a new visit and may turn it on again.
  S.fire("PLAYER_ENTERING_WORLD", false, true)
  advance(0.6)
  assert_eq(S.logging_calls, calls + 1, "reload is a new visit")
  assert_eq(S.logging.enabled, true)
end)

test("reload mid-roll does not write an incomplete roll and next roll has new session", function()
  reset()
  advance(0.6)
  local link = item_link(501, "Reload Ring", 3)
  start_roll(901, link, 3)
  chat("Alice needs " .. link)
  S.fire("PLAYER_ENTERING_WORLD", false, true)
  advance(5)
  assert_eq(#S.messages, 0, "no incomplete roll logged")
  assert_eq(#CombatScribeLiveDB.recent, 0, "no incomplete roll in saved variables")
  local old_sid = CombatScribeLive._session_id
  -- Reload the addon file in place (fresh frames/timers, as on /reload).
  Frames = {}
  Timers = {}
  dofile(addon_path)
  S.fire("ADDON_LOADED", "CombatScribeLive")
  S.fire("PLAYER_ENTERING_WORLD", false, true)
  advance(0.6)
  local new_sid = CombatScribeLive._session_id
  assert(new_sid ~= old_sid, "new session id after reload")
  local link2 = item_link(502, "Fresh Ring", 3)
  start_roll(902, link2, 3)
  chat("Alice needs " .. link2)
  chat("Alice won " .. link2)
  advance(1)
  local recs = decode_messages()
  assert_eq(#recs, 1)
  assert_eq(recs[1].id, 502)
  assert_eq(recs[1].winner, "Alice")
end)

-- ---------------------------------------------------------------------------
-- Loot tests

test("group roll records choices, rolls, pass, disenchant, winner and own name", function()
  reset({ party = {
    party1 = { name = "Alice Slayer", class = "WARRIOR" },
    party2 = { name = "Bob", class = "PRIEST" },
    party3 = { name = "Cara", class = "ROGUE" },
  } })
  advance(0.6)
  local link = item_link(1001, "Rare Ring", 3)
  start_roll(1, link, 3)
  assert_eq(#S.messages, 0, "open roll not yet logged")
  chat("Alice Slayer needs " .. link)
  chat("Bob passes " .. link)
  chat("Cara greeds " .. link)
  chat("You greed " .. link)
  chat("42 for " .. link .. " greeded by Cara")
  chat("You greed won with 91 for " .. link)
  advance(0.6)
  local recs, batches = decode_messages()
  assert_eq(#recs, 1)
  assert_eq(batches[1].parts, 1)
  local r = recs[1]
  assert_eq(r.kind, "r")
  assert_eq(r.id, 1001)
  assert_eq(r.name, "Rare Ring")
  assert_eq(r.quality, 3)
  assert_eq(r.rollId, 1)
  assert_eq(r.winner, "Tester")
  assert_eq(r.players["Alice Slayer"].class, "warrior")
  assert_eq(r.players["Alice Slayer"].choice, "need")
  assert_eq(r.players["Bob"].class, "priest")
  assert_eq(r.players["Bob"].choice, "pass")
  assert_eq(r.players["Cara"].class, "rogue")
  assert_eq(r.players["Cara"].choice, "greed")
  assert_eq(r.players["Cara"].roll, 42)
  assert_eq(r.players["Tester"].class, "mage")
  assert_eq(r.players["Tester"].choice, "greed")
  assert_eq(r.players["Tester"].roll, 91)
  local _, _, filler_bytes, filler_count, raw = decode_messages()
  assert_eq(filler_count, 16)
  assert(filler_bytes >= 65536, "filler >= 64 KiB: " .. tostring(filler_bytes))
  for _, m in ipairs(raw) do
    assert(m:sub(1, 5) == "CSL1|" or m:sub(1, 7) == "CSLPAD ", "only tagged or filler lines")
  end
  assert_eq(#CombatScribeLiveDB.recent, 1, "saved variables backup")
  assert(CombatScribeLiveDB.recent[1]:find("^R|" .. r.sid .. "|r1|r|1001|", 1, false), CombatScribeLiveDB.recent[1])
  slash()
  local status = S.prints[#S.prints]
  assert(status:find("items recorded: 1", 1, true), status)
  assert(not status:find("last write: none", 1, true), status)
  local count = #S.messages
  advance(30)
  chat("unrelated")
  assert_eq(#S.messages, count, "nothing written when nothing new")
end)

test("translated positional argument order and loot history prefix work", function()
  reset({ strings = {
    LOOT_ROLL_ROLLED_NEED = "%2$s roll %1$d by %3$s",
    LOOT_ROLL_WON_NO_SPAM_GREED = "%3$s won by %1$s (%2$d)",
    LOOT_ROLL_WON = "|HlootHistory:%d|h[Loot]|h: %s gewinnt %s",
  } })
  advance(0.6)
  local link = item_link(1002, "Translated Item", 4)
  start_roll(2, link, 4)
  chat(link .. " roll 88 by Alice")
  chat(link .. " won by Bob (55)")
  advance(0.6)
  local recs = decode_messages()
  assert_eq(#recs, 1)
  assert_eq(recs[1].winner, "Bob")
  assert_eq(recs[1].players["Alice"].choice, "need")
  assert_eq(recs[1].players["Alice"].roll, 88)
  assert_eq(recs[1].players["Bob"].choice, "greed")
  assert_eq(recs[1].players["Bob"].roll, 55)

  -- Another item using a loot-history prefixed winner format.
  local link2 = item_link(1003, "Prefixed Item", 3)
  local msg = "|HlootHistory:7|h[Loot]|h: Alice gewinnt " .. link2
  start_roll(3, link2, 3)
  chat(msg)
  advance(0.6)
  local recs2 = decode_messages()
  assert_eq(#recs2, 2)
  local found = recs2[2]
  assert_eq(found.id, 1003)
  assert_eq(found.winner, "Alice")
end)

test("all passed and disenchant choices are recorded, no winner", function()
  reset()
  advance(0.6)
  local link = item_link(1004, "Passed Item", 2)
  start_roll(4, link, 2)
  chat("Alice disenchants " .. link)
  chat("Bob passes " .. link)
  chat("All passed " .. link)
  advance(0.6)
  local recs = decode_messages()
  assert_eq(#recs, 1)
  assert_eq(recs[1].winner, nil)
  assert_eq(recs[1].players["Alice"].choice, "de")
  assert_eq(recs[1].players["Bob"].choice, "pass")
  -- own disenchant choice
  local link2 = item_link(1005, "Own DE Item", 3)
  start_roll(5, link2, 3)
  chat("You disenchant " .. link2)
  chat("You won " .. link2)
  advance(0.6)
  local recs2 = decode_messages()
  assert_eq(#recs2, 2)
  assert_eq(recs2[2].players["Tester"].choice, "de")
  assert_eq(recs2[2].winner, "Tester")
end)

test("unrolled loot incl. master loot is grouped over a couple seconds, uncommon+ only", function()
  reset({ party = { party1 = { name = "Bob", class = "HUNTER" } } })
  advance(0.6)
  local rare = item_link(2001, "Rare Ring", 3)
  local epic = item_link(2002, "Epic Cloak", 4)
  local green = item_link(2003, "Green Boots", 2)
  local common = item_link(2004, "Common Junk", 1)
  chat("Bob receives loot: " .. rare .. ".")
  advance(1)
  assert_eq(#S.messages, 0, "waits to group")
  chat("You receive loot: " .. epic .. ".")
  chat("Bob receives loot: " .. green .. "x2.")
  chat("You receive loot: " .. common .. ".")
  advance(0.8)
  assert_eq(#S.messages, 0, "still grouping before 2s")
  advance(0.3)
  local recs, batches = decode_messages()
  assert_eq(#recs, 3, "three uncommon+ items")
  assert_eq(batches[1].parts, 1, "grouped in one batch")
  local byid = {}
  for _, r in ipairs(recs) do byid[r.id] = r end
  assert(byid[2001], "rare master loot item")
  assert_eq(byid[2001].kind, "l")
  assert_eq(byid[2001].winner, "Bob")
  assert_eq(byid[2001].rollId, 0)
  assert_eq(next(byid[2001].players), nil, "no rolls for unrolled item")
  assert(byid[2002], "epic self item")
  assert_eq(byid[2002].winner, "Tester")
  assert(byid[2003], "green uncommon item")
  assert_eq(byid[2003].winner, "Bob")
  assert_eq(byid[2004], nil, "common item skipped")
  assert_eq(#CombatScribeLiveDB.recent, 3)
  local count = #S.messages
  advance(10)
  assert_eq(#S.messages, count, "no writes when nothing new")
end)

test("won roll then received item is listed once; pending unrolled is suppressed by later win", function()
  reset()
  advance(0.6)
  local link = item_link(3001, "Won Drop", 3)
  start_roll(6, link, 3)
  chat("Bob needs " .. link)
  chat("Bob won " .. link)
  advance(0.6)
  chat("Bob receives loot: " .. link .. ".")
  advance(3)
  local recs = decode_messages()
  assert_eq(#recs, 1, "only the roll record")
  assert_eq(recs[1].winner, "Bob")
  assert_eq(recs[1].kind, "r")
  -- Receive arrives first in grouping window, then a won roll arrives before flush.
  local link2 = item_link(3002, "Late Won Drop", 3)
  chat("You receive loot: " .. link2 .. ".")
  start_roll(7, link2, 3)
  chat("You need " .. link2)
  chat("You won " .. link2)
  advance(3)
  local recs2 = decode_messages()
  assert_eq(#recs2, 2, "unrolled superseded before flush")
  local found
  for _, r in ipairs(recs2) do if r.id == 3002 then found = r end end
  assert(found and found.kind == "r" and found.winner == "Tester", "kept roll only")
end)

test("own name You and realm/first name forms merge into one player", function()
  reset({ strings = { YOU = "Du" }, player_name = "Tester", player_full = "Tester" })
  advance(0.6)
  local link = item_link(4001, "Name Ring", 3)
  start_roll(8, link, 3)
  chat("Du needs " .. link)
  chat("Tester-Server greeds " .. link)
  chat("Tester Surname passes " .. link)
  chat("You won " .. link)
  advance(0.6)
  local recs = decode_messages()
  assert_eq(#recs, 1)
  local r = recs[1]
  local count = 0
  for name in pairs(r.players) do count = count + 1 end
  assert_eq(count, 1, "one own player row")
  assert(r.players["Tester"], "own canonical name")
  assert_eq(r.winner, "Tester")
end)

test("secret values never crash, never leak; normal loot still follows", function()
  reset()
  advance(0.6)
  local secret = setmetatable({}, { __tostring = function() error("secret leaked") end })
  secret_values[secret] = true
  -- Secret event args and secret API results are ignored safely.
  S.fire("CHAT_MSG_LOOT", secret)
  S.fire("START_LOOT_ROLL", secret)
  S.roll_links[9] = secret
  S.fire("START_LOOT_ROLL", 9, 60000, 1)
  S.player_name = secret
  S.fire("PLAYER_ENTERING_WORLD", false, false)
  advance(5)
  assert_eq(#S.messages, 0, "nothing recorded from secret values")
  S.player_name = "Tester"
  local link = item_link(5001, "After Secret", 3)
  start_roll(10, link, 3)
  chat("Alice needs " .. link)
  chat("Alice won " .. link)
  advance(0.6)
  local recs = decode_messages()
  assert_eq(#recs, 1)
  assert_eq(recs[1].winner, "Alice")
  assert_eq(recs[1].id, 5001)
end)

test("long record splits into parts and checksum reassembles; updates resend when state changes", function()
  reset()
  advance(0.6)
  local link = item_link(6001, "Long Split Item", 4)
  start_roll(11, link, 4)
  local long_name = "P"
  for i = 1, 30 do long_name = long_name .. tostring(i) .. "xxxx" end
  for i = 1, 12 do
    chat(long_name .. tostring(i) .. " needs " .. link)
  end
  chat("Alice won " .. link)
  advance(0.6)
  local recs, batches = decode_messages()
  assert_eq(#recs, 1)
  assert(batches[1].parts > 1, "payload split into multiple parts: " .. tostring(batches[1].parts))
  local before = #S.messages
  -- A late update after the roll was logged (e.g. next item same roll? use a new item
  -- to verify updates for an earlier logged item resends only when changed).
  chat("Late Choice passes " .. link)
  advance(1)
  assert(#S.messages > before, "state update resent")
  local recs2 = decode_messages()
  assert(recs2[#recs2].players["Late Choice"], "late player in resend")
end)

test("log write failure keeps saved backup and does not claim last write", function()
  reset({ c_log_fail = true })
  advance(0.6)
  local link = item_link(7001, "Backup Drop", 3)
  chat("You receive loot: " .. link .. ".")
  advance(3)
  assert_eq(#S.messages, 0)
  assert_eq(#CombatScribeLiveDB.recent, 1, "saved variables backup still written")
  slash()
  local status = S.prints[#S.prints]
  assert(status:find("last write: none", 1, true), status)
  assert(status:find("items recorded: 1", 1, true), status)
end)

-- ---------------------------------------------------------------------------

local failed = 0
for i = 1, #tests do
  local t = tests[i]
  local ok, err = xpcall(t.fn, debug.traceback)
  if ok then
    io.write("ok " .. t.name .. "\n")
  else
    failed = failed + 1
    io.write("FAIL " .. t.name .. "\n" .. tostring(err) .. "\n")
  end
end
if failed > 0 then os.exit(1) end
io.write("all " .. tostring(#tests) .. " addon tests passed\n")
