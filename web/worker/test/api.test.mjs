import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { exampleConfig, exampleConfigText } from "./config.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.resolve(here, "..");
const repoDir = path.resolve(workerDir, "..");
const testdata = path.join(repoDir, "parser", "testdata");

// Obviously fake local-only token, passed to wrangler dev with --var.
const TOKEN = "test-token-not-a-secret-dummy";
const OTHER_TOKEN = "not-the-token-dummy";
const RAID = "0123456789abcdef0123456789abcdef";
const RAID2 = "abcdef0123456789abcdef0123456789";
const MISSING_RAID = "ffffffffffffffffffffffffffffffff";

const sfk = fs.readFileSync(path.join(testdata, "sfk_boss_tail.txt"));
const acl = fs.readFileSync(path.join(testdata, "acl_fenrus_pull.txt"));
const context = fs.readFileSync(path.join(testdata, "context_prefix_pull.txt"));
const sfkExpected = fs.readFileSync(path.join(testdata, "sfk_boss_tail.expected.json"), "utf8");
const aclExpected = fs.readFileSync(path.join(testdata, "acl_fenrus_pull.expected.json"), "utf8");
const contextExpected = fs.readFileSync(path.join(testdata, "context_prefix_pull.expected.json"), "utf8");

function gz(buf) {
  return zlib.gzipSync(buf);
}

let server;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function startWorker() {
  const port = await getFreePort();
  const inspectorPort = await getFreePort();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-live-test-state-"));
  const testConfig = exampleConfig();
  delete testConfig.$schema;
  if (testConfig.dev) delete testConfig.dev.host;
  delete testConfig.routes;
  testConfig.main = path.join(workerDir, "src", "index.ts");
  const configPath = path.join(stateDir, "wrangler.test.json");
  fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2));
  const bin = path.join(workerDir, "node_modules", ".bin", "wrangler");
  const child = spawn(
    bin,
    [
      "dev",
      "--config", configPath,
      "--ip", "127.0.0.1",
      "--port", String(port),
      "--inspector-port", String(inspectorPort),
      "--log-level", "none",
      "--show-interactive-dev-session=false",
      "--persist-to", stateDir,
      "--var", `INGEST_TOKEN:${TOKEN}`,
    ],
    {
      cwd: workerDir,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
    },
  );
  let output = "";
  child.stdout.on("data", (d) => { output += d.toString(); });
  child.stderr.on("data", (d) => { output += d.toString(); });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`wrangler dev exited early: ${output.slice(-2000)}`);
    }
    try {
      const res = await fetch(`${base}/api/raids/${"0".repeat(32)}`);
      if (res.status === 200) {
        await res.text();
        break;
      }
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      throw new Error(`wrangler dev did not start: ${output.slice(-2000)}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  function descendantPids(rootPid) {
    // wrangler spawns workerd children; collect them before tearing wrangler
    // down so none are left listening after the suite exits.
    try {
      const out = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
      const children = new Map();
      for (const line of out.trim().split("\n")) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
        if (!children.has(ppid)) children.set(ppid, []);
        children.get(ppid).push(pid);
      }
      const found = [];
      const queue = [rootPid];
      while (queue.length) {
        const pid = queue.shift();
        for (const kid of children.get(pid) ?? []) {
          found.push(kid);
          queue.push(kid);
        }
      }
      return found;
    } catch {
      return [];
    }
  }

  async function stop() {
    const tree = [child.pid, ...descendantPids(child.pid)];
    const signalAll = (sig) => {
      for (const pid of tree) {
        try { process.kill(pid, sig); } catch {}
      }
      try { process.kill(-child.pid, sig); } catch {}
    };
    signalAll("SIGINT");
    for (let i = 0; i < 30 && child.exitCode === null; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    signalAll("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    signalAll("SIGKILL");
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
  return { base, stop };
}

before(async () => {
  server = await startWorker();
});

after(async () => {
  if (server) await server.stop();
});

function putPull(raidId, n, body, token = TOKEN, extraHeaders = {}) {
  const headers = { "Content-Type": "application/gzip", ...extraHeaders };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  return fetch(`${server.base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers,
    body,
  });
}

