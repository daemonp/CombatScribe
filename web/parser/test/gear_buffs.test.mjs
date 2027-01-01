import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const parserDir = path.resolve(here, "..");
const wasmPath = path.join(parserDir, "out", "scribe_parser.wasm");
const module = new WebAssembly.Module(fs.readFileSync(wasmPath));

function callText(e, fn, initialCap = 1024 * 1024) {
  let cap = initialCap;
  let p = e.blood_alloc(cap, 16) >>> 0;
  if (p === 0) throw new Error("alloc failed");
  let rc = fn(p, cap);
  if (rc === -3) {
    const need = Number(new DataView(e.memory.buffer).getBigUint64(p, true));
    e.blood_free(p, cap);
    cap = need + 1024;
    p = e.blood_alloc(cap, 16) >>> 0;
    rc = fn(p, cap);
  }
  if (rc < 0) {
    e.blood_free(p, cap);
    return { rc };
  }
  const text = Buffer.from(new Uint8Array(e.memory.buffer, p, rc)).toString("utf8");
  e.blood_free(p, cap);
  return { rc, text };
}

function parse(buf, view) {
  const e = new WebAssembly.Instance(module, {}).exports;
  if (typeof e.__wasm_call_ctors === "function") e.__wasm_call_ctors();
  const h = e.scribe_stream_begin();
  try {
    for (let off = 0; off < buf.length; off += 4096) {
      const chunk = buf.subarray(off, Math.min(buf.length, off + 4096));
      const ptr = e.blood_alloc(chunk.length, 16) >>> 0;
      new Uint8Array(e.memory.buffer, ptr, chunk.length).set(chunk);
      const rc = e.scribe_stream_feed(h, ptr, chunk.length);
      e.blood_free(ptr, chunk.length);
      if (rc !== 0) throw new Error(`feed rc ${rc}`);
    }
    const fn = view === "main"
      ? (p, c) => e.scribe_stream_finish(h, p, c)
      : (p, c) => e.scribe_stream_finish_gear_buffs(h, p, c);
    const res = callText(e, fn);
    if (res.rc < 0) throw new Error(`finish rc ${res.rc}`);
    return JSON.parse(res.text);
  } finally {
    e.scribe_stream_free(h);
  }
}

function damage(ts, guid, name, spellId = 585) {
  return `${ts}  SPELL_DAMAGE,${guid},"${name}",0x512,0x80000000,Creature-1-0-1-1-1-9,"Test Boss",0xa48,0x80,${spellId},"Test Spell",0x2,Creature-1-0-1-1-1-9,0000000000000000,11924600,12000000,0,0,0,0,0,0,0,0,0,0,-812.44,2145.87,2287,4.900623,83,34200,35600,-1,2,0,0,0,1,nil,nil,ST`;
}

function ci(guid, { spec = 9001, stats = null, talents = "[]", pvp = "(0,0,0,0)", gear = "[]", auras = "[]", tail = "1,0,0,0" } = {}) {
  const s = stats || [50, 60, 70, 80, 90, 0, 0, 0, 10, 10, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1000].join(",");
  return `1/1/2026 20:00:00.000  COMBATANT_INFO,${guid},1,${s},${spec},${talents},${pvp},${gear},${auras},${tail}`;
}

function log(lines) {
  return Buffer.from([
    "1/1/2026 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18",
    '1/1/2026 20:00:00.000  ZONE_CHANGE,48,"Test Instance",1',
    '1/1/2026 20:00:00.000  ENCOUNTER_START,1,"Test Boss",1,5,48',
    ...lines,
    '1/1/2026 20:00:30.000  ENCOUNTER_END,1,"Test Boss",1,5,1,30000',
  ].join("\n"), "utf8");
}

const EMPTY = "(0,0,(),(),())";
const A = "Player-1-000000000001";
const B = "Player-1-000000000002";
const C = "Player-1-000000000003";

test("wasm exports the separate gear/buffs call", () => {
  const names = WebAssembly.Module.exports(module).map((x) => x.name);
  assert.ok(names.includes("scribe_stream_finish_gear_buffs"));
});

