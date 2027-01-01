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
    map_id = 51,
    instance_name = "Test Instance",
    player_name = "Tester",
    player_surname = "",
    player_full = "Tester",
    player_class = "MAGE",
    logging_read_fail = 0,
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
    return S.instance_name, S.instance_type, 1, "Normal", 5, 0, false, S.map_id, 5
  end
  UnitName = function(unit)
    if unit == "player" then return S.player_name, S.player_surname end
    local p = S.party[unit]
    if p then return p.name, p.surname end
    return nil, nil
  end
  UnitFullName = function(unit)
    if unit == "player" then return S.player_full, S.player_surname end
    local p = S.party[unit]
    if p then return p.name, p.surname end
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
      if S.logging_read_fail and S.logging_read_fail > 0 then
        S.logging_read_fail = S.logging_read_fail - 1
        error("logging state unavailable")
      end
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

local function slash(cmd)
  SlashCmdList["CSLIVE"](cmd)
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
local function decode_all_batches()
  local buffers = {}
  local order = {}
  local raw = {}
  local max_data_line = 0
  local max_filler_line = 0
  local batches = {}
  for i = 1, #S.messages do
    local msg = S.messages[i]
    raw[#raw + 1] = msg
    if msg:sub(1, 7) == "CSLPAD " then
      if #msg > max_filler_line then max_filler_line = #msg end
      if #batches > 0 then
        batches[#batches].filler_count = batches[#batches].filler_count + 1
        batches[#batches].filler_bytes = batches[#batches].filler_bytes + #msg
      end
    elseif msg:sub(1, 5) == "CSL1|" then
      if #msg > max_data_line then max_data_line = #msg end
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
        b = { sid = sid, seq = tonumber(seq), total = tonumber(total), chk = chk, parts = {}, hex = hex, got = 0, filler_count = 0, filler_bytes = 0 }
        buffers[key] = b
        order[#order + 1] = b
      end
      assert(b.total == tonumber(total), "total mismatch")
      assert(b.chk == chk, "chk mismatch")
      b.parts[tonumber(part)] = hex
      b.got = b.got + 1
      if b.got == b.total then
        local joined = {}
        for p = 1, b.total do joined[#joined + 1] = b.parts[p] or "" end
        local payload = from_hex(table.concat(joined))
        assert(checksum(payload) == b.chk, "payload checksum mismatch")
        local lines = {}
        for line in (payload .. "\n"):gmatch("(.-)\n") do
          if #line > 0 then lines[#lines + 1] = line end
        end
        batches[#batches + 1] = { sid = b.sid, seq = b.seq, lines = lines, parts = b.total, filler_count = 0, filler_bytes = 0 }
      end
    end
  end
  return batches, raw, { max_data = max_data_line, max_filler = max_filler_line }
end

local function decode_messages()
  local all, raw, dims = decode_all_batches()
  local records = {}
  local batches = {}
  local filler_bytes = 0
  local filler_count = 0
  for _, b in ipairs(all) do
    local has_loot = false
    for _, line in ipairs(b.lines) do
      if line:sub(1, 2) == "R|" then has_loot = true end
    end
    if has_loot then
      local batch = {}
      for _, line in ipairs(b.lines) do
        if line:sub(1, 2) == "R|" then
          local f = {}
          for piece in (line .. "|"):gmatch("(.-)|") do f[#f + 1] = piece end
          assert(#f == 13, "record field count: " .. line)
          assert(f[1] == "R", "record tag")
          local rec = {
            sid = f[2], key = f[3], kind = f[4], id = tonumber(f[5]),
            name = from_hex(f[6]), quality = tonumber(f[7]),
            rollAt = tonumber(f[8]), rollId = tonumber(f[9]),
            mapId = tonumber(f[10]), visitId = tonumber(f[11]),
            winner = f[12] ~= "" and from_hex(f[12]) or nil,
            players = {},
            line = line,
          }
          assert(#rec.sid == 16, "record sid")
          assert(rec.mapId and rec.mapId > 0, "record map id")
          assert(rec.visitId and rec.visitId > 0, "record visit id")
          if f[13] ~= "" then
            for token in (f[13] .. ";"):gmatch("(.-);") do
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
      batches[#batches + 1] = { sid = b.sid, seq = b.seq, records = batch, parts = b.parts }
      filler_bytes = filler_bytes + b.filler_bytes
      filler_count = filler_count + b.filler_count
    end
  end
  return records, batches, filler_bytes, filler_count, raw, dims
end

local function decode_presence()
  local all = decode_all_batches()
  local out = {}
  for _, b in ipairs(all) do
    for _, line in ipairs(b.lines) do
      if line:sub(1, 2) == "P|" then
        local f = {}
        for piece in (line .. "|"):gmatch("(.-)|") do f[#f + 1] = piece end
        assert(#f == 12, "presence field count: " .. line)
        assert(f[1] == "P", "presence tag")
        local rec = {
          sid = f[2], key = f[3], state = f[4],
          mapId = tonumber(f[5]), visitId = tonumber(f[6]),
          zone = from_hex(f[7]), at = tonumber(f[8]),
          encId = tonumber(f[9]), encName = from_hex(f[10]),
          fightStart = tonumber(f[11]),
          roster = {},
          line = line,
          filler_count = b.filler_count,
          filler_bytes = b.filler_bytes,
          parts = b.parts,
        }
        assert(#rec.sid == 16, "presence sid")
        assert(rec.at and rec.at > 0, "presence time")
        if f[12] ~= "" then
          for token in (f[12] .. ";"):gmatch("(.-);") do
            if #token > 0 then
              local nm, cls = token:match("^(.-):([a-z]+)$")
              assert(nm and cls, "presence roster token")
              rec.roster[#rec.roster + 1] = { name = from_hex(nm), cls = cls }
            end
          end
        end
        out[#out + 1] = rec
      end
    end
  end
  return out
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
  assert_eq(#decode_messages(), 0, "nothing logged for logging state")
  slash()
  local status = S.prints[#S.prints]
  assert(status:find("combat logging on", 1, true), status)
  assert(status:find("advanced on", 1, true), status)
  assert(status:find("items recorded: 0", 1, true), status)
  assert(status:find("last write:", 1, true), status)
  assert_eq(#decode_messages(), 0)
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

test("unreadable logging state keeps retrying, then succeeds or warns", function()
  reset({ logging_read_fail = 2 })
  advance(0.6)
  assert_eq(S.cvar_calls, 0, "first read failed")
  advance(5)
  assert_eq(S.cvar_calls, 0, "second read failed")
  advance(5)
  assert_eq(S.cvar_calls, 1, "third attempt can read and fix")
  assert_eq(S.logging.enabled, true)
  assert_eq(S.logging.advanced, true)
  -- Persistent read failure still warns once after the retry window.
  reset({ logging_read_fail = 999 })
  advance(31)
  local warnings = 0
  for _, p in ipairs(S.prints) do
    if p:find("could not turn on combat logging", 1, true) then warnings = warnings + 1 end
  end
  assert_eq(warnings, 1, "warning after retries")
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

test("outside instances nothing changes; manual off is respected after a stable confirmation", function()
  reset({ instance_type = "none", logging = { enabled = true, advanced = true } })
  advance(60)
  assert_eq(S.cvar_calls, 0)
  assert_eq(S.logging_calls, 0)
  S.instance_type = "party"
  S.fire("PLAYER_ENTERING_WORLD", false, false)
  advance(0.6)
  assert_eq(S.logging.enabled, true)
  advance(30)
  local calls = S.logging_calls
  -- Player turns logging off after it was confirmed on with no own change in between.
  S.logging.enabled = false
  S.fire("ENCOUNTER_START", 1, "Boss", 1, 5, 51)
  advance(0.2)
  assert_eq(S.logging_calls, calls, "does not turn it back on in same visit")
  assert_eq(S.logging.enabled, false)
  slash()
  local status = S.prints[#S.prints]
  assert(status:find("combat logging off", 1, true), status)
  assert(status:find("manual off", 1, true), status)
  -- ENCOUNTER_START still respects the manual off.
  S.fire("ENCOUNTER_START", 1, "Boss", 1, 5, 51)
  advance(2)
  assert_eq(S.logging_calls, calls, "encounter start respects manual off")
  -- A reload is a new visit and turns it on again.
  S.fire("PLAYER_ENTERING_WORLD", false, true)
  advance(0.6)
  assert_eq(S.logging_calls, calls + 1, "reload is a new visit")
  assert_eq(S.logging.enabled, true)
end)

test("30s recheck and ENCOUNTER_START recover logging, with own-change uncertainty kept on", function()
  reset({ logging = { enabled = true, advanced = false }, cvar_drops_logging = true })
  advance(0.6)
  assert_eq(S.logging.enabled, true)
  assert_eq(S.logging.advanced, true)
  local on_lines = 0
  for _, p in ipairs(S.prints) do if p:find("combat logging is on", 1, true) then on_lines = on_lines + 1 end end
  assert_eq(on_lines, 1)
  -- Right after our own CVar change a drop to off is ambiguous: keep logging on.
  S.logging.enabled = false
  S.logging.advanced = true
  advance(30)
  assert_eq(S.logging_calls, 2, "re-enabled by the 30s recheck")
  assert_eq(S.logging.enabled, true)
  -- First check at 30s saw it on and clears the own-change uncertainty.
  on_lines = 0
  for _, p in ipairs(S.prints) do if p:find("combat logging is on", 1, true) then on_lines = on_lines + 1 end end
  assert_eq(on_lines, 2, "one line for the recovery")
  -- A drop observed by ENCOUNTER_START with advanced off is fixed too.
  S.logging.enabled = true
  S.logging.advanced = false
  S.fire("ENCOUNTER_START", 2, "Boss", 1, 5, 51)
  assert_eq(S.logging.advanced, true, "encounter start turns advanced on")
  assert_eq(S.logging.enabled, true)
  local count = 0
  for _, p in ipairs(S.prints) do if p:find("combat logging is on", 1, true) then count = count + 1 end end
  assert_eq(count, 3, "one line for encounter recovery")
end)

test("/cslive off stops automatic logging for that visit and new visit resets it", function()
  reset()
  slash("off")
  advance(60)
  assert_eq(S.cvar_calls, 0)
  assert_eq(S.logging_calls, 0)
  slash()
  assert(S.prints[#S.prints]:find("auto off for this visit", 1, true), S.prints[#S.prints])
  S.fire("ENCOUNTER_START", 1, "Boss", 1, 5, 51)
  advance(5)
  assert_eq(S.logging_calls, 0)
  S.fire("PLAYER_ENTERING_WORLD", false, true)
  advance(0.6)
  assert_eq(S.cvar_calls, 1)
  assert_eq(S.logging_calls, 1)
  assert_eq(S.logging.enabled, true)
end)

test("loading screen makes a drop ambiguous and prefers keeping logging on", function()
  reset({ logging = { enabled = true, advanced = true } })
  advance(0.6)
  advance(30)
  S.fire("LOADING_SCREEN_ENABLED")
  S.logging.enabled = false
  S.fire("ENCOUNTER_START", 1, "Boss", 1, 5, 51)
  advance(0.1)
  assert_eq(S.logging_calls, 1, "ambiguous drop is re-enabled")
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
  assert_eq(#decode_messages(), 0, "no incomplete roll logged")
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
  assert_eq(#decode_messages(), 0, "open roll not yet logged")
  chat("Alice Slayer needs " .. link)
  chat("Bob passes " .. link)
  chat("Cara greeds " .. link)
  chat("You greed " .. link)
  chat("42 for " .. link .. " greeded by Cara")
  chat("You greed won with 91 for " .. link)
  advance(0.6)
  local recs, batches = decode_messages()
  assert_eq(#recs, 1)
  assert(batches[1].parts >= 1)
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
  local _, _, filler_bytes, filler_count, raw, dims = decode_messages()
  assert_eq(filler_count, 657)
  assert(filler_bytes >= 65536 + 100, "filler >= 64 KiB plus one line: " .. tostring(filler_bytes))
  assert(dims.max_data <= 220, "data line <= 220: " .. tostring(dims.max_data))
  assert(dims.max_filler <= 100, "filler line <= 100: " .. tostring(dims.max_filler))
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
  assert_eq(#decode_messages(), 0, "waits to group")
  chat("You receive loot: " .. epic .. ".")
  chat("Bob receives loot: " .. green .. "x2.")
  chat("You receive loot: " .. common .. ".")
  advance(0.8)
  assert_eq(#decode_messages(), 0, "still grouping before 2s")
  advance(0.3)
  local recs, batches = decode_messages()
  assert_eq(#recs, 3, "three uncommon+ items")
  assert_eq(#batches, 1, "grouped in one batch")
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

test("own full name is stored, first name maps only for self and namesakes stay separate", function()
  reset({
    strings = { YOU = "Du" },
    player_name = "Tester",
    player_surname = "Main",
    player_full = "Tester Main",
    party = {
      party1 = { name = "Tester", surname = "Other", class = "WARRIOR" },
      party2 = { name = "Alice", surname = "Slayer", class = "MAGE" },
    },
  })
  advance(0.6)
  local link = item_link(4001, "Name Ring", 3)
  start_roll(8, link, 3)
  chat("Du needs " .. link)
  chat("Tester Main greeds " .. link)
  chat("Tester Other passes " .. link)
  chat("Tester disenchants " .. link)
  chat("Tester Other won " .. link)
  advance(0.6)
  local recs = decode_messages()
  assert_eq(#recs, 1)
  local r = recs[1]
  local count = 0
  for _ in pairs(r.players) do count = count + 1 end
  assert_eq(count, 2, "own player and namesake stay apart")
  assert(r.players["Tester Main"], "own full name stored")
  assert_eq(r.players["Tester Main"].class, "mage")
  assert_eq(r.players["Tester Main"].choice, "de")
  assert_eq(r.players["Tester Other"].class, "warrior")
  assert_eq(r.players["Tester Other"].choice, "pass")
  assert_eq(r.winner, "Tester Other")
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
  assert_eq(#decode_messages(), 0, "nothing recorded from secret values")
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

test("loot is recorded only in dungeons/raids with map and visit ids", function()
  reset({ instance_type = "none", logging = { enabled = true, advanced = true } })
  advance(0.6)
  local link0 = item_link(8000, "Open World Ring", 3)
  start_roll(20, link0, 3)
  chat("Alice needs " .. link0)
  chat("Alice won " .. link0)
  advance(0.6)
  assert_eq(#S.messages, 0, "no loot in open world")

  S.instance_type = "party"
  S.map_id = 101
  S.fire("PLAYER_ENTERING_WORLD", false, false)
  advance(0.6)
  local link1 = item_link(8001, "First Visit Ring", 3)
  start_roll(21, link1, 3)
  chat("Alice needs " .. link1)
  chat("Alice won " .. link1)
  advance(0.6)
  local recs = decode_messages()
  assert_eq(#recs, 1)
  assert_eq(recs[1].mapId, 101)
  assert_eq(recs[1].visitId, 1)

  S.instance_type = "none"
  S.fire("ZONE_CHANGED_NEW_AREA")
  advance(0.2)
  S.instance_type = "raid"
  S.map_id = 101
  S.fire("PLAYER_ENTERING_WORLD", false, false)
  advance(0.6)
  local link2 = item_link(8002, "Second Visit Ring", 3)
  start_roll(22, link2, 3)
  chat("Bob needs " .. link2)
  chat("Bob won " .. link2)
  advance(0.6)
  recs = decode_messages()
  assert_eq(#recs, 2)
  assert_eq(recs[2].mapId, 101)
  assert_eq(recs[2].visitId, 2, "new visit for re-entering same dungeon")

  S.map_id = 202
  S.fire("PLAYER_ENTERING_WORLD", false, false)
  advance(0.6)
  local link3 = item_link(8003, "Other Map Ring", 3)
  start_roll(23, link3, 3)
  chat("Cara needs " .. link3)
  chat("Cara won " .. link3)
  advance(0.6)
  recs = decode_messages()
  assert_eq(#recs, 3)
  assert_eq(recs[3].mapId, 202)
  assert_eq(recs[3].visitId, 3, "new visit for a different map")
end)

test("group classes are retained while names are secret and cleared on a new group or big list", function()
  reset({
    logging = { enabled = true, advanced = true },
    party = { party1 = { name = "Alice", surname = "Slayer", class = "WARRIOR" } },
  })
  advance(0.6)
  local secret = setmetatable({}, { __tostring = function() error("secret") end })
  secret_values[secret] = true
  S.party.party1.name = secret
  S.party.party1.surname = secret
  S.fire("GROUP_ROSTER_UPDATE")
  local link = item_link(8101, "Secret Group Ring", 3)
  start_roll(30, link, 3)
  chat("Alice Slayer needs " .. link)
  chat("Alice Slayer won " .. link)
  advance(0.6)
  local recs = decode_messages()
  assert_eq(#recs, 1)
  assert_eq(recs[1].players["Alice Slayer"].class, "warrior", "class learned before entering is retained")

  -- Completely different visible group clears the old entries.
  S.party = { party1 = { name = "Bob", surname = "Builder", class = "ROGUE" } }
  S.fire("GROUP_ROSTER_UPDATE")
  local link2 = item_link(8102, "Changed Group Ring", 3)
  start_roll(31, link2, 3)
  chat("Alice Slayer needs " .. link2)
  chat("Bob Builder needs " .. link2)
  chat("Bob Builder won " .. link2)
  advance(0.6)
  recs = decode_messages()
  local r2 = recs[2]
  assert_eq(r2.players["Alice Slayer"].class, nil, "old group member cleared")
  assert_eq(r2.players["Bob Builder"].class, "rogue", "new group member stored")

  -- A huge changing list clears old entries too.
  local big = {}
  for i = 1, 305 do
    big["party" .. tostring(i)] = { name = "Giant" .. tostring(i), surname = "Hero", class = "MAGE" }
  end
  S.party = big
  S.fire("GROUP_ROSTER_UPDATE")
  local link3 = item_link(8103, "Big Group Ring", 3)
  start_roll(32, link3, 3)
  chat("Bob Builder needs " .. link3)
  chat("Giant305 Hero needs " .. link3)
  chat("Giant305 Hero won " .. link3)
  advance(0.6)
  recs = decode_messages()
  local r3 = recs[3]
  assert_eq(r3.players["Bob Builder"].class, nil, "big list clears old entries")
  assert_eq(r3.players["Giant305 Hero"].class, "mage", "current big list still stored")
end)

test("duplicate roll id in the same session keeps the new drop under a new key", function()
  reset({ logging = { enabled = true, advanced = true } })
  advance(0.6)
  local link1 = item_link(8201, "First Roll ID Drop", 3)
  start_roll(55, link1, 3)
  chat("Alice needs " .. link1)
  chat("Alice won " .. link1)
  advance(0.6)
  local recs = decode_messages()
  assert_eq(#recs, 1)
  assert_eq(recs[1].rollId, 55)
  local key1 = recs[1].key
  local link2 = item_link(8202, "Reused Roll ID Drop", 4)
  S.roll_links[55] = link2
  S.roll_info[55] = { name = "Reused Roll ID Drop", quality = 4, texture = "x", count = 1 }
  S.fire("START_LOOT_ROLL", 55, 60000, 1)
  chat("Bob needs " .. link2)
  chat("Bob won " .. link2)
  advance(0.6)
  recs = decode_messages()
  assert_eq(#recs, 2, "second drop not dropped")
  assert_eq(recs[2].rollId, 55)
  assert(recs[2].key ~= key1, "new record key")
  assert_eq(recs[2].winner, "Bob")
end)

test("loot history link id picks the right one of two simultaneous identical rolls", function()
  reset({ logging = { enabled = true, advanced = true } })
  advance(0.6)
  local link = item_link(8301, "Twin Roll Item", 3)
  start_roll(201, link, 3)
  start_roll(202, link, 3)
  chat("|HlootHistory:202|h[Loot]|h: Alice needs " .. link)
  chat("|HlootHistory:202|h[Loot]|h: Alice won " .. link)
  advance(0.6)
  local recs = decode_messages()
  assert_eq(#recs, 1, "only the linked roll finished")
  assert_eq(recs[1].rollId, 202)
  assert_eq(recs[1].winner, "Alice")
  chat("Bob needs " .. link)
  chat("Bob won " .. link)
  advance(0.6)
  recs = decode_messages()
  assert_eq(#recs, 2)
  local r201, r202
  for _, r in ipairs(recs) do
    if r.rollId == 201 then r201 = r end
    if r.rollId == 202 then r202 = r end
  end
  assert(r201 and r202, "both rolls recorded")
  assert_eq(r201.winner, "Bob")
  assert_eq(r201.players["Bob"].choice, "need")
  assert_eq(r202.winner, "Alice")
  assert_eq(r202.players["Alice"].choice, "need")
  assert(r202.players["Bob"] == nil, "unlinked line did not go to the finished roll")
end)

local LOCALE_LOOT_STRINGS = {
  enUS = {
    YOU = "You",
    LOOT_ROLL_NEED_SELF = "|HlootHistory:%d|h[Loot]|h: You have selected Need for: %s",
    LOOT_ROLL_GREED = "|HlootHistory:%d|h[Loot]|h: %s has selected Greed for: %s",
    LOOT_ROLL_PASSED = "|HlootHistory:%d|h[Loot]|h: %s passed on: %s",
    LOOT_ROLL_ROLLED_NEED = "|HlootHistory:%d|h[Loot]|h: Need Roll - %d for %s by %s",
    LOOT_ROLL_ROLLED_GREED = "|HlootHistory:%d|h[Loot]|h: Greed Roll - %d for %s by %s",
    LOOT_ROLL_YOU_WON = "|HlootHistory:%d|h[Loot]|h: You won: %s",
    LOOT_ROLL_WON = "|HlootHistory:%d|h[Loot]|h: %s won: %s",
    LOOT_ROLL_ALL_PASSED = "|HlootHistory:%d|h[Loot]|h: Everyone passed on: %s",
    LOOT_ITEM = "%s receives loot: %s.",
    LOOT_ITEM_SELF = "You receive loot: %s",
    LOOT_ITEM_MULTIPLE = "%s receives loot: %sx%d.",
    LOOT_ITEM_PUSHED_SELF = "You receive item: %s",
  },
  deDE = {
    YOU = "Ihr",
    LOOT_ROLL_NEED_SELF = "|HlootHistory:%d|h[Beute]|h: Ihr habt \"Bedarf\" ausgewählt für: %s",
    LOOT_ROLL_GREED = "|HlootHistory:%d|h[Beute]|h: %s hat für %s Gier ausgewählt",
    LOOT_ROLL_PASSED = "|HlootHistory:%d|h[Beute]|h: Weitergegeben von %s: %s",
    LOOT_ROLL_ROLLED_NEED = "|HlootHistory:%d|h[Beute]|h: Wurf für eigenen Bedarf: %d für %s von %s",
    LOOT_ROLL_ROLLED_GREED = "|HlootHistory:%d|h[Beute]|h: Wurf für Gold: %d für %s von %s",
    LOOT_ROLL_YOU_WON = "|HlootHistory:%d|h[Beute]|h: Gewonnen von Euch: %s",
    LOOT_ROLL_WON = "|HlootHistory:%d|h[Beute]|h: Gewonnen von %s: %s",
    LOOT_ROLL_ALL_PASSED = "|HlootHistory:%d|h[Beute]|h: Alle haben gepasst auf: %s",
    LOOT_ITEM = "%s bekommt Beute: %s.",
    LOOT_ITEM_SELF = "Ihr erhaltet Beute: %s",
    LOOT_ITEM_MULTIPLE = "%s erhält Beute: %sx%d.",
    LOOT_ITEM_PUSHED_SELF = "Ihr erhaltet einen Gegenstand: %s",
  },
  esES = {
    YOU = "Tú",
    LOOT_ROLL_NEED_SELF = "|HlootHistory:%d|h[Botín]|h: Has seleccionado necesidad para: %s",
    LOOT_ROLL_GREED = "|HlootHistory:%d|h[Botín]|h: %s ha seleccionado Codicia para: %s",
    LOOT_ROLL_PASSED = "|HlootHistory:%d|h[Botín]|h: %s ha dejado pasar: %s",
    LOOT_ROLL_ROLLED_NEED = "|HlootHistory:%d|h[Botín]|h: Tirada de necesidad: %d para %s por %s",
    LOOT_ROLL_ROLLED_GREED = "|HlootHistory:%d|h[Botín]|h: Tirada de codicia: %d para %s por %s",
    LOOT_ROLL_YOU_WON = "|HlootHistory:%d|h[Botín]|h: Has ganado: %s",
    LOOT_ROLL_WON = "|HlootHistory:%d|h[Botín]|h: %s ha ganado: %s",
    LOOT_ROLL_ALL_PASSED = "|HlootHistory:%d|h[Botín]|h: Todos han pasado de: %s",
    LOOT_ITEM = "%s recibe el botín: %s.",
    LOOT_ITEM_SELF = "Recibes botín: %s",
    LOOT_ITEM_MULTIPLE = "%s recibe el botín: %sx%d.",
    LOOT_ITEM_PUSHED_SELF = "Recibes: %s",
  },
  esMX = {
    YOU = "Tú",
    LOOT_ROLL_NEED_SELF = "|HlootHistory:%d|h[Botín]|h: Has seleccionado Necesidad para: %s",
    LOOT_ROLL_GREED = "|HlootHistory:%d|h[Botín]|h: %s ha seleccionado codicia para: %s",
    LOOT_ROLL_PASSED = "|HlootHistory:%d|h[Botín]|h: %s ha dejado pasar: %s",
    LOOT_ROLL_ROLLED_NEED = "|HlootHistory:%d|h[Botín]|h: Tiro por necesidad - %d para %s por %s",
    LOOT_ROLL_ROLLED_GREED = "|HlootHistory:%d|h[Botín]|h: Tiro por codicia - %d para %s por %s",
    LOOT_ROLL_YOU_WON = "|HlootHistory:%d|h[Botín]|h: Has ganado: %s",
    LOOT_ROLL_WON = "|HlootHistory:%d|h[Botín]|h: %s ha ganado: %s",
    LOOT_ROLL_ALL_PASSED = "|HlootHistory:%d|h[Botín]|h: Todos han dejado pasar: %s",
    LOOT_ITEM = "%s recibe el botín: %s.",
    LOOT_ITEM_SELF = "Recibes botín: %s",
    LOOT_ITEM_MULTIPLE = "%s recibe el botín: %sx%d.",
    LOOT_ITEM_PUSHED_SELF = "Recibes: %s",
  },
  frFR = {
    YOU = "Votre personnage",
    LOOT_ROLL_NEED_SELF = "|HlootHistory:%d|h[Butin]|h : Vous avez choisi Besoin pour : %s",
    LOOT_ROLL_GREED = "|HlootHistory:%d|h[Butin]|h : %s a choisi Cupidité pour : %s",
    LOOT_ROLL_PASSED = "|HlootHistory:%d|h[Butin]|h : %s a passé pour : %s",
    LOOT_ROLL_ROLLED_NEED = "|HlootHistory:%d|h[Butin]|h : Jet de Besoin - %d pour %s par %s",
    LOOT_ROLL_ROLLED_GREED = "|HlootHistory:%d|h[Butin]|h : Jet de Cupidité - %d pour %s par %s",
    LOOT_ROLL_YOU_WON = "|HlootHistory:%d|h[Butin]|h : Vous avez gagné : %s",
    LOOT_ROLL_WON = "|HlootHistory:%d|h[Butin]|h : %s a gagné : %s",
    LOOT_ROLL_ALL_PASSED = "|HlootHistory:%d|h[Butin]|h : Tout le monde a passé : %s",
    LOOT_ITEM = "%s reçoit le butin : %s.",
    LOOT_ITEM_SELF = "Vous recevez le butin : %s",
    LOOT_ITEM_MULTIPLE = "%s reçoit le butin : %sx%d.",
    LOOT_ITEM_PUSHED_SELF = "Vous recevez l’objet : %s",
  },
  itIT = {
    YOU = "You",
    LOOT_ROLL_NEED_SELF = "|HlootHistory:%d|h[Loot]|h: You have selected Need for: %s",
    LOOT_ROLL_GREED = "|HlootHistory:%d|h[Loot]|h: %s has selected Greed for: %s",
    LOOT_ROLL_PASSED = "|HlootHistory:%d|h[Loot]|h: %s passed on: %s",
    LOOT_ROLL_ROLLED_NEED = "|HlootHistory:%d|h[Loot]|h: Need Roll - %d for %s by %s",
    LOOT_ROLL_ROLLED_GREED = "|HlootHistory:%d|h[Loot]|h: Greed Roll - %d for %s by %s",
    LOOT_ROLL_YOU_WON = "|HlootHistory:%d|h[Loot]|h: You won: %s",
    LOOT_ROLL_WON = "|HlootHistory:%d|h[Loot]|h: %s won: %s",
    LOOT_ROLL_ALL_PASSED = "|HlootHistory:%d|h[Loot]|h: Everyone passed on: %s",
    LOOT_ITEM = "%s receives loot: %s.",
    LOOT_ITEM_SELF = "You receive loot: %s",
    LOOT_ITEM_MULTIPLE = "%s receives loot: %sx%d.",
    LOOT_ITEM_PUSHED_SELF = "You receive item: %s",
  },
  koKR = {
    YOU = "당신",
    LOOT_ROLL_NEED_SELF = "|HlootHistory:%d|h[전리품]|h: 입찰을 선택했습니다: %s",
    LOOT_ROLL_GREED = "|HlootHistory:%d|h[전리품]|h: %s 님이 차비를 선택했습니다: %s",
    LOOT_ROLL_PASSED = "|HlootHistory:%d|h[전리품]|h: %s 님이 주사위 굴리기를 포기했습니다: %s",
    LOOT_ROLL_ROLLED_NEED = "|HlootHistory:%1$d|h[전리품]|h: %4$s 님이 입찰 아이템에 주사위를 굴려 %2$d|1이;가; 나왔습니다: %3$s",
    LOOT_ROLL_ROLLED_GREED = "|HlootHistory:%1$d|h[전리품]|h: %4$s 님이 차비 아이템에 주사위를 굴려 %2$d|1이;가; 나왔습니다: %3$s",
    LOOT_ROLL_YOU_WON = "|HlootHistory:%d|h[전리품]|h: 아이템을 차지했습니다: %s",
    LOOT_ROLL_WON = "|HlootHistory:%d|h[전리품]|h: %s 님이 아이템을 차지했습니다: %s",
    LOOT_ROLL_ALL_PASSED = "|HlootHistory:%d|h[전리품]|h: 모두 포기: %s",
    LOOT_ITEM = "%s님이 아이템을 획득했습니다: %s",
    LOOT_ITEM_SELF = "아이템을 획득했습니다: %s",
    LOOT_ITEM_MULTIPLE = "%s님이 아이템을 획득했습니다: %sx%d",
    LOOT_ITEM_PUSHED_SELF = "아이템을 획득했습니다: %s",
  },
  ptBR = {
    YOU = "Você",
    LOOT_ROLL_NEED_SELF = "|HlootHistory:%d|h[Saque]|h: Você selecionou Necessidade para: %s",
    LOOT_ROLL_GREED = "|HlootHistory:%d|h[Saque]|h: %s selecionou Ganância para: %s",
    LOOT_ROLL_PASSED = "|HlootHistory:%d|h[Saque]|h: %s passou: %s",
    LOOT_ROLL_ROLLED_NEED = "|HlootHistory:%d|h[Saque]|h: Rolagem de Necessidade - %d para %s por %s",
    LOOT_ROLL_ROLLED_GREED = "|HlootHistory:%d|h[Saque]|h: Rolagem de Ganância - %d para %s por %s",
    LOOT_ROLL_YOU_WON = "|HlootHistory:%d|h[Saque]|h: Você ganhou: %s",
    LOOT_ROLL_WON = "|HlootHistory:%d|h[Saque]|h: %s ganhou: %s",
    LOOT_ROLL_ALL_PASSED = "|HlootHistory:%d|h[Saque]|h: Todos dispensaram: %s",
    LOOT_ITEM = "%s recebe o saque: %s.",
    LOOT_ITEM_SELF = "Você recebe o saque: %s",
    LOOT_ITEM_MULTIPLE = "%s recebe o saque: %sx%d.",
    LOOT_ITEM_PUSHED_SELF = "Você recebe o item: %s",
  },
  ruRU = {
    YOU = "Вы",
    LOOT_ROLL_NEED_SELF = "|HlootHistory:%d|h[Добыча]|h: Разыгрывается: %s. Вы сказали: \"Мне это нужно\".",
    LOOT_ROLL_GREED = "\"|HlootHistory:%d|h[Разыгрывается]|h: %s. %s: \"Не откажусь\".\"",
    LOOT_ROLL_PASSED = "|HlootHistory:%d|h[Добыча]|h: %s отказывается от предмета \"%s\".",
    LOOT_ROLL_ROLLED_NEED = "|HlootHistory:%1$d|h[Добыча]|h: разыгрывается предмет \"%3$s\". Результат броска \"Мне это нужно\" у игрока %4$s: %2$d.",
    LOOT_ROLL_ROLLED_GREED = "|HlootHistory:%1$d|h[Добыча]|h: разыгрывается предмет \"%3$s\". Результат броска \"Не откажусь\" у игрока %4$s: %2$d.",
    LOOT_ROLL_YOU_WON = "|HlootHistory:%d|h[Добыча]|h: вы выиграли предмет \"%s\".",
    LOOT_ROLL_WON = "|HlootHistory:%d|h[Добыча]|h: %s выигрывает предмет \"%s\".",
    LOOT_ROLL_ALL_PASSED = "|HlootHistory:%d|h[Добыча]|h: все отказываются от: %s",
    LOOT_ITEM = "%s получает добычу: %s.",
    LOOT_ITEM_SELF = "Ваша добыча: %s.",
    LOOT_ITEM_MULTIPLE = "%s получает добычу: %sx%d.",
    LOOT_ITEM_PUSHED_SELF = "Вы получили предмет: %s.",
  },
  zhCN = {
    YOU = "你",
    LOOT_ROLL_NEED_SELF = "|HlootHistory:%d|h[战利品]|h：你选择了需求取向：%s",
    LOOT_ROLL_GREED = "|HlootHistory:%d|h[战利品]|h：%s为%s选择了贪婪取向",
    LOOT_ROLL_PASSED = "|HlootHistory:%d|h[战利品]|h：%s放弃了：%s",
    LOOT_ROLL_ROLLED_NEED = "|HlootHistory:%d|h[战利品]|h：（需求）%d点：%s（%s）",
    LOOT_ROLL_ROLLED_GREED = "|HlootHistory:%d|h[战利品]|h：（贪婪）%d点：%s（%s）",
    LOOT_ROLL_YOU_WON = "|HlootHistory:%d|h[战利品]|h：你赢得了：%s",
    LOOT_ROLL_WON = "|HlootHistory:%d|h[战利品]|h：%s赢得了：%s",
    LOOT_ROLL_ALL_PASSED = "|HlootHistory:%d|h[战利品]|h：所有人都放弃了：%s",
    LOOT_ITEM = "%s获得了物品：%s。",
    LOOT_ITEM_SELF = "你获得了战利品：%s",
    LOOT_ITEM_MULTIPLE = "%s获得了物品：%sx%d。",
    LOOT_ITEM_PUSHED_SELF = "你获得了物品：%s",
  },
  zhTW = {
    YOU = "你",
    LOOT_ROLL_NEED_SELF = "|HlootHistory:%d|h[戰利品]|h：你選擇了需求：%s",
    LOOT_ROLL_GREED = "|HlootHistory:%d|h[戰利品]|h：%s選擇了貪婪：%s",
    LOOT_ROLL_PASSED = "|HlootHistory:%d|h[戰利品]|h：%s放棄了：%s",
    LOOT_ROLL_ROLLED_NEED = "|HlootHistory:%1$d|h[戰利品]|h：需求 - %3$s由%4$s擲出%2$d",
    LOOT_ROLL_ROLLED_GREED = "|HlootHistory:%1$d|h[戰利品]|h：貪婪 - %3$s由%4$s擲出%2$d",
    LOOT_ROLL_YOU_WON = "|HlootHistory:%d|h[戰利品]|h：你贏得了：%s",
    LOOT_ROLL_WON = "|HlootHistory:%d|h[戰利品]|h：%s贏得了：%s",
    LOOT_ROLL_ALL_PASSED = "|HlootHistory:%d|h[戰利品]|h：所有人都放棄了：%s",
    LOOT_ITEM = "%s 拾取了物品: %s。",
    LOOT_ITEM_SELF = "你拾取了物品：%s",
    LOOT_ITEM_MULTIPLE = "%s獲得拾取：%sx%d。",
    LOOT_ITEM_PUSHED_SELF = "你獲得了物品：%s",
  },
}


local function script_link(id, quality, name)
  return "|cnIQ" .. tostring(quality) .. ":|Hitem:" .. tostring(id) .. "::::::::60:::::|h[" .. name .. "]|h|r"
end

local function format_global(key, ...)
  local fmt = S.strings[key] or _G[key]
  assert(type(fmt) == "string", "missing global string " .. key)
  local args = { ... }
  local seq = 0
  return (fmt:gsub("%%(%d*)(%$?)([sd])", function(n, d, c)
    if d == "$" then return tostring(args[tonumber(n)]) end
    seq = seq + 1
    return tostring(args[seq])
  end))
end

local function locale_loot_signature(locale)
  reset({
    map_id = 229,
    player_name = "Alex",
    player_surname = "Stone",
    player_class = "MAGE",
    party = {
      party1 = { name = "Bryn", surname = "Vale", class = "PRIEST" },
      party2 = { name = "Alex", surname = "Moor", class = "ROGUE" },
      party3 = { name = "Cade", surname = "Holt", class = "WARRIOR" },
    },
    strings = LOCALE_LOOT_STRINGS[locale],
  })
  advance(0.6)
  local A = script_link(1001, 3, "Blade of: Test (won)")
  local B = script_link(1002, 4, "Twin Ring")
  start_roll(31, A, 3)
  start_roll(32, B, 4)
  start_roll(33, B, 4)
  advance(3)
  local function say(key, ...)
    chat(format_global(key, ...))
  end
  local rolls = { { 31, A }, { 32, B }, { 33, B } }
  for i = 1, #rolls do
    local r, link = rolls[i][1], rolls[i][2]
    say("LOOT_ROLL_NEED_SELF", r, link)
    say("LOOT_ROLL_GREED", r, "Bryn Vale", link)
    say("LOOT_ROLL_PASSED", r, "Alex Moor", link)
    say("LOOT_ROLL_GREED", r, "Cade Holt", link)
  end
  advance(5)
  say("LOOT_ROLL_ROLLED_NEED", 31, 77, A, "Alex Stone")
  say("LOOT_ROLL_ROLLED_GREED", 31, 12, A, "Bryn Vale")
  say("LOOT_ROLL_ROLLED_GREED", 31, 99, A, "Cade Holt")
  say("LOOT_ROLL_YOU_WON", 31, A)
  say("LOOT_ITEM_SELF", A)
  say("LOOT_ROLL_ROLLED_NEED", 33, 5, B, "Alex Stone")
  say("LOOT_ROLL_ROLLED_GREED", 33, 60, B, "Bryn Vale")
  say("LOOT_ROLL_WON", 33, "Bryn Vale", B)
  say("LOOT_ITEM", "Bryn Vale", B)
  say("LOOT_ROLL_ALL_PASSED", 32, B)
  say("LOOT_ITEM", "Alex Moor", script_link(1003, 3, "Master Cloak"))
  say("LOOT_ITEM", "Bryn Vale", script_link(1004, 1, "Linen"))
  say("LOOT_ITEM_MULTIPLE", "Cade Holt", script_link(1005, 2, "Green Shard"), 2)
  say("LOOT_ITEM_PUSHED_SELF", script_link(1006, 3, "Quest Thing"))
  advance(10)
  local _, batches = decode_messages()
  local last = {}
  for i = 1, #batches do
    local batch = batches[i]
    for j = 1, #batch.records do
      local rec = batch.records[j]
      last[rec.sid .. ":" .. rec.key] = rec
    end
  end
  local out = {}
  for _, rec in pairs(last) do
    local players = {}
    for name, p in pairs(rec.players) do
      players[#players + 1] = name .. "/" .. (p.class or "") .. "/" .. (p.choice or "") .. "/" .. (p.roll and tostring(p.roll) or "")
    end
    table.sort(players)
    out[#out + 1] = string.format("%s #%s id%s q%s map%s win=%s [%s]",
      rec.kind, tostring(rec.rollId), tostring(rec.id), tostring(rec.quality),
      tostring(rec.mapId), rec.winner or "", table.concat(players, ", "))
  end
  table.sort(out)
  return table.concat(out, "\n")
end

test("the full loot message set produces the same records in every locale", function()
  local expected = table.concat({
    "l #0 id1003 q3 map229 win=Alex Moor []",
    "l #0 id1005 q2 map229 win=Cade Holt []",
    "r #31 id1001 q3 map229 win=Alex Stone [Alex Moor/rogue/pass/, Alex Stone/mage/need/77, Bryn Vale/priest/greed/12, Cade Holt/warrior/greed/99]",
    "r #32 id1002 q4 map229 win= [Alex Moor/rogue/pass/, Alex Stone/mage/need/, Bryn Vale/priest/greed/, Cade Holt/warrior/greed/]",
    "r #33 id1002 q4 map229 win=Bryn Vale [Alex Moor/rogue/pass/, Alex Stone/mage/need/5, Bryn Vale/priest/greed/60, Cade Holt/warrior/greed/]",
  }, "\n")
  local locales = { "enUS", "deDE", "esES", "esMX", "frFR", "itIT", "koKR", "ptBR", "ruRU", "zhCN", "zhTW" }
  for i = 1, #locales do
    local loc = locales[i]
    local got = locale_loot_signature(loc)
    if got ~= expected then
      error(loc .. " records differ:\n" .. got .. "\n--- expected ---\n" .. expected, 2)
    end
  end
end)

test("presence: enter emits waiting P record with map, zone, visit, roster and filler", function()
  reset({ party = {
    party1 = { name = "Alice", surname = "Slayer", class = "WARRIOR" },
    party2 = { name = "Bob", class = "PRIEST" },
  } })
  local ps = decode_presence()
  assert(#ps >= 1, "enter presence")
  local p = ps[#ps]
  assert_eq(p.state, "w")
  assert_eq(p.mapId, 51)
  assert_eq(p.visitId, 1)
  assert_eq(p.zone, "Test Instance")
  assert_eq(p.encId, 0)
  assert_eq(p.encName, "")
  assert_eq(p.fightStart, 0)
  assert_eq(#p.roster, 2)
  local by_name = {}
  for _, m in ipairs(p.roster) do by_name[m.name] = m.cls end
  assert_eq(by_name["Alice Slayer"], "warrior")
  assert_eq(by_name["Bob"], "priest")
  assert_eq(p.filler_count, 657, "presence writes the same filler")
  assert(p.filler_bytes >= 65536 + 100)
  assert(#decode_messages() == 0, "no loot record on enter")
  local count = #S.messages
  advance(180)
  assert_eq(#S.messages, count, "no periodic presence heartbeat from the addon")
end)

test("presence: leave clears and re-entering the same dungeon gets a new visit", function()
  reset()
  assert_eq(decode_presence()[#decode_presence()].state, "w")
  S.instance_type = "none"
  S.instance_name = "Outside"
  S.fire("ZONE_CHANGED_NEW_AREA")
  local ps = decode_presence()
  assert_eq(ps[#ps].state, "o")
  assert_eq(ps[#ps].mapId, 0)
  assert_eq(ps[#ps].visitId, 0)
  assert_eq(CombatScribeLiveDB.presence, nil, "snapshot cleared on leave")
  advance(5)
  assert_eq(#decode_presence(), #ps, "no keepalive or repeat outside")
  S.instance_type = "party"
  S.instance_name = "Test Instance"
  S.map_id = 51
  S.fire("PLAYER_ENTERING_WORLD", false, false)
  ps = decode_presence()
  assert_eq(ps[#ps].state, "w")
  assert_eq(ps[#ps].visitId, 2, "new visit on re-entry")
  assert_eq(ps[#ps].mapId, 51)
end)

test("presence: encounter start fights with timer, end returns to waiting next", function()
  reset()
  S.clock = 10
  S.fire("ENCOUNTER_START", 101, "Boss One", 1, 5, 51)
  local ps = decode_presence()
  local p = ps[#ps]
  assert_eq(p.state, "f")
  assert_eq(p.encId, 101)
  assert_eq(p.encName, "Boss One")
  assert(p.fightStart > 0, "fight start wall time")
  advance(7)
  S.fire("ENCOUNTER_END", 101, "Boss One", 1, 5, 0, 7000)
  ps = decode_presence()
  p = ps[#ps]
  assert_eq(p.state, "n")
  assert_eq(p.encId, 0)
  assert_eq(p.encName, "")
  assert_eq(p.fightStart, 0)
  assert_eq(p.visitId, 1, "same visit")
  -- A wipe then pull again starts a fresh fight time.
  S.fire("ENCOUNTER_START", 102, "Boss Two", 1, 5, 51)
  ps = decode_presence()
  p = ps[#ps]
  assert_eq(p.state, "f")
  assert_eq(p.encId, 102)
  assert_eq(p.encName, "Boss Two")
end)

test("presence: group changes are debounced and at most about one a minute", function()
  reset({ party = { party1 = { name = "Alice", surname = "Slayer", class = "WARRIOR" } } })
  local base = #decode_presence()
  local before_msgs = #S.messages
  S.party = { party1 = { name = "Cara", surname = "Holt", class = "ROGUE" } }
  S.fire("GROUP_ROSTER_UPDATE")
  S.clock = S.clock + 0.5
  S.party = { party1 = { name = "Dane", surname = "Reed", class = "MAGE" } }
  S.fire("GROUP_ROSTER_UPDATE")
  advance(1)
  assert_eq(#decode_presence(), base, "debounce has not fired")
  advance(2)
  local ps = decode_presence()
  assert_eq(#ps, base + 1, "one debounced group presence")
  assert_eq(ps[#ps].roster[1].name, "Dane Reed")
  assert_eq(ps[#ps].roster[1].cls, "mage")
  assert(#S.messages > before_msgs)
  local sent_at = S.clock
  S.party = { party1 = { name = "Eve", surname = "Stone", class = "PRIEST" } }
  S.fire("GROUP_ROSTER_UPDATE")
  advance(5)
  assert_eq(#decode_presence(), base + 1, "throttled within the minute")
  advance(57)
  ps = decode_presence()
  assert_eq(#ps, base + 2, "sent after the minute")
  assert_eq(ps[#ps].roster[1].name, "Eve Stone")
  assert(S.clock - sent_at >= 59.9, "at least about a minute apart")
  local c = #decode_presence()
  advance(120)
  assert_eq(#decode_presence(), c, "no periodic group heartbeat")
end)

test("presence: secret names and encounter text never error and keep noted roster", function()
  reset({ instance_type = "none", instance_name = "Outside", party = {
    party1 = { name = "Alice", surname = "Slayer", class = "WARRIOR" },
    party2 = { name = "Bob", class = "PRIEST" },
  } })
  S.fire("PLAYER_ENTERING_WORLD", false, false)
  local secret = setmetatable({}, { __tostring = function() error("secret leaked") end })
  secret_values[secret] = true
  S.instance_type = "party"
  S.instance_name = secret
  S.map_id = 77
  S.party.party1.name = secret
  S.party.party1.surname = secret
  S.party.party2.name = secret
  S.fire("PLAYER_ENTERING_WORLD", false, false)
  local ps = decode_presence()
  local p = ps[#ps]
  assert_eq(p.state, "w")
  assert_eq(p.zone, "", "secret zone becomes empty, not an error")
  assert_eq(#p.roster, 2, "roster noted before entering is kept")
  local noted = {}
  for _, m in ipairs(p.roster) do noted[m.name] = m.cls end
  assert_eq(noted["Alice Slayer"], "warrior")
  assert_eq(noted["Bob"], "priest")
  S.fire("ENCOUNTER_START", 55, secret, 1, 5, 77)
  ps = decode_presence()
  p = ps[#ps]
  assert_eq(p.state, "f")
  assert_eq(p.encName, "Unknown boss")
  assert_eq(p.encId, 55)
  S.fire("ENCOUNTER_END", 55, secret, 1, 5, 1, 1000)
  ps = decode_presence()
  assert_eq(ps[#ps].state, "n")
  advance(1)
end)

test("presence: reload inside an instance restores visit and mid-fight state", function()
  reset({ party = { party1 = { name = "Alice", surname = "Slayer", class = "WARRIOR" } } })
  advance(0.6)
  S.clock = 20
  S.fire("ENCOUNTER_START", 202, "Reload Boss", 1, 5, 51)
  advance(5)
  local ps = decode_presence()
  local before = ps[#ps]
  assert_eq(before.state, "f")
  local old_sid = before.sid
  -- Simulate /reload: fresh Lua state, same SavedVariables table.
  Frames = {}
  Timers = {}
  dofile(addon_path)
  S.fire("ADDON_LOADED", "CombatScribeLive")
  S.fire("PLAYER_ENTERING_WORLD", false, true)
  ps = decode_presence()
  local after = ps[#ps]
  assert(after.sid ~= old_sid, "new addon session id")
  assert_eq(after.state, "f", "still fighting after reload")
  assert_eq(after.visitId, before.visitId, "same visit recovered")
  assert_eq(after.mapId, 51)
  assert_eq(after.zone, "Test Instance")
  assert_eq(after.encId, 202)
  assert_eq(after.encName, "Reload Boss")
  assert_eq(after.fightStart, before.fightStart, "same fight start time")
  assert_eq(#after.roster, 1)
  assert_eq(after.roster[1].name, "Alice Slayer")
  S.fire("ENCOUNTER_END", 202, "Reload Boss", 1, 5, 1, 5000)
  ps = decode_presence()
  assert_eq(ps[#ps].state, "n")
  assert_eq(ps[#ps].visitId, before.visitId)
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
