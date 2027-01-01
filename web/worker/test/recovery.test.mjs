// Unit tests with an in-memory R2 for upload accounting bounds and
// retry-consistency after record-write failures.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  ANON_USAGE_SHARDS,
  MAX_ANON_DAILY_BYTES,
  MAX_ANON_SESSIONS_PER_DAY,
  MAX_ANON_TOTAL_BYTES,
} from "../src/limits.ts";
import { summarizeLog, pullMetadata } from "../src/logmeta.ts";
import { rosterMetadataValue } from "../src/roster.ts";
import {
  anonCapError,
  anonUsageSummary,
  checkFingerprint,
  listSessions,
  putAnchorIfAbsent,
  putHeartbeat,
  putRoster,
  recordAnonUsage,
  sha256Hex,
  utcDate,
} from "../src/sessions.ts";
import {
  authorizeHeartbeat,
  authorizeUpload,
  checkPublicCaps,
  claimUpload,
  finishUploadRecords,
} from "../src/upload.ts";

class FakeR2 {
  constructor() {
    this.store = new Map();
    this.ops = [];
    this.seq = 0;
    this.failPutOnce = null;
    this.failPutAlways = null;
  }

  resetOps() {
    this.ops = [];
  }

  async put(key, value, opts = {}) {
    this.ops.push({ op: "put", key });
    if (this.failPutOnce && this.failPutOnce(key, opts)) {
      this.failPutOnce = null;
      throw new Error("injected put failure");
    }
    if (this.failPutAlways && this.failPutAlways(key, opts)) {
      throw new Error("injected put failure");
    }
    const existing = this.store.get(key);
    const cond = opts.onlyIf;
    if (cond) {
      if (cond instanceof Headers) {
        const inm = cond.get("If-None-Match");
        const im = cond.get("If-Match");
        if (inm === "*" && existing) return null;
        if (im && (!existing || existing.etag !== im.replace(/^"|"$/g, ""))) return null;
      } else {
        if (cond.etagMatches !== undefined && (!existing || existing.etag !== cond.etagMatches)) return null;
        if (cond.etagDoesNotMatch !== undefined && existing && existing.etag === cond.etagDoesNotMatch) return null;
      }
    }
    let body;
    if (typeof value === "string") body = Uint8Array.from(Buffer.from(value, "utf8"));
    else if (value instanceof Uint8Array) body = Uint8Array.from(value);
    else body = new Uint8Array(await new Response(value).arrayBuffer());
    const obj = {
      key,
      body,
      etag: crypto.createHash("md5").update(Buffer.from(body)).digest("hex"),
      customMetadata: opts.customMetadata ? { ...opts.customMetadata } : {},
      uploaded: new Date(),
      size: body.length,
    };
    this.store.set(key, obj);
    return this.wrap(obj);
  }

  wrap(obj) {
    return {
      key: obj.key,
      size: obj.size,
      etag: obj.etag,
      httpEtag: `"${obj.etag}"`,
      uploaded: obj.uploaded,
      customMetadata: { ...obj.customMetadata },
      text: async () => Buffer.from(obj.body).toString("utf8"),
      arrayBuffer: async () => obj.body.slice().buffer,
    };
  }

  async get(key) {
    this.ops.push({ op: "get", key });
    const obj = this.store.get(key);
    return obj ? this.wrap(obj) : null;
  }

  async head(key) {
    this.ops.push({ op: "head", key });
    const obj = this.store.get(key);
    return obj ? this.wrap(obj) : null;
  }

  async delete(key) {
    this.ops.push({ op: "delete", key });
    this.store.delete(key);
  }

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
      const o = this.store.get(k);
      const wrapped = this.wrap(o);
      if (!includeMeta) delete wrapped.customMetadata;
      return wrapped;
    });
    const next = start + slice.length;
    const truncated = next < keys.length;
    return { objects, truncated, cursor: truncated ? String(next) : undefined };
  }
}

function syntheticLog(zone, boss, start = "11/16/2026 20:00:00.000", dur = 1000, success = 1) {
  const text =
    `${start}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
    `${start}  ZONE_CHANGE,1,"${zone}",1\n` +
    `${start}  ENCOUNTER_START,1,"${boss}",1,5,1\n` +
    `${start}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
    `${start}  ENCOUNTER_END,1,"${boss}",1,5,${success},${dur}\n`;
  return new TextEncoder().encode(text);
}

