// Abuse limits, PUBLIC_UPLOADS switch, owner exemption and throttling.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { startWorker, TOKEN } from "./server.mjs";
import { MAX_ANON_SESSIONS_PER_DAY } from "../src/limits.ts";

function gz(buf) {
  return zlib.gzipSync(buf);
}

function hit() {
  return crypto.randomBytes(16).toString("hex");
}

function synth(zone, boss, success = 1, dur = 60000, ts = "11/16/2026 20:00:00.000") {
  return Buffer.from(
    `${ts}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${ts}  ZONE_CHANGE,1,"${zone}",1\n` +
      `${ts}  ENCOUNTER_START,1,"${boss}",1,5,1\n` +
      `${ts}  ENCOUNTER_END,1,"${boss}",1,5,${success},${dur}\n`,
    "utf8",
  );
}

async function put(base, raidId, n, key, body, opts = {}) {
  const headers = { "Content-Type": "application/gzip" };
  if (opts.ip) headers["CF-Connecting-IP"] = opts.ip;
  if (key !== null) headers["X-Edit-Key"] = key;
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (!opts.token) {
    headers["X-Pull-Result"] = opts.result || "kill";
    headers["X-Pull-Duration-Ms"] = String(opts.duration ?? 60000);
    headers["X-Pull-End"] = "1";
    headers["X-Pull-Fingerprint"] = crypto.createHash("sha256").update(body).digest("hex");
  }
  const res = await fetch(`${base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers,
    body,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json, headers: res.headers };
}

async function getJson(base, path) {
  const res = await fetch(base + path);
  return { status: res.status, json: await res.json() };
}

let limitedServer;
let closedServer;

after(async () => {
  if (limitedServer) await limitedServer.stop();
  if (closedServer) await closedServer.stop();
});

test("PUBLIC_UPLOADS=false closes anonymous uploads but keeps the owner token working", async () => {
  closedServer = await startWorker({ vars: { PUBLIC_UPLOADS: "false" } });
  const base = closedServer.base;
  const cfg = await getJson(base, "/api/config");
  assert.deepEqual(cfg.json, { uploadsOpen: false });
  const raidId = hit();
  const key = hit();
  const closed = await put(base, raidId, 1, key, gz(synth("Closed Zone", "Closed Boss")), { ip: "192.0.2.1" });
  assert.equal(closed.status, 403);
  assert.equal(closed.json.error, "public uploads are closed");
  assert.ok(!closed.text.includes(key));
  const pulls = await getJson(base, `/api/raids/${raidId}`);
  assert.deepEqual(pulls.json.pulls, []);
  const ownerRaid = hit();
  const ok = await put(base, ownerRaid, 1, null, gz(synth("Owner Zone", "Owner Boss")), { token: TOKEN });
  assert.equal(ok.status, 201);
  const list = await getJson(base, "/api/sessions");
  assert.ok(list.json.sessions.some((s) => s.raidId === ownerRaid));
  assert.ok(!list.json.sessions.some((s) => s.raidId === raidId));
  await closedServer.stop();
  closedServer = null;
});

test("rate limits and daily session cap fail closed; owner is exempt", { timeout: 180000 }, async () => {
  limitedServer = await startWorker();
  const base = limitedServer.base;
  const body = gz(synth("Limit Zone", "Limit Boss"));
  const body2 = gz(synth("Limit Zone", "Limit Boss", 0, 1000));

  // Create limit: 10 new anonymous raids per minute per hashed IP.
  const limitedIp = "203.0.113.10";
  let created = 0;
  let lastRaid = null;
  let lastNameKey = null;
  for (let i = 0; i < 10; i++) {
    const raidId = hit();
    const key = hit();
    const res = await put(base, raidId, 1, key, body, { ip: limitedIp });
    assert.equal(res.status, 201, `create ${i}`);
    created++;
    lastRaid = raidId;
    lastNameKey = key;
  }
  assert.equal(created, 10);
  const eleventh = await put(base, hit(), 1, hit(), body, { ip: limitedIp });
  assert.equal(eleventh.status, 429);
  assert.equal(eleventh.json.error, "too many new sessions; try again later");
  assert.equal(eleventh.headers.get("retry-after"), "60");
  // Existing raid still accepts uploads from that IP (upload quota is separate).
  const existing = await put(base, lastRaid, 2, lastNameKey, body2, { ip: limitedIp, result: "wipe", duration: 1000 });
  assert.equal(existing.status, 201);

  // Upload limit: 120 uploads per minute per hashed IP (including the first).
  const uploadIp = "203.0.113.11";
  const rateRaid = hit();
  const rateKey = hit();
  const seed = await put(base, rateRaid, 1, rateKey, body, { ip: uploadIp });
  assert.equal(seed.status, 201);
  for (let n = 2; n <= 120; n++) {
    const res = await put(base, rateRaid, n, rateKey, body, { ip: uploadIp });
    assert.equal(res.status, 201, `upload ${n}`);
  }
  const over = await put(base, rateRaid, 121, rateKey, body, { ip: uploadIp });
  assert.equal(over.status, 429);
  assert.equal(over.json.error, "too many uploads; try again later");
  // Same raid from another IP still works.
  const otherIp = await put(base, rateRaid, 121, rateKey, body, { ip: "203.0.113.12" });
  assert.equal(otherIp.status, 201);

  // Fill the daily anonymous session cap with fresh IPs.
  const existingBefore = await getJson(base, "/api/sessions");
  let capHit = null;
  let ipN = 20;
  for (let i = 0; i < MAX_ANON_SESSIONS_PER_DAY + 5; i++) {
    const ip = `203.0.114.${ipN++}`;
    const raidId = hit();
    const res = await put(base, raidId, 1, hit(), body, { ip });
    if (res.status === 403) {
      capHit = res;
      break;
    }
    assert.equal(res.status, 201, `cap fill ${i}`);
  }
  assert.ok(capHit, "daily session cap was hit");
  assert.equal(capHit.status, 403);
  assert.equal(capHit.json.error, "daily anonymous session limit reached");
  assert.ok(existingBefore.json.sessions.length >= 11);
  // Existing raid upload still allowed after the session cap.
  const postCapExisting = await put(base, rateRaid, 122, rateKey, body, { ip: "203.0.113.13" });
  assert.equal(postCapExisting.status, 201);

  // Owner token remains exempt from the cap and can create a new session.
  const exemptRaid = hit();
  const exempt = await put(base, exemptRaid, 1, null, gz(synth("Exempt Zone", "Exempt Boss", 1, 1000, "12/31/2026 23:00:00.000")), { token: TOKEN });
  assert.equal(exempt.status, 201);
  const list = await getJson(base, "/api/sessions");
  assert.ok(list.json.sessions.some((s) => s.raidId === exemptRaid));
});
