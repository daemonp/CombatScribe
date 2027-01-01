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
    this.failPutOnce = null;
    this.failPutIf = null;
    this.onPut = null;
    this.onList = null;
  }
  resetOps() { this.ops = []; }
  async put(key, value, opts = {}) {
    this.ops.push({ op: "put", key });
    if (this.failPutOnce && this.failPutOnce(key, opts)) return null;
    if (this.failPutIf && this.failPutIf(key, opts)) return null;
    if (this.onPut) await this.onPut(key, value, opts);
    let body;
    if (typeof value === "string") body = Uint8Array.from(Buffer.from(value, "utf8"));
    else if (value instanceof Uint8Array) body = Uint8Array.from(value);
    else body = new Uint8Array(await new Response(value).arrayBuffer());
    const existing = this.store.get(key);
    const cond = opts.onlyIf;
    if (cond instanceof Headers && cond.get("If-None-Match") === "*" && existing) return null;
    if (cond && typeof cond === "object" && "etagMatches" in cond && existing && existing.etag !== cond.etagMatches) return null;
    if (cond && typeof cond === "object" && "etagMatches" in cond && !existing) return null;
    const etag = crypto.createHash("md5").update(Buffer.from(body)).digest("hex");
    const obj = {
      key, body, etag,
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
    const result = { objects, truncated, cursor: truncated ? String(next) : undefined };
    if (this.onList) await this.onList(opts, result);
    return result;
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

async function addSecondPull(bucket, raidId, base, { boss = "Boss 2", result = "wipe" } = {}) {
  const summary = pullSummary({ boss, result, startMs: base + 60000 });
  await bucket.put(`raids/${raidId}/pulls/002.txt.gz`, new Uint8Array([2]), {
    customMetadata: pullMetadata(summary, "c".repeat(64)),
  });
  await putRoster(bucket, raidId, 2, rosterMetadataValue(roster(2, "R02P")));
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
  assert.deepEqual(lists.map((o) => o.prefix), ["sessions/", "live/", "presence/"]);
  assert.equal(bucket.ops.length, 3, "no gets, writes or per-raid lists on the summary path");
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
  assert.deepEqual(lists, ["sessions/", "live/", "presence/"]);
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
  assert.deepEqual(bucket.ops.filter((o) => o.op === "list").map((o) => o.prefix), ["sessions/", "live/", "presence/"]);
  assert.equal(bucket.ops.length, 3, "summary path after backfill");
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
  assert.deepEqual(bucket.ops.filter((o) => o.op === "list").map((o) => o.prefix), ["sessions/", "live/", "presence/"]);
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
  assert.deepEqual(bucket.ops.map((o) => o.op + ":" + (o.prefix ?? o.key)), ["list:sessions/", "list:live/", "list:presence/"]);
  await putHeartbeat(bucket, raidId, true, base + 9000);
  await putLiveHeartbeat(bucket, key, raidId, true, base + 9000);
  const ended = await listSessions(bucket, undefined, 20, base + 10000);
  assert.equal(ended.sessions[0].heartbeatEnded, true);
  assert.equal(ended.sessions[0].live, false);
});

test("anchor summary writes change the body revision while old anchors still parse", async () => {
  const bucket = new FakeR2();
  const raidId = "8".repeat(32);
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  const { key } = await seedRaid(bucket, raidId, {
    pulls: 1, startBase: base, makeSummary: false, rosterSize: 2,
  });
  const before = bucket.store.get(key);
  const oldBody = JSON.parse(Buffer.from(before.body).toString("utf8"));
  assert.equal(oldBody.rev, undefined, "old anchor body has no revision");
  assert.equal(oldBody.raidId, raidId);
  const beforeEtag = before.etag;
  const page = await listSessions(bucket, undefined, 20, base + 1000);
  assert.equal(page.sessions.length, 1, "old anchor parses and backfills");
  const after = bucket.store.get(key);
  assert.notEqual(after.etag, beforeEtag, "summary write changes body and R2 etag");
  const newBody = JSON.parse(Buffer.from(after.body).toString("utf8"));
  assert.equal(newBody.raidId, raidId);
  assert.equal(newBody.startMs, base);
  assert.equal(newBody.zone, "Summary Zone");
  assert.match(newBody.rev, /^[0-9a-f]{16}$/);
});

test("race: metadata-only anchor rewrite cannot let a stale summary overwrite a newer fight", async () => {
  const bucket = new FakeR2();
  const raidId = "1".repeat(32);
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  const { key } = await seedRaid(bucket, raidId, {
    pulls: 1, startBase: base, makeSummary: true, summaryNow: base, rosterSize: 2,
  });
  let reachedPut;
  const atPut = new Promise((resolve) => { reachedPut = resolve; });
  let releasePut;
  const release = new Promise((resolve) => { releasePut = resolve; });
  let paused = false;
  bucket.onPut = async (k) => {
    if (k === key && !paused) {
      paused = true;
      reachedPut();
      await release;
    }
  };
  // A lists [pull 1], reads head, computes the stale summary, and pauses at its put.
  const staleWrite = refreshRaidSummary(bucket, raidId, key, base + 10000);
  await atPut;
  // While A is paused, B sees pull 2 and writes a newer summary.
  await addSecondPull(bucket, raidId, base);
  assert.equal(await refreshRaidSummary(bucket, raidId, key, base + 20000), true);
  releasePut();
  assert.equal(await staleWrite, true);
  bucket.onPut = null;
  const page = await listSessions(bucket, undefined, 20, base + 20000);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].kills, 1);
  assert.equal(page.sessions[0].wipes, 1, "stale summary must not overwrite the newer fight");
  assert.deepEqual(page.sessions[0].bosses, ["Boss 1", "Boss 2"]);
});