test("known player carries gear, enchants, bonus ids, talents, auras and world buffs", () => {
  const gear = `[(90001,63,(901,902,0),(9901),()),${EMPTY},(90002,58,(903,0,0),(),())]`;
  const talents = "[(9101,9201,1),(9102,9202,5)]";
  const auras = `[${A},22888,1,Creature-1-1-1-1-1-1,1304452,1,${A},460939,1,${A},460939,1,${A},1304678,1]`;
  const out = parse(log([
    ci(A, { spec: 9001, talents, gear, auras }),
    damage("1/1/2026 20:00:01.000", A, "Alpha-Realm"),
  ]), "gear");
  const p = out.players.find((x) => x.name === "Alpha-Realm");
  assert.equal(p.status, "known");
  assert.equal(p.specId, 9001);
  assert.equal(p.gear.length, 3);
  assert.deepEqual(p.gear[0], { slot: 0, itemId: 90001, ilvl: 63, enchant: 901, tempEnchant: 902, bonusIds: [9901] });
  assert.equal(p.gear[1], null);
  assert.deepEqual(p.gear[2], { slot: 2, itemId: 90002, ilvl: 58, enchant: 903, tempEnchant: 0, bonusIds: [] });
  assert.deepEqual(p.talents, [[9101, 9201, 1], [9102, 9202, 5]]);
  assert.deepEqual(p.auras, [22888, 1304452, 460939, 1304678]);
  assert.deepEqual(p.worldBuffs, [22888, 460939]);
  assert.deepEqual(p.worldBuffLosses, []);
});

test("players without COMBATANT_INFO are unknown, never empty gear", () => {
  const auras = `[${A},22888,1]`;
  const out = parse(log([
    ci(A, { gear: `[(90001,63,(),(),())]`, auras }),
    damage("1/1/2026 20:00:01.000", A, "Alpha-Realm"),
    damage("1/1/2026 20:00:01.000", B, "Bravo-Realm"),
  ]), "gear");
  const a = out.players.find((x) => x.name === "Alpha-Realm");
  const b = out.players.find((x) => x.name === "Bravo-Realm");
  assert.equal(a.status, "known");
  assert.equal(b.status, "unknown");
  assert.equal(b.gear, null);
  assert.equal(b.talents, null);
  assert.equal(b.auras, null);
  assert.equal(b.worldBuffs, null);
  assert.equal(b.worldBuffLosses, null);
});

test("truncated COMBATANT_INFO is ignored and does not claim no gear", () => {
  const full = `[(90001,63,(),(),())]`;
  const truncated = `[(${A}`.slice(0, 0) + "[(90001,63,(),(),()),(";
  const out = parse(log([
    ci(A, { gear: truncated }),
    damage("1/1/2026 20:00:01.000", A, "Alpha-Realm"),
  ]), "gear");
  assert.equal(out.players.length, 1);
  assert.equal(out.players[0].status, "unknown");
  assert.equal(out.players[0].gear, null);
  // A later valid line still wins over the ignored truncated one.
  const truncated2 = ci(A, { gear: full }).slice(0, -12);
  const out2 = parse(log([
    ci(A, { gear: full, talents: "[(1,2,1)]" }),
    truncated2,
    damage("1/1/2026 20:00:01.000", A, "Alpha-Realm"),
  ]), "gear");
  assert.equal(out2.players[0].status, "known");
  assert.equal(out2.players[0].gear.length, 1);
  assert.deepEqual(out2.players[0].talents, [[1, 2, 1]]);
});

test("more and fewer gear and talent tuples than expected are accepted in slot order", () => {
  const four = `[(1,10,(101,0,0),(),()),${EMPTY},(3,30,(),(55),()),(4,40,(),(),())]`;
  const more = `[${Array.from({ length: 21 }, (_, i) => `(${i + 1},${i + 10},(),(),())`).join(",")}]`;
  const talents = `[${Array.from({ length: 25 }, (_, i) => `(${i + 1},${i + 100},${(i % 5) + 1})`).join(",")}]`;
  const out = parse(log([
    ci(A, { gear: four, talents: "[(7,8,2)]" }),
    ci(B, { gear: more, talents }),
    damage("1/1/2026 20:00:01.000", A, "Alpha-Realm"),
    damage("1/1/2026 20:00:01.000", B, "Bravo-Realm"),
  ]), "gear");
  const a = out.players.find((x) => x.name === "Alpha-Realm");
  const b = out.players.find((x) => x.name === "Bravo-Realm");
  assert.equal(a.gear.length, 4);
  assert.equal(a.gear[0].slot, 0);
  assert.equal(a.gear[0].enchant, 101);
  assert.equal(a.gear[1], null);
  assert.deepEqual(a.gear[2].bonusIds, [55]);
  assert.deepEqual(a.talents, [[7, 8, 2]]);
  assert.equal(b.gear.length, 21);
  assert.equal(b.gear[20].itemId, 21);
  assert.equal(b.talents.length, 25);
  assert.deepEqual(b.talents[24], [25, 124, 5]);
});

