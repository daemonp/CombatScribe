import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const parserDir = path.resolve(here, "..");
const testdata = path.join(parserDir, "testdata");
const wasmPath = path.join(parserDir, "out", "scribe_parser.wasm");

if (!fs.existsSync(wasmPath)) {
  throw new Error(`missing ${wasmPath}; build the parser first (parser/build.sh)`);
}
const module = new WebAssembly.Module(fs.readFileSync(wasmPath));

function inst() {
  const i = new WebAssembly.Instance(module, {});
  const e = i.exports;
  if (typeof e.__wasm_call_ctors === "function") e.__wasm_call_ctors();
  return e;
}
function feed(e, bytes, chunk = 65536) {
  const h = e.scribe_stream_begin();
  for (let off = 0; off < bytes.length; off += chunk) {
    const c = bytes.subarray(off, Math.min(bytes.length, off + chunk));
    const p = e.blood_alloc(c.length, 16) >>> 0;
    new Uint8Array(e.memory.buffer, p, c.length).set(c);
    const rc = e.scribe_stream_feed(h, p, c.length);
    e.blood_free(p, c.length);
    if (rc !== 0) throw new Error(`feed rc ${rc}`);
  }
  return h;
}
function callOut(e, fn, initialCap = 256 * 1024) {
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
  const bytes = Buffer.from(new Uint8Array(e.memory.buffer, p, rc));
  e.blood_free(p, cap);
  return { rc, bytes, text: bytes.toString("utf8"), json: JSON.parse(bytes.toString("utf8")) };
}

