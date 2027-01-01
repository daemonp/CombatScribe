// Live presence placeholder API: auth, strict validation, expiry, cap, two
// players, same-step upload attachment and the "before first boss" rule.
import test, { before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { startWorker } from "./server.mjs";
import {
  PRESENCE_BODY_MAX_BYTES,
  PRESENCE_EXPIRE_MS,
  PRESENCE_MAX_ACTIVE,
  PRESENCE_MAX_METADATA_BYTES,
  buildPresenceMeta,
  presenceIsActive,
  presenceMetadata,
  validatePresenceBody,
} from "../src/presence.ts";
import { metadataSize } from "../src/logmeta.ts";

function hit() { return crypto.randomBytes(16).toString("hex"); }
function sha256(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }
let ipN = 1;
function nextIp() { return `198.51.100.${(ipN++ % 240) + 5}`; }

function syntheticLog({ zone = "Invented Keep", boss = "Invented Boss", success = 1, dur = 60000, id = 1 } = {}) {
  const ts = "11/16/2026 20:00:00.000";
  return Buffer.from(
    `${ts}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${ts}  ZONE_CHANGE,1,"${zone}",1\n` +
      `${ts}  ENCOUNTER_START,${id},"${boss}",1,5,1\n` +
      `${ts}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
      `${ts}  ENCOUNTER_END,${id},"${boss}",1,5,${success},${dur}\n`,
    "utf8",
  );
}

function presenceBody(overrides = {}) {
  return {
    raid: hit(),
    map: 101,
    zone: "Invented Keep",
    visit: 1,
    state: "waiting",
    boss: "",
    encounter: 0,
    roster: [
      { name: "Thraxx", class: "warrior" },
      { name: "Mírelle", class: "priest" },
    ].map((e) => [e.name, e.class]),
    fightMs: 0,
    uploaded: false,
    ...overrides,
  };
}

async function putPresence(base, id, key, body, opts = {}) {
  const headers = { "Content-Type": "application/json", "CF-Connecting-IP": opts.ip || nextIp() };
  if (key !== null) headers["X-Edit-Key"] = key;
  if (opts.origin) headers.Origin = opts.origin;
  const res = await fetch(`${base}/api/presence/${id}`, {
    method: "PUT",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

async function deletePresence(base, id, key, opts = {}) {
  const headers = { "CF-Connecting-IP": opts.ip || nextIp() };
  if (key !== null) headers["X-Edit-Key"] = key;
  if (opts.origin) headers.Origin = opts.origin;
  const res = await fetch(`${base}/api/presence/${id}`, { method: "DELETE", headers });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

async function listSessions(base) {
  const res = await fetch(`${base}/api/sessions?fresh=${Date.now()}-${Math.random()}`, {
    headers: { "CF-Connecting-IP": nextIp() },
  });
  assert.equal(res.status, 200);
  return res.json();
}

async function putPull(base, raidId, n, log, key, opts = {}) {
  const raw = Buffer.isBuffer(log) ? log : Buffer.from(log);
  const gz = zlib.gzipSync(raw);
  const headers = {
    "Content-Type": "application/gzip",
    "CF-Connecting-IP": opts.ip || nextIp(),
    "X-Edit-Key": key,
    "X-Pull-Result": opts.result || "kill",
    "X-Pull-Duration-Ms": String(opts.duration ?? 60000),
    "X-Pull-End": "1",
    "X-Pull-Fingerprint": sha256(raw),
  };
  if (opts.presenceId) headers["X-Presence-Id"] = opts.presenceId;
  const res = await fetch(`${base}/api/raids/${raidId}/pulls/${n}`, { method: "PUT", headers, body: gz });
  const text = await res.text();
  return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

let server;
const created = new Map();
before(async () => {
  server = await startWorker();
});
afterEach(async () => {
  if (server) {
    for (const [id, key] of created) await deletePresence(server.base, id, key).catch(() => {});
  }
  created.clear();
});
after(async () => {
  if (server) await server.stop();
});

function remember(id, key) {
  created.set(id, key);
  return id;
}

test("presence: placeholder appears, is strictly validated, then turns into the report row in the same upload step", async () => {
  const id = hit();
  const raidId = hit();
  const key = hit();
  remember(id, key);
  const body = presenceBody({ raid: raidId });
  let r = await putPresence(server.base, id, key, body);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.presenceId, id);
  assert.ok(r.json.expiresAt > r.json.serverNow);

  let page = await listSessions(server.base);
  let ph = page.placeholders.find((p) => p.presenceId === id);
  assert.ok(ph, "placeholder listed");
  assert.equal(ph.zone, "Invented Keep");
  assert.equal(ph.mapId, 101);
  assert.equal(ph.state, "waiting");
  assert.equal(ph.boss, "");
  assert.equal(ph.startedAt, null);
  assert.deepEqual(ph.roster, [
    { name: "Mírelle", class: "priest" },
    { name: "Thraxx", class: "warrior" },
  ]);
  assert.equal("link" in ph, false, "placeholder has no report link");
  assert.equal("raidId" in ph, false, "placeholder has no report id");
  assert.ok(!page.sessions.some((s) => s.raidId === raidId), "no report exists yet");

  // Strangers cannot update or clear it.
  const otherKey = hit();
  assert.equal((await putPresence(server.base, id, otherKey, body)).status, 403);
  assert.equal((await putPresence(server.base, id, null, body)).status, 403);
  assert.equal((await deletePresence(server.base, id, otherKey)).status, 403);
  assert.equal((await deletePresence(server.base, id, null)).status, 403);
  assert.equal((await putPresence(server.base, id, key, body, { origin: "https://evil.example" })).status, 403);
  assert.equal((await putPresence(server.base, hit(), hit(), presenceBody({ uploaded: true }))).status, 403, "cannot claim uploaded before a report exists");
  assert.equal((await deletePresence(server.base, id, key, { origin: "https://evil.example" })).status, 403);

  // Forged / oversized / malformed bodies are rejected without changing it.
  const badBodies = [
    JSON.stringify({ ...body, extra: 1 }),
    JSON.stringify({ ...body, at: Date.now() }),
    JSON.stringify({ ...body, time: Date.now() }),
    JSON.stringify({ ...body, raid: "nope" }),
    JSON.stringify({ ...body, map: 0 }),
    JSON.stringify({ ...body, map: "101" }),
    JSON.stringify({ ...body, visit: 1.5 }),
    JSON.stringify({ ...body, state: "bogus" }),
    JSON.stringify({ ...body, state: "fighting", boss: "", encounter: 1 }),
    JSON.stringify({ ...body, boss: "Boss" }),
    JSON.stringify({ ...body, state: "waiting_next", encounter: 1 }),
    JSON.stringify({ ...body, fightMs: -1 }),
    JSON.stringify({ ...body, fightMs: 999999999 }),
    JSON.stringify({ ...body, uploaded: "false" }),
    JSON.stringify({ ...body, zone: "Bad\u0001Zone" }),
    JSON.stringify({ ...body, zone: "z".repeat(129) }),
    JSON.stringify({ ...body, roster: [["<img src=x onerror=alert(1)>", "mage"]] }),
    JSON.stringify({ ...body, roster: [["Alice", "necromancer"]] }),
    JSON.stringify({ ...body, roster: [["Alice", "mage"], ["Alice", "mage"]] }),
    JSON.stringify({ ...body, roster: [["Alice", "mage", "extra"]] }),
    "not json",
    "",
    "x".repeat(PRESENCE_BODY_MAX_BYTES + 1),
  ];
  for (const raw of badBodies) {
    const bad = await putPresence(server.base, id, key, raw);
    assert.ok(bad.status === 400 || bad.status === 413, `${raw.slice(0, 40)} -> ${bad.status}`);
  }
  page = await listSessions(server.base);
  ph = page.placeholders.find((p) => p.presenceId === id);
  assert.ok(ph, "placeholder unchanged by rejected writes");
  assert.equal(ph.state, "waiting");

  // Boss pulled: the placeholder shows fighting with a server-stamped start.
  r = await putPresence(server.base, id, key, presenceBody({
    raid: raidId,
    state: "fighting",
    boss: "Invented Boss",
    encounter: 77,
    fightMs: 0,
  }));
  assert.equal(r.status, 200, r.text);
  page = await listSessions(server.base);
  ph = page.placeholders.find((p) => p.presenceId === id);
  assert.equal(ph.state, "fighting");
  assert.equal(ph.boss, "Invented Boss");
  assert.ok(ph.startedAt > 0 && ph.startedAt <= r.json.serverNow);

  // Keepalive does not reset the fight timer even if it reports elapsed time.
  const firstStart = ph.startedAt;
  r = await putPresence(server.base, id, key, presenceBody({
    raid: raidId,
    state: "fighting",
    boss: "Invented Boss",
    encounter: 77,
    fightMs: 5000,
  }));
  assert.equal(r.status, 200);
  page = await listSessions(server.base);
  ph = page.placeholders.find((p) => p.presenceId === id);
  assert.equal(ph.startedAt, firstStart, "keepalive preserves the fight start");
  // A recreated presence (helper restart) restores elapsed time from fightMs.
  const restartId = hit();
  remember(restartId, key);
  r = await putPresence(server.base, restartId, key, presenceBody({
    raid: raidId,
    state: "fighting",
    boss: "Restarted Boss",
    encounter: 79,
    fightMs: 5000,
  }));
  assert.equal(r.status, 200);
  page = await listSessions(server.base);
  ph = page.placeholders.find((p) => p.presenceId === restartId);
  assert.equal(ph.startedAt, r.json.serverNow - 5000, "restarted helper restores elapsed time");
  assert.equal((await deletePresence(server.base, restartId, key)).status, 200);

  // First boss uploaded with the presence header: same-step switch.
  const up = await putPull(server.base, raidId, 1, syntheticLog({ boss: "Invented Boss" }), key, { presenceId: id });
  assert.equal(up.status, 201, up.text);
  page = await listSessions(server.base);
  assert.ok(!page.placeholders.some((p) => p.presenceId === id), "placeholder gone with the report");
  const session = page.sessions.find((s) => s.raidId === raidId);
  assert.ok(session, "report listed");
  assert.equal(session.presence.state, "fighting");
  assert.equal(session.presence.boss, "Invented Boss");
  assert.equal(session.presence.startedAt, firstStart);
  assert.equal(session.live, true);

  // Wipe / next boss: waiting_next stays on the report row, not a second row.
  r = await putPresence(server.base, id, key, presenceBody({ raid: raidId, state: "waiting_next", visit: 1 }));
  assert.equal(r.status, 200, r.text);
  page = await listSessions(server.base);
  assert.ok(!page.placeholders.some((p) => p.presenceId === id));
  assert.equal(page.sessions.find((s) => s.raidId === raidId).presence.state, "waiting_next");
  r = await putPresence(server.base, id, key, presenceBody({
    raid: raidId, state: "fighting", boss: "Second Boss", encounter: 78,
  }));
  assert.equal(r.status, 200);
  page = await listSessions(server.base);
  assert.ok(!page.placeholders.some((p) => p.presenceId === id), "no second row for later bosses");
  const second = page.sessions.find((s) => s.raidId === raidId);
  assert.equal(second.presence.state, "fighting");
  assert.equal(second.presence.boss, "Second Boss");

  // Normal stop clears at once.
  r = await deletePresence(server.base, id, key);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.cleared, true);
  page = await listSessions(server.base);
  assert.ok(!page.placeholders.some((p) => p.presenceId === id));
  assert.equal(page.sessions.find((s) => s.raidId === raidId).presence, undefined);
  // Idempotent clear.
  assert.equal((await deletePresence(server.base, id, key)).json.cleared, false);
});

test("presence: existing report keeps the placeholder and no fighting row until a boss of this visit uploads", async () => {
  const raidId = hit();
  const key = hit();
  const seed = await putPull(server.base, raidId, 1, syntheticLog({ boss: "Old Boss" }), key);
  assert.equal(seed.status, 201);
  const id = hit();
  remember(id, key);
  // A different key cannot claim a presence pointing at an existing report.
  const wrong = await putPresence(server.base, id, hit(), presenceBody({ raid: raidId }));
  assert.equal(wrong.status, 403);
  let r = await putPresence(server.base, id, key, presenceBody({
    raid: raidId,
    state: "fighting",
    boss: "New Visit Boss",
    encounter: 90,
  }));
  assert.equal(r.status, 200, r.text);
  let page = await listSessions(server.base);
  assert.ok(page.placeholders.some((p) => p.presenceId === id && p.boss === "New Visit Boss"));
  let row = page.sessions.find((s) => s.raidId === raidId);
  assert.equal(row.presence, undefined, "old report row is not marked fighting before the visit uploads");

  const up = await putPull(server.base, raidId, 2, syntheticLog({ boss: "New Visit Boss", id: 2 }), key, { presenceId: id });
  assert.equal(up.status, 201, up.text);
  page = await listSessions(server.base);
  assert.ok(!page.placeholders.some((p) => p.presenceId === id));
  row = page.sessions.find((s) => s.raidId === raidId);
  assert.equal(row.presence.state, "fighting");
  assert.equal(row.presence.boss, "New Visit Boss");
  assert.equal(row.live, true);
  await deletePresence(server.base, id, key);
});

test("presence: two players streaming at once and upload headers only attach the matching visit", async () => {
  const idA = hit();
  const idB = hit();
  const keyA = hit();
  const keyB = hit();
  const raidA = hit();
  const raidB = hit();
  remember(idA, keyA);
  remember(idB, keyB);
  assert.equal((await putPresence(server.base, idA, keyA, presenceBody({ raid: raidA, zone: "Dungeon A", map: 11 }))).status, 200);
  assert.equal((await putPresence(server.base, idB, keyB, presenceBody({ raid: raidB, zone: "Dungeon B", map: 22, state: "fighting", boss: "Boss B", encounter: 2 }))).status, 200);
  let page = await listSessions(server.base);
  let phs = page.placeholders.filter((p) => p.presenceId === idA || p.presenceId === idB);
  assert.equal(phs.length, 2);
  assert.equal(phs[0].zone, "Dungeon A", "stable alphabetical order");
  assert.equal(phs[1].zone, "Dungeon B");
  // Uploading B with A's presence id does not attach or clear A.
  assert.equal((await putPull(server.base, raidB, 1, syntheticLog({ boss: "Boss B" }), keyB, { presenceId: idA })).status, 201);
  page = await listSessions(server.base);
  assert.ok(page.placeholders.some((p) => p.presenceId === idA), "A still waiting");
  assert.equal(page.sessions.find((s) => s.raidId === raidB).presence, undefined);
  // Proper B header attaches B only.
  const upB = await putPull(server.base, raidB, 2, syntheticLog({ boss: "Boss B", id: 3 }), keyB, { presenceId: idB });
  assert.equal(upB.status, 201);
  page = await listSessions(server.base);
  assert.ok(page.placeholders.some((p) => p.presenceId === idA));
  assert.ok(!page.placeholders.some((p) => p.presenceId === idB));
  assert.equal(page.sessions.find((s) => s.raidId === raidB).presence.state, "fighting");
  assert.ok(!page.sessions.some((s) => s.raidId === raidA));
  await deletePresence(server.base, idA, keyA);
  await deletePresence(server.base, idB, keyB);
});

test("presence: expiry by timestamp and the simultaneous placeholder cap", async () => {
  const now = 1_800_000_000_000;
  const baseMeta = {
    presenceId: hit(),
    raid: hit(),
    mapId: 1,
    zone: "Z",
    visitId: 1,
    state: "waiting",
    boss: "",
    encounterId: 0,
    startedAt: 0,
    uploaded: false,
    at: now,
    editKeyHash: "a".repeat(64),
    roster: [],
  };
  assert.equal(presenceIsActive(baseMeta, now), true);
  assert.equal(presenceIsActive(baseMeta, now + PRESENCE_EXPIRE_MS), true);
  assert.equal(presenceIsActive(baseMeta, now + PRESENCE_EXPIRE_MS + 1), false);
  assert.equal(presenceIsActive(baseMeta, now - 5000), true);
  assert.equal(presenceIsActive(baseMeta, now - 5001), false);
  assert.equal(presenceIsActive({ ...baseMeta, at: 0 }, now), false);

  const ids = [];
  for (let i = 0; i < PRESENCE_MAX_ACTIVE; i++) {
    const id = hit();
    const key = hit();
    remember(id, key);
    const r = await putPresence(server.base, id, key, presenceBody({ map: 100 + i, zone: `Dungeon ${i}` }));
    assert.equal(r.status, 200, `create ${i}: ${r.text}`);
    ids.push([id, key]);
  }
  const overId = hit();
  const over = await putPresence(server.base, overId, hit(), presenceBody({ zone: "Over Cap" }));
  assert.equal(over.status, 403);
  assert.equal(over.json.error, "live placeholder limit reached");
  // Clearing one frees a slot.
  assert.equal((await deletePresence(server.base, ids[0][0], ids[0][1])).status, 200);
  const overKey = hit();
  remember(overId, overKey);
  assert.equal((await putPresence(server.base, overId, overKey, presenceBody({ zone: "Over Cap" }))).status, 200);
});

test("presence: HTML in zone and boss names is returned as plain data for textContent rendering", async () => {
  const id = hit();
  const key = hit();
  remember(id, key);
  const evilZone = `<img src=x onerror="window.__xss=1"> Keep`;
  const evilBoss = `<b onmouseover="window.__xss=2">Boss</b>`;
  const r = await putPresence(server.base, id, key, presenceBody({
    state: "fighting",
    zone: evilZone,
    boss: evilBoss,
    encounter: 1,
  }));
  assert.equal(r.status, 200, r.text);
  const page = await listSessions(server.base);
  const ph = page.placeholders.find((p) => p.presenceId === id);
  assert.equal(ph.zone, evilZone);
  assert.equal(ph.boss, evilBoss);
  await deletePresence(server.base, id, key);
});

test("presence: read-only mode refuses writes and keeps existing placeholders readable", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-presence-ro-"));
  const open = await startWorker({ stateDir });
  const id = hit();
  const key = hit();
  let closed = null;
  try {
    assert.equal((await putPresence(open.base, id, key, presenceBody())).status, 200);
  } finally {
    await open.stop();
  }
  try {
    closed = await startWorker({ stateDir, vars: { PUBLIC_UPLOADS: "false" } });
    const page = await listSessions(closed.base);
    assert.ok(page.placeholders.some((p) => p.presenceId === id), "existing placeholder stays readable");
    const put = await putPresence(closed.base, id, key, presenceBody({ zone: "Changed" }));
    assert.equal(put.status, 403);
    assert.equal(put.json.error, "public uploads are closed");
    const del = await deletePresence(closed.base, id, key);
    assert.equal(del.status, 403);
    assert.equal(del.json.error, "public uploads are closed");
  } finally {
    if (closed) await closed.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("presence validation rejects wrong shapes without touching storage", () => {
  assert.throws(() => validatePresenceBody(null));
  assert.throws(() => validatePresenceBody([]));
  assert.throws(() => validatePresenceBody(presenceBody({ raid: "bad" })));
  const ok = validatePresenceBody(presenceBody());
  assert.equal(ok.state, "waiting");
});

test("presence metadata fits 2048 bytes with largest non-Latin values by dropping roster entries", async () => {
  const zone = "龙".repeat(128); // 384 UTF-8 bytes, 128 code points, max allowed
  const boss = "한".repeat(128); // 384 UTF-8 bytes, 128 code points
  const names = [];
  for (let i = 0; i < 40; i++) {
    const base = String.fromCodePoint(0x4e00 + i);
    // 18 CJK chars = 54 bytes, valid unique Unicode letter name under 64 bytes
    names.push(`${base}${"文".repeat(17)}`);
  }
  const classes = ["warrior", "paladin", "hunter", "rogue", "priest", "shaman", "mage", "warlock", "druid"];
  const roster = names.map((name, i) => [name, classes[i % classes.length]]);
  const raidId = hit();
  const key = hit();
  const id = hit();
  remember(id, key);
  const input = validatePresenceBody(presenceBody({
    raid: raidId,
    zone,
    state: "fighting",
    boss,
    encounter: 999,
    roster,
  }));
  const meta = buildPresenceMeta(id, input, null, "a".repeat(64), Date.now());
  const storedMeta = presenceMetadata(meta);
  assert.ok(metadataSize(storedMeta) <= PRESENCE_MAX_METADATA_BYTES, `metadata ${metadataSize(storedMeta)} > 2048`);
  assert.equal(storedMeta.zone, zone, "zone text kept");
  assert.equal(storedMeta.boss, boss, "boss text kept");
  const keptRoster = JSON.parse(storedMeta.r);
  assert.ok(keptRoster.length > 0 && keptRoster.length < 40, `roster trimmed to ${keptRoster.length}`);
  assert.ok(!storedMeta.r.includes("\ufffd"), "no replacement chars");
  // Through the API, largest allowed text + a large roster stores and lists without 503.
  const r = await putPresence(server.base, id, key, {
    raid: raidId,
    map: 101,
    zone,
    visit: 1,
    state: "fighting",
    boss,
    encounter: 999,
    roster: roster.slice(0, 24),
    fightMs: 0,
    uploaded: false,
  });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  const page = await listSessions(server.base);
  const ph = page.placeholders.find((p) => p.presenceId === id);
  assert.ok(ph);
  assert.equal(ph.zone, zone);
  assert.equal(ph.boss, boss);
  assert.ok(ph.roster.length > 0 && ph.roster.length < 24);
  await deletePresence(server.base, id, key);
});

test("presence uploaded to one report cannot be retargeted by PUT without an upload to the other", async () => {
  const key = hit();
  const raidA = hit();
  const raidB = hit();
  assert.equal((await putPull(server.base, raidA, 1, syntheticLog({ boss: "Boss A" }), key)).status, 201);
  assert.equal((await putPull(server.base, raidB, 1, syntheticLog({ boss: "Boss B" }), key)).status, 201);
  const id = hit();
  remember(id, key);
  assert.equal((await putPresence(server.base, id, key, presenceBody({ raid: raidA }))).status, 200);
  assert.equal((await putPull(server.base, raidA, 2, syntheticLog({ boss: "Boss A2", id: 2 }), key, { presenceId: id })).status, 201);
  let page = await listSessions(server.base);
  assert.equal(page.sessions.find((s) => s.raidId === raidA).presence.state, "waiting");
  const retarget = await putPresence(server.base, id, key, presenceBody({ raid: raidB, state: "waiting_next" }));
  assert.equal(retarget.status, 403);
  assert.equal(retarget.json.error, "forbidden");
  page = await listSessions(server.base);
  assert.ok(page.sessions.find((s) => s.raidId === raidB).presence === undefined, "B not attached");
  assert.ok(page.placeholders.every((p) => p.presenceId !== id), "not turned into a placeholder for B");
  // An upload to B with the presence headers is allowed to move it.
  const moved = await putPull(server.base, raidB, 2, syntheticLog({ boss: "Boss B2", id: 2 }), key, { presenceId: id, presenceKey: key });
  assert.equal(moved.status, 201);
  page = await listSessions(server.base);
  assert.ok(page.sessions.find((s) => s.raidId === raidB).presence);
  assert.ok(page.sessions.find((s) => s.raidId === raidA).presence === undefined);
  await deletePresence(server.base, id, key);
});

test("presence: an unattached placeholder hides the older report's live badge", async () => {
  const key = hit();
  const raidId = hit();
  assert.equal((await putPull(server.base, raidId, 1, syntheticLog({ boss: "Old Live" }), key)).status, 201);
  const hb = await fetch(`${server.base}/api/raids/${raidId}/heartbeat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": nextIp(), "X-Edit-Key": key },
    body: JSON.stringify({ state: "live" }),
  });
  assert.equal(hb.status, 200);
  let page = await listSessions(server.base);
  let row = page.sessions.find((s) => s.raidId === raidId);
  assert.equal(row.live, true, "heartbeat makes old report live");
  const id = hit();
  remember(id, key);
  assert.equal((await putPresence(server.base, id, key, presenceBody({
    raid: raidId, state: "fighting", boss: "New Visit Boss", encounter: 1,
  }))).status, 200);
  page = await listSessions(server.base);
  row = page.sessions.find((s) => s.raidId === raidId);
  assert.ok(page.placeholders.some((p) => p.presenceId === id), "placeholder visible");
  assert.equal(row.live, false, "old report not also live");
  assert.equal(row.liveBlocked, true);
  assert.equal(row.presence, undefined);
  // After upload the placeholder attaches and the row is live again.
  assert.equal((await putPull(server.base, raidId, 2, syntheticLog({ boss: "New Visit Boss", id: 2 }), key, { presenceId: id, presenceKey: key })).status, 201);
  page = await listSessions(server.base);
  row = page.sessions.find((s) => s.raidId === raidId);
  assert.equal(row.live, true);
  assert.equal(row.presence.boss, "New Visit Boss");
  assert.equal(row.liveBlocked, undefined);
  await deletePresence(server.base, id, key);
});
