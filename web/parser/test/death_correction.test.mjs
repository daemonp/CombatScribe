import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const parserDir = path.resolve(here, "..");
const wasmPath = path.join(parserDir, "out", "scribe_parser.wasm");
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
function callText(e, fn, initialCap = 256 * 1024) {
  let cap = initialCap;
  let p = e.blood_alloc(cap, 16) >>> 0;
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
    return callOut(e, (p, c) => e.scribe_stream_finish(h, p, c)).json;
  } finally {
    e.scribe_stream_free(h);
  }
}
function parseGear(buf) {
  const e = inst();
  const h = feed(e, buf);
  try {
    return callOut(e, (p, c) => e.scribe_stream_finish_gear_buffs(h, p, c)).json;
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
    return callOut(e, (p, c) => e.scribe_stream_finish_detail(h, pp, pb.length, p, c)).json;
  } finally {
    e.blood_free(pp, pb.length);
    e.scribe_stream_free(h);
  }
}
function parseTimeline(buf) {
  const e = inst();
  const h = feed(e, buf);
  try {
    return callOut(e, (p, c) => e.scribe_stream_finish_timeline(h, p, c)).json;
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
      const part = callText(e, (p, c) => e.scribe_events_next(h, p, c, maxEvents));
      if (part.rc < 0) return part;
      if (part.rc === 0) break;
      text += part.text;
    }
    const lines = text.trim().length === 0 ? [] : text.trim().split("\n");
    return { rc: 0, events: lines.map((l) => JSON.parse(l)) };
  } finally {
    e.scribe_stream_free(h);
  }
}

function pad(n, w = 2) { return String(n).padStart(w, "0"); }
function stamp(totalSeconds) {
  const whole = Math.floor(totalSeconds);
  const ms = Math.round((totalSeconds - whole) * 1000);
  const secOfDay = 20 * 3600 + whole;
  const h = Math.floor(secOfDay / 3600) % 24;
  const m = Math.floor((secOfDay % 3600) / 60);
  const s = secOfDay % 60;
  return `1/1/2026 ${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms, 3)}`;
}
const STATS = [50, 60, 70, 80, 90, 0, 0, 0, 10, 10, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1000].join(",");
const A = "Player-1-000000000001";
const P = "Player-1-000000000002";
const M = "Player-1-000000000003";
const AN = "Alice-Realm";
const PN = "Priest-Realm";
const MN = "Mage-Realm";

