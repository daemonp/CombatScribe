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

function parse(bytes) {
  const instance = new WebAssembly.Instance(module, {});
  const e = instance.exports;
  if (typeof e.__wasm_call_ctors === "function") e.__wasm_call_ctors();
  const inPtr = e.blood_alloc(bytes.length, 16) >>> 0;
  if (inPtr === 0) throw new Error("blood_alloc input failed");
  new Uint8Array(e.memory.buffer, inPtr, bytes.length).set(bytes);
  let outCap = 256 * 1024;
  let outPtr = e.blood_alloc(outCap, 16) >>> 0;
  let rc = e.scribe_parse_json(inPtr, bytes.length, outPtr, outCap);
  if (rc === -3) {
    const need = Number(new DataView(e.memory.buffer).getBigUint64(outPtr, true));
    outCap = need + 16;
    outPtr = e.blood_alloc(outCap, 16) >>> 0;
    rc = e.scribe_parse_json(inPtr, bytes.length, outPtr, outCap);
  }
  if (rc < 0) return { rc };
  const out = Buffer.from(new Uint8Array(e.memory.buffer, outPtr, rc));
  return { rc, bytes: out, text: out.toString("utf8"), json: JSON.parse(out.toString("utf8")) };
}

function streamParse(bytes, chunkSizes = [bytes.length], opts = {}) {
  const instance = new WebAssembly.Instance(module, {});
  const e = instance.exports;
  if (typeof e.__wasm_call_ctors === "function") e.__wasm_call_ctors();
  const handle = e.scribe_stream_begin();
  try {
    let off = 0;
    let ci = 0;
    while (off < bytes.length) {
      const want = opts.fixedChunk ?? chunkSizes[Math.min(ci, chunkSizes.length - 1)];
      const len = Math.min(want, bytes.length - off);
      const ptr = e.blood_alloc(len, 16) >>> 0;
      if (ptr === 0) throw new Error("blood_alloc input failed");
      try {
        new Uint8Array(e.memory.buffer, ptr, len).set(bytes.subarray(off, off + len));
        const feedRc = e.scribe_stream_feed(handle, ptr, len);
        if (feedRc !== 0) return { rc: feedRc, feedError: true };
      } finally {
        e.blood_free(ptr, len);
      }
      off += len;
      ci += 1;
    }
    let outCap = opts.outCap ?? 256 * 1024;
    let outPtr = e.blood_alloc(outCap, 16) >>> 0;
    let rc = e.scribe_stream_finish(handle, outPtr, outCap);
    if (rc === -3) {
      const need = Number(new DataView(e.memory.buffer).getBigUint64(outPtr, true));
      e.blood_free(outPtr, outCap);
      outCap = need + 16;
      outPtr = e.blood_alloc(outCap, 16) >>> 0;
      rc = e.scribe_stream_finish(handle, outPtr, outCap);
    }
    if (rc < 0) return { rc };
    const out = Buffer.from(new Uint8Array(e.memory.buffer, outPtr, rc));
    return { rc, bytes: out, text: out.toString("utf8"), json: JSON.parse(out.toString("utf8")) };
  } finally {
    e.scribe_stream_free(handle);
  }
}

function fixture(name) {
  return fs.readFileSync(path.join(testdata, name));
}

function smallPull() {
  const lines = fixture("context_prefix_pull.txt").toString("utf8").split("\n");
  const picked = lines.filter((l, i) =>
    i < 4 ||
    l.includes("ENCOUNTER_START") ||
    l.includes("ENCOUNTER_END") ||
    l.includes("SPELL_HEAL,") ||
    l.includes("SPELL_AURA_APPLIED,") ||
    l.includes("SWING_DAMAGE,"),
  );
  return Buffer.from(picked.join("\n"), "utf8");
}

test("webassembly module has no imports and the expected exports", () => {
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const names = WebAssembly.Module.exports(module).map((x) => x.name);
  for (const name of [
    "memory", "blood_alloc", "blood_free", "scribe_parse_json",
    "scribe_stream_begin", "scribe_stream_feed", "scribe_stream_finish", "scribe_stream_free",
  ]) {
    assert.ok(names.includes(name), `missing export ${name}`);
  }
});