// Simple fetch helpers that don't double-read bodies.
async function read(res) {
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

async function put(raidId, n, body, token = TOKEN) {
  return read(await putPull(raidId, n, body, token));
}

async function get(url) {
  return read(await fetch(url));
}

function isChromiumAvailable() {
  try {
    execFileSync("chromium", ["--version"], { stdio: "ignore", timeout: 10000 });
    return true;
  } catch {
    return false;
  }
}

function chromiumDom(url) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cs-live-chromium-"));
  try {
    return execFileSync(
      "chromium",
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        `--user-data-dir=${profile}`,
        "--virtual-time-budget=6000",
        "--dump-dom",
        url,
      ],
      { encoding: "utf8", timeout: 45000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
    );
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

test("upload, list, parse (cache miss then hit), and re-upload replaces", async () => {
  // Upload Shadowfang Keep boss pull.
  let res = await put(RAID, 1, gz(sfk));
  assert.equal(res.status, 201);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.pull, 1);
  assert.ok(res.json.size > 0);

  // List shows pull 1 only.
  res = await get(`${server.base}/api/raids/${RAID}`);
  assert.equal(res.status, 200);
  assert.equal(res.json.pulls.length, 1);
  assert.equal(res.json.pulls[0].pull, 1);
  const firstEtag = res.json.pulls[0].etag;
  assert.ok(firstEtag);
  assert.ok(!Number.isNaN(Date.parse(res.json.pulls[0].uploaded)));

  // First parse: cache miss, exact parser JSON.
  res = await get(`${server.base}/api/raids/${RAID}/pulls/1`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cache"), "miss");
  assert.match(res.headers.get("content-type"), /^application\/json/);
  assert.equal(res.text, sfkExpected);
  assert.equal(res.json.encounter.name, "Razorclaw the Butcher");

  // Second parse: cache hit, same body.
  res = await get(`${server.base}/api/raids/${RAID}/pulls/1`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cache"), "hit");
  assert.equal(res.text, sfkExpected);

  // Re-upload a different pull to the same slot: replaces, new etag, cache miss.
  res = await put(RAID, 1, gz(acl));
  assert.equal(res.status, 201);
  res = await get(`${server.base}/api/raids/${RAID}`);
  assert.equal(res.json.pulls.length, 1);
  assert.notEqual(res.json.pulls[0].etag, firstEtag);

  res = await get(`${server.base}/api/raids/${RAID}/pulls/1`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cache"), "miss");
  assert.equal(res.text, aclExpected);
  assert.equal(res.json.encounter.name, "Fenrus the Devourer");

  res = await get(`${server.base}/api/raids/${RAID}/pulls/1`);
  assert.equal(res.headers.get("x-cache"), "hit");
  assert.equal(res.text, aclExpected);

  // Re-upload the first pull again: old etag resurfaces, parsed body is fresh for it.
  res = await put(RAID, 1, gz(sfk));
  assert.equal(res.status, 201);
  res = await get(`${server.base}/api/raids/${RAID}/pulls/1`);
  assert.equal(res.status, 200);
  assert.equal(res.text, sfkExpected);
});

test("auth: PUT requires the exact bearer token", async () => {
  const cases = [
    [null, 401],
    ["wrong-token-dummy", 401],
    ["test-token-not-a-secret-dummy-extra", 401],
    ["", 401],
    [OTHER_TOKEN, 401],
  ];
  for (const [token, status] of cases) {
    const res = await put(RAID2, 7, gz(sfk), token);
    assert.equal(res.status, status, `token ${JSON.stringify(token)}`);
    assert.equal(res.json.error, "unauthorized");
  }
  // Wrong scheme.
  let raw = await fetch(`${server.base}/api/raids/${RAID2}/pulls/7`, {
    method: "PUT",
    headers: { Authorization: `Basic ${TOKEN}`, "Content-Type": "application/gzip" },
    body: gz(sfk),
  });
  assert.equal(raw.status, 401);
  raw = await fetch(`${server.base}/api/raids/${RAID2}/pulls/7`, {
    method: "PUT",
    headers: { Authorization: `bearer ${TOKEN}`, "Content-Type": "application/gzip" },
    body: gz(sfk),
  });
  assert.equal(raw.status, 401);

  // Unauthenticated PUT is 401 even when the raid id is invalid.
  const badIdNoAuth = await put("not-a-raid-id", 1, gz(sfk), null);
  assert.equal(badIdNoAuth.status, 401);

  // Nothing was stored by the rejected uploads.
  let list = await get(`${server.base}/api/raids/${RAID2}`);
  assert.deepEqual(list.json.pulls, []);

  // Correct token works.
  const ok = await put(RAID2, 7, gz(sfk));
  assert.equal(ok.status, 201);
  list = await get(`${server.base}/api/raids/${RAID2}`);
  assert.deepEqual(list.json.pulls.map((p) => p.pull), [7]);
});

test("bad raid ids, pull numbers, methods and unknown routes", async () => {
  const badIds = [
    "0".repeat(31),
    "0".repeat(33),
    "0123456789ABCDEF0123456789abcdef",
    "g123456789abcdef0123456789abcdef",
    "0123456789abcdef0123456789abcde-",
    "..%2f..%2f..%2f..%2f..%2f..%2f..%2f",
  ];
  for (const id of badIds) {
    let res = await get(`${server.base}/api/raids/${id}`);
    assert.equal(res.status, 400, `list ${id}`);
    res = await get(`${server.base}/api/raids/${id}/pulls/1`);
    assert.equal(res.status, 400, `parse ${id}`);
    res = await get(`${server.base}/r/${id}`);
    assert.equal(res.status, 400, `report ${id}`);
    res = await put(id, 1, gz(sfk));
    assert.equal(res.status, 400, `put ${id}`);
  }

  const badPulls = ["0", "1000", "01", "000", "abc", "1.5", "-1", "1%20"];
  for (const n of badPulls) {
    let res = await put(RAID2, n, gz(sfk));
    assert.equal(res.status, 400, `put pull ${n}`);
    res = await get(`${server.base}/api/raids/${RAID2}/pulls/${n}`);
    assert.equal(res.status, 400, `get pull ${n}`);
  }

  // Boundary pull numbers are valid.
  assert.equal((await put(RAID2, 999, gz(sfk))).status, 201);
  assert.equal((await get(`${server.base}/api/raids/${RAID2}/pulls/999`)).status, 200);

  // Missing pull in an existing raid is 404.
  let res = await get(`${server.base}/api/raids/${RAID2}/pulls/123`);
  assert.equal(res.status, 404);
  assert.equal(res.json.error, "pull not found");

  // Unknown raid lists no pulls; there is no route that lists raids.
  res = await get(`${server.base}/api/raids/${MISSING_RAID}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.pulls, []);

  for (const p of ["/api/raids", "/api", "/raids", "/index.html"]) {
    res = await get(`${server.base}${p}`);
    assert.equal(res.status, 404, `path ${p}`);
  }

  res = await read(await fetch(`${server.base}/api/raids/${RAID2}`, { method: "POST" }));
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "GET");

  res = await read(await fetch(`${server.base}/api/raids/${RAID2}/pulls/1`, { method: "DELETE" }));
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "GET, PUT");

  res = await get(`${server.base}/api/raids/${RAID2}/pulls/1/extra`);
  assert.equal(res.status, 404);
});

test("rejects bad gzip, invalid UTF-8, non-Forever logs and empty uploads", async () => {
  const badRaid = "11111111111111111111111111111111";
  let res = await put(badRaid, 1, Buffer.from("this is not gzip data"));
  assert.equal(res.status, 400);
  assert.equal(res.json.error, "invalid gzip");

  res = await put(badRaid, 1, gz(sfk).subarray(0, 40));
  assert.equal(res.status, 400);
  assert.equal(res.json.error, "invalid gzip");

  const badUtf8 = Buffer.from(sfk);
  badUtf8[badUtf8.indexOf("Player1-Realm")] = 0xff;
  res = await put(badRaid, 1, gz(badUtf8));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /not valid UTF-8/);

  res = await put(badRaid, 1, gz(Buffer.from("hello world, not a combat log\n")));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /not a WoW Forever combat log/);

  res = await put(badRaid, 1, gz(Buffer.alloc(0)));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /empty/);

  res = await read(await fetch(`${server.base}/api/raids/${badRaid}/pulls/1`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: Buffer.alloc(0),
  }));
  assert.equal(res.status, 400);

  // None of the rejected uploads were stored.
  res = await get(`${server.base}/api/raids/${badRaid}`);
  assert.deepEqual(res.json.pulls, []);
  res = await get(`${server.base}/api/raids/${badRaid}/pulls/1`);
  assert.equal(res.status, 404);
});

test("caps compressed uploads at 8 MiB and decompressed logs at 32 MiB", async () => {
  const bombRaid = "22222222222222222222222222222222";
  // 32 MiB + 1 byte of zeros compresses to ~32 KB.
  const bomb = gz(Buffer.alloc(32 * 1024 * 1024 + 1, 0x30));
  assert.ok(bomb.length < 100 * 1024);
  let res = await put(bombRaid, 1, bomb);
  assert.equal(res.status, 413);
  assert.match(res.json.error, /decompressed log exceeds 32 MiB/);

  res = await get(`${server.base}/api/raids/${bombRaid}`);
  assert.deepEqual(res.json.pulls, []);

  // Compressed body over 8 MiB is rejected before decompression.
  const huge = Buffer.alloc(8 * 1024 * 1024 + 1, 0x41);
  res = await put(bombRaid, 1, huge);
  assert.equal(res.status, 413);
  assert.match(res.json.error, /compressed upload exceeds 8 MiB/);

  // Same limit without a Content-Length header (chunked request body).
  const stream = new ReadableStream({
    start(controller) {
      const chunk = new Uint8Array(1024 * 1024).fill(0x41);
      for (let i = 0; i < 9; i++) controller.enqueue(chunk);
      controller.close();
    },
  });
  const raw = await fetch(`${server.base}/api/raids/${bombRaid}/pulls/1`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: stream,
    duplex: "half",
  });
  const body = await raw.json();
  assert.equal(raw.status, 413);
  assert.match(body.error, /compressed upload exceeds 8 MiB/);

  res = await get(`${server.base}/api/raids/${bombRaid}`);
  assert.deepEqual(res.json.pulls, []);
});

test("accepts a pull over the old 16 MiB cap and parses it under the 32 MiB cap", async () => {
  const raidId = "77777777777777777777777777777777";
  const header = "11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18\n";
  const start = '11/16/2026 23:10:56.6371  ENCOUNTER_START,9999,"Synthetic Boss",1,5,33\n';
  const end = '11/16/2026 23:10:57.6371  ENCOUNTER_END,9999,"Synthetic Boss",1,5,1,1000\n';
  const fillLine = " ".repeat(100000) + "\n";
  const rawLog = header + start + fillLine.repeat(176) + end;
  assert.ok(rawLog.length > 16 * 1024 * 1024 && rawLog.length < 32 * 1024 * 1024);
  const up = await put(raidId, 1, gz(Buffer.from(rawLog, "utf8")));
  assert.equal(up.status, 201);
  const parsed = await get(`${server.base}/api/raids/${raidId}/pulls/1`);
  assert.equal(parsed.status, 200);
  assert.equal(parsed.headers.get("x-cache"), "miss");
  assert.equal(parsed.json.encounter.name, "Synthetic Boss");
});

test("streaming PUT validates gzip across small request-body chunks", async () => {
  const raidId = "88888888888888888888888888888888";
  const gzBytes = gz(context);
  const stream = new ReadableStream({
    start(controller) {
      for (let off = 0; off < gzBytes.length; off += 7) {
        controller.enqueue(gzBytes.subarray(off, Math.min(gzBytes.length, off + 7)));
      }
      controller.close();
    },
  });
  const raw = await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/gzip" },
    body: stream,
    duplex: "half",
  });
  const body = await raw.json();
  assert.equal(raw.status, 201, JSON.stringify(body));
  const parsed = await get(`${server.base}/api/raids/${raidId}/pulls/1`);
  assert.equal(parsed.status, 200);
  assert.equal(parsed.text, contextExpected);
});

test("PUT rejects invalid UTF-8 split at chunk and stream end boundaries", async () => {
  const raidId = "99999999999999999999999999999999";
  const good = context;
  // End the stream with a lone lead byte and no newline: an incomplete UTF-8
  // sequence in a pending final line.
  const badEnd = Buffer.concat([good.subarray(0, good.length - 1), Buffer.from([0xc3])]);
  let res = await put(raidId, 1, gz(badEnd));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /not valid UTF-8/);

  // Invalid byte after a newline mid-stream.
  const mid = Buffer.from(good);
  const pos = mid.indexOf(Buffer.from("SWING_DAMAGE"));
  assert.ok(pos > 0);
  const badMid = Buffer.concat([mid.subarray(0, pos), Buffer.from([0xff]), mid.subarray(pos + 1)]);
  res = await put(raidId, 1, gz(badMid));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /not valid UTF-8/);

  const list = await get(`${server.base}/api/raids/${raidId}`);
  assert.deepEqual(list.json.pulls, []);
});

test("prefix pull: zone and earlier pet summon survive in the parsed JSON", async () => {
  const raidId = "33333333333333333333333333333333";
  const up = await put(raidId, 1, gz(context));
  assert.equal(up.status, 201);
  const res = await get(`${server.base}/api/raids/${raidId}/pulls/1`);
  assert.equal(res.status, 200);
  assert.equal(res.text, contextExpected);
  assert.equal(res.json.encounter.zone, "sepulcher of the ashen vow");
  assert.deepEqual(res.json.petOwners, { Sharptooth: "Kael'thar" });
  assert.ok(!("attempt" in res.json.encounter));
  assert.equal(res.json.players.find((p) => p.name === "Mírelle").overhealing, 27300);
  assert.equal(res.json.players.find((p) => p.name === "Mírelle").damageTaken, 0);
  assert.ok(Array.isArray(res.json.players[0].abilities) && res.json.players[0].abilities.length > 0);
  assert.ok(Array.isArray(res.json.players[0].healingAbilities) && res.json.players[0].healingAbilities.length > 0);
  assert.ok(Array.isArray(res.json.deaths) && res.json.deaths.length === 1);
  const death = res.json.deaths[0];
  assert.equal(death.player, "Mírelle");
  assert.equal(death.t, 55);
  assert.equal(death.killer, null);
  assert.equal(death.ability, null);
  assert.equal(death.amount, null);
  assert.ok(Array.isArray(death.recap) && death.recap.length === 1);
  assert.equal(res.json.encounter.year, 2026);
  assert.ok(Array.isArray(res.json.buffs) && res.json.buffs.length === 1);
  assert.ok(Array.isArray(res.json.interrupts) && res.json.interrupts.length === 2);
  assert.ok(Array.isArray(res.json.dispels) && res.json.dispels.length === 1);
  assert.ok(Array.isArray(res.json.consumables));
  assert.ok(res.json.timeline.buckets.length > 0 && res.json.timeline.buckets.length <= 300);
  assert.equal(
    res.json.timeline.buckets.reduce((a, b) => a + b[1], 0),
    res.json.players.reduce((a, p) => a + p.damage, 0),
  );
  assert.equal(
    res.json.timeline.buckets.reduce((a, b) => a + b[2], 0),
    res.json.players.reduce((a, p) => a + p.effectiveHealing, 0),
  );
});

test("class icon assets are served same-origin and unknown ones are 404", async () => {
  const icon = await fetch(`${server.base}/assets/class-icons/mage.png`);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get("content-type"), "image/png");
  const bytes = new Uint8Array(await icon.arrayBuffer());
  assert.deepEqual(Array.from(bytes.slice(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
  const unknownIcon = await fetch(`${server.base}/assets/class-icons/unknown.png`);
  assert.equal(unknownIcon.status, 200);
  assert.equal(unknownIcon.headers.get("content-type"), "image/png");
  assert.deepEqual(Array.from(new Uint8Array(await unknownIcon.arrayBuffer()).slice(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal((await fetch(`${server.base}/assets/class-icons/nope.png`)).status, 404);
  assert.equal((await fetch(`${server.base}/assets/class-icons/mage.png`, { method: "POST" })).status, 405);
  const favicon = await fetch(`${server.base}/favicon.svg`);
  assert.equal(favicon.status, 200);
  assert.equal(favicon.headers.get("content-type"), "image/svg+xml");
  const svg = await favicon.text();
  assert.ok(svg.startsWith("<svg") && svg.includes("</svg>"));
  assert.equal((await fetch(`${server.base}/favicon.svg`, { method: "POST" })).status, 405);
});

test("http requests outside localhost are redirected with 308 to https", async () => {
  const port = Number(new URL(server.base).port);
  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: `/r/${RAID}`, method: "GET", headers: { Host: "example.com" } },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode, location: res.headers.location }));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(status.status, 308);
  assert.ok(status.location, "redirect needs a Location header");
  assert.ok(status.location.endsWith(`/r/${RAID}`), status.location);
  assert.match(status.location, /^https?:\/\/example\.com\//);
  // Localhost is served normally over http.
  const local = await fetch(`${server.base}/r/${RAID}`);
  assert.equal(local.status, 200);
  await local.text();
});

test("HTML/script payload in player names is returned as JSON data only", async () => {
  const raidId = "44444444444444444444444444444444";
  const xss = Buffer.from(
    sfk.toString("utf8")
      .split("Player3-Realm-Normal-EU").join("<img src=x onerror=alert(1)>")
      .split("Player4-Realm-Normal-EU").join("<script>alert(2)</script>"),
    "utf8",
  );
  const up = await put(raidId, 1, gz(xss));
  assert.equal(up.status, 201);
  const res = await get(`${server.base}/api/raids/${raidId}/pulls/1`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^application\/json/);
  assert.ok(res.headers.get("x-content-type-options") === "nosniff");
  const names = res.json.players.map((p) => p.name);
  assert.ok(names.includes("<img src=x onerror=alert(1)>"), `names: ${names.join(", ")}`);
  assert.ok(names.includes("<script>alert(2)</script>"), `names: ${names.join(", ")}`);

  // Report HTML itself never embeds the raid id or any log data.
  const page = await get(`${server.base}/r/${raidId}`);
  assert.equal(page.status, 200);
  assert.ok(!page.text.includes(raidId));
  assert.ok(!page.text.includes("onerror=alert(1)"));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(page.text));
  assert.ok(page.text.includes("textContent"));
});

test("report page headers: strict CSP with nonce, noindex, no-referrer", async () => {
  const res = await fetch(`${server.base}/r/${RAID}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const csp = res.headers.get("content-security-policy");
  assert.ok(csp);
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(csp.includes("connect-src 'self'"));
  const nonceMatch = /script-src 'nonce-([0-9a-f]+)'/.exec(csp);
  assert.ok(nonceMatch, csp);
  assert.ok(csp.includes(`style-src 'nonce-${nonceMatch[1]}'`));
  assert.ok(csp.includes("img-src 'self'"));
  assert.ok(csp.includes("font-src 'self'"));
  assert.ok(!csp.includes("img-src 'none'"));
  assert.ok(!csp.includes("unsafe-inline"));
  assert.ok(html.includes(`<script nonce="${nonceMatch[1]}">`));
  assert.ok(html.includes(`<style nonce="${nonceMatch[1]}">`));
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.match(res.headers.get("x-robots-tag") ?? "", /noindex/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.match(res.headers.get("content-type"), /^text\/html/);
  assert.ok(html.includes('name="robots" content="noindex, nofollow"'));
  assert.ok(html.includes('name="referrer" content="no-referrer"'));
  assert.ok(html.includes('<link rel="icon" type="image/svg+xml" href="/favicon.svg">'));
  // A second request gets a different nonce.
  const res2 = await fetch(`${server.base}/r/${RAID}`);
  const csp2 = res2.headers.get("content-security-policy");
  assert.notEqual(csp, csp2);
});

test("worker source has no logging or HTML injection sinks", () => {
  const indexSrc = fs.readFileSync(path.join(workerDir, "src", "index.ts"), "utf8");
  const reportSrc = fs.readFileSync(path.join(workerDir, "src", "report.ts"), "utf8");
  const clientDir = path.join(workerDir, "src", "client");
  const clientFiles = fs.readdirSync(clientDir).filter((f) => f.endsWith(".ts"));
  assert.ok(clientFiles.length >= 3, "expected split client files");
  const srcDir = path.join(workerDir, "src");
  const rootFiles = fs.readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
  const sources = [
    ...rootFiles.map((f) => fs.readFileSync(path.join(srcDir, f), "utf8")),
    ...clientFiles.map((f) => fs.readFileSync(path.join(clientDir, f), "utf8")),
  ];
  for (const src of sources) {
    assert.ok(!/\bconsole\./.test(src), "console call found in worker source");
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), "HTML injection sink in worker source");
  }
  for (const f of clientFiles) {
    const src = fs.readFileSync(path.join(clientDir, f), "utf8");
    assert.ok(!/\.style\b/.test(src), `inline style assignment in ${f}`);
    assert.ok(!/\bstyle\s*=/.test(src), `inline style attribute in ${f}`);
  }
  assert.ok(/parsedKey\(raidId, n, raw\.etag\)/.test(indexSrc));
  assert.ok(/PARSER_VERSION/.test(indexSrc));
  const wrangler = exampleConfigText();
  assert.ok(/"observability"[\s\S]*?"enabled":\s*false/.test(wrangler));
});

test("report page renders untrusted names as text and fills missing class from other pulls", async (t) => {
  if (!isChromiumAvailable()) {
    t.skip("chromium not installed");
    return;
  }
  const raidId = "55555555555555555555555555555555";
  // Pull 1: Shadowfang Keep pull with Player1 renamed to Thraxx (class DRUID).
  const classSource = Buffer.from(
    sfk.toString("utf8").split("Player1-Realm-Normal-EU").join("Thraxx"),
    "utf8",
  );
  // Pull 2: context pull where Thraxx has no class in its own JSON.
  assert.equal((await put(raidId, 1, gz(classSource))).status, 201);
  assert.equal((await put(raidId, 2, gz(context))).status, 201);

  const p1 = await get(`${server.base}/api/raids/${raidId}/pulls/1`);
  const p2 = await get(`${server.base}/api/raids/${raidId}/pulls/2`);
  assert.equal(p1.json.players.find((p) => p.name === "Thraxx").class, "DRUID");
  assert.equal(p2.json.players.find((p) => p.name === "Thraxx").class, "");
  assert.equal(p2.json.players.find((p) => p.name === "Kael'thar").class, "");

  // The shared link opens the overview; Thraxx's class must be filled from pull 1.
  const dom = chromiumDom(`${server.base}/r/${raidId}`);
  const rows = dom.split('<div class="meter-row').filter((r) => r.includes(">Thraxx</span>"));
  const thraxxRow = rows.find((r) => r.includes("cls-druid"));
  assert.ok(thraxxRow, "Thraxx row missing or class not filled in overview");
  assert.ok(thraxxRow.includes("/assets/class-icons/druid.png"), `filled class icon missing: ${thraxxRow}`);
  assert.ok(dom.includes("Raid overview"), "overview not shown by default");
  assert.ok(dom.includes("All 2 pulls loaded"), "overview loading state missing");
  assert.ok(dom.includes("The Ashen Warden"), "encounter name missing");
  assert.ok(dom.includes("Kill"), "kill label missing");
  assert.ok(!dom.includes("Attempt 1"), "single-pull bosses must not show an attempt number");
  assert.ok(dom.includes("1:00"), "pull duration missing");
  assert.ok(dom.includes("Pulls 1"), "pull range missing");
  assert.equal((dom.match(/class="pull-name">Razorclaw the Butcher</g) || []).length, 1, "pull 1 missing from navigation");
  assert.equal((dom.match(/class="pull-name">The Ashen Warden</g) || []).length, 1, "pull 2 missing from navigation");
  assert.ok(dom.includes("No deaths recorded."), "overview deaths section missing");

  // XSS check: upload payload pull in its own raid and confirm it renders as
  // text, with no injected img/script element and no alert dialog.
  const xssRaid = "66666666666666666666666666666666";
  const xss = Buffer.from(
    sfk.toString("utf8")
      .split("Player3-Realm-Normal-EU").join("<img src=x onerror=alert(1)>")
      .split("Player4-Realm-Normal-EU").join("<script>alert(2)</script>"),
    "utf8",
  );
  assert.equal((await put(xssRaid, 1, gz(xss))).status, 201);
  const dom2 = chromiumDom(`${server.base}/r/${xssRaid}`);
  assert.ok(dom2.includes("&lt;img src=x onerror=alert(1)&gt;"), "payload not rendered as text");
  assert.ok(dom2.includes("&lt;script&gt;alert(2)&lt;/script&gt;"), "script payload not rendered as text");
  assert.ok(!/<img[^>]*onerror=alert/.test(dom2), "injected img element found");
  assert.ok(!/<script>alert\(2\)<\/script>/.test(dom2), "injected script element found");
});
