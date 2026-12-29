// Precomputed raid summary storage: metadata size, ops, races, legacy
// fallback/backfill, self-heal, live separation and ?fresh rate limiting.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import {
  MAX_READ_BACKFILLS,
  SUMMARY_META_KEY,
  SUMMARY_REVALIDATE_MS,
  SUMMARY_OBJECT_MAX_BYTES,
  anchorKeyFor,
  listSessions,
  putAnchorIfAbsent,
  putHeartbeat,
  putLiveHeartbeat,
  putRoster,
  refreshRaidSummary,
} from "../src/sessions.ts";
import { pullMetadata } from "../src/logmeta.ts";
import { encodeRosterHeader, rosterMetadataValue } from "../src/roster.ts";
import { startWorker, summaryHeadersFor } from "./server.mjs";

class FakeR2 {
  constructor() {
    this.store = new Map();
    this.ops = [];
    this.seq = 0;
    this.failPutOnce = null;
  }
  resetOps() { this.ops = []; }
  async put(key, value, opts = {}) {
    this.ops.push({ op: "put", key });
    if (this.failPutOnce && this.failPutOnce(key)) return null;
    const existing = this.store.get(key);
    const cond = opts.onlyIf;
    if (cond instanceof Headers && cond.get("If-None-Match") === "*" && existing) return null;
    if (cond && typeof cond === "object" && "etagMatches" in cond && existing && existing.etag !== cond.etagMatches) return null;
    if (cond && typeof cond === "object" && "etagMatches" in cond && !existing) return null;
    let body;
    if (typeof value === "string") body = Uint8Array.from(Buffer.from(value, "utf8"));
    else if (value instanceof Uint8Array) body = Uint8Array.from(value);
    else body = new Uint8Array(await new Response(value).arrayBuffer());
    const obj = {
      key, body, etag: "e" + String(++this.seq),
      customMetadata: opts.customMetadata ? { ...opts.customMetadata } : {},
      uploaded: new Date(), size: body.length,
    };
    this.store.set(key, obj);
    return this.wrap(obj);
  }
  wrap(o) {
    return {
      key: o.key, size: o.size, etag: o.etag, httpEtag: `"${o.etag}"`, uploaded: o.uploaded,
      customMetadata: { ...o.customMetadata },
      text: async () => Buffer.from(o.body).toString("utf8"),
      arrayBuffer: async () => o.body.slice().buffer,
    };
  }
  async get(key) { this.ops.push({ op: "get", key }); const o = this.store.get(key); return o ? this.wrap(o) : null; }
  async head(key) { this.ops.push({ op: "head", key }); const o = this.store.get(key); return o ? this.wrap(o) : null; }
  async delete(key) { this.ops.push({ op: "delete", key }); this.store.delete(key); }
  async list(opts = {}) {
    this.ops.push({ op: "list", prefix: opts.prefix ?? "" });
    const prefix = opts.prefix ?? "";
    const after = typeof opts.startAfter === "string" ? opts.startAfter : "";
    const keys = [...this.store.keys()]
      .filter((k) => k.startsWith(prefix) && (after === "" || k > after))
      .sort();
    const start = opts.cursor ? Number(opts.cursor) : 0;
    const limit = opts.limit ?? 1000;
    const slice = keys.slice(start, start + limit);
    const includeMeta = Array.isArray(opts.include) && opts.include.includes("customMetadata");
    const objects = slice.map((k) => {
      const wrapped = this.wrap(this.store.get(k));
      if (!includeMeta) delete wrapped.customMetadata;
      return wrapped;
    });
    const next = start + slice.length;
    const truncated = next < keys.length;
    return { objects, truncated, cursor: truncated ? String(next) : undefined };
  }
}