// Three fixtures, each compared byte-for-byte with the JSON produced by a
// native (non-wasm) build of the same wrapper and parser modules. The
// reference files were generated with parser/build-native.sh and
// parser/tools/native_parse.py; see parser/testdata/README.md.
for (const name of ["sfk_boss_tail", "acl_fenrus_pull", "context_prefix_pull"]) {
  test(`wasm output matches native reference: ${name}`, () => {
    const input = fixture(`${name}.txt`);
    const expectedBytes = fixture(`${name}.expected.json`);
    const res = parse(input);
    assert.equal(res.rc, expectedBytes.length);
    assert.ok(res.bytes.equals(expectedBytes), "wasm JSON differs from native reference");
  });
}

test("native reference numbers: Shadowfang Keep boss kill", () => {
  const { json } = parse(fixture("sfk_boss_tail.txt"));
  assert.deepEqual(json.encounter.name, "Razorclaw the Butcher");
  assert.equal(json.encounter.kill, true);
  assert.equal(json.encounter.boss, true);
  assert.equal(json.encounter.zone, "shadowfang keep");
  assert.equal(json.players.length, 5);
  assert.deepEqual(
    json.players.map((p) => [p.name, p.class, p.damage, p.healing, p.effectiveHealing, p.deaths]),
    [
      ["Player1 Realm", "DRUID", 815, 0, 0, 0],
      ["Player2 Realm", "MAGE", 710, 0, 0, 0],
      ["Player3 Realm", "PALADIN", 740, 29, 0, 0],
      ["Player5 Realm", "ROGUE", 357, 42, 0, 0],
      ["Player4 Realm", "SHAMAN", 231, 0, 0, 0],
    ],
  );
  assert.deepEqual(json.petOwners, {});
  // Totals match the native parser's numbers for this pull (healing 71,
  // deaths 0, pet owners 0, kill 1, logged encounter 1).
  assert.equal(json.players.reduce((a, p) => a + p.healing, 0), 71);
  assert.equal(json.players.reduce((a, p) => a + p.deaths, 0), 0);
});

test("native reference numbers: Fenrus the Devourer kill with pet owners", () => {
  const { json } = parse(fixture("acl_fenrus_pull.txt"));
  assert.deepEqual(json.encounter.name, "Fenrus the Devourer");
  assert.equal(json.encounter.kill, true);
  assert.equal(json.encounter.boss, true);
  assert.equal(json.encounter.zone, "shadowfang keep");
  assert.equal(json.players.length, 5);
  assert.deepEqual(
    json.players.map((p) => [p.name, p.class, p.damage, p.healing, p.effectiveHealing, p.deaths]),
    [
      ["Player1 Realm", "PALADIN", 1082, 77, 35, 0],
      ["Player2 Realm", "DRUID", 1159, 0, 0, 0],
      ["Player5 Realm", "MAGE", 1250, 0, 0, 0],
      ["Player3 Realm", "ROGUE", 513, 23, 0, 0],
      ["Player4 Realm", "SHAMAN", 435, 70, 70, 0],
    ],
  );
  assert.deepEqual(json.petOwners, {
    "Searing Totem II": "Player4 Realm",
    "Stoneskin Totem III": "Player4 Realm",
    "Healing Stream Totem": "Player4 Realm",
  });
  assert.equal(json.players.reduce((a, p) => a + p.healing, 0), 170);
  assert.equal(json.players.reduce((a, p) => a + p.deaths, 0), 0);
});

test("helper-style context prefix supplies zone and earlier pet summon", () => {
  const withPrefix = parse(fixture("context_prefix_pull.txt")).json;
  assert.equal(withPrefix.encounter.name, "The Ashen Warden");
  assert.equal(withPrefix.encounter.kill, true);
  assert.equal(withPrefix.encounter.zone, "sepulcher of the ashen vow");
  assert.deepEqual(withPrefix.petOwners, { Sharptooth: "Kael'thar" });
  assert.deepEqual(
    withPrefix.players.map((p) => [p.name, p.damage, p.effectiveHealing, p.deaths]),
    [
      ["Thraxx", 185370, 5000, 0],
      ["Kael'thar", 167200, 0, 0],
      ["Mírelle", 12100, 3661500, 1],
    ],
  );

  // Same pull without the prepended ZONE_CHANGE and SPELL_SUMMON lines.
  const lines = fixture("context_prefix_pull.txt").toString("utf8").split("\n");
  const stripped = [lines[0], ...lines.slice(3)].join("\n");
  const withoutPrefix = parse(Buffer.from(stripped, "utf8")).json;
  assert.equal(withoutPrefix.encounter.name, "The Ashen Warden");
  assert.equal(withoutPrefix.encounter.zone, "");
  assert.deepEqual(withoutPrefix.petOwners, {});
});

