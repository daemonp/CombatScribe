// Shared cache unit tests: bounded R2 work per cache window, freshness bypass,
// error non-caching and fail-open behaviour.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { withSharedCache, invalidateSharedCache, sharedCacheKey } from "../src/cache.ts";
import {
  listRaidPulls,
  listSessions,
  putAnchorIfAbsent,
  putHeartbeat,
  putRoster,
} from "../src/sessions.ts";
import { pullMetadata, summarizeLog } from "../src/logmeta.ts";
import { rosterMetadataValue } from "../src/roster.ts";

function responseTtlSeconds(headers) {
  const cc = headers.get("cache-control") || "";
  if (/\bno-store\b/i.test(cc) || /\bprivate\b/i.test(cc)) return 0;
  const sm = /\bs-maxage=(\d+)/i.exec(cc);
  if (sm) return Number(sm[1]);
  const ma = /\bmax-age=(\d+)/i.exec(cc);
  if (ma) return Number(ma[1]);
  return 0;
}

class FakeCache {
  constructor(now = () => Date.now()) {
    this.store = new Map();
    this.fail = false;
    this.now = now;
  }
  async match(request) {
    if (this.fail) throw new Error("cache down");
    const entry = this.store.get(request.url);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.store.delete(request.url);
      return undefined;
    }
    return new Response(entry.body.slice(0), { status: entry.status, headers: entry.headers });
  }
  async put(request, response) {
    if (this.fail) throw new Error("cache down");
    const headers = new Headers(response.headers);
    const ttl = responseTtlSeconds(headers);
    if (ttl <= 0) return;
    const body = await response.clone().arrayBuffer();
    this.store.set(request.url, {
      body,
      status: response.status,
      headers,
      expiresAt: this.now() + ttl * 1000,
    });
  }
  async delete(request) {
    if (this.fail) throw new Error("cache down");
    return this.store.delete(request.url);
  }
}