test("race: refresh reads the anchor etag before listing the raid on every attempt", async () => {
  const bucket = new FakeR2();
  const raidId = "2".repeat(32);
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  const { key } = await seedRaid(bucket, raidId, {
    pulls: 1, startBase: base, makeSummary: true, summaryNow: base, rosterSize: 2,
  });
  let reachedList;
  const atList = new Promise((resolve) => { reachedList = resolve; });
  let releaseList;
  const release = new Promise((resolve) => { releaseList = resolve; });
  let paused = false;
  bucket.onList = async (opts) => {
    if (!paused && opts.prefix === `raids/${raidId}/`) {
      paused = true;
      reachedList();
      await release;
    }
  };
  // A holds a list snapshot of [pull 1] and pauses before returning from list.
  const staleWrite = refreshRaidSummary(bucket, raidId, key, base + 10000);
  await atList;
  await addSecondPull(bucket, raidId, base);
  assert.equal(await refreshRaidSummary(bucket, raidId, key, base + 20000), true);
  releaseList();
  assert.equal(await staleWrite, true);
  bucket.onList = null;
  const page = await listSessions(bucket, undefined, 20, base + 20000);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].kills, 1);
  assert.equal(page.sessions[0].wipes, 1, "refresh must not write a stale snapshot using a newer head etag");
  assert.deepEqual(page.sessions[0].bosses, ["Boss 1", "Boss 2"]);
});

test("read-path backfill and revalidation keep newer anchor summaries", async () => {
  for (const mode of ["backfill", "revalidate"]) {
    const bucket = new FakeR2();
    const raidId = (mode === "backfill" ? "3" : "4").repeat(32);
    const base = Date.UTC(2026, 11, 1, 20, 0, 0);
    const { key } = await seedRaid(bucket, raidId, {
      pulls: 1,
      startBase: base,
      makeSummary: mode === "revalidate",
      summaryNow: base,
      rosterSize: 2,
    });
    let reachedList;
    const atList = new Promise((resolve) => { reachedList = resolve; });
    let releaseList;
    const release = new Promise((resolve) => { releaseList = resolve; });
    let paused = false;
    bucket.onList = async (opts, result) => {
      if (!paused && opts.prefix === `raids/${raidId}/`) {
        paused = true;
        reachedList(result);
        await release;
      }
    };
    const pageNow = mode === "revalidate" ? base + 1000 + SUMMARY_REVALIDATE_MS : base + 1000;
    const pagePromise = listSessions(bucket, undefined, 20, pageNow);
    await atList;
    await addSecondPull(bucket, raidId, base);
    assert.equal(await refreshRaidSummary(bucket, raidId, key, base + 10000), true);
    releaseList();
    await pagePromise;
    bucket.onList = null;
    const next = await listSessions(bucket, undefined, 20, base + 20000);
    assert.equal(next.sessions.length, 1);
    assert.equal(next.sessions[0].kills, 1, `${mode} kept newer kills`);
    assert.equal(next.sessions[0].wipes, 1, `${mode} did not overwrite newer summary`);
    assert.deepEqual(next.sessions[0].bosses, ["Boss 1", "Boss 2"]);
  }
});

