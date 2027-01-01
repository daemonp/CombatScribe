import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { exampleConfig, exampleConfigText } from "./config.mjs";
import { MAX_UPLOAD_PREFIX_BYTES, summarizeLog } from "../src/logmeta.ts";
import { PARSER_WORKER_PATH, PARSER_WASM_PATH, REPORT_CSS_PATH, REPORT_JS_PATH, HOME_CSS_PATH, HOME_JS_PATH } from "../src/parser-assets.ts";
import { launchChromium } from "./cdp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.resolve(here, "..");
const repoDir = path.resolve(workerDir, "..");
const testdata = path.join(repoDir, "parser", "testdata");

// Fixed test edit key; every upload uses X-Edit-Key.
const EDIT_KEY = "0123456789abcdef0123456789abcdef";
const OTHER_KEY = "fedcba9876543210fedcba9876543210";
let ipCounter = 1;
function nextIp() {
  return `198.51.100.${(ipCounter++ % 250) + 1}`;
}
const RAID = "0123456789abcdef0123456789abcdef";
const RAID2 = "abcdef0123456789abcdef0123456789";
const MISSING_RAID = "ffffffffffffffffffffffffffffffff";

const sfk = fs.readFileSync(path.join(testdata, "sfk_boss_tail.txt"));
const acl = fs.readFileSync(path.join(testdata, "acl_fenrus_pull.txt"));
const context = fs.readFileSync(path.join(testdata, "context_prefix_pull.txt"));
const sfkExpected = fs.readFileSync(path.join(testdata, "sfk_boss_tail.expected.json"), "utf8");
const aclExpected = fs.readFileSync(path.join(testdata, "acl_fenrus_pull.expected.json"), "utf8");
const contextExpected = fs.readFileSync(path.join(testdata, "context_prefix_pull.expected.json"), "utf8");
const wasmModule = new WebAssembly.Module(fs.readFileSync(path.join(repoDir, "parser", "out", "scribe_parser.wasm")));

function parseWasm(bytes) {
  const instance = new WebAssembly.Instance(wasmModule, {});
  const e = instance.exports;
  if (typeof e.__wasm_call_ctors === "function") e.__wasm_call_ctors();
  const inPtr = e.blood_alloc(bytes.length, 16) >>> 0;
  if (inPtr === 0) throw new Error("blood_alloc input failed");
  new Uint8Array(e.memory.buffer, inPtr, bytes.length).set(bytes);
  let outCap = 256 * 1024;
  let outPtr = e.blood_alloc(outCap, 16) >>> 0;
  let rc = e.scribe_parse_json(inPtr, bytes.length, outPtr, outCap);
  if (rc === -3) {
    const need = Number(new DataView(e.memory.buffer).getBigUint64(outPtr, true));
    outCap = need + 16;
    outPtr = e.blood_alloc(outCap, 16) >>> 0;
    rc = e.scribe_parse_json(inPtr, bytes.length, outPtr, outCap);
  }
  if (rc < 0) throw new Error(`wasm parse failed ${rc}`);
  return JSON.parse(Buffer.from(new Uint8Array(e.memory.buffer, outPtr, rc)).toString("utf8"));
}

async function fetchRaw(raidId, n, headers = {}) {
  return fetch(`${server.base}/api/raids/${raidId}/pulls/${n}/raw`, { headers });
}

async function parseUploaded(raidId, n) {
  const res = await fetchRaw(raidId, n);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/gzip");
  assert.equal(res.headers.get("content-encoding"), null);
  const buf = Buffer.from(await res.arrayBuffer());
  return { raw: zlib.gunzipSync(buf), parsed: parseWasm(zlib.gunzipSync(buf)), gz: buf, res };
}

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
  if (testConfig.assets && testConfig.assets.directory) {
    testConfig.assets.directory = path.resolve(workerDir, testConfig.assets.directory);
  }
  delete testConfig.account_id;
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

function summaryHeaders(body) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body ?? []);
  let log = raw;
  try { log = zlib.gunzipSync(raw); } catch {}
  let summary = null;
  try { summary = summarizeLog(log); } catch {}
  return {
    "X-Pull-Result": summary && summary.validEncounter ? (summary.result || "kill") : "kill",
    "X-Pull-Duration-Ms": String(summary && summary.validEncounter ? summary.durationMs : 0),
    "X-Pull-End": "1",
    "X-Pull-Fingerprint": crypto.createHash("sha256").update(log).digest("hex"),
  };
}