function callOutText(e, fn, initialCap = 256 * 1024) {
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

function parseMain(buf) {
  const e = inst();
  const h = feed(e, buf);
  try {
    return callOut(e, (p, c) => e.scribe_stream_finish(h, p, c));
  } finally {
    e.scribe_stream_free(h);
  }
}
function parseDetail(buf, player) {
  const e = inst();
  const h = feed(e, buf);
  const pb = Buffer.from(player, "utf8");
  const pp = e.blood_alloc(pb.length, 16) >>> 0;
  new Uint8Array(e.memory.buffer, pp, pb.length).set(pb);
  try {
    return callOut(e, (p, c) => e.scribe_stream_finish_detail(h, pp, pb.length, p, c));
  } finally {
    e.blood_free(pp, pb.length);
    e.scribe_stream_free(h);
  }
}
function parseTimeline(buf) {
  const e = inst();
  const h = feed(e, buf);
  try {
    return callOut(e, (p, c) => e.scribe_stream_finish_timeline(h, p, c));
  } finally {
    e.scribe_stream_free(h);
  }
}
function parseAuras(buf) {
  const e = inst();
  const h = feed(e, buf);
  try {
    return callOut(e, (p, c) => e.scribe_stream_finish_auras(h, p, c));
  } finally {
    e.scribe_stream_free(h);
  }
}
function parseEvents(buf, maxEvents = 512) {
  const e = inst();
  const h = feed(e, buf);
  try {
    const rc = e.scribe_stream_prepare_events(h);
    if (rc !== 0) return { rc };
    let text = "";
    for (;;) {
      const part = callOutText(e, (p, c) => e.scribe_events_next(h, p, c, maxEvents));
      if (part.rc < 0) return part;
      if (part.rc === 0) break;
      text += part.text;
    }
    const lines = text.trim().length === 0 ? [] : text.trim().split("\n");
    return { rc: 0, lines, events: lines.map((l) => JSON.parse(l)) };
  } finally {
    e.scribe_stream_free(h);
  }
}
function fixture(name) {
  return fs.readFileSync(path.join(testdata, name));
}
function expected(name) {
  return JSON.parse(fs.readFileSync(path.join(testdata, `${name}.expected.json`), "utf8"));
}
const fixtures = ["sfk_boss_tail", "acl_fenrus_pull", "context_prefix_pull"];

test("wasm exports include the live extension endpoints", () => {
  const names = WebAssembly.Module.exports(module).map((x) => x.name);
  for (const name of [
    "scribe_stream_finish_detail",
    "scribe_stream_finish_timeline",
    "scribe_stream_finish_auras",
    "scribe_stream_prepare_events",
    "scribe_events_next",
  ]) {
    assert.ok(names.includes(name), `missing export ${name}`);
  }
});

test("main JSON adds per-player meters, partial notes, consumable uses and utility", () => {
  for (const name of fixtures) {
    const { json } = parseMain(fixture(`${name}.txt`));
    assert.equal(typeof json.partial, "object", name);
    assert.match(json.partial.buffs, /pre-pull/);
    assert.match(json.partial.consumables, /pre-pull/);
    assert.match(json.partial.timelineAuras, /pre-pull/);
    assert.ok(Array.isArray(json.consumableUses), name);
    const u = json.utility;
    for (const key of [
      "dispels", "interrupts", "deaths", "resurrections", "absorbs",
      "avoidance", "buffs",
    ]) {
      assert.ok(Array.isArray(u[key]), `${name}: utility.${key}`);
    }
    assert.ok(Number.isInteger(u.uniqueBuffs) && u.uniqueBuffs >= 0, name);

    for (const p of json.players) {
      assert.ok(Number.isInteger(p.petDamage) && p.petDamage >= 0 && p.petDamage <= p.damage, `${name}:${p.name} petDamage`);
      assert.ok(Number.isInteger(p.healingTaken) && p.healingTaken >= 0, `${name}:${p.name} healingTaken`);
      assert.ok(Number.isInteger(p.effectiveHealingTaken) && p.effectiveHealingTaken >= 0, `${name}:${p.name} effHealingTaken`);
      assert.ok(Number.isInteger(p.overhealingTaken) && p.overhealingTaken >= 0, `${name}:${p.name} overhealTaken`);
      const m = p.mitigation;
      assert.equal(m.damageTaken, p.damageTaken, `${name}:${p.name} mitigation.damageTaken`);
      assert.equal(
        m.totalMitigated,
        m.armorMitigated + m.blocked + m.absorbed + m.resisted,
        `${name}:${p.name} totalMitigated`,
      );
      assert.equal(m.totalIncoming, m.damageTaken + m.totalMitigated, `${name}:${p.name} totalIncoming`);
      assert.ok(Math.abs(m.mitigationPct - (m.totalIncoming ? m.totalMitigated / m.totalIncoming * 100 : 0)) < 0.0002, `${name}:${p.name} mitigationPct`);
      for (const key of [
        "damageTaken", "armorMitigated", "blocked", "absorbed", "resisted",
        "totalMitigated", "totalIncoming", "mitigationPct", "landedHits", "crits",
        "crushingHits", "partialBlocks", "fullBlocks", "totalBlocks", "dodges",
        "parries", "misses", "fullAbsorbs", "fullResists", "avoided", "totalSwings",
        "avoidancePct", "blockPct", "critPct", "crushPct",
      ]) {
        assert.ok(key in m, `${name}:${p.name} missing mitigation.${key}`);
      }
      const a = p.avoidance;
      for (const key of [
        "dodges", "parries", "blocks", "missedBy", "misses", "fullResists",
        "fullAbsorbs", "fullBlocks", "total", "totalFullMitigation",
      ]) {
        assert.ok(key in a && Number.isInteger(a[key]), `${name}:${p.name} avoidance.${key}`);
      }
      assert.equal(a.total, a.dodges + a.parries + a.blocks + a.missedBy, `${name}:${p.name} avoidance.total`);
      assert.equal(a.totalFullMitigation, a.fullResists + a.fullAbsorbs + a.fullBlocks, `${name}:${p.name} avoidance.full`);
    }
    const sum = (rows) => rows.reduce((acc, r) => acc + r[1], 0);
    assert.equal(sum(u.dispels), json.dispels.length, `${name}: dispels`);
    assert.equal(sum(u.interrupts), json.interrupts.length, `${name}: interrupts`);
    assert.equal(sum(u.deaths), json.deaths.length, `${name}: deaths`);
    assert.equal(sum(u.resurrections), json.resurrects.length, `${name}: resurrections`);
    assert.deepEqual(
      u.absorbs,
      json.absorbs.slice().sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      `${name}: absorbs`,
    );
    const uniqueMain = new Set();
    for (const row of json.buffs) uniqueMain.add(row[1]);
    assert.ok(u.uniqueBuffs >= uniqueMain.size, `${name}: unique buffs`);
  }

  const context = parseMain(fixture("context_prefix_pull.txt")).json;
  const kael = context.players.find((p) => p.name === "Kael'thar");
  assert.equal(kael.petDamage, 30450);
  assert.equal(kael.damage - kael.petDamage, 136750);
  assert.deepEqual(context.utility.interrupts, [["Kael'thar", 1], ["Thraxx", 1]]);
  assert.deepEqual(context.utility.dispels, [["Mírelle", 1]]);
  assert.deepEqual(context.utility.deaths, [["Mírelle", 1]]);
  assert.deepEqual(context.deaths[0].player, "Mírelle");
});

test("consumable uses carry time, category and item and match the aggregated field", () => {
  const raw = fixture("context_prefix_pull.txt").toString("utf8");
  const withConsumable = raw.replace(
    "7/27/2026 20:06:00.000-4  ENCOUNTER_END",
    '7/27/2026 20:05:49.000-4  SPELL_CAST_SUCCESS,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,0000000000000000,nil,0x80000000,0x80000000,17530,"Restore Mana",0x1,Player-1168-0A1B2C01,0000000000000000,842000,905000,18420,0,9800,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,639,5000,5200,-1,1,0,0,0,nil,nil,nil\n7/27/2026 20:06:00.000-4  ENCOUNTER_END',
  );
  const buf = Buffer.from(withConsumable, "utf8");
  const { json } = parseMain(buf);
  assert.deepEqual(json.consumables, [["Thraxx", "Potions", "Restore Mana", 1]]);
  assert.deepEqual(json.consumableUses, [[49, "Thraxx", "Potions", "Restore Mana"]]);
  const detail = parseDetail(buf, "Thraxx").json;
  assert.equal(detail.consumables.total, 1);
  assert.deepEqual(detail.consumables.uses, [[49, "Potions", "Restore Mana"]]);
  assert.deepEqual(detail.consumables.byCategory, [
    { category: "Potions", total: 1, items: [["Restore Mana", 1]] },
  ]);
});

test("detail endpoint returns info, opener, tables, healing taken, mitigation, utility, buffs, consumes and deaths", () => {
  for (const name of fixtures) {
    const buf = fixture(`${name}.txt`);
    const main = parseMain(buf).json;
    for (const mp of main.players) {
      const res = parseDetail(buf, mp.name);
      assert.equal(res.rc > 0, true, `${name}:${mp.name} detail rc`);
      const d = res.json;
      assert.equal(d.player, mp.name);
      assert.ok(d.info && d.info.name === mp.name, `${name}:${mp.name} info`);
      for (const key of ["class", "itemLevel", "gearText"]) assert.ok(key in d.info);
      for (const key of ["spec", "race", "guild"]) assert.ok(key in d.info);
      assert.ok(d.info.itemLevel === null || Number.isInteger(d.info.itemLevel));
      assert.ok(d.opener && Array.isArray(d.opener.damage) && Array.isArray(d.opener.healing));
      assert.ok(d.opener.damage.length <= 8 && d.opener.healing.length <= 8);
      for (const o of [...d.opener.damage, ...d.opener.healing]) {
        assert.equal(typeof o.spell, "string");
        assert.ok(Number.isFinite(o.delay) && o.delay >= 0 && o.delay <= 10);
        assert.ok(Number.isInteger(o.amount) && o.amount >= 0);
        assert.equal(typeof o.crit, "boolean");
      }
      assert.equal(d.damage.total, mp.damage, `${name}:${mp.name} detail damage total`);
      assert.deepEqual(d.damage.abilities, mp.abilities, `${name}:${mp.name} detail abilities`);
      assert.deepEqual(d.damage.friendlyAbilities, mp.friendlyAbilities ?? [], `${name}:${mp.name} detail friendly`);
      assert.equal(d.damage.friendlyTotal, mp.friendlyDamage ?? 0);
      assert.equal(d.healing.raw, mp.healing);
      assert.equal(d.healing.effective, mp.effectiveHealing);
      assert.equal(d.healing.overheal, mp.overhealing);
      assert.deepEqual(d.healing.abilities, mp.healingAbilities);
      assert.equal(d.damageTaken.total, mp.damageTaken);
      assert.deepEqual(d.damageTaken.bySource, mp.damageTakenBy);
      assert.equal(d.healingTaken.raw, mp.healingTaken);
      assert.equal(d.healingTaken.effective, mp.effectiveHealingTaken);
      assert.equal(d.healingTaken.overheal, mp.overhealingTaken);
      let htRaw = 0, htEff = 0, htOver = 0;
      for (const [healer, abilities] of d.healingTaken.byHealer) {
        assert.equal(typeof healer, "string");
        for (const ab of abilities) {
          assert.equal(ab.length, 7);
          htRaw += ab[1]; htEff += ab[2]; htOver += ab[3];
        }
      }
      assert.equal(htRaw, d.healingTaken.raw, `${name}:${mp.name} healingTaken raw sum`);
      assert.equal(htEff, d.healingTaken.effective, `${name}:${mp.name} healingTaken eff sum`);
      assert.equal(htOver, d.healingTaken.overheal, `${name}:${mp.name} healingTaken oh sum`);
      for (const [k, v] of Object.entries(mp.mitigation)) {
        assert.equal(d.mitigation[k], v, `${name}:${mp.name} detail mitigation.${k}`);
      }
      assert.ok(Array.isArray(d.mitigation.defensiveBuffs));
      assert.deepEqual(d.avoidance, mp.avoidance);
      for (const key of ["dispels", "interrupts"]) {
        assert.ok(Number.isInteger(d[key].total));
        assert.ok(Array.isArray(d[key].bySpell) && Array.isArray(d[key].topTargets));
        assert.equal(d[key].bySpell.reduce((a, r) => a + r[1], 0), d[key].total);
        assert.ok(d[key].topTargets.length <= 5);
        assert.equal(d[key].total, main[key].filter((e) => e[1] === mp.name).length, `${name}:${mp.name} ${key}`);
      }
      assert.equal(d.resurrects.total, main.resurrects.filter((e) => e[1] === mp.name).length);
      assert.equal(d.resurrects.events.length, d.resurrects.total);
      for (const b of d.buffs) {
        assert.equal(b.length, 4);
        assert.equal(typeof b[0], "string");
        assert.ok(b[1] >= 0 && b[1] <= 1);
      }
      assert.equal(typeof d.consumables.total, "number");
      assert.equal(d.consumables.uses.length, d.consumables.total);
      assert.equal(d.consumables.byCategory.reduce((a, c) => a + c.total, 0), d.consumables.total);
      assert.deepEqual(d.deaths, main.deaths.filter((de) => de.player === mp.name));
    }
  }
  const buf = fixture("context_prefix_pull.txt");
  const contextMain = parseMain(buf).json;
  assert.equal(parseDetail(buf, "Mírelle").json.deaths.length, contextMain.deaths.length);
  const thraxx = parseDetail(buf, "Thraxx").json;
  assert.equal(thraxx.info.itemLevel, 639);
  assert.equal(thraxx.info.gearText, "2/19 gear");
  assert.equal(thraxx.mitigation.totalIncoming, 0);
  assert.equal(thraxx.opener.damage[0].spell, "Auto Attack");
  assert.equal(thraxx.opener.damage[0].amount, 12500);
  assert.equal(thraxx.opener.damage[1].spell, "Mortal Strike");
  assert.equal(thraxx.buffs.length, 1);
  assert.equal(thraxx.buffs[0][0], "Power Word: Shield");

  const unknown = parseDetail(buf, "Nobody");
  assert.equal(unknown.rc, -5);
  const e = inst();
  const h = feed(e, buf);
  const bad = Buffer.from([0xff, 0xfe]);
  const pp = e.blood_alloc(bad.length, 16) >>> 0;
  new Uint8Array(e.memory.buffer, pp, bad.length).set(bad);
  const badRes = callOut(e, (p, c) => e.scribe_stream_finish_detail(h, pp, bad.length, p, c));
  e.blood_free(pp, bad.length);
  e.scribe_stream_free(h);
  assert.equal(badRes.rc, -1);
});

test("timeline endpoint returns 1s buckets, maxima, events and reconciles with players", () => {
  for (const name of fixtures) {
    const buf = fixture(`${name}.txt`);
    const main = parseMain(buf).json;
    const tl = parseTimeline(buf).json;
    assert.equal(tl.duration, main.encounter.duration, name);
    assert.equal(tl.raidCount, main.players.length, name);
    assert.equal(tl.buckets.length, Math.ceil(main.encounter.duration) + 1, name);
    let dmg = 0, taken = 0, heal = 0, boss = 0;
    let maxDps = 0, maxDtps = 0, maxHps = 0, maxBoss = 0;
    for (const b of tl.buckets) {
      assert.equal(b.length, 6);
      assert.ok(Number.isInteger(b[0]));
      assert.ok(b[5] >= 0 && b[5] <= tl.raidCount);
      dmg += b[1]; taken += b[2]; heal += b[3]; boss += b[4];
      maxDps = Math.max(maxDps, b[1]); maxDtps = Math.max(maxDtps, b[2]);
      maxHps = Math.max(maxHps, b[3]); maxBoss = Math.max(maxBoss, b[4]);
    }
    assert.equal(dmg, main.players.reduce((a, p) => a + p.damage, 0), `${name}: timeline damage`);
    assert.equal(taken, main.players.reduce((a, p) => a + p.damageTaken, 0), `${name}: timeline taken`);
    assert.equal(heal, main.players.reduce((a, p) => a + p.effectiveHealing, 0), `${name}: timeline heal`);
    assert.equal(boss, 0, `${name}: no boss healing in fixtures`);
    assert.deepEqual(tl.max, { dps: maxDps, dtps: maxDtps, hps: maxHps, bossHps: maxBoss });
    for (const ev of tl.events) {
      assert.equal(ev.length, 3);
      assert.ok(Number.isFinite(ev[0]) && ev[0] >= 0);
      assert.ok(["bigHit", "death", "dispel", "interrupt", "resurrect"].includes(ev[1]));
      assert.equal(typeof ev[2], "string");
    }
    assert.equal(tl.buckets[0][5], tl.raidCount, name);
  }
  const context = parseTimeline(fixture("context_prefix_pull.txt")).json;
  assert.deepEqual(
    context.events.map((e) => e[1]),
    ["interrupt", "dispel", "interrupt", "death"],
  );
  assert.deepEqual(context.events[3], [55, "death", "Mírelle died"]);
  const zeroRaw = fixture("context_prefix_pull.txt").toString("utf8")
    .replace("7/27/2026 20:05:00.000-4  ENCOUNTER_START", "7/27/2026 20:05:01.100-4  ENCOUNTER_START")
    .replace("7/27/2026 20:06:00.000-4  ENCOUNTER_END", "7/27/2026 20:05:01.100-4  ENCOUNTER_END");
  const zero = parseTimeline(Buffer.from(zeroRaw, "utf8")).json;
  assert.deepEqual(zero.buckets, []);
  assert.deepEqual(zero.events, []);
  assert.deepEqual(zero.max, { dps: 0, dtps: 0, hps: 0, bossHps: 0 });
});

test("auras endpoint returns partial note, available auras and per-player intervals", () => {
  for (const name of fixtures) {
    const a = parseAuras(fixture(`${name}.txt`)).json;
    assert.match(a.partial, /before the pull/);
    assert.equal(a.duration, expected(name).encounter.duration);
    assert.ok(Array.isArray(a.available));
    assert.ok(Array.isArray(a.intervals));
    assert.equal(a.intervals.length, a.available.length);
    for (let i = 0; i < a.available.length; i++) {
      assert.equal(a.intervals[i][0], a.available[i]);
      assert.ok(Array.isArray(a.intervals[i][1]));
      for (const iv of a.intervals[i][1]) {
        assert.equal(iv.length, 3);
        assert.equal(typeof iv[0], "string");
        assert.ok(iv[1] <= iv[2]);
      }
    }
    assert.ok(Array.isArray(a.consumeCategories));
    assert.ok(Array.isArray(a.availableConsumeCategories));
  }
  const context = parseAuras(fixture("context_prefix_pull.txt")).json;
  assert.deepEqual(context.available, ["Power Word: Shield"]);
  assert.deepEqual(context.intervals, [["Power Word: Shield", [["Thraxx", 16.5, 60]]]]);
});

test("events NDJSON covers the event log, escapes strings and supports streaming chunks", () => {
  const expectedCounts = { context_prefix_pull: 35, acl_fenrus_pull: 150, sfk_boss_tail: 73 };
  for (const name of fixtures) {
    const buf = fixture(`${name}.txt`);
    const all = parseEvents(buf, 512);
    assert.equal(all.rc, 0);
    assert.equal(all.events.length, expectedCounts[name], name);
    const one = parseEvents(buf, 1);
    assert.deepEqual(one.lines, all.lines, `${name}: maxEvents=1 differs`);
    const seven = parseEvents(buf, 7);
    assert.deepEqual(seven.lines, all.lines, `${name}: maxEvents=7 differs`);
    const allowed = new Set([
      "damage", "healing", "death", "dispel", "interrupt", "resurrect",
      "aura_gain", "aura_fade",
    ]);
    for (const ev of all.events) {
      assert.ok(allowed.has(ev.type), `${name}: unexpected event type ${ev.type}`);
      assert.ok(Number.isFinite(ev.t) && ev.t >= 0);
      assert.ok(Number.isFinite(ev.ts));
      if (ev.type === "death") {
        assert.equal(typeof ev.player, "string");
        assert.equal(typeof ev.class, "string");
        assert.ok("killer" in ev && "ability" in ev && "amount" in ev);
      } else if (ev.type === "aura_gain" || ev.type === "aura_fade") {
        assert.equal(typeof ev.source, "string");
        assert.equal(typeof ev.spell, "string");
        if (ev.type === "aura_gain") assert.ok(Number.isInteger(ev.stacks));
      } else if (ev.type === "damage" || ev.type === "healing" || ev.type === "dispel" || ev.type === "interrupt" || ev.type === "resurrect") {
        assert.equal(typeof ev.source, "string");
        assert.equal(typeof ev.target, "string");
        assert.equal(typeof ev.spell, "string");
      }
    }
  }
  const context = parseEvents(fixture("context_prefix_pull.txt")).events;
  assert.deepEqual(context[0], {
    t: 1.1, ts: 21153901.1, type: "damage", source: "Thraxx",
    target: "Ashen Warden", spell: "Auto Attack", amount: 12500,
    rawAmount: 13100, school: "Physical", hp: [11987500, 12000000],
  });
  assert.equal(context.filter((e) => e.type === "death").length, 1);
  assert.ok(context.some((e) => e.type === "aura_gain"));
  assert.ok(parseEvents(fixture("acl_fenrus_pull.txt")).events.some((e) => e.type === "aura_fade"));

  // Too-small output returns -3 with the needed size and retrying does not lose the event.
  const e = inst();
  const h = feed(e, fixture("context_prefix_pull.txt"));
  assert.equal(e.scribe_stream_prepare_events(h), 0);
  const small = e.blood_alloc(8, 16) >>> 0;
  const rc = e.scribe_events_next(h, small, 8, 1);
  assert.equal(rc, -3);
  const need = Number(new DataView(e.memory.buffer).getBigUint64(small, true));
  e.blood_free(small, 8);
  const out = e.blood_alloc(need, 16) >>> 0;
  const rc2 = e.scribe_events_next(h, out, need, 1);
  assert.ok(rc2 > 0);
  const firstLine = Buffer.from(new Uint8Array(e.memory.buffer, out, rc2)).toString("utf8");
  assert.deepEqual(JSON.parse(firstLine), context[0]);
  e.blood_free(out, need);
  e.scribe_stream_free(h);

  const noEnc = Buffer.from("11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22\n");
  assert.equal(parseEvents(noEnc).rc, -2);
});

test("script payloads in names and spells stay escaped JSON strings", () => {
  const raw = fixture("context_prefix_pull.txt").toString("utf8")
    .replaceAll('"Thraxx-Nebula-US"', '"Bad<script>alert(1)</script>-US"')
    .replaceAll('"Mortal Strike"', '"<img src=x onerror=alert(2)>"');
  const buf = Buffer.from(raw, "utf8");
  const main = parseMain(buf).json;
  const bad = main.players.find((p) => p.name.startsWith("Bad"));
  assert.ok(bad, "modified player name preserved");
  assert.ok(bad.name.includes("<script>"));
  const ev = parseEvents(buf).events;
  assert.ok(ev.some((x) => typeof x.source === "string" && x.source.includes("<script>")));
  assert.ok(ev.some((x) => x.spell === "<img src=x onerror=alert(2)>"));
  const d = parseDetail(buf, bad.name);
  assert.equal(d.json.player, bad.name);
});

test("synthetic in-pull events populate resurrects, boss healing, avoidance, absorbs and aura intervals", () => {
  let lines = fixture("context_prefix_pull.txt").toString("utf8").split("\n");
  const endIdx = lines.findIndex((l) => l.includes("ENCOUNTER_END"));
  const healLine = lines.find((l) => l.includes("SPELL_HEAL,"));
  const bossHeal = healLine
    .replace("7/27/2026 20:05:05.000-4", "7/27/2026 20:05:30.000-4")
    .replace('Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,',
             'Creature-0-4232-2662-31585-214502-000012AB,"Ashen Warden",0xa48,0x80,');
  const avoidLine = '7/27/2026 20:05:31.000-4  SPELL_MISSED,Creature-0-4232-2662-31585-214502-000012AB,"Ashen Warden",0xa48,0x80,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,371984,"Ashen Cleave",0x4,DODGE,nil,0';
  const resLine = '7/27/2026 20:05:56.000-4  SPELL_RESURRECT,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,Player-1168-0A1B2C02,"Mírelle-Nebula-US",0x514,0x80000000,2006,"Resurrection",0x2,0,0,0';
  const shieldLine = '7/27/2026 20:05:10.000-4  SPELL_AURA_APPLIED,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,2565,"Shield Block",0x1,BUFF';
  const hitLine = lines.find((l) => l.includes("SWING_DAMAGE,") && l.includes('"Thraxx-Nebula-US"'))
    .replace("7/27/2026 20:05:01.100-4", "7/27/2026 20:05:19.500-4")
    .replace(
      'SWING_DAMAGE,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,Creature-0-4232-2662-31585-214502-000012AB,"Ashen Warden",0xa48,0x80,Player-1168-0A1B2C01,',
      'SWING_DAMAGE,Creature-0-4232-2662-31585-214502-000012AB,"Ashen Warden",0xa48,0x80,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,Creature-0-4232-2662-31585-214502-000012AB,',
    )
    .replace("12500,13100", "12500,13100");
  lines.splice(endIdx, 0, bossHeal, avoidLine, resLine, shieldLine, hitLine);
  const buf = Buffer.from(lines.join("\n"), "utf8");
  const main = parseMain(buf).json;

  assert.equal(main.resurrects.length, 1);
  assert.deepEqual(main.resurrects[0], [56, "Thraxx", "Mírelle", "Resurrection"]);
  assert.deepEqual(main.utility.resurrections, [["Thraxx", 1]]);
  const thraxx = main.players.find((p) => p.name === "Thraxx");
  assert.deepEqual(thraxx.avoidance, {
    dodges: 1, parries: 0, blocks: 0, missedBy: 0, misses: 0,
    fullResists: 0, fullAbsorbs: 0, fullBlocks: 0,
    total: 1, totalFullMitigation: 0,
  });
  assert.deepEqual(main.utility.avoidance[0].slice(0, 5), ["Thraxx", 1, 1, 0, 0]);

  const tl = parseTimeline(buf).json;
  assert.ok(tl.buckets.some((b) => b[4] > 0), "boss healing bucket");
  assert.deepEqual(tl.events.find((e) => e[1] === "resurrect"), [56, "resurrect", "Thraxx resurrects Mírelle"]);
  assert.equal(tl.buckets[55][5], 2, "death lowers alive count");
  assert.equal(tl.buckets[56][5], 3, "resurrect raises alive count");

  const detail = parseDetail(buf, "Thraxx").json;
  assert.equal(detail.avoidance.dodges, 1);
  assert.equal(detail.resurrects.total, 1);
  assert.deepEqual(detail.resurrects.events, [[56, "Mírelle", "Resurrection"]]);
  assert.equal(detail.avoidance.total, 1);
  assert.equal(detail.damageTaken.total, 12500);
  assert.equal(detail.mitigation.armorMitigated, 600);
  assert.deepEqual(detail.mitigation.defensiveBuffs, [["Shield Block", 0.8333, 1, 0], ["Power Word: Shield", 0.725, 1, 0]]);

  assert.deepEqual(tl.events.find((e) => e[1] === "bigHit"), [19.5, "bigHit", "Thraxx takes 12500 from Ashen Warden's Auto Attack"]);

  const auras = parseAuras(buf).json;
  assert.equal(auras.available.includes("Power Word: Shield"), true);
  assert.equal(auras.available.includes("Shield Block"), true);
  const events = parseEvents(buf).events;
  assert.ok(events.some((e) => e.type === "resurrect" && e.source === "Thraxx" && e.target === "Mírelle"));
  const hitEv = events.find((e) => e.type === "damage" && e.amount === 12500 && e.target === "Thraxx");
  assert.equal(hitEv.targetPlayer, true);
  assert.equal(hitEv.source, "Ashen Warden");
  assert.equal(hitEv.friendly, undefined, "boss hit on a player is not friendly");
});

test("friendly flag marks player-vs-player hits but never boss hits (Anastari possession case)", () => {
  let lines = fixture("context_prefix_pull.txt").toString("utf8").split("\n");
  const endIdx = lines.findIndex((l) => l.includes("ENCOUNTER_END"));
  const friendlyLine = '7/27/2026 20:05:03.500-4  SWING_DAMAGE,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,Player-1168-0A1B2C02,"Mírelle-Nebula-US",0x514,0x80000000,Player-1168-0A1B2C01,0000000000000000,842000,905000,18420,0,9800,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,639,5000,5200,-1,1,0,0,0,nil,nil,nil';
  const bossLine = '7/27/2026 20:05:03.600-4  SWING_DAMAGE,Creature-0-4232-2662-31585-214502-000012AB,"Ashen Warden",0xa48,0x80,Player-1168-0A1B2C02,"Mírelle-Nebula-US",0x514,0x80000000,Creature-0-4232-2662-31585-214502-000012AB,0000000000000000,842000,905000,3000,0,9800,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,639,5000,5200,-1,1,0,0,0,nil,nil,nil';
  lines.splice(endIdx, 0, friendlyLine, bossLine);
  const buf = Buffer.from(lines.join("\n"), "utf8");

  const base = expected("context_prefix_pull");
  const main = parseMain(buf).json;
  const thraxx = main.players.find((p) => p.name === "Thraxx");
  assert.equal(thraxx.friendlyDamage, 5000, "friendly player damage split out");
  assert.equal(thraxx.damage, base.players.find((p) => p.name === "Thraxx").damage, "damage done excludes friendly damage");
  const mirelle = main.players.find((p) => p.name === "Mírelle");
  assert.equal(mirelle.friendlyDamage || 0, 0, "boss hit does not count as friendly damage");

  const events = parseEvents(buf).events.filter((e) => e.type === "damage");
  const friendlyEv = events.find((e) => e.source === "Thraxx" && e.target === "Mírelle" && e.spell === "Auto Attack");
  assert.equal(friendlyEv.friendly, true);
  assert.equal(friendlyEv.targetPlayer, true);
  const bossEv = events.find((e) => e.source === "Ashen Warden" && e.target === "Mírelle");
  assert.equal(bossEv.targetPlayer, true);
  assert.equal(bossEv.friendly, undefined, "boss hitting a player is not friendly");
  assert.equal(events.filter((e) => e.friendly === true).length, 1);

  const tl = parseTimeline(buf).json;
  const bigs = tl.events.filter((e) => e[1] === "bigHit");
  const friendlyBig = bigs.find((e) => e[2].includes("from Thraxx's Auto Attack"));
  const bossBig = bigs.find((e) => e[2].includes("from Ashen Warden's"));
  assert.ok(friendlyBig && friendlyBig[2].endsWith(" (teammate hit)"), JSON.stringify(friendlyBig));
  assert.ok(bossBig && !bossBig[2].includes("teammate"), JSON.stringify(bossBig));
});