test("failed summary refresh invalidates so the next read repairs immediately", async () => {
  const bucket = new FakeR2();
  const raidId = "5".repeat(32);
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  const { key } = await seedRaid(bucket, raidId, {
    pulls: 1, startBase: base, makeSummary: true, summaryNow: base, rosterSize: 2,
  });
  await addSecondPull(bucket, raidId, base);
  let summaryPuts = 0;
  bucket.failPutIf = (k, opts) => {
    if (k === key && opts.customMetadata && Object.prototype.hasOwnProperty.call(opts.customMetadata, SUMMARY_META_KEY)) {
      summaryPuts++;
      return summaryPuts <= 5;
    }
    return false;
  };
  assert.equal(await refreshRaidSummary(bucket, raidId, key, base + 10000), false);
  assert.ok(summaryPuts >= 5, "all retry attempts failed before invalidation");
  // Within the old 5-minute trust window, the next read must not serve the old summary.
  const page = await listSessions(bucket, undefined, 20, base + 20000);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].kills, 1);
  assert.equal(page.sessions[0].wipes, 1);
  assert.deepEqual(page.sessions[0].bosses, ["Boss 1", "Boss 2"]);
  assert.ok(bucket.store.get(key).customMetadata[SUMMARY_META_KEY], "read backfilled the repaired summary");
});

test("refresh error after pull stored invalidates so the next read repairs immediately", async () => {
  const bucket = new FakeR2();
  const raidId = "6".repeat(32);
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  const { key } = await seedRaid(bucket, raidId, {
    pulls: 1, startBase: base, makeSummary: true, summaryNow: base, rosterSize: 2,
  });
  await addSecondPull(bucket, raidId, base);
  const originalList = bucket.list.bind(bucket);
  let failed = false;
  bucket.list = async (opts) => {
    if (!failed && opts.prefix === `raids/${raidId}/`) {
      failed = true;
      throw new Error("injected raid list failure");
    }
    return originalList(opts);
  };
  assert.equal(await refreshRaidSummary(bucket, raidId, key, base + 10000), false);
  bucket.list = originalList;
  const page = await listSessions(bucket, undefined, 20, base + 20000);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].kills, 1);
  assert.equal(page.sessions[0].wipes, 1);
  assert.deepEqual(page.sessions[0].bosses, ["Boss 1", "Boss 2"]);
});