test("pull JSON includes ability breakdowns, damage taken, deaths and timeline totals that add up", () => {
  for (const name of ["sfk_boss_tail", "acl_fenrus_pull", "context_prefix_pull"]) {
    const { json } = parse(fixture(`${name}.txt`));
    assert.equal(json.encounter.boss, true, name);
    assert.ok(!("attempt" in json.encounter), `${name}: wrapper must not emit per-pull attempts`);
    assert.equal(json.encounter.year, 2026, name);
    for (const key of ["interrupts", "dispels", "resurrects", "absorbs", "buffs", "consumables"]) {
      assert.ok(Array.isArray(json[key]), `${name}: missing ${key} array`);
    }
    assert.ok(Array.isArray(json.players) && json.players.length > 0, name);
    let raidDamage = 0;
    let raidEffective = 0;
    let raidTaken = 0;
    for (const p of json.players) {
      assert.ok(Number.isInteger(p.overhealing) && p.overhealing >= 0, `${name}:${p.name} overhealing`);
      assert.ok(Number.isInteger(p.damageTaken) && p.damageTaken >= 0, `${name}:${p.name} damageTaken`);
      const friendly = p.friendlyDamage ?? 0;
      assert.ok(Number.isInteger(friendly) && friendly >= 0, `${name}:${p.name} friendlyDamage`);
      if (friendly > 0) {
        assert.ok(Array.isArray(p.friendlyAbilities) && p.friendlyAbilities.length > 0, `${name}:${p.name} friendly abilities`);
        assert.equal(p.friendlyAbilities.reduce((a, ab) => a + ab[1], 0), friendly, `${name}:${p.name} friendly abilities add up`);
      }
      let abilityDamage = 0;
      for (const ab of p.abilities) {
        assert.equal(ab.length, 6, `${name}:${p.name} damage ability shape`);
        assert.equal(typeof ab[0], "string");
        assert.ok(Number.isInteger(ab[1]) && ab[1] >= 0);
        assert.ok(Number.isInteger(ab[2]) && ab[2] >= 0);
        assert.ok(Number.isInteger(ab[3]) && ab[3] >= 0);
        assert.ok(Number.isInteger(ab[4]) && ab[4] >= 0);
        assert.ok(ab[5] === 0 || ab[5] === 1);
        if (ab[3] > 0) assert.ok(ab[4] > 0, `${name}:${p.name} crit total`);
        assert.ok(ab[2] >= ab[3], `${name}:${p.name} crits <= hits`);
        abilityDamage += ab[1];
      }
      assert.equal(abilityDamage, p.damage, `${name}:${p.name} damage abilities add up`);
      let healRaw = 0;
      let healEff = 0;
      let healOh = 0;
      for (const ab of p.healingAbilities) {
        assert.equal(ab.length, 7, `${name}:${p.name} healing ability shape`);
        assert.equal(typeof ab[0], "string");
        healRaw += ab[1];
        healEff += ab[2];
        healOh += ab[3];
        assert.ok(ab[2] + ab[3] <= ab[1], `${name}:${p.name} effective+overheal <= raw`);
        assert.ok(ab[4] >= ab[5], `${name}:${p.name} heal crits <= hits`);
      }
      assert.equal(healRaw, p.healing, `${name}:${p.name} raw healing abilities add up`);
      assert.equal(healEff, p.effectiveHealing, `${name}:${p.name} effective healing abilities add up`);
      assert.equal(healOh, p.overhealing, `${name}:${p.name} overheal abilities add up`);
      let takenTotal = 0;
      for (const group of p.damageTakenBy) {
        assert.equal(group.length, 2, `${name}:${p.name} attacker shape`);
        assert.equal(typeof group[0], "string");
        for (const ab of group[1]) {
          assert.equal(ab.length, 10, `${name}:${p.name} taken ability shape`);
          assert.equal(typeof ab[0], "string");
          takenTotal += ab[1];
        }
      }
      assert.equal(takenTotal, p.damageTaken, `${name}:${p.name} damage taken abilities add up`);
      raidDamage += p.damage;
      raidEffective += p.effectiveHealing;
      raidTaken += p.damageTaken;
    }
    assert.ok(Array.isArray(json.deaths), name);
    for (const d of json.deaths) {
      assert.ok(Array.isArray(d.recap), `${name}: death recap array`);
      assert.ok(d.recap.length <= 32, `${name}: death recap cap`);
      let lastT = -1;
      for (const ev of d.recap) {
        assert.equal(ev.length, 6, `${name}: recap event shape`);
        assert.ok(ev[0] >= d.t - 10.01 && ev[0] <= d.t + 0.01, `${name}: recap time window`);
        assert.ok(ev[0] >= lastT, `${name}: recap sorted`);
        assert.ok(ev[1] === 0 || ev[1] === 1);
        assert.equal(typeof ev[2], "string");
        assert.equal(typeof ev[3], "string");
        assert.ok(Number.isInteger(ev[4]) && ev[4] >= 0);
        assert.ok(ev[5] === 0 || ev[5] === 1);
        lastT = ev[0];
      }
    }
    assert.ok(json.timeline && json.timeline.step >= 1, name);
    assert.ok(json.timeline.buckets.length > 0 && json.timeline.buckets.length <= 300, name);
    assert.equal(json.timeline.buckets[0][0], 0, name);
    let tlDamage = 0;
    let tlHealing = 0;
    let tlTaken = 0;
    for (const b of json.timeline.buckets) {
      assert.equal(b.length, 4, `${name} bucket shape`);
      tlDamage += b[1];
      tlHealing += b[2];
      tlTaken += b[3];
    }
    assert.equal(tlDamage, raidDamage, `${name}: timeline damage matches players`);
    assert.equal(tlHealing, raidEffective, `${name}: timeline healing matches players`);
    assert.equal(tlTaken, raidTaken, `${name}: timeline damage taken matches players`);
  }
  const context = parse(fixture("context_prefix_pull.txt")).json;
  assert.equal(context.deaths.length, 1);
  assert.equal(context.deaths[0].player, "Mírelle");
  assert.equal(context.deaths[0].t, 55);
  assert.equal(context.deaths[0].killer, null);
  assert.equal(context.deaths[0].ability, null);
  assert.equal(context.deaths[0].amount, null);
  assert.equal(context.deaths[0].recap.length, 1);
  assert.equal(context.interrupts.length, 2);
  assert.deepEqual(context.interrupts[0], [21, "Thraxx", "Ashen Warden", "Ashen Bolt"]);
  assert.deepEqual(context.dispels[0], [36, "Mírelle", "Thraxx", "Creeping Blight"]);
  assert.equal(context.buffs.length, 1);
  assert.deepEqual(context.buffs[0], ["Thraxx", "Power Word: Shield", 0.725, 1, 0]);
});