const CLASSES = ["warrior", "paladin", "hunter", "rogue", "priest", "shaman", "mage", "warlock", "druid"];
function roster(count = 40, prefix = "Player") {
  const out = [];
  for (let i = 0; i < count; i++) out.push({ name: `${prefix}${String(i + 1).padStart(2, "0")}LongName`, class: CLASSES[i % CLASSES.length] });
  return out;
}
function pullSummary({ zone = "Summary Zone", boss = "Boss", result = "kill", startMs, durationMs = 60000 } = {}) {
  return {
    zone, boss, result,
    startMs, durationMs,
    hasStart: true, hasEnd: true, validEncounter: true, summaryComplete: true,
  };
}
async function seedRaid(bucket, raidId, {
  pulls,
  startBase = Date.UTC(2026, 11, 1, 20, 0, 0),
  makeSummary = true,
  rosterSize = 40,
  summaryNow = Date.now(),
  bossName = (n) => `Boss ${n}`,
  bossCount = 5,
  rosterName = (n) => `R${String(n).padStart(2, "0")}P`,
} = {}) {
  const pullCount = pulls ?? 20;
  const anchor = { raidId, startMs: startBase, zone: "Summary Zone", fingerprint: "a".repeat(64) };
  const { key } = await putAnchorIfAbsent(bucket, anchor);
  for (let n = 1; n <= pullCount; n++) {
    const s = pullSummary({ boss: bossName(((n - 1) % bossCount) + 1), result: n % 2 === 0 ? "wipe" : "kill", startMs: startBase + (n - 1) * 120000 });
    await bucket.put(`raids/${raidId}/pulls/${String(n).padStart(3, "0")}.txt.gz`, new Uint8Array([n]), {
      customMetadata: pullMetadata(s, "b".repeat(64)),
    });
    if (rosterSize > 0) await putRoster(bucket, raidId, n, rosterMetadataValue(roster(rosterSize, rosterName(n))));
  }
  if (makeSummary) assert.equal(await refreshRaidSummary(bucket, raidId, key, summaryNow), true);
  return { key, anchor };
}

after(() => {});

test("summary fits metadata with 20 pulls x 40 players and pages in 2 list ops", async () => {
  const bucket = new FakeR2();
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  for (let i = 0; i < 20; i++) {
    const raidId = (i + 1).toString(16).padStart(32, "0");
    await seedRaid(bucket, raidId, { pulls: 20, startBase: base - i * 3600000 });
  }
  const anchorKey = [...bucket.store.keys()].find((k) => k.startsWith("sessions/"));
  const anchorObj = bucket.store.get(anchorKey);
  assert.ok(anchorObj.customMetadata[SUMMARY_META_KEY], "summary metadata present");
  assert.ok(Buffer.byteLength(anchorObj.customMetadata[SUMMARY_META_KEY], "utf8") < 6000, "summary is compact");
  bucket.resetOps();
  const now = Date.UTC(2026, 11, 20, 0, 0, 0);
  const page = await listSessions(bucket, undefined, 20, now);
  assert.equal(page.sessions.length, 20);
  const lists = bucket.ops.filter((o) => o.op === "list");
  assert.deepEqual(lists.map((o) => o.prefix), ["sessions/", "live/"]);
  assert.equal(bucket.ops.length, 2, "no gets, writes or per-raid lists on the summary path");
  const first = page.sessions[0];
  assert.equal(first.kills + first.wipes, 20);
  assert.equal(first.roster.length, 40);
  assert.equal(first.heartbeatAt, null);
  // Paging unchanged: next page empty and cursor clear.
  assert.equal(page.nextCursor, null);
});