function ci(sec, guid, spec, auras = "[]") {
  return `${stamp(sec)}  COMBATANT_INFO,${guid},1,${STATS},${spec},[],(0,0,0,0),[],${auras},1,0,0,0`;
}
function damage(sec, guid, name, amount = 500, spell = "Test Spell") {
  return `${stamp(sec)}  SPELL_DAMAGE,${guid},"${name}",0x512,0x80000000,Creature-1-0-1-1-1-9,"Test Boss",0xa48,0x80,585,"${spell}",0x2,Creature-1-0-1-1-1-9,0000000000000000,${amount},12000000,0,0,0,0,0,0,0,0,0,0,-812.44,2145.87,2287,4.900623,83,34200,35600,-1,2,0,0,0,1,nil,nil,ST`;
}
function taken(sec, guid, name, amount = 900, spell = "Boss Hit") {
  return `${stamp(sec)}  SPELL_DAMAGE,Creature-1-0-1-1-1-9,"Test Boss",0xa48,0x80,${guid},"${name}",0x512,0x80000000,585,"${spell}",0x2,Creature-1-0-1-1-1-9,0000000000000000,${amount},12000000,0,0,0,0,0,0,0,0,0,0,-812.44,2145.87,2287,4.900623,83,34200,35600,-1,2,0,0,0,1,nil,nil,ST`;
}
function heal(sec, guid, name, amount = 500) {
  const f = [
    "SPELL_HEAL", guid, `"${name}"`, "0x512", "0x80000000", guid, `"${name}"`,
    "0x512", "0x80000000", "10917", '"Flash Heal"', "0x2",
    guid, "0000000000000000",
  ];
  for (let i = 0; i < 17; i++) f.push("0");
  f.push(String(amount), String(amount), "0", "0", "nil");
  return `${stamp(sec)}  ${f.join(",")}`;
}
function auraRemoved(sec, guid, name, spellId, auraName) {
  return `${stamp(sec)}  SPELL_AURA_REMOVED,${guid},"${name}",0x512,0x80000000,${guid},"${name}",0x512,0x80000000,${spellId},"${auraName}",0x1,BUFF`;
}
function burst(sec, guid, name, n = 3) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(auraRemoved(sec, guid, name, 1000 + i, `Aura ${i}`));
  return out;
}
function died(sec, guid, name, last = "0") {
  return `${stamp(sec)}  UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,${guid},"${name}",0x512,0x80000000,${last}`;
}
function resurrect(sec, targetGuid, targetName) {
  return `${stamp(sec)}  SPELL_RESURRECT,${A},"${AN}",0x512,0x80000000,${targetGuid},"${targetName}",0x512,0x80000000,2008,"Resurrection",0x2`;
}
function log(lines, duration = 30) {
  return Buffer.from([
    `${stamp(0)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18`,
    `${stamp(0)}  ZONE_CHANGE,48,"Test Instance",1`,
    `${stamp(0)}  ENCOUNTER_START,1,"Test Boss",1,5,48`,
    ci(0, A, 1482),
    ci(0, P, 1487),
    ci(0, M, 1482),
    damage(0.5, A, AN, 100),
    damage(0.5, P, PN, 100),
    damage(0.5, M, MN, 100),
    ...lines,
    `${stamp(duration)}  ENCOUNTER_END,1,"Test Boss",1,5,1,${duration * 1000}`,
  ].join("\n") + "\n", "utf8");
}

test("feign death is ignored by every death view; real death remains", () => {
  const buf = log([
    died(5, A, AN, "1"), // Feign Death flag 1
    taken(9, A, AN, 900, "Real Hit"),
    died(10, A, AN, "0"),
  ]);
  const main = parseMain(buf);
  assert.equal(main.deaths.length, 1);
  assert.equal(main.deaths[0].player, AN);
  assert.equal(Math.round(main.deaths[0].t), 10);
  assert.equal(main.players.find((p) => p.name === AN).deaths, 1);
  assert.deepEqual(main.utility.deaths, [[AN, 1]]);
  const detail = parseDetail(buf, AN);
  assert.equal(detail.deaths.length, 1);
  assert.equal(Math.round(detail.deaths[0].t), 10);
  const timeline = parseTimeline(buf);
  const timelineDeaths = timeline.events.filter((e) => e[1] === "death");
  assert.equal(timelineDeaths.length, 1);
  assert.equal(Math.round(timelineDeaths[0][0]), 10);
  const events = parseEvents(buf);
  const eventDeaths = events.events.filter((e) => e.type === "death");
  assert.equal(eventDeaths.length, 1);
  assert.equal(Math.round(eventDeaths[0].t), 10);
  const gear = parseGear(buf);
  assert.deepEqual(gear.players.find((p) => p.name === AN).worldBuffLosses, []);
});

