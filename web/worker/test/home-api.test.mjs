// Integration tests for public sessions, edit keys, records, paging,
// metadata limits, helper/browser pull parity and streaming memory.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn, execFileSync } from "node:child_process";
import { startWorker, testdataDir, workerDir } from "./server.mjs";
import { EXAMPLE_BUCKET } from "./config.mjs";
import { PULLCUT_SOURCE } from "../src/client/pullcut.ts";
import { metadataSize, pullMetadata, summarizeLog, cleanMetaText } from "../src/logmeta.ts";
import {
  MAX_GZIP_BYTES,
  MAX_METADATA_TOTAL_BYTES,
  MAX_RAW_BYTES,
} from "../src/limits.ts";

const fixture = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));
const sfk = fs.readFileSync(path.join(testdataDir, "sfk_boss_tail.txt"));

function gz(buf) {
  return zlib.gzipSync(buf);
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function hit() {
  return crypto.randomBytes(16).toString("hex");
}

let ipCounter = 1;
function nextIp() {
  const n = ipCounter++;
  return `198.51.100.${(n % 250) + 1}`;
}

function syntheticLog({
  zone = "Test Zone",
  boss = "Test Boss",
  start = "11/16/2026 20:00:00.000",
  dur = 60000,
  success = 1,
  id = 100,
  extra = "",
} = {}) {
  return Buffer.from(
    `${start}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${start}  ZONE_CHANGE,1,"${zone}",1\n` +
      `${start}  ENCOUNTER_START,${id},"${boss}",1,5,1\n` +
      `${start}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
      extra +
      `${start}  ENCOUNTER_END,${id},"${boss}",1,5,${success},${dur}\n`,
    "utf8",
  );
}

async function read(res) {
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

async function get(base, pathname) {
  return read(await fetch(base + pathname));
}

function uploaderHeaders(body, opts = {}) {
  if (opts.noHeaders) return {};
  let raw;
  try { raw = zlib.gunzipSync(body); } catch { raw = body; }
  const summary = summarizeLog(raw);
  return {
    "X-Pull-Result": opts.result || (summary.result || "kill"),
    "X-Pull-Duration-Ms": String(opts.duration ?? (summary.validEncounter ? summary.durationMs : 60000)),
    "X-Pull-End": "1",
    "X-Pull-Fingerprint": opts.fingerprint || sha256(raw),
  };
}

async function putAnon(base, raidId, n, key, body, opts = {}) {
  const headers = { "Content-Type": "application/gzip", "CF-Connecting-IP": opts.ip ?? nextIp() };
  if (key !== null) headers["X-Edit-Key"] = key;
  if (opts.origin) headers.Origin = opts.origin;
  Object.assign(headers, uploaderHeaders(body, opts));
  if (opts.headers) Object.assign(headers, opts.headers);
  return read(
    await fetch(`${base}/api/raids/${raidId}/pulls/${n}`, {
      method: "PUT",
      headers,
      body: body,
    }),
  );
}

async function allSessions(base, limit = 20) {
  const out = [];
  let cursor = null;
  let pages = 0;
  for (;;) {
    const u = new URL(base + "/api/sessions");
    if (limit) u.searchParams.set("limit", String(limit));
    if (cursor) u.searchParams.set("cursor", cursor);
    const res = await read(await fetch(u));
    assert.equal(res.status, 200);
    out.push(...res.json.sessions);
    pages++;
    cursor = res.json.nextCursor;
    if (!cursor) break;
    assert.ok(pages < 100, "paging did not terminate");
  }
  return { sessions: out, pages };
}

let server;

before(async () => {
  server = await startWorker();
});

after(async () => {
  if (server) await server.stop();
});

test("upload creates a session record, edit key controls writes, cross-origin refused", async () => {
  const raidId = hit();
  const key = hit();
  const log = syntheticLog({ zone: "Public Keep", boss: "Gate Warden", dur: 120000 });
  const first = await putAnon(server.base, raidId, 1, key, gz(log));
  assert.equal(first.status, 201);
  assert.ok(!first.text.includes(key), "edit key leaked in PUT response");

  const list = await get(server.base, "/api/sessions");
  assert.equal(list.status, 200);
  const found = list.json.sessions.find((s) => s.raidId === raidId);
  assert.ok(found, "session listed");
  assert.equal(found.zone, "Public Keep");
  assert.deepEqual(found.bosses, ["Gate Warden"]);
  assert.equal(found.kills, 1);
  assert.equal(found.wipes, 0);
  assert.equal(found.totalFightMs, 120000);
  assert.equal(found.link, `/r/${raidId}`);
  assert.equal(found.fingerprint, sha256(log));
  assert.ok(!list.text.includes(key), "edit key leaked in session list");
  for (const r of [first, list]) {
    for (const [, value] of r.headers) {
      assert.ok(!value.includes(key), "edit key leaked in response header");
    }
  }

  const check = await get(server.base, `/api/sessions/check?fp=${found.fingerprint}`);
  assert.equal(check.status, 200);
  assert.deepEqual(check.json, { duplicate: true, raidId, link: `/r/${raidId}` });
  assert.ok(!check.text.includes(key));
  const noDup = await get(server.base, `/api/sessions/check?fp=${"0".repeat(64)}`);
  assert.deepEqual(noDup.json, { duplicate: false });
  assert.equal((await get(server.base, "/api/sessions/check?fp=nope")).status, 400);

  // Another browser with a different edit key cannot change the raid.
  const otherKey = hit();
  const denied = await putAnon(server.base, raidId, 2, otherKey, gz(syntheticLog({ boss: "Other" })));
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, "forbidden");
  assert.ok(!denied.text.includes(otherKey) && !denied.text.includes(key));
  const noKey = await putAnon(server.base, raidId, 2, null, gz(log));
  assert.equal(noKey.status, 403);

  // Cross-origin writes are refused even with the right key.
  const evil = await putAnon(server.base, raidId, 2, key, gz(log), { origin: "https://evil.example" });
  assert.equal(evil.status, 403);
  assert.match(evil.json.error, /cross-origin/);
  const sameOrigin = await putAnon(server.base, raidId, 2, key, gz(syntheticLog({ boss: "Gate Warden", success: 0, dur: 30000 })), {
    origin: server.base,
  });
  assert.equal(sameOrigin.status, 201);

  // A second pull updates the aggregate: one kill, one wipe, total time 150s.
  let page = await get(server.base, "/api/sessions");
  let rec = page.json.sessions.find((s) => s.raidId === raidId);
  assert.equal(rec.kills, 1);
  assert.equal(rec.wipes, 1);
  assert.equal(rec.totalFightMs, 150000);

  // The holder of the raid's edit key can replace a pull.
  // Wrong keys, including another session's key, never modify the raid.
  const replace = await putAnon(server.base, raidId, 2, key, gz(syntheticLog({ boss: "Gate Warden", success: 1, dur: 30000 })));
  assert.equal(replace.status, 201);
  page = await get(server.base, "/api/sessions");
  rec = page.json.sessions.find((s) => s.raidId === raidId);
  assert.equal(rec.kills, 2);
  assert.equal(rec.wipes, 0);
  assert.ok(!page.text.includes(key) && !page.text.includes(otherKey));
  assert.ok(!server.output().includes(key), "edit key leaked in worker output");
});

test("creation race: two browsers racing for one raid id, only one wins and stores a pull", async () => {
  const raidId = hit();
  const keyA = hit();
  const keyB = hit();
  const log = syntheticLog({ zone: "Race Zone", boss: "Race Boss" });
  const [a, b] = await Promise.all([
    putAnon(server.base, raidId, 1, keyA, gz(log)),
    putAnon(server.base, raidId, 1, keyB, gz(log)),
  ]);
  const statuses = [a.status, b.status].sort((x, y) => x - y);
  assert.deepEqual(statuses, [201, 403]);
  const winnerKey = a.status === 201 ? keyA : keyB;
  const loserKey = a.status === 201 ? keyB : keyA;
  const pulls = await get(server.base, `/api/raids/${raidId}`);
  assert.equal(pulls.json.pulls.length, 1);

  const winnerNext = await putAnon(server.base, raidId, 2, winnerKey, gz(syntheticLog({ zone: "Race Zone", boss: "Race Boss", success: 0 })));
  assert.equal(winnerNext.status, 201);
  const loserNext = await putAnon(server.base, raidId, 2, loserKey, gz(log));
  assert.equal(loserNext.status, 403);
});

test("uploads require complete summary headers and an ENCOUNTER_START in the log prefix; failures store nothing", async () => {
  const missingStart = [
    "11/16/2026 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n",
    "11/16/2026 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n" +
      '11/16/2026 20:01:00.000  ENCOUNTER_END,1,"Boss",1,5,1,60000\n',
  ];
  for (const [i, text] of missingStart.entries()) {
    const raidId = hit();
    const key = hit();
    const body = Buffer.from(text, "utf8");
    const res = await putAnon(server.base, raidId, 1, key, gz(body));
    assert.equal(res.status, 400, `case ${i}`);
    assert.match(res.json.error, /ENCOUNTER_START/);
    const pulls = await get(server.base, `/api/raids/${raidId}`);
    assert.deepEqual(pulls.json.pulls, []);
    const list = await get(server.base, "/api/sessions");
    assert.ok(!list.json.sessions.some((s) => s.raidId === raidId));
    assert.ok(!res.text.includes(key));
  }
  // Uploads without summary headers are rejected, including start-only logs.
  const noHeadersRaid = hit();
  const log = syntheticLog();
  const noHeaders = await putAnon(server.base, noHeadersRaid, 1, hit(), gz(log), { noHeaders: true });
  assert.equal(noHeaders.status, 400);
  assert.equal(noHeaders.json.error, "uploads require pull summary headers");
  const pullsAfter = await get(server.base, `/api/raids/${noHeadersRaid}`);
  assert.deepEqual(pullsAfter.json.pulls, []);
  // Partial header sets are rejected.
  const partialRaid = hit();
  const partial = await putAnon(server.base, partialRaid, 1, hit(), gz(log), { headers: { "X-Pull-End": "" } });
  assert.equal(partial.status, 400);
  // A start-only log with all four summary headers stores the declared summary.
  const startRaid = hit();
  const key = hit();
  const startOnly = Buffer.from(
    "11/16/2026 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n" +
      '11/16/2026 20:00:00.000  ENCOUNTER_START,1,"Only Start",1,5,1\n',
    "utf8",
  );
  const started = await putAnon(server.base, startRaid, 1, key, gz(startOnly));
  assert.equal(started.status, 201);
  const listed = (await get(server.base, `/api/raids/${startRaid}`)).json.pulls[0];
  assert.equal(listed.boss, "Only Start");
  assert.equal(listed.result, "kill");
  assert.equal(listed.durationMs, 60000);
});

test("streaming PUT metadata and fingerprint are identical across request-body chunk splits", async () => {
  const log = syntheticLog({ zone: "Chunk Zone", boss: "Chunk Boss", dur: 61000 });
  const compressed = gz(log);
  const expectedFp = sha256(log);
  const raidA = hit();
  const raidB = hit();
  // Use raw fetch with duplex for the two chunk sizes.
  async function sendChunked(raidId, chunkSize) {
    const stream = new ReadableStream({
      start(controller) {
        for (let off = 0; off < compressed.length; off += chunkSize) {
          controller.enqueue(compressed.subarray(off, Math.min(compressed.length, off + chunkSize)));
        }
        controller.close();
      },
    });
    const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/gzip",
        "X-Edit-Key": hit(),
        "CF-Connecting-IP": nextIp(),
        "X-Pull-Result": "kill",
        "X-Pull-Duration-Ms": "61000",
        "X-Pull-End": "1",
        "X-Pull-Fingerprint": expectedFp,
      },
      body: stream,
      duplex: "half",
    });
    return read(res);
  }
  for (const [raidId, chunkSize] of [[raidA, 3], [raidB, 999]]) {
    const res = await sendChunked(raidId, chunkSize);
    assert.equal(res.status, 201, res.text);
  }
  const list = await get(server.base, "/api/sessions");
  for (const raidId of [raidA, raidB]) {
    const rec = list.json.sessions.find((s) => s.raidId === raidId);
    assert.ok(rec);
    assert.equal(rec.zone, "Chunk Zone");
    assert.deepEqual(rec.bosses, ["Chunk Boss"]);
    assert.equal(rec.kills, 1);
    assert.equal(rec.totalFightMs, 61000);
    assert.equal(rec.fingerprint, expectedFp);
  }
});

test("streaming summary parser matches one-shot parsing at every chunk boundary", async () => {
  const { LogSummaryStream } = await import("../src/logmeta.ts");
  const logs = [
    fixture,
    sfk,
    syntheticLog({ zone: "Split Zone", boss: "Split Boss", dur: 12345, success: 0 }),
    syntheticLog({ zone: "Long Zone " + "é".repeat(50000), boss: "Long Boss " + "z".repeat(50000) }),
    Buffer.from("11/16/2026 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\r\n" +
      '11/16/2026 20:00:00.000  ZONE_CHANGE,1,"CRLF Zone",1\r\n' +
      '11/16/2026 20:00:00.000  ENCOUNTER_START,7,"CRLF Boss",1,5,1\r\n' +
      '11/16/2026 20:00:01.000  ENCOUNTER_END,7,"CRLF Boss",1,5,1,1000', "utf8"),
  ];
  for (const bytes of logs) {
    const expected = summarizeLog(bytes);
    for (const chunkSize of [1, 2, 3, 7, 31, 257, 4096, bytes.length]) {
      const stream = new LogSummaryStream();
      for (let off = 0; off < bytes.length; off += chunkSize) {
        stream.push(bytes.subarray(off, Math.min(bytes.length, off + chunkSize)));
      }
      assert.deepEqual(stream.finish(), expected, `chunk ${chunkSize}`);
    }
  }
});

test("script payloads in zone and boss stay JSON data and round-trip in the list", async () => {
  const raidId = hit();
  const key = hit();
  const payload = '<img src=x onerror=alert(1)></script><script>alert(2)</script>';
  const log = syntheticLog({ zone: payload, boss: payload });
  const res = await putAnon(server.base, raidId, 1, key, gz(log));
  assert.equal(res.status, 201);
  assert.match(res.headers.get("content-type"), /application\/json/);
  const list = await get(server.base, "/api/sessions");
  const rec = list.json.sessions.find((s) => s.raidId === raidId);
  assert.equal(rec.zone, payload);
  assert.deepEqual(rec.bosses, [payload]);
  const home = await read(await fetch(server.base + "/"));
  assert.equal(home.status, 200);
  assert.ok(!home.text.includes("onerror=alert(1)"), "home shell embeds untrusted data");
  assert.ok(!home.text.includes(raidId), "home shell embeds raid ids");
});

test("metadata limits: very long and multibyte names are truncated safely below 8 KB", async () => {
  const raidId = hit();
  const key = hit();
  const longZone = "Zóne-".repeat(4000);
  const longBoss = "Böss-".repeat(4000);
  const log = syntheticLog({ zone: longZone, boss: longBoss });
  const res = await putAnon(server.base, raidId, 1, key, gz(log));
  assert.equal(res.status, 201);
  const list = await get(server.base, "/api/sessions");
  const rec = list.json.sessions.find((s) => s.raidId === raidId);
  assert.ok(rec.zone.length < 600, `zone length ${rec.zone.length}`);
  assert.ok(rec.bosses[0].length < 600, `boss length ${rec.bosses[0].length}`);
  assert.ok(!rec.zone.includes("\ufffd"));
  const summary = summarizeLog(log);
  const meta = pullMetadata(summary, "a".repeat(64));
  assert.ok(metadataSize(meta) <= 8192, `metadata size ${metadataSize(meta)}`);
  assert.ok(metadataSize(meta) <= MAX_METADATA_TOTAL_BYTES);
  assert.ok(cleanMetaText("a".repeat(10000)).length <= 512);
  assert.ok(cleanMetaText("é".repeat(10000)).length <= 512);
  assert.ok(!cleanMetaText("a\nb\tc").includes("\n"));
});

test("paging sessions is newest first and terminates with R2 cursors", { timeout: 180000 }, async () => {
  const baseTime = Date.UTC(2026, 0, 1, 0, 0, 0);
  // Stay within the daily session cap while covering several pages.
  const total = 80;
  for (let i = 0; i < total; i++) {
    const raidId = hit();
    const d = new Date(baseTime + i * 60000);
    const mm = d.getUTCMonth() + 1;
    const dd = d.getUTCDate();
    const hh = String(d.getUTCHours()).padStart(2, "0");
    const mi = String(d.getUTCMinutes()).padStart(2, "0");
    const ts = `${mm}/${dd}/2026 ${hh}:${mi}:00.000`;
    const log = syntheticLog({
      zone: "Paging Zone",
      boss: `Boss ${i}`,
      start: ts,
      dur: 1000 + i,
      success: i % 7 === 0 ? 0 : 1,
    });
    const res = await putAnon(server.base, raidId, 1, hit(), gz(log));
    assert.equal(res.status, 201, `session ${i}`);
  }
  // One session with two pulls proves aggregation of kills/wipes/time.
  const multi = hit();
  const multiKey = hit();
  assert.equal((await putAnon(server.base, multi, 1, multiKey, gz(syntheticLog({
    zone: "Multi Zone", boss: "Multi Boss", start: "12/01/2026 10:00:00.000", dur: 10000, success: 1,
  })))).status, 201);
  assert.equal((await putAnon(server.base, multi, 2, multiKey, gz(syntheticLog({
    zone: "Multi Zone", boss: "Multi Boss", start: "12/01/2026 10:05:00.000", dur: 20000, success: 0,
  })))).status, 201);

  const { sessions, pages } = await allSessions(server.base, 20);
  assert.ok(sessions.length >= total + 1, `sessions ${sessions.length}`);
  assert.ok(pages >= 5, `pages ${pages}`);
  const unique = new Set(sessions.map((s) => s.raidId));
  assert.equal(unique.size, sessions.length);
  // The newest session sits at the top and aggregates two pulls.
  assert.equal(sessions[0].raidId, multi);
  assert.equal(sessions[0].kills, 1);
  assert.equal(sessions[0].wipes, 1);
  assert.equal(sessions[0].totalFightMs, 30000);
  for (let i = 1; i < sessions.length; i++) {
    assert.ok(sessions[i - 1].startMs >= sessions[i].startMs, `out of order at ${i}`);
  }
  // A smaller page size still walks every session without duplicates.
  const small = await allSessions(server.base, 7);
  assert.equal(small.sessions.length, sessions.length);
  assert.ok(small.pages >= Math.ceil(sessions.length / 7));
});

test("helper and browser cut the same fixture into byte-identical raw pulls", { timeout: 30000 }, async (t) => {
  const helperBin = path.resolve(import.meta.dirname, "..", "..", "helper", "out", "helper");
  if (!fs.existsSync(helperBin)) {
    t.skip("helper binary not built; run web/helper/build.sh to include this parity test");
    return;
  }
  const source = PULLCUT_SOURCE
    .replace("__MAX_RAW_BYTES__", String(MAX_RAW_BYTES))
    .replace("__MAX_GZIP_BYTES__", String(MAX_GZIP_BYTES));
  const cut = new Function(source + "; return CslPullCut;")();

  // A synthetic log that exercises the context caps: >64 summons and >256
  // combatants before the pull, then a far-future final summon/combatant.
  const capLines = [
    "11/16/2026 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1",
    '11/16/2026 20:00:00.000  ZONE_CHANGE,1,"Cap Zone",1',
  ];
  for (let i = 0; i < 80; i++) {
    capLines.push(`11/16/2026 20:00:00.000  SPELL_SUMMON,Player-1,"Tester",0x511,0x80000000,Pet-${i},"Pet${i}",0x1114,0x80000000,883,"Call Pet",0x1`);
  }
  for (let i = 0; i < 300; i++) {
    capLines.push(`11/16/2026 20:00:00.000  COMBATANT_INFO,Player-${i},0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26`);
  }
  capLines.push('11/16/2026 20:00:01.000  ENCOUNTER_START,1,"Cap Boss",1,5,1');
  capLines.push("11/16/2026 20:00:01.000  SWING_DAMAGE,Player-1,\"Tester\",0x511,0x80000000,Creature-1,\"Target\",0xa48,0x80,1,2,3");
  capLines.push('11/16/2026 20:00:02.000  ENCOUNTER_END,1,"Cap Boss",1,5,1,1000');
  const capLog = Buffer.from(capLines.join("\n") + "\n", "utf8");

  for (const [label, bytes] of [["context", fixture], ["sfk", sfk], ["caps", capLog]]) {
    const received = [];
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "POST" && /\/heartbeat$/.test(req.url)) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, state: "live", serverNow: Date.now() }));
          return;
        }
        if (req.method !== "PUT") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        received.push({ url: req.url, raw: zlib.gunzipSync(Buffer.concat(chunks)) });
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, pull: received.length, size: 0, etag: '"x"' }));
      });
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cs-helper-parity-"));
    const logs = path.join(tmp, "logs");
    fs.mkdirSync(logs);
    fs.writeFileSync(path.join(logs, "WoWCombatLog.txt"), bytes);
    const state = path.join(tmp, "state");
    fs.mkdirSync(state);
    const child = spawn(
      helperBin,
      ["stream", logs, "--url", `http://127.0.0.1:${srv.address().port}`, "--from-start"],
      { env: { ...process.env, XDG_STATE_HOME: state, HOME: tmp }, stdio: ["ignore", "ignore", "pipe"] },
    );
    try {
      const deadline = Date.now() + 8000;
      while (received.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(received.length >= 1, `${label}: helper uploaded`);
    } finally {
      try { child.kill("SIGKILL"); } catch {}
      srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    const browserPulls = [];
    const cutter = cut.createCutter({ onPull: (p) => browserPulls.push(p) });
    for (let i = 0; i < bytes.length; i += 37) cutter.push(bytes.subarray(i, i + 37));
    cutter.finish();
    assert.equal(browserPulls.length, 1, `${label}: browser pull count`);
    assert.equal(received[0].raw.length, browserPulls[0].bytes.length, `${label}: length`);
    assert.ok(Buffer.from(received[0].raw).equals(Buffer.from(browserPulls[0].bytes)), `${label}: byte-identical`);
    assert.equal(
      browserPulls[0].boss,
      label === "context" ? "The Ashen Warden" : label === "sfk" ? "Razorclaw the Butcher" : "Cap Boss",
    );
    assert.equal(browserPulls[0].complete, true);
  }
});

function putR2Object(persistDir, key, bytes) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cs-r2-put-"));
  const file = path.join(tmp, "object");
  fs.writeFileSync(file, bytes);
  try {
    execFileSync(
      path.join(workerDir, "node_modules", ".bin", "wrangler"),
      ["r2", "object", "put", `${EXAMPLE_BUCKET}/${key}`, "--local", "--persist-to", persistDir, "--file", file,
        "--content-type", "application/gzip"],
      { cwd: workerDir, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, stdio: "ignore" },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("legacy raid without a record stays viewable but rejects writes and claims", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cs-legacy-"));
  const raidId = hit();
  const log = syntheticLog({ zone: "Legacy Zone", boss: "Legacy Boss", dur: 45000 });
  putR2Object(tmp, `raids/${raidId}/pulls/001.txt.gz`, gz(log));
  const legacy = await startWorker({ stateDir: tmp });
  try {
    // Legacy pulls remain readable and listed for the raid.
    const pulls = await get(legacy.base, `/api/raids/${raidId}`);
    assert.deepEqual(pulls.json.pulls.map((p) => p.pull), [1]);
    const rawRes = await fetch(`${legacy.base}/api/raids/${raidId}/pulls/1/raw`);
    assert.equal(rawRes.status, 200);
    assert.deepEqual(zlib.gunzipSync(Buffer.from(await rawRes.arrayBuffer())), log);
    const sessionList = await get(legacy.base, "/api/sessions");
    assert.ok(!sessionList.json.sessions.some((s) => s.raidId === raidId), "no anchor means not in sessions");
    // Re-claiming or modifying the legacy raid is refused and stores nothing.
    for (const [n, body] of [[2, syntheticLog({ zone: "Legacy Zone", boss: "New Boss" })], [1, log]]) {
      const denied = await putAnon(legacy.base, raidId, n, hit(), gz(body));
      assert.equal(denied.status, 403, `legacy ${n}`);
      assert.equal(denied.json.error, "forbidden");
    }
    const after = await get(legacy.base, `/api/raids/${raidId}`);
    assert.deepEqual(after.json.pulls.map((p) => p.pull), [1]);
  } finally {
    await legacy.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("old owner record stays listed and viewable but rejects writes and re-uploads", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cs-owner-record-"));
  const raidId = hit();
  const log1 = syntheticLog({ zone: "Old Zone", boss: "Old Boss", start: "11/16/2026 20:00:00.000", dur: 10000, success: 1 });
  const key = hit();
  // Create a valid session first so its anchor and pull exist.
  const first = await startWorker({ stateDir: tmp });
  let listedBefore;
  try {
    const up = await putAnon(first.base, raidId, 1, key, gz(log1));
    assert.equal(up.status, 201);
    listedBefore = (await get(first.base, "/api/sessions")).json.sessions.find((s) => s.raidId === raidId);
    assert.ok(listedBefore);
  } finally {
    await first.stop();
  }
  // Replace the record with the old owner shape (no editKeyHash).
  const record = JSON.stringify({ v: 1, created: new Date().toISOString(), owner: true });
  putR2Object(tmp, `raids/${raidId}/record.json`, record);
  const legacy = await startWorker({ stateDir: tmp });
  try {
    const list = await get(legacy.base, "/api/sessions");
    const found = list.json.sessions.find((s) => s.raidId === raidId);
    assert.ok(found, "old owner record session stays listed");
    assert.equal(found.bosses[0], "Old Boss");
    assert.deepEqual(found.roster, [], "old records have no roster");
    const pulls = await get(legacy.base, `/api/raids/${raidId}`);
    assert.deepEqual(pulls.json.pulls.map((p) => p.pull), [1]);
    assert.deepEqual(pulls.json.pulls[0].roster, []);
    const rawRes = await fetch(`${legacy.base}/api/raids/${raidId}/pulls/1/raw`);
    assert.equal(rawRes.status, 200);
    assert.deepEqual(zlib.gunzipSync(Buffer.from(await rawRes.arrayBuffer())), log1);
    const denied = await putAnon(legacy.base, raidId, 2, hit(), gz(syntheticLog({ zone: "Old Zone", boss: "New Boss" })));
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error, "forbidden");
    const replace = await putAnon(legacy.base, raidId, 1, hit(), gz(log1));
    assert.equal(replace.status, 403);
    const after = await get(legacy.base, `/api/raids/${raidId}`);
    assert.deepEqual(after.json.pulls.map((p) => p.pull), [1]);
  } finally {
    await legacy.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("browser cutter streams a 500 MB generated log with bounded memory", { timeout: 180000 }, async () => {
  const source = PULLCUT_SOURCE
    .replace("__MAX_RAW_BYTES__", String(MAX_RAW_BYTES))
    .replace("__MAX_GZIP_BYTES__", String(MAX_GZIP_BYTES));
  const cut = new Function(source + "; return CslPullCut;")();
  let pulls = 0;
  let oversized = 0;
  const cutter = cut.createCutter({
    onPull: (p) => { pulls++; p.bytes = null; },
    onOversized: () => { oversized++; },
  });
  const filler = Array.from({ length: 240 }, (_, i) =>
    `11/16/2026 20:00:00.000  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3,4,5,6,7,8,9,10,${i}\n`,
  ).join("");
  const chunkText =
    "11/16/2026 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n" +
    '11/16/2026 20:00:00.000  ZONE_CHANGE,1,"Memory Zone",1\n' +
    '11/16/2026 20:00:00.000  ENCOUNTER_START,1,"Memory Boss",1,5,1\n' +
    filler +
    '11/16/2026 20:00:10.000  ENCOUNTER_END,1,"Memory Boss",1,5,1,10000\n';
  const chunk = Buffer.from(chunkText, "utf8");
  const target = 500 * 1024 * 1024;
  const iterations = Math.ceil(target / chunk.length);
  const baseline = process.memoryUsage().heapUsed;
  let peak = baseline;
  const started = Date.now();
  for (let i = 0; i < iterations; i++) {
    cutter.push(chunk);
    if (i % 200 === 0) {
      const used = process.memoryUsage().heapUsed;
      if (used > peak) peak = used;
    }
  }
  cutter.finish();
  const finalHeap = process.memoryUsage().heapUsed;
  if (finalHeap > peak) peak = finalHeap;
  const growthMb = (peak - baseline) / (1024 * 1024);
  assert.ok(oversized === 0, "no chunks should be oversized");
  assert.ok(pulls >= 1000, `pulls ${pulls}`);
  assert.ok(growthMb < 120, `heap growth ${growthMb.toFixed(1)} MB`);
  assert.ok(Date.now() - started < 120000, "streaming finished in time");
});