async function simulateUpload(bucket, {
  raidId,
  editKey = crypto.randomBytes(16).toString("hex"),
  n = 1,
  log = syntheticLog("Retry Zone", "Retry Boss"),
}) {
  const env = { LOGS: bucket };
  const headers = { "Content-Type": "application/gzip", "CF-Connecting-IP": "198.51.100.9", "X-Edit-Key": editKey };
  const request = new Request(`http://127.0.0.1/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers,
  });
  const auth = await authorizeUpload(request, env, raidId);
  await checkPublicCaps(env, auth, log.length);
  const summary = summarizeLog(log);
  const fingerprint = await sha256Hex(log);
  const claim = await claimUpload(env, raidId, auth, summary);
  const rawKey = `raids/${raidId}/pulls/${String(n).padStart(3, "0")}.txt.gz`;
  await bucket.put(rawKey, new Uint8Array(100), {
    customMetadata: pullMetadata(summary, fingerprint),
  });
  await finishUploadRecords(env, raidId, auth, claim, summary, fingerprint, 100);
  return { fingerprint, summary };
}

test("anonymous cap checks fail closed at the exact boundaries", () => {
  const day = "2026-12-28";
  const base = { day, daySessions: 0, dayBytes: 0, totalBytes: 0 };
  assert.equal(anonCapError({ ...base, daySessions: MAX_ANON_SESSIONS_PER_DAY - 1 }, 1, true), null);
  assert.equal(
    anonCapError({ ...base, daySessions: MAX_ANON_SESSIONS_PER_DAY }, 1, true),
    "daily anonymous session limit reached",
  );
  assert.equal(
    anonCapError({ ...base, daySessions: MAX_ANON_SESSIONS_PER_DAY }, 1, false),
    null,
  );
  assert.equal(
    anonCapError({ ...base, totalBytes: MAX_ANON_TOTAL_BYTES - 100 }, 100, true),
    null,
  );
  assert.equal(
    anonCapError({ ...base, totalBytes: MAX_ANON_TOTAL_BYTES - 99 }, 100, true),
    "anonymous upload storage limit reached",
  );
  assert.equal(
    anonCapError({ ...base, dayBytes: MAX_ANON_DAILY_BYTES - 100 }, 100, true),
    null,
  );
  assert.equal(
    anonCapError({ ...base, dayBytes: MAX_ANON_DAILY_BYTES - 99 }, 100, true),
    "daily anonymous upload storage limit reached",
  );
  assert.equal(MAX_ANON_TOTAL_BYTES, 2 * 1024 * 1024 * 1024);
  assert.equal(MAX_ANON_DAILY_BYTES, 512 * 1024 * 1024);
  assert.equal(MAX_ANON_SESSIONS_PER_DAY, 100);
});

test("shard accounting is bounded, adds up, resets daily counters and keeps totals", async () => {
  const bucket = new FakeR2();
  const day1 = new Date("2026-12-28T10:00:00.000Z");
  bucket.resetOps();
  for (let i = 0; i < 500; i++) {
    await recordAnonUsage(bucket, 1000, i % 5 === 0, day1);
  }
  const uniquePutKeys = new Set(bucket.ops.filter((o) => o.op === "put").map((o) => o.key));
  assert.ok(uniquePutKeys.size <= ANON_USAGE_SHARDS);
  assert.equal(bucket.ops.filter((o) => o.op === "list").length, 0, "update does not list");
  assert.equal(bucket.store.size, uniquePutKeys.size);
  // Each update is get + put (plus rare CAS retries), never proportional to stored data.
  assert.ok(bucket.ops.length <= 500 * 2 + 50, `ops ${bucket.ops.length}`);

  bucket.resetOps();
  const summary = await anonUsageSummary(bucket, day1);
  assert.equal(bucket.ops.length, 1, "cap check is one R2 list");
  assert.equal(summary.daySessions, 100);
  assert.equal(summary.dayBytes, 500000);
  assert.equal(summary.totalBytes, 500000);

  // Next UTC day: day counters reset, total bytes carry over.
  const day2 = new Date("2026-12-29T00:00:01.000Z");
  assert.equal(utcDate(day1), "2026-12-28");
  assert.equal(utcDate(day2), "2026-12-29");
  await recordAnonUsage(bucket, 250, true, day2);
  const next = await anonUsageSummary(bucket, day2);
  assert.equal(next.daySessions, 1);
  assert.equal(next.dayBytes, 250);
  assert.equal(next.totalBytes, 500250);
  const sameOldDay = await anonUsageSummary(bucket, new Date("2026-12-28T23:59:59.000Z"));
  assert.ok(sameOldDay.daySessions <= 100, "updated shard moved to the new day");
});

test("concurrent shard update refusal retries instead of losing an increment", async () => {
  const bucket = new FakeR2();
  const day = new Date("2026-12-28T12:00:00.000Z");
  let refused = false;
  const origPut = bucket.put.bind(bucket);
  bucket.put = async (key, value, opts) => {
    if (!refused && key.startsWith("usage/shard/")) {
      refused = true;
      return null; // conditional write refused
    }
    return origPut(key, value, opts);
  };
  await recordAnonUsage(bucket, 777, true, day);
  assert.ok(refused);
  const summary = await anonUsageSummary(bucket, day);
  assert.equal(summary.daySessions, 1);
  assert.equal(summary.dayBytes, 777);
  assert.equal(summary.totalBytes, 777);
});

test("50-session list costs one bounded R2 list per session", async () => {
  const bucket = new FakeR2();
  const baseStart = Date.UTC(2026, 11, 28, 20, 0, 0);
  const roster = rosterMetadataValue([{ name: "Thraxx", class: "warrior" }]);
  for (let i = 0; i < 50; i++) {
    const raidId = (i + 1).toString(16).padStart(32, "0");
    const startMs = baseStart + i * 60_000;
    await putAnchorIfAbsent(bucket, { raidId, startMs, zone: "Ops Zone", fingerprint: "" });
    const log = syntheticLog("Ops Zone", `Boss ${i}`, "11/16/2026 20:00:00.000", 1000, 1);
    const summary = summarizeLog(log);
    await bucket.put(`raids/${raidId}/pulls/001.txt.gz`, new Uint8Array([1, 2, 3]), {
      customMetadata: pullMetadata({ ...summary, boss: `Boss ${i}`, zone: "Ops Zone" }, "a".repeat(64)),
    });
    await putRoster(bucket, raidId, 1, roster);
    await putHeartbeat(bucket, raidId, false, Date.now());
  }
  bucket.resetOps();
  const started = performance.now();
  const page = await listSessions(bucket, undefined, 50);
  const elapsed = performance.now() - started;
  assert.equal(page.sessions.length, 50);
  assert.ok(page.sessions.every((s) => s.live === true && s.roster.length === 1));
  const listOps = bucket.ops.filter((o) => o.op === "list").length;
  const otherOps = bucket.ops.filter((o) => o.op !== "list").length;
  assert.equal(otherOps, 40, "2 bounded backfill puts for each of the 20 capped legacy sessions");
  assert.equal(listOps, 52, "1 anchor list + 1 presence list + 50 per-raid lists carrying pulls, rosters and status");
  assert.ok(elapsed < 1000, `in-memory list took ${elapsed.toFixed(1)} ms`);
});

test("raid listing follows R2 cursors past 1000 keys and skips parsed/ keys", async () => {
  const bucket = new FakeR2();
  const raidId = "b".repeat(32);
  // Legacy parsed keys sort before pulls/ and must be skipped by startAfter.
  await bucket.put(`raids/${raidId}/parsed/legacy.json`, "legacy");
  await bucket.put(`raids/${raidId}/record.json`, JSON.stringify({ v: 1, created: "2026-01-01T00:00:00.000Z" }));
  for (let n = 1; n <= 600; n++) {
    const log = syntheticLog("Cursor Zone", `Boss ${n % 5}`, "11/16/2026 20:00:00.000", 1000, 1);
    const summary = summarizeLog(log);
    await bucket.put(`raids/${raidId}/pulls/${String(n).padStart(3, "0")}.txt.gz`, new Uint8Array([1]), {
      customMetadata: pullMetadata({ ...summary, boss: `Boss ${n % 5}`, zone: "Cursor Zone" }, "a".repeat(64)),
    });
    await putRoster(bucket, raidId, n, rosterMetadataValue([{ name: `Player${n}`, class: "warrior" }]));
  }
  await putHeartbeat(bucket, raidId, false, Date.now());
  await putAnchorIfAbsent(bucket, { raidId, startMs: Date.UTC(2026, 11, 28, 20, 0, 0), zone: "Cursor Zone", fingerprint: "" });
  bucket.resetOps();
  const page = await listSessions(bucket, undefined, 1);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].kills, 600, "all pulls survived pagination");
  assert.equal(page.sessions[0].roster.length, 40, "roster union capped at 40");
  assert.equal(page.sessions[0].live, true);
  const listOps = bucket.ops.filter((o) => o.op === "list");
  // 1 anchor list + 1 presence list + 2 per-raid lists (1202 keys in two pages);
  // legacy parsed key never listed.
  assert.equal(listOps.length, 4, JSON.stringify(listOps));
});

test("old raids do not add R2 work or roster parsing to a bounded session page", async () => {
  const bucket = new FakeR2();
  const oldStart = Date.UTC(2026, 10, 1, 20, 0, 0);
  const oldRoster = rosterMetadataValue([{ name: "OldPlayer", class: "mage" }]);
  for (let i = 0; i < 100; i++) {
    const raidId = (i + 1).toString(16).padStart(32, "0");
    await putAnchorIfAbsent(bucket, { raidId, startMs: oldStart + i * 60_000, zone: "Old Zone", fingerprint: "" });
    await bucket.put(`raids/${raidId}/pulls/001.txt.gz`, new Uint8Array([1]), {
      customMetadata: pullMetadata({ ...summarizeLog(syntheticLog("Old Zone", "Old Boss", "11/16/2026 20:00:00.000", 1000, 1)), boss: "Old Boss", zone: "Old Zone" }, "a".repeat(64)),
    });
    for (let n = 1; n <= 20; n++) {
      await bucket.put(`raids/${raidId}/rosters/${String(n).padStart(3, "0")}.json`, oldRoster, {
        customMetadata: { v: "1", r: oldRoster },
      });
    }
    await putHeartbeat(bucket, raidId, false, Date.now());
  }
  const newRaid = "f".repeat(32);
  await putAnchorIfAbsent(bucket, { raidId: newRaid, startMs: Date.UTC(2026, 11, 29, 20, 0, 0), zone: "New Zone", fingerprint: "" });
  await bucket.put(`raids/${newRaid}/pulls/001.txt.gz`, new Uint8Array([1]), {
    customMetadata: pullMetadata({ ...summarizeLog(syntheticLog("New Zone", "New Boss", "12/29/2026 20:00:00.000", 1000, 1)), boss: "New Boss", zone: "New Zone" }, "a".repeat(64)),
  });
  await putRoster(bucket, newRaid, 1, rosterMetadataValue([{ name: "NewPlayer", class: "priest" }]));
  await putHeartbeat(bucket, newRaid, false, Date.now());
  bucket.resetOps();
  const page = await listSessions(bucket, undefined, 1);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].raidId, newRaid);
  assert.equal(page.sessions[0].roster.length, 1);
  assert.equal(page.sessions[0].roster[0].name, "NewPlayer");
  // 1 anchor list + 1 presence list + 1 per-raid list; none of the 100 old
  // raids or their 2000 roster objects were listed or parsed.
  const listOps = bucket.ops.filter((o) => o.op === "list");
  assert.equal(listOps.length, 3, JSON.stringify(listOps));
  const writes = bucket.ops.filter((o) => o.op !== "list");
  assert.equal(writes.length, 2, "summary and live backfill writes only for the new raid");
  assert.ok(writes.every((o) => String(o.key).startsWith(`sessions/`) || String(o.key).startsWith("live/")));
  assert.ok(bucket.ops.every((o) => !String(o.prefix ?? o.key).includes("00000000000000000000000000000001")), "old raids untouched");
});

test("retry after record write failure is consistent and listed", async () => {
  const bucket = new FakeR2();
  const raidId = "2".repeat(32);
  const editKey = crypto.randomBytes(16).toString("hex");
  bucket.failPutOnce = (key) => key.startsWith("sessions/");
  await assert.rejects(
    () => simulateUpload(bucket, { raidId, editKey }),
    /injected put failure/,
  );
  assert.ok(bucket.store.has(`raids/${raidId}/pulls/001.txt.gz`));
  assert.equal((await listSessions(bucket, undefined)).sessions.length, 0);
  // Usage was recorded before the failed anchor write, so the retry only adds bytes.
  const beforeRetry = await anonUsageSummary(bucket);

  const retried = await simulateUpload(bucket, { raidId, editKey });
  const page = await listSessions(bucket, undefined);
  assert.equal(page.sessions.length, 1);
  const entry = page.sessions[0];
  assert.equal(entry.raidId, raidId);
  assert.equal(entry.zone, "Retry Zone");
  assert.deepEqual(entry.bosses, ["Retry Boss"]);
  assert.equal(entry.kills, 1);
  assert.equal(entry.totalFightMs, 1000);
  assert.equal(entry.fingerprint, retried.fingerprint);
  const check = await checkFingerprint(bucket, retried.fingerprint);
  assert.equal(check.duplicate, true);
  const afterRetry = await anonUsageSummary(bucket);
  assert.equal(afterRetry.daySessions, beforeRetry.daySessions, "session counted once");
});

test("heartbeat refuses old records, unclaimed raids and rate-limited requests without writing", async () => {
  const request = (raidId, key) => new Request(`http://127.0.0.1/api/raids/${raidId}/heartbeat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Edit-Key": key },
  });
  const envFor = (bucket) => ({ LOGS: bucket });
  const ownerBucket = new FakeR2();
  const ownerRaid = "8".repeat(32);
  await ownerBucket.put(`raids/${ownerRaid}/record.json`, JSON.stringify({ v: 1, created: "2026-01-01T00:00:00.000Z", owner: true }));
  await assert.rejects(() => authorizeHeartbeat(request(ownerRaid, "a".repeat(32)), envFor(ownerBucket), ownerRaid), (err) => {
    assert.equal(err.status, 403);
    return true;
  });
  const emptyBucket = new FakeR2();
  await assert.rejects(() => authorizeHeartbeat(request("9".repeat(32), "b".repeat(32)), envFor(emptyBucket), "9".repeat(32)), (err) => {
    assert.equal(err.status, 403);
    return true;
  });
  assert.equal(emptyBucket.ops.filter((o) => o.op === "put").length, 0, "unclaimed heartbeat writes nothing");
  const validBucket = new FakeR2();
  const validRaid = "a".repeat(32);
  await validBucket.put(`raids/${validRaid}/record.json`, JSON.stringify({ v: 1, created: "2026-01-01T00:00:00.000Z", editKeyHash: "b".repeat(64) }));
  const limitedEnv = {
    LOGS: validBucket,
    RATE_UPLOAD: { limit: async () => ({ success: false }) },
  };
  await assert.rejects(() => authorizeHeartbeat(request(validRaid, "a".repeat(32)), limitedEnv, validRaid), (err) => {
    assert.equal(err.status, 429);
    return true;
  });
});