test("oversized summaries fall back to a small object with a marker and stay correct", async () => {
  const bucket = new FakeR2();
  const raidId = "9".repeat(32);
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  const longBoss = (n) => `Boss${n}-${"x".repeat(450)}`;
  const longRoster = (n) => `R${n}-${"y".repeat(18)}`;
  const { key } = await seedRaid(bucket, raidId, {
    pulls: 20,
    startBase: base,
    makeSummary: true,
    summaryNow: base,
    rosterSize: 40,
    bossName: longBoss,
    bossCount: 20,
    rosterName: longRoster,
  });
  const meta = bucket.store.get(key).customMetadata;
  assert.match(meta[SUMMARY_META_KEY], /^o:[0-9a-f]{16}$/, "anchor carries object marker, not oversized value");
  const objectKeys = [...bucket.store.keys()].filter((k) => k.startsWith(`summaries/${raidId}/`));
  assert.equal(objectKeys.length, 1);
  assert.ok(bucket.store.get(objectKeys[0]).body.length > 8000);
  assert.ok(bucket.store.get(objectKeys[0]).body.length <= SUMMARY_OBJECT_MAX_BYTES);
  bucket.resetOps();
  const page = await listSessions(bucket, undefined, 20, base + 1000);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].kills + page.sessions[0].wipes, 20);
  assert.equal(page.sessions[0].roster.length, 40);
  assert.equal(page.sessions[0].bosses.length, 20);
  const lists = bucket.ops.filter((o) => o.op === "list").map((o) => o.prefix);
  assert.deepEqual(lists, ["sessions/", "live/"]);
  assert.equal(bucket.ops.filter((o) => o.op === "get").length, 1, "one summary object get");
  // Rewriting inline (or null) deletes the previous object.
  assert.equal(await refreshRaidSummary(bucket, raidId, key, base + 2000), true);
  const afterKeys = [...bucket.store.keys()].filter((k) => k.startsWith(`summaries/${raidId}/`));
  assert.equal(afterKeys.length, 1, "old summary object cleaned up after successful conditional rewrite");
});

test("summary paging keeps order, cursors, JSON fields and links", async () => {
  const bucket = new FakeR2();
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  const now = base + 4 * 60 * 60 * 1000;
  for (let i = 0; i < 25; i++) {
    const raidId = (i + 1).toString(16).padStart(32, "0");
    await seedRaid(bucket, raidId, {
      pulls: 2,
      startBase: base + i * 60000,
      makeSummary: true,
      summaryNow: now - 1000,
      rosterSize: 3,
      rosterName: () => `P${i}`,
    });
  }
  const first = await listSessions(bucket, undefined, 20, now);
  assert.equal(first.sessions.length, 20);
  assert.equal(typeof first.nextCursor, "string");
  const expectedKeys = [
    "raidId", "link", "zone", "startMs", "lastBossEndMs", "bosses", "bossResults",
    "kills", "wipes", "totalFightMs", "fingerprint", "roster", "heartbeatAt",
    "heartbeatEnded", "live",
  ];
  assert.deepEqual(Object.keys(first.sessions[0]), expectedKeys);
  assert.equal(first.sessions[0].raidId, (25).toString(16).padStart(32, "0"));
  assert.equal(first.sessions[0].link, `/r/${first.sessions[0].raidId}`);
  assert.equal(first.sessions[19].raidId, (6).toString(16).padStart(32, "0"));
  const second = await listSessions(bucket, first.nextCursor, 20, now);
  assert.equal(second.sessions.length, 5);
  assert.equal(second.nextCursor, null);
  assert.equal(second.sessions[0].raidId, (5).toString(16).padStart(32, "0"));
  assert.equal(second.sessions[4].raidId, (1).toString(16).padStart(32, "0"));
  const ids = [...first.sessions, ...second.sessions].map((s) => s.raidId);
  assert.equal(new Set(ids).size, 25, "every session appears once across pages");
});