test("friendly player damage is split out of damage done and abilities", () => {
  const raw = fixture("context_prefix_pull.txt").toString("utf8").split("\n");
  const idx = raw.findIndex((l) => l.includes("SWING_DAMAGE,Player-1168-0A1B2C01") && l.includes('"Ashen Warden"'));
  assert.ok(idx > 0);
  raw[idx] = raw[idx].replace(
    'Creature-0-4232-2662-31585-214502-000012AB,"Ashen Warden",0xa48,0x80,',
    'Player-1168-0A1B2C02,"Mírelle-Nebula-US",0x514,0x80000000,',
  );
  const json = parse(Buffer.from(raw.join("\n"), "utf8")).json;
  const thraxx = json.players.find((p) => p.name === "Thraxx");
  const mirelle = json.players.find((p) => p.name === "Mírelle");
  assert.equal(thraxx.friendlyDamage, 12500);
  assert.equal(thraxx.damage, 172870);
  assert.equal(thraxx.damage + thraxx.friendlyDamage, 185370);
  assert.equal(thraxx.abilities.reduce((a, ab) => a + ab[1], 0), thraxx.damage);
  assert.equal(thraxx.friendlyAbilities.reduce((a, ab) => a + ab[1], 0), thraxx.friendlyDamage);
  assert.deepEqual(thraxx.friendlyAbilities, [["Auto Attack", 12500, 1, 0, 0, 0]]);
  // Damage taken still includes the teammate hit.
  assert.equal(mirelle.damageTakenBy.length, 1);
  assert.equal(mirelle.damageTakenBy[0][0], "Thraxx");
  assert.equal(mirelle.damageTakenBy[0][1].reduce((a, ab) => a + ab[1], 0), 12500);
  // Timeline damage series excludes friendly damage and still matches enemy totals.
  assert.equal(json.timeline.buckets.reduce((a, b) => a + b[1], 0), json.players.reduce((a, p) => a + p.damage, 0));
});