function putPull(raidId, n, body, key = EDIT_KEY, extraHeaders = {}) {
  const headers = { "Content-Type": "application/gzip", "CF-Connecting-IP": nextIp(), ...summaryHeaders(body), ...extraHeaders };
  if (key !== null) headers["X-Edit-Key"] = key;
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

async function put(raidId, n, body, key = EDIT_KEY) {
  return read(await putPull(raidId, n, body, key));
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

async function chromiumDom(url) {
  const browser = await launchChromium();
  try {
    const { cdp } = browser;
    await cdp.send("Page.navigate", { url });
    await cdp.waitFor("document.readyState === 'complete' && !!document.getElementById('status')", { timeout: 15000 });
    await cdp.waitFor("/^All [0-9]+ pull/.test(document.getElementById('overview-progress').textContent)", { timeout: 30000 });
    return await cdp.evaluate("document.documentElement.outerHTML");
  } finally {
    await browser.close();
  }
}

test("upload, list, raw download with ETag/304, and re-upload replaces", async () => {
  let res = await put(RAID, 1, gz(sfk));
  assert.equal(res.status, 201);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.pull, 1);
  assert.ok(res.json.size > 0);

  res = await get(`${server.base}/api/raids/${RAID}`);
  assert.equal(res.status, 200);
  assert.equal(res.json.pulls.length, 1);
  assert.equal(res.json.pulls[0].pull, 1);
  const first = res.json.pulls[0];
  const firstEtag = first.etag;
  assert.ok(firstEtag);
  assert.ok(!Number.isNaN(Date.parse(first.uploaded)));
  const sfkSummary = summarizeLog(sfk);
  assert.equal(first.boss, "Razorclaw the Butcher");
  assert.equal(first.zone, "Shadowfang Keep");
  assert.equal(first.result, sfkSummary.result);
  assert.equal(first.durationMs, sfkSummary.durationMs);
  assert.ok(first.startMs > 0);

  // Removed server parse endpoint and legacy lazy endpoints.
  res = await get(`${server.base}/api/raids/${RAID}/pulls/1`);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "PUT");
  for (const suffix of ["timeline", "auras", "detail?player=x", "events", "deaths"]) {
    res = await get(`${server.base}/api/raids/${RAID}/pulls/1/${suffix}`);
    assert.equal(res.status, 404, suffix);
  }

  let raw = await fetchRaw(RAID, 1);
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("content-type"), "application/gzip");
  assert.equal(raw.headers.get("content-encoding"), null);
  assert.equal(raw.headers.get("x-content-type-options"), "nosniff");
  assert.equal(raw.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(raw.headers.get("referrer-policy"), "no-referrer");
  assert.match(raw.headers.get("content-disposition"), /^attachment;/);
  const rawEtag = raw.headers.get("etag");
  assert.ok(rawEtag);
  assert.deepEqual(zlib.gunzipSync(Buffer.from(await raw.arrayBuffer())), sfk);

  raw = await fetchRaw(RAID, 1, { "If-None-Match": rawEtag });
  assert.equal(raw.status, 304);
  assert.equal(await raw.text(), "");
  raw = await fetchRaw(RAID, 1, { "If-None-Match": `W/${rawEtag}` });
  assert.equal(raw.status, 304);
  raw = await fetchRaw(RAID, 1, { "If-None-Match": '"not-it"' });
  assert.equal(raw.status, 200);
  await raw.arrayBuffer();

  // Re-upload a different pull to the same slot: raw bytes and etag change.
  res = await put(RAID, 1, gz(acl));
  assert.equal(res.status, 201);
  res = await get(`${server.base}/api/raids/${RAID}`);
  assert.equal(res.json.pulls.length, 1);
  assert.notEqual(res.json.pulls[0].etag, firstEtag);
  assert.equal(res.json.pulls[0].boss, "Fenrus the Devourer");
  const second = await parseUploaded(RAID, 1);
  assert.equal(second.parsed.encounter.name, "Fenrus the Devourer");
  raw = await fetchRaw(RAID, 1, { "If-None-Match": rawEtag });
  assert.equal(raw.status, 200);
  await raw.arrayBuffer();

  res = await put(RAID, 1, gz(sfk));
  assert.equal(res.status, 201);
  const third = await parseUploaded(RAID, 1);
  assert.equal(third.parsed.encounter.name, "Razorclaw the Butcher");
});

