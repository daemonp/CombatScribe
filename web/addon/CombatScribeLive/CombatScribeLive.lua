-- CombatScribeLive: turns on combat logging in dungeons/raids and writes
-- compact loot records to General.log for the helper. No libraries.

local CSL = {}
_G.CombatScribeLive = CSL

local FORMAT_VERSION = 1
local SESSION_ID = "0000000000000000"
local MAX_RECENT = 200
local MAX_PAYLOAD_CHUNK = 80
local FILLER_LINE_LEN = 100
local FILLER_LINES = 657
local ROLL_FLUSH_DELAY = 0.5
local LOOT_FLUSH_DELAY = 2.0
local MAX_PLAYERS = 40
local ROLL_LINK_WINDOW = 300000
local ROLL_RECEIVE_WINDOW = 300000
local LOG_RETRY_TIMES = { 0.5, 5, 10, 15, 22, 30 }
local LOG_RECHECK_DELAY = 30
local MAX_PRESENCE_ROSTER = 40
local PRESENCE_GROUP_DEBOUNCE = 2.0
local PRESENCE_GROUP_INTERVAL = 60.0
local PRESENCE_RESTORE_WINDOW_MS = 60 * 60 * 1000

local CLASS_NAMES = {
  warrior = true, paladin = true, hunter = true, rogue = true, priest = true,
  shaman = true, mage = true, warlock = true, druid = true,
}

-- ---------------------------------------------------------------------------
-- Small helpers (safe against secret values)

local function plain(v)
  if issecretvalue then
    local ok, s = pcall(issecretvalue, v)
    if ok and s then return nil end
  end
  if type(v) == "table" and issecrettable then
    local ok, s = pcall(issecrettable, v)
    if ok and s then return nil end
  end
  if v == nil then return nil end
  return v
end

local function now_clock()
  local fn = GetTime
  if type(fn) == "function" then
    local ok, v = pcall(fn)
    v = ok and plain(v) or nil
    if type(v) == "number" then return v end
  end
  local t = time and pcall(time) or false
  if t then return tonumber(select(2, t)) or 0 end
  return 0
end

local function now_wall()
  local fn = time
  if type(fn) == "function" then
    local ok, v = pcall(fn)
    v = ok and plain(v) or nil
    if type(v) == "number" then return v end
  end
  return 0
end

local function now_ms()
  local sec = now_wall()
  local frac = now_clock() % 1
  return math.floor(sec) * 1000 + math.floor(frac * 1000)
end

local function trim(s)
  if type(s) ~= "string" then return "" end
  return (s:gsub("^%s+", ""):gsub("%s+$", ""))
end

local function sanitize_text(s)
  s = plain(s)
  if type(s) ~= "string" then return "" end
  s = s:gsub("[%z\1-\31\127]", "")
  return s
end