test("empty gear, empty aura and malformed tuple slots do not crash or shift slots", () => {
  const gear = `[${EMPTY},(not-a-tuple),${EMPTY}]`;
  const out = parse(log([
    ci(A, { gear: "[]", talents: "[]", auras: "[]" }),
    ci(B, { gear, talents: "[(bad),(1,2,1,4),(3,4,2)]", auras: "[]" }),
    damage("1/1/2026 20:00:01.000", A, "Alpha-Realm"),
    damage("1/1/2026 20:00:01.000", B, "Bravo-Realm"),
  ]), "gear");
  const a = out.players.find((x) => x.name === "Alpha-Realm");
  const b = out.players.find((x) => x.name === "Bravo-Realm");
  assert.equal(a.status, "known");
  assert.deepEqual(a.gear, []);
  assert.deepEqual(a.talents, []);
  assert.deepEqual(a.auras, []);
  assert.deepEqual(a.worldBuffs, []);
  assert.equal(b.gear.length, 3);
  assert.deepEqual(b.gear, [null, null, null]);
  assert.deepEqual(b.talents, [[3, 4, 2]]);
});

test("world buff losses: death, dispelled, unknown, recast and initial snapshot survive", () => {
  const out = parse(log([
    ci(A, { gear: `[(1,10,(),(),())]`, auras: `[${A},22888,1,${A},1304452,1,${A},460939,1,${A},1304678,1]` }),
    ci(B, { gear: `[(1,10,(),(),())]`, auras: `[${B},460939,1,${B},1304678,1]` }),
    ci(C, { gear: `[(1,10,(),(),())]`, auras: `[${C},22818,1,${C},1304753,1,${C},15366,1]` }),
    damage("1/1/2026 20:00:01.000", A, "Alpha-Realm"),
    damage("1/1/2026 20:00:01.000", B, "Bravo-Realm"),
    damage("1/1/2026 20:00:01.000", C, "Charlie-Realm"),
    // A: aura removed 3ms before UNIT_DIED -> death (deduped per buff)
    `1/1/2026 20:00:05.000  SPELL_AURA_REMOVED,Creature-1-1-1-1-1-1,"Crier",0xa28,0x80000000,${A},"Alpha-Realm",0x512,0x80000000,22888,"Rallying Cry of the Dragonslayer",0x1,BUFF`,
    `1/1/2026 20:00:05.000  SPELL_AURA_REMOVED,${A},"Alpha-Realm",0x512,0x80000000,${A},"Alpha-Realm",0x512,0x80000000,460939,"Might of Stormwind",0x1,BUFF`,
    `1/1/2026 20:00:05.003  UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,${A},"Alpha-Realm",0x512,0x80000000,0`,
    // B: dispelled, then removal line is ignored for duplicate details
    `1/1/2026 20:00:06.000  SPELL_DISPEL,Creature-1-0-1-1-1-9,"Test Boss",0xa48,0x80000000,${B},"Bravo-Realm",0x512,0x80000000,988,"Dispel Magic",0x2,460939,"Might of Stormwind",0x1,4,BUFF`,
    `1/1/2026 20:00:06.001  SPELL_AURA_REMOVED,Creature-1-0-1-1-1-9,"Test Boss",0xa48,0x80000000,${B},"Bravo-Realm",0x512,0x80000000,460939,"Might of Stormwind",0x1,BUFF`,
    // C: one unknown removal, one recast refresh that must not count as a loss
    `1/1/2026 20:00:07.000  SPELL_AURA_REMOVED,${C},"Charlie-Realm",0x512,0x80000000,${C},"Charlie-Realm",0x512,0x80000000,15366,"Songflower Serenade",0x1,BUFF`,
    `1/1/2026 20:00:08.000  SPELL_AURA_REMOVED,Creature-1-1-1-1-1-2,"Crier",0xa28,0x80000000,${C},"Charlie-Realm",0x512,0x80000000,22818,"Mol'dar's Moxie",0x1,BUFF`,
    `1/1/2026 20:00:08.000  SPELL_AURA_APPLIED,Creature-1-1-1-1-1-3,"Crier",0xa18,0x80000000,${C},"Charlie-Realm",0x512,0x80000000,22818,"Mol'dar's Moxie",0x1,BUFF`,
  ]), "gear");
  const a = out.players.find((x) => x.name === "Alpha-Realm");
  const b = out.players.find((x) => x.name === "Bravo-Realm");
  const c = out.players.find((x) => x.name === "Charlie-Realm");
  assert.deepEqual(a.worldBuffs, [22888, 460939]);
  assert.deepEqual(a.worldBuffLosses, [
    { id: 22888, t: 5, reason: "death" },
    { id: 460939, t: 5, reason: "death" },
  ]);
  assert.deepEqual(b.worldBuffs, [460939]);
  assert.deepEqual(b.worldBuffLosses, [{ id: 460939, t: 6, reason: "dispelled" }]);
  assert.deepEqual(c.worldBuffs, [15366, 22818]);
  assert.deepEqual(c.worldBuffLosses, [{ id: 15366, t: 7, reason: "unknown" }]);
});