test("priest Spirit of Redemption pair counts once at the real death, keeps spirit-form healing and recap before real death", () => {
  const buf = log([
    ...burst(9.97, P, PN),
    taken(9.995, P, PN, 900, "Last Hit"),
    died(10, P, PN, "0"),
    heal(14, P, PN, 500), // still casts heals in spirit form
    taken(18, P, PN, 777, "After Death Hit"),
    died(25.02, P, PN, "0"),
  ], 30);
  const main = parseMain(buf);
  assert.equal(main.deaths.length, 1, JSON.stringify(main.deaths));
  assert.equal(main.deaths[0].player, PN);
  assert.equal(Math.round(main.deaths[0].t), 10);
  assert.equal(main.deaths[0].ability, "Last Hit");
  const priest = main.players.find((p) => p.name === PN);
  assert.equal(priest.deaths, 1);
  assert.ok(priest.healing >= 500, `spirit healing lost: ${priest.healing}`);
  assert.deepEqual(main.utility.deaths, [[PN, 1]]);
  // Last hits/recap must be before the real death, not the post-death hit.
  assert.ok(!JSON.stringify(main.deaths[0].recap).includes("After Death Hit"));
  assert.ok(JSON.stringify(main.deaths[0].recap).includes("Last Hit"));
  const detail = parseDetail(buf, PN);
  assert.equal(detail.deaths.length, 1);
  assert.equal(Math.round(detail.deaths[0].t), 10);
  assert.ok(!JSON.stringify(detail.deaths[0].recap).includes("After Death Hit"));
  const timeline = parseTimeline(buf);
  const deaths = timeline.events.filter((e) => e[1] === "death");
  assert.equal(deaths.length, 1);
  assert.equal(Math.round(deaths[0][0]), 10);
  const events = parseEvents(buf);
  const evDeaths = events.events.filter((e) => e.type === "death");
  assert.equal(evDeaths.length, 1);
  assert.equal(Math.round(evDeaths[0].t), 10);
});

test("priest late-only death moves to the mass aura removal about 15s earlier with last hit before it", () => {
  const buf = log([
    ...burst(10, P, PN, 4),
    taken(9.9, P, PN, 900, "Real Death Hit"),
    taken(18, P, PN, 777, "Post Death Hit"),
    heal(20, P, PN, 300),
    died(25.03, P, PN, "0"),
  ], 30);
  const main = parseMain(buf);
  assert.equal(main.deaths.length, 1);
  assert.equal(main.deaths[0].player, PN);
  assert.equal(Math.round(main.deaths[0].t), 10);
  assert.equal(main.deaths[0].ability, "Real Death Hit");
  assert.ok(!JSON.stringify(main.deaths[0].recap).includes("Post Death Hit"));
  assert.equal(main.players.find((p) => p.name === PN).deaths, 1);
  assert.ok(main.players.find((p) => p.name === PN).healing >= 300);
  assert.equal(Math.round(parseDetail(buf, PN).deaths[0].t), 10);
  const timeline = parseTimeline(buf);
  const deaths = timeline.events.filter((e) => e[1] === "death");
  assert.equal(deaths.length, 1);
  assert.equal(Math.round(deaths[0][0]), 10);
  const events = parseEvents(buf);
  const evDeaths = events.events.filter((e) => e.type === "death");
  assert.equal(evDeaths.length, 1);
  assert.equal(Math.round(evDeaths[0].t), 10);
  // Death entry must remain in timestamp order among other entries.
  const deathIndex = events.events.findIndex((e) => e.type === "death");
  const afterHitIndex = events.events.findIndex((e) => e.type === "damage" && e.spell === "Post Death Hit");
  assert.ok(deathIndex !== -1 && afterHitIndex !== -1 && deathIndex < afterHitIndex);
});

test("Spirit of Redemption rule requires clear evidence", () => {
  // Not a priest: a 15s pair with a mass aura removal stays two deaths.
  const mage = parseMain(log([
    ...burst(10, M, MN),
    died(10, M, MN, "0"),
    died(25.02, M, MN, "0"),
  ], 30));
  assert.equal(mage.deaths.length, 2);
  // Priest with no mass aura burst at the first death: leave both lines.
  const noBurst = parseMain(log([
    died(10, P, PN, "0"),
    died(25.02, P, PN, "0"),
  ], 30));
  assert.equal(noBurst.deaths.length, 2);
  // Gap outside 14..16.5s: leave both lines.
  const shortGap = parseMain(log([
    ...burst(10, P, PN),
    died(10, P, PN, "0"),
    died(23.9, P, PN, "0"),
  ], 30));
  assert.equal(shortGap.deaths.length, 2);
  const longGap = parseMain(log([
    ...burst(10, P, PN),
    died(10, P, PN, "0"),
    died(26.6, P, PN, "0"),
  ], 30));
  assert.equal(longGap.deaths.length, 2);
  // Too few auras removed before a late-only line: leave the late line at its time.
  const fewAuras = parseMain(log([
    ...burst(10, P, PN, 2),
    died(25.02, P, PN, "0"),
  ], 30));
  assert.equal(fewAuras.deaths.length, 1);
  assert.equal(Math.round(fewAuras.deaths[0].t), 25);
});