local function hex_encode(s)
  local out = {}
  for i = 1, #s do
    out[#out + 1] = string.format("%02x", s:byte(i))
  end
  return table.concat(out)
end

local function checksum(s)
  local h = 5381
  for i = 1, #s do
    h = (h * 33 + s:byte(i)) % 4294967296
  end
  return string.format("%08x", h)
end

local function make_session_id()
  local t = math.floor(now_wall()) % 4294967296
  local c = math.floor(now_clock() * 1000) % 4294967296
  local r = math.random(0, 65535)
  return string.format("%04x%04x%04x%04x",
    math.floor(t / 65536) % 65536,
    (t % 65536 + math.floor(c / 65536)) % 65536,
    (c % 65536 + r) % 65536,
    math.random(0, 65535))
end

local function set_addon_db()
  if type(CombatScribeLiveDB) ~= "table" then CombatScribeLiveDB = {} end
  if type(CombatScribeLiveDB.recent) ~= "table" then CombatScribeLiveDB.recent = {} end
  CombatScribeLiveDB.format = FORMAT_VERSION
end

-- ---------------------------------------------------------------------------
-- Names, classes and item info

local my_first = ""
local my_full = ""
local my_class = ""
local class_by_name = {}
local class_by_first = {}
local class_entry_count = 0
local last_roster = {}

-- Forever gives the surname as the second return of UnitName/UnitFullName;
-- keep a previously learned own name when names are hidden (secret) inside.
local function parse_unit_name(unit)
  local first, sur = nil, nil
  if type(UnitName) == "function" then
    local ok, a, b = pcall(UnitName, unit)
    if ok then
      first = plain(a)
      sur = plain(b)
    end
  end
  if type(first) ~= "string" or trim(first) == "" then
    if type(UnitFullName) == "function" then
      local ok, a, b = pcall(UnitFullName, unit)
      if ok then
        first = plain(a)
        if (type(sur) ~= "string" or sur == "") then sur = plain(b) end
      end
    end
  end
  if type(first) ~= "string" then return nil, nil end
  first = trim(first)
  if first == "" then return nil, nil end
  local sr = type(sur) == "string" and trim(sur) or ""
  local full
  if first:find(" ", 1, true) then
    full = first
    first = first:match("^(%S+)") or first
  elseif sr ~= "" and sr ~= first then
    full = first .. " " .. sr
  else
    full = first
  end
  return first, full
end

local function self_name()
  if my_full ~= "" then return my_full end
  return my_first
end

local function update_self()
  local first, full = parse_unit_name("player")
  if first and first ~= "" then
    my_first = first
    if not full or full == "" then full = first end
    my_full = full
  end
  if type(UnitClass) == "function" then
    local ok, _, cls = pcall(UnitClass, "player")
    cls = ok and plain(cls) or nil
    if type(cls) == "string" and CLASS_NAMES[cls:lower()] then
      my_class = cls:lower()
    end
  end
end

local function rebuild_first_classes()
  local counts = {}
  local by_first = {}
  for name, cls in pairs(class_by_name) do
    local first = name:match("^(%S+)") or name
    counts[first] = (counts[first] or 0) + 1
    if counts[first] == 1 then
      by_first[first] = cls
    else
      by_first[first] = nil
    end
  end
  class_by_first = by_first
end

local function scan_group()
  local raid = false
  if type(IsInRaid) == "function" then
    local ok, v = pcall(IsInRaid)
    raid = ok and plain(v) == true
  end
  local total = 0
  if type(GetNumGroupMembers) == "function" then
    local ok, v = pcall(GetNumGroupMembers)
    v = ok and plain(v) or 0
    if type(v) == "number" then total = v end
  end
  local visible = {}
  for i = 1, total do
    local unit = (raid and "raid" or "party") .. tostring(i)
    local first, full = parse_unit_name(unit)
    local cls = nil
    if type(UnitClass) == "function" then
      local ok, _, v = pcall(UnitClass, unit)
      cls = ok and plain(v) or nil
    end
    cls = type(cls) == "string" and cls:lower() or ""
    if first and full and CLASS_NAMES[cls] then
      visible[#visible + 1] = { name = full, cls = cls }
    end
  end
  if #visible == 0 then return end
  do
    local sorted = {}
    local seen_names = {}
    for i = 1, #visible do
      local v = visible[i]
      local nm = sanitize_text(v.name)
      local cls = type(v.cls) == "string" and v.cls:lower() or ""
      if nm ~= "" and CLASS_NAMES[cls] and not seen_names[nm] and #sorted < MAX_PRESENCE_ROSTER then
        seen_names[nm] = true
        sorted[#sorted + 1] = { name = nm, cls = cls }
      end
    end
    table.sort(sorted, function(a, b)
      if a.cls ~= b.cls then return a.cls < b.cls end
      return a.name < b.name
    end)
    if #sorted > 0 then last_roster = sorted end
  end
  local overlap = 0
  for i = 1, #visible do
    if class_by_name[visible[i].name] then overlap = overlap + 1 end
  end
  if class_entry_count > 0 and overlap == 0 then
    class_by_name = {}
    class_entry_count = 0
  end
  local new_names = 0
  for i = 1, #visible do
    if not class_by_name[visible[i].name] then new_names = new_names + 1 end
  end
  if class_entry_count + new_names > 300 then
    class_by_name = {}
    class_entry_count = 0
  end
  for i = 1, #visible do
    if not class_by_name[visible[i].name] then class_entry_count = class_entry_count + 1 end
    class_by_name[visible[i].name] = visible[i].cls
  end
  rebuild_first_classes()
end

local function class_for(name)
  if type(name) ~= "string" or name == "" then return nil end
  if name == my_full or (my_first ~= "" and name == my_first) then
    if CLASS_NAMES[my_class] then return my_class end
  end
  local cls = class_by_name[name]
  if CLASS_NAMES[cls] then return cls end
  local first = name:match("^(%S+)")
  if first then
    cls = class_by_first[first]
    if CLASS_NAMES[cls] then return cls end
  end
  return nil
end

local function normalize_player(raw)
  raw = plain(raw)
  if raw == true then raw = nil end
  if type(raw) ~= "string" then return nil end
  raw = trim(raw)
  if raw == "" then return nil end
  local you = plain(YOU)
  if raw == "You" or (type(you) == "string" and you ~= "" and raw == you) then
    local self = self_name()
    return self ~= "" and self or nil
  end
  raw = raw:gsub("%-.*$", "")
  local self = self_name()
  if self ~= "" and (raw == my_first or raw == my_full) then
    return self
  end
  return raw
end

local function colors_quality(hex)
  hex = hex and hex:lower() or ""
  if hex == "9d9d9d" then return 0 end
  if hex == "ffffff" then return 1 end
  if hex == "1eff00" then return 2 end
  if hex == "0070dd" then return 3 end
  if hex == "a335ee" then return 4 end
  if hex == "ff8000" then return 5 end
  if hex == "e6cc80" then return 6 end
  return nil
end

local function item_quality_from_link(link)
  if type(link) ~= "string" then return nil end
  local q = link:match("|cnIQ(%d+):")
  if q then return tonumber(q) end
  local hex = link:match("|c%x%x(%x%x%x%x%x%x)")
  return colors_quality(hex)
end

local function item_quality_by_id(id)
  if type(id) ~= "number" then return nil end
  local funcs = {}
  if C_Item and C_Item.GetItemQualityByID then funcs[#funcs + 1] = function() return C_Item.GetItemQualityByID(id) end end
  if C_Item and C_Item.GetItemInfo then funcs[#funcs + 1] = function() local _, _, q = C_Item.GetItemInfo(id); return q end end
  if type(GetItemInfo) == "function" then funcs[#funcs + 1] = function() local _, _, q = GetItemInfo(id); return q end end
  for i = 1, #funcs do
    local ok, q = pcall(funcs[i])
    q = ok and plain(q) or nil
    if type(q) == "number" and q >= 0 and q <= 6 then return math.floor(q) end
  end
  return nil
end

local function parse_link(link)
  link = plain(link)
  if type(link) ~= "string" then return nil, nil, nil end
  local id = tonumber(link:match("item:(%d+)") or "")
  if not id then return nil, nil, nil end
  local name = link:match("%[(.-)%]")
  name = name and sanitize_text(name) or ""
  local q = item_quality_from_link(link)
  if q == nil then q = item_quality_by_id(id) end
  return id, name ~= "" and name or nil, q
end

local function get_roll_link(rollID)
  local fn = GetLootRollItemLink
  if type(fn) ~= "function" then return nil end
  local ok, link = pcall(fn, rollID)
  link = ok and plain(link) or nil
  if type(link) == "string" and link ~= "" then return link end
  return nil
end

local function get_roll_info(rollID)
  local fn = GetLootRollItemInfo
  if type(fn) ~= "function" then return nil, nil end
  local ok, _, name, count, quality = pcall(fn, rollID)
  if not ok then return nil, nil end
  name = plain(name)
  quality = plain(quality)
  if type(name) ~= "string" or name == "" then name = nil end
  if type(quality) ~= "number" then quality = nil end
  if name then name = sanitize_text(name) end
  if quality then quality = math.floor(quality) end
  return name, quality
end

-- ---------------------------------------------------------------------------
-- Global-string patterns

local roll_rules = {
  { "LOOT_ROLL_ROLLED_NEED", "roll", "need", name = 3, item = 2, roll = 1 },
  { "LOOT_ROLL_ROLLED_NEED_ROLE_BONUS", "roll", "need", name = 3, item = 2, roll = 1 },
  { "LOOT_ROLL_ROLLED_GREED", "roll", "greed", name = 3, item = 2, roll = 1 },
  { "LOOT_ROLL_ROLLED_DE", "roll", "de", name = 3, item = 2, roll = 1 },
  { "LOOT_ROLL_NEED_SELF", "pick", "need", item = 1, me = true },
  { "LOOT_ROLL_GREED_SELF", "pick", "greed", item = 1, me = true },
  { "LOOT_ROLL_DISENCHANT_SELF", "pick", "de", item = 1, me = true },
  { "LOOT_ROLL_PASSED_SELF_AUTO", "pick", "pass", item = 1, me = true },
  { "LOOT_ROLL_PASSED_SELF", "pick", "pass", item = 1, me = true },
  { "LOOT_ROLL_YOU_WON_NO_SPAM_NEED", "won", "need", item = 2, roll = 1, me = true },
  { "LOOT_ROLL_YOU_WON_NO_SPAM_NEED_OFF_SPEC", "won", "need", item = 2, roll = 1, me = true },
  { "LOOT_ROLL_YOU_WON_NO_SPAM_GREED", "won", "greed", item = 2, roll = 1, me = true },
  { "LOOT_ROLL_YOU_WON_NO_SPAM_DE", "won", "de", item = 2, roll = 1, me = true },
  { "LOOT_ROLL_WON_NO_SPAM_NEED", "won", "need", name = 1, item = 3, roll = 2 },
  { "LOOT_ROLL_WON_NO_SPAM_NEED_OFF_SPEC", "won", "need", name = 1, item = 3, roll = 2 },
  { "LOOT_ROLL_WON_NO_SPAM_GREED", "won", "greed", name = 1, item = 3, roll = 2 },
  { "LOOT_ROLL_WON_NO_SPAM_DE", "won", "de", name = 1, item = 3, roll = 2 },
  { "LOOT_ROLL_LOST_ROLL", "roll", nil, item = 3, roll = 2, me = true },
  { "LOOT_ROLL_YOU_WON", "won", nil, item = 1, me = true },
  { "LOOT_ROLL_ALL_PASSED", "allpass", nil, item = 1 },
  { "LOOT_ROLL_NEED", "pick", "need", name = 1, item = 2 },
  { "LOOT_ROLL_GREED", "pick", "greed", name = 1, item = 2 },
  { "LOOT_ROLL_DISENCHANT", "pick", "de", name = 1, item = 2 },
  { "LOOT_ROLL_PASSED_AUTO_FEMALE", "pick", "pass", name = 1, item = 2 },
  { "LOOT_ROLL_PASSED_AUTO", "pick", "pass", name = 1, item = 2 },
  { "LOOT_ROLL_PASSED", "pick", "pass", name = 1, item = 2 },
  { "LOOT_ROLL_WON", "won", nil, name = 1, item = 2 },
}

local loot_rules = {
  { "LOOT_ITEM_SELF", "self", item = 1 },
  { "LOOT_ITEM_SELF_MULTIPLE", "self", item = 1, count = 2 },
  { "LOOT_ITEM", "other", name = 1, item = 2 },
  { "LOOT_ITEM_MULTIPLE", "other", name = 1, item = 2, count = 3 },
}

-- Received-item lines are not loot rolls or boss drops; ignore them first.
local ignore_rules = {
  { "LOOT_ITEM_PUSHED_SELF", "self", item = 1 },
  { "LOOT_ITEM_PUSHED_SELF_MULTIPLE", "self", item = 1, count = 2 },
}

local compiled_rolls = nil
local compiled_loot = nil
local compiled_ignore = nil

local function strip_outer_quotes(s)
  if type(s) == "string" and #s >= 2 and s:sub(1, 1) == '"' and s:sub(#s, #s) == '"' then
    return s:sub(2, #s - 1)
  end
  return s
end

local function is_item_link_arg(s)
  if type(s) ~= "string" then return false end
  return s:match("|Hitem:[^|]*|h%[[^%]]*%]|h") ~= nil
end

local function is_player_arg(s)
  return type(s) == "string" and s ~= "" and not s:find("|", 1, true)
end

local function count_specs(s)
  local n = 0
  local i = 1
  local len = #s
  while i <= len do
    local c = s:sub(i, i)
    if c == "%" then
      local digits, conv = s:match("^%%(%d+)%$([sd])", i)
      if conv then
        n = n + 1
        i = i + #digits + 3
      else
        local c2 = s:match("^%%([sd])", i)
        if c2 then
          n = n + 1
          i = i + 2
        elseif s:sub(i + 1, i + 1) == "%" then
          i = i + 2
        else
          i = i + 1
        end
      end
    else
      i = i + 1
    end
  end
  return n
end

local function compile_format(raw, rule)
  if type(raw) ~= "string" or raw == "" then return nil end
  local fmt = strip_outer_quotes(raw)
  local shift = 0
  local ps, pe = fmt:find("^|HlootHistory:.-|h.-|h:?%s*")
  if ps then
    local pre = fmt:sub(ps, pe)
    shift = count_specs(pre)
    fmt = fmt:sub(pe + 1)
  end
  local out = { "^" }
  local order = {}
  local seq = shift
  local i = 1
  local len = #fmt
  while i <= len do
    local c = fmt:sub(i, i)
    if c == "%" then
      local digits, conv = fmt:match("^%%(%d+)%$([sd])", i)
      local idx = nil
      if conv then
        idx = tonumber(digits) - shift
        i = i + #digits + 3
      else
        local c2 = fmt:match("^%%([sd])", i)
        if c2 then
          conv = c2
          seq = seq + 1
          idx = seq - shift
          i = i + 2
        elseif fmt:sub(i + 1, i + 1) == "%" then
          out[#out + 1] = "%%"
          i = i + 2
        else
          out[#out + 1] = "%%"
          i = i + 1
        end
      end
      if conv then
        if idx == nil or idx < 1 then idx = #order + 1 end
        order[#order + 1] = idx
        if conv == "d" then
          out[#out + 1] = "(%d+)"
        elseif rule and rule.item and idx == rule.item then
          out[#out + 1] = "(.-|Hitem:.-|h%[[^%]]*%]|h|r?)"
        elseif rule and rule.name and idx == rule.name then
          out[#out + 1] = "([^|]+)"
        else
          out[#out + 1] = "(.-)"
        end
      end
    else
      if c:match("[%(%)%.%+%-%*%?%[%]%^%$]") then
        out[#out + 1] = "%" .. c
      else
        out[#out + 1] = c
      end
      i = i + 1
    end
  end
  out[#out + 1] = "$"
  return { pat = table.concat(out), order = order }
end

local function clean_text(text)
  if type(text) ~= "string" then return "" end
  text = strip_outer_quotes(text)
  text = text:gsub("|HlootHistory:[^|]*|h.-|h:?%s*", "")
  text = text:gsub("^%[[^%]|]*%]:%s*", "")
  text = text:gsub("|Hplayer:[^|]*|h%[?([^%]|]*)]?|h", "%1")
  text = text:gsub("|c%x%x%x%x%x%x%x%x([^|]*)|r", "%1")
  return text
end

local function match_compiled(comp, text)
  local caps = { text:match(comp.pat) }
  if #caps == 0 then return nil end
  local args = {}
  for j = 1, #comp.order do
    args[comp.order[j]] = caps[j]
  end
  return args
end

local function ensure_patterns()
  if compiled_rolls then return end
  compiled_rolls = {}
  for i = 1, #roll_rules do
    local r = roll_rules[i]
    local fmt = plain(_G[r[1]])
    local comp = compile_format(fmt, r)
    if comp then
      compiled_rolls[#compiled_rolls + 1] = { rule = r, comp = comp, flen = #fmt }
    end
  end
  table.sort(compiled_rolls, function(a, b)
    if a.flen ~= b.flen then return a.flen > b.flen end
    return tostring(a.rule[1]) < tostring(b.rule[1])
  end)
  compiled_loot = {}
  for i = 1, #loot_rules do
    local r = loot_rules[i]
    local fmt = plain(_G[r[1]])
    local comp = compile_format(fmt, r)
    if comp then
      compiled_loot[#compiled_loot + 1] = { rule = r, comp = comp, flen = #fmt }
    end
  end
  table.sort(compiled_loot, function(a, b)
    if a.flen ~= b.flen then return a.flen > b.flen end
    return tostring(a.rule[1]) < tostring(b.rule[1])
  end)
  compiled_ignore = {}
  for i = 1, #ignore_rules do
    local r = ignore_rules[i]
    local fmt = plain(_G[r[1]])
    local comp = compile_format(fmt, r)
    if comp then
      compiled_ignore[#compiled_ignore + 1] = { rule = r, comp = comp }
    end
  end
end

local function parse_roll_text(text)
  for i = 1, #compiled_rolls do
    local item = compiled_rolls[i]
    local args = match_compiled(item.comp, text)
    if args then
      local r = item.rule
      local link = r.item and args[r.item] or nil
      local valid = is_item_link_arg(link)
      if valid and r.name and not is_player_arg(args[r.name]) then
        valid = false
      end
      local id = valid and parse_link(link) or nil
      if id then
        local roll = r.roll and tonumber(args[r.roll]) or nil
        if roll and (roll < 1 or roll > 100) then roll = nil end
        local player = nil
        if r.me then
          player = self_name()
        elseif r.name then
          player = normalize_player(args[r.name])
        end
        return r[2], r[3], player, link, id, roll
      end
    end
  end
  return nil
end

local function parse_loot_text(text)
  for i = 1, #compiled_ignore do
    local item = compiled_ignore[i]
    local args = match_compiled(item.comp, text)
    if args then
      local r = item.rule
      local valid = is_item_link_arg(args[r.item])
      if valid and r.name and not is_player_arg(args[r.name]) then
        valid = false
      end
      if valid then return nil end
    end
  end
  for i = 1, #compiled_loot do
    local item = compiled_loot[i]
    local args = match_compiled(item.comp, text)
    if args then
      local r = item.rule
      local link = args[r.item]
      local valid = is_item_link_arg(link)
      if valid and r.name and not is_player_arg(args[r.name]) then
        valid = false
      end
      local id, name, quality = nil, nil, nil
      if valid then id, name, quality = parse_link(link) end
      if id then
        local receiver
        if r[2] == "self" then
          receiver = self_name()
        else
          receiver = normalize_player(args[r.name])
        end
        if receiver and receiver ~= "" then
          return id, name, quality, receiver, link
        end
      end
    end
  end
  return nil
end

-- ---------------------------------------------------------------------------
-- Instance map and visit id

local visit_state = { seq = 0, active = false, map_id = 0, visit_id = 0 }

local function current_instance_info()
  if type(GetInstanceInfo) ~= "function" then return false, 0, "" end
  local ok, name, itype, _, _, _, _, _, map_id = pcall(GetInstanceInfo)
  if not ok then return false, 0, "" end
  name = plain(name)
  itype = plain(itype)
  map_id = plain(map_id)
  if itype ~= "party" and itype ~= "raid" then return false, 0, "" end
  if type(map_id) ~= "number" or map_id <= 0 then return false, 0, "" end
  local zone = type(name) == "string" and sanitize_text(name) or ""
  return true, math.floor(map_id), zone
end

local function current_instance_map()
  local inside, map_id = current_instance_info()
  return inside, map_id
end

local function sync_record_visit(force_new)
  local inside, map_id = current_instance_map()
  if not inside then
    visit_state.active = false
    visit_state.map_id = 0
    return
  end
  if force_new or not visit_state.active or visit_state.map_id ~= map_id then
    visit_state.seq = visit_state.seq + 1
    visit_state.visit_id = visit_state.seq
    visit_state.map_id = map_id
    visit_state.active = true
  end
end

local function record_context()
  local inside, map_id = current_instance_map()
  if not inside then
    visit_state.active = false
    visit_state.map_id = 0
    return nil, nil
  end
  if not visit_state.active or visit_state.map_id ~= map_id then
    sync_record_visit(false)
  end
  return visit_state.map_id, visit_state.visit_id
end

-- ---------------------------------------------------------------------------
-- Records and record encoding

local records = {}
local record_by_key = {}
local active_rolls = {}
local next_key_seq = 0
local seq_no = 0
local last_write_wall = nil
local flush_due = nil

local function next_key(prefix)
  next_key_seq = next_key_seq + 1
  return prefix .. tostring(next_key_seq)
end

local function new_record(kind, key)
  local rec = {
    sid = SESSION_ID,
    key = key,
    kind = kind,
    id = 0,
    name = "",
    quality = 0,
    rollAt = 0,
    rollId = 0,
    mapId = 0,
    visitId = 0,
    winner = nil,
    players = {},
    done = kind == "loot",
    logged = false,
    dirty = false,
    last_sig = nil,
    received = false,
    order = #records + 1,
  }
  records[#records + 1] = rec
  record_by_key[key] = rec
  return rec
end

local function sorted_player_names(rec)
  local names = {}
  for name in pairs(rec.players) do names[#names + 1] = name end
  table.sort(names)
  return names
end

local function serialize_record(rec)
  local names = sorted_player_names(rec)
  local tokens = {}
  for i = 1, math.min(#names, MAX_PLAYERS) do
    local p = rec.players[names[i]]
    tokens[#tokens + 1] = hex_encode(p.name) .. ":" .. (p.cls or "") .. ":" .. (p.choice or "") .. ":" .. (p.roll and tostring(p.roll) or "")
  end
  return table.concat({
    "R",
    rec.sid,
    rec.key,
    rec.kind == "loot" and "l" or "r",
    tostring(rec.id),
    hex_encode(rec.name),
    tostring(rec.quality),
    tostring(rec.rollAt),
    tostring(rec.rollId or 0),
    tostring(rec.mapId or 0),
    tostring(rec.visitId or 0),
    rec.winner and hex_encode(rec.winner) or "",
    table.concat(tokens, ";"),
  }, "|")
end

local function db_put_record(rec)
  set_addon_db()
  local line = serialize_record(rec)
  local prefix = "R|" .. rec.sid .. "|" .. rec.key .. "|"
  local recent = CombatScribeLiveDB.recent
  local found = false
  for i = 1, #recent do
    local s = recent[i]
    if type(s) == "string" and s:sub(1, #prefix) == prefix then
      recent[i] = line
      found = true
      break
    end
  end
  if not found then
    recent[#recent + 1] = line
  end
  while #recent > MAX_RECENT do
    table.remove(recent, 1)
  end
end

local function write_log_message(msg)
  local log = C_Log
  local fn = log and log.LogMessage
  if type(fn) ~= "function" then return false end
  local ok = pcall(fn, msg)
  return ok
end

local function write_filler()
  local body = string.rep(".", FILLER_LINE_LEN - 7)
  local line = "CSLPAD " .. body
  for i = 1, FILLER_LINES do
    if not write_log_message(line) then return false end
  end
  return true
end

local function write_framed_payload(payload)
  if type(payload) ~= "string" or #payload == 0 then return false end
  local chk = checksum(payload)
  local total = math.ceil(#payload / MAX_PAYLOAD_CHUNK)
  if total < 1 then total = 1 end
  seq_no = seq_no + 1
  local seq_text = tostring(seq_no)
  for part = 1, total do
    local s = (part - 1) * MAX_PAYLOAD_CHUNK + 1
    local e = math.min(part * MAX_PAYLOAD_CHUNK, #payload)
    local hex = hex_encode(payload:sub(s, e))
    local line = "CSL1|" .. SESSION_ID .. "|" .. seq_text .. "|" .. tostring(part) .. "/" .. tostring(total) .. "|" .. chk .. "|" .. hex
    if not write_log_message(line) then return false end
  end
  if not write_filler() then return false end
  return true
end

local function flush_log()
  flush_due = nil
  local dirty = {}
  for i = 1, #records do
    local rec = records[i]
    if rec.dirty and not rec.removed and (rec.kind == "loot" or rec.done) then
      dirty[#dirty + 1] = rec
    end
  end
  if #dirty == 0 then return end
  local lines = {}
  for i = 1, #dirty do
    lines[#lines + 1] = serialize_record(dirty[i])
  end
  local payload = table.concat(lines, "\n")
  if not write_framed_payload(payload) then return end
  for i = 1, #dirty do
    local rec = dirty[i]
    rec.logged = true
    rec.dirty = false
    rec.last_sig = serialize_record(rec)
  end
  last_write_wall = now_wall()
end

local function schedule_flush(delay)
  local now = now_clock()
  local target = now + delay
  if flush_due == nil or target < flush_due then
    flush_due = target
  end
  if C_Timer and type(C_Timer.After) == "function" then
    C_Timer.After(delay, function()
      pcall(function()
        local cur = now_clock()
        if flush_due ~= nil and cur + 0.001 >= flush_due then
          flush_log()
        end
      end)
    end)
  elseif flush_due ~= nil and now + 0.001 >= flush_due then
    flush_log()
  end
end

local function mark_changed(rec, delay)
  if rec.kind ~= "loot" and not rec.done then return end
  local sig = serialize_record(rec)
  if rec.logged and rec.last_sig == sig then
    rec.dirty = false
    return
  end
  rec.dirty = true
  db_put_record(rec)
  schedule_flush(delay or (rec.kind == "loot" and LOOT_FLUSH_DELAY or ROLL_FLUSH_DELAY))
end

local function refresh_record_classes()
  for i = 1, #records do
    local rec = records[i]
    if not rec.removed and (rec.kind == "loot" or rec.done) then
      local changed = false
      for name, p in pairs(rec.players) do
        if not p.cls then
          local cls = class_for(name)
          if cls then
            p.cls = cls
            changed = true
          end
        end
      end
      if changed then
        mark_changed(rec, LOOT_FLUSH_DELAY)
      end
    end
  end
end

local function get_player(rec, name, cls)
  if type(name) ~= "string" or name == "" then return nil end
  local p = rec.players[name]
  if not p then
    p = { name = name, cls = cls or class_for(name), choice = nil, roll = nil }
    rec.players[name] = p
  elseif cls and not p.cls then
    p.cls = cls
  elseif not p.cls then
    p.cls = class_for(name)
  end
  return p
end

local function suppress_pending_unrolled_for_win(item_id, winner, when_ms)
  if not winner then return false end
  local hit = false
  for i = #records, 1, -1 do
    local rec = records[i]
    if rec.kind == "loot" and rec.id == item_id and rec.winner == winner and not rec.logged and not rec.removed then
      local lo = rec.rollAt - ROLL_RECEIVE_WINDOW
      local hi = rec.rollAt + ROLL_RECEIVE_WINDOW
      if when_ms >= lo and when_ms <= hi then
        rec.removed = true
        rec.dirty = false
        hit = true
      end
    end
  end
  return hit
end

local function suppress_unrolled_for_win(item_id, winner, when_ms)
  if not winner then return false end
  for i = #records, 1, -1 do
    local rec = records[i]
    if rec.kind == "roll" and rec.id == item_id and rec.winner == winner then
      local lo = rec.rollAt - ROLL_RECEIVE_WINDOW
      local hi = rec.rollAt + ROLL_RECEIVE_WINDOW
      if when_ms >= lo and when_ms <= hi then return true end
    end
  end
  return false
end

local function find_open_roll(item_id, want_name, want_kind)
  local fallback = nil
  for i = #records, 1, -1 do
    local rec = records[i]
    if rec.kind == "roll" and rec.id == item_id and not rec.done and not rec.removed then
      if not fallback then fallback = rec end
      if want_name then
        local p = rec.players[want_name]
        if want_kind == "roll" and (not p or p.roll == nil) then return rec end
        if want_kind == "pick" and (not p or p.choice == nil) then return rec end
        if want_kind == "end" then return rec end
      end
    end
  end
  return fallback
end

local function find_recent_roll(item_id)
  local now = now_ms()
  for i = #records, 1, -1 do
    local rec = records[i]
    if rec.kind == "roll" and rec.id == item_id and not rec.removed and now - rec.rollAt <= ROLL_LINK_WINDOW then
      return rec
    end
  end
  return nil
end

local function find_roll_by_id(history_id, item_id)
  if not history_id then return nil end
  for i = #records, 1, -1 do
    local rec = records[i]
    if rec.kind == "roll" and rec.rollId == history_id and rec.id == item_id and not rec.removed then
      return rec
    end
  end
  return nil
end

local function create_roll_record(item_id, name, quality, link, roll_id, map_id, visit_id)
  local key = roll_id and roll_id > 0 and ("r" .. tostring(roll_id)) or next_key("x")
  if record_by_key[key] then
    local base = roll_id and roll_id > 0 and ("r" .. tostring(roll_id) .. "_") or "x"
    key = next_key(base)
    while record_by_key[key] do key = next_key(base) end
  end
  local rec = new_record("roll", key)
  rec.id = item_id
  rec.name = sanitize_text(name or "")
  rec.quality = quality or 0
  rec.rollAt = now_ms()
  rec.rollId = roll_id or 0
  rec.mapId = map_id or 0
  rec.visitId = visit_id or 0
  if roll_id and roll_id > 0 then active_rolls[roll_id] = rec end
  return rec
end

local function finish_roll(rec, winner)
  local changed = false
  if winner and rec.winner ~= winner then
    rec.winner = winner
    rec.done = true
    changed = true
  elseif not winner and not rec.done then
    rec.done = true
    changed = true
  elseif not winner and rec.winner ~= nil then
    rec.winner = nil
    rec.done = true
    changed = true
  end
  if changed then
    rec.received = false
    mark_changed(rec, ROLL_FLUSH_DELAY)
  end
  if rec.done then
    if rec.rollId and rec.rollId > 0 and active_rolls[rec.rollId] == rec then active_rolls[rec.rollId] = nil end
  end
end

-- ---------------------------------------------------------------------------
-- Loot events

local last_loot_ms_by_item = {}

local function unique_loot_ms(item_id)
  local ms = now_ms()
  local prev = last_loot_ms_by_item[item_id]
  if prev and ms <= prev then ms = prev + 1 end
  last_loot_ms_by_item[item_id] = ms
  return ms
end

local function on_start_loot_roll(rollID)
  ensure_patterns()
  rollID = tonumber(plain(rollID))
  if not rollID or rollID <= 0 then return end
  local map_id, visit_id = record_context()
  if not map_id then return end
  if active_rolls[rollID] and not active_rolls[rollID].done then return end
  local link = get_roll_link(rollID)
  local id, name, quality = parse_link(link)
  local info_name, info_q = get_roll_info(rollID)
  if not id then return end
  if (not name or name == "") and info_name then name = info_name end
  if quality == nil then quality = info_q end
  if quality == nil then quality = item_quality_by_id(id) end
  if not name or name == "" then return end
  create_roll_record(id, name, quality or 0, link, rollID, map_id, visit_id)
end

local function on_chat_loot(raw_text)
  ensure_patterns()
  local text = plain(raw_text)
  if type(text) ~= "string" or text == "" then return end
  local map_id, visit_id = record_context()
  if not map_id then return end
  local history_id = nil
  do
    local m = text:match("|HlootHistory:([%-]?%d+)")
    if m then history_id = tonumber(m) end
  end
  local cleaned = clean_text(text)
  local kind, choice, player, link, id, roll, q = parse_roll_text(cleaned)
  if kind then
    local item_id, item_name, quality = parse_link(link)
    if not item_id then return end
    if q then quality = q end
    if kind == "allpass" then
      local rec = find_roll_by_id(history_id, item_id)
      if not rec then rec = find_open_roll(item_id, nil, "end") end
      if not rec then rec = find_recent_roll(item_id) end
      if not rec then
        local q2 = quality or item_quality_by_id(item_id) or 0
        rec = create_roll_record(item_id, item_name, q2, link, 0, map_id, visit_id)
      end
      if rec then finish_roll(rec, nil) end
      return
    end
    local rec = find_roll_by_id(history_id, item_id)
    if not rec then rec = find_open_roll(item_id, player, kind) end
    if not rec then rec = find_recent_roll(item_id) end
    if not rec then
      local q2 = quality or item_quality_by_id(item_id) or 0
      rec = create_roll_record(item_id, item_name, q2, link, 0, map_id, visit_id)
    end
    if not rec then return end
    if item_name and (not rec.name or rec.name == "") then rec.name = item_name end
    if quality and (not rec.quality or rec.quality == 0) then rec.quality = quality end
    if kind == "won" then
      local winner = player or self_name()
      if winner and winner ~= "" then
        local p = get_player(rec, winner)
        if p then
          if choice then p.choice = choice end
          if roll then p.roll = roll end
        end
        rec.winner = winner
        rec.done = true
        suppress_pending_unrolled_for_win(item_id, winner, now_ms())
        mark_changed(rec, ROLL_FLUSH_DELAY)
        if rec.rollId and rec.rollId > 0 and active_rolls[rec.rollId] == rec then active_rolls[rec.rollId] = nil end
      end
      return
    end
    if player and player ~= "" then
      local p = get_player(rec, player)
      if p then
        if choice then p.choice = choice end
        if roll then p.roll = roll end
      end
      mark_changed(rec, ROLL_FLUSH_DELAY)
    end
    return
  end
  local lid, lname, lq, receiver = parse_loot_text(cleaned)
  if not lid then return end
  if not lname or lname == "" then return end
  if not lq or lq < 2 then return end
  local when = unique_loot_ms(lid)
  -- A won roll followed by receiving the same item is one drop.
  if suppress_unrolled_for_win(lid, receiver, when) then return end
  if find_open_roll(lid, receiver, "end") then
    -- A roll is still open for this item; the winner line will carry it.
    local rec = find_open_roll(lid, receiver, "end")
    if rec then
      local p = get_player(rec, receiver)
      if p then
        rec.received = true
        return
      end
    end
  end
  local rec = new_record("loot", next_key("u"))
  rec.id = lid
  rec.name = lname
  rec.quality = lq
  rec.rollAt = when
  rec.rollId = 0
  rec.mapId = map_id
  rec.visitId = visit_id
  rec.winner = receiver
  rec.done = true
  mark_changed(rec, LOOT_FLUSH_DELAY)
end

-- ---------------------------------------------------------------------------
-- Presence records (live placeholder for the helper)

local presence = {
  inside = false,
  map_id = 0,
  visit_id = 0,
  zone = "",
  state = "",
  enc_id = 0,
  enc_name = "",
  fight_start_ms = 0,
  roster = {},
  roster_sig = "",
  visit_seq = 0,
  key_seq = 0,
  last_group_send = -1000,
  group_pending = false,
  group_due = 0,
  group_token = 0,
  db_snap = nil,
}

local CLASS_VALID = CLASS_NAMES

local function roster_signature(list)
  local parts = {}
  for i = 1, #list do
    local e = list[i]
    if e and type(e.name) == "string" and CLASS_VALID[e.cls] then
      parts[#parts + 1] = e.name .. ":" .. e.cls
    end
  end
  return table.concat(parts, ";")
end

local function copy_roster()
  local out = {}
  if type(last_roster) == "table" then
    for i = 1, #last_roster do
      local e = last_roster[i]
      if e and type(e.name) == "string" and type(e.cls) == "string" and CLASS_VALID[e.cls] and #out < MAX_PRESENCE_ROSTER then
        local nm = sanitize_text(e.name)
        if nm ~= "" then out[#out + 1] = { name = nm, cls = e.cls } end
      end
    end
  end
  return out
end

local function presence_db_save()
  set_addon_db()
  CombatScribeLiveDB.visit_seq = presence.visit_seq
  if presence.inside then
    local roster_tokens = {}
    for i = 1, #presence.roster do
      local e = presence.roster[i]
      if e and type(e.name) == "string" and CLASS_VALID[e.cls] then
        roster_tokens[#roster_tokens + 1] = sanitize_text(e.name) .. ":" .. e.cls
      end
    end
    CombatScribeLiveDB.presence = {
      map = presence.map_id,
      visit = presence.visit_id,
      zone = sanitize_text(presence.zone),
      state = presence.state,
      enc = presence.enc_id,
      enc_name = sanitize_text(presence.enc_name),
      fight_start = presence.fight_start_ms,
      at = now_ms(),
      roster = roster_tokens,
    }
  else
    CombatScribeLiveDB.presence = nil
  end
end

local function presence_db_load()
  local seq = plain(CombatScribeLiveDB and CombatScribeLiveDB.visit_seq)
  if type(seq) == "number" and seq >= 0 then presence.visit_seq = math.floor(seq) end
  local snap = plain(CombatScribeLiveDB and CombatScribeLiveDB.presence)
  presence.db_snap = nil
  if type(snap) ~= "table" then return end
  local map = plain(snap.map)
  local visit = plain(snap.visit)
  local zone = plain(snap.zone)
  local st = plain(snap.state)
  local enc = plain(snap.enc)
  local enc_name = plain(snap.enc_name)
  local fight_start = plain(snap.fight_start)
  local at = plain(snap.at)
  if type(map) ~= "number" or map <= 0 or map > 1000000 then return end
  if type(visit) ~= "number" or visit <= 0 then return end
  if st ~= "w" and st ~= "n" and st ~= "f" then return end
  local roster = {}
  local rtab = plain(snap.roster)
  if type(rtab) == "table" then
    for i = 1, #rtab do
      local tok = plain(rtab[i])
      if type(tok) == "string" then
        local nm, cls = tok:match("^(.-):(%a+)$")
        if nm and type(cls) == "string" then
          nm = sanitize_text(nm)
          cls = cls:lower()
          if nm ~= "" and CLASS_VALID[cls] and #roster < MAX_PRESENCE_ROSTER then
            roster[#roster + 1] = { name = nm, cls = cls }
          end
        end
      end
    end
  end
  presence.db_snap = {
    map = math.floor(map),
    visit = math.floor(visit),
    zone = type(zone) == "string" and sanitize_text(zone) or "",
    state = st,
    enc = type(enc) == "number" and math.floor(enc) or 0,
    enc_name = type(enc_name) == "string" and sanitize_text(enc_name) or "",
    fight_start = type(fight_start) == "number" and math.floor(fight_start) or 0,
    at = type(at) == "number" and math.floor(at) or 0,
    roster = roster,
  }
end

local function presence_send_line(line)
  return write_framed_payload(line)
end

local function presence_emit_current()
  if not presence.inside then return end
  local tokens = {}
  local seen = {}
  for i = 1, #presence.roster do
    local e = presence.roster[i]
    if e and type(e.name) == "string" and CLASS_VALID[e.cls] and #tokens < MAX_PRESENCE_ROSTER then
      local nm = sanitize_text(e.name)
      if nm ~= "" and not seen[nm] then
        seen[nm] = true
        tokens[#tokens + 1] = hex_encode(nm) .. ":" .. e.cls
      end
    end
  end
  presence.key_seq = presence.key_seq + 1
  local key = "p" .. tostring(presence.key_seq)
  local at_ms = now_ms()
  local st = presence.state
  if st ~= "n" and st ~= "f" then st = "w" end
  local enc_id = st == "f" and presence.enc_id or 0
  local enc_name = st == "f" and sanitize_text(presence.enc_name) or ""
  local fight_start = st == "f" and presence.fight_start_ms or 0
  local zone = sanitize_text(presence.zone)
  local line = table.concat({
    "P",
    SESSION_ID,
    key,
    st,
    tostring(presence.map_id or 0),
    tostring(presence.visit_id or 0),
    hex_encode(zone),
    tostring(at_ms),
    tostring(enc_id),
    hex_encode(enc_name),
    tostring(fight_start),
    table.concat(tokens, ";"),
  }, "|")
  if presence_send_line(line) then
    last_write_wall = now_wall()
  end
  presence_db_save()
end

local function presence_emit_leave()
  presence.key_seq = presence.key_seq + 1
  local key = "p" .. tostring(presence.key_seq)
  local line = table.concat({
    "P",
    SESSION_ID,
    key,
    "o",
    "0",
    "0",
    "",
    tostring(now_ms()),
    "0",
    "",
    "0",
    "",
  }, "|")
  presence_send_line(line)
  presence.inside = false
  presence.map_id = 0
  presence.visit_id = 0
  presence.zone = ""
  presence.state = ""
  presence.enc_id = 0
  presence.enc_name = ""
  presence.fight_start_ms = 0
  presence.roster = {}
  presence.roster_sig = ""
  presence.group_pending = false
  presence.group_token = presence.group_token + 1
  presence_db_save()
  last_write_wall = now_wall()
end

local function presence_refresh_roster()
  local copied = copy_roster()
  presence.roster = copied
  presence.roster_sig = roster_signature(copied)
end

local function presence_sync_world(is_reload)
  local inside, map_id, zone = current_instance_info()
  if not inside then
    if presence.inside then
      presence_emit_leave()
    elseif presence.db_snap ~= nil then
      presence.db_snap = nil
      presence_db_save()
    end
    return
  end
  if presence.inside and presence.map_id == map_id then
    if zone ~= "" and zone ~= presence.zone then presence.zone = zone; presence_emit_current() end
    return
  end
  if is_reload and presence.db_snap ~= nil and presence.db_snap.map == map_id then
    local snap = presence.db_snap
    local age = now_ms() - snap.at
    if age >= 0 and age <= PRESENCE_RESTORE_WINDOW_MS then
      presence.inside = true
      presence.map_id = map_id
      presence.visit_id = snap.visit
      presence.zone = zone ~= "" and zone or snap.zone
      presence.state = snap.state
      presence.enc_id = snap.enc
      presence.enc_name = snap.enc_name
      presence.fight_start_ms = snap.fight_start
      if #snap.roster > 0 then
        last_roster = {}
        for i = 1, #snap.roster do
          last_roster[#last_roster + 1] = { name = snap.roster[i].name, cls = snap.roster[i].cls }
        end
      end
      presence_refresh_roster()
      presence_emit_current()
      return
    end
  end
  presence.visit_seq = presence.visit_seq + 1
  presence.inside = true
  presence.map_id = map_id
  presence.visit_id = presence.visit_seq
  presence.zone = zone
  presence.state = "w"
  presence.enc_id = 0
  presence.enc_name = ""
  presence.fight_start_ms = 0
  presence_refresh_roster()
  presence_emit_current()
end

local function presence_on_encounter_start(encounter_id, encounter_name)
  local inside, map_id, zone = current_instance_info()
  if not inside then return end
  if not presence.inside or presence.map_id ~= map_id then
    presence_sync_world(false)
  end
  if not presence.inside then return end
  if zone ~= "" and zone ~= presence.zone then presence.zone = zone end
  local id = tonumber(plain(encounter_id))
  if not id or id < 0 or id > 1000000000 then id = 0 end
  local name = sanitize_text(plain(encounter_name))
  if name == "" then name = "Unknown boss" end
  presence.state = "f"
  presence.enc_id = math.floor(id)
  presence.enc_name = name
  presence.fight_start_ms = now_ms()
  presence_refresh_roster()
  presence_emit_current()
end

local function presence_on_encounter_end()
  if not presence.inside then return end
  presence.state = "n"
  presence.enc_id = 0
  presence.enc_name = ""
  presence.fight_start_ms = 0
  presence_emit_current()
end

local function presence_schedule_group_update()
  if not presence.inside then return end
  local sig = roster_signature(copy_roster())
  if sig == presence.roster_sig and #presence.roster > 0 then return end
  if sig == "" then return end
  local now = now_clock()
  local due = now + PRESENCE_GROUP_DEBOUNCE
  local earliest = presence.last_group_send + PRESENCE_GROUP_INTERVAL
  if earliest > due then due = earliest end
  if presence.group_pending and presence.group_due > due then due = presence.group_due end
  presence.group_pending = true
  presence.group_due = due
  presence.group_token = presence.group_token + 1
  local token = presence.group_token
  local delay = due - now
  if delay < 0 then delay = 0 end
  if C_Timer and type(C_Timer.After) == "function" then
    C_Timer.After(delay, function()
      pcall(function()
        if presence.group_token ~= token or not presence.inside then return end
        local cur = now_clock()
        if cur + 0.001 < presence.group_due then
          presence_schedule_group_update()
          return
        end
        presence.group_pending = false
        presence.last_group_send = cur
        presence_refresh_roster()
        presence_emit_current()
      end)
    end)
  elseif presence.group_pending and now + 0.001 >= presence.group_due then
    presence.group_pending = false
    presence.last_group_send = now
    presence_refresh_roster()
    presence_emit_current()
  end
end

-- ---------------------------------------------------------------------------
-- Combat logging state machine

local log_state = {
  visit = 0,
  token = 0,
  active = false,
  instance_id = 0,
  started = 0,
  retry_started = 0,
  retry_id = 0,
  confirmed = false,
  confirmed_visit = 0,
  interference = false,
  manual_off = false,
  lock_off = false,
  warned = false,
  announce_pending = false,
}
local check_logging
local recheck_logging

local function read_logging_state()
  if not (C_ChatInfo and type(C_ChatInfo.IsLoggingCombat) == "function") then
    return nil, nil
  end
  local ok, enabled, advanced = pcall(C_ChatInfo.IsLoggingCombat)
  if not ok then return nil, nil end
  enabled = plain(enabled)
  advanced = plain(advanced)
  if type(enabled) ~= "boolean" or type(advanced) ~= "boolean" then return nil, nil end
  return enabled, advanced
end

local function set_cvar_advanced()
  local fn = (C_CVar and C_CVar.SetCVar) or SetCVar
  if type(fn) ~= "function" then return false end
  local ok, res = pcall(fn, "advancedCombatLogging", "1")
  if not ok then return false end
  res = plain(res)
  if res == false then return false end
  return true
end

local function request_logging_on()
  local fn = LoggingCombat
  if type(fn) ~= "function" then return false end
  local ok = pcall(fn, true)
  return ok
end

local function print_line(msg)
  local text = "CombatScribeLive: " .. msg
  if type(print) == "function" then
    pcall(print, text)
  elseif DEFAULT_CHAT_FRAME and DEFAULT_CHAT_FRAME.AddMessage then
    pcall(DEFAULT_CHAT_FRAME.AddMessage, DEFAULT_CHAT_FRAME, text)
  end
end

local function warn_logging()
  if not log_state.warned then
    log_state.warned = true
    print_line("could not turn on combat logging automatically; enable it in the game options")
  end
end

local function schedule_next_retry(token)
  local elapsed = now_clock() - log_state.retry_started
  local next_at = nil
  for i = 1, #LOG_RETRY_TIMES do
    if LOG_RETRY_TIMES[i] > elapsed + 0.001 then
      next_at = LOG_RETRY_TIMES[i]
      break
    end
  end
  if next_at == nil then
    warn_logging()
    return
  end
  local delay = next_at - elapsed
  if delay < 0.05 then delay = 0.05 end
  if not (C_Timer and type(C_Timer.After) == "function") then return end
  local rid = log_state.retry_id
  C_Timer.After(delay, function()
    pcall(function()
      if log_state.token ~= token or not log_state.active or log_state.manual_off or log_state.lock_off then return end
      if log_state.retry_id ~= rid then return end
      check_logging(token)
    end)
  end)
end

local function confirm_logging(token)
  local was_confirmed = log_state.confirmed and log_state.confirmed_visit == token
  log_state.confirmed = true
  log_state.confirmed_visit = token
  log_state.retry_id = log_state.retry_id + 1
  if log_state.announce_pending then
    log_state.announce_pending = false
    print_line("combat logging is on")
  end
  if was_confirmed and log_state.interference then
    -- A later check still saw both values on: our earlier CVar/logging
    -- change has settled, so a future drop without loading/reload can be
    -- treated as manual.
    log_state.interference = false
  end
end

local function is_manual_off(token, enabled)
  return enabled == false and log_state.confirmed and log_state.confirmed_visit == token and not log_state.interference
end

check_logging = function(token)
  if log_state.token ~= token or not log_state.active then return end
  if log_state.manual_off or log_state.lock_off then return end
  local inside = current_instance_map()
  if not inside then
    log_state.active = false
    return
  end
  local enabled, advanced = read_logging_state()
  if enabled == true and advanced == true then
    confirm_logging(token)
    return
  end
  if is_manual_off(token, enabled) then
    log_state.manual_off = true
    log_state.retry_id = log_state.retry_id + 1
    return
  end
  if enabled == nil then
    schedule_next_retry(token)
    return
  end
  if not advanced then
    set_cvar_advanced()
    log_state.interference = true
    log_state.announce_pending = true
  end
  local enabled2, advanced2 = read_logging_state()
  if enabled2 == nil then
    schedule_next_retry(token)
    return
  end
  if not enabled2 then
    request_logging_on()
    log_state.interference = true
    log_state.announce_pending = true
  end
  local enabled3, advanced3 = read_logging_state()
  if enabled3 == true and advanced3 == true then
    confirm_logging(token)
    return
  end
  schedule_next_retry(token)
end

recheck_logging = function(token)
  if log_state.token ~= token or not log_state.active then return end
  if log_state.manual_off or log_state.lock_off then return end
  local inside = current_instance_map()
  if not inside then
    log_state.active = false
    return
  end
  local enabled, advanced = read_logging_state()
  if enabled == true and advanced == true then
    if log_state.confirmed and log_state.confirmed_visit == token and log_state.interference then
      log_state.interference = false
      log_state.confirmed = true
    else
      log_state.confirmed = true
      log_state.confirmed_visit = token
    end
    return
  end
  if is_manual_off(token, enabled) then
    log_state.manual_off = true
    log_state.retry_id = log_state.retry_id + 1
    return
  end
  -- Start a fresh retry window for this recovery attempt.
  log_state.retry_id = log_state.retry_id + 1
  log_state.retry_started = now_clock() - 0.5
  check_logging(token)
end

local function begin_visit(force)
  local inside, map_id = current_instance_map()
  if not inside then
    log_state.active = false
    log_state.token = log_state.token + 1
    log_state.retry_id = log_state.retry_id + 1
    return
  end
  if not force and log_state.active and log_state.instance_id == map_id then
    return
  end
  log_state.visit = log_state.visit + 1
  log_state.token = log_state.visit
  log_state.active = true
  log_state.instance_id = map_id
  log_state.started = now_clock()
  log_state.retry_started = log_state.started
  log_state.retry_id = log_state.retry_id + 1
  log_state.confirmed = false
  log_state.confirmed_visit = 0
  log_state.interference = false
  log_state.manual_off = false
  log_state.lock_off = false
  log_state.warned = false
  log_state.announce_pending = false
  local token = log_state.token
  local rid = log_state.retry_id
  if C_Timer and type(C_Timer.After) == "function" then
    C_Timer.After(0.5, function()
      pcall(function()
        if log_state.token ~= token or log_state.retry_id ~= rid then return end
        if not log_state.active or log_state.manual_off or log_state.lock_off then return end
        check_logging(token)
      end)
    end)
    C_Timer.After(LOG_RECHECK_DELAY, function()
      pcall(function()
        if log_state.token ~= token or not log_state.active then return end
        if not log_state.confirmed then return end
        recheck_logging(token)
      end)
    end)
  else
    check_logging(token)
  end
end

local function show_status()
  local enabled, advanced = read_logging_state()
  local log_text
  if enabled == nil then
    log_text = "combat logging unknown"
  elseif enabled then
    log_text = "combat logging on"
  else
    log_text = "combat logging off"
  end
  if advanced ~= nil then
    log_text = log_text .. (advanced and ", advanced on" or ", advanced off")
  end
  if log_state.lock_off then
    log_text = log_text .. " (auto off for this visit)"
  elseif log_state.manual_off then
    log_text = log_text .. " (manual off this visit)"
  end
  local last = "none"
  if last_write_wall and last_write_wall > 0 then
    local ok, formatted = pcall(function()
      return date and date("%H:%M:%S", last_write_wall) or tostring(math.floor(last_write_wall))
    end)
    if ok and formatted then last = tostring(formatted) end
  end
  print_line(log_text .. "; items recorded: " .. tostring(#records) .. "; last write: " .. last)
end

-- ---------------------------------------------------------------------------
-- Events and slash command

local frame = CreateFrame and CreateFrame("Frame")

local function on_event(event, ...)
  if event == "ADDON_LOADED" then
    local name = ...
    if name ~= "CombatScribeLive" then return end
    set_addon_db()
    presence_db_load()
  elseif event == "PLAYER_ENTERING_WORLD" then
    local _, is_reloading = ...
    pcall(update_self)
    pcall(scan_group)
    pcall(refresh_record_classes)
    sync_record_visit(true)
    begin_visit(true)
    pcall(presence_sync_world, is_reloading == true)
  elseif event == "ZONE_CHANGED_NEW_AREA" then
    sync_record_visit(false)
    begin_visit(false)
    pcall(presence_sync_world, false)
  elseif event == "LOADING_SCREEN_ENABLED" then
    log_state.interference = true
  elseif event == "ENCOUNTER_START" then
    local inside = current_instance_map()
    if inside then
      if not log_state.active then begin_visit(false) end
      if log_state.active then recheck_logging(log_state.token) end
      pcall(presence_on_encounter_start, ...)
    end
  elseif event == "ENCOUNTER_END" then
    local inside = current_instance_map()
    if inside then
      pcall(presence_on_encounter_end)
    end
  elseif event == "GROUP_ROSTER_UPDATE" then
    pcall(update_self)
    pcall(scan_group)
    pcall(refresh_record_classes)
    pcall(presence_schedule_group_update)
  elseif event == "CHAT_MSG_LOOT" then
    on_chat_loot(...)
  elseif event == "START_LOOT_ROLL" then
    local rollID = ...
    on_start_loot_roll(rollID)
  elseif event == "PLAYER_LOGOUT" then
    -- records update SavedVariables as they finish; nothing else to do.
  end
end

if frame and frame.RegisterEvent and frame.SetScript then
  local events = {
    "ADDON_LOADED",
    "PLAYER_ENTERING_WORLD",
    "ZONE_CHANGED_NEW_AREA",
    "LOADING_SCREEN_ENABLED",
    "ENCOUNTER_START",
    "ENCOUNTER_END",
    "GROUP_ROSTER_UPDATE",
    "CHAT_MSG_LOOT",
    "START_LOOT_ROLL",
    "PLAYER_LOGOUT",
  }
  for i = 1, #events do
    frame:RegisterEvent(events[i])
  end
  frame:SetScript("OnEvent", function(_, event, ...)
    pcall(on_event, event, ...)
  end)
end

SLASH_CSLIVE1 = "/cslive"
SlashCmdList = SlashCmdList or {}
SlashCmdList["CSLIVE"] = function(cmd)
  local arg = type(cmd) == "string" and cmd:lower():match("^%s*(.-)%s*$") or ""
  if arg == "off" then
    log_state.lock_off = true
    log_state.manual_off = true
    log_state.retry_id = log_state.retry_id + 1
    print_line("automatic combat logging is off for this visit")
  else
    pcall(show_status)
  end
end

-- Initialise immediately so SavedVariables and the slash command are usable
-- even before the first event in small test harnesses.
SESSION_ID = make_session_id()
set_addon_db()
CSL._session_id = SESSION_ID
CSL._show_status = show_status
update_self()