test("legacy anchors fall back, are backfilled in bounded writes, then use summaries", async () => {
  const bucket = new FakeR2();
  const raidId = "a".repeat(32);
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  const { key } = await seedRaid(bucket, raidId, { pulls: 3, startBase: base, makeSummary: false, rosterSize: 5 });
  await putHeartbeat(bucket, raidId, false, base - 600000);
  bucket.resetOps();
  const now = base + 2000;
  const first = await listSessions(bucket, undefined, 20, now);
  assert.equal(first.sessions.length, 1);
  assert.equal(first.sessions[0].kills + first.sessions[0].wipes, 3);
  assert.equal(first.sessions[0].roster.length, 15, "rosters union across 3 pulls");
  assert.equal(first.sessions[0].heartbeatAt, base - 600000);
  assert.equal(first.sessions[0].live, false, "old heartbeat is stored but not live");
  assert.ok(bucket.ops.some((o) => o.op === "list" && o.prefix === `raids/${raidId}/`), "fallback listed the raid");
  assert.ok(bucket.store.get(key).customMetadata[SUMMARY_META_KEY], "summary was written back");
  assert.ok([...bucket.store.keys()].some((k) => k.startsWith("live/") && k.endsWith(".json")), "legacy heartbeat mirrored to live");
  bucket.resetOps();
  const second = await listSessions(bucket, undefined, 20, now + 1000);
  assert.deepEqual(second.sessions[0].bossResults, first.sessions[0].bossResults);
  assert.equal(second.sessions[0].startMs, first.sessions[0].startMs);
  assert.equal(second.sessions[0].lastBossEndMs, first.sessions[0].lastBossEndMs);
  assert.equal(second.sessions[0].totalFightMs, first.sessions[0].totalFightMs);
  assert.equal(second.sessions[0].fingerprint, first.sessions[0].fingerprint);
  assert.deepEqual(second.sessions[0].roster, first.sessions[0].roster);
  assert.equal(second.sessions[0].heartbeatAt, base - 600000);
  assert.deepEqual(bucket.ops.filter((o) => o.op === "list").map((o) => o.prefix), ["sessions/", "live/"]);
  assert.equal(bucket.ops.length, 2, "summary path after backfill");
});

test("read backfill is capped per page", async () => {
  const bucket = new FakeR2();
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  for (let i = 0; i < 30; i++) {
    const raidId = (i + 1).toString(16).padStart(32, "0");
    await seedRaid(bucket, raidId, { pulls: 1, startBase: base - i * 60000, makeSummary: false, rosterSize: 2 });
  }
  bucket.resetOps();
  const page = await listSessions(bucket, undefined, 30, base + 10000);
  assert.equal(page.sessions.length, 30);
  const summaryWrites = bucket.ops.filter((o) => o.op === "put" && String(o.key).startsWith("sessions/"));
  assert.equal(summaryWrites.length, MAX_READ_BACKFILLS, "read request writes bounded summaries");
  assert.ok(bucket.ops.filter((o) => o.op === "list" && o.prefix.startsWith("raids/")).length === 30, "all legacy sessions still bounded by page size");
});

test("races and retries do not lose a fight; conditional summary write retries", async () => {
  const bucket = new FakeR2();
  const raidId = "b".repeat(32);
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  const { key } = await seedRaid(bucket, raidId, { pulls: 1, startBase: base, makeSummary: false, rosterSize: 2 });
  // Seed the second pull, then force the first summary put to lose a race.
  const s2 = pullSummary({ boss: "Boss 2", result: "wipe", startMs: base + 60000 });
  await bucket.put(`raids/${raidId}/pulls/002.txt.gz`, new Uint8Array([2]), { customMetadata: pullMetadata(s2, "c".repeat(64)) });
  await putRoster(bucket, raidId, 2, rosterMetadataValue(roster(2, "R02P")));
  let failures = 1;
  bucket.failPutOnce = (k) => k === key && failures-- > 0;
  assert.equal(await refreshRaidSummary(bucket, raidId, key, base + 10000), true);
  const page = await listSessions(bucket, undefined, 20, base + 100000);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].kills, 1);
  assert.equal(page.sessions[0].wipes, 1);
  assert.equal(page.sessions[0].roster.length, 4);
});