test("raid whose pulls are all deleted disappears after revalidation", async () => {
  const bucket = new FakeR2();
  const raidId = "7".repeat(32);
  const base = Date.UTC(2026, 11, 1, 20, 0, 0);
  const { key } = await seedRaid(bucket, raidId, {
    pulls: 2, startBase: base, makeSummary: true, summaryNow: base, rosterSize: 2,
  });
  const before = await listSessions(bucket, undefined, 20, base + 1000);
  assert.equal(before.sessions.length, 1);
  bucket.store.delete(`raids/${raidId}/pulls/001.txt.gz`);
  bucket.store.delete(`raids/${raidId}/pulls/002.txt.gz`);
  const later = base + 1000 + SUMMARY_REVALIDATE_MS;
  const after = await listSessions(bucket, undefined, 20, later);
  assert.equal(after.sessions.length, 0, "deleted raid must disappear, not keep an old summary");
  assert.equal(bucket.store.get(key).customMetadata[SUMMARY_META_KEY], undefined);
  const next = await listSessions(bucket, undefined, 20, later + 1000);
  assert.equal(next.sessions.length, 0);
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

function logTimestamp(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
}

function recomputeRaidFromPulls(pulls, fingerprintsByPull) {
  const ordered = pulls.slice().sort((a, b) => a.pull - b.pull);
  let startMs = 0;
  let lastBossEndMs = 0;
  let totalFightMs = 0;
  let kills = 0;
  let wipes = 0;
  let zone = "Unknown zone";
  let earliestPull = null;
  const bossResults = [];
  const rosterSeen = new Set();
  const roster = [];
  for (const p of ordered) {
    if (p.startMs !== null) {
      const endMs = p.startMs + (p.durationMs ?? 0);
      if (startMs === 0 || p.startMs < startMs) {
        startMs = p.startMs;
        earliestPull = p;
        if (p.zone) zone = p.zone;
      }
      if (endMs > lastBossEndMs) lastBossEndMs = endMs;
    }
    if (p.durationMs) totalFightMs += p.durationMs;
    let br = bossResults.find((r) => r.name === p.boss);
    if (!br) {
      br = { name: p.boss, kills: 0, wipes: 0 };
      bossResults.push(br);
    }
    if (p.result === "kill") { kills++; br.kills++; }
    else if (p.result === "wipe") { wipes++; br.wipes++; }
    for (const e of p.roster) {
      if (roster.length >= 40) break;
      if (rosterSeen.has(e.name)) continue;
      rosterSeen.add(e.name);
      roster.push(e);
    }
  }
  roster.sort((a, b) => a.class !== b.class ? (a.class < b.class ? -1 : 1) : (a.name !== b.name ? (a.name < b.name ? -1 : 1) : 0));
  if (lastBossEndMs === 0) lastBossEndMs = startMs;
  return {
    zone,
    startMs,
    lastBossEndMs,
    bosses: bossResults.map((r) => r.name),
    bossResults,
    kills,
    wipes,
    totalFightMs,
    roster,
    fingerprint: earliestPull ? fingerprintsByPull.get(earliestPull.pull) : "",
  };
}

test("real workerd: 20 parallel uploads to one raid converge to full recompute 10 times", { timeout: 240000 }, async () => {
  const server = await startWorker();
  try {
    const key = "0123456789abcdef0123456789abcdef";
    for (let round = 0; round < 10; round++) {
      const raidId = (0xabc000 + round).toString(16).padStart(32, "0");
      const base = Date.UTC(2026, 10, 1 + round, 20, 0, 0);
      const specs = [];
      for (let n = 1; n <= 20; n++) {
        const startMs = base + (n - 1) * 120000;
        const boss = `Boss ${n}`;
        const ts = logTimestamp(startMs);
        const raw = Buffer.from(
          `${ts}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
          `${ts}  ZONE_CHANGE,1,"Race Zone",1\n` +
          `${ts}  ENCOUNTER_START,${n},"${boss}",1,5,1\n` +
          `${ts}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
          `${ts}  ENCOUNTER_END,${n},"${boss}",1,5,1,180000\n`,
          "utf8",
        );
        const result = n % 2 === 1 ? "kill" : "wipe";
        const durationMs = 60000 + n * 1000;
        const players = [
          { name: `R${round}P${n}A`, class: CLASSES[(n + round) % CLASSES.length] },
          { name: `R${round}P${n}B`, class: CLASSES[(n + round + 3) % CLASSES.length] },
        ];
        specs.push({ n, boss, result, durationMs, startMs, raw, players, fingerprint: crypto.createHash("sha256").update(raw).digest("hex") });
      }
      const uploads = await Promise.all(specs.map((spec) => {
        const ip = `198.51.100.${1 + round * 20 + (spec.n - 1)}`;
        return fetch(`${server.base}/api/raids/${raidId}/pulls/${spec.n}`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/gzip",
            "CF-Connecting-IP": ip,
            "X-Edit-Key": key,
            "X-Pull-Result": spec.result,
            "X-Pull-Duration-Ms": String(spec.durationMs),
            "X-Pull-End": "1",
            "X-Pull-Fingerprint": spec.fingerprint,
            "X-Pull-Roster": encodeRosterHeader(spec.players),
          },
          body: zlib.gzipSync(spec.raw),
        }).then(async (res) => ({ status: res.status, text: await res.text(), n: spec.n }));
      }));
      for (const u of uploads) assert.equal(u.status, 201, `round ${round} pull ${u.n}: ${u.text}`);
      const reportRes = await fetch(`${server.base}/api/raids/${raidId}?fresh=race-report-${round}`, {
        headers: { "CF-Connecting-IP": `203.0.113.${round + 1}` },
      });
      assert.equal(reportRes.status, 200);
      const report = await reportRes.json();
      const fingerprints = new Map(specs.map((s) => [s.n, s.fingerprint]));
      const expected = recomputeRaidFromPulls(report.pulls, fingerprints);
      const sessionsRes = await fetch(`${server.base}/api/sessions?fresh=race-sessions-${round}`, {
        headers: { "CF-Connecting-IP": `203.0.113.${round + 21}` },
      });
      assert.equal(sessionsRes.status, 200);
      const sessions = await sessionsRes.json();
      const actual = sessions.sessions.find((s) => s.raidId === raidId);
      assert.ok(actual, `round ${round}: raid missing from sessions`);
      for (const field of ["zone", "startMs", "lastBossEndMs", "bosses", "bossResults", "kills", "wipes", "totalFightMs", "roster", "fingerprint"]) {
        assert.deepEqual(actual[field], expected[field], `round ${round} ${field}`);
      }
    }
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