test("death with active world buff and no explicit removal is unknown, not claimed as death", () => {
  const out = parse(log([
    ci(A, { gear: `[(1,10,(),(),())]`, auras: `[${A},16609,1]` }),
    damage("1/1/2026 20:00:01.000", A, "Alpha-Realm"),
    `1/1/2026 20:00:04.000  UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,${A},"Alpha-Realm",0x512,0x80000000,0`,
  ]), "gear");
  assert.deepEqual(out.players[0].worldBuffs, [16609]);
  assert.deepEqual(out.players[0].worldBuffLosses, [{ id: 16609, t: 4, reason: "unknown" }]);
});

test("feign death (UNIT_DIED last field 1) is not a death and loses no world buffs", () => {
  const out = parse(log([
    ci(A, { gear: `[(1,10,(),(),())]`, auras: `[${A},22888,1,${A},460939,1]` }),
    damage("1/1/2026 20:00:01.000", A, "Alpha-Realm"),
    // Feign first: must be ignored completely.
    `1/1/2026 20:00:03.000  UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,${A},"Alpha-Realm",0x512,0x80000000,1`,
    // Real death later, with explicit removals: death is recorded once.
    `1/1/2026 20:00:05.000  SPELL_AURA_REMOVED,${A},"Alpha-Realm",0x512,0x80000000,${A},"Alpha-Realm",0x512,0x80000000,22888,"Rallying Cry of the Dragonslayer",0x1,BUFF`,
    `1/1/2026 20:00:05.002  UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,${A},"Alpha-Realm",0x512,0x80000000,0`,
  ]), "gear");
  const a = out.players.find((x) => x.name === "Alpha-Realm");
  assert.deepEqual(a.worldBuffs, [22888, 460939]);
  assert.deepEqual(a.worldBuffLosses, [
    { id: 22888, t: 5, reason: "death" },
    { id: 460939, t: 5, reason: "unknown" },
  ]);
});

test("feign death alone leaves world buffs intact and emits no losses", () => {
  const out = parse(log([
    ci(A, { gear: `[(1,10,(),(),())]`, auras: `[${A},22888,1]` }),
    damage("1/1/2026 20:00:01.000", A, "Alpha-Realm"),
    `1/1/2026 20:00:03.000  UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,${A},"Alpha-Realm",0x512,0x80000000,1`,
  ]), "gear");
  const a = out.players.find((x) => x.name === "Alpha-Realm");
  assert.deepEqual(a.worldBuffs, [22888]);
  assert.deepEqual(a.worldBuffLosses, []);
});

test("existing main output is unchanged by the separate gear/buffs call", () => {
  const buf = fs.readFileSync(path.join(parserDir, "testdata", "acl_fenrus_pull.txt"));
  const main = parse(buf, "main");
  assert.ok(Array.isArray(main.players));
  assert.ok(!("gear" in main.players[0]));
  assert.ok(!("worldBuffs" in main.players[0]));
});