test("re-upload and direct R2 deletion self-heal (upload rewrite and read rotation)", async () => {
  const bucket = new FakeR2();
  const raidId = "c".repeat(32);
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  const { key } = await seedRaid(bucket, raidId, { pulls: 2, startBase: base, makeSummary: true, rosterSize: 3, summaryNow: base });
  let page = await listSessions(bucket, undefined, 20, base + 10000);
  assert.equal(page.sessions[0].kills, 1);
  assert.equal(page.sessions[0].wipes, 1);
  // Re-upload pull 1 as a different boss/result and refresh summary (upload path).
  const s = pullSummary({ boss: "Replacement", result: "wipe", startMs: base, durationMs: 45000 });
  await bucket.put(`raids/${raidId}/pulls/001.txt.gz`, new Uint8Array([9]), { customMetadata: pullMetadata(s, "d".repeat(64)) });
  await putRoster(bucket, raidId, 1, rosterMetadataValue(roster(1, "New")));
  assert.equal(await refreshRaidSummary(bucket, raidId, key, base + 10000), true);
  page = await listSessions(bucket, undefined, 20, base + 10000);
  assert.equal(page.sessions[0].kills, 0);
  assert.equal(page.sessions[0].wipes, 2);
  assert.deepEqual(page.sessions[0].bosses, ["Replacement", "Boss 2"]);
  assert.equal(page.sessions[0].totalFightMs, 105000);
  // Directly delete pull 2 from R2 (bypassing the Worker).
  bucket.store.delete(`raids/${raidId}/pulls/002.txt.gz`);
  // Before the revalidation window, the summary is still served (bounded trust).
  page = await listSessions(bucket, undefined, 20, base + 20000);
  assert.equal(page.sessions[0].kills + page.sessions[0].wipes, 2);
  // After the window, the rotating revalidation recomputes from the raid list and repairs.
  const later = base + 10000 + SUMMARY_REVALIDATE_MS;
  page = await listSessions(bucket, undefined, 20, later);
  assert.equal(page.sessions[0].kills, 0);
  assert.equal(page.sessions[0].wipes, 1);
  assert.deepEqual(page.sessions[0].bosses, ["Replacement"]);
  assert.equal(page.sessions[0].totalFightMs, 45000);
  assert.equal(page.sessions[0].roster.length, 1);
  const anchor = bucket.store.get(key);
  const stored = JSON.parse(anchor.customMetadata[SUMMARY_META_KEY]);
  assert.equal(stored.k, 0);
  assert.equal(stored.w, 1);
  assert.equal(stored.u, later);
  // Subsequent read stays repaired without touching the raid list.
  bucket.resetOps();
  page = await listSessions(bucket, undefined, 20, later + 1000);
  assert.equal(page.sessions[0].wipes, 1);
  assert.deepEqual(bucket.ops.filter((o) => o.op === "list").map((o) => o.prefix), ["sessions/", "live/"]);
});

test("heartbeats update live status without rewriting the summary anchor", async () => {
  const bucket = new FakeR2();
  const raidId = "d".repeat(32);
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  const { key } = await seedRaid(bucket, raidId, { pulls: 1, startBase: base, makeSummary: true, rosterSize: 1 });
  const before = bucket.store.get(key);
  const etagBefore = before.etag;
  const sumBefore = before.customMetadata[SUMMARY_META_KEY];
  await putHeartbeat(bucket, raidId, false, base + 5000);
  await putLiveHeartbeat(bucket, key, raidId, false, base + 5000);
  assert.equal(bucket.store.get(key).etag, etagBefore, "anchor summary object untouched");
  assert.equal(bucket.store.get(key).customMetadata[SUMMARY_META_KEY], sumBefore);
  bucket.resetOps();
  const page = await listSessions(bucket, undefined, 20, base + 6000);
  assert.equal(page.sessions[0].heartbeatAt, base + 5000);
  assert.equal(page.sessions[0].live, true);
  assert.deepEqual(bucket.ops.map((o) => o.op + ":" + (o.prefix ?? o.key)), ["list:sessions/", "list:live/"]);
  await putHeartbeat(bucket, raidId, true, base + 9000);
  await putLiveHeartbeat(bucket, key, raidId, true, base + 9000);
  const ended = await listSessions(bucket, undefined, 20, base + 10000);
  assert.equal(ended.sessions[0].heartbeatEnded, true);
  assert.equal(ended.sessions[0].live, false);
});

// ---- Worker HTTP integration: parallel upload races, re-upload, fresh rate limit.