test("utility and consumable extras are populated from in-pull events", () => {
  const raw = fixture("context_prefix_pull.txt").toString("utf8");
  const withConsumable = raw.replace(
    "7/27/2026 20:06:00.000-4  ENCOUNTER_END",
    '7/27/2026 20:05:49.000-4  SPELL_CAST_SUCCESS,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,0000000000000000,nil,0x80000000,0x80000000,17530,"Restore Mana",0x1,Player-1168-0A1B2C01,0000000000000000,842000,905000,18420,0,9800,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,639,5000,5200,-1,1,0,0,0,nil,nil,nil\n7/27/2026 20:06:00.000-4  ENCOUNTER_END',
  );
  assert.notEqual(withConsumable, raw);
  const json = parse(Buffer.from(withConsumable, "utf8")).json;
  assert.deepEqual(json.consumables, [["Thraxx", "Potions", "Restore Mana", 1]]);
});

test("timeline groups long pulls into at most 300 points without changing totals", () => {
  const raw = fixture("context_prefix_pull.txt").toString("utf8");
  const longer = raw.replace(
    "7/27/2026 20:06:00.000-4  ENCOUNTER_END",
    "7/27/2026 20:16:00.000-4  ENCOUNTER_END",
  );
  assert.notEqual(longer, raw);
  const json = parse(Buffer.from(longer, "utf8")).json;
  assert.equal(json.encounter.duration, 660);
  assert.ok(json.timeline.buckets.length <= 300, `got ${json.timeline.buckets.length} points`);
  assert.ok(json.timeline.step > 1);
  assert.equal(json.timeline.buckets.length, Math.ceil(661 / json.timeline.step));
  assert.equal(json.timeline.buckets[json.timeline.buckets.length - 1][0], (json.timeline.buckets.length - 1) * json.timeline.step);
  const sum = (idx) => json.timeline.buckets.reduce((a, b) => a + b[idx], 0);
  assert.equal(sum(1), json.players.reduce((a, p) => a + p.damage, 0));
  assert.equal(sum(2), json.players.reduce((a, p) => a + p.effectiveHealing, 0));
  assert.equal(sum(3), json.players.reduce((a, p) => a + p.damageTaken, 0));
});

test("death records carry time into the fight and killing blow when the parser saw it", () => {
  const raw = fixture("sfk_boss_tail.txt").toString("utf8").split("\n");
  const diedLine = '11/16/2026 23:20:10.5001  UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,Player-1000-00000003,"Player3-Realm-Normal-EU",0x512,0x80000000,0';
  const endIdx = raw.findIndex((l) => l.includes("ENCOUNTER_END"));
  assert.ok(endIdx > 0);
  raw.splice(endIdx, 0, diedLine);
  const json = parse(Buffer.from(raw.join("\n"), "utf8")).json;
  assert.equal(json.deaths.length, 1);
  const d = json.deaths[0];
  assert.equal(d.player, "Player3 Realm");
  assert.ok(d.t > 0 && d.t < json.encounter.duration + 0.01, `t=${d.t}`);
  assert.equal(typeof d.killer, "string");
  assert.ok(d.killer.length > 0);
  assert.equal(typeof d.ability, "string");
  assert.ok(d.ability.length > 0);
  assert.ok(Number.isInteger(d.amount) && d.amount > 0);
  const p3 = json.players.find((p) => p.name === "Player3 Realm");
  assert.equal(p3.deaths, 1);
});

