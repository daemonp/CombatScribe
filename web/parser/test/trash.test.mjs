import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const parserDir = path.resolve(here, "..");
const testdata = path.join(parserDir, "testdata");
const wasmPath = process.env.PARSER_WASM_PATH || path.join(parserDir, "out", "scribe_parser.wasm");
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
function parseMain(buf) {
  const e = inst();
  const h = feed(e, buf);
  try {
    return callOut(e, (p, c) => e.scribe_stream_finish(h, p, c)).json;
  } finally {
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

function ci(sec, guid, spec) {
  return `${stamp(sec)}  COMBATANT_INFO,${guid},1,${STATS},${spec},[],(0,0,0,0),[],[],1,0,0,0`;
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
function trashLog(lines) {
  return Buffer.from([
    `${stamp(0)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18`,
    `${stamp(0)}  ZONE_CHANGE,48,"Test Instance",1`,
    ci(0, A, 1482),
    ci(0, P, 1487),
    ci(0, M, 1482),
    ...lines,
  ].join("\n") + "\n", "utf8");
}

test("trash stretches parse without encounter lines: one stretch, no invented boss or result", () => {
  const raw = fs.readFileSync(path.join(testdata, "context_prefix_pull.txt"), "utf8");
  const stripped = raw.split("\n").filter((l) => !l.includes("ENCOUNTER_START") && !l.includes("ENCOUNTER_END")).join("\n");
  const buf = Buffer.from(stripped, "utf8");
  const main = parseMain(buf);
  assert.equal(main.encounter.name, null);
  assert.equal(main.encounter.boss, false);
  assert.equal(main.encounter.kill, false);
  assert.equal(main.encounter.zone, "sepulcher of the ashen vow");
  assert.ok(Math.abs(main.encounter.duration - 56.9) < 0.2, `duration ${main.encounter.duration}`);
  assert.equal(main.petOwners.Sharptooth, "Kael'thar");
  const playerDamage = main.players.reduce((a, p) => a + p.damage, 0);
  const timelineDamage = main.timeline.buckets.reduce((a, b) => a + b[1], 0);
  assert.equal(timelineDamage, playerDamage);
  assert.ok(main.deaths.some((d) => d.player === "Mírelle"));
  const detail = parseDetail(buf, "Thraxx");
  assert.ok(detail && detail.player);
  const timeline = parseTimeline(buf);
  assert.ok(Math.abs(timeline.duration - main.encounter.duration) < 0.2);
  assert.ok(timeline.buckets.reduce((a, b) => a + b[1], 0) === timelineDamage);
});

test("trash fighting time counts gaps up to 15s and drops gaps over 15s", () => {
  const buf = trashLog([
    damage(1, A, AN, 100),
    damage(11, A, AN, 200), // 10s gap stays fighting time
    damage(31, A, AN, 300), // 20s gap dropped
    damage(36, A, AN, 400), // 5s gap stays
  ]);
  const main = parseMain(buf);
  assert.equal(main.encounter.name, null);
  assert.equal(main.encounter.boss, false);
  assert.equal(main.encounter.kill, false);
  assert.ok(Math.abs((main.encounter.end - main.encounter.start) - 35) < 0.01);
  assert.ok(Math.abs(main.encounter.duration - 15) < 0.01, `duration ${main.encounter.duration}`);
  const timelineDamage = main.timeline.buckets.reduce((a, b) => a + b[1], 0);
  assert.ok(timelineDamage > 0);
  assert.equal(timelineDamage, main.players.find((p) => p.name === AN).damage);
  assert.equal(main.timeline.buckets.length, 16);
  const bySec = new Map(main.timeline.buckets.map((b) => [b[0], b[1]]));
  assert.ok(bySec.get(0) > 0, "first combat event at compressed 0");
  assert.ok(bySec.get(10) > bySec.get(0), "10s gap stays on the fighting axis");
  assert.ok(bySec.get(15) > 0, "event after the 20s gap lands at compressed 15");
  assert.equal(bySec.get(11), 0);
});

test("trash keeps feign death, real deaths and Spirit of Redemption handling", () => {
  const buf = trashLog([
    damage(0.5, A, AN, 100),
    damage(0.5, P, PN, 100),
    damage(0.5, M, MN, 100),
    died(5, A, AN, "1"), // feign
    taken(9, A, AN, 900, "Real Hit"),
    died(10, A, AN, "0"),
    ...burst(9.97, P, PN),
    taken(9.995, P, PN, 900, "Last Hit"),
    died(10, P, PN, "0"),
    heal(14, P, PN, 500),
    taken(18, P, PN, 777, "After Death Hit"),
    died(25.02, P, PN, "0"),
    damage(30, A, AN, 100),
  ]);
  const main = parseMain(buf);
  const byPlayer = new Map(main.deaths.map((d) => [d.player, d]));
  assert.equal(main.deaths.length, 2, JSON.stringify(main.deaths));
  assert.equal(Math.round(byPlayer.get(AN).t), 10);
  assert.equal(Math.round(byPlayer.get(PN).t), 10);
  assert.equal(main.deaths.filter((d) => d.player === MN).length, 0);
  assert.equal(main.players.find((p) => p.name === AN).deaths, 1);
  assert.equal(main.players.find((p) => p.name === PN).deaths, 1);
  assert.ok(main.players.find((p) => p.name === PN).healing >= 500);
  const timeline = parseTimeline(buf);
  assert.equal(timeline.events.filter((e) => e[1] === "death").length, 2);
});