async function seedHttpLog(zone, boss, start = "11/16/2026 20:00:00.000") {
  const text =
    `${start}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
    `${start}  ZONE_CHANGE,1,"${zone}",1\n` +
    `${start}  ENCOUNTER_START,1,"${boss}",1,5,1\n` +
    `${start}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
    `${start}  ENCOUNTER_END,1,"${boss}",1,5,1,60000\n`;
  return Buffer.from(text, "utf8");
}
async function putHttp(base, raidId, n, raw, key, rosterPlayers, result = "kill") {
  const headers = {
    "Content-Type": "application/gzip",
    "CF-Connecting-IP": "198.51.100.201",
    "X-Edit-Key": key,
    "X-Pull-Result": result,
    "X-Pull-Duration-Ms": "60000",
    "X-Pull-End": "1",
    "X-Pull-Fingerprint": crypto.createHash("sha256").update(raw).digest("hex"),
  };
  if (rosterPlayers) headers["X-Pull-Roster"] = encodeRosterHeader(rosterPlayers);
  const res = await fetch(`${base}/api/raids/${raidId}/pulls/${n}`, { method: "PUT", headers, body: zlib.gzipSync(raw) });
  const text = await res.text();
  return { status: res.status, text };
}

test("HTTP uploads in parallel race safely and re-upload updates totals", async () => {
  const server = await startWorker();
  try {
    const raidId = "e".repeat(32);
    const key = "0123456789abcdef0123456789abcdef";
    const raw1 = await seedHttpLog("Race Zone", "Boss One");
    const raw2 = await seedHttpLog("Race Zone", "Boss Two", "11/16/2026 20:05:00.000");
    const r1 = [{ name: "A", class: "warrior" }];
    const r2 = [{ name: "B", class: "mage" }];
    const up = await Promise.all([
      putHttp(server.base, raidId, 1, raw1, key, r1, "kill"),
      putHttp(server.base, raidId, 2, raw2, key, r2, "wipe"),
    ]);
    for (const u of up) assert.equal(u.status, 201, u.text);
    let sessions = await (await fetch(`${server.base}/api/sessions?fresh=race1`)).json();
    let found = sessions.sessions.find((s) => s.raidId === raidId);
    assert.ok(found);
    assert.equal(found.kills, 1);
    assert.equal(found.wipes, 1);
    assert.equal(found.bosses.length, 2);
    assert.deepEqual(found.roster, [{ name: "B", class: "mage" }, { name: "A", class: "warrior" }]);
    // Re-upload pull 1 with a changed boss and result.
    const changed = await seedHttpLog("Race Zone", "Boss Changed");
    assert.equal((await putHttp(server.base, raidId, 1, changed, key, r1, "wipe")).status, 201);
    sessions = await (await fetch(`${server.base}/api/sessions?fresh=race2`)).json();
    found = sessions.sessions.find((s) => s.raidId === raidId);
    assert.equal(found.kills, 0);
    assert.equal(found.wipes, 2);
    assert.ok(found.bosses.includes("Boss Changed"));
    assert.ok(!found.bosses.includes("Boss One"));
  } finally {
    await server.stop();
  }
});

test("fresh bypass is rate limited and uploader still sees their own new run", async () => {
  const server = await startWorker();
  try {
    const ip = "198.51.100.202";
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${server.base}/api/sessions?fresh=${i}`, { headers: { "CF-Connecting-IP": ip } });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-fresh-bypass"), null, `fresh ${i} allowed`);
      await res.text();
    }
    const limited = await fetch(`${server.base}/api/sessions?fresh=10`, { headers: { "CF-Connecting-IP": ip } });
    assert.equal(limited.status, 200);
    assert.equal(limited.headers.get("x-fresh-bypass"), "limited");
    assert.equal(limited.headers.get("cache-control"), "no-store");
    await limited.text();
    // An upload invalidates the cache; even a denied fresh request sees the run.
    const raidId = "f".repeat(32);
    const key = "fedcba9876543210fedcba9876543210";
    const raw = await seedHttpLog("Fresh Zone", "Fresh Boss");
    const up = await putHttp(server.base, raidId, 1, raw, key, null);
    assert.equal(up.status, 201, up.text);
    const res = await fetch(`${server.base}/api/sessions?fresh=11`, { headers: { "CF-Connecting-IP": ip } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-fresh-bypass"), "limited");
    const body = await res.json();
    assert.ok(body.sessions.some((s) => s.raidId === raidId), "uploader sees own new run");
  } finally {
    await server.stop();
  }
});