test("upload access: PUT requires X-Edit-Key and ignores Authorization", async () => {
  const body = gz(sfk);
  // Missing or malformed edit keys are rejected before storing anything.
  const missing = await read(await fetch(`${server.base}/api/raids/${RAID2}/pulls/7`, {
    method: "PUT",
    headers: { "Content-Type": "application/gzip", ...summaryHeaders(body) },
    body,
  }));
  assert.equal(missing.status, 403);
  assert.equal(missing.json.error, "forbidden");
  for (const key of ["", "not-a-key", "ABCDEF0123456789abcdef0123456789"]) {
    const res = await read(await fetch(`${server.base}/api/raids/${RAID2}/pulls/7`, {
      method: "PUT",
      headers: { "Content-Type": "application/gzip", "X-Edit-Key": key, ...summaryHeaders(body) },
      body,
    }));
    assert.equal(res.status, 403, key);
    assert.equal(res.json.error, "forbidden");
  }
  // Authorization alone or alongside a missing key is ignored.
  const bearerOnly = await read(await fetch(`${server.base}/api/raids/${RAID2}/pulls/7`, {
    method: "PUT",
    headers: { "Content-Type": "application/gzip", Authorization: "ignored-scheme anything", ...summaryHeaders(body) },
    body,
  }));
  assert.equal(bearerOnly.status, 403);
  // Invalid raid ids are a bad request once a key is present.
  const badId = await put("not-a-raid-id", 1, body);
  assert.equal(badId.status, 400);
  // Nothing was stored by the rejected uploads.
  let list = await get(`${server.base}/api/raids/${RAID2}`);
  assert.deepEqual(list.json.pulls, []);
  // A key with an unrelated Authorization header still works.
  const ok = await read(await fetch(`${server.base}/api/raids/${RAID2}/pulls/7`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/gzip",
      "CF-Connecting-IP": nextIp(),
      "X-Edit-Key": EDIT_KEY,
      Authorization: "ignored-scheme ignored",
      ...summaryHeaders(body),
    },
    body,
  }));
  assert.equal(ok.status, 201);
  const wrong = await put(RAID2, 8, body, OTHER_KEY);
  assert.equal(wrong.status, 403);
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
    res = await get(`${server.base}/api/raids/${RAID2}/pulls/${n}/raw`);
    assert.equal(res.status, 400, `get raw pull ${n}`);
  }

  // Boundary pull numbers are valid.
  assert.equal((await put(RAID2, 999, gz(sfk))).status, 201);
  assert.equal((await get(`${server.base}/api/raids/${RAID2}/pulls/999/raw`)).status, 200);

  // Missing pull in an existing raid is 404.
  let res = await get(`${server.base}/api/raids/${RAID2}/pulls/123/raw`);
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
  assert.equal(res.headers.get("allow"), "PUT");
  res = await read(await fetch(`${server.base}/api/raids/${RAID2}/pulls/1/raw`, { method: "PUT" }));
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "GET");

  res = await get(`${server.base}/api/raids/${RAID2}/pulls/1/extra`);
  assert.equal(res.status, 404);
});

test("rejects bad gzip, invalid UTF-8 in the prefix, non-Forever logs, missing start and empty uploads", async () => {
  const badRaid = "11111111111111111111111111111111";
  let res = await put(badRaid, 1, Buffer.from("this is not gzip data"));
  assert.equal(res.status, 400);
  assert.equal(res.json.error, "invalid gzip");

  res = await put(badRaid, 1, gz(sfk).subarray(0, 40));
  assert.equal(res.status, 400);
  assert.equal(res.json.error, "invalid gzip");

  // Invalid UTF-8 in the header line before ENCOUNTER_START.
  const hdr = Buffer.from("11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n", "utf8");
  const badUtf8 = Buffer.concat([hdr, Buffer.from([0xff]), Buffer.from("11/16/2026 23:10:56.6371  ENCOUNTER_START,1,\"Boss\",1,5,33\n", "utf8")]);
  res = await put(badRaid, 1, gz(badUtf8));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /not valid UTF-8/);

  res = await put(badRaid, 1, gz(Buffer.from("hello world, not a combat log\n")));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /not a WoW Forever combat log/);

  res = await put(badRaid, 1, gz(Buffer.alloc(0)));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /empty/);

  // Forever header but no encounter start within the fixed prefix.
  res = await put(badRaid, 1, gz(Buffer.from("11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n", "utf8")));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /ENCOUNTER_START/);

  res = await read(await fetch(`${server.base}/api/raids/${badRaid}/pulls/1`, {
    method: "PUT",
    headers: { "X-Edit-Key": EDIT_KEY, ...summaryHeaders(Buffer.alloc(0)) },
    body: Buffer.alloc(0),
  }));
  assert.equal(res.status, 400);

  res = await get(`${server.base}/api/raids/${badRaid}`);
  assert.deepEqual(res.json.pulls, []);
  res = await get(`${server.base}/api/raids/${badRaid}/pulls/1/raw`);
  assert.equal(res.status, 404);
});

test("caps compressed uploads at 8 MiB and limits prefix decompression to a fixed size", async () => {
  const bombRaid = "22222222222222222222222222222222";
  // Gzip bomb that never reaches ENCOUNTER_START within the fixed prefix cap.
  const prefixCap = 1024 * 1024;
  const bomb = gz(Buffer.concat([Buffer.from("11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n"), Buffer.alloc(prefixCap + 1024, 0x30)]));
  assert.ok(bomb.length < 100 * 1024);
  let res = await put(bombRaid, 1, bomb);
  assert.equal(res.status, 400);
  assert.match(res.json.error, /prefix is too large/);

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
    headers: { "X-Edit-Key": EDIT_KEY, ...summaryHeaders(Buffer.alloc(0)) },
    body: stream,
    duplex: "half",
  });
  const body = await raw.json();
  assert.equal(raw.status, 413);
  assert.match(body.error, /compressed upload exceeds 8 MiB/);

  res = await get(`${server.base}/api/raids/${bombRaid}`);
  assert.deepEqual(res.json.pulls, []);
});