test("invalid UTF-8 returns -1, no encounter returns -2, small buffer returns -3", () => {
  const good = Buffer.from(fixture("sfk_boss_tail.txt"));
  const bad = Buffer.from(good);
  bad[bad.indexOf("Player1-Realm")] = 0xff;
  assert.equal(parse(bad).rc, -1);
  assert.equal(parse(Buffer.from("11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22\n", "ascii")).rc, -2);

  const instance = new WebAssembly.Instance(module, {});
  const e = instance.exports;
  e.__wasm_call_ctors();
  const inPtr = e.blood_alloc(good.length, 16) >>> 0;
  new Uint8Array(e.memory.buffer, inPtr, good.length).set(good);
  const outPtr = e.blood_alloc(8, 16) >>> 0;
  const rc = e.scribe_parse_json(inPtr, good.length, outPtr, 8);
  assert.equal(rc, -3);
  const needed = Number(new DataView(e.memory.buffer).getBigUint64(outPtr, true));
  assert.equal(needed, fixture("sfk_boss_tail.expected.json").length);
});


// ---------------------------------------------------------------------------
// Streaming wrapper: begin / feed / finish
// ---------------------------------------------------------------------------

test("streaming wrapper matches reference output at every two-chunk split offset", () => {
  const small = smallPull();
  const expected = fixture("context_prefix_pull.expected.json");
  // sanity: the small pull itself is byte-identical to the reference output of
  // the full fixture only if it includes all fixture lines; instead compare
  // every split against the unsplit parse of the same small pull.
  const baseline = parse(small);
  assert.ok(baseline.rc > 0);
  for (let split = 0; split <= small.length; split++) {
    const res = streamParse(small, [split, small.length - split]);
    assert.equal(res.rc, baseline.rc, `split ${split} rc`);
    assert.ok(res.bytes.equals(baseline.bytes), `split ${split} output differs`);
  }
});

test("streaming wrapper handles all fixture splits into 1-byte chunks", () => {
  for (const name of ["sfk_boss_tail", "acl_fenrus_pull", "context_prefix_pull"]) {
    const input = fixture(`${name}.txt`);
    const expected = fixture(`${name}.expected.json`);
    const res = streamParse(input, [1]);
    assert.equal(res.rc, expected.length, name);
    assert.ok(res.bytes.equals(expected), `${name}: 1-byte chunks differ from reference`);
  }
});

test("streaming wrapper splits inside UTF-8 characters", () => {
  const small = smallPull();
  const baseline = parse(small);
  const text = small.toString("utf8");
  assert.ok(/[^\x00-\x7f]/.test(text), "small pull should contain non-ASCII text");
  // Feed one byte at a time exercises every split inside every multibyte char.
  const res = streamParse(small, [1]);
  assert.equal(res.rc, baseline.rc);
  assert.ok(res.bytes.equals(baseline.bytes));
  // Also split explicitly between the bytes of a 2-byte UTF-8 sequence.
  const utf8 = small;
  const nonAscii = utf8.findIndex((b) => b >= 0xc2);
  assert.ok(nonAscii > 0);
  let expectedLeadLen = 1;
  if (utf8[nonAscii] >= 0xe0) expectedLeadLen = 2;
  if (utf8[nonAscii] >= 0xf0) expectedLeadLen = 3;
  for (let cut = 1; cut <= expectedLeadLen; cut++) {
    const split = nonAscii + cut;
    const r = streamParse(utf8, [split, utf8.length - split]);
    assert.equal(r.rc, baseline.rc);
    assert.ok(r.bytes.equals(baseline.bytes), `cut ${cut}`);
  }
  // Invalid UTF-8 split across chunks is still rejected with -1.
  const bad = Buffer.from(small);
  bad[nonAscii] = 0x80;
  assert.equal(streamParse(bad, [1]).rc, -1);
  assert.equal(parse(bad).rc, -1);
});