class FakeR2 {
  constructor() {
    this.store = new Map();
    this.ops = [];
    this.seq = 0;
  }
  resetOps() { this.ops = []; }
  async put(key, value, opts = {}) {
    this.ops.push({ op: "put", key });
    const existing = this.store.get(key);
    const cond = opts.onlyIf;
    if (cond instanceof Headers && cond.get("If-None-Match") === "*" && existing) return null;
    let body;
    if (typeof value === "string") body = Uint8Array.from(Buffer.from(value, "utf8"));
    else if (value instanceof Uint8Array) body = Uint8Array.from(value);
    else body = new Uint8Array(await new Response(value).arrayBuffer());
    const obj = {
      key, body, etag: crypto.createHash("md5").update(Buffer.from(body)).digest("hex"),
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
    this.ops.push({ op: "list", key: opts.prefix ?? "" });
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

function syntheticLog(zone, boss, start = "11/16/2026 20:00:00.000", dur = 1000, success = 1) {
  const text =
    `${start}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
    `${start}  ZONE_CHANGE,1,"${zone}",1\n` +
    `${start}  ENCOUNTER_START,1,"${boss}",1,5,1\n` +
    `${start}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
    `${start}  ENCOUNTER_END,1,"${boss}",1,5,${success},${dur}\n`;
  return Buffer.from(text, "utf8");
}

async function seedRaid(bucket) {
  const raidId = "c".repeat(32);
  await putAnchorIfAbsent(bucket, { raidId, startMs: Date.UTC(2026, 11, 28, 20, 0, 0), zone: "Cache Zone", fingerprint: "" });
  await bucket.put(`raids/${raidId}/pulls/001.txt.gz`, new Uint8Array([1]), {
    customMetadata: pullMetadata({ ...summarizeLog(syntheticLog("Cache Zone", "Cache Boss")), boss: "Cache Boss", zone: "Cache Zone" }, "a".repeat(64)),
  });
  await putRoster(bucket, raidId, 1, JSON.stringify([["CachePlayer", "priest"]]));
  await putHeartbeat(bucket, raidId, true, Date.now());
  return raidId;
}

function sessionsCompute(bucket) {
  return async () => {
    const page = await listSessions(bucket, undefined, 20);
    const res = new Response(JSON.stringify(page), {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
    return res;
  };
}

test("50 viewers inside the cache window share one R2 read set", async () => {
  const bucket = new FakeR2();
  await seedRaid(bucket);
  const cache = new FakeCache();
  let computeCount = 0;
  const compute = sessionsCompute(bucket);
  const call = (url) => withSharedCache(new Request(url), cache, async () => {
    computeCount++;
    return compute();
  });
  bucket.resetOps();
  const first = await call("https://raids.example.test/api/sessions");
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-cache"), "MISS");
  assert.equal(first.headers.get("cache-control"), "public, max-age=0, s-maxage=15");
  assert.equal(first.headers.get("cache-tag"), "sessions");
  const opsAfterWarm = bucket.ops.length;
  assert.equal(opsAfterWarm, 5, "1 anchor list + 1 presence list + 1 per-raid list + summary and live backfill writes");
  const results = await Promise.all(Array.from({ length: 49 }, () => call("https://raids.example.test/api/sessions")));
  assert.equal(results.length, 49);
  for (const res of results) {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-cache"), "HIT");
    const body = await res.json();
    assert.equal(body.sessions.length, 1);
    assert.equal(body.sessions[0].roster[0].name, "CachePlayer");
    assert.equal(body.sessions[0].live, false);
  }
  assert.equal(computeCount, 1, "one origin computation for 50 viewers");
  assert.equal(bucket.ops.length, opsAfterWarm, "no extra R2 operations on cache hits");
  // Cache key is canonical across hosts for the same Worker.
  const otherHost = await call("http://127.0.0.1:8787/api/sessions");
  assert.equal(otherHost.headers.get("x-cache"), "HIT");
  assert.equal(computeCount, 1);
  // Browser cache-control request headers do not disable the shared cache.
  const noCacheReq = new Request("https://raids.example.test/api/sessions", {
    headers: { "Cache-Control": "no-cache", Pragma: "no-cache" },
  });
  const browserLike = await withSharedCache(noCacheReq, cache, async () => {
    computeCount++;
    return compute();
  });
  assert.equal(browserLike.headers.get("x-cache"), "HIT");
  assert.equal(computeCount, 1);
});

test("raid list cache carries its raid tag and 15 s ttl", async () => {
  const cache = new FakeCache();
  let calls = 0;
  const raidId = "d".repeat(32);
  for (let i = 0; i < 2; i++) {
    const res = await withSharedCache(new Request(`https://example.test/api/raids/${raidId}`), cache, async () => {
      calls++;
      return new Response(JSON.stringify({ pulls: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-tag"), `sessions,raid-${raidId}`);
    assert.equal(res.headers.get("cache-control"), "public, max-age=0, s-maxage=15");
    assert.equal(res.headers.get("x-cache"), i === 0 ? "MISS" : "HIT");
  }
  assert.equal(calls, 1);
});

test("fresh bypass, errors are not cached, invalidation and fail-open", async () => {
  const bucket = new FakeR2();
  await seedRaid(bucket);
  let clock = 1_800_000_000_000;
  const cache = new FakeCache(() => clock);
  const compute = sessionsCompute(bucket);
  let computeCount = 0;
  // Error response is never stored.
  const errCache = new FakeCache();
  for (let i = 0; i < 2; i++) {
    const res = await withSharedCache(new Request("https://example.test/api/sessions"), errCache, async () => {
      computeCount++;
      return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
    });
    assert.equal(res.status, 500);
  }
  assert.equal(computeCount, 2);
  assert.equal(errCache.store.size, 0);

  // Fresh query skips cache read and write; a normal hit still serves the old entry.
  const warm = await withSharedCache(new Request("https://example.test/api/sessions"), cache, async () => {
    computeCount++;
    return compute();
  });
  assert.equal(warm.headers.get("x-cache"), "MISS");
  const before = computeCount;
  const fresh = await withSharedCache(new Request("https://example.test/api/sessions?fresh=123"), cache, async () => {
    computeCount++;
    return compute();
  });
  assert.equal(fresh.headers.get("x-cache"), null);
  assert.equal(computeCount, before + 1);
  const hit = await withSharedCache(new Request("https://example.test/api/sessions"), cache, async () => {
    computeCount++;
    return compute();
  });
  assert.equal(hit.headers.get("x-cache"), "HIT");
  assert.equal(computeCount, before + 1);

  // Entry lives for 15 seconds, then expires and recomputes.
  clock += 14_000;
  const stillWarm = await withSharedCache(new Request("https://example.test/api/sessions"), cache, async () => {
    computeCount++;
    return compute();
  });
  assert.equal(stillWarm.headers.get("x-cache"), "HIT");
  assert.equal(computeCount, before + 1);
  clock += 2_000;
  const expired = await withSharedCache(new Request("https://example.test/api/sessions"), cache, async () => {
    computeCount++;
    return compute();
  });
  assert.equal(expired.headers.get("x-cache"), "MISS");
  assert.equal(computeCount, before + 2);

  // A thrown origin error is not cached.
  const errorCache = new FakeCache(() => clock);
  await assert.rejects(
    withSharedCache(new Request("https://example.test/api/sessions"), errorCache, async () => {
      throw new Error("origin down");
    }),
    /origin down/,
  );
  assert.equal(errorCache.store.size, 0);

  // Non-200 responses are not cached either.
  const notFoundCache = new FakeCache(() => clock);
  for (let i = 0; i < 2; i++) {
    const res = await withSharedCache(new Request("https://example.test/api/sessions"), notFoundCache, async () => {
      computeCount++;
      return new Response("{}", { status: 404, headers: { "Cache-Control": "no-store" } });
    });
    assert.equal(res.status, 404);
  }
  assert.equal(notFoundCache.store.size, 0);

  // Explicit invalidation removes both list and raid entries and purges
  // Workers Cache tags when ctx.cache is available.
  const raidKey = sharedCacheKey(`/api/raids/${"c".repeat(32)}`);
  await cache.put(raidKey, new Response("{}", {
    status: 200,
    headers: { "Cache-Control": "public, max-age=0, s-maxage=15", "Cache-Tag": "sessions,raid-" + "c".repeat(32) },
  }));
  const purged = [];
  const purger = {
    async purge(options) {
      purged.push(options);
      return { success: true, errors: [] };
    },
  };
  await invalidateSharedCache(cache, "c".repeat(32), purger);
  assert.equal(cache.store.size, 0);
  assert.deepEqual(purged, [{ tags: ["sessions", "raid-" + "c".repeat(32)] }]);

  // Fail open: cache errors fall back to origin.
  const broken = new FakeCache(() => clock);
  broken.fail = true;
  const started = computeCount;
  const r1 = await withSharedCache(new Request("https://example.test/api/sessions"), broken, async () => {
    computeCount++;
    return compute();
  });
  assert.equal(r1.status, 200);
  assert.equal(computeCount, started + 1);
  const r2 = await withSharedCache(new Request("https://example.test/api/sessions"), null, async () => {
    computeCount++;
    return compute();
  });
  assert.equal(r2.status, 200);
  assert.equal(computeCount, started + 2);
});
test("raid list uses one R2 list for pulls, rosters and status and ignores legacy keys", async () => {
  const bucket = new FakeR2();
  const raidId = "e".repeat(32);
  const liveAt = Date.now();
  await putAnchorIfAbsent(bucket, { raidId, startMs: Date.UTC(2026, 11, 28, 20, 0, 0), zone: "Single List Zone", fingerprint: "" });
  // Legacy key layout is never read after migration.
  await bucket.put(`rosters/${raidId}/001.json`, rosterMetadataValue([{ name: "Legacy", class: "mage" }]), {
    customMetadata: { v: "1", r: rosterMetadataValue([{ name: "Legacy", class: "mage" }]) },
  });
  await bucket.put(`heartbeats/${raidId}.json`, "{}", {
    customMetadata: { v: "1", at: String(liveAt), ended: "0" },
  });
  await bucket.put("raids/" + "0".repeat(32) + "/pulls/001.txt.gz", new Uint8Array([1]), {
    customMetadata: pullMetadata({ ...summarizeLog(syntheticLog("Old Zone", "Old Boss")), boss: "Old Boss", zone: "Old Zone" }, "a".repeat(64)),
  });
  for (let n = 1; n <= 2; n++) {
    await bucket.put(`raids/${raidId}/pulls/${String(n).padStart(3, "0")}.txt.gz`, new Uint8Array([n]), {
      customMetadata: pullMetadata({ ...summarizeLog(syntheticLog("Single List Zone", `Boss ${n}`)), boss: `Boss ${n}`, zone: "Single List Zone" }, "b".repeat(64)),
    });
    await putRoster(bucket, raidId, n, rosterMetadataValue([
      { name: `Warrior${n}`, class: "warrior" },
      { name: `Druid${n}`, class: "druid" },
    ]));
  }
  await putHeartbeat(bucket, raidId, false, liveAt);
  bucket.resetOps();
  const body = await listRaidPulls(bucket, raidId);
  assert.equal(bucket.ops.filter((o) => o.op === "list").length, 1, "single list covers pulls, rosters and status");
  assert.equal(bucket.ops.length, 1, "no extra reads");
  assert.equal(body.pulls.length, 2);
  assert.deepEqual(body.pulls[0].roster, [
    { name: "Druid1", class: "druid" },
    { name: "Warrior1", class: "warrior" },
  ]);
  assert.deepEqual(body.pulls[1].roster, [
    { name: "Druid2", class: "druid" },
    { name: "Warrior2", class: "warrior" },
  ]);
  assert.equal(body.live, true);
  assert.equal(body.heartbeatAt, liveAt);
  assert.equal(body.heartbeatEnded, false);
  assert.ok(body.now >= liveAt);
  assert.ok(!JSON.stringify(body).includes("Legacy"), "legacy roster object ignored");
});