test("accepts a pull over the old 16 MiB cap and streams its raw bytes intact", async () => {
  const raidId = "77777777777777777777777777777777";
  const header = "11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18\n";
  const start = '11/16/2026 23:10:56.6371  ENCOUNTER_START,9999,"Synthetic Boss",1,5,33\n';
  const end = '11/16/2026 23:10:57.6371  ENCOUNTER_END,9999,"Synthetic Boss",1,5,1,1000\n';
  const fillLine = " ".repeat(100000) + "\n";
  const rawLog = header + start + fillLine.repeat(176) + end;
  assert.ok(rawLog.length > 16 * 1024 * 1024 && rawLog.length < 32 * 1024 * 1024);
  const up = await put(raidId, 1, gz(Buffer.from(rawLog, "utf8")));
  assert.equal(up.status, 201);
  const listed = (await get(`${server.base}/api/raids/${raidId}`)).json;
  assert.equal(listed.pulls.length, 1);
  assert.equal(listed.pulls[0].boss, "Synthetic Boss");
  const raw = await fetchRaw(raidId, 1);
  assert.equal(raw.status, 200);
  const bufgz = Buffer.from(await raw.arrayBuffer());
  assert.equal(zlib.gunzipSync(bufgz).toString("utf8"), rawLog);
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
    headers: { "X-Edit-Key": EDIT_KEY, "CF-Connecting-IP": nextIp(), "Content-Type": "application/gzip", ...summaryHeaders(gzBytes) },
    body: stream,
    duplex: "half",
  });
  const body = await raw.json();
  assert.equal(raw.status, 201, JSON.stringify(body));
  const { parsed } = await parseUploaded(raidId, 1);
  assert.deepEqual(parsed, JSON.parse(contextExpected));
});

test("PUT rejects invalid UTF-8 split at chunk and stream end boundaries in the prefix", async () => {
  const raidId = "99999999999999999999999999999999";
  const hdr = Buffer.from("11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n", "utf8");
  const start = Buffer.from('11/16/2026 23:10:56.6371  ENCOUNTER_START,1,"Boss",1,5,33\n', "utf8");
  // Lone lead byte at the end of the ENCOUNTER_START line.
  const badEnd = Buffer.concat([hdr, start.subarray(0, start.length - 1), Buffer.from([0xc3]), Buffer.from("\n")]);
  let res = await put(raidId, 1, gz(badEnd));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /not valid UTF-8/);

  // Invalid byte mid-header before a newline.
  const badMid = Buffer.concat([hdr.subarray(0, hdr.length - 1), Buffer.from([0xff]), Buffer.from("\n"), start]);
  res = await put(raidId, 1, gz(badMid));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /not valid UTF-8/);

  const list = await get(`${server.base}/api/raids/${raidId}`);
  assert.deepEqual(list.json.pulls, []);
});