test("streaming wrapper accepts a missing final newline", () => {
  for (const name of ["sfk_boss_tail", "acl_fenrus_pull", "context_prefix_pull"]) {
    const input = fixture(`${name}.txt`);
    const expected = fixture(`${name}.expected.json`);
    assert.ok(input[input.length - 1] === 0x0a, `${name} fixture ends with LF`);
    const noNewline = input.subarray(0, input.length - 1);
    const full = parse(noNewline);
    assert.equal(full.rc, expected.length, name);
    assert.ok(full.bytes.equals(expected), `${name}: no-final-newline full parse differs`);
    const streamed = streamParse(noNewline, [1]);
    assert.equal(streamed.rc, expected.length, name);
    assert.ok(streamed.bytes.equals(expected), `${name}: no-final-newline streamed parse differs`);
  }
});

test("streaming wrapper accepts CRLF and splits between CR and LF", () => {
  const input = fixture("context_prefix_pull.txt");
  const expected = fixture("context_prefix_pull.expected.json");
  const crlf = Buffer.from(
    input.toString("utf8").replace(/\r?\n/g, "\r\n"),
    "utf8",
  );
  const full = parse(crlf);
  assert.equal(full.rc, expected.length);
  assert.ok(full.bytes.equals(expected), "CRLF full parse differs");
  // Split at the boundaries between every CR and LF and at arbitrary offsets.
  for (let i = 0; i + 1 < crlf.length; i++) {
    if (crlf[i] === 0x0d && crlf[i + 1] === 0x0a) {
      const r = streamParse(crlf, [i + 1, crlf.length - i - 1]);
      assert.equal(r.rc, expected.length, `CRLF split at ${i + 1}`);
      assert.ok(r.bytes.equals(expected), `CRLF split at ${i + 1} differs`);
    }
  }
  const oneByte = streamParse(crlf, [1]);
  assert.equal(oneByte.rc, expected.length);
  assert.ok(oneByte.bytes.equals(expected));
});

test("bad data mid-stream returns -1 and leaves prior state isolated", () => {
  const small = smallPull();
  const baseline = parse(small);
  // Corrupt a byte in the middle of a later line without changing its length.
  const bad = Buffer.from(small);
  const mid = bad.indexOf(Buffer.from("SPELL_AURA_APPLIED"));
  assert.ok(mid > 0);
  bad[mid] = 0xff;
  const streamed = streamParse(bad, [7]);
  assert.equal(streamed.rc, -1);
  assert.equal(streamed.feedError, true);
  assert.equal(parse(bad).rc, -1);
  // A fresh handle still parses the good pull afterwards.
  const again = streamParse(small, [3]);
  assert.equal(again.rc, baseline.rc);
  assert.ok(again.bytes.equals(baseline.bytes));
});

test("streaming wrapper error codes and retryable -3 output buffer", () => {
  const input = fixture("context_prefix_pull.txt");
  const expected = fixture("context_prefix_pull.expected.json");
  // Empty input has no encounter: -2.
  assert.equal(streamParse(Buffer.alloc(0)).rc, -2);
  assert.equal(parse(Buffer.alloc(0)).rc, -2);
  // Valid log without an encounter: -2.
  const headerOnly = Buffer.from(
    "11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\\n",
    "ascii",
  );
  assert.equal(streamParse(headerOnly, [1]).rc, -2);
  // Too-small output returns -3 with required size, and finish can be retried
  // on the same handle with a larger buffer.
  const instance = new WebAssembly.Instance(module, {});
  const e = instance.exports;
  e.__wasm_call_ctors();
  const handle = e.scribe_stream_begin();
  const inPtr = e.blood_alloc(input.length, 16) >>> 0;
  new Uint8Array(e.memory.buffer, inPtr, input.length).set(input);
  assert.equal(e.scribe_stream_feed(handle, inPtr, input.length), 0);
  const smallOut = e.blood_alloc(8, 16) >>> 0;
  assert.equal(e.scribe_stream_finish(handle, smallOut, 8), -3);
  const needed = Number(new DataView(e.memory.buffer).getBigUint64(smallOut, true));
  assert.equal(needed, expected.length);
  const bigOut = e.blood_alloc(needed, 16) >>> 0;
  const rc = e.scribe_stream_finish(handle, bigOut, needed);
  assert.equal(rc, expected.length);
  assert.ok(Buffer.from(new Uint8Array(e.memory.buffer, bigOut, rc)).equals(expected));
  e.scribe_stream_free(handle);
});