test("old owner records and legacy pulls reject writes and claims in authorization", async () => {
  const envFor = (bucket) => ({ LOGS: bucket });
  const request = (raidId, key) => new Request(`http://127.0.0.1/api/raids/${raidId}/pulls/2`, {
    method: "PUT",
    headers: { "Content-Type": "application/gzip", "X-Edit-Key": key },
  });
  // Old owner record: owner:true and no editKeyHash.
  const ownerBucket = new FakeR2();
  const ownerRaid = "5".repeat(32);
  await ownerBucket.put(`raids/${ownerRaid}/record.json`, JSON.stringify({ v: 1, created: "2026-01-01T00:00:00.000Z", owner: true }));
  for (const key of ["a".repeat(32), "b".repeat(32)]) {
    await assert.rejects(() => authorizeUpload(request(ownerRaid, key), envFor(ownerBucket), ownerRaid), (err) => {
      assert.equal(err.status, 403);
      return true;
    });
  }
  // Legacy raid without a record but with existing pulls: cannot be claimed.
  const legacyBucket = new FakeR2();
  const legacyRaid = "6".repeat(32);
  await legacyBucket.put(`raids/${legacyRaid}/pulls/001.txt.gz`, new Uint8Array([1, 2, 3]));
  await assert.rejects(() => authorizeUpload(request(legacyRaid, "c".repeat(32)), envFor(legacyBucket), legacyRaid), (err) => {
    assert.equal(err.status, 403);
    return true;
  });
  // Read-only mode refuses all uploads, including an existing raid with the right key.
  const readOnlyBucket = new FakeR2();
  const readOnlyRaid = "7".repeat(32);
  await simulateUpload(readOnlyBucket, { raidId: readOnlyRaid, editKey: "d".repeat(32) });
  const readOnlyEnv = { LOGS: readOnlyBucket, PUBLIC_UPLOADS: "false" };
  await assert.rejects(() => authorizeUpload(request(readOnlyRaid, "d".repeat(32)), readOnlyEnv, readOnlyRaid), (err) => {
    assert.equal(err.status, 403);
    assert.match(err.message, /closed/);
    return true;
  });
});

test("retry repairs a fingerprint index lost after anchor creation", async () => {
  const bucket = new FakeR2();
  const raidId = "4".repeat(32);
  const editKey = crypto.randomBytes(16).toString("hex");
  bucket.failPutOnce = (key) => key.startsWith("fingerprints/");
  await assert.rejects(
    () => simulateUpload(bucket, { raidId, editKey }),
    /injected put failure/,
  );
  const retried = await simulateUpload(bucket, { raidId, editKey });
  assert.equal((await listSessions(bucket, undefined)).sessions.length, 1);
  const check = await checkFingerprint(bucket, retried.fingerprint);
  assert.equal(check.duplicate, true, "fingerprint repaired on retry");
  assert.equal(check.raidId, raidId);
});