test("priest resurrected between lines counts twice; late-only with resurrection stays at logged time", () => {
  const pairWithRes = parseMain(log([
    ...burst(10, P, PN),
    died(10, P, PN, "0"),
    resurrect(15, P, PN),
    damage(20, A, AN, 100),
    died(25.02, P, PN, "0"),
    damage(30, A, AN, 100),
    damage(35, P, PN, 100),
    ...burst(40, P, PN),
    died(40, P, PN, "0"),
  ], 45));
  assert.equal(pairWithRes.deaths.length, 3);
  assert.deepEqual(pairWithRes.deaths.map((d) => Math.round(d.t)), [10, 25, 40]);
  const lateWithRes = parseMain(log([
    ...burst(10, P, PN),
    resurrect(15, P, PN),
    died(25.02, P, PN, "0"),
  ], 30));
  assert.equal(lateWithRes.deaths.length, 1);
  assert.equal(Math.round(lateWithRes.deaths[0].t), 25);
});

test("priest late-only death marks world buff losses at the real death as death, not unknown", () => {
  const buf = Buffer.from([
    `${stamp(0)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18`,
    `${stamp(0)}  ZONE_CHANGE,48,"Test Instance",1`,
    `${stamp(0)}  ENCOUNTER_START,1,"Test Boss",1,5,48`,
    `${stamp(0)}  COMBATANT_INFO,${P},1,${STATS},1487,[],(0,0,0,0),[],[${P},22888,1],1,0,0,0`,
    damage(0.5, P, PN, 100),
    ...burst(10, P, PN),
    `${stamp(10.01)}  SPELL_AURA_REMOVED,${P},"${PN}",0x512,0x80000000,${P},"${PN}",0x512,0x80000000,22888,"Rallying Cry of the Dragonslayer",0x1,BUFF`,
    died(25.02, P, PN, "0"),
    `${stamp(30)}  ENCOUNTER_END,1,"Test Boss",1,5,1,30000`,
  ].join("\n") + "\n", "utf8");
  const gear = parseGear(buf);
  const priest = gear.players.find((p) => p.name === PN);
  assert.deepEqual(priest.worldBuffLosses, [{ id: 22888, t: 10.01, reason: "death" }]);
});

test("priest Spirit of Redemption pair marks world buff losses at the real death as death", () => {
  const buf = Buffer.from([
    `${stamp(0)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18`,
    `${stamp(0)}  ZONE_CHANGE,48,"Test Instance",1`,
    `${stamp(0)}  ENCOUNTER_START,1,"Test Boss",1,5,48`,
    `${stamp(0)}  COMBATANT_INFO,${P},1,${STATS},1487,[],(0,0,0,0),[],[${P},22888,1],1,0,0,0`,
    damage(0.5, P, PN, 100),
    ...burst(10, P, PN),
    `${stamp(10.01)}  SPELL_AURA_REMOVED,${P},"${PN}",0x512,0x80000000,${P},"${PN}",0x512,0x80000000,22888,"Rallying Cry of the Dragonslayer",0x1,BUFF`,
    died(10.02, P, PN, "0"),
    died(25.04, P, PN, "0"),
    `${stamp(30)}  ENCOUNTER_END,1,"Test Boss",1,5,1,30000`,
  ].join("\n") + "\n", "utf8");
  const main = parseMain(buf);
  assert.equal(main.deaths.length, 1);
  const gear = parseGear(buf);
  const priest = gear.players.find((p) => p.name === PN);
  assert.deepEqual(priest.worldBuffLosses, [{ id: 22888, t: 10.01, reason: "death" }]);
});
