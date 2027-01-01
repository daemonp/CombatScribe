// Heartbeat endpoint, live calculation, roster validation and roster union.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { startWorker } from "./server.mjs";
import { heartbeatIsLive, HEARTBEAT_LIVE_MS } from "../src/sessions.ts";
import {
  ROSTER_MAX_PLAYERS,
  encodeRosterHeader,
  normalizeRosterEntries,
  parseRosterHeader,
  parseRosterMetadata,
  rosterMetadataValue,
} from "../src/roster.ts";

function gz(buf) { return zlib.gzipSync(buf); }
function hit() { return crypto.randomBytes(16).toString("hex"); }
function sha256(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }

function syntheticLog({ zone = "Heartbeat Zone", boss = "Heartbeat Boss", start = "11/16/2026 20:00:00.000", dur = 60000, success = 1, id = 100 } = {}) {
  return Buffer.from(
    `${start}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${start}  ZONE_CHANGE,1,"${zone}",1\n` +
      `${start}  ENCOUNTER_START,${id},"${boss}",1,5,1\n` +
      `${start}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
      `${start}  ENCOUNTER_END,${id},"${boss}",1,5,${success},${dur}\n`,
    "utf8",
  );
}

let ipCounter = 1;
function nextIp() { return `198.51.100.${(ipCounter++ % 250) + 1}`; }

async function putPull(base, raidId, n, log, key, rosterHeader, opts = {}) {
  const raw = Buffer.isBuffer(log) ? log : Buffer.from(log);
  const headers = {
    "Content-Type": "application/gzip",
    "CF-Connecting-IP": opts.ip || nextIp(),
    "X-Edit-Key": key,
    "X-Pull-Result": opts.result || "kill",
    "X-Pull-Duration-Ms": String(opts.duration ?? 60000),
    "X-Pull-End": "1",
    "X-Pull-Fingerprint": sha256(raw),
  };
  if (rosterHeader !== undefined && rosterHeader !== null) headers["X-Pull-Roster"] = rosterHeader;
  if (opts.headers) Object.assign(headers, opts.headers);
  const res = await fetch(`${base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers,
    body: gz(raw),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

async function heartbeat(base, raidId, key, body, extraHeaders = {}) {
  const headers = { "Content-Type": "application/json", ...extraHeaders };
  if (key !== null) headers["X-Edit-Key"] = key;
  const res = await fetch(`${base}/api/raids/${raidId}/heartbeat`, {
    method: "POST",
    headers,
    body,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json, headers: res.headers };
}

async function getJson(base, p) {
  const res = await fetch(base + p);
  return { status: res.status, json: await res.json() };
}

let server;
let closedServer;
const cleanup = [];
after(async () => {
  if (server) await server.stop();
  if (closedServer) await closedServer.stop();
  for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true });
});

test("heartbeat: claim required, edit key checked, client time rejected, server clock stored", async () => {
  server = await startWorker();
  const raidId = hit();
  const key = hit();
  const log = syntheticLog();

  // Unclaimed raid cannot heartbeat and is still claimable afterwards.
  let r = await heartbeat(server.base, raidId, key, JSON.stringify({ state: "live" }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, "forbidden");
  assert.deepEqual((await getJson(server.base, `/api/raids/${raidId}`)).json.pulls, []);
  let sessions = await getJson(server.base, "/api/sessions");
  assert.ok(!sessions.json.sessions.some((s) => s.raidId === raidId));

  // First pull claims the raid.
  const up = await putPull(server.base, raidId, 1, log, key);
  assert.equal(up.status, 201, up.text);

  // Missing and wrong keys are refused.
  r = await heartbeat(server.base, raidId, null, JSON.stringify({ state: "live" }));
  assert.equal(r.status, 403);
  r = await heartbeat(server.base, raidId, hit(), JSON.stringify({ state: "live" }));
  assert.equal(r.status, 403);

  // Strict tiny body: malformed JSON, extra fields (including client time), wrong state, oversized.
  for (const body of [
    "",
    "not json",
    "[]",
    JSON.stringify({ state: "bogus" }),
    JSON.stringify({ state: "live", at: 1 }),
    JSON.stringify({ state: "live", time: Date.now() }),
    JSON.stringify({ state: "live", extra: "x" }),
    "x".repeat(65),
  ]) {
    r = await heartbeat(server.base, raidId, key, body);
    assert.ok(r.status === 400 || r.status === 413, `${body.slice(0, 30)} -> ${r.status}`);
  }
  // None of those wrote a heartbeat.
  sessions = await getJson(server.base, "/api/sessions");
  let found = sessions.json.sessions.find((s) => s.raidId === raidId);
  assert.ok(found);
  assert.equal(found.heartbeatAt, null);
  assert.equal(found.live, false);

  const before = Date.now();
  r = await heartbeat(server.base, raidId, key, JSON.stringify({ state: "live" }));
  assert.equal(r.status, 200, r.text);
  const after = Date.now();
  assert.equal(r.json.state, "live");
  assert.ok(r.json.serverNow >= before - 50 && r.json.serverNow <= after + 50);
  const listBefore = Date.now();
  sessions = await getJson(server.base, "/api/sessions");
  const listAfter = Date.now();
  found = sessions.json.sessions.find((s) => s.raidId === raidId);
  assert.ok(found.heartbeatAt >= before && found.heartbeatAt <= after, "server clock stored");
  assert.equal(found.heartbeatEnded, false);
  assert.equal(found.live, true);
  assert.ok(sessions.json.now >= listBefore && sessions.json.now <= listAfter);
  assert.ok(found.lastBossEndMs > found.startMs);

  // Ended flips live off while keeping the timestamp.
  r = await heartbeat(server.base, raidId, key, JSON.stringify({ state: "ended" }));
  assert.equal(r.status, 200);
  sessions = await getJson(server.base, "/api/sessions");
  found = sessions.json.sessions.find((s) => s.raidId === raidId);
  assert.equal(found.heartbeatEnded, true);
  assert.equal(found.live, false);
  assert.equal(found.heartbeatAt, r.json.serverNow);

  // Cross-origin heartbeat refused.
  r = await heartbeat(server.base, raidId, key, JSON.stringify({ state: "live" }), { Origin: "https://evil.example" });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /cross-origin/);
});

test("live expiry boundaries use server time", () => {
  const now = 1_800_000_000_000;
  assert.equal(heartbeatIsLive(now, false, now), true);
  assert.equal(heartbeatIsLive(now - HEARTBEAT_LIVE_MS, false, now), true);
  assert.equal(heartbeatIsLive(now - HEARTBEAT_LIVE_MS - 1, false, now), false);
  assert.equal(heartbeatIsLive(now, true, now), false);
  assert.equal(heartbeatIsLive(0, false, now), false);
  // A wildly wrong viewer clock does not affect the calculation.
  assert.equal(heartbeatIsLive(now - 60_000, false, now), true);
});

test("heartbeat refused in read-only mode and does not alter sessions", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-hb-ro-"));
  cleanup.push(stateDir);
  let open = await startWorker({ stateDir });
  const raidId = hit();
  const key = hit();
  try {
    assert.equal((await putPull(open.base, raidId, 1, syntheticLog(), key)).status, 201);
    assert.equal((await heartbeat(open.base, raidId, key, JSON.stringify({ state: "live" }))).status, 200);
  } finally {
    await open.stop();
  }
  closedServer = await startWorker({ stateDir, vars: { PUBLIC_UPLOADS: "false" } });
  const closed = await heartbeat(closedServer.base, raidId, key, JSON.stringify({ state: "live" }));
  assert.equal(closed.status, 403);
  assert.equal(closed.json.error, "public uploads are closed");
  const list = await getJson(closedServer.base, "/api/sessions");
  const found = list.json.sessions.find((s) => s.raidId === raidId);
  assert.ok(found, "existing session stays listed");
  assert.equal(found.live, true, "existing heartbeat remains readable");
  await closedServer.stop();
  closedServer = null;
});

test("roster validation drops HTML, bad classes, duplicates and over-cap entries; accents pass", () => {
  const input = [];
  input.push(["Thraxx", "WARRIOR"]);
  input.push(["<img src=x onerror=alert(1)>", "mage"]);
  input.push(["Mírelle", "priest"]);
  input.push(["Bad", "necromancer"]);
  input.push(["Thraxx", "mage"]);
  input.push([" bad-leading-space", "rogue"]);
  input.push(["Kael'thar", "hunter"]);
  input.push(["VeryLong" + "x".repeat(40), "druid"]);
  for (let i = 0; i < 60; i++) input.push([`Player${i}`, "warrior"]);
  const norm = normalizeRosterEntries(input);
  assert.equal(norm.length, ROSTER_MAX_PLAYERS);
  assert.deepEqual(norm.slice(0, 4), [
    { name: "Kael'thar", class: "hunter" },
    { name: "Mírelle", class: "priest" },
    { name: "Player0", class: "warrior" },
    { name: "Player1", class: "warrior" },
  ]);
  const classes = norm.map((e) => e.class);
  assert.deepEqual(classes, classes.slice().sort(), "roster sorted by class");
  // Same-class players are sorted by name, and a stable sort does not depend
  // on the order the uploader sent them.
  const shuffled = normalizeRosterEntries([["Zed", "mage"], ["Bob", "druid"], ["Amy", "priest"], ["Amy", "mage"]]);
  assert.deepEqual(shuffled, [
    { name: "Bob", class: "druid" },
    { name: "Zed", class: "mage" },
    { name: "Amy", class: "priest" },
  ]);
  const reordered = normalizeRosterEntries([["Amy", "priest"], ["Zed", "mage"], ["Bob", "druid"], ["Amy", "mage"]]);
  assert.deepEqual(reordered, shuffled);
  assert.ok(!norm.some((e) => e.name.includes("<") || e.class === "necromancer"));
  // Malformed headers/metadata never throw.
  assert.deepEqual(parseRosterHeader(null), []);
  assert.deepEqual(parseRosterHeader("%E0%A4%A"), []);
  assert.deepEqual(parseRosterHeader("not-json"), []);
  assert.deepEqual(parseRosterHeader("123"), []);
  assert.deepEqual(parseRosterMetadata("not-json"), []);
  assert.deepEqual(parseRosterMetadata(42), []);
  const encoded = encodeRosterHeader(norm.slice(0, 3));
  assert.deepEqual(parseRosterHeader(encoded), norm.slice(0, 3));
  const meta = rosterMetadataValue(norm);
  assert.ok(Buffer.byteLength(meta, "utf8") <= 3000);
  assert.deepEqual(parseRosterMetadata(meta).length, ROSTER_MAX_PLAYERS);
});

test("roster uploads: malformed header never blocks, union across fights, old records have none", async () => {
  if (!server) server = await startWorker();
  const zone = "Roster Zone";
  const start = "11/16/2026 20:00:00.000";
  const start2 = "11/16/2026 20:05:00.000";
  const raidId = hit();
  const key = hit();
  const roster1 = encodeRosterHeader([
    { name: "Thraxx", class: "warrior" },
    { name: "Mírelle", class: "priest" },
    { name: "<script>alert(1)</script>", class: "mage" },
  ]);
  let r = await putPull(server.base, raidId, 1, syntheticLog({ zone, boss: "Boss A", start }), key, roster1);
  assert.equal(r.status, 201, r.text);
  const roster2 = encodeRosterHeader([
    { name: "Mírelle", class: "priest" },
    { name: "Kael'thar", class: "hunter" },
  ]);
  r = await putPull(server.base, raidId, 2, syntheticLog({ zone, boss: "Boss B", start: start2 }), key, roster2);
  assert.equal(r.status, 201, r.text);
  // Malformed header still stores the fight, with no roster added.
  const malformedRaid = hit();
  r = await putPull(server.base, malformedRaid, 1, syntheticLog({ zone: "Malformed Zone", boss: "Boss M" }), hit(), "%E0%A4%A");
  assert.equal(r.status, 201, r.text);
  const malformedPulls = (await getJson(server.base, `/api/raids/${malformedRaid}`)).json.pulls;
  assert.deepEqual(malformedPulls[0].roster, []);

  const pulls = (await getJson(server.base, `/api/raids/${raidId}`)).json.pulls;
  assert.deepEqual(pulls[0].roster, [
    { name: "Mírelle", class: "priest" },
    { name: "Thraxx", class: "warrior" },
  ]);
  assert.deepEqual(pulls[1].roster, [
    { name: "Kael'thar", class: "hunter" },
    { name: "Mírelle", class: "priest" },
  ]);
  const sessions = await getJson(server.base, "/api/sessions");
  const found = sessions.json.sessions.find((s) => s.raidId === raidId);
  assert.deepEqual(found.roster, [
    { name: "Kael'thar", class: "hunter" },
    { name: "Mírelle", class: "priest" },
    { name: "Thraxx", class: "warrior" },
  ]);
  assert.deepEqual(found.bossResults, [
    { name: "Boss A", kills: 1, wipes: 0 },
    { name: "Boss B", kills: 1, wipes: 0 },
  ]);
  const malformedSession = sessions.json.sessions.find((s) => s.raidId === malformedRaid);
  assert.deepEqual(malformedSession.roster, []);
});
test("HTTP list cache: hit within window, fresh bypass, upload and heartbeat invalidate", async () => {
  if (!server) server = await startWorker();
  const raidId = hit();
  const key = hit();
  const start = "11/16/2026 20:00:00.000";
  const up = await putPull(server.base, raidId, 1, syntheticLog({ zone: "Cache Zone", boss: "Cache Boss", start }), key);
  assert.equal(up.status, 201, up.text);

  let r = await fetch(`${server.base}/api/sessions`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-cache"), "MISS");
  assert.equal(r.headers.get("cache-control"), "public, max-age=0, s-maxage=15");
  assert.equal(r.headers.get("cache-tag"), "sessions");
  await r.text();
  r = await fetch(`${server.base}/api/sessions`);
  assert.equal(r.headers.get("x-cache"), "HIT");
  assert.equal(r.headers.get("cache-control"), "public, max-age=0, s-maxage=15");
  let body = await r.json();
  assert.equal(body.sessions.find((s) => s.raidId === raidId).kills, 1);

  // Fresh bypass skips both reading and writing the shared cache.
  r = await fetch(`${server.base}/api/sessions?fresh=123`);
  assert.equal(r.headers.get("x-cache"), null);
  assert.equal(r.headers.get("cache-control"), "no-store");
  await r.text();

  // Paged/cursor queries bypass the shared entry so uploads never leave a
  // stale query-specific response behind.
  r = await fetch(`${server.base}/api/sessions?limit=20`);
  assert.equal(r.headers.get("x-cache"), null);
  assert.equal(r.headers.get("cache-control"), "no-store");
  body = await r.json();
  assert.equal(body.sessions.find((s) => s.raidId === raidId).kills, 1);

  // Raid list has its own cache entry and includes roster/live state.
  r = await fetch(`${server.base}/api/raids/${raidId}`);
  assert.equal(r.headers.get("x-cache"), "MISS");
  assert.equal(r.headers.get("cache-tag"), `sessions,raid-${raidId}`);
  await r.text();
  r = await fetch(`${server.base}/api/raids/${raidId}`);
  assert.equal(r.headers.get("x-cache"), "HIT");
  body = await r.json();
  assert.equal(body.pulls.length, 1);
  assert.equal(body.live, false);
  assert.equal(body.heartbeatAt, null);

  // Heartbeat invalidates both list entries so live status appears at once.
  let hb = await heartbeat(server.base, raidId, key, JSON.stringify({ state: "live" }));
  assert.equal(hb.status, 200, hb.text);
  r = await fetch(`${server.base}/api/sessions`);
  assert.equal(r.headers.get("x-cache"), "MISS");
  body = await r.json();
  assert.equal(body.sessions.find((s) => s.raidId === raidId).live, true);
  r = await fetch(`${server.base}/api/raids/${raidId}`);
  assert.equal(r.headers.get("x-cache"), "MISS");
  body = await r.json();
  assert.equal(body.live, true);
  assert.equal(body.pulls.length, 1);

  // A new pull invalidates the cached list so viewers see it immediately.
  const up2 = await putPull(server.base, raidId, 2, syntheticLog({ zone: "Cache Zone", boss: "Cache Boss", start: "11/16/2026 20:05:00.000" }), key, encodeRosterHeader([
    { name: "Zed", class: "warrior" },
    { name: "Amy", class: "mage" },
  ]));
  assert.equal(up2.status, 201, up2.text);
  r = await fetch(`${server.base}/api/raids/${raidId}`);
  assert.equal(r.headers.get("x-cache"), "MISS");
  body = await r.json();
  assert.equal(body.pulls.length, 2);
  assert.deepEqual(body.pulls[1].roster, [
    { name: "Amy", class: "mage" },
    { name: "Zed", class: "warrior" },
  ]);
  r = await fetch(`${server.base}/api/sessions`);
  assert.equal(r.headers.get("x-cache"), "MISS");
  body = await r.json();
  assert.equal(body.sessions.find((s) => s.raidId === raidId).kills, 2);
});