test("prefix pull: raw upload preserves zone and earlier pet summon in the parsed JSON", async () => {
  const raidId = "33333333333333333333333333333333";
  const up = await put(raidId, 1, gz(context));
  assert.equal(up.status, 201);
  const { parsed: resJson } = await parseUploaded(raidId, 1);
  const res = { json: resJson };
  assert.deepEqual(res.json, JSON.parse(contextExpected));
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

test("uploader summary headers are strictly validated, stored in list metadata, and script payloads are not reflected", async () => {
  const raidId = "7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a";
  const fp = "a".repeat(64);
  let res = await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, {
    method: "PUT",
    headers: {
      "X-Edit-Key": EDIT_KEY,
      "CF-Connecting-IP": nextIp(),
      "Content-Type": "application/gzip",
      "X-Pull-Result": "wipe",
      "X-Pull-Duration-Ms": "123456",
      "X-Pull-End": "1",
      "X-Pull-Fingerprint": fp,
    },
    body: gz(sfk),
  });
  const createdText = await res.text();
  assert.equal(res.status, 201, createdText);
  const listed = (await get(`${server.base}/api/raids/${raidId}`)).json.pulls[0];
  assert.equal(listed.boss, "Razorclaw the Butcher");
  assert.equal(listed.zone, "Shadowfang Keep");
  assert.equal(listed.result, "wipe");
  assert.equal(listed.durationMs, 123456);
  assert.equal(listed.startMs, Date.UTC(2026, 10, 16, 23, 19, 59, 550));
  assert.ok(listed.etag);

  // Partial sets are rejected.
  for (const headers of [
    { "X-Pull-Result": "kill" },
    { "X-Pull-Result": "kill", "X-Pull-Duration-Ms": "1000" },
    { "X-Pull-End": "1", "X-Pull-Fingerprint": fp },
    { "X-Pull-Result": "kill", "X-Pull-Duration-Ms": "1000", "X-Pull-End": "1" },
  ]) {
    const r = await read(await fetch(`${server.base}/api/raids/${raidId}/pulls/2`, {
      method: "PUT",
      headers: { "X-Edit-Key": EDIT_KEY, "Content-Type": "application/gzip", ...headers },
      body: gz(sfk),
    }));
    assert.equal(r.status, 400, JSON.stringify(headers));
    assert.match(r.json.error, /together/);
  }

  // Invalid values reject with generic errors and never echo the payload.
  const payload = "<script>alert(1)</script>";
  const baseHeaders = () => ({
    "X-Edit-Key": EDIT_KEY,
    "Content-Type": "application/gzip",
    "X-Pull-Result": "kill",
    "X-Pull-Duration-Ms": "1000",
    "X-Pull-End": "1",
    "X-Pull-Fingerprint": fp,
  });
  const badHeaders = [
    { "X-Pull-Result": payload },
    { "X-Pull-Result": "KILL" },
    { "X-Pull-Result": "" },
    { "X-Pull-Duration-Ms": "-1" },
    { "X-Pull-Duration-Ms": "1.5" },
    { "X-Pull-Duration-Ms": "1e3" },
    { "X-Pull-Duration-Ms": "0001" },
    { "X-Pull-Duration-Ms": "86400001" },
    { "X-Pull-Duration-Ms": payload },
    { "X-Pull-Duration-Ms": "" },
    { "X-Pull-End": "0" },
    { "X-Pull-End": "2" },
    { "X-Pull-End": "true" },
    { "X-Pull-End": payload },
    { "X-Pull-Fingerprint": "a".repeat(63) },
    { "X-Pull-Fingerprint": "A".repeat(64) },
    { "X-Pull-Fingerprint": payload },
    { "X-Pull-Fingerprint": "a".repeat(200) },
  ];
  for (const [i, bad] of badHeaders.entries()) {
    const r = await read(await fetch(`${server.base}/api/raids/${raidId}/pulls/2`, {
      method: "PUT",
      headers: { ...baseHeaders(), ...bad },
      body: gz(sfk),
    }));
    assert.equal(r.status, 400, `bad header ${i} ${JSON.stringify(bad)}`);
    assert.ok(!r.text.includes("<script>"), `payload reflected for case ${i}: ${r.text}`);
    assert.ok(typeof r.json.error === "string" && r.json.error.length > 0);
  }
  const after = await get(`${server.base}/api/raids/${raidId}`);
  assert.deepEqual(after.json.pulls.map((p) => p.pull), [1]);
});

test("helper-style context lines pushing ENCOUNTER_START past a small prefix are accepted; fixed cap rejects overflow", async () => {
  const raidId = "7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b";
  const header = "11/16/2026 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n";
  const zone = '11/16/2026 20:00:00.000  ZONE_CHANGE,1,"Context Zone",1\n';
  const ctx = [];
  for (let i = 0; i < 900; i++) {
    ctx.push(`11/16/2026 20:00:00.000  COMBATANT_INFO,Player-${i},${"1,".repeat(90)}0\n`);
  }
  const prefix = header + zone + ctx.join("");
  assert.ok(prefix.length > 200 * 1024 && prefix.length < MAX_UPLOAD_PREFIX_BYTES);
  const raw = Buffer.from(
    prefix +
      '11/16/2026 20:10:00.000  ENCOUNTER_START,42,"Deep Boss",1,5,1\n' +
      "11/16/2026 20:10:00.000  SWING_DAMAGE,Player-1,\"Tester\",0x511,0x80000000,Creature-1,\"Target\",0xa48,0x80,1,2,3\n" +
      '11/16/2026 20:11:00.000  ENCOUNTER_END,42,"Deep Boss",1,5,1,60000\n',
    "utf8",
  );
  assert.ok(raw.length > 200 * 1024);
  const up = await put(raidId, 1, gz(raw));
  assert.equal(up.status, 201, up.text);
  const listed = (await get(`${server.base}/api/raids/${raidId}`)).json.pulls[0];
  assert.equal(listed.boss, "Deep Boss");
  assert.equal(listed.zone, "Context Zone");
  assert.equal(listed.startMs, Date.UTC(2026, 10, 16, 20, 10, 0));
  const parsed = await parseUploaded(raidId, 1);
  assert.equal(parsed.parsed.encounter.name, "Deep Boss");

  // A helper-style context larger than the fixed prefix cap is rejected without decompressing the rest.
  const tooLong = header + zone + `11/16/2026 20:00:00.000  COMBATANT_INFO,Player-1,${"x".repeat(MAX_UPLOAD_PREFIX_BYTES)}\n` +
    '11/16/2026 20:10:00.000  ENCOUNTER_START,42,"Too Deep",1,5,1\n';
  const rejected = await put(raidId, 2, gz(Buffer.from(tooLong, "utf8")));
  assert.equal(rejected.status, 400);
  assert.match(rejected.json.error, /prefix is too large/);
});

function rawHttpPut(raidId, n, headers, bodyParts, { abortAfterMs = 0 } = {}) {
  return new Promise((resolve) => {
    const port = Number(new URL(server.base).port);
    const socket = net.connect(port, "127.0.0.1");
    let response = "";
    let done = false;
    const finish = (extra = "") => {
      if (done) return;
      done = true;
      resolve(response + extra);
    };
    socket.on("connect", () => {
      const lines = [
        `PUT /api/raids/${raidId}/pulls/${n} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        `X-Edit-Key: ${EDIT_KEY}`,
        "Connection: close",
      ];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      socket.write(lines.join("\r\n") + "\r\n\r\n");
      if (abortAfterMs > 0) {
        for (const part of bodyParts) socket.write(part);
        setTimeout(() => { try { socket.destroy(); } catch {} finish(); }, abortAfterMs);
      } else {
        for (const part of bodyParts) socket.write(part);
        socket.end();
      }
    });
    socket.on("data", (d) => { response += d.toString("utf8"); });
    socket.on("end", () => finish());
    socket.on("close", () => finish());
    socket.on("error", () => finish());
    setTimeout(() => { try { socket.destroy(); } catch {} finish(); }, 15000);
  });
}

test("streaming upload rejects short and aborted bodies without storing or overwriting anything", async () => {
  const raidId = "8b8b8b8b8b8b8b8b8b8b8b8b8b8b8b8b";
  const original = gz(sfk);
  const up = await read(await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, {
    method: "PUT",
    headers: { "X-Edit-Key": EDIT_KEY, "Content-Type": "application/gzip", ...summaryHeaders(original) },
    body: original,
  }));
  assert.equal(up.status, 201, up.text);
  const beforeList = (await get(`${server.base}/api/raids/${raidId}`)).json;
  const beforeEtag = beforeList.pulls[0].etag;

  // A large valid pull body (> 1 MiB compressed) so aborting mid-body is real.
  const bigRaw = Buffer.concat([
    Buffer.from("11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n11/16/2026 23:10:56.6371  ENCOUNTER_START,1,\"Big\",1,5,1\n", "utf8"),
    Buffer.from(crypto.randomBytes(2 * 1024 * 1024).toString("base64") + "\n", "utf8"),
    Buffer.from("11/16/2026 23:11:56.6371  ENCOUNTER_END,1,\"Big\",1,5,1,60000\n", "utf8"),
  ]);
  const big = gz(bigRaw);
  assert.ok(big.length > 1024 * 1024 && big.length < 8 * 1024 * 1024, `big gz ${big.length}`);
  const baseHeaders = {
    "Content-Type": "application/gzip",
    "X-Pull-Result": "kill",
    "X-Pull-Duration-Ms": "60000",
    "X-Pull-End": "1",
    "X-Pull-Fingerprint": "b".repeat(64),
  };

  // Short body: Content-Length promises the full gzip, connection ends early.
  let resp = await rawHttpPut(raidId, 2, { ...baseHeaders, "Content-Length": String(big.length) }, [big.subarray(0, 4096), big.subarray(4096, 81920)]);
  assert.ok(!/^HTTP\/1\.1 201/.test(resp), resp.slice(0, 200));
  // Aborted connection mid-body.
  resp = await rawHttpPut(raidId, 4, { ...baseHeaders, "Content-Length": String(big.length) }, [big.subarray(0, 100000)], { abortAfterMs: 120 });
  await new Promise((r) => setTimeout(r, 400));

  const afterList = (await get(`${server.base}/api/raids/${raidId}`)).json;
  assert.deepEqual(afterList.pulls.map((p) => p.pull), [1], "failed streaming uploads add no partial objects");
  assert.equal(afterList.pulls[0].etag, beforeEtag, "existing pull unchanged");
  const raw = await fetchRaw(raidId, 1);
  assert.equal(raw.status, 200);
  assert.deepEqual(zlib.gunzipSync(Buffer.from(await raw.arrayBuffer())), sfk);

  // Validation failure on an existing slot must not overwrite the stored pull.
  let bad = await read(await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, {
    method: "PUT",
    headers: { "X-Edit-Key": EDIT_KEY, "Content-Type": "application/gzip", ...summaryHeaders(gz(acl)) },
    body: gz(acl),
  }));
  assert.equal(bad.status, 201);
  // Now send invalid gzip/invalid headers to slot 1; it must not overwrite.
  const validBytes = gz(sfk);
  const currentList = (await get(`${server.base}/api/raids/${raidId}`)).json;
  bad = await read(await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, {
    method: "PUT",
    headers: { "X-Edit-Key": EDIT_KEY, "Content-Type": "application/gzip", ...summaryHeaders(Buffer.from("not gzip")) },
    body: Buffer.from("not gzip"),
  }));
  assert.equal(bad.status, 400);
  const badHeaders = await read(await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, {
    method: "PUT",
    headers: { "X-Edit-Key": EDIT_KEY, "Content-Type": "application/gzip", ...summaryHeaders(validBytes), "X-Pull-Result": "bogus" },
    body: validBytes,
  }));
  assert.equal(badHeaders.status, 400);
  const finalList = (await get(`${server.base}/api/raids/${raidId}`)).json;
  assert.equal(finalList.pulls[0].etag, currentList.pulls[0].etag, "invalid uploads do not overwrite");
});

test("wrong edit key never stores or overwrites a pull", async () => {
  const raidId = "8c8c8c8c8c8c8c8c8c8c8c8c8c8c8c8c";
  const keyA = crypto.randomBytes(16).toString("hex");
  const keyB = crypto.randomBytes(16).toString("hex");
  const headers = (key) => ({
    "Content-Type": "application/gzip",
    "X-Edit-Key": key,
    "X-Pull-Result": "kill",
    "X-Pull-Duration-Ms": "60000",
    "X-Pull-End": "1",
    "X-Pull-Fingerprint": "c".repeat(64),
  });
  let r = await read(await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, { method: "PUT", headers: headers(keyA), body: gz(sfk) }));
  assert.equal(r.status, 201, r.text);
  const first = (await get(`${server.base}/api/raids/${raidId}`)).json.pulls[0];
  const denied = await read(await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, { method: "PUT", headers: headers(keyB), body: gz(acl) }));
  assert.equal(denied.status, 403);
  const after = (await get(`${server.base}/api/raids/${raidId}`)).json.pulls[0];
  assert.equal(after.etag, first.etag);
  const raw = await fetchRaw(raidId, 1);
  assert.deepEqual(zlib.gunzipSync(Buffer.from(await raw.arrayBuffer())), sfk);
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

test("HTML/script payload in log names stays gzip bytes/JSON metadata and never becomes HTML", async () => {
  const raidId = "44444444444444444444444444444444";
  const xss = Buffer.from(
    sfk.toString("utf8")
      .split("Player3-Realm-Normal-EU").join("<img src=x onerror=alert(1)>")
      .split("Player4-Realm-Normal-EU").join("<script>alert(2)</script>"),
    "utf8",
  );
  const up = await put(raidId, 1, gz(xss));
  assert.equal(up.status, 201);
  const raw = await fetchRaw(raidId, 1);
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("content-type"), "application/gzip");
  assert.ok(raw.headers.get("x-content-type-options") === "nosniff");
  const { parsed, raw: rawBytes } = await parseUploaded(raidId, 1);
  assert.ok(rawBytes.includes(Buffer.from("<script>alert(2)</script>")));
  const names = parsed.players.map((p) => p.name);
  assert.ok(names.includes("<img src=x onerror=alert(1)>"), `names: ${names.join(", ")}`);
  assert.ok(names.includes("<script>alert(2)</script>"), `names: ${names.join(", ")}`);

  // Report HTML shell never embeds the raid id or any log data; the hashed
  // external script uses textContent and has no HTML injection sinks.
  const page = await get(`${server.base}/r/${raidId}`);
  assert.equal(page.status, 200);
  assert.ok(!page.text.includes(raidId));
  assert.ok(!page.text.includes("onerror=alert(1)"));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(page.text));
  assert.ok(page.text.includes(`<script src="${REPORT_JS_PATH}" defer></script>`));
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(page.text), "no inline scripts");
  assert.ok(!/<style[\s>]/.test(page.text), "no inline styles");
  const script = await get(`${server.base}${REPORT_JS_PATH}`);
  assert.equal(script.status, 200);
  assert.ok(script.text.includes("textContent"));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(script.text));
});

test("report page headers: strict CSP with external hashed assets, noindex, no-referrer", async () => {
  const res = await fetch(`${server.base}/r/${RAID}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const csp = res.headers.get("content-security-policy");
  assert.ok(csp);
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(csp.includes("connect-src 'self'"));
  assert.ok(csp.includes("'wasm-unsafe-eval'"));
  assert.ok(csp.includes("worker-src 'self'"));
  assert.ok(csp.includes("script-src 'self' 'wasm-unsafe-eval'"));
  assert.ok(csp.includes("style-src 'self'"));
  assert.ok(csp.includes("img-src 'self'"));
  assert.ok(csp.includes("font-src 'self'"));
  assert.ok(!csp.includes("img-src 'none'"));
  assert.ok(!csp.includes("unsafe-inline"));
  assert.ok(!csp.includes("nonce-"));
  assert.ok(html.includes(`<link rel="stylesheet" href="${REPORT_CSS_PATH}">`));
  assert.ok(html.includes(`<script src="${REPORT_JS_PATH}" defer></script>`));
  assert.ok(!/<style[\s>]/.test(html));
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(html));
  assert.ok(html.length < 40000, `HTML shell should be small, got ${html.length}`);
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.match(res.headers.get("x-robots-tag") ?? "", /noindex/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.match(res.headers.get("content-type"), /^text\/html/);
  assert.ok(html.includes('name="robots" content="noindex, nofollow"'));
  assert.ok(html.includes('name="referrer" content="no-referrer"'));
  assert.ok(html.includes('<link rel="icon" type="image/svg+xml" href="/favicon.svg">'));
  const res2 = await fetch(`${server.base}/r/${RAID}`);
  assert.equal(res2.headers.get("content-security-policy"), csp);

  // Hashed script/style assets are immutable and serve the expected types.
  for (const [url, type] of [
    [REPORT_JS_PATH, /^text\/javascript/],
    [REPORT_CSS_PATH, /^text\/css/],
    [HOME_JS_PATH, /^text\/javascript/],
    [HOME_CSS_PATH, /^text\/css/],
    [PARSER_WORKER_PATH, /^text\/javascript/],
    [PARSER_WASM_PATH, /^application\/wasm/],
  ]) {
    const a = await fetch(`${server.base}${url}`);
    assert.equal(a.status, 200, url);
    assert.match(a.headers.get("content-type") || "", type, url);
    assert.match(a.headers.get("cache-control") || "", /immutable/, url);
    assert.equal(a.headers.get("x-content-type-options"), "nosniff", url);
    await a.arrayBuffer();
  }

  // A missing/stale hashed asset redirects to the current version instead of 404.
  for (const [oldPath, current] of [
    ["/assets/report.0000000000000000.js", REPORT_JS_PATH],
    ["/assets/report.0000000000000000.css", REPORT_CSS_PATH],
    ["/assets/home.0000000000000000.js", HOME_JS_PATH],
    ["/assets/home.0000000000000000.css", HOME_CSS_PATH],
    ["/assets/parse_worker.0000000000000000.js", PARSER_WORKER_PATH],
    ["/assets/scribe_parser.0000000000000000.wasm", PARSER_WASM_PATH],
  ]) {
    const stale = await fetch(server.base + oldPath, { redirect: "manual" });
    assert.equal(stale.status, 302, oldPath);
    assert.equal(new URL(stale.headers.get("location")).pathname, current, oldPath);
    assert.equal(stale.headers.get("cache-control"), "no-store");
    const followed = await fetch(server.base + oldPath);
    assert.equal(followed.status, 200, oldPath);
    await followed.arrayBuffer();
  }
});

test("worker source has no logging or HTML injection sinks", () => {
  const indexSrc = fs.readFileSync(path.join(workerDir, "src", "index.ts"), "utf8");
  const reportSrc = fs.readFileSync(path.join(workerDir, "src", "report.ts"), "utf8");
  const clientDir = path.join(workerDir, "src", "client");
  const clientFiles = fs.readdirSync(clientDir).filter((f) => f.endsWith(".ts"));
  assert.ok(clientFiles.length >= 3, "expected split client files");
  const srcDir = path.join(workerDir, "src");
  const rootFiles = fs.readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
  const browserDir = path.join(srcDir, "browser");
  const browserFiles = fs.readdirSync(browserDir);
  const sources = [
    ...rootFiles.map((f) => fs.readFileSync(path.join(srcDir, f), "utf8")),
    ...clientFiles.map((f) => fs.readFileSync(path.join(clientDir, f), "utf8")),
    ...browserFiles.map((f) => fs.readFileSync(path.join(browserDir, f), "utf8")),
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
  assert.ok(!/scribe_stream_|parserModule|parsedKey|lazyKey|writeWasm|withWasmPull/.test(indexSrc), "server must not parse or cache parsed objects");
  assert.ok(!/parserModule|scribe_parser\.wasm/.test(indexSrc));
  const wrangler = exampleConfigText();
  assert.ok(/"observability"[\s\S]*?"enabled":\s*false/.test(wrangler));
  assert.ok(/"assets"\s*:\s*\{[\s\S]*?"directory"/.test(wrangler));
  const headers = fs.readFileSync(path.join(workerDir, "public", "_headers"), "utf8");
  assert.match(headers, /scribe_parser\.\*\.wasm[\s\S]*immutable/);
  assert.match(headers, /parse_worker\.\*\.js[\s\S]*immutable/);
  const assetNames = fs.readdirSync(path.join(workerDir, "public", "assets"));
  assert.ok(assetNames.some((f) => /^scribe_parser\.[0-9a-f]{16}\.wasm$/.test(f)), "content-hashed wasm asset present");
  for (const re of [/^parse_worker\.[0-9a-f]{16}\.js$/, /^report\.[0-9a-f]{16}\.js$/, /^report\.[0-9a-f]{16}\.css$/, /^home\.[0-9a-f]{16}\.js$/, /^home\.[0-9a-f]{16}\.css$/]) {
    assert.ok(assetNames.some((f) => re.test(f)), `content-hashed asset missing ${re}`);
  }
  const allHeaders = fs.readFileSync(path.join(workerDir, "public", "_headers"), "utf8");
  for (const pat of ["report.*.js", "report.*.css", "home.*.js", "home.*.css"]) {
    assert.ok(allHeaders.includes(`/assets/${pat}`), `immutable header rule missing ${pat}`);
  }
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

  const p1 = { json: (await parseUploaded(raidId, 1)).parsed };
  const p2 = { json: (await parseUploaded(raidId, 2)).parsed };
  assert.equal(p1.json.players.find((p) => p.name === "Thraxx").class, "DRUID");
  assert.equal(p2.json.players.find((p) => p.name === "Thraxx").class, "");
  assert.equal(p2.json.players.find((p) => p.name === "Kael'thar").class, "");

  // The shared link opens the overview; Thraxx's class must be filled from pull 1.
  const dom = await chromiumDom(`${server.base}/r/${raidId}`);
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
  assert.ok(dom.includes("Mírelle") && dom.includes("1 death"), "overview deaths section missing");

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
  const dom2 = await chromiumDom(`${server.base}/r/${xssRaid}`);
  assert.ok(dom2.includes("&lt;img src=x onerror=alert(1)&gt;"), "payload not rendered as text");
  assert.ok(dom2.includes("&lt;script&gt;alert(2)&lt;/script&gt;"), "script payload not rendered as text");
  assert.ok(!/<img[^>]*onerror=alert/.test(dom2), "injected img element found");
  assert.ok(!/<script>alert\(2\)<\/script>/.test(dom2), "injected script element found");
});
