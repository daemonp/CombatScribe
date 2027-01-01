// End-to-end tests for the combatscribe-live helper.
//
// Public log fixtures are read (never executed) from FIXTURES_DIR:
//   sylvanai/tests/fixtures/logs/...  (MIT, see sylvanai/LICENSE)
//   wowdps/crates/core/fixtures/...   (MIT / Apache-2.0, see wowdps/LICENSE-*)
//
// The helper runs against temporary directories and a local wrangler dev
// Worker; nothing outside the temp tree is touched.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import crypto, { randomBytes, createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { exampleConfig } from "../../worker/test/config.mjs";
import { PULLCUT_SOURCE } from "../../worker/src/client/pullcut.ts";
import { normalizeRosterEntries } from "../../worker/src/roster.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const helperBin = process.env.HELPER_BIN || path.join(repoRoot, "helper", "out", "helper");
const fixturesDir = process.env.FIXTURES_DIR;
if (!fixturesDir) {
  console.error("error: set FIXTURES_DIR to the public fixtures directory (sylvanai/ and wowdps/ inside it)");
  process.exit(2);
}
const workerDir = path.join(repoRoot, "worker");
const wranglerBin = path.join(workerDir, "node_modules", ".bin", "wrangler");
const parserWasmPath = path.join(repoRoot, "parser", "out", "scribe_parser.wasm");
const REAL_CURL = execFileSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim();

const fixtureRel = {
  forever: "wowdps/crates/core/fixtures/forever.txt",
  spans: "wowdps/crates/core/fixtures/spans.txt",
  reload: "sylvanai/tests/fixtures/logs/reload_midfile.txt",
  acl: "sylvanai/tests/fixtures/logs/acl_on_dungeon_boss.txt",
};

function fixture(name) {
  const p = path.join(fixturesDir, fixtureRel[name]);
  if (!fs.existsSync(p)) throw new Error(`missing fixture ${p}`);
  return fs.readFileSync(p);
}

if (!fs.existsSync(helperBin)) throw new Error(`missing helper binary ${helperBin}; build it first`);
if (!fs.existsSync(parserWasmPath)) throw new Error(`missing parser wasm ${parserWasmPath}`);
if (!fs.existsSync(wranglerBin)) throw new Error(`missing wrangler ${wranglerBin}`);

const wasmModule = new WebAssembly.Module(fs.readFileSync(parserWasmPath));
const cutSource = PULLCUT_SOURCE
  .replace("__MAX_RAW_BYTES__", String(32 * 1024 * 1024))
  .replace("__MAX_GZIP_BYTES__", String(8 * 1024 * 1024));
const CslPullCut = new Function(cutSource + "; return CslPullCut;")();

function parseFull(bytes) {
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
  if (rc < 0) throw new Error(`full-log parse failed with code ${rc}`);
  return JSON.parse(Buffer.from(new Uint8Array(e.memory.buffer, outPtr, rc)).toString("utf8"));
}

function normalizedParsed(j) {
  return {
    encounter: {
      name: j.encounter.name,
      kill: j.encounter.kill,
      boss: j.encounter.boss,
      zone: j.encounter.zone,
      start: j.encounter.start,
      end: j.encounter.end,
      duration: j.encounter.duration,
    },
    players: [...j.players]
      .map((p) => ({ ...p }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    petOwners: Object.fromEntries(
      Object.entries(j.petOwners || {}).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    ),
  };
}

function assertParsedMatches(label, uploaded, fullBytes) {
  const expected = parseFull(fullBytes);
  assert.deepEqual(normalizedParsed(uploaded), normalizedParsed(expected), label);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(check, timeoutMs, what, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(intervalMs);
  }
}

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

function descendantPids(rootPid) {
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

async function spawnWrangler(port, persistDir, vars = {}) {
  const inspectorPort = await getFreePort();
  const testConfig = exampleConfig();
  delete testConfig.$schema;
  if (testConfig.dev) delete testConfig.dev.host;
  delete testConfig.routes;
  delete testConfig.account_id;
  // These scenarios create many distinct raids from one loopback address in a
  // few minutes; keep the per-IP demo limits out of their way. Limits are
  // covered by the Worker test suite.
  if (Array.isArray(testConfig.ratelimits)) {
    for (const rl of testConfig.ratelimits) {
      if (rl.simple) rl.simple.limit = 10000;
    }
  }
  if (testConfig.assets && testConfig.assets.directory) {
    testConfig.assets.directory = path.resolve(workerDir, testConfig.assets.directory);
  }
  testConfig.main = path.join(workerDir, "src", "index.ts");
  const configPath = path.join(path.dirname(persistDir), "wrangler.test.json");
  fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2));
  const args = [
    "dev",
    "--config", configPath,
    "--ip", "127.0.0.1",
    "--port", String(port),
    "--inspector-port", String(inspectorPort),
    "--log-level", "none",
    "--show-interactive-dev-session=false",
    "--persist-to", persistDir,
  ];
  for (const [k, v] of Object.entries(vars)) args.push("--var", `${k}:${v}`);
  const child = spawn(wranglerBin, args, {
    cwd: workerDir,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d.toString(); });
  child.stderr.on("data", (d) => { output += d.toString(); });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`wrangler exited early: ${output.slice(-2000)}`);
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
      throw new Error(`wrangler did not start: ${output.slice(-2000)}`);
    }
    await sleep(250);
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
    for (let i = 0; i < 30 && child.exitCode === null; i++) await sleep(100);
    signalAll("SIGTERM");
    await sleep(200);
    signalAll("SIGKILL");
    await sleep(250);
  }
  return { base, port, persistDir, child, stop, output: () => output };
}

let server;
let activeHelpers = new Set();
let tempRoot;
let fakeServers = new Set();

function startHelper({ logsDir, stateRoot, url, args = [], envExtra = {} }) {
  const child = spawn(
    helperBin,
    ["stream", logsDir, "--url", url, ...args],
    {
      env: { ...process.env, XDG_STATE_HOME: stateRoot, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  const h = {
    child,
    stdout: "",
    stderr: "",
    stateDir: path.join(stateRoot, "combatscribe-live-helper"),
  };
  child.stdout.on("data", (d) => { h.stdout += d.toString(); });
  child.stderr.on("data", (d) => { h.stderr += d.toString(); });
  h.exitPromise = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  activeHelpers.add(h);
  h.raidId = async function raidId() {
    await waitFor(() => /\/r\/[0-9a-f]{32}/.test(h.stdout), 5000, "report link");
    const m = h.stdout.match(/\/r\/([0-9a-f]{32})/);
    return m[1];
  };
  h.signal = function signalGroup(sig) {
    try { process.kill(-child.pid, sig); } catch {}
  };
  h.waitExit = async function waitExit(timeoutMs = 15000) {
    const timeout = sleep(timeoutMs).then(() => ({ timeout: true }));
    return Promise.race([h.exitPromise, timeout]);
  };
  h.stop = async function stop() {
    activeHelpers.delete(h);
    if (child.exitCode !== null) return;
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    for (let i = 0; i < 150 && child.exitCode === null; i++) await sleep(100);
    if (child.exitCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      await sleep(150);
    }
  };
  h.assertRunning = function assertRunning() {
    assert.equal(h.child.exitCode, null, `helper exited unexpectedly\nstdout:\n${h.stdout}\nstderr:\n${h.stderr}`);
  };
  h.stateText = function stateText() {
    return fs.readFileSync(path.join(h.stateDir, "state"), "utf8");
  };
  h.key = function key() {
    const m = /^edit_key=([0-9a-f]{32})$/m.exec(h.stateText());
    assert.ok(m, "state edit key");
    return m[1];
  };
  return h;
}

function startFakeServer(handler) {
  const fake = { requests: [], bodies: [] };
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const info = { method: req.method, url: req.url, headers: req.headers, body };
      fake.requests.push(info);
      if (req.method === "GET" && req.url.startsWith("/api/sessions/check")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        const fp = new URL(req.url, "http://x").searchParams.get("fp") || "";
        res.end(JSON.stringify(fake.duplicates && fake.duplicates[fp] ? { duplicate: true, raidId: fake.duplicates[fp], link: `/r/${fake.duplicates[fp]}` } : { duplicate: false }));
        return;
      }
      try {
        const result = await handler(info, fake);
        if (result.delayMs) await sleep(result.delayMs);
        if (result.destroy) {
          req.socket.destroy();
          return;
        }
        const headers = { "Content-Type": "application/json", ...(result.headers || {}) };
        res.writeHead(result.status ?? 201, headers);
        res.end(typeof result.body === "string" ? result.body : JSON.stringify(result.body ?? { ok: true }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err && err.message ? err.message : err) }));
      }
    });
  });
  return new Promise((resolve, reject) => {
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      fake.base = `http://127.0.0.1:${port}`;
      fake.http = srv;
      fake.close = async () => {
        fakeServers.delete(fake);
        try { srv.closeAllConnections?.(); } catch {}
        await new Promise((r) => srv.close(() => r()));
      };
      fakeServers.add(fake);
      resolve(fake);
    });
  });
}

// Small switchable contract mock for the trash endpoint. The Worker in this
// repo does not implement /trash yet. Set E2E_TRASH_WORKER=1 to point the
// trash contract scenarios at the real wrangler dev server instead.
const trashUseRealWorker = process.env.E2E_TRASH_WORKER === "1";

async function startContractMock(options = {}) {
  const mock = {
    base: "",
    raids: new Map(),
    duplicates: new Map(),
    requests: [],
    trashNextResponses: [],
    oldSite: !!options.oldSite,
    trashDelayMs: 0,
    trashResponseCount: 0,
    lootNextResponses: [],
  };
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, "http://x");
      const pathname = url.pathname;
      const info = {
        at: Date.now(),
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      };
      mock.requests.push(info);
      const jsonOut = (status, obj, headers = {}) => {
        res.writeHead(status, { "Content-Type": "application/json", ...headers });
        res.end(JSON.stringify(obj));
      };
      let m;
      try {
        if (req.method === "GET" && pathname === "/api/config") {
          return jsonOut(200, { uploadsOpen: true });
        }
        if (req.method === "GET" && pathname === "/api/sessions/check") {
          const fp = url.searchParams.get("fp") || "";
          const raid = mock.duplicates.get(fp);
          return jsonOut(200, raid ? { duplicate: true, raidId: raid, link: `/r/${raid}` } : { duplicate: false });
        }
        if (req.method === "PUT" && (m = /^\/api\/raids\/([^/]+)\/pulls\/([^/]+)$/.exec(pathname))) {
          const raid = m[1];
          const n = Number(m[2]);
          const key = req.headers["x-edit-key"];
          let r = mock.raids.get(raid);
          if (!r) {
            r = { editKey: key, pulls: new Map(), trash: new Map(), claimed: false };
            mock.raids.set(raid, r);
          }
          if (!/^[0-9a-f]{32}$/.test(String(key || "")) || r.editKey !== key) {
            return jsonOut(403, { error: "forbidden edit key" });
          }
          const raw = zlib.gunzipSync(body);
          const fp = req.headers["x-pull-fingerprint"];
          if (createHash("sha256").update(raw).digest("hex") !== fp) {
            return jsonOut(400, { error: "fingerprint mismatch" });
          }
          const old = r.pulls.get(n);
          if (old && old.fingerprint !== fp) {
            return jsonOut(409, { error: "pull number conflict" });
          }
          const startMs = Number(req.headers["x-pull-start-ms"] || 0);
          r.pulls.set(n, {
            n,
            raw,
            gzip: body,
            fingerprint: fp,
            boss: "",
            result: req.headers["x-pull-result"] || "",
            durationMs: Number(req.headers["x-pull-duration-ms"] || 0),
            startMs,
            headers: req.headers,
          });
          r.claimed = true;
          mock.duplicates.set(fp, raid);
          return jsonOut(old ? 200 : 201, { ok: true, pull: n, size: body.length });
        }
        if (req.method === "PUT" && (m = /^\/api\/raids\/([^/]+)\/trash\/([^/]+)$/.exec(pathname))) {
          const raid = m[1];
          const n = Number(m[2]);
          if (mock.oldSite) {
            return jsonOut(404, { error: "not found" });
          }
          if (mock.trashNextResponses.length > 0) {
            const next = mock.trashNextResponses.shift();
            if (next.delayMs) await sleep(next.delayMs);
            if (next.destroy) {
              req.socket.destroy();
              return;
            }
            return jsonOut(next.status ?? 500, next.body ?? { error: "mock error" }, next.headers || {});
          }
          const r = mock.raids.get(raid);
          if (!r) return jsonOut(404, { error: "not found" });
          const key = req.headers["x-edit-key"];
          if (r.editKey !== key) return jsonOut(403, { error: "forbidden edit key" });
          if (!r.claimed || r.pulls.size === 0) {
            return jsonOut(409, { error: "no boss upload yet" });
          }
          const fp = req.headers["x-trash-fingerprint"];
          const old = r.trash.get(n);
          if (old && old.fingerprint !== fp) {
            return jsonOut(409, { error: "trash number conflicts with a different stretch" });
          }
          let raw;
          try {
            raw = zlib.gunzipSync(body);
          } catch {
            return jsonOut(400, { error: "body is not gzip" });
          }
          if (body.length > 8 * 1024 * 1024) return jsonOut(413, { error: "compressed trash exceeds 8 MiB" });
          if (raw.length > 32 * 1024 * 1024) return jsonOut(413, { error: "trash exceeds 32 MiB" });
          if (createHash("sha256").update(raw).digest("hex") !== fp) {
            return jsonOut(400, { error: "fingerprint mismatch" });
          }
          if (!old) {
            r.trash.set(n, {
              n,
              raw,
              gzip: body,
              fingerprint: fp,
              startMs: Number(req.headers["x-trash-start-ms"]),
              endMs: Number(req.headers["x-trash-end-ms"]),
              mapId: Number(req.headers["x-trash-map"]),
              size: body.length,
              headers: req.headers,
            });
          }
          if (mock.trashDelayMs > 0) await sleep(mock.trashDelayMs);
          mock.trashResponseCount += 1;
          return jsonOut(200, { ok: true, trash: n, size: body.length });
        }
        if (req.method === "GET" && (m = /^\/api\/raids\/([^/]+)$/.exec(pathname))) {
          const r = mock.raids.get(m[1]);
          if (!r) return jsonOut(200, { pulls: [], now: Date.now(), live: false });
          const pulls = [...r.pulls.values()]
            .sort((a, b) => a.n - b.n)
            .map((p) => ({
              pull: p.n,
              size: p.size,
              boss: p.boss,
              result: p.result,
              startMs: p.startMs || null,
              durationMs: p.durationMs,
              zone: "",
              roster: [],
            }));
          const trash = [...r.trash.values()]
            .sort((a, b) => a.n - b.n)
            .map((t) => ({ n: t.n, startMs: t.startMs, endMs: t.endMs, size: t.size }));
          const out = { pulls, now: Date.now(), live: false };
          if (!mock.oldSite) out.trash = trash;
          return jsonOut(200, out);
        }
        if (req.method === "GET" && /\/loot$/.test(pathname)) {
          return jsonOut(200, { items: [] });
        }
        if (req.method === "PUT" && /\/loot$/.test(pathname)) {
          if (mock.lootNextResponses.length > 0) {
            const next = mock.lootNextResponses.shift();
            return jsonOut(next.status ?? 500, next.body ?? { error: "mock loot error" }, next.headers || {});
          }
          return jsonOut(200, { ok: true });
        }
        if (req.method === "POST" && /\/heartbeat$/.test(pathname)) {
          return jsonOut(200, { ok: true });
        }
        if ((req.method === "PUT" || req.method === "DELETE") && pathname.startsWith("/api/presence/")) {
          return jsonOut(200, { ok: true });
        }
        return jsonOut(404, { error: "not found" });
      } catch (err) {
        try { jsonOut(500, { error: String(err && err.message ? err.message : err) }); } catch {}
      }
    });
  });
  await new Promise((resolve, reject) => {
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      mock.base = `http://127.0.0.1:${srv.address().port}`;
      mock.close = async () => {
        try { srv.closeAllConnections?.(); } catch {}
        await new Promise((r) => srv.close(() => r()));
      };
      resolve();
    });
  });
  return mock;
}

function trashPieceLog({
  zone = "Trash Test Zone",
  mapId = 310,
  server = 9101,
  uid = 4101,
  timeMs,
  label = "Trash",
  count = 20,
  player = "Élara",
  target = "Enemy",
}) {
  const lines = [];
  for (let i = 0; i < count; i++) {
    const ts = fmtLogTs(timeMs + i * 10);
    const enemyGuid = `Creature-0-${server}-${mapId}-${uid}-0001`;
    if (i % 2 === 0) {
      lines.push(`${ts}  SWING_DAMAGE,Player-1,"${player}",0x511,0x80000000,${enemyGuid},"${target}",0xa48,0x80,1,2,3`);
    } else {
      lines.push(`${ts}  SWING_DAMAGE,${enemyGuid},"${target}",0xa48,0x80,Player-1,"${player}",0x511,0x80000000,1,2,3`);
    }
  }
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

function trashBossLog({
  zone = "Trash Test Zone",
  mapId = 310,
  server = 9101,
  uid = 4101,
  boss = "Trash Boss",
  startMs,
  durationMs = 20000,
  success = 1,
  id = 1,
  groupSize = 5,
} = {}) {
  const ts = fmtLogTs(startMs);
  const end = fmtLogTs(startMs + durationMs);
  const enemy = `Creature-0-${server}-${mapId}-${uid}-0002`;
  const lines = [
    `${ts}  ENCOUNTER_START,${id},"${boss}",1,${groupSize},${mapId}`,
    `${ts}  SWING_DAMAGE,Player-1,"Élara",0x511,0x80000000,${enemy},"${boss}",0xa48,0x80,1,2,3`,
    `${end}  ENCOUNTER_END,${id},"${boss}",1,${groupSize},${success},${durationMs}`,
  ];
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

async function listPulls(raidId) {
  const res = await fetch(`${server.base}/api/raids/${raidId}`);
  assert.equal(res.status, 200);
  return (await res.json()).pulls;
}

async function findSession(raidId) {
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    let url = `${server.base}/api/sessions?limit=50`;
    if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
    const body = await (await fetch(url)).json();
    const found = (body.sessions || []).find((x) => x.raidId === raidId);
    if (found) return found;
    if (!body.nextCursor) break;
    cursor = body.nextCursor;
  }
  return null;
}

async function waitPulls(raidId, count, timeoutMs = 15000) {
  return waitFor(async () => {
    const pulls = await listPulls(raidId);
    return pulls.length >= count ? pulls : null;
  }, timeoutMs, `${count} uploaded pull(s) for ${raidId}`);
}

async function getRawPull(raidId, n) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}/raw`);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(res.status, 200, `GET raw pull ${n}: ${res.status} ${buf.toString("utf8").slice(0, 200)}`);
  assert.equal(res.headers.get("content-encoding"), null);
  const raw = zlib.gunzipSync(buf);
  return { raw, parsed: parseFull(raw) };
}

async function getParsed(raidId, n) {
  return (await getRawPull(raidId, n)).parsed;
}

function listFilesRec(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRec(p));
    else if (entry.isFile()) out.push(p);
  }
  return out;
}

function newScenario(name) {
  const root = fs.mkdtempSync(path.join(tempRoot, `${name}-`));
  const logsDir = path.join(root, "Logs with spaces", "nested dir");
  fs.mkdirSync(logsDir, { recursive: true });
  const stateRoot = path.join(root, "state root with spaces");
  fs.mkdirSync(stateRoot, { recursive: true });
  return { root, logsDir, stateRoot };
}

function writeChunk(filePath, chunk, flags = "a") {
  fs.writeFileSync(filePath, chunk, { flag: flags });
}

function reportLinks(text) {
  const out = [];
  const re = /https?:\/\/[^\s]+\/r\/[0-9a-f]{32}/g;
  let m;
  while ((m = re.exec(text))) out.push(m[0]);
  return out;
}

function uniqueLinks(text) {
  const seen = new Set();
  const out = [];
  for (const l of reportLinks(text)) {
    if (!seen.has(l)) {
      seen.add(l);
      out.push(l);
    }
  }
  return out;
}

function syntheticLog({ zone = "Test Zone", boss = "Test Boss", date = "11/16/2026", time = "20:00:00.000", dur = 60000, success = 1, id = 100 } = {}) {
  const ts = `${date} ${time}`;
  const lines = [
    `${ts}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${ts}  ZONE_CHANGE,1,"${zone}",1`,
    `${ts}  ENCOUNTER_START,${id},"${boss}",1,5,1`,
    `${ts}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3`,
    `${ts}  ENCOUNTER_END,${id},"${boss}",1,5,${success},${dur}`,
  ];
  return lines.join("\n") + "\n";
}

function fmtLogTs(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
}

function inventedLog({
  zone = "Invented Zone",
  mapId = 101,
  server = 7001,
  uid = 5001,
  groupSize = 5,
  boss = "Invented Boss",
  startMs = Date.UTC(2026, 10, 1, 20, 0, 0),
  durationMs = 60000,
  success = 1,
  id = 1,
  withGuid = true,
  otherMap = 0,
  otherCount = 0,
} = {}) {
  const ts = fmtLogTs(startMs);
  const endTs = fmtLogTs(startMs + durationMs);
  const lines = [
    `${ts}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${ts}  ZONE_CHANGE,${mapId},"${zone}",1`,
    `${ts}  ENCOUNTER_START,${id},"${boss}",1,${groupSize},${mapId}`,
  ];
  if (withGuid) {
    const guid = `Creature-0-${server}-${mapId}-${uid}-990001-0000A0B001`;
    lines.push(`${ts}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,${guid},"${boss}",0xa48,0x80,1,2,3`);
    lines.push(`${ts}  SWING_DAMAGE,${guid},"${boss}",0xa48,0x80,Player-1,"Tester",0x511,0x80000000,1,2,3`);
  }
  if (otherMap > 0) {
    const otherGuid = `Creature-0-${server}-${otherMap}-777-880001-0000A0B002`;
    for (let i = 0; i < otherCount; i++) {
      lines.push(`${ts}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,${otherGuid},"Outside",0xa48,0x80,1,2,3`);
    }
  }
  lines.push(`${endTs}  ENCOUNTER_END,${id},"${boss}",1,${groupSize},${success},${durationMs}`);
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

const FOREVER_CONTINUATION_MS = Date.UTC(2026, 10, 1, 21, 0, 0);
function foreverContinuation(n, overrides = {}) {
  return inventedLog({
    zone: "Blackfathom Deeps",
    mapId: 48,
    server: 6101,
    uid: 2001,
    groupSize: 5,
    boss: `Continuation Boss ${n}`,
    startMs: FOREVER_CONTINUATION_MS + (n - 2) * 10 * 60 * 1000,
    durationMs: 20000,
    success: 1,
    id: 500 + n,
    ...overrides,
  });
}

function classLog() {
  const ts = "11/16/2026 20:00:00.000";
  const classes = [
    ["Warrior", 12294], ["Paladin", 635], ["Hunter", 2973], ["Rogue", 1752],
    ["Priest", 585], ["Shaman", 403], ["Mage", 133], ["Warlock", 686], ["Druid", 5176],
  ];
  const lines = [
    `${ts}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${ts}  ZONE_CHANGE,1,"Class Zone",1`,
    `${ts}  ENCOUNTER_START,77,"Class Boss",1,5,1`,
  ];
  for (let i = 0; i < classes.length; i++) {
    const [name, id] = classes[i];
    const guid = `Player-1-0A1B2C0${i}`;
    lines.push(`${ts}  SWING_DAMAGE,${guid},"${name}",0x511,0x80000000,Creature-1,"Boss",0xa48,0x80,${guid},0000000000000000,2,3,4,0,5,0,0,0,1,84,100,0,0,0,0,0,0,100,200,-1,1,0,0,0,nil,nil,nil`);
    lines.push(`${ts}  SPELL_CAST_SUCCESS,${guid},"${name}",0x511,0x80000000,Creature-1,"Boss",0xa48,0x80,${id},"Spell",0x1`);
  }
  lines.push(`${ts}  ENCOUNTER_END,77,"Class Boss",1,5,1,1000`);
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

async function runOnce(args, { envExtra = {}, timeoutMs = 20000 } = {}) {
  const child = spawn(helperBin, args, {
    env: { ...process.env, ...envExtra },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => { stdout += d.toString(); });
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  let timedOut = false;
  const code = await Promise.race([
    new Promise((resolve) => child.on("exit", (c) => resolve(c))),
    sleep(timeoutMs).then(() => {
      timedOut = true;
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      return -1;
    }),
  ]);
  return { code, stdout, stderr, timedOut };
}

// ---------------------------------------------------------------------------

async function scenarioPreExisting() {
  console.log("scenario: pre-existing pulls ignored without --from-start, uploaded with it, path with spaces");
  const s = newScenario("preexisting");
  const fixtureBytes = fixture("forever");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  fs.writeFileSync(logPath, fixtureBytes);

  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raid1 = await h1.raidId();
    assert.ok(/\/r\/[0-9a-f]{32}/.test(h1.stdout), "report link printed at start");
    await sleep(2300);
    assert.deepEqual(await listPulls(raid1), [], "pre-existing pull must be ignored without --from-start");
    assert.ok(!h1.stdout.includes("uploaded pull"));
    h1.assertRunning();
  } finally {
    await h1.stop();
  }

  const stateRoot2 = path.join(s.root, "state from start");
  fs.mkdirSync(stateRoot2);
  const h2 = startHelper({
    logsDir: s.logsDir,
    stateRoot: stateRoot2,
    url: server.base,
    args: ["--from-start"],
  });
  try {
    const raid2 = await h2.raidId();
    const pulls = await waitPulls(raid2, 1);
    assert.deepEqual(pulls.map((p) => p.pull), [1]);
    const parsed = await getParsed(raid2, 1);
    assertParsedMatches("from-start pull matches full-log parse", parsed, fixtureBytes);
    assert.ok(h2.stdout.includes(`uploaded pull 1: ${server.base}/r/${raid2}`));
    const key = h2.key();
    assert.match(key, /^[0-9a-f]{32}$/);
    assert.ok(!h2.stdout.includes(key) && !h2.stderr.includes(key), "edit key absent from output");
    const stateDir = h2.stateDir;
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    const stateFile = path.join(stateDir, "state");
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
    await sleep(1300);
    const stateMtime = fs.statSync(stateFile).mtimeMs;
    await sleep(1500);
    assert.equal(fs.statSync(stateFile).mtimeMs, stateMtime, "idle poll does not rewrite the state file");
    for (const f of listFilesRec(stateDir)) {
      assert.ok(!fs.readFileSync(f).toString("utf8").includes("Authorization"), `no old auth header in ${path.basename(f)}`);
    }
  } finally {
    await h2.stop();
  }
}

async function scenarioChunkSplit() {
  console.log("scenario: chunks split mid-line and mid-UTF-8 character, waiting for log");
  const s = newScenario("chunks");
  const bytes = fixture("spans");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raid = await h.raidId();
    await waitFor(() => h.stdout.includes("waiting for a combat log"), 4000, "waiting message");
    let utf8Split = bytes.findIndex((b) => b >= 0xc2);
    assert.ok(utf8Split > 0, "fixture has a non-ASCII character");
    writeChunk(logPath, bytes.subarray(0, utf8Split + 1), "w");
    await sleep(1300);
    assert.deepEqual(await listPulls(raid), []);
    const endLine = bytes.indexOf(Buffer.from("ENCOUNTER_END"));
    assert.ok(endLine > utf8Split);
    const midLineSplit = endLine + Math.floor((bytes.indexOf(Buffer.from("\n"), endLine) - endLine) / 2);
    assert.ok(midLineSplit > utf8Split);
    writeChunk(logPath, bytes.subarray(utf8Split + 1, midLineSplit));
    await sleep(1300);
    assert.deepEqual(await listPulls(raid), []);
    writeChunk(logPath, bytes.subarray(midLineSplit));
    const pulls = await waitPulls(raid, 1);
    assert.deepEqual(pulls.map((p) => p.pull), [1]);
    const parsed = await getParsed(raid, 1);
    assertParsedMatches("chunked pull matches full-log parse", parsed, bytes);
  } finally {
    await h.stop();
  }
}

async function scenarioReloadHeader() {
  console.log("scenario: mid-encounter reload header with older timestamps");
  const s = newScenario("reload");
  const bytes = fixture("reload");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, bytes.subarray(0, 4096), "w");
    await sleep(300);
    writeChunk(logPath, bytes.subarray(4096));
    const pulls = await waitPulls(raid, 1);
    await sleep(1200);
    assert.equal((await listPulls(raid)).length, 1, "reload header must not split the encounter");
    assert.deepEqual(pulls.map((p) => p.pull), [1]);
    assertParsedMatches("reload pull matches full-log parse", await getParsed(raid, 1), bytes);
  } finally {
    await h.stop();
  }
}

async function scenarioTruncation() {
  console.log("scenario: truncation restarts from the top");
  const s = newScenario("truncation");
  const first = fixture("forever");
  const second = foreverContinuation(2);
  const replacement = foreverContinuation(3);
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, first, "w");
    await waitPulls(raid, 1);
    assertParsedMatches("first pull matches full parse", await getParsed(raid, 1), first);
    fs.truncateSync(logPath, 0);
    await sleep(1400);
    assert.ok(h.stderr.includes("truncated"), `expected truncation warning, got: ${h.stderr}`);
    writeChunk(logPath, second, "w");
    const pulls = await waitPulls(raid, 2);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2]);
    assertParsedMatches("post-truncation pull matches full parse", await getParsed(raid, 2), second);
    const tmpReplacement = path.join(s.logsDir, "replacement.tmp");
    fs.writeFileSync(tmpReplacement, replacement);
    fs.renameSync(tmpReplacement, logPath);
    await waitFor(() => h.stderr.includes("replaced"), 4000, "replacement warning");
    const pulls3 = await waitPulls(raid, 3);
    assert.deepEqual(pulls3.map((p) => p.pull), [1, 2, 3]);
    assertParsedMatches("replacement pull matches full parse", await getParsed(raid, 3), replacement);
  } finally {
    await h.stop();
  }
}

async function scenarioNewerFile() {
  console.log("scenario: newer log file appears");
  const s = newScenario("newer");
  const oldBytes = fixture("forever");
  const newBytes = foreverContinuation(2);
  const oldPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const newPath = path.join(s.logsDir, "WoWCombatLog-2.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raid = await h.raidId();
    await waitFor(() => h.stdout.includes("waiting for a combat log"), 4000, "waiting message");
    writeChunk(oldPath, oldBytes, "w");
    await waitPulls(raid, 1);
    assertParsedMatches("old file pull matches full parse", await getParsed(raid, 1), oldBytes);
    writeChunk(newPath, newBytes, "w");
    const pulls = await waitPulls(raid, 2);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2]);
    assertParsedMatches("new file pull matches full parse", await getParsed(raid, 2), newBytes);
    assert.ok(h.stdout.includes("newer log WoWCombatLog-2.txt found"), "switched after finishing old file");
  } finally {
    await h.stop();
  }
}

async function scenarioIncompletePulls() {
  console.log("scenario: incomplete pulls are skipped with one plain message, not uploaded or retried");
  const s = newScenario("incomplete");
  const full = fixture("forever");
  const lines = full.toString("utf8").split("\n");
  const withoutEnd = lines.filter((l) => !l.includes("ENCOUNTER_END")).join("\n");
  const combined = Buffer.from(withoutEnd + (withoutEnd.endsWith("\n") ? "" : "\n") + full.toString("utf8"), "utf8");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, combined, "w");
    const pulls = await waitPulls(raid, 1);
    assert.deepEqual(pulls.map((p) => p.pull), [2]);
    assertParsedMatches("second pull after incomplete matches full parse", await getParsed(raid, 2), full);
    const incompleteCount = (h.stderr.match(/skipped incomplete pull 1: no matching ENCOUNTER_END/g) || []).length;
    assert.equal(incompleteCount, 1, `one incomplete message, got: ${h.stderr}`);
    const pendingDir = path.join(h.stateDir, "pending", raid);
    assert.ok(!fs.existsSync(pendingDir) || !fs.readdirSync(pendingDir).some((f) => f.startsWith("1.")));
  } finally {
    await h.stop();
  }
}

async function scenarioMissingEndFileSwitch() {
  console.log("scenario: missing ENCOUNTER_END closed by a file switch");
  const s = newScenario("missing-end-switch");
  const full = fixture("forever");
  const newBytes = fixture("spans");
  const lines = full.toString("utf8").split("\n");
  const unfinished = lines.filter((l) => !l.includes("ENCOUNTER_END")).join("\n");
  const oldPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const newPath = path.join(s.logsDir, "WoWCombatLog-2.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raid = await h.raidId();
    await waitFor(() => h.stdout.includes("waiting for a combat log"), 4000, "waiting message");
    writeChunk(oldPath, unfinished, "w");
    await sleep(1400);
    assert.deepEqual(await listPulls(raid), []);
    writeChunk(newPath, newBytes, "w");
    const pulls = await waitPulls(raid, 1);
    assert.deepEqual(pulls.map((p) => p.pull), [2]);
    assertParsedMatches("new file pull after unfinished old matches full parse", await getParsed(raid, 2), newBytes);
    assert.ok(h.stderr.includes("skipped incomplete pull 1: no matching ENCOUNTER_END"));
  } finally {
    await h.stop();
  }
}

async function scenarioRestartMidRaid() {
  console.log("scenario: restart mid-raid continues same raid and key without duplicating or skipping");
  const s = newScenario("restart");
  const first = fixture("forever");
  const second = foreverContinuation(2);
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid;
  let key;
  try {
    raid = await h1.raidId();
    key = h1.key();
    writeChunk(logPath, first, "w");
    await waitPulls(raid, 1);
  } finally {
    await h1.stop();
  }
  writeChunk(logPath, second);
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  try {
    const raid2 = await h2.raidId();
    assert.equal(raid2, raid, "same raid id after restart");
    assert.equal(h2.key(), key, "same edit key after restart");
    const pulls = await waitPulls(raid, 2);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2]);
    assertParsedMatches("pull 1 after restart", await getParsed(raid, 1), first);
    assertParsedMatches("pull 2 after restart", await getParsed(raid, 2), second);
    assert.ok(h2.stdout.includes("resuming WoWCombatLog-1.txt at byte"), "resumed from saved position");
    await sleep(1200);
    assert.equal((await listPulls(raid)).length, 2, "no duplicate pulls after restart");
  } finally {
    await h2.stop();
  }
}

async function scenarioCrashBetweenClaimAndStateUpdate() {
  console.log("scenario: crash between claim and state update replays with the same key");
  const s = newScenario("crash-claim");
  const first = fixture("forever");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid;
  let key;
  try {
    raid = await h1.raidId();
    key = h1.key();
    writeChunk(logPath, first, "w");
    await waitPulls(raid, 1);
  } finally {
    await h1.stop();
  }
  // Simulate a state file saved before the first pull was committed, while the
  // Worker already claimed the raid on the first accepted PUT.
  const stateFile = path.join(s.stateRoot, "combatscribe-live-helper", "state");
  let text = fs.readFileSync(stateFile, "utf8");
  text = text.replace(/^next_pull=\d+$/m, "next_pull=1");
  text = text.replace(/^log_offset=\d+$/m, "log_offset=0");
  fs.writeFileSync(stateFile, text);
  fs.chmodSync(stateFile, 0o600);
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  try {
    const raid2 = await h2.raidId();
    assert.equal(raid2, raid, "same raid after crash");
    assert.equal(h2.key(), key, "same key after crash");
    await sleep(1500);
    const pulls = await waitPulls(raid, 1);
    assert.deepEqual(pulls.map((p) => p.pull), [1]);
    assert.ok(!h2.stderr.includes("403"), `no forbidden replay: ${h2.stderr}`);
    h2.assertRunning();
  } finally {
    await h2.stop();
  }
}

async function scenarioNewAndExpiredRaid() {
  console.log("scenario: default after a recent run starts a new raid with hint; expired default also starts a new raid");
  const s = newScenario("new-expired");
  const first = fixture("forever");
  const second = fixture("spans");
  const third = fixture("acl");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid1;
  let key1;
  try {
    raid1 = await h1.raidId();
    key1 = h1.key();
    writeChunk(logPath, first, "w");
    await waitPulls(raid1, 1);
  } finally {
    await h1.stop();
  }
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid2;
  let key2;
  try {
    raid2 = await h2.raidId();
    key2 = h2.key();
    assert.notEqual(raid2, raid1, "default start creates a new raid id");
    assert.notEqual(key2, key1, "default start creates a new edit key");
    const hintLines = h2.stderr.split("\n").filter((l) => l.includes("new report started"));
    assert.equal(hintLines.length, 1, `one hint line, got: ${h2.stderr}`);
    assert.match(hintLines[0], /new report started/);
    assert.match(hintLines[0], /--resume continues the previous report/);
    assert.ok(hintLines[0].includes(`${server.base}/r/${raid1}`), `hint has previous link: ${hintLines[0]}`);
    await waitFor(() => {
      const st = fs.readFileSync(path.join(s.stateRoot, "combatscribe-live-helper", "state"), "utf8");
      return st.includes(`raid_id=${raid2}\n`) && new RegExp(`^log_offset=${first.length}$`, "m").test(st);
    }, 4000, "new raid startup scan");
    writeChunk(logPath, second);
    await waitPulls(raid2, 1);
    assertParsedMatches("new raid pull matches full parse", await getParsed(raid2, 1), second);
  } finally {
    await h2.stop();
  }
  const missed = fixture("reload");
  writeChunk(logPath, missed);
  const stateFile = path.join(s.stateRoot, "combatscribe-live-helper", "state");
  const stateText = fs.readFileSync(stateFile, "utf8").replace(/last_pull_sec=\d+/, "last_pull_sec=1");
  fs.writeFileSync(stateFile, stateText);
  const h3 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raid3 = await h3.raidId();
    assert.notEqual(raid3, raid2, "expired last pull starts a new raid id");
    assert.ok(!h3.stderr.includes("new report started"), "no recent-fight hint after the 4 hour window");
    await sleep(2300);
    assert.deepEqual(await listPulls(raid3), [], "expired new raid skips pulls already finished at startup");
    writeChunk(logPath, third);
    await waitPulls(raid3, 1);
    assertParsedMatches("post-expiry pull matches full parse", await getParsed(raid3, 1), third);
  } finally {
    await h3.stop();
  }
}

async function scenarioRotationOldPendingKey() {
  console.log("scenario: rotation uploads old-raid pending pulls with that raid's key");
  const s = newScenario("rotation-pending");
  const first = fixture("forever");
  const second = foreverContinuation(2);
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid1;
  let key1;
  try {
    raid1 = await h1.raidId();
    key1 = h1.key();
    writeChunk(logPath, first, "w");
    await waitPulls(raid1, 1);
    await server.stop();
    // Old raid gets a pending pull while the server is down.
    writeChunk(logPath, second);
    const pendingPath = path.join(h1.stateDir, "pending", raid1, "2.txt.gz");
    await waitFor(() => fs.existsSync(pendingPath), 5000, "old pending pull 2");
  } finally {
    await h1.stop();
  }
  // Restart with the default new report while the server is still down.
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid2;
  let key2;
  try {
    raid2 = await h2.raidId();
    key2 = h2.key();
    assert.notEqual(raid2, raid1);
    assert.notEqual(key2, key1);
    assert.ok(h2.stderr.includes(`--resume continues the previous report: ${server.base}/r/${raid1}`));
    const state = h2.stateText();
    assert.match(state, new RegExp(`raid_key=${raid1}:${key1}`), "old raid key retained for pending pull");
    server = await spawnWrangler(server.port, server.persistDir);
    const oldPulls = await waitPulls(raid1, 2, 20000);
    assert.deepEqual(oldPulls.map((p) => p.pull), [1, 2]);
    assertParsedMatches("old-raid pending pull uploaded with old key", await getParsed(raid1, 2), second);
    const third = fixture("acl");
    writeChunk(logPath, third);
    await waitPulls(raid2, 1, 20000);
    assertParsedMatches("new raid pull after rotation", await getParsed(raid2, 1), third);
  } finally {
    await h2.stop();
  }
}

async function scenarioOldVersionState() {
  console.log("scenario: old version state without edit key starts a new raid and quarantines old pending");
  const s = newScenario("old-state");
  const oldRaid = "a".repeat(31) + "1";
  const stateDir = path.join(s.stateRoot, "combatscribe-live-helper");
  const oldPendingDir = path.join(stateDir, "pending", oldRaid);
  fs.mkdirSync(oldPendingDir, { recursive: true });
  const pendingBytes = Buffer.from("old pending gzip bytes");
  fs.writeFileSync(path.join(oldPendingDir, "1.txt.gz"), pendingBytes);
  fs.writeFileSync(path.join(oldPendingDir, "1.meta"), "result=kill\nduration_ms=1\nend=1\nfingerprint=" + "a".repeat(64) + "\n");
  fs.writeFileSync(
    path.join(stateDir, "state"),
    `version=1\nraid_id=${oldRaid}\nnext_pull=2\nlast_pull_sec=${Math.floor(Date.now() / 1000)}\nlog_name_hex=\nlog_offset=0\nlog_inode=0\nlog_inode_hi=0\nlog_dev=0\nhead_hash=0\nhas_log=false\n`,
    { mode: 0o600 },
  );
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const newRaid = await h.raidId();
    assert.notEqual(newRaid, oldRaid, "new raid id");
    const state = h.stateText();
    assert.match(state, /^version=2$/m);
    assert.match(state, /^edit_key=[0-9a-f]{32}$/m);
    assert.ok(/state file has no edit key; starting a new raid; moved 1 pending pull\(s\) to failed\//.test(h.stdout + h.stderr), "one migration line");
    const failedPath = path.join(stateDir, "failed", `${oldRaid}-pull-1.txt.gz`);
    assert.ok(fs.existsSync(failedPath), "old pending moved to failed/");
    assert.deepEqual(fs.readFileSync(failedPath), pendingBytes, "failed bytes preserved");
    assert.ok(!fs.existsSync(path.join(oldPendingDir, "1.txt.gz")));
    assert.ok(!fs.existsSync(path.join(oldPendingDir, "1.meta")));
    assert.equal((h.stdout + h.stderr).split("\n").filter((l) => l.includes("no edit key")).length, 1, "single migration line");
    await sleep(1200);
    h.assertRunning();
  } finally {
    await h.stop();
  }
}

async function scenarioOversizedGzip() {
  console.log("scenario: gzipped pull over 8 MiB is rejected clearly");
  const s = newScenario("oversized-gzip");
  const base = fixture("forever");
  const next = foreverContinuation(2);
  const lines = base.toString("utf8").split("\n");
  const startIdx = lines.findIndex((l) => l.includes("ENCOUNTER_START"));
  const noisy = randomBytes(9000000).toString("base64");
  assert.ok(noisy.length < 32 * 1024 * 1024);
  const gzHeavy = [...lines.slice(0, startIdx + 1), noisy, ...lines.slice(startIdx + 1)];
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, Buffer.from(gzHeavy.join("\n"), "utf8"), "w");
    await waitFor(() => h.stderr.includes("too big") && h.stderr.includes("8 MiB"), 20000, "8 MiB gzip message");
    assert.deepEqual(await listPulls(raid), []);
    writeChunk(logPath, next);
    const pulls = await waitPulls(raid, 1, 12000);
    assert.deepEqual(pulls.map((p) => p.pull), [2]);
    assertParsedMatches("pull after gzip-limit pull matches full parse", await getParsed(raid, 2), next);
  } finally {
    await h.stop();
  }
}

async function scenarioPullNumberLimit() {
  console.log("scenario: pull number over 999 is kept locally with a clear message");
  const s = newScenario("pull-limit");
  const first = fixture("forever");
  const second = foreverContinuation(2);
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid;
  try {
    raid = await h1.raidId();
    writeChunk(logPath, first, "w");
    await waitPulls(raid, 1);
  } finally {
    await h1.stop();
  }
  const stateFile = path.join(s.stateRoot, "combatscribe-live-helper", "state");
  const text = fs.readFileSync(stateFile, "utf8").replace(/next_pull=\d+/, "next_pull=1000");
  fs.writeFileSync(stateFile, text);
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  try {
    await h2.raidId();
    writeChunk(logPath, second);
    await waitFor(() => h2.stderr.includes("pull number limit is 999"), 8000, "pull number limit message");
    assert.deepEqual((await listPulls(raid)).map((p) => p.pull), [1]);
    assert.ok(fs.existsSync(path.join(h2.stateDir, "failed", `${raid}-pull-1000.txt.gz`)));
    h2.assertRunning();
  } finally {
    await h2.stop();
  }
}

async function scenarioCliErrors() {
  console.log("scenario: help, usage errors and removed options are clear");
  const s = newScenario("cli-errors");
  const stateRoot = path.join(s.root, "cli-state");
  fs.mkdirSync(stateRoot);
  for (const args of [["--help"], ["stream", "--help"], ["upload", "--help"]]) {
    const r = await runOnce(args, { envExtra: { XDG_STATE_HOME: stateRoot } });
    assert.equal(r.code, 0, args.join(" "));
    assert.match(r.stdout, /^usage: helper /);
    assert.equal(r.stderr, "");
  }
  let helpText = (await runOnce(["--help"], { envExtra: { XDG_STATE_HOME: stateRoot } })).stdout;
  assert.match(helpText, /--resume/);
  assert.ok(!helpText.includes("--new"), "top help omits removed --new");
  let streamHelp = (await runOnce(["stream", "--help"], { envExtra: { XDG_STATE_HOME: stateRoot } })).stdout;
  assert.match(streamHelp, /--resume/);
  assert.ok(!streamHelp.includes("--new"), "stream help omits removed --new");
  let r = await runOnce(["stream", s.logsDir, "--url", server.base, "--new"], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--new was removed/);
  assert.match(r.stderr, /default/);
  assert.match(r.stderr, /--resume/);
  r = await runOnce(["stream", s.logsDir, "--url", server.base, "--resume", "--from-start"], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--resume cannot be combined with --from-start/);
  assert.ok(!fs.existsSync(path.join(stateRoot, "combatscribe-live-helper", "state")), "usage errors write no state");
  r = await runOnce(["stream", path.join(s.logsDir, "missing"), "--url", server.base], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /cannot access Logs directory/);
  r = await runOnce(["stream", s.logsDir, "--url", "http://example.test"], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--url must use https/);
  r = await runOnce(["stream", s.logsDir], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /missing --url/);
  r = await runOnce(["stream", s.logsDir, "--url", server.base, "--token" + "-file", "x"], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 2);
  assert.ok(r.stderr.includes("--token" + "-file is not supported"));
  assert.match(r.stderr, /helper stream/);
  assert.match(r.stderr, /helper upload/);
  r = await runOnce([s.logsDir, "--url", server.base], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /missing subcommand/);
  assert.match(r.stderr, /helper stream/);
  assert.match(r.stderr, /helper upload/);
  r = await runOnce(["upload", s.logsDir, "--url", server.base], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /not a regular file/);
  r = await runOnce(["upload", path.join(s.root, "missing.log"), "--url", server.base], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /cannot access log file/);
}

async function scenarioUploadInputHandling() {
  console.log("scenario: upload handles CRLF, partial last line, non-Forever, empty and no-boss logs without state");
  // Fresh Worker storage so upload-mode duplicate checks start empty.
  await server.stop();
  server = await spawnWrangler(await getFreePort(), path.join(tempRoot, "wrangler-upload-state"));
  const s = newScenario("upload-input");
  const stateRoot = path.join(s.root, "upload state");
  fs.mkdirSync(stateRoot);
  const baseEnv = { XDG_STATE_HOME: stateRoot };
  // CRLF and missing final newline.
  let crlf = fixture("forever").toString("utf8").replace(/\n/g, "\r\n");
  if (crlf.endsWith("\r\n")) crlf = crlf.slice(0, -2);
  const crlfPath = path.join(s.root, "crlf.txt");
  fs.writeFileSync(crlfPath, crlf);
  let r = await runOnce(["upload", crlfPath, "--url", server.base], { envExtra: baseEnv });
  assert.equal(r.code, 0, r.stderr);
  const links = uniqueLinks(r.stdout);
  assert.equal(links.length, 1);
  const raid = links[0].split("/r/")[1];
  const pulls = await waitPulls(raid, 1);
  const raw = (await getRawPull(raid, 1)).raw;
  // Compare against the LF fixture through the browser cutter.
  const browserPulls = [];
  const cutter = CslPullCut.createCutter({ onPull: (p) => browserPulls.push(p) });
  const lfBytes = fixture("forever");
  cutter.push(lfBytes);
  cutter.finish();
  assert.ok(raw.equals(Buffer.from(browserPulls[0].bytes)), "CRLF pull normalizes like browser");
  assertParsedMatches("upload CRLF partial last line parsed", await getParsed(raid, 1), lfBytes);
  const helperState = path.join(stateRoot, "combatscribe-live-helper");
  assert.ok(!fs.existsSync(path.join(helperState, "state")), "upload does not write stream state");
  assert.ok(fs.existsSync(path.join(helperState, "reports", raid)), "upload keeps a recent report key for later loot");
  assert.equal(fs.statSync(helperState).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(helperState, "reports", raid)).mode & 0o777, 0o600);

  const badCases = [
    ["hello world\n", /not a WoW: Forever combat log/],
    ["7/27 20:00:00.000  SWING_DAMAGE,1,2,3\n", /Turtle WoW \/ vanilla/],
    [`11/16/2026 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n`, /No boss pulls found/],
  ];
  for (const [i, [text, re]] of badCases.entries()) {
    const p = path.join(s.root, `bad-${i}.txt`);
    fs.writeFileSync(p, text);
    r = await runOnce(["upload", p, "--url", server.base], { envExtra: baseEnv });
    assert.notEqual(r.code, 0, `bad case ${i}`);
    assert.match(r.stderr, re, `bad case ${i}`);
    assert.deepEqual(fs.readdirSync(path.join(helperState, "reports")), [raid], `bad case ${i} adds no report record`);
  }
}

async function scenarioUploadOneAndDuplicate() {
  console.log("scenario: upload one session, then re-upload duplicate prints existing link");
  const s = newScenario("upload-one");
  const stateRoot = path.join(s.root, "upload state");
  fs.mkdirSync(stateRoot);
  const logPath = path.join(s.root, "one.txt");
  const bytes = fixture("spans");
  fs.writeFileSync(logPath, bytes);
  let r = await runOnce(["upload", logPath, "--url", server.base], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /uploading session 1\/1 pull 1\/1/);
  assert.match(r.stdout, /uploaded pull 1:/);
  const links = uniqueLinks(r.stdout);
  assert.equal(links.length, 1);
  const raid = links[0].split("/r/")[1];
  assert.match(r.stdout.trim().split("\n").at(-1), new RegExp(`^report: .*/r/${raid}$`));
  await waitPulls(raid, 1);
  assertParsedMatches("uploaded pull matches full parse", await getParsed(raid, 1), bytes);
  const sessionsBefore = (await (await fetch(`${server.base}/api/sessions?limit=50`)).json()).sessions.length;
  r = await runOnce(["upload", logPath, "--url", server.base], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /already uploaded/);
  assert.ok(r.stdout.includes(links[0]), "duplicate prints existing link");
  assert.match(r.stdout.trim().split("\n").at(-1), /^report: .*\(already uploaded\)$/);
  const sessionsAfter = (await (await fetch(`${server.base}/api/sessions?limit=50`)).json()).sessions.length;
  assert.equal(sessionsAfter, sessionsBefore, "duplicate created no new session");
}

async function scenarioUploadSeveralSessions() {
  console.log("scenario: upload several sessions creates one report per session and parity with browser");
  const s = newScenario("upload-several");
  const stateRoot = path.join(s.root, "upload state");
  fs.mkdirSync(stateRoot);
  const logBytes = Buffer.concat([
    inventedLog({ zone: "First Dungeon", mapId: 201, server: 7001, uid: 5001, boss: "First Boss", startMs: Date.UTC(2026, 10, 16, 23, 0, 0) }),
    inventedLog({ zone: "Second Dungeon", mapId: 202, server: 7001, uid: 5002, boss: "Second Boss", startMs: Date.UTC(2026, 10, 16, 23, 30, 0), durationMs: 90000 }),
  ]);
  const logPath = path.join(s.root, "several.txt");
  fs.writeFileSync(logPath, logBytes);
  const r = await runOnce(["upload", logPath, "--url", server.base], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /uploaded 2 pulls in 2 sessions/);
  const links = uniqueLinks(r.stdout);
  const reportLines = r.stdout.split("\n").filter((l) => /^report: /.test(l));
  assert.equal(reportLines.length, 2, "one report line per session");
  assert.equal(uniqueLinks(reportLines.join("\n")).length, 2);
  // Browser cutter parity: same split and byte-identical raw pulls.
  const browserPulls = [];
  const cutter = CslPullCut.createCutter({
    onPull: (p) => browserPulls.push({ ...p }),
    onOversized: (p) => { throw new Error(`unexpected oversized ${p.number}`); },
  });
  for (let i = 0; i < logBytes.length; i += 113) cutter.push(logBytes.subarray(i, Math.min(logBytes.length, i + 113)));
  cutter.finish();
  const groups = CslPullCut.groupSessions(browserPulls, 4 * 60 * 60 * 1000);
  assert.equal(groups.length, 2, "browser session count");
  assert.equal(groups.map((g) => g.pulls.length).join(","), "1,1");
  for (let si = 0; si < groups.length; si++) {
    const raidLink = reportLines[si].trim().split(" ")[1];
    const raidId = raidLink.split("/r/")[1];
    for (let pi = 0; pi < groups[si].pulls.length; pi++) {
      const expected = Buffer.from(groups[si].pulls[pi].bytes);
      const actual = (await getRawPull(raidId, pi + 1)).raw;
      assert.ok(actual.equals(expected), `parity raw bytes session ${si} pull ${pi}`);
      assert.equal(createHash("sha256").update(actual).digest("hex"), createHash("sha256").update(expected).digest("hex"));
    }
  }
}

async function scenarioUploadWhileStreamRuns() {
  console.log("scenario: upload runs safely while stream is running and does not touch stream state");
  const s = newScenario("upload-stream");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  fs.writeFileSync(logPath, fixture("forever"));
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--from-start"] });
  try {
    const streamRaid = await h.raidId();
    await waitPulls(streamRaid, 1);
    const stateFile = path.join(h.stateDir, "state");
    const before = fs.readFileSync(stateFile, "utf8");
    const mtimeBefore = fs.statSync(stateFile).mtimeMs;
    const uploadFile = path.join(s.root, "separate.txt");
    fs.writeFileSync(uploadFile, fixture("spans"));
    const r = await runOnce(["upload", uploadFile, "--url", server.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
    assert.equal(r.code, 0, r.stderr);
    const uploadLinks = uniqueLinks(r.stdout);
    assert.equal(uploadLinks.length, 1);
    assert.notEqual(uploadLinks[0].split("/r/")[1], streamRaid);
    assert.equal(fs.readFileSync(stateFile, "utf8"), before, "upload left stream state unchanged");
    assert.equal(fs.statSync(stateFile).mtimeMs, mtimeBefore, "upload did not rewrite stream state");
    assert.ok(!fs.existsSync(path.join(h.stateDir, "curl.config")), "upload did not use stream temp config");
    h.assertRunning();
  } finally {
    await h.stop();
  }
}

async function scenario429ThenSuccess() {
  console.log("scenario: upload honors Retry-After on 429 and succeeds after a bounded retry");
  const s = newScenario("429");
  const stateRoot = path.join(s.root, "state");
  fs.mkdirSync(stateRoot);
  const logPath = path.join(s.root, "one.txt");
  fs.writeFileSync(logPath, fixture("forever"));
  let puts = 0;
  const fake = await startFakeServer((info) => {
    if (info.method === "PUT") {
      puts += 1;
      if (puts === 1) {
        return { status: 429, headers: { "Retry-After": "1" }, body: { error: "too many uploads; try again later" } };
      }
      return { status: 201, body: { ok: true } };
    }
    return { status: 404, body: { error: "not found" } };
  });
  try {
    const started = Date.now();
    const r = await runOnce(["upload", logPath, "--url", fake.base], { envExtra: { XDG_STATE_HOME: stateRoot } });
    const elapsed = Date.now() - started;
    assert.equal(r.code, 0, r.stderr);
    assert.equal(puts, 2, "one retry after 429");
    assert.match(r.stderr, /retrying in 1s/);
    assert.ok(elapsed >= 900, `honored Retry-After (elapsed ${elapsed}ms)`);
    assert.equal(uniqueLinks(r.stdout).length, 1);
  } finally {
    await fake.close();
  }
}

async function scenarioUploadClosed() {
  console.log("scenario: upload shows server reason for closed/403 and does not retry endlessly");
  const s = newScenario("closed");
  const stateRoot = path.join(s.root, "state");
  fs.mkdirSync(stateRoot);
  const logPath = path.join(s.root, "one.txt");
  fs.writeFileSync(logPath, fixture("forever"));
  let puts = 0;
  const fake = await startFakeServer((info) => {
    if (info.method === "PUT") {
      puts += 1;
      return { status: 403, body: { error: "public uploads are closed" } };
    }
    return { status: 404, body: { error: "not found" } };
  });
  try {
    const started = Date.now();
    const r = await runOnce(["upload", logPath, "--url", fake.base], { envExtra: { XDG_STATE_HOME: stateRoot }, timeoutMs: 10000 });
    assert.notEqual(r.code, 0);
    assert.ok(Date.now() - started < 5000, "no endless retry");
    assert.match(r.stderr, /public uploads are closed/);
    assert.equal(puts, 1, "no retry on 403");
    assert.match(r.stderr, /failed:/);
  } finally {
    await fake.close();
  }
}

async function scenarioStreamClosedKeepsPending() {
  console.log("scenario: stream closed uploads keep the fight pending and say what to do");
  const s = newScenario("stream-closed");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const fake = await startFakeServer((info) => {
    if (info.method === "PUT") return { status: 403, body: { error: "public uploads are closed" } };
    return { status: 404, body: { error: "not found" } };
  });
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: fake.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, fixture("forever"), "w");
    await waitFor(() => h.stderr.includes("public uploads are closed"), 8000, "closed reason");
    assert.match(h.stderr, /keeping it pending/);
    assert.match(h.stderr, /try again later/);
    const pending = path.join(h.stateDir, "pending", raid, "1.txt.gz");
    assert.ok(fs.existsSync(pending), "fight kept on disk");
    const failedDir = path.join(h.stateDir, "failed");
    assert.ok(!fs.existsSync(failedDir) || fs.readdirSync(failedDir).length === 0);
    h.assertRunning();
  } finally {
    await h.stop();
    await fake.close();
  }
}

async function scenarioWrongKey() {
  console.log("scenario: wrong edit key keeps pending, explains and does not move to failed");
  const s = newScenario("wrong-key");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const raid = "b".repeat(31) + "2";
  const goodKey = "1".repeat(32);
  const badKey = "2".repeat(32);
  const claimLog = Buffer.from(syntheticLog({ zone: "Key Zone", boss: "Key Boss" }), "utf8");
  const gz = zlib.gzipSync(claimLog);
  const fp = createHash("sha256").update(claimLog).digest("hex");
  const claim = await fetch(`${server.base}/api/raids/${raid}/pulls/1`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/gzip",
      "CF-Connecting-IP": "198.51.100.200",
      "X-Edit-Key": goodKey,
      "X-Pull-Result": "kill",
      "X-Pull-Duration-Ms": "60000",
      "X-Pull-End": "1",
      "X-Pull-Fingerprint": fp,
    },
    body: gz,
  });
  assert.equal(claim.status, 201, await claim.text());
  const stateDir = path.join(s.stateRoot, "combatscribe-live-helper");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(
    path.join(stateDir, "state"),
    `version=2\nraid_id=${raid}\nedit_key=${badKey}\nnext_pull=2\nlast_pull_sec=${now}\nlog_name_hex=\nlog_offset=0\nlog_inode=0\nlog_inode_hi=0\nlog_dev=0\nhead_hash=0\nhas_log=false\n`,
    { mode: 0o600 },
  );
  fs.writeFileSync(logPath, fixture("spans"));
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  try {
    await h.raidId();
    await waitFor(() => h.stderr.includes("forbidden"), 8000, "forbidden key message");
    assert.match(h.stderr, /HTTP 403/);
    assert.match(h.stderr, /edit key/);
    assert.match(h.stderr, /start a new report/);
    assert.match(h.stateText(), new RegExp(`^site_url=${server.base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"), "older state without site_url resumes and records it");
    const pending = path.join(stateDir, "pending", raid, "2.txt.gz");
    await waitFor(() => fs.existsSync(pending), 5000, "pending pull 2");
    const failedDir = path.join(stateDir, "failed");
    assert.ok(!fs.existsSync(failedDir) || fs.readdirSync(failedDir).length === 0);
    assert.deepEqual((await listPulls(raid)).map((p) => p.pull), [1]);
    h.assertRunning();
  } finally {
    await h.stop();
  }
}

async function scenarioUploadsRequireHeaders() {
  console.log("scenario: stream pending without meta is quarantined rather than uploaded headerless");
  const s = newScenario("meta-missing");
  const raid = "c".repeat(31) + "3";
  const stateDir = path.join(s.stateRoot, "combatscribe-live-helper");
  const pendingDir = path.join(stateDir, "pending", raid);
  fs.mkdirSync(pendingDir, { recursive: true });
  const gz = zlib.gzipSync(Buffer.from(syntheticLog({ zone: "Old", boss: "Old" }), "utf8"));
  fs.writeFileSync(path.join(pendingDir, "1.txt.gz"), gz);
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(
    path.join(stateDir, "state"),
    `version=2\nraid_id=${raid}\nedit_key=${"3".repeat(32)}\nnext_pull=2\nlast_pull_sec=${now}\nlog_name_hex=\nlog_offset=0\nlog_inode=0\nlog_inode_hi=0\nlog_dev=0\nhead_hash=0\nhas_log=false\n`,
    { mode: 0o600 },
  );
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    await h.raidId();
    await waitFor(() => h.stderr.includes("no complete summary metadata"), 8000, "metadata quarantine message");
    const failed = path.join(stateDir, "failed", `${raid}-pull-1.txt.gz`);
    assert.ok(fs.existsSync(failed));
    assert.deepEqual(fs.readFileSync(failed), gz);
    assert.ok(!fs.existsSync(path.join(pendingDir, "1.txt.gz")));
    h.assertRunning();
  } finally {
    await h.stop();
  }
}

async function scenarioServerDownThenBack() {
  console.log("scenario: server down then back, queued pulls uploaded in order");
  const s = newScenario("server-down");
  const first = fixture("forever");
  const second = foreverContinuation(2);
  const third = foreverContinuation(3);
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid;
  try {
    raid = await h.raidId();
    writeChunk(logPath, first, "w");
    await waitPulls(raid, 1);
    await server.stop();
    writeChunk(logPath, second);
    const pendingDir = path.join(h.stateDir, "pending", raid);
    await waitFor(() => fs.existsSync(pendingDir) && fs.readdirSync(pendingDir).filter((f) => f.endsWith(".txt.gz")).length === 1, 6000, "first pending pull");
    writeChunk(logPath, third);
    await waitFor(() => fs.existsSync(pendingDir) && fs.readdirSync(pendingDir).filter((f) => f.endsWith(".txt.gz")).length === 2, 6000, "second pending pull");
    h.assertRunning();
    assert.ok(/upload of pull 2 failed/.test(h.stderr), "retry failure reported");
    server = await spawnWrangler(server.port, server.persistDir);
    const pulls = await waitPulls(raid, 3, 25000);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2, 3]);
    assert.equal(pulls[0].result, "kill");
    assert.ok(pulls[0].durationMs > 0);
    assert.equal(pulls[1].result, "kill");
    assert.equal(pulls[2].result, "kill");
    assertParsedMatches("pull 2 after server returns", await getParsed(raid, 2), second);
    assertParsedMatches("pull 3 after server returns", await getParsed(raid, 3), third);
    await waitFor(() => {
      const pendingDir2 = path.join(h.stateDir, "pending", raid);
      return !fs.existsSync(pendingDir2) || fs.readdirSync(pendingDir2).length === 0;
    }, 5000, "pending queue drained");
  } finally {
    await h.stop();
  }
}

async function scenario4xx() {
  console.log("scenario: non-auth 4xx keeps pull file locally and moves on");
  const s = newScenario("4xx");
  const first = fixture("forever");
  const second = foreverContinuation(2);
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const badBase = `${server.base}/not-an-api`;
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: badBase });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, first, "w");
    await waitFor(() => /pull 1 rejected by server \(HTTP 404/.test(h.stderr), 8000, "404 report for pull 1");
    writeChunk(logPath, second);
    await waitFor(() => /pull 2 rejected by server \(HTTP 404/.test(h.stderr), 8000, "404 report for pull 2");
    assert.deepEqual(await listPulls(raid), [], "rejected pulls not stored");
    const failedDir = path.join(h.stateDir, "failed");
    const failed = fs.readdirSync(failedDir).sort();
    assert.deepEqual(failed, [`${raid}-pull-1.txt.gz`, `${raid}-pull-2.txt.gz`]);
    h.assertRunning();
  } finally {
    await h.stop();
  }
}

async function scenarioNewRaidSkipsStartupPulls() {
  console.log("scenario: default new report skips pulls finished at startup, including a newer log");
  {
    const s = newScenario("new-skip-same-log");
    const first = fixture("forever");
    const missed = fixture("spans");
    const later = fixture("reload");
    const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
    const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
    let raid1;
    try {
      raid1 = await h1.raidId();
      writeChunk(logPath, first, "w");
      await waitPulls(raid1, 1);
    } finally {
      await h1.stop();
    }
    writeChunk(logPath, missed);
    const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
    try {
      const raid2 = await h2.raidId();
      assert.notEqual(raid2, raid1);
      assert.ok(h2.stderr.includes(`new report started; --resume continues the previous report: ${server.base}/r/${raid1}`));
      await sleep(2300);
      assert.deepEqual(await listPulls(raid2), [], "new raid skips same-log pulls finished while stopped");
      writeChunk(logPath, later);
      await waitPulls(raid2, 1);
      assert.deepEqual((await listPulls(raid2)).map((p) => p.pull), [1]);
      assertParsedMatches("post-start pull in new raid", await getParsed(raid2, 1), later);
    } finally {
      await h2.stop();
    }
  }
  {
    const s = newScenario("new-skip-newer-log");
    const first = fixture("forever");
    const newer = fixture("spans");
    const later = fixture("reload");
    const oldPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
    const newPath = path.join(s.logsDir, "WoWCombatLog-2.txt");
    const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
    let raid1;
    try {
      raid1 = await h1.raidId();
      writeChunk(oldPath, first, "w");
      await waitPulls(raid1, 1);
    } finally {
      await h1.stop();
    }
    await sleep(50);
    writeChunk(newPath, newer, "w");
    fs.utimesSync(newPath, new Date(), new Date(Date.now() + 2000));
    const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
    try {
      const raid2 = await h2.raidId();
      assert.notEqual(raid2, raid1);
      assert.ok(h2.stderr.includes(`new report started; --resume continues the previous report: ${server.base}/r/${raid1}`));
      await sleep(2300);
      assert.deepEqual(await listPulls(raid2), [], "new raid skips pulls in a newer log already present at startup");
      writeChunk(newPath, later);
      await waitPulls(raid2, 1);
      assert.deepEqual((await listPulls(raid2)).map((p) => p.pull), [1]);
      assertParsedMatches("post-start pull after newer-log startup", await getParsed(raid2, 1), later);
    } finally {
      await h2.stop();
    }
  }
}

async function scenarioFromStartWithState() {
  console.log("scenario: --from-start with saved state starts a new raid and reads the newest log from the top");
  {
    const s = newScenario("from-start-same-log");
    const first = fixture("forever");
    const second = foreverContinuation(2);
    const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
    const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
    let raid1;
    try {
      raid1 = await h1.raidId();
      writeChunk(logPath, first, "w");
      await waitPulls(raid1, 1);
    } finally {
      await h1.stop();
    }
    writeChunk(logPath, second);
    const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--from-start"] });
    try {
      const raid2 = await h2.raidId();
      assert.notEqual(raid2, raid1, "--from-start starts a new raid even with saved state");
      await waitPulls(raid2, 2);
      assert.deepEqual((await listPulls(raid2)).map((p) => p.pull), [1, 2]);
      assertParsedMatches("from-start saved-state pull 1", await getParsed(raid2, 1), first);
      assertParsedMatches("from-start saved-state pull 2", await getParsed(raid2, 2), second);
      assert.deepEqual((await listPulls(raid1)).map((p) => p.pull), [1], "old raid was not touched");
    } finally {
      await h2.stop();
    }
  }
  {
    const s = newScenario("from-start-newer-log");
    const first = fixture("forever");
    const newer = fixture("spans");
    const oldPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
    const newPath = path.join(s.logsDir, "WoWCombatLog-2.txt");
    const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
    let raid1;
    try {
      raid1 = await h1.raidId();
      writeChunk(oldPath, first, "w");
      await waitPulls(raid1, 1);
    } finally {
      await h1.stop();
    }
    await sleep(50);
    writeChunk(newPath, newer, "w");
    fs.utimesSync(newPath, new Date(), new Date(Date.now() + 2000));
    const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--from-start"] });
    try {
      const raid2 = await h2.raidId();
      assert.notEqual(raid2, raid1);
      await waitPulls(raid2, 1);
      assert.deepEqual((await listPulls(raid2)).map((p) => p.pull), [1]);
      assertParsedMatches("from-start reads newest log from top", await getParsed(raid2, 1), newer);
    } finally {
      await h2.stop();
    }
  }
}

async function scenarioDefaultHintAndResumeAfterUnusedNewStart() {
  console.log("scenario: default after recent run hints new report; resume after an unused new start reaches previous report");
  const s = newScenario("resume-unused");
  const first = fixture("forever");
  const second = foreverContinuation(2);
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid1;
  let key1;
  try {
    raid1 = await h1.raidId();
    key1 = h1.key();
    writeChunk(logPath, first, "w");
    await waitPulls(raid1, 1);
  } finally {
    await h1.stop();
  }
  writeChunk(logPath, second);
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid2;
  try {
    raid2 = await h2.raidId();
    assert.notEqual(raid2, raid1, "default start creates a new report");
    const hint = h2.stderr.split("\n").filter((l) => l.includes("new report started"));
    assert.equal(hint.length, 1, `one hint line, got: ${h2.stderr}`);
    assert.match(hint[0], /--resume continues the previous report/);
    assert.ok(hint[0].includes(`${server.base}/r/${raid1}`), `hint link: ${hint[0]}`);
    await waitFor(() => {
      const st = h2.stateText();
      return st.includes(`raid_id=${raid2}\n`) && /^log_offset=\d+$/m.test(st);
    }, 4000, "unused new report state saved");
    await sleep(300);
    assert.deepEqual(await listPulls(raid2), [], "new report skipped fights already finished at startup");
    assert.ok(fs.existsSync(path.join(h2.stateDir, "previous")), "previous report snapshot kept");
  } finally {
    await h2.stop();
  }
  const h3 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  try {
    const raid3 = await h3.raidId();
    assert.equal(raid3, raid1, "--resume reaches the previous report after unused new start");
    assert.equal(h3.key(), key1, "same edit key as previous report");
    const pulls = await waitPulls(raid1, 2);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2]);
    assertParsedMatches("resume catches up fight finished while stopped", await getParsed(raid1, 2), second);
    assert.deepEqual(await listPulls(raid2), [], "unused new report stayed empty");
    assert.ok(!fs.existsSync(path.join(h3.stateDir, "previous")), "previous snapshot cleared after resume");
  } finally {
    await h3.stop();
  }
}

async function scenarioResumeAfter4HoursAndTwice() {
  console.log("scenario: resume ignores the 4 hour limit, records site_url for old state, and resumes twice");
  const s = newScenario("resume-4h-twice");
  const first = fixture("forever");
  const second = foreverContinuation(2);
  const third = foreverContinuation(3);
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid;
  let key;
  try {
    raid = await h1.raidId();
    key = h1.key();
    writeChunk(logPath, first, "w");
    await waitPulls(raid, 1);
  } finally {
    await h1.stop();
  }
  const stateFile = path.join(s.stateRoot, "combatscribe-live-helper", "state");
  let oldState = fs.readFileSync(stateFile, "utf8").replace(/^site_url=.*\n/m, "");
  oldState = oldState.replace(/^last_pull_sec=\d+$/m, "last_pull_sec=1");
  assert.ok(!oldState.includes("site_url="), "simulated older state without site_url");
  fs.writeFileSync(stateFile, oldState);
  writeChunk(logPath, second);
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  try {
    const raid2 = await h2.raidId();
    assert.equal(raid2, raid, "--resume ignores the 4 hour startup limit");
    assert.equal(h2.key(), key);
    const pulls = await waitPulls(raid, 2);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2]);
    assertParsedMatches("resume catch-up after more than 4 hours", await getParsed(raid, 2), second);
    assert.match(h2.stateText(), new RegExp(`^site_url=${server.base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"), "resume records site_url for old state");
  } finally {
    await h2.stop();
  }
  writeChunk(logPath, third);
  const h3 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  try {
    assert.equal(await h3.raidId(), raid, "second resume keeps the same report");
    assert.equal(h3.key(), key);
    const pulls = await waitPulls(raid, 3);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2, 3]);
    assertParsedMatches("second resume catch-up", await getParsed(raid, 3), third);
  } finally {
    await h3.stop();
  }
  const h4 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  try {
    assert.equal(await h4.raidId(), raid, "resume twice with no new fight keeps the same report");
    assert.equal(h4.key(), key);
    await sleep(1300);
    assert.equal((await listPulls(raid)).length, 3, "no duplicate pulls on repeated resume");
  } finally {
    await h4.stop();
  }
}

async function scenarioResumeErrors() {
  console.log("scenario: resume with nothing saved, corrupt state, legacy state, or a different URL exits 2");
  const s = newScenario("resume-errors");
  const stateRoot = path.join(s.root, "empty-state");
  fs.mkdirSync(stateRoot);
  const stateDir = path.join(stateRoot, "combatscribe-live-helper");
  const stateFile = path.join(stateDir, "state");
  const envExtra = { XDG_STATE_HOME: stateRoot };
  let r = await runOnce(["stream", s.logsDir, "--url", server.base, "--resume"], { envExtra });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /nothing to resume/);
  assert.match(r.stderr, /start a new report/);
  assert.match(r.stderr, /helper stream/);
  assert.equal(reportLinks(r.stdout).length, 0, "resume failure prints no report link");
  assert.ok(!fs.existsSync(stateFile), "resume failure creates no state file");

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const corrupt = "this is not a state file\n";
  fs.writeFileSync(stateFile, corrupt, { mode: 0o600 });
  r = await runOnce(["stream", s.logsDir, "--url", server.base, "--resume"], { envExtra });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /cannot resume/);
  assert.match(r.stderr, /start a new report/);
  assert.match(r.stderr, /helper stream/);
  assert.equal(fs.readFileSync(stateFile, "utf8"), corrupt, "corrupt state left untouched");
  assert.equal(reportLinks(r.stdout).length, 0);

  const legacyRaid = "a".repeat(31) + "2";
  const legacyState = `version=1\nraid_id=${legacyRaid}\nnext_pull=2\nlast_pull_sec=${Math.floor(Date.now() / 1000)}\nlog_name_hex=\nlog_offset=0\nlog_inode=0\nlog_inode_hi=0\nlog_dev=0\nhead_hash=0\nhas_log=false\n`;
  fs.writeFileSync(stateFile, legacyState, { mode: 0o600 });
  const pendingDir = path.join(stateDir, "pending", legacyRaid);
  fs.mkdirSync(pendingDir, { recursive: true });
  const pendingPath = path.join(pendingDir, "1.txt.gz");
  fs.writeFileSync(pendingPath, Buffer.from("pending bytes"));
  r = await runOnce(["stream", s.logsDir, "--url", server.base, "--resume"], { envExtra });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /no edit key/);
  assert.match(r.stderr, /start a new report/);
  assert.equal(fs.readFileSync(stateFile, "utf8"), legacyState, "legacy state untouched by failed resume");
  assert.ok(fs.existsSync(pendingPath), "pending pull not quarantined by failed resume");
  assert.equal(reportLinks(r.stdout).length, 0);

  const s2 = newScenario("resume-different-url");
  const logPath = path.join(s2.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s2.logsDir, stateRoot: s2.stateRoot, url: server.base });
  let raid;
  try {
    raid = await h.raidId();
    writeChunk(logPath, fixture("forever"), "w");
    await waitPulls(raid, 1);
  } finally {
    await h.stop();
  }
  const beforeUrl = fs.readFileSync(path.join(h.stateDir, "state"), "utf8");
  r = await runOnce(["stream", s2.logsDir, "--url", "https://other.example", "--resume"], {
    envExtra: { XDG_STATE_HOME: s2.stateRoot },
  });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /cannot resume/);
  assert.match(r.stderr, /belongs to/);
  assert.match(r.stderr, /other\.example/);
  assert.match(r.stderr, /start a new report/);
  assert.equal(fs.readFileSync(path.join(h.stateDir, "state"), "utf8"), beforeUrl, "different URL resume leaves state untouched");
  assert.equal(reportLinks(r.stdout).length, 0);
}

async function scenarioCrashMidFightThenResume() {
  console.log("scenario: crash mid-fight then --resume continues the report and uploads the finished fight");
  const s = newScenario("crash-mid-fight");
  const first = fixture("forever");
  const second = foreverContinuation(2);
  const tokenPos = second.indexOf(Buffer.from("ENCOUNTER_START"));
  assert.ok(tokenPos > 0);
  const lineStartPos = second.lastIndexOf(0x0a, tokenPos) + 1;
  const lineEndPos = second.indexOf(0x0a, tokenPos);
  assert.ok(lineEndPos > lineStartPos);
  const partialEnd = lineEndPos + 1;
  const expectedOffset = first.length + lineStartPos;
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid;
  let key;
  try {
    raid = await h1.raidId();
    key = h1.key();
    writeChunk(logPath, first, "w");
    await waitPulls(raid, 1);
    writeChunk(logPath, second.subarray(0, partialEnd));
    await waitFor(() => {
      const m = /^log_offset=(\d+)$/m.exec(h1.stateText());
      return m && Number(m[1]) === expectedOffset;
    }, 6000, "open fight committed at encounter start");
    h1.signal("SIGKILL");
    const killed = await h1.waitExit(4000);
    assert.equal(killed.timeout, undefined, "helper killed promptly");
  } finally {
    await h1.stop();
  }
  writeChunk(logPath, second.subarray(partialEnd));
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  try {
    assert.equal(await h2.raidId(), raid, "same report after crash");
    assert.equal(h2.key(), key, "same edit key after crash");
    const pulls = await waitPulls(raid, 2);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2]);
    assertParsedMatches("resumed fight matches full parse", await getParsed(raid, 2), second);
    await sleep(1300);
    assert.equal((await listPulls(raid)).length, 2, "no duplicate pull after mid-fight resume");
  } finally {
    await h2.stop();
  }
}

async function scenarioPendingOlderReportResume() {
  console.log("scenario: resume uploads a pending fight from an older report with that report's key");
  const s = newScenario("pending-older-resume");
  const first = fixture("forever");
  const second = foreverContinuation(2);
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid1;
  let key1;
  try {
    raid1 = await h1.raidId();
    key1 = h1.key();
    writeChunk(logPath, first, "w");
    await waitPulls(raid1, 1);
  } finally {
    await h1.stop();
  }
  await server.stop();
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  const pendingPath = path.join(h2.stateDir, "pending", raid1, "2.txt.gz");
  try {
    assert.equal(await h2.raidId(), raid1);
    writeChunk(logPath, second);
    await waitFor(() => fs.existsSync(pendingPath), 6000, "pending pull 2 while server down");
  } finally {
    await h2.stop();
  }
  const h3 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid2;
  try {
    raid2 = await h3.raidId();
    assert.notEqual(raid2, raid1, "default start made a new report while old pending exists");
    assert.ok(h3.stderr.includes(`--resume continues the previous report: ${server.base}/r/${raid1}`));
    await sleep(1300);
  } finally {
    await h3.stop();
  }
  server = await spawnWrangler(server.port, server.persistDir);
  const h4 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  try {
    assert.equal(await h4.raidId(), raid1, "resume reached older report holding the pending fight");
    assert.equal(h4.key(), key1, "older report's own key");
    const pulls = await waitPulls(raid1, 2, 20000);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2]);
    assertParsedMatches("older pending pull uploaded with its key", await getParsed(raid1, 2), second);
  } finally {
    await h4.stop();
  }
}

async function scenarioCurlrcDisable() {
  console.log("scenario: --disable is first curl argument, key is in 0600 config not argv/output");
  const s = newScenario("curlrc");
  const bytes = fixture("forever");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const curlHome = path.join(s.root, "curl-home");
  fs.mkdirSync(curlHome);
  fs.writeFileSync(path.join(curlHome, ".curlrc"), "location\nverbose\n");
  const fakeBin = path.join(s.root, "fakebin");
  fs.mkdirSync(fakeBin);
  const argsLog = path.join(s.root, "curl-args.log");
  const cfgCopy = path.join(s.root, "cfg-copy.log");
  const wrapper = path.join(fakeBin, "curl");
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\n{\n  for a in "$@"; do printf '%s\\n' "$a"; done\n} >> "$CURL_ARGS_LOG"\nprev=""\nfor a in "$@"; do if [ "$prev" = "--config" ]; then cp "$a" "$CFG_COPY_LOG"; fi; prev="$a"; done\nexec "$REAL_CURL" "$@"\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(wrapper, 0o755);
  const h = startHelper({
    logsDir: s.logsDir,
    stateRoot: s.stateRoot,
    url: server.base,
    envExtra: {
      HOME: curlHome,
      PATH: `${fakeBin}:${process.env.PATH}`,
      REAL_CURL,
      CURL_ARGS_LOG: argsLog,
      CFG_COPY_LOG: cfgCopy,
    },
  });
  try {
    const raid = await h.raidId();
    const key = h.key();
    writeChunk(logPath, bytes, "w");
    await waitFor(() => fs.existsSync(argsLog) && fs.statSync(argsLog).size > 0, 8000, "curl wrapper invocation");
    const args = fs.readFileSync(argsLog, "utf8").split("\n").filter(Boolean);
    assert.equal(args[0], "--disable", "--disable must be the first curl argument");
    const pulls = await waitPulls(raid, 1);
    const argsText = args.join("\n");
    assert.ok(argsText.includes("--request\nPUT"), "PUT invocation logged");
    assert.ok(!argsText.includes(key), "edit key absent from curl argv");
    assert.match(argsText, /--header\nX-Pull-Result: (kill|wipe)\n/);
    assert.match(argsText, /--header\nX-Pull-Duration-Ms: [0-9]+\n/);
    assert.match(argsText, /--header\nX-Pull-End: 1\n/);
    assert.ok(fs.existsSync(cfgCopy), "copied transient config");
    const cfgText = fs.readFileSync(cfgCopy, "utf8");
    assert.match(cfgText, new RegExp(`X-Edit-Key: ${key}`));
    let fpHeader = "";
    const headers = argsText.split("\n");
    for (let i = 0; i < headers.length; i++) {
      if (headers[i] === "X-Pull-Fingerprint" || headers[i].startsWith("X-Pull-Fingerprint:")) {
        fpHeader = headers[i].includes(":") ? headers[i].split(":").slice(1).join(":").trim() : headers[i + 1];
      }
    }
    assert.match(fpHeader, /^[0-9a-f]{64}$/, "helper sends uploader fingerprint header");
    const { raw: uploadedRaw, parsed } = await getRawPull(raid, 1);
    assert.equal(createHash("sha256").update(uploadedRaw).digest("hex"), fpHeader, "header fingerprint matches raw pull bytes");
    assert.equal(pulls[0].result, parsed.encounter.kill ? "kill" : "wipe");
    assert.equal(pulls[0].boss, parsed.encounter.name);
    assert.equal(pulls[0].durationMs, Math.round(parsed.encounter.duration * 1000));
    assert.ok(pulls[0].startMs > 0);
    const dup = await (await fetch(`${server.base}/api/sessions/check?fp=${fpHeader}`)).json();
    assert.equal(dup.duplicate, true);
    assert.match(dup.link, /^\/r\/[0-9a-f]{32}$/);
    assertParsedMatches("curlrc scenario pull matches full parse", parsed, bytes);
    assert.ok(!h.stdout.includes(key) && !h.stderr.includes(key));
    assert.ok(!h.stderr.includes("Authorization") && !h.stderr.includes("> PUT"));
    const tree = [h.child.pid, ...descendantPids(h.child.pid)];
    for (const pid of tree) {
      try {
        const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
        assert.ok(!cmd.includes(key), `key absent from process ${pid} argv`);
      } catch {}
    }
    await waitFor(() => !fs.existsSync(path.join(h.stateDir, "curl.config")), 4000, "transient curl config removed");
  } finally {
    await h.stop();
  }
}

async function scenarioOversized() {
  console.log("scenario: oversized pull reports clearly and is not uploaded");
  const s = newScenario("oversized");
  const base = fixture("forever");
  const next = fixture("spans");
  const lines = base.toString("utf8").split("\n");
  const startIdx = lines.findIndex((l) => l.includes("ENCOUNTER_START"));
  const huge = "x".repeat(32 * 1024 * 1024 + 1024);
  const oversizedLines = [...lines.slice(0, startIdx + 1), huge, ...lines.slice(startIdx + 1)];
  const oversized = Buffer.from(oversizedLines.join("\n"), "utf8");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, oversized, "w");
    await waitFor(() => h.stderr.includes("too big") && h.stderr.includes("32 MiB"), 20000, "oversized message");
    assert.deepEqual(await listPulls(raid), [], "oversized pull not uploaded");
    writeChunk(logPath, next);
    const pulls = await waitPulls(raid, 1, 12000);
    assert.deepEqual(pulls.map((p) => p.pull), [2]);
    assertParsedMatches("pull after oversized matches full parse", await getParsed(raid, 2), next);
  } finally {
    await h.stop();
  }
}

async function scenarioSignalIdleAndBeforeFight() {
  console.log("scenario: SIGINT to process group while idle and before any fight exits 0 promptly");
  for (const [name, withEmptyLog] of [["idle", false], ["before-fight", true]]) {
    const s = newScenario(`sig-${name}`);
    if (withEmptyLog) fs.writeFileSync(path.join(s.logsDir, "WoWCombatLog-1.txt"), "");
    const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
    try {
      await h.raidId();
      await waitFor(() => h.stdout.includes(withEmptyLog ? "following WoWCombatLog-1.txt" : "waiting for a combat log"), 4000, "startup line");
      const started = Date.now();
      h.signal("SIGINT");
      const res = await h.waitExit(5000);
      assert.equal(res.timeout, undefined, `${name}: exited promptly`);
      assert.equal(res.code, 0, `${name}: exit 0, got ${res.code}, stderr=${h.stderr}`);
      assert.ok(Date.now() - started < 3000, `${name}: prompt exit`);
      assert.match(h.stdout, /no boss fights were uploaded/);
      assert.ok(!/report: .*\n$/.test(h.stdout.trim()), "no empty report link printed at the end");
      assert.ok(fs.existsSync(path.join(h.stateDir, "state")));
    } finally {
      await h.stop();
    }
  }
}

async function scenarioSignalAfterUpload() {
  console.log("scenario: SIGINT after upload exits 0, prints uploaded counts and report link last");
  const s = newScenario("sig-upload");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, fixture("forever"), "w");
    await waitPulls(raid, 1);
    h.signal("SIGINT");
    const res = await h.waitExit(8000);
    assert.equal(res.timeout, undefined);
    assert.equal(res.code, 0, `exit 0, stderr=${h.stderr}`);
    assert.match(h.stdout, /uploaded 1 boss fight this run/);
    const lastLine = h.stdout.trimEnd().split("\n").at(-1);
    assert.equal(lastLine, `report: ${server.base}/r/${raid}`);
  } finally {
    await h.stop();
  }
}

async function scenarioSignalDuringSlowUpload() {
  console.log("scenario: SIGINT during a slow upload finishes the upload in progress");
  const s = newScenario("sig-slow");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  let puts = 0;
  let requestDone = false;
  const fake = await startFakeServer(async (info) => {
    if (info.method === "PUT") {
      puts += 1;
      requestDone = true;
      return { status: 201, body: { ok: true }, delayMs: 1200 };
    }
    return { status: 404, body: { error: "not found" } };
  });
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: fake.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, fixture("forever"), "w");
    await waitFor(() => requestDone, 8000, "upload request started");
    const started = Date.now();
    h.signal("SIGINT");
    const res = await h.waitExit(6000);
    assert.equal(res.timeout, undefined, "exited within grace");
    assert.equal(res.code, 0, `exit 0, stderr=${h.stderr}`);
    assert.ok(Date.now() - started >= 900, "waited for in-progress upload");
    assert.equal(puts, 1);
    assert.match(h.stdout, /uploaded pull 1:/);
    assert.match(h.stdout, /uploaded 1 boss fight this run/);
    assert.equal(h.stdout.trimEnd().split("\n").at(-1), `report: ${fake.base}/r/${raid}`);
    assert.ok(!fs.existsSync(path.join(h.stateDir, "pending", raid, "1.txt.gz")), "pending removed after completed upload");
  } finally {
    await h.stop();
    await fake.close();
  }
}

async function scenarioSignalServerDownAndNextStart() {
  console.log("scenario: SIGINT with server down exits nonzero, reports waiting, next start uploads");
  const s = newScenario("sig-down");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: `${server.base}/bad` });
  let raid;
  try {
    raid = await h.raidId();
    // A 404 path is not a server-down network failure; simulate no server by
    // stopping the Worker for the signal check instead.
  } finally {
    await h.stop();
  }
  const s2 = newScenario("sig-down2");
  const logPath2 = path.join(s2.logsDir, "WoWCombatLog-1.txt");
  const h2 = startHelper({ logsDir: s2.logsDir, stateRoot: s2.stateRoot, url: server.base });
  let raid2;
  try {
    raid2 = await h2.raidId();
    writeChunk(logPath2, fixture("forever"), "w");
    await waitPulls(raid2, 0 + 1); // ensure initial model? no, this is first pull uploaded; then queue second while down
    writeChunk(logPath2, fixture("spans"));
    // Wait for pull 2 upload first? Stop server before writing second instead.
  } finally {
    await h2.stop();
  }
  const s3 = newScenario("sig-down3");
  const logPath3 = path.join(s3.logsDir, "WoWCombatLog-1.txt");
  const h3 = startHelper({ logsDir: s3.logsDir, stateRoot: s3.stateRoot, url: server.base });
  try {
    const raid3 = await h3.raidId();
    writeChunk(logPath3, fixture("forever"), "w");
    await waitPulls(raid3, 1);
    await server.stop();
    const pendingSecond = foreverContinuation(2);
    writeChunk(logPath3, pendingSecond);
    const pending = path.join(h3.stateDir, "pending", raid3, "2.txt.gz");
    await waitFor(() => fs.existsSync(pending), 6000, "pending pull 2");
    h3.signal("SIGINT");
    const res = await h3.waitExit(12000);
    assert.equal(res.timeout, undefined, "exited within shutdown grace");
    assert.notEqual(res.code, 0, "nonzero while fights wait");
    assert.match(h3.stdout, /1 fight is still waiting and will be uploaded next time/);
    assert.ok(fs.existsSync(pending), "pending pull preserved");
    assert.match(h3.stdout, /uploaded 1 boss fight this run/);
    assert.equal(h3.stdout.trimEnd().split("\n").at(-1), `report: ${server.base}/r/${raid3}`);
    server = await spawnWrangler(server.port, server.persistDir);
    const h4 = startHelper({ logsDir: s3.logsDir, stateRoot: s3.stateRoot, url: server.base });
    try {
      await h4.raidId();
      const pulls = await waitPulls(raid3, 2, 20000);
      assert.deepEqual(pulls.map((p) => p.pull), [1, 2]);
      assertParsedMatches("pending pull uploaded on next start", await getParsed(raid3, 2), pendingSecond);
    } finally {
      await h4.stop();
    }
  } finally {
    await h3.stop();
    if (!server) server = await spawnWrangler(await getFreePort(), path.join(tempRoot, "recovery-state"));
  }
}

async function scenarioSecondCtrlC() {
  console.log("scenario: a second SIGINT quits immediately and leaves valid pending state");
  const s = newScenario("sig-twice");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  let gotPut = false;
  const fake = await startFakeServer(async (info) => {
    if (info.method === "PUT") {
      gotPut = true;
      return { status: 201, body: { ok: true }, delayMs: 5000 };
    }
    return { status: 404, body: { error: "not found" } };
  });
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: fake.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, fixture("forever"), "w");
    await waitFor(() => gotPut, 8000, "slow upload started");
    h.signal("SIGINT");
    await sleep(150);
    const secondAt = Date.now();
    h.signal("SIGINT");
    const res = await h.waitExit(3000);
    assert.equal(res.timeout, undefined, "second Ctrl+C exited promptly");
    assert.notEqual(res.code, 0, "second Ctrl+C nonzero");
    assert.ok(Date.now() - secondAt < 1500, "immediate exit");
    const pending = path.join(h.stateDir, "pending", raid, "1.txt.gz");
    assert.ok(fs.existsSync(pending), "pending kept valid");
    assert.ok(!fs.existsSync(path.join(h.stateDir, "curl.config")), "transient config cleaned");
  } finally {
    await h.stop();
    await fake.close();
  }
  // State and pending remain valid for a fresh start against the real Worker?
  // The fake claim was never stored on the Worker, so starting fresh with the
  // same state would upload to the same raid id. Verify local state parses.
  const s2 = newScenario("sig-twice-restart");
  const logPath2 = path.join(s2.logsDir, "WoWCombatLog-1.txt");
  fs.writeFileSync(logPath2, fixture("forever"));
  const h2 = startHelper({ logsDir: s2.logsDir, stateRoot: s2.stateRoot, url: server.base });
  try {
    const raid = await h2.raidId();
    writeChunk(logPath2, "", "w");
    h2.signal("SIGINT");
    const res = await h2.waitExit(5000);
    assert.equal(res.code, 0);
  } finally {
    await h2.stop();
  }
}

async function scenarioParityFixtures() {
  console.log("scenario: helper stream and browser cutter raw-pull parity across fixtures");
  for (const [name, bytes] of [["forever", fixture("forever")], ["spans", fixture("spans")], ["acl", fixture("acl")]]) {
    const s = newScenario(`parity-${name}`);
    const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
    fs.writeFileSync(logPath, bytes);
    const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--from-start"] });
    try {
      const raid = await h.raidId();
      await waitPulls(raid, 1);
      const pulls = [];
      const cutter = CslPullCut.createCutter({ onPull: (p) => pulls.push(p) });
      for (let i = 0; i < bytes.length; i += 4096) cutter.push(bytes.subarray(i, i + 4096));
      cutter.finish();
      assert.equal(pulls.length, 1, `${name}: browser pull count`);
      const actual = (await getRawPull(raid, 1)).raw;
      assert.ok(actual.equals(Buffer.from(pulls[0].bytes)), `${name}: raw bytes identical`);
    } finally {
      await h.stop();
    }
  }
}

async function scenarioRosterParity() {
  console.log("scenario: helper and browser wasm parser produce the same roster");
  const s = newScenario("roster-parity");
  const stateRoot = path.join(s.root, "upload state");
  fs.mkdirSync(stateRoot);
  const bytes = classLog();
  const logPath = path.join(s.root, "classes.txt");
  fs.writeFileSync(logPath, bytes);
  const r = await runOnce(["upload", logPath, "--url", server.base], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 0, r.stderr);
  const links = uniqueLinks(r.stdout);
  assert.equal(links.length, 1);
  const raid = links[0].split("/r/")[1];
  const pulls = await waitPulls(raid, 1);
  const helperRoster = pulls[0].roster;
  assert.equal(helperRoster.length, 9, JSON.stringify(helperRoster));
  assert.ok(helperRoster.every((p) => typeof p.class === "string" && p.class === p.class.toLowerCase()));
  const raw = (await getRawPull(raid, 1)).raw;
  const parsed = parseFull(raw);
  const browserRoster = normalizeRosterEntries(parsed.players.map((p) => [p.name, p.class]));
  assert.deepEqual(helperRoster, browserRoster, "upload roster matches browser parser roster");
  const expectedNames = ["Druid", "Hunter", "Mage", "Paladin", "Priest", "Rogue", "Shaman", "Warlock", "Warrior"];
  assert.deepEqual(helperRoster.map((p) => p.name), expectedNames);
  assert.deepEqual((await findSession(raid)).roster, helperRoster, "session roster union");
  // Stream mode uses the same extraction.
  const s2 = newScenario("roster-parity-stream");
  fs.writeFileSync(path.join(s2.logsDir, "WoWCombatLog-1.txt"), bytes);
  const h = startHelper({ logsDir: s2.logsDir, stateRoot: s2.stateRoot, url: server.base, args: ["--from-start"] });
  try {
    const raid2 = await h.raidId();
    const pulls2 = await waitPulls(raid2, 1);
    assert.deepEqual(pulls2[0].roster, browserRoster, "stream roster matches browser parser roster");
  } finally {
    await h.stop();
  }
}

async function scenarioHeartbeatGrowth() {
  console.log("scenario: stream heartbeat only while the log grows, live in list, ended on SIGINT");
  const s = newScenario("heartbeat-growth");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  fs.writeFileSync(logPath, fixture("forever"));
  const old = new Date(Date.now() - 20 * 60 * 1000);
  fs.utimesSync(logPath, old, old);
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--from-start"] });
  try {
    const raid = await h.raidId();
    await waitPulls(raid, 1);
    await sleep(1800);
    let found = await findSession(raid);
    assert.equal(found.heartbeatAt, null, "old static log sends no heartbeat");
    assert.equal(found.live, false);
    writeChunk(logPath, foreverContinuation(2));
    await waitPulls(raid, 2);
    await waitFor(async () => {
      const rec = await findSession(raid);
      return !!(rec && rec.live && rec.heartbeatAt > 0);
    }, 8000, "live heartbeat after log growth");
    found = await findSession(raid);
    assert.equal(found.heartbeatEnded, false);
    assert.ok(found.lastBossEndMs > found.startMs);
    h.assertRunning();
    h.signal("SIGINT");
    const res = await h.waitExit(8000);
    assert.equal(res.code, 0, `exit 0, stderr=${h.stderr}`);
    await waitFor(async () => {
      const rec = await findSession(raid);
      return !!(rec && rec.heartbeatEnded && !rec.live);
    }, 5000, "ended heartbeat");
  } finally {
    await h.stop();
  }
}

async function scenarioHeartbeatDeadServerSilent() {
  console.log("scenario: heartbeat failures stay silent and never delay fight uploads");
  const s = newScenario("slow-hb");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  let puts = 0;
  const fake = await startFakeServer(async (info) => {
    if (info.method === "POST" && info.url.includes("/heartbeat")) {
      return { status: 200, body: { ok: true }, delayMs: 5000 };
    }
    if (info.method === "PUT") {
      puts++;
      return { status: 201, body: { ok: true } };
    }
    return { status: 404, body: { error: "not found" } };
  });
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: fake.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, fixture("forever"), "w");
    await waitFor(() => puts === 1, 4000, "first upload");
    writeChunk(logPath, foreverContinuation(2));
    const started = Date.now();
    await waitFor(() => puts === 2, 4000, "second upload while heartbeat is stuck");
    assert.ok(Date.now() - started < 2500, "fight upload not blocked by heartbeat");
    await sleep(1000);
    assert.ok(!/heartbeat/i.test(h.stderr), `heartbeat failures are silent: ${h.stderr}`);
    assert.ok(!/heartbeat/i.test(h.stdout));
    h.assertRunning();
  } finally {
    await h.stop();
    await fake.close();
  }
}

async function scenarioRunSplitRulesUploadParity() {
  console.log("scenario: upload splits by run map/copy/raid rules and matches browser grouping on invented logs");
  const s = newScenario("split-rules-upload");
  const stateRoot = path.join(s.root, "upload state");
  fs.mkdirSync(stateRoot);
  const t0 = Date.UTC(2026, 10, 2, 20, 0, 0);
  const at = (m) => t0 + m * 60000;
  const parts = [];
  const add = (opts) => parts.push(inventedLog({ startMs: at(opts.minute), durationMs: 60000, ...opts }));
  // One dungeon run: wipes, leaving/re-entering the zone, unknown-GUID pull and
  // an outside pet GUID with a misleading map.
  add({ minute: 0, zone: "Dungeon A", mapId: 101, server: 7001, uid: 5001, boss: "A1", success: 1, id: 1, otherMap: 202, otherCount: 8 });
  const incomplete = inventedLog({ zone: "Wrong Map", mapId: 999, server: 9999, uid: 9999, boss: "Unfinished", startMs: at(5), success: 1, id: 99 });
  parts.push(Buffer.from(incomplete.toString("utf8").split("\n").filter((l) => !l.includes("ENCOUNTER_END")).join("\n"), "utf8"));
  add({ minute: 10, zone: "Dungeon A", mapId: 101, server: 7001, uid: 5001, boss: "A2", success: 0, id: 2 });
  parts.push(Buffer.from(`${fmtLogTs(at(15))}  ZONE_CHANGE,999,"Outside",1\n`, "utf8"));
  add({ minute: 20, zone: "Dungeon A", mapId: 101, server: 7001, uid: 5001, boss: "A3", success: 1, id: 3 });
  add({ minute: 30, zone: "Dungeon A", mapId: 101, boss: "A4", success: 1, id: 4, withGuid: false });
  add({ minute: 40, zone: "Dungeon A", mapId: 101, server: 7001, uid: 5001, boss: "A5", success: 1, id: 5 });
  // Same dungeon again 25+ minutes later: same map, different copy.
  add({ minute: 50, zone: "Dungeon A", mapId: 101, server: 7001, uid: 5002, boss: "B1", success: 1, id: 6 });
  add({ minute: 60, zone: "Dungeon A", mapId: 101, server: 7001, uid: 5002, boss: "B2", success: 0, id: 7 });
  // Different dungeon map.
  add({ minute: 70, zone: "Dungeon B", mapId: 202, server: 7002, uid: 6001, boss: "C1", success: 1, id: 8 });
  // No-GUID first pull adopts unknown, then known copy, then a different copy splits.
  add({ minute: 80, zone: "Dungeon D", mapId: 303, boss: "D1", success: 1, id: 9, withGuid: false });
  add({ minute: 90, zone: "Dungeon D", mapId: 303, server: 7003, uid: 6002, boss: "D2", success: 1, id: 10 });
  add({ minute: 100, zone: "Dungeon D", mapId: 303, server: 7003, uid: 6003, boss: "D3", success: 1, id: 11 });
  // Raid: changed uid allowed until a previously killed boss is pulled again.
  add({ minute: 110, zone: "Raid Zone", mapId: 404, server: 8001, uid: 7001, groupSize: 20, boss: "R1", success: 1, id: 12 });
  add({ minute: 120, zone: "Raid Zone", mapId: 404, server: 8002, uid: 7002, groupSize: 20, boss: "R2", success: 0, id: 13 });
  add({ minute: 130, zone: "Raid Zone", mapId: 404, server: 8002, uid: 7002, groupSize: 20, boss: "R1", success: 0, id: 14 });
  add({ minute: 140, zone: "Raid Zone", mapId: 404, server: 8003, uid: 7003, groupSize: 20, boss: "R2", success: 1, id: 15 });
  // Group size 5 on the same map is not a raid: copy change splits.
  add({ minute: 150, zone: "Dungeon S", mapId: 505, server: 9001, uid: 1001, groupSize: 5, boss: "S1", success: 1, id: 16 });
  add({ minute: 160, zone: "Dungeon S", mapId: 505, server: 9002, uid: 1002, groupSize: 5, boss: "S2", success: 1, id: 17 });
  // More than 4 hours after S2 ends: gap splits even with same copy.
  add({ minute: 160 + 4 * 60 + 2, zone: "Dungeon S", mapId: 505, server: 9002, uid: 1002, groupSize: 5, boss: "S3", success: 1, id: 18 });
  const expectedBosses = [
    ["A1", "A2", "A3", "A4", "A5"],
    ["B1", "B2"],
    ["C1"],
    ["D1", "D2"],
    ["D3"],
    ["R1", "R2"],
    ["R1", "R2"],
    ["S1"],
    ["S2"],
    ["S3"],
  ];
  const logBytes = Buffer.concat(parts);
  const logPath = path.join(s.root, "split-rules.txt");
  fs.writeFileSync(logPath, logBytes);
  const r = await runOnce(["upload", logPath, "--url", server.base], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /uploaded 18 pulls in 10 sessions/);
  const reportLines = r.stdout.split("\n").filter((l) => /^report: /.test(l));
  assert.equal(reportLines.length, 10);
  const browserPulls = [];
  const cutter = CslPullCut.createCutter({ onPull: (p) => browserPulls.push(p) });
  for (let i = 0; i < logBytes.length; i += 79) cutter.push(logBytes.subarray(i, Math.min(logBytes.length, i + 79)));
  cutter.finish();
  const groups = CslPullCut.groupSessions(browserPulls, 4 * 60 * 60 * 1000);
  assert.equal(groups.length, 10, "browser session count");
  assert.deepEqual(groups.map((g) => g.bosses), expectedBosses, "browser split rules");
  for (let si = 0; si < groups.length; si++) {
    const raidId = reportLines[si].trim().split(" ")[1].split("/r/")[1];
    const pulls = await waitPulls(raidId, groups[si].pulls.length);
    assert.deepEqual(pulls.map((p) => p.boss), expectedBosses[si], `session ${si} bosses`);
    for (let pi = 0; pi < groups[si].pulls.length; pi++) {
      const expected = Buffer.from(groups[si].pulls[pi].bytes);
      const actual = (await getRawPull(raidId, pi + 1)).raw;
      assert.ok(actual.equals(expected), `session ${si} pull ${pi + 1} raw bytes`);
    }
  }
}

async function scenarioStreamSplitsAndSummary() {
  console.log("scenario: stream splits on new runs, ends old heartbeat, and shutdown lists every report");
  const s = newScenario("stream-splits");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const t0 = Date.UTC(2026, 10, 3, 20, 0, 0);
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raidA = await h.raidId();
    const keyA = h.key();
    const a1 = inventedLog({ zone: "Run Zone", mapId: 101, server: 7001, uid: 5001, boss: "Run1 Boss1", startMs: t0, success: 1, id: 1 });
    writeChunk(logPath, a1, "w");
    await waitPulls(raidA, 1);
    const a2 = inventedLog({ zone: "Run Zone", mapId: 101, server: 7001, uid: 5001, boss: "Run1 Boss2", startMs: t0 + 10 * 60000, success: 0, id: 2 });
    writeChunk(logPath, a2);
    await waitPulls(raidA, 2);
    const b1 = inventedLog({ zone: "Run Zone", mapId: 101, server: 7001, uid: 5002, boss: "Run2 Boss1", startMs: t0 + 20 * 60000, success: 1, id: 3 });
    writeChunk(logPath, b1);
    await waitFor(() => /new run detected/.test(h.stdout), 8000, "first split line");
    const split1 = h.stdout.split("\n").filter((l) => l.includes("new run detected"));
    assert.equal(split1.length, 1);
    assert.match(split1[0], /^new run detected; starting a new report: /);
    const links1 = uniqueLinks(h.stdout);
    assert.equal(links1.length, 2);
    assert.ok(links1[0].endsWith(`/r/${raidA}`), "first report keeps startup link");
    const raidB = links1[1].split("/r/")[1];
    assert.notEqual(raidB, raidA);
    await waitPulls(raidB, 1);
    assert.notEqual(h.key(), keyA, "new report has its own key");
    assert.deepEqual((await listPulls(raidA)).map((p) => p.pull), [1, 2]);
    assert.deepEqual((await listPulls(raidB)).map((p) => p.pull), [1]);
    await waitFor(async () => {
      const res = await fetch(`${server.base}/api/raids/${raidA}?fresh=splitend-${Date.now()}`, { headers: { "CF-Connecting-IP": "198.51.100.241" } });
      const j = await res.json();
      return j.heartbeatEnded === true;
    }, 6000, "old report ended heartbeat");
    const b2 = inventedLog({ zone: "Run Zone", mapId: 101, server: 7001, uid: 5002, boss: "Run2 Boss2", startMs: t0 + 30 * 60000, success: 1, id: 4 });
    writeChunk(logPath, b2);
    await waitPulls(raidB, 2);
    const c1 = inventedLog({ zone: "Other Zone", mapId: 202, server: 7002, uid: 6001, boss: "Run3 Boss1", startMs: t0 + 40 * 60000, success: 1, id: 5 });
    writeChunk(logPath, c1);
    await waitFor(() => (h.stdout.match(/new run detected/g) || []).length === 2, 8000, "second split line");
    const links2 = uniqueLinks(h.stdout);
    assert.equal(links2.length, 3);
    const raidC = links2[2].split("/r/")[1];
    assert.notEqual(raidC, raidB);
    await waitPulls(raidC, 1);
    h.signal("SIGINT");
    const res = await h.waitExit(12000);
    assert.equal(res.code, 0, `exit 0, stderr=${h.stderr}`);
    const reportLines = h.stdout.split("\n").filter((l) => /^report: /.test(l));
    const lastThree = reportLines.slice(-3).map((l) => l.split(" ")[1]);
    assert.deepEqual(lastThree, [
      `${server.base}/r/${raidA}`,
      `${server.base}/r/${raidB}`,
      `${server.base}/r/${raidC}`,
    ]);
  } finally {
    await h.stop();
  }
}

async function scenarioIncompletePullDoesNotAffectSplitting() {
  console.log("scenario: incomplete pull with another map/copy does not split the stream report");
  const s = newScenario("incomplete-no-split");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const t0 = Date.UTC(2026, 10, 9, 20, 0, 0);
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, inventedLog({ zone: "Inc Zone", mapId: 101, server: 7001, uid: 5001, boss: "Inc A1", startMs: t0, success: 1, id: 1 }), "w");
    await waitPulls(raid, 1);
    const unfinished = inventedLog({ zone: "Other", mapId: 202, server: 7002, uid: 6002, boss: "Inc B1", startMs: t0 + 10 * 60000, success: 1, id: 2 });
    writeChunk(logPath, Buffer.from(unfinished.toString("utf8").split("\n").filter((l) => !l.includes("ENCOUNTER_END")).join("\n"), "utf8"));
    writeChunk(logPath, inventedLog({ zone: "Inc Zone", mapId: 101, server: 7001, uid: 5001, boss: "Inc A2", startMs: t0 + 20 * 60000, success: 1, id: 3 }));
    await waitFor(() => h.stderr.includes("skipped incomplete pull 2"), 6000, "incomplete skip");
    const pulls = await waitPulls(raid, 2);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 3], "incomplete pull skipped and did not split");
    assert.ok(!h.stdout.includes("new run detected"), "no split from unfinished pull");
    assert.equal(uniqueLinks(h.stdout).length, 1);
  } finally {
    await h.stop();
  }
}

async function scenarioSplitWhileServerDown() {
  console.log("scenario: split while server is down keeps old/new pending fights with their keys");
  const s = newScenario("split-down");
  const oldServer = server;
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const t0 = Date.UTC(2026, 10, 4, 20, 0, 0);
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: oldServer.base });
  let restored = false;
  const restore = async () => {
    if (!restored) {
      restored = true;
      server = await spawnWrangler(oldServer.port, oldServer.persistDir);
    }
  };
  try {
    const raidA = await h.raidId();
    const keyA = h.key();
    const a1 = inventedLog({ zone: "Down Zone", mapId: 101, server: 7001, uid: 5001, boss: "Down A1", startMs: t0, success: 1, id: 1 });
    writeChunk(logPath, a1, "w");
    await waitPulls(raidA, 1);
    await oldServer.stop();
    const a2 = inventedLog({ zone: "Down Zone", mapId: 101, server: 7001, uid: 5001, boss: "Down A2", startMs: t0 + 10 * 60000, success: 1, id: 2 });
    writeChunk(logPath, a2);
    await waitFor(() => fs.existsSync(path.join(h.stateDir, "pending", raidA, "2.txt.gz")), 6000, "old pending pull");
    const b1 = inventedLog({ zone: "Down Zone", mapId: 101, server: 7001, uid: 5002, boss: "Down B1", startMs: t0 + 20 * 60000, success: 1, id: 3 });
    writeChunk(logPath, b1);
    await waitFor(() => /new run detected/.test(h.stdout), 10000, "split line while server down");
    const links = uniqueLinks(h.stdout);
    assert.equal(links.length, 2);
    const raidB = links[1].split("/r/")[1];
    assert.notEqual(raidB, raidA);
    await waitFor(() => fs.existsSync(path.join(h.stateDir, "pending", raidB, "1.txt.gz")), 6000, "new pending pull");
    await waitFor(() => new RegExp(`^raid_key=${raidA}:${keyA}$`, "m").test(h.stateText()), 4000, "old key retained");
    await restore();
    const oldPulls = await waitPulls(raidA, 2, 20000);
    assert.deepEqual(oldPulls.map((p) => p.pull), [1, 2]);
    assertParsedMatches("old pending uploaded with old key", await getParsed(raidA, 2), a2);
    const newPulls = await waitPulls(raidB, 1, 20000);
    assert.deepEqual(newPulls.map((p) => p.pull), [1]);
    assertParsedMatches("new pending uploaded with new key", await getParsed(raidB, 1), b1);
  } finally {
    await h.stop();
    await restore();
  }
}

async function scenarioCtrlCRightAfterSplit() {
  console.log("scenario: Ctrl+C right after a split lists every report from the session");
  const s = newScenario("split-ctrlc");
  const oldServer = server;
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const t0 = Date.UTC(2026, 10, 5, 20, 0, 0);
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: oldServer.base });
  let restored = false;
  const restore = async () => {
    if (!restored) {
      restored = true;
      server = await spawnWrangler(oldServer.port, oldServer.persistDir);
    }
  };
  try {
    const raidA = await h.raidId();
    const a1 = inventedLog({ zone: "Stop Zone", mapId: 101, server: 7001, uid: 5001, boss: "Stop A1", startMs: t0, success: 1, id: 1 });
    writeChunk(logPath, a1, "w");
    await waitPulls(raidA, 1);
    await oldServer.stop();
    const b1 = inventedLog({ zone: "Stop Zone", mapId: 101, server: 7001, uid: 5002, boss: "Stop B1", startMs: t0 + 10 * 60000, success: 1, id: 2 });
    writeChunk(logPath, b1);
    await waitFor(() => /new run detected/.test(h.stdout), 10000, "split line");
    const links = uniqueLinks(h.stdout);
    assert.equal(links.length, 2);
    const raidB = links[1].split("/r/")[1];
    await waitFor(() => fs.existsSync(path.join(h.stateDir, "pending", raidB, "1.txt.gz")), 6000, "new pending pull");
    h.signal("SIGINT");
    const res = await h.waitExit(12000);
    assert.equal(res.timeout, undefined, "exited within grace");
    assert.notEqual(res.code, 0, "pending fight makes shutdown nonzero");
    const reportLines = h.stdout.split("\n").filter((l) => /^report: /.test(l));
    const tail = reportLines.slice(-2).map((l) => l.split(" ")[1]);
    assert.deepEqual(tail, [`${oldServer.base}/r/${raidA}`, `${oldServer.base}/r/${raidB}`]);
  } finally {
    await h.stop();
    await restore();
  }
}

async function scenarioResumeAcrossSplitAndOldState() {
  console.log("scenario: resume across a split, and old state without run identity adopts first pull without splitting");
  const s = newScenario("resume-split");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const t0 = Date.UTC(2026, 10, 6, 20, 0, 0);
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raidA;
  let keyA;
  try {
    raidA = await h1.raidId();
    keyA = h1.key();
    writeChunk(logPath, inventedLog({ zone: "Resume Zone", mapId: 101, server: 7001, uid: 5001, boss: "Res A1", startMs: t0, success: 1, id: 1 }), "w");
    await waitPulls(raidA, 1);
  } finally {
    await h1.stop();
  }
  writeChunk(logPath, inventedLog({ zone: "Resume Zone", mapId: 101, server: 7001, uid: 5001, boss: "Res A2", startMs: t0 + 10 * 60000, success: 1, id: 2 }));
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  let raidB;
  let keyB;
  try {
    assert.equal(await h2.raidId(), raidA);
    assert.equal(h2.key(), keyA);
    await waitPulls(raidA, 2);
    writeChunk(logPath, inventedLog({ zone: "Resume Zone", mapId: 101, server: 7001, uid: 5002, boss: "Res B1", startMs: t0 + 20 * 60000, success: 1, id: 3 }));
    await waitFor(() => /new run detected/.test(h2.stdout), 8000, "split on resume");
    const links = uniqueLinks(h2.stdout);
    assert.equal(links.length, 2);
    raidB = links[1].split("/r/")[1];
    assert.notEqual(raidB, raidA);
    await waitPulls(raidB, 1);
    keyB = h2.key();
    assert.notEqual(keyB, keyA);
  } finally {
    await h2.stop();
  }
  writeChunk(logPath, inventedLog({ zone: "Resume Zone", mapId: 101, server: 7001, uid: 5002, boss: "Res B2", startMs: t0 + 30 * 60000, success: 1, id: 4 }));
  const h3 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  try {
    assert.equal(await h3.raidId(), raidB, "resume after split continues the new report");
    assert.equal(h3.key(), keyB);
    await waitPulls(raidB, 2);
    assert.ok(!h3.stdout.includes("new run detected"), "same run after split does not split again");
  } finally {
    await h3.stop();
  }

  const s2 = newScenario("resume-old-state-no-identity");
  const logPath2 = path.join(s2.logsDir, "WoWCombatLog-1.txt");
  const h4 = startHelper({ logsDir: s2.logsDir, stateRoot: s2.stateRoot, url: server.base });
  let raidOld;
  let keyOld;
  try {
    raidOld = await h4.raidId();
    keyOld = h4.key();
    writeChunk(logPath2, inventedLog({ zone: "Old State Zone", mapId: 101, server: 7001, uid: 5001, boss: "Old A1", startMs: t0, success: 1, id: 1 }), "w");
    await waitPulls(raidOld, 1);
  } finally {
    await h4.stop();
  }
  const stateFile = path.join(h4.stateDir, "state");
  const withoutIdentity = fs.readFileSync(stateFile, "utf8").split("\n").filter((l) => !l.startsWith("run_")).join("\n");
  fs.writeFileSync(stateFile, withoutIdentity);
  writeChunk(logPath2, inventedLog({ zone: "Old State Zone", mapId: 101, server: 7001, uid: 5002, boss: "Old B1", startMs: t0 + 10 * 60000, success: 1, id: 2 }));
  const h5 = startHelper({ logsDir: s2.logsDir, stateRoot: s2.stateRoot, url: server.base, args: ["--resume"] });
  try {
    assert.equal(await h5.raidId(), raidOld);
    assert.equal(h5.key(), keyOld);
    await waitPulls(raidOld, 2, 12000);
    assert.ok(!h5.stdout.includes("new run detected"), "old state adopts first pull run identity without splitting");
    writeChunk(logPath2, inventedLog({ zone: "Old State Zone", mapId: 101, server: 7001, uid: 5002, boss: "Old B2", startMs: t0 + 20 * 60000, success: 1, id: 3 }));
    await waitPulls(raidOld, 3, 12000);
    writeChunk(logPath2, inventedLog({ zone: "Old State Zone", mapId: 101, server: 7001, uid: 5003, boss: "Old C1", startMs: t0 + 30 * 60000, success: 1, id: 4 }));
    await waitFor(() => /new run detected/.test(h5.stdout), 8000, "split after adopted identity");
    const links = uniqueLinks(h5.stdout);
    assert.equal(links.length, 2);
    const raidNew = links[1].split("/r/")[1];
    await waitPulls(raidNew, 1);
  } finally {
    await h5.stop();
  }
}

async function scenarioResumeAfterSplitUnclaimed() {
  console.log("scenario: resume after a split whose new report has only a pending fight continues that report");
  const s = newScenario("resume-split-unclaimed");
  const oldServer = server;
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const t0 = Date.UTC(2026, 10, 8, 20, 0, 0);
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: oldServer.base });
  let raidA;
  let keyA;
  try {
    raidA = await h1.raidId();
    keyA = h1.key();
    writeChunk(logPath, inventedLog({ zone: "Split Resume Zone", mapId: 101, server: 7001, uid: 5001, boss: "SplitRes A1", startMs: t0, success: 1, id: 1 }), "w");
    await waitPulls(raidA, 1);
  } finally {
    await h1.stop();
  }
  await oldServer.stop();
  let restored = false;
  const restore = async () => {
    if (!restored) {
      restored = true;
      server = await spawnWrangler(oldServer.port, oldServer.persistDir);
    }
  };
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: oldServer.base, args: ["--resume"] });
  let raidB;
  let keyB;
  try {
    writeChunk(logPath, inventedLog({ zone: "Split Resume Zone", mapId: 101, server: 7001, uid: 5002, boss: "SplitRes B1", startMs: t0 + 10 * 60000, success: 1, id: 2 }));
    await waitFor(() => /new run detected/.test(h2.stdout), 10000, "split while down");
    const links = uniqueLinks(h2.stdout);
    assert.equal(links.length, 2);
    raidB = links[1].split("/r/")[1];
    assert.notEqual(raidB, raidA);
    keyB = h2.key();
    await waitFor(() => fs.existsSync(path.join(h2.stateDir, "pending", raidB, "1.txt.gz")), 6000, "new report pending fight");
    assert.ok(fs.existsSync(path.join(h2.stateDir, "previous")), "old claimed report snapshot kept as previous");
    const stateText = h2.stateText();
    assert.match(stateText, /^run_initialized=true$/m);
    assert.match(stateText, new RegExp(`^raid_id=${raidB}$`, "m"));
  } finally {
    await h2.stop();
  }
  await restore();
  const h3 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: oldServer.base, args: ["--resume"] });
  try {
    assert.equal(await h3.raidId(), raidB, "resume continues the split report with its pending fight");
    assert.equal(h3.key(), keyB);
    const pullsB = await waitPulls(raidB, 1, 20000);
    assert.deepEqual(pullsB.map((p) => p.pull), [1]);
    const pullsA = await waitFor(async () => {
      const got = await listPulls(raidA);
      return got.length >= 1 ? got : null;
    }, 5000, "old report remains");
    assert.deepEqual(pullsA.map((p) => p.pull), [1], "old report unchanged");
    assert.ok(h3.key() !== keyA);
  } finally {
    await h3.stop();
    await restore();
  }
}

async function scenarioUploadDuplicateAfterSplit() {
  console.log("scenario: duplicate detection finds an earlier report when the first fight is unchanged");
  const s = newScenario("duplicate-split");
  const stateRoot = path.join(s.root, "upload state");
  fs.mkdirSync(stateRoot);
  const t0 = Date.UTC(2026, 10, 7, 20, 0, 0);
  const first = inventedLog({ zone: "Dup Zone", mapId: 101, server: 7001, uid: 5001, boss: "Dup A1", startMs: t0, success: 1, id: 1 });
  const second = inventedLog({ zone: "Dup Zone", mapId: 101, server: 7001, uid: 5002, boss: "Dup B1", startMs: t0 + 10 * 60000, success: 1, id: 2 });
  const firstPath = path.join(s.root, "first.txt");
  fs.writeFileSync(firstPath, first);
  let r = await runOnce(["upload", firstPath, "--url", server.base], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 0, r.stderr);
  const oldLink = uniqueLinks(r.stdout)[0];
  const oldRaid = oldLink.split("/r/")[1];
  const combinedPath = path.join(s.root, "combined.txt");
  fs.writeFileSync(combinedPath, Buffer.concat([first, second]));
  r = await runOnce(["upload", combinedPath, "--url", server.base], { envExtra: { XDG_STATE_HOME: stateRoot } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /already uploaded/);
  const links = uniqueLinks(r.stdout);
  assert.ok(links.includes(oldLink), "existing report link printed");
  assert.equal(links.length, 2, "old duplicate plus new run report");
  for (const link of links) {
    if (link === oldLink) continue;
    const raid = link.split("/r/")[1];
    const pulls = await waitPulls(raid, 1);
    assert.equal(pulls[0].boss, "Dup B1");
  }
  assert.deepEqual((await listPulls(oldRaid)).map((p) => p.boss), ["Dup A1"], "old report unchanged");
}


async function getLoot(raidId) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/loot`);
  if (res.status === 404) { await res.text(); return null; }
  assert.equal(res.status, 200, `GET loot ${raidId}: ${res.status}`);
  return await res.json();
}

async function waitLoot(raidId, check, what, timeoutMs = 15000) {
  return waitFor(async () => {
    const doc = await getLoot(raidId);
    if (doc && check(doc)) return doc;
    return null;
  }, timeoutMs, what);
}

function ofaPlayer(name, cls, choice, roll) {
  const parts = [`["n"] = "${name}"`];
  if (cls) parts.push(`["c"] = "${cls}"`);
  if (choice) parts.push(`["k"] = "${choice}"`);
  if (roll > 0) parts.push(`["r"] = ${roll}`);
  return `{ ${parts.join(", ")} }`;
}

function ofaRoll({ t, id, name, quality = 3, winner = "", players = [], rollID = 1, done = true }) {
  const color = quality === 2 ? "|cnIQ2:" : quality === 4 ? "|cnIQ4:" : "|cnIQ3:";
  const link = `${color}|Hitem:${id}::::::::60:1486::1:::::::|h[${name}]|h|r`;
  const ps = players.map((p) => ofaPlayer(p.name, p.cls, p.choice, p.roll || 0)).join(", ");
  const winnerLine = winner ? `["winner"] = "${winner}",` : "";
  const doneLine = done ? `["done"] = true,` : "";
  return `{ ["t"] = ${t}, ["rollID"] = ${rollID}, ["id"] = ${id}, ["link"] = "${link}", ${doneLine} ${winnerLine} ["p"] = { ${ps} } }`;
}

function ofaRun({ t0, ts, last = ts + 120, key = "dungeon", kills = [], rolls = [], clk = true }) {
  const killText = kills.map((k) => `["${k.name}"] = ${k.duration}`).join(", ");
  const rollText = rolls.map((r) => ofaRoll(r)).join(",\n");
  const clkText = clk ? `["clk"] = true,` : "";
  return `{ ["t0"] = ${t0}, ["ts"] = ${ts}, ["last"] = ${last}, ["key"] = "${key}", ${clkText} ["kills"] = { ${killText} }, ["rolls"] = {\n${rollText}\n} }`;
}

function ofaLua(runs) {
  const runText = runs.map((r) => ofaRun(r)).join(",\n");
  return `OneForAllCharDB = {\n["runs"] = {\n${runText}\n},\n}\n`;
}

function makeGame(name) {
  const root = fs.mkdtempSync(path.join(tempRoot, `${name}-`));
  const game = path.join(root, "Game");
  const logsDir = path.join(game, "Logs");
  const savedRoot = path.join(game, "WTF", "Account", "testacct", "realm", "char1", "SavedVariables");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(savedRoot, { recursive: true });
  const stateRoot = path.join(root, "state root");
  fs.mkdirSync(stateRoot, { recursive: true });
  return { root, game, logsDir, savedRoot, oneforall: path.join(savedRoot, "OneForAll.lua"), stateRoot };
}

function writeOFA(game, runs) {
  fs.mkdirSync(path.dirname(game.oneforall), { recursive: true });
  fs.writeFileSync(game.oneforall, ofaLua(runs));
}

function addonHex(s) {
  return Buffer.from(s, "utf8").toString("hex");
}

function addonChecksum(s) {
  let h = 5381;
  for (const b of Buffer.from(s, "utf8")) h = (h * 33 + b) % 4294967296;
  return h.toString(16).padStart(8, "0");
}

function addonRecord({ sid, key, unrolled = false, id, name, quality = 3, rollAt, rollId = 0, winner = "", players = [], mapId = 101, visitId = 1 }) {
  const playerText = players.map((p) => `${addonHex(p.name)}:${p.cls || ""}:${p.choice || ""}:${p.roll ? p.roll : ""}`).join(";");
  return ["R", sid, key, unrolled ? "l" : "r", id, addonHex(name), quality, rollAt, rollId, mapId, visitId, winner ? addonHex(winner) : "", playerText].join("|");
}

function addonTaggedLines(sid, seq, payloadLines) {
  const payload = payloadLines.join("\n");
  const bytes = Buffer.from(payload, "utf8");
  const chk = addonChecksum(payload);
  const total = Math.max(1, Math.ceil(bytes.length / 80));
  const out = [];
  for (let part = 1; part <= total; part++) {
    const chunk = bytes.subarray((part - 1) * 80, Math.min(part * 80, bytes.length));
    out.push(`CSL1|${sid}|${seq}|${part}/${total}|${chk}|${chunk.toString("hex")}`);
  }
  return out;
}

function generalLogPrefix() {
  return "12/30 11:01:21.230  [N][Lua] ";
}

function addonFillerLines() {
  const pre = generalLogPrefix();
  const line = pre + "CSLPAD " + ".".repeat(93) + "\n";
  return line.repeat(657);
}

function addonGeneralBlock(taggedLines) {
  const pre = generalLogPrefix();
  let text = taggedLines.map((line) => pre + line + "\n").join("");
  text += addonFillerLines();
  while (Buffer.byteLength(text, "utf8") < 65536) text += addonFillerLines();
  return text;
}

function appendInBlocks(filePath, text, blockSize = 65536) {
  const bytes = Buffer.from(text, "utf8");
  const fd = fs.openSync(filePath, "a");
  try {
    for (let off = 0; off < bytes.length; off += blockSize) {
      fs.writeSync(fd, bytes, off, Math.min(blockSize, bytes.length - off));
    }
  } finally {
    fs.closeSync(fd);
  }
}

function luaString(s) {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n") + '"';
}

function writeAddonSV(game, recordLines) {
  const dir = path.dirname(game.oneforall);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "CombatScribeLive.lua"),
    "CombatScribeLiveDB = {\n[\"format\"] = 1,\n[\"recent\"] = {\n" +
      recordLines.map((line) => luaString(line)).join(",\n") +
      "\n},\n}\n",
  );
}

function startForwardProxy(targetBase, shouldFail) {
  const target = new URL(targetBase);
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (shouldFail(req.method, req.url)) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "temporary test failure" }));
        return;
      }
      const headers = { ...req.headers };
      delete headers.host;
      delete headers["content-length"];
      headers["content-length"] = String(body.length);
      const up = http.request({
        hostname: target.hostname,
        port: target.port,
        path: req.url,
        method: req.method,
        headers,
      }, (ur) => {
        res.writeHead(ur.statusCode || 502, ur.headers);
        ur.pipe(res);
      });
      up.on("error", (err) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err && err.message ? err.message : err) }));
      });
      if (body.length) up.write(body);
      up.end();
    });
  });
  return new Promise((resolve, reject) => {
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      const proxy = {
        base: `http://127.0.0.1:${port}`,
        close: async () => {
          fakeServers.delete(proxy);
          try { srv.closeAllConnections?.(); } catch {}
          await new Promise((r) => srv.close(() => r()));
        },
      };
      fakeServers.add(proxy);
      resolve(proxy);
    });
  });
}

function reportFromOutput(stdout, index = 0) {
  return uniqueLinks(stdout)[index].split("/r/")[1];
}

function reportsInState(stateDir) {
  const dir = path.join(stateDir, "reports");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => /^[0-9a-f]{32}$/.test(n));
}

async function scenarioLootUploadCommandsAndShrink() {
  console.log("scenario: upload sends loot, duplicate resends new loot, shrink never erases, loot command lines");
  const g = makeGame("loot-upload");
  const startMs = Date.UTC(2026, 11, 10, 20, 0, 0);
  const killMs = startMs + 60000;
  const killSec = Math.floor(killMs / 1000);
  const log = inventedLog({ zone: "Loot Zone", mapId: 101, server: 7001, uid: 5001, boss: "Loot Boss", startMs, durationMs: 60000, success: 1, id: 1 });
  const logPath = path.join(g.logsDir, "WoWCombatLog-loot.txt");
  fs.writeFileSync(logPath, log);
  const rollBoss = {
    t: killSec + 2, id: 1001, name: "Boss Ring", quality: 3, winner: "Alice", rollID: 1,
    players: [
      { name: "Alice", cls: "MAGE", choice: "need", roll: 91 },
      { name: "Bob", cls: "WARRIOR", choice: "greed", roll: 42 },
    ],
  };
  const rollTrash = {
    t: killSec + 60, id: 1002, name: "Trash Cloth", quality: 2, winner: "Bob", rollID: 2,
    players: [{ name: "Bob", cls: "WARRIOR", choice: "greed", roll: 61 }],
  };
  const run = { t0: killSec - 60, ts: killSec, last: killSec + 120, kills: [{ name: "Loot Boss", duration: 0 }], rolls: [rollBoss, rollTrash] };
  writeOFA(g, [run]);

  const env = { XDG_STATE_HOME: g.stateRoot };
  let r = await runOnce(["upload", logPath, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const raidId = reportFromOutput(r.stdout);
  assert.match(r.stdout, /loot uploaded: 2 item\(s\)/);
  const loot1 = await getLoot(raidId);
  assert.equal(loot1.items.length, 2);
  const bossItem = loot1.items.find((x) => x.name === "Boss Ring");
  assert.equal(bossItem.pull, 1);
  assert.equal(bossItem.quality, 3);
  assert.equal(bossItem.winner, "Alice");
  assert.deepEqual(bossItem.players.map((p) => [p.name, p.class, p.choice, p.roll]), [["Alice", "mage", "need", 91], ["Bob", "warrior", "greed", 42]]);
  const trashItem = loot1.items.find((x) => x.name === "Trash Cloth");
  assert.equal(trashItem.pull, null);
  const stateDir = path.join(g.stateRoot, "combatscribe-live-helper");
  assert.equal(fs.statSync(path.join(stateDir, "reports")).mode & 0o777, 0o700);
  const recFile = path.join(stateDir, "reports", raidId);
  assert.equal(fs.statSync(recFile).mode & 0o777, 0o600);
  const recText = fs.readFileSync(recFile, "utf8");
  assert.ok(recText.includes("site_url=" + server.base));
  assert.ok(!recText.includes("Alice"), "record stores fight metadata, not loot details");

  // Duplicate upload still sends new loot for the held report key.
  const extra = {
    t: killSec + 3, id: 1003, name: "Late Drop", quality: 4, winner: "Alice", rollID: 3,
    players: [{ name: "Alice", cls: "MAGE", choice: "greed", roll: 88 }],
  };
  run.rolls.push(extra);
  writeOFA(g, [run]);
  r = await runOnce(["upload", logPath, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /already uploaded/);
  const loot2 = await waitLoot(raidId, (d) => d.items.some((x) => x.name === "Late Drop"), "duplicate upload loot");
  assert.equal(loot2.items.length, 3);

  // Several characters: same roll appears in a second file, deduped, extra player merged.
  const otherSaved = path.join(g.game, "WTF", "Account", "testacct", "realm", "char2", "SavedVariables");
  fs.mkdirSync(otherSaved, { recursive: true });
  const mergedRoll = {
    t: killSec + 2, id: 1001, name: "Boss Ring", quality: 3, winner: "Alice", rollID: 1,
    players: [
      { name: "Alice", cls: "MAGE", choice: "need", roll: 91 },
      { name: "Bob", cls: "WARRIOR", choice: "greed", roll: 42 },
      { name: "Cara", cls: "PRIEST", choice: "pass", roll: 0 },
    ],
  };
  const run2 = { ...run, rolls: [mergedRoll] };
  fs.writeFileSync(path.join(otherSaved, "OneForAll.lua"), ofaLua([run2]));
  r = await runOnce(["loot", g.logsDir, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const lineCount = r.stdout.split("\n").filter((l) => l.startsWith("loot for ")).length;
  assert.equal(lineCount, 1, "one plain line per held report");
  assert.match(r.stdout, /loot for .*: (sent 3 item\(s\)|up to date \(3 item\(s\)\))/);
  const loot3 = await getLoot(raidId);
  assert.equal(loot3.items.filter((x) => x.name === "Boss Ring").length, 1, "no duplicate across characters");
  assert.ok(loot3.items.find((x) => x.name === "Boss Ring").players.some((p) => p.name === "Cara"));
  fs.rmSync(path.join(otherSaved, "OneForAll.lua"));

  // Shrunk addon data: only one old roll remains; server keeps everything.
  const shrunkRun = { ...run, rolls: [rollTrash] };
  writeOFA(g, [shrunkRun]);
  r = await runOnce(["loot", g.logsDir, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, r.stderr);
  const loot4 = await getLoot(raidId);
  assert.equal(loot4.items.length, 3, "shrunk data never erases stored loot");

  // Truncated/mid-write file is ignored and old loot stays.
  const fullTruncated = ofaLua([run]);
  fs.writeFileSync(g.oneforall, fullTruncated.slice(0, Math.floor(fullTruncated.length / 2)));
  r = await runOnce(["loot", g.logsDir, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /not readable right now/);
  assert.equal((await getLoot(raidId)).items.length, 3);

  // Oversized file is ignored safely too.
  fs.writeFileSync(g.oneforall, "OneForAllCharDB = { [\"runs\"] = { " + " ".repeat(8 * 1024 * 1024 + 100) + " } }");
  r = await runOnce(["loot", g.logsDir, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /not readable right now/);

  // Missing OneForAll file: plain one-time message, exit 0.
  fs.rmSync(g.oneforall);
  r = await runOnce(["loot", g.logsDir, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /no OneForAll saved data found/);
  assert.equal((r.stdout.match(/no OneForAll saved data found/g) || []).length, 1);
}

async function scenarioLootStreamLateAndSplit() {
  console.log("scenario: stream uploads late loot after reload, split reports, and loot after helper stopped");
  const g = makeGame("loot-stream");
  const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: server.base });
  const logPath = path.join(g.logsDir, "WoWCombatLog-stream.txt");
  const t0 = Date.UTC(2026, 11, 11, 20, 0, 0);
  try {
    const raidA = await h.raidId();
    await waitFor(() => h.stdout.includes("no OneForAll saved data found"), 6000, "missing OneForAll notice");
    assert.equal((h.stdout.match(/no OneForAll saved data found/g) || []).length, 1);
    writeChunk(logPath, inventedLog({ zone: "Loot Stream Zone", mapId: 101, server: 7001, uid: 5001, boss: "Stream Boss A", startMs: t0, durationMs: 60000, success: 1, id: 1 }), "w");
    await waitPulls(raidA, 1);
    const killA = Math.floor((t0 + 60000) / 1000);
    const runA = {
      t0: killA - 60, ts: killA, last: killA + 200, kills: [{ name: "Stream Boss A", duration: 0 }], rolls: [
        { t: killA + 2, id: 2001, name: "Stream Drop A", quality: 3, winner: "Alice", rollID: 1, players: [{ name: "Alice", cls: "MAGE", choice: "need", roll: 80 }] },
        { t: killA + 40, id: 2002, name: "Stream Trash A", quality: 2, winner: "Bob", rollID: 2, players: [{ name: "Bob", cls: "WARRIOR", choice: "greed", roll: 55 }] },
      ],
    };
    // Mid-write truncated file: keep old (none) and do not crash or upload.
    fs.mkdirSync(path.dirname(g.oneforall), { recursive: true });
    const fullA = ofaLua([runA]);
    fs.writeFileSync(g.oneforall, fullA.slice(0, Math.floor(fullA.length / 2)));
    await sleep(1600);
    assert.equal(await getLoot(raidA), null, "truncated saved variables leave no loot");
    h.assertRunning();
    // Complete file: stream notices the change without a restart.
    writeOFA(g, [runA]);
    const lootA = await waitLoot(raidA, (d) => d.items.length === 2, "stream loot A", 12000);
    assert.ok(lootA.items.some((x) => x.name === "Stream Drop A" && x.pull === 1));
    assert.ok(lootA.items.some((x) => x.name === "Stream Trash A" && x.pull === null));
    assert.match(h.stdout, /loot uploaded: 2 item\(s\) for/);

    // Split run: new report gets its own boss drop; old report keeps its loot.
    writeChunk(logPath, inventedLog({ zone: "Loot Stream Zone", mapId: 101, server: 7001, uid: 5002, boss: "Stream Boss B", startMs: t0 + 10 * 60000, durationMs: 60000, success: 1, id: 2 }));
    await waitFor(() => /new run detected/.test(h.stdout), 8000, "stream split");
    const raidB = reportFromOutput(h.stdout, 1);
    assert.notEqual(raidB, raidA);
    await waitPulls(raidB, 1);
    const killB = Math.floor((t0 + 10 * 60000 + 60000) / 1000);
    const runB = {
      t0: killB - 60, ts: killB, last: killB + 200, kills: [{ name: "Stream Boss B", duration: 0 }], rolls: [
        { t: killB + 2, id: 2003, name: "Stream Drop B", quality: 4, winner: "Cara", rollID: 3, players: [{ name: "Cara", cls: "PRIEST", choice: "need", roll: 95 }] },
      ],
    };
    writeOFA(g, [runA, runB]);
    const lootB = await waitLoot(raidB, (d) => d.items.some((x) => x.name === "Stream Drop B"), "stream loot B", 12000);
    assert.equal(lootB.items.length, 1);
    assert.equal((await getLoot(raidA)).items.length, 2, "earlier report unchanged by later loot");

    // Loot arrives after the helper stopped and after a new report started.
    await h.stop();
    const lateRoll = { t: killA + 80, id: 2004, name: "After Stop Drop", quality: 3, winner: "Alice", rollID: 4, players: [{ name: "Alice", cls: "MAGE", choice: "need", roll: 70 }] };
    const runALate = { ...runA, rolls: [...runA.rolls, lateRoll] };
    writeOFA(g, [runALate, runB]);
    const env = { XDG_STATE_HOME: g.stateRoot };
    const r = await runOnce(["loot", g.logsDir, "--url", server.base], { envExtra: env });
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    const lootLate = await getLoot(raidA);
    assert.equal(lootLate.items.length, 3);
    assert.ok(lootLate.items.some((x) => x.name === "After Stop Drop"));
    const lines = r.stdout.split("\n").filter((l) => l.startsWith("loot for "));
    assert.equal(lines.length, 2, "one line for each recent held report");

    // Stream also checks at startup for loot that arrived while it was stopped.
    const startupRoll = { t: killA + 90, id: 2005, name: "Startup Late Drop", quality: 3, winner: "Alice", rollID: 5, players: [{ name: "Alice", cls: "MAGE", choice: "need", roll: 66 }] };
    const runAStartup = { ...runA, rolls: [...runA.rolls, lateRoll, startupRoll] };
    writeOFA(g, [runAStartup, runB]);
    const h2 = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: server.base });
    try {
      await h2.raidId();
      const lootStart = await waitLoot(raidA, (d) => d.items.some((x) => x.name === "Startup Late Drop"), "stream startup late loot", 12000);
      assert.equal(lootStart.items.length, 4);
    } finally {
      await h2.stop();
    }
  } finally {
    await h.stop();
  }
}

async function scenarioLootWaitsForPendingKill() {
  console.log("scenario: loot after a kill waits while the pull is still pending, then lands on that pull");
  const g = makeGame("loot-pending");
  const oldServer = server;
  const logPath = path.join(g.logsDir, "WoWCombatLog-pending.txt");
  const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: oldServer.base });
  let restored = false;
  const restore = async () => {
    if (!restored) {
      restored = true;
      server = await spawnWrangler(oldServer.port, oldServer.persistDir);
    }
  };
  try {
    const raid = await h.raidId();
    await oldServer.stop();
    const t0 = Date.UTC(2026, 11, 13, 20, 0, 0);
    writeChunk(logPath, inventedLog({ zone: "Pending Loot Zone", mapId: 101, server: 7001, uid: 5001, boss: "Pending Loot Boss", startMs: t0, durationMs: 60000, success: 1, id: 1 }), "w");
    await waitFor(() => fs.existsSync(path.join(h.stateDir, "pending", raid, "1.txt.gz")), 8000, "pending pull 1");
    const killSec = Math.floor((t0 + 60000) / 1000);
    writeOFA(g, [{
      t0: killSec - 60, ts: killSec, last: killSec + 120, kills: [{ name: "Pending Loot Boss", duration: 0 }],
      rolls: [{ t: killSec + 2, id: 5001, name: "Pending Boss Drop", quality: 3, winner: "Alice", rollID: 7, players: [{ name: "Alice", cls: "MAGE", choice: "need", roll: 77 }] }],
    }]);
    await sleep(1800);
    assert.ok(!/loot uploaded:/.test(h.stdout), "roll after a pending kill is not uploaded early");
    h.assertRunning();
    await restore();
    await waitPulls(raid, 1, 20000);
    const loot = await waitLoot(raid, (d) => d.items.some((x) => x.name === "Pending Boss Drop"), "deferred loot uploaded after kill", 12000);
    assert.equal(loot.items.length, 1);
    assert.equal(loot.items[0].pull, 1);
    assert.equal(loot.items[0].rollId, 7);
    // A later check does not add a pull:null copy.
    await sleep(1600);
    const again = await getLoot(raid);
    assert.equal(again.items.length, 1);
    assert.equal(again.items[0].pull, 1);
  } finally {
    await h.stop();
    await restore();
  }
}

async function scenarioLootPullMovesFromNullToBoss() {
  console.log("scenario: a roll first sent without a pull moves to the boss once, source cleared, when its kill uploads");
  const g = makeGame("loot-null-to-boss");
  const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: server.base });
  const logPath = path.join(g.logsDir, "WoWCombatLog-nullboss.txt");
  const t0 = Date.UTC(2026, 11, 14, 20, 0, 0);
  try {
    const raid = await h.raidId();
    writeChunk(logPath, inventedLog({ zone: "Null Boss Zone", mapId: 101, server: 7001, uid: 5001, boss: "Null Boss A", startMs: t0, durationMs: 60000, success: 1, id: 1 }), "w");
    await waitPulls(raid, 1);
    const killA = Math.floor((t0 + 60000) / 1000);
    const secondStart = t0 + 10 * 60000;
    const killB = Math.floor((secondStart + 60000) / 1000);
    const run = {
      t0: killA - 60, ts: killA, last: killB + 180,
      kills: [{ name: "Null Boss A", duration: 0 }, { name: "Null Boss B", duration: killB - killA }],
      rolls: [{ t: killB + 3, id: 6001, name: "Moved Boss Drop", quality: 3, winner: "Alice", rollID: 8, players: [{ name: "Alice", cls: "MAGE", choice: "need", roll: 83 }] }],
    };
    writeOFA(g, [run]);
    const before = await waitLoot(raid, (d) => d.items.some((x) => x.name === "Moved Boss Drop"), "null-pull loot sent", 12000);
    assert.equal(before.items.length, 1);
    assert.equal(before.items[0].pull, null);
    assert.equal(before.items[0].source, "Null Boss B");
    assert.equal(before.items[0].rollId, 8);

    // The kill's log arrives later and uploads to the same report; the roll
    // moves to that pull and its source is cleared without duplicating.
    writeChunk(logPath, inventedLog({ zone: "Null Boss Zone", mapId: 101, server: 7001, uid: 5001, boss: "Null Boss B", startMs: secondStart, durationMs: 60000, success: 1, id: 2 }));
    await waitPulls(raid, 2, 15000);
    const after = await waitLoot(raid, (d) => d.items.length === 1 && d.items[0].pull === 2 && d.items[0].source === null, "loot moved onto pull 2", 15000);
    assert.equal(after.items[0].name, "Moved Boss Drop");
    await sleep(1500);
    const again = await getLoot(raid);
    assert.equal(again.items.length, 1);
    assert.equal(again.items[0].pull, 2);
    assert.equal(again.items[0].source, null);
  } finally {
    await h.stop();
  }
}

async function scenarioLootTimezoneDst() {
  console.log("scenario: loot matches local combat-log times across timezones and DST");
  const g = makeGame("loot-tz");
  // America/New_York: summer local 20:00 EDT = 00:00 UTC next day; winter 20:00 EST = 01:00 UTC next day.
  const summerStartMs = Date.UTC(2026, 6, 1, 20, 0, 0);
  const winterStartMs = Date.UTC(2026, 0, 15, 20, 0, 0);
  const summerKillEpoch = Math.floor(Date.UTC(2026, 6, 2, 0, 1, 0) / 1000);
  const winterKillEpoch = Math.floor(Date.UTC(2026, 0, 16, 1, 1, 0) / 1000);
  const log = Buffer.concat([
    inventedLog({ zone: "Summer Zone", mapId: 101, server: 7001, uid: 5001, boss: "Summer Boss", startMs: summerStartMs, durationMs: 60000, success: 1, id: 1 }),
    inventedLog({ zone: "Winter Zone", mapId: 102, server: 7001, uid: 5002, boss: "Winter Boss", startMs: winterStartMs, durationMs: 60000, success: 1, id: 2 }),
  ]);
  const logPath = path.join(g.logsDir, "WoWCombatLog-tz.txt");
  fs.writeFileSync(logPath, log);
  const runs = [
    {
      t0: summerKillEpoch - 60, ts: summerKillEpoch, last: summerKillEpoch + 120, kills: [{ name: "Summer Boss", duration: 0 }],
      rolls: [{ t: summerKillEpoch + 3, id: 3001, name: "Summer Drop", quality: 3, winner: "Alice", rollID: 1, players: [{ name: "Alice", cls: "MAGE", choice: "need", roll: 80 }] }],
    },
    {
      t0: winterKillEpoch - 60, ts: winterKillEpoch, last: winterKillEpoch + 120, kills: [{ name: "Winter Boss", duration: 0 }],
      rolls: [{ t: winterKillEpoch + 3, id: 3002, name: "Winter Drop", quality: 3, winner: "Bob", rollID: 2, players: [{ name: "Bob", cls: "WARRIOR", choice: "need", roll: 80 }] }],
    },
  ];
  writeOFA(g, runs);
  const r = await runOnce(["upload", logPath, "--url", server.base], { envExtra: { XDG_STATE_HOME: g.stateRoot, TZ: "America/New_York" } });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const links = uniqueLinks(r.stdout);
  assert.equal(links.length, 2, r.stdout);
  const a = links[0].split("/r/")[1];
  const b = links[1].split("/r/")[1];
  const la = await getLoot(a);
  const lb = await getLoot(b);
  assert.ok(la && la.items.some((x) => x.name === "Summer Drop" && x.pull === 1), JSON.stringify(la));
  assert.ok(lb && lb.items.some((x) => x.name === "Winter Drop" && x.pull === 1), JSON.stringify(lb));
  assert.equal(la.items.find((x) => x.name === "Summer Drop").pull, 1);
  assert.equal(lb.items.find((x) => x.name === "Winter Drop").pull, 1);
}

async function scenarioLootMergedAddonRunSplit() {
  console.log("scenario: one addon run merged across two split reports assigns boss drops and trash correctly");
  const g = makeGame("loot-merged");
  const t0 = Date.UTC(2026, 11, 12, 20, 0, 0);
  const k1 = Math.floor((t0 + 60000) / 1000);
  const t1 = t0 + 20 * 60000;
  const k2 = Math.floor((t1 + 60000) / 1000);
  const log = Buffer.concat([
    inventedLog({ zone: "Merge Zone", mapId: 101, server: 7001, uid: 5001, boss: "Merge Boss A", startMs: t0, durationMs: 60000, success: 1, id: 1 }),
    inventedLog({ zone: "Merge Zone", mapId: 101, server: 7001, uid: 5002, boss: "Merge Boss B", startMs: t1, durationMs: 60000, success: 1, id: 2 }),
  ]);
  const logPath = path.join(g.logsDir, "WoWCombatLog-merge.txt");
  fs.writeFileSync(logPath, log);
  const ps = [{ name: "Alice", cls: "MAGE", choice: "need", roll: 80 }];
  const run = {
    t0: k1 - 60, ts: k1, last: k2 + 200,
    kills: [{ name: "Merge Boss A", duration: 0 }, { name: "Merge Boss B", duration: k2 - k1 }],
    rolls: [
      { t: k1 + 2, id: 4001, name: "Merge Boss Drop A", quality: 3, winner: "Alice", rollID: 1, players: ps },
      { t: k1 + 40, id: 4002, name: "Merge Trash One", quality: 2, winner: "Alice", rollID: 2, players: ps },
      { t: k2 + 2, id: 4003, name: "Merge Boss Drop B", quality: 3, winner: "Alice", rollID: 3, players: ps },
      { t: k2 + 50, id: 4004, name: "Merge Trash Two", quality: 2, winner: "Alice", rollID: 4, players: ps },
    ],
  };
  writeOFA(g, [run]);
  const r = await runOnce(["upload", logPath, "--url", server.base], { envExtra: { XDG_STATE_HOME: g.stateRoot } });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const links = uniqueLinks(r.stdout);
  assert.equal(links.length, 2, r.stdout);
  const a = links[0].split("/r/")[1];
  const b = links[1].split("/r/")[1];
  const la = await getLoot(a);
  const lb = await getLoot(b);
  assert.ok(la && la.items.some((x) => x.name === "Merge Boss Drop A" && x.pull === 1), JSON.stringify(la));
  assert.ok(la && la.items.some((x) => x.name === "Merge Trash One" && x.pull === null), JSON.stringify(la));
  assert.ok(!la.items.some((x) => x.name === "Merge Boss Drop B" || x.name === "Merge Trash Two"), JSON.stringify(la));
  assert.ok(lb && lb.items.some((x) => x.name === "Merge Boss Drop B" && x.pull === 1), JSON.stringify(lb));
  assert.ok(lb && lb.items.some((x) => x.name === "Merge Trash Two" && x.pull === null), JSON.stringify(lb));
  assert.ok(!lb.items.some((x) => x.name === "Merge Boss Drop A" || x.name === "Merge Trash One"), JSON.stringify(lb));
}


let addonLiveDelayMs = null;

async function scenarioAddonLiveLogBlocksAndRestart() {
  console.log("scenario: addon General.log live blocks, half line, empty file, missing year and helper after loot");
  const g = makeGame("addon-live");
  const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: server.base });
  const logPath = path.join(g.logsDir, "WoWCombatLog-addonlive.txt");
  const general = path.join(g.logsDir, "General.log");
  const t0 = Date.UTC(2026, 11, 20, 20, 0, 0);
  try {
    const raid = await h.raidId();
    await waitFor(() => h.stdout.includes("no OneForAll saved data found"), 6000, "missing source notice");
    writeChunk(logPath, inventedLog({ zone: "Addon Live Zone", mapId: 101, server: 7001, uid: 5001, boss: "Addon Live Boss", startMs: t0, durationMs: 60000, success: 1, id: 1 }), "w");
    await waitPulls(raid, 1);
    const killMs = t0 + 60000;
    const sid = "1122334455667788";
    const rec1 = addonRecord({
      sid, key: "r1", id: 7101, name: "Live Addon Ring", quality: 3, rollAt: killMs + 2000, rollId: 1, winner: "Alice",
      players: [
        { name: "Alice", cls: "mage", choice: "need", roll: 91 },
        { name: "Bob", cls: "warrior", choice: "greed", roll: 42 },
      ],
    });
    const block1 = addonGeneralBlock(addonTaggedLines(sid, 1, [rec1]));
    assert.ok(Buffer.byteLength(block1, "utf8") >= 65536);
    const writtenAt = Date.now();
    appendInBlocks(general, block1, 65536);
    const loot1 = await waitLoot(raid, (d) => d.items.some((x) => x.name === "Live Addon Ring"), "addon live loot", 15000);
    const delay = Date.now() - writtenAt;
    addonLiveDelayMs = delay;
    console.log(`  addon live roll-to-report delay: ${delay} ms`);
    assert.ok(delay < 10000, `addon live roll-to-report delay was ${delay} ms`);
    const it1 = loot1.items.find((x) => x.name === "Live Addon Ring");
    assert.equal(it1.pull, 1);
    assert.equal(it1.rollId, 1);
    assert.equal(it1.winner, "Alice");
    assert.equal(it1.players.length, 2);
    assert.equal(it1.players.find((p) => p.name === "Alice").class, "mage");
    assert.equal(loot1.items.length, 1);
    assert.match(h.stdout, /loot uploaded: 1 item\(s\) for/);

    // Half-written line is not applied until its newline and the rest arrive.
    const sid2 = "2233445566778899";
    const rec2 = addonRecord({
      sid: sid2, key: "r2", id: 7102, name: "Half Written Cloak", quality: 4, rollAt: killMs + 2500, rollId: 2, winner: "Bob",
      players: [{ name: "Bob", cls: "warrior", choice: "need", roll: 88 }],
    });
    const lines2 = addonTaggedLines(sid2, 1, [rec2]);
    const fullLines2 = lines2.map((line) => generalLogPrefix() + line + "\n").join("");
    const half = Math.floor(fullLines2.length / 2);
    fs.appendFileSync(general, fullLines2.slice(0, half));
    await sleep(1600);
    assert.equal((await getLoot(raid)).items.length, 1, "half-written line must not be applied");
    h.assertRunning();
    appendInBlocks(general, fullLines2.slice(half) + addonFillerLines(), 65536);
    const loot2 = await waitLoot(raid, (d) => d.items.some((x) => x.name === "Half Written Cloak"), "completed addon line", 15000);
    assert.equal(loot2.items.length, 2);

    // Client restart empties General.log: the tailer must start from offset 0.
    fs.writeFileSync(general, "");
    await sleep(1300);
    const sid3 = "33445566778899aa";
    const rec3 = addonRecord({
      sid: sid3, key: "u3", unrolled: true, id: 7103, name: "After Empty Gloves", quality: 2,
      rollAt: killMs + 3500, rollId: 0, winner: "Tester", players: [],
    });
    appendInBlocks(general, addonGeneralBlock(addonTaggedLines(sid3, 1, [rec3])), 65536);
    const loot3 = await waitLoot(raid, (d) => d.items.some((x) => x.name === "After Empty Gloves"), "loot after empty General.log", 15000);
    assert.equal(loot3.items.length, 3);
    const it3 = loot3.items.find((x) => x.name === "After Empty Gloves");
    assert.equal(it3.pull, 1);
    assert.equal(it3.winner, "Tester");
    assert.equal(it3.players.length, 0);
    assert.equal(it3.rollId, null);
  } finally {
    await h.stop();
  }

  // Helper started after loot has already been written reads existing General.log lines.
  const sid4 = "445566778899aabb";
  const rec4 = addonRecord({
    sid: sid4, key: "r4", id: 7104, name: "Before Helper Ring", quality: 3, rollAt: t0 + 60000 + 4000, rollId: 4, winner: "Alice",
    players: [{ name: "Alice", cls: "mage", choice: "need", roll: 77 }],
  });
  appendInBlocks(general, addonGeneralBlock(addonTaggedLines(sid4, 1, [rec4])), 65536);
  const env = { XDG_STATE_HOME: g.stateRoot };
  const r = await runOnce(["loot", g.logsDir, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const reports = reportsInState(path.join(g.stateRoot, "combatscribe-live-helper"));
  assert.ok(reports.length >= 1);
  const raid = reports.find((id) => fs.existsSync(path.join(g.stateRoot, "combatscribe-live-helper", "reports", id)));
  assert.ok(raid);
  const stored = await getLoot(raid);
  assert.ok(stored.items.some((x) => x.name === "Before Helper Ring"), JSON.stringify(stored));
}

async function scenarioAddonPendingKillBeforeUpload() {
  console.log("scenario: addon loot reaches the report while its kill is still pending, then moves to the pull");
  const g = makeGame("addon-pending");
  let denyPull2 = true;
  const proxy = await startForwardProxy(server.base, (method, url) => method === "PUT" && /\/pulls\/2$/.test(url) && denyPull2);
  const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: proxy.base });
  const logPath = path.join(g.logsDir, "WoWCombatLog-addonpending.txt");
  const general = path.join(g.logsDir, "General.log");
  const t0 = Date.UTC(2026, 11, 21, 20, 0, 0);
  try {
    const raid = await h.raidId();
    writeChunk(logPath, inventedLog({ zone: "Addon Pending Zone", mapId: 101, server: 7001, uid: 5001, boss: "Pending Addon Boss A", startMs: t0, durationMs: 60000, success: 1, id: 1 }), "w");
    await waitPulls(raid, 1);
    const t1 = t0 + 5 * 60000;
    writeChunk(logPath, inventedLog({ zone: "Addon Pending Zone", mapId: 101, server: 7001, uid: 5001, boss: "Pending Addon Boss B", startMs: t1, durationMs: 60000, success: 1, id: 2 }));
    const metaPath = path.join(h.stateDir, "pending", raid, "2.meta");
    await waitFor(() => fs.existsSync(metaPath), 10000, "pending second pull metadata");
    await sleep(1200);
    const killMs = t1 + 60000;
    const sid = "5566778899aabbcc";
    const rec = addonRecord({
      sid, key: "r1", id: 7201, name: "Pending Relic", quality: 3, rollAt: killMs + 2000, rollId: 9, winner: "Cara",
      players: [{ name: "Cara", cls: "priest", choice: "need", roll: 95 }],
    });
    appendInBlocks(general, addonGeneralBlock(addonTaggedLines(sid, 1, [rec])), 65536);
    const before = await waitLoot(
      raid,
      (d) => d.items.some((x) => x.name === "Pending Relic" && x.pull === null && x.source === "Pending Addon Boss B"),
      "addon loot before kill upload",
      15000,
    );
    assert.equal(before.items.length, 1);
    assert.equal(before.items[0].rollId, 9);
    assert.ok(fs.existsSync(metaPath), "kill upload is still pending");
    // Let the pending pull upload; the same item moves to pull 2 and clears source.
    denyPull2 = false;
    await waitPulls(raid, 2, 20000);
    const after = await waitLoot(raid, (d) => d.items.length === 1 && d.items[0].pull === 2 && d.items[0].source === null, "addon loot moved to pull 2", 15000);
    assert.equal(after.items[0].name, "Pending Relic");
    assert.equal(after.items[0].winner, "Cara");
    await sleep(1200);
    assert.equal((await getLoot(raid)).items.length, 1, "no duplicate after pull move");
  } finally {
    await h.stop();
    await proxy.close();
  }
}

async function scenarioAddonSavedVariablesAndCrossSourceDedupe() {
  console.log("scenario: addon SavedVariables upload/loot fallback and no duplicate with stored OneForAll loot");
  const g = makeGame("addon-sv");
  const env = { XDG_STATE_HOME: g.stateRoot };
  const t0 = Date.UTC(2026, 11, 22, 20, 0, 0);
  const killMs = t0 + 60000;
  const killSec = Math.floor(killMs / 1000);
  const ofaRollAt = (killSec + 2) * 1000;
  const log1 = path.join(g.logsDir, "WoWCombatLog-sv1.txt");
  fs.writeFileSync(log1, inventedLog({ zone: "Saved Addon Zone", mapId: 101, server: 7001, uid: 5001, boss: "Saved Addon Boss", startMs: t0, durationMs: 60000, success: 1, id: 1 }));
  const run1 = {
    t0: killSec - 60, ts: killSec, last: killSec + 200, kills: [{ name: "Saved Addon Boss", duration: 0 }],
    rolls: [{
      t: killSec + 2, id: 8101, name: "Cross Source Ring", quality: 3, winner: "Alice", rollID: 7,
      players: [
        { name: "Alice", cls: "MAGE", choice: "need", roll: 90 },
        { name: "Bob", cls: "WARRIOR", choice: "greed", roll: 42 },
      ],
    }],
  };
  writeOFA(g, [run1]);
  let r = await runOnce(["upload", log1, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const raid1 = reportFromOutput(r.stdout);
  let stored = await getLoot(raid1);
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].rollAt, ofaRollAt);

  // Addon SavedVariables record has the same roll id and item, 1 s later, and
  // one more player. Both sources present: canonical OneForAll identity stays.
  const sid1 = "66778899aabbccdd";
  const addonRec1 = addonRecord({
    sid: sid1, key: "r7", id: 8101, name: "Cross Source Ring", quality: 3, rollAt: ofaRollAt + 1000, rollId: 7, winner: "Alice",
    players: [
      { name: "Alice", cls: "mage", choice: "need", roll: 90 },
      { name: "Bob", cls: "warrior", choice: "greed", roll: 42 },
      { name: "Cara", cls: "priest", choice: "pass", roll: 0 },
    ],
  });
  writeAddonSV(g, [addonRec1]);
  r = await runOnce(["loot", g.logsDir, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /loot for /);
  stored = await getLoot(raid1);
  assert.equal(stored.items.length, 1, "no duplicate from addon plus OneForAll");
  assert.equal(stored.items[0].rollAt, ofaRollAt, "OneForAll identity preserved");
  assert.ok(stored.items[0].players.some((p) => p.name === "Cara"));
  assert.equal(stored.items[0].players.length, 3);

  // Previously stored OneForAll loot must also stay single when only the
  // addon SavedVariables data arrives later (OneForAll file removed).
  fs.rmSync(g.oneforall);
  const addonRec1b = addonRecord({
    sid: sid1, key: "r7", id: 8101, name: "Cross Source Ring", quality: 3, rollAt: ofaRollAt + 1000, rollId: 7, winner: "Alice",
    players: [
      { name: "Alice", cls: "mage", choice: "need", roll: 90 },
      { name: "Bob", cls: "warrior", choice: "greed", roll: 42 },
      { name: "Cara", cls: "priest", choice: "pass", roll: 0 },
      { name: "Dan", cls: "rogue", choice: "greed", roll: 33 },
    ],
  });
  writeAddonSV(g, [addonRec1b]);
  r = await runOnce(["loot", g.logsDir, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  stored = await getLoot(raid1);
  assert.equal(stored.items.length, 1, "stored OneForAll loot not doubled by addon-only file");
  assert.equal(stored.items[0].rollAt, ofaRollAt);
  assert.ok(stored.items[0].players.some((p) => p.name === "Dan"));

  // upload and loot read addon SavedVariables; the same roll id in a later
  // session is a different drop in a different report.
  const t2 = t0 + 3600000;
  const kill2 = Math.floor((t2 + 60000) / 1000);
  const log2 = path.join(g.logsDir, "WoWCombatLog-sv2.txt");
  fs.writeFileSync(log2, inventedLog({ zone: "Saved Addon Zone", mapId: 101, server: 7001, uid: 5002, boss: "Second Session Boss", startMs: t2, durationMs: 60000, success: 1, id: 2 }));
  const sid2 = "778899aabbccddee";
  const addonRec2 = addonRecord({
    sid: sid2, key: "r7", id: 8102, name: "Second Session Ring", quality: 4, rollAt: (kill2 + 2) * 1000, rollId: 7, winner: "Bob",
    players: [{ name: "Bob", cls: "warrior", choice: "need", roll: 77 }],
  });
  writeAddonSV(g, [addonRec2]);
  r = await runOnce(["upload", log2, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const raid2 = reportFromOutput(r.stdout);
  const loot2 = await waitLoot(raid2, (d) => d.items.some((x) => x.name === "Second Session Ring"), "upload addon saved variables loot", 12000);
  assert.equal(loot2.items.length, 1);
  assert.equal(loot2.items[0].pull, 1);
  assert.equal(loot2.items[0].rollId, 7);
  stored = await getLoot(raid1);
  assert.equal(stored.items.length, 1, "earlier session loot unchanged");

  r = await runOnce(["loot", g.logsDir, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /loot for .*: (up to date|sent) /);
}


async function scenarioAddonMapVisitMatching() {
  console.log("scenario: addon map/visit matching for back-to-back same-dungeon runs, another dungeon between and strays");
  const g = makeGame("addon-mapvisit");
  const env = { XDG_STATE_HOME: g.stateRoot };
  const t0 = Date.UTC(2026, 11, 23, 20, 0, 0);
  const sid = "8899aabbccddeeff";
  const mkLog = (label, mapId, uid, startMs) => {
    const file = path.join(g.logsDir, `WoWCombatLog-${label}.txt`);
    fs.writeFileSync(file, inventedLog({ zone: `Map ${mapId} Zone`, mapId, server: 7001, uid, boss: `Boss ${label}`, startMs, durationMs: 60000, success: 1, id: uid }));
    return file;
  };
  const log1 = mkLog("run1", 101, 5001, t0);
  const log2 = mkLog("run2", 101, 5002, t0 + 5 * 60000);
  const log3 = mkLog("other", 202, 7001, t0 + 10 * 60000);
  const log4 = mkLog("run4", 101, 5004, t0 + 15 * 60000);
  const killAt = (offsetMin) => t0 + offsetMin * 60000 + 60000;
  const rec = (key, id, name, mapId, visitId, offsetMin) => addonRecord({
    sid, key, id, name, quality: 3, rollAt: killAt(offsetMin) + 2000, rollId: Number(key.replace(/\D/g, "")) || 1,
    winner: "Alice", players: [{ name: "Alice", cls: "mage", choice: "need", roll: 80 }], mapId, visitId,
  });
  const rec1 = rec("r1", 9401, "Back To Back Run One", 101, 1, 0);
  const rec2 = rec("r2", 9402, "Back To Back Run Two", 101, 2, 5);
  const rec3 = rec("r3", 9403, "Different Dungeon Drop", 202, 3, 10);
  const rec4 = rec("r4", 9404, "Same Dungeon After Other", 101, 4, 15);
  const stray = addonRecord({
    sid, key: "r9", id: 9409, name: "Open World Stray", quality: 3, rollAt: t0 + 2 * 3600000, rollId: 9,
    winner: "Alice", players: [{ name: "Alice", cls: "mage", choice: "need", roll: 80 }], mapId: 101, visitId: 6,
  });
  const wrongMap = addonRecord({
    sid, key: "r8", id: 9408, name: "Other Map Between", quality: 3, rollAt: killAt(5) + 2000, rollId: 8,
    winner: "Alice", players: [{ name: "Alice", cls: "mage", choice: "need", roll: 80 }], mapId: 999, visitId: 2,
  });

  writeAddonSV(g, [rec1]);
  let r = await runOnce(["upload", log1, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const raid1 = reportFromOutput(r.stdout);
  let loot = await getLoot(raid1);
  assert.equal(loot.items.length, 1);
  assert.equal(loot.items[0].name, "Back To Back Run One");

  writeAddonSV(g, [rec1, wrongMap, stray, rec2]);
  r = await runOnce(["upload", log2, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const raid2 = reportFromOutput(r.stdout);
  loot = await getLoot(raid2);
  assert.equal(loot.items.length, 1, JSON.stringify(loot));
  assert.equal(loot.items[0].name, "Back To Back Run Two");
  // Re-checking earlier report with all records does not move strays or other-map loot there.
  r = await runOnce(["loot", g.logsDir, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal((await getLoot(raid1)).items.length, 1);
  assert.equal((await getLoot(raid2)).items.length, 1);

  writeAddonSV(g, [rec1, rec2, rec3, wrongMap, stray]);
  r = await runOnce(["upload", log3, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const raid3 = reportFromOutput(r.stdout);
  loot = await getLoot(raid3);
  assert.equal(loot.items.length, 1);
  assert.equal(loot.items[0].name, "Different Dungeon Drop");

  writeAddonSV(g, [rec1, rec2, rec3, rec4, wrongMap, stray]);
  r = await runOnce(["upload", log4, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const raid4 = reportFromOutput(r.stdout);
  loot = await getLoot(raid4);
  assert.equal(loot.items.length, 1, JSON.stringify(loot));
  assert.equal(loot.items[0].name, "Same Dungeon After Other");
  for (const raid of [raid1, raid2, raid3, raid4]) {
    const doc = await getLoot(raid);
    assert.ok(!doc.items.some((x) => x.name === "Open World Stray"), `${raid} has stray`);
    assert.ok(!doc.items.some((x) => x.name === "Other Map Between"), `${raid} has wrong-map item`);
  }
}

let presenceIpN = 1;
async function apiSessionsFresh() {
  const ip = `198.51.100.${(presenceIpN++ % 240) + 5}`;
  const res = await fetch(`${server.base}/api/sessions?fresh=${Date.now()}-${Math.random()}`, {
    headers: { "CF-Connecting-IP": ip },
  });
  assert.equal(res.status, 200);
  return res.json();
}

function presenceRecord({ sid, key, state, mapId, visitId, zone, at, encId = 0, encName = "", fightStart = 0, roster = [] }) {
  return [
    "P", sid, key, state, mapId, visitId, addonHex(zone || ""), at, encId,
    addonHex(encName || ""), fightStart,
    roster.map((p) => `${addonHex(p.name)}:${p.cls}`).join(";"),
  ].join("|");
}

function emitPresence(generalPath, sid, seq, rec) {
  appendInBlocks(generalPath, addonGeneralBlock(addonTaggedLines(sid, seq, [rec])), 65536);
}

function fmtLocalLogTs(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

async function waitPlaceholder(predicate, what, timeoutMs = 15000) {
  return waitFor(async () => {
    const page = await apiSessionsFresh();
    const found = page.placeholders.find(predicate);
    return found || null;
  }, timeoutMs, what, 200);
}

async function waitNoPlaceholder(id, what, timeoutMs = 15000) {
  return waitFor(async () => {
    const page = await apiSessionsFresh();
    return !page.placeholders.some((p) => p.presenceId === id);
  }, timeoutMs, what, 200);
}

async function scenarioPresenceDeadServerSilent() {
  console.log("scenario: presence failures never block or fail fight uploads");
  const g = makeGame("presence-dead");
  const sid = "deadbeefdeadbeef";
  emitPresence(path.join(g.logsDir, "General.log"), sid, 1, presenceRecord({
    sid, key: "p1", state: "w", mapId: 101, visitId: 1, zone: "Invented Stuck Keep",
    at: Date.now(), roster: [{ name: "Alice", cls: "warrior" }],
  }));
  let puts = 0;
  let presenceCalls = 0;
  const fake = await startFakeServer(async (info) => {
    if (info.url.includes("/api/presence/")) {
      presenceCalls++;
      return { status: 200, body: { ok: true }, delayMs: 5000 };
    }
    if (info.method === "PUT" && info.url.includes("/pulls/")) {
      puts++;
      return { status: 201, body: { ok: true, pull: puts, size: 1, etag: '"x"' } };
    }
    if (info.url.includes("/heartbeat")) return { status: 200, body: { ok: true } };
    return { status: 404, body: { error: "not found" } };
  });
  const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: fake.base });
  try {
    await h.raidId();
    const logPath = path.join(g.logsDir, "WoWCombatLog-deadpresence.txt");
    writeChunk(logPath, fixture("forever"), "w");
    await waitFor(() => puts >= 1, 5000, "upload while presence request is stuck");
    await waitFor(() => presenceCalls >= 1, 5000, "presence request attempted");
    writeChunk(logPath, foreverContinuation(2));
    const started = Date.now();
    await waitFor(() => puts >= 2, 5000, "second upload while presence is still slow");
    assert.ok(Date.now() - started < 3000, `fight upload delayed by presence: ${Date.now() - started} ms`);
    assert.ok(!/presence/i.test(h.stderr), `presence failures are silent: ${h.stderr}`);
    h.assertRunning();
  } finally {
    await h.stop();
    await fake.close();
  }
}

async function scenarioPresenceAddonLifecycle() {
  console.log("scenario: live presence placeholder from addon, fighting, upload transition, leave/re-enter, different dungeon and normal stop");
  const g = makeGame("presence-addon");
  const general = path.join(g.logsDir, "General.log");
  const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: server.base });
  const sid = "a1b2c3d4e5f60718";
  const roster = [{ name: "Alice Slayer", cls: "warrior" }, { name: "Bob", cls: "priest" }];
  const now = () => Date.now();
  try {
    const raid = await h.raidId();
    emitPresence(general, sid, 1, presenceRecord({
      sid, key: "p1", state: "w", mapId: 101, visitId: 1, zone: "Invented Dungeon",
      at: now(), roster,
    }));
    let ph = await waitPlaceholder((p) => p.zone === "Invented Dungeon" && p.state === "waiting", "waiting placeholder");
    assert.equal("link" in ph, false);
    assert.equal("raidId" in ph, false);
    assert.deepEqual(ph.roster.map((x) => x.name), ["Bob", "Alice Slayer"]);
    const presenceId = ph.presenceId;

    emitPresence(general, sid, 2, presenceRecord({
      sid, key: "p2", state: "f", mapId: 101, visitId: 1, zone: "Invented Dungeon",
      at: now(), encId: 55, encName: "Invented Boss", fightStart: now(), roster,
    }));
    ph = await waitPlaceholder((p) => p.presenceId === presenceId && p.state === "fighting", "fighting placeholder");
    assert.equal(ph.boss, "Invented Boss");
    assert.ok(ph.startedAt > 0);

    const logPath = path.join(g.logsDir, "WoWCombatLog-presence.txt");
    writeChunk(logPath, inventedLog({
      zone: "Invented Dungeon", mapId: 101, server: 7001, uid: 5001, boss: "Invented Boss",
      startMs: Date.now() - 60000, durationMs: 60000, success: 1, id: 1,
    }), "w");
    await waitPulls(raid, 1);
    await waitNoPlaceholder(presenceId, "placeholder removed on upload", 15000);
    let page = await apiSessionsFresh();
    let row = page.sessions.find((s) => s.raidId === raid);
    assert.ok(row, "report appears with upload");
    assert.equal(row.presence.state, "fighting");
    assert.equal(row.presence.boss, "Invented Boss");
    assert.equal(page.placeholders.filter((p) => p.presenceId === presenceId).length, 0);

    emitPresence(general, sid, 3, presenceRecord({
      sid, key: "p3", state: "n", mapId: 101, visitId: 1, zone: "Invented Dungeon",
      at: now(), roster,
    }));
    await waitFor(async () => {
      const pg = await apiSessionsFresh();
      const r = pg.sessions.find((s) => s.raidId === raid);
      return r && r.presence && r.presence.state === "waiting_next";
    }, 15000, "waiting next after wipe");
    page = await apiSessionsFresh();
    assert.equal(page.placeholders.filter((p) => p.presenceId === presenceId).length, 0, "still one row");

    emitPresence(general, sid, 4, presenceRecord({
      sid, key: "p4", state: "f", mapId: 101, visitId: 1, zone: "Invented Dungeon",
      at: now(), encId: 56, encName: "Second Boss", fightStart: now(), roster,
    }));
    await waitFor(async () => {
      const pg = await apiSessionsFresh();
      const r = pg.sessions.find((s) => s.raidId === raid);
      return r && r.presence && r.presence.boss === "Second Boss";
    }, 15000, "second boss attached to report row");
    page = await apiSessionsFresh();
    assert.equal(page.placeholders.filter((p) => p.presenceId === presenceId).length, 0, "no second placeholder");

    // Leave, re-enter the same dungeon (new visit), then a different dungeon straight after.
    emitPresence(general, sid, 5, presenceRecord({
      sid, key: "p5", state: "o", mapId: 0, visitId: 0, zone: "", at: now(),
    }));
    await waitNoPlaceholder(presenceId, "placeholder cleared on leaving");
    await waitFor(async () => {
      const pg = await apiSessionsFresh();
      const r = pg.sessions.find((s) => s.raidId === raid);
      return r && !r.presence;
    }, 10000, "report row presence cleared on leave");
    emitPresence(general, sid, 6, presenceRecord({
      sid, key: "p6", state: "w", mapId: 101, visitId: 2, zone: "Invented Dungeon",
      at: now(), roster,
    }));
    ph = await waitPlaceholder((p) => p.zone === "Invented Dungeon" && p.state === "waiting", "placeholder after re-enter");
    const secondVisitId = ph.presenceId;
    assert.notEqual(secondVisitId, presenceId, "new presence id for new visit");
    emitPresence(general, sid, 7, presenceRecord({
      sid, key: "p7", state: "o", mapId: 0, visitId: 0, zone: "", at: now(),
    }));
    await waitNoPlaceholder(secondVisitId, "re-enter placeholder left");
    emitPresence(general, sid, 8, presenceRecord({
      sid, key: "p8", state: "w", mapId: 202, visitId: 3, zone: "Invented Other Keep",
      at: now(), roster: [{ name: "Cara", cls: "mage" }],
    }));
    ph = await waitPlaceholder((p) => p.zone === "Invented Other Keep" && p.state === "waiting", "different dungeon placeholder");
    const otherPresenceId = ph.presenceId;
    assert.deepEqual(ph.roster.map((x) => x.name), ["Cara"]);
    writeChunk(logPath, inventedLog({
      zone: "Invented Other Keep", mapId: 202, server: 7001, uid: 9001, boss: "Other Boss",
      startMs: Date.now() - 30000, durationMs: 30000, success: 1, id: 2,
    }));
    const newRaid = await waitFor(() => {
      const m = [...h.stdout.matchAll(/\/r\/([0-9a-f]{32})/g)].map((x) => x[1]);
      return m.find((id) => id !== raid) || null;
    }, 15000, "new report for different dungeon");
    await waitPulls(newRaid, 1);
    await waitNoPlaceholder(otherPresenceId, "different dungeon placeholder becomes its report");
    page = await apiSessionsFresh();
    const newRow = page.sessions.find((s) => s.raidId === newRaid);
    assert.ok(newRow, "new different dungeon report appears");
    assert.equal(newRow.presence.state, "waiting", "attached waiting state after upload end");
    emitPresence(general, sid, 9, presenceRecord({
      sid, key: "p9", state: "f", mapId: 202, visitId: 3, zone: "Invented Other Keep",
      at: now(), encId: 57, encName: "Other Second", fightStart: now(), roster: [{ name: "Cara", cls: "mage" }],
    }));
    await waitFor(async () => {
      const pg = await apiSessionsFresh();
      const r = pg.sessions.find((s) => s.raidId === newRaid);
      return r && r.presence && r.presence.boss === "Other Second";
    }, 15000, "second fight on different dungeon report row");
    await h.stop();
    await waitFor(async () => {
      const pg = await apiSessionsFresh();
      const r = pg.sessions.find((s) => s.raidId === newRaid);
      return r && !r.presence;
    }, 5000, "normal stop clears attached presence immediately");
    page = await apiSessionsFresh();
    assert.ok(page.sessions.some((s) => s.raidId === newRaid), "report stays after stop");
    assert.equal(page.placeholders.filter((p) => p.zone === "Invented Other Keep").length, 0);
  } finally {
    await h.stop();
    try {
      const page = await apiSessionsFresh();
      for (const ph of page.placeholders) {
        if (["Invented Dungeon", "Invented Other Keep"].includes(ph.zone)) {
          await fetch(`${server.base}/api/presence/${ph.presenceId}`, {
            method: "DELETE",
            headers: { "CF-Connecting-IP": `198.51.100.${(presenceIpN++ % 240) + 5}`, "X-Edit-Key": h.key() },
          }).catch(() => {});
        }
      }
    } catch {}
  }
}

async function scenarioPresenceTwoPlayersFallbackStaleAndKilled() {
  console.log("scenario: two players streaming, no-addon ZONE_CHANGE fallback, stale pre-start presence and helper killed");
  // Two players streaming at once.
  const g1 = makeGame("presence-two-a");
  const g2 = makeGame("presence-two-b");
  const h1 = startHelper({ logsDir: g1.logsDir, stateRoot: g1.stateRoot, url: server.base });
  const h2 = startHelper({ logsDir: g2.logsDir, stateRoot: g2.stateRoot, url: server.base });
  const sid1 = "1111222233334444";
  const sid2 = "5555666677778888";
  try {
    await h1.raidId();
    await h2.raidId();
    emitPresence(path.join(g1.logsDir, "General.log"), sid1, 1, presenceRecord({
      sid: sid1, key: "p1", state: "w", mapId: 301, visitId: 1, zone: "Two Players A",
      at: Date.now(), roster: [{ name: "Alpha", cls: "warrior" }],
    }));
    emitPresence(path.join(g2.logsDir, "General.log"), sid2, 1, presenceRecord({
      sid: sid2, key: "p1", state: "w", mapId: 302, visitId: 1, zone: "Two Players B",
      at: Date.now(), roster: [{ name: "Bravo", cls: "mage" }],
    }));
    await waitPlaceholder((p) => p.zone === "Two Players A", "player A placeholder");
    await waitPlaceholder((p) => p.zone === "Two Players B", "player B placeholder");
    const page = await apiSessionsFresh();
    const both = page.placeholders.filter((p) => p.zone.startsWith("Two Players"));
    assert.equal(both.length, 2, "two simultaneous placeholders");
  } finally {
    await h1.stop();
    await h2.stop();
  }

  // No addon: fallback ZONE_CHANGE inside/outside and an unusable empty name.
  const gf = makeGame("presence-fallback");
  const hf = startHelper({ logsDir: gf.logsDir, stateRoot: gf.stateRoot, url: server.base });
  const fbLog = path.join(gf.logsDir, "WoWCombatLog-fallback.txt");
  try {
    await hf.raidId();
    writeChunk(fbLog, `${fmtLocalLogTs(Date.now())}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n${fmtLocalLogTs(Date.now())}  ZONE_CHANGE,301,"Invented Fallback",1\n`, "w");
    let ph = await waitPlaceholder((p) => p.zone === "Invented Fallback", "fallback placeholder");
    assert.equal(ph.state, "waiting");
    assert.equal(ph.boss, "");
    writeChunk(fbLog, `${fmtLocalLogTs(Date.now())}  ZONE_CHANGE,0,"Outside",0\n`);
    await waitNoPlaceholder(ph.presenceId, "fallback outside clears", 15000);
    writeChunk(fbLog, `${fmtLocalLogTs(Date.now())}  ZONE_CHANGE,302,"",1\n`);
    ph = await waitPlaceholder((p) => p.mapId === 302, "fallback empty name placeholder");
    assert.equal(ph.zone, "");
    assert.equal(ph.state, "waiting");
    writeChunk(fbLog, `${fmtLocalLogTs(Date.now())}  ZONE_CHANGE,0,"Outside",0\n`);
    await hf.stop();
  } finally {
    await hf.stop();
  }

  // Point 4: newest inside message under 4h accepted when logs show sign of life;
  // older than 4h is ignored; without sign of life it stays hidden until growth.
  const gs = makeGame("presence-stale");
  const gsGeneral = path.join(gs.logsDir, "General.log");
  const tooOldAt = Date.now() - 5 * 60 * 60 * 1000;
  const oldSid = "99990000aaaa2222";
  emitPresence(gsGeneral, oldSid, 1, presenceRecord({
    sid: oldSid, key: "p1", state: "w", mapId: 401, visitId: 1, zone: "Too Old Dungeon",
    at: tooOldAt, roster: [{ name: "Old", cls: "warrior" }],
  }));
  const hs = startHelper({ logsDir: gs.logsDir, stateRoot: gs.stateRoot, url: server.base });
  try {
    await hs.raidId();
    await sleep(2500);
    const page = await apiSessionsFresh();
    assert.ok(!page.placeholders.some((p) => p.zone === "Too Old Dungeon"), "older than 4h ignored");
  } finally {
    await hs.stop();
  }
  const gz = makeGame("presence-zoned-earlier");
  const gzGeneral = path.join(gz.logsDir, "General.log");
  const earlierSid = "8888777766665555";
  emitPresence(gzGeneral, earlierSid, 1, presenceRecord({
    sid: earlierSid, key: "p1", state: "w", mapId: 401, visitId: 2, zone: "Zoned Earlier",
    at: Date.now() - 45 * 60 * 1000, roster: [{ name: "Recent", cls: "priest" }],
  }));
  const hz = startHelper({ logsDir: gz.logsDir, stateRoot: gz.stateRoot, url: server.base });
  try {
    await hz.raidId();
    const ph = await waitPlaceholder((p) => p.zone === "Zoned Earlier", "under-4h inside accepted with sign of life");
    assert.equal(ph.state, "waiting");
  } finally {
    await hz.stop();
  }
  // No sign of life: the same old inside message is hidden; a log growth revives it.
  const gl = makeGame("presence-life");
  const glGeneral = path.join(gl.logsDir, "General.log");
  const lifeSid = "7777666655554444";
  emitPresence(glGeneral, lifeSid, 1, presenceRecord({
    sid: lifeSid, key: "p1", state: "w", mapId: 402, visitId: 1, zone: "Earlier Zoned",
    at: Date.now() - 30 * 60 * 1000, roster: [{ name: "Life", cls: "rogue" }],
  }));
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(glGeneral, hourAgo, hourAgo);
  const hl = startHelper({ logsDir: gl.logsDir, stateRoot: gl.stateRoot, url: server.base });
  try {
    await hl.raidId();
    await sleep(2500);
    let page = await apiSessionsFresh();
    assert.ok(!page.placeholders.some((p) => p.zone === "Earlier Zoned"), "hidden while logs have no sign of life");
    // Growing General.log is the sign of life; last known inside state comes back.
    writeChunk(glGeneral, "\n");
    const ph = await waitPlaceholder((p) => p.zone === "Earlier Zoned", "revived after General.log growth");
    assert.equal(ph.state, "waiting");
  } finally {
    await hl.stop();
  }

  // Helper killed: no clean stop, so the placeholder is left for timestamp expiry.
  const gk = makeGame("presence-killed");
  const hk = startHelper({ logsDir: gk.logsDir, stateRoot: gk.stateRoot, url: server.base });
  try {
    await hk.raidId();
    emitPresence(path.join(gk.logsDir, "General.log"), "aaaabbbbccccdddd", 1, presenceRecord({
      sid: "aaaabbbbccccdddd", key: "p1", state: "w", mapId: 501, visitId: 1, zone: "Killed Helper Keep",
      at: Date.now(), roster: [],
    }));
    const ph = await waitPlaceholder((p) => p.zone === "Killed Helper Keep", "placeholder before kill");
    try { process.kill(-hk.child.pid, "SIGKILL"); } catch {}
    await hk.waitExit(5000);
    await sleep(500);
    const page = await apiSessionsFresh();
    const still = page.placeholders.find((p) => p.zone === "Killed Helper Keep");
    assert.ok(still, "killed helper sent no clear; expiry owns removal");
    // Clean up through the API so later scenarios are not capped.
    const key = hk.key();
    const del = await fetch(`${server.base}/api/presence/${still.presenceId}`, {
      method: "DELETE",
      headers: { "CF-Connecting-IP": `198.51.100.${(presenceIpN++ % 240) + 5}`, "X-Edit-Key": key },
    });
    assert.equal(del.status, 200);
  } finally {
    await hk.stop();
  }
}


async function scenarioPresenceUnicodeRoundTrip() {
  console.log("scenario: accents, Cyrillic, Korean and Chinese survive General.log to /api/sessions");
  const g = makeGame("presence-unicode");
  const general = path.join(g.logsDir, "General.log");
  const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: server.base });
  const sid = "cafebabe01234567";
  const zone = "Élan Зачарованный 魔法森林 달빛 동굴";
  const boss = "Boss Élan Иван 김철 张三";
  const roster = [
    { name: "Élara", cls: "mage" },
    { name: "Иван", cls: "warrior" },
    { name: "김철", cls: "priest" },
    { name: "张三", cls: "rogue" },
  ];
  try {
    await h.raidId();
    emitPresence(general, sid, 1, presenceRecord({
      sid, key: "p1", state: "f", mapId: 51, visitId: 1, zone,
      at: Date.now(), encId: 9, encName: boss, fightStart: Date.now(), roster,
    }));
    const ph = await waitPlaceholder((p) => p.zone === zone, "unicode placeholder");
    assert.equal(ph.boss, boss);
    const got = Object.fromEntries(ph.roster.map((x) => [x.name, x.class]));
    for (const m of roster) assert.equal(got[m.name], m.cls, `roster ${m.name}`);
  } finally {
    await h.stop();
  }
}

async function scenarioPresenceOldZoneChange() {
  console.log("scenario: no addon old ZONE_CHANGE inside under 4h needs log growth then revives");
  const g = makeGame("presence-old-zone");
  const logPath = path.join(g.logsDir, "WoWCombatLog-oldzone.txt");
  const oldTs = fmtLocalLogTs(Date.now() - 45 * 60 * 1000);
  writeChunk(logPath, `${oldTs}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n${oldTs}  ZONE_CHANGE,777,"Old Zoned Keep",1\n`, "w");
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(logPath, hourAgo, hourAgo);
  const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: server.base });
  try {
    await h.raidId();
    await sleep(2500);
    let page = await apiSessionsFresh();
    assert.ok(!page.placeholders.some((p) => p.zone === "Old Zoned Keep"), "old ZONE_CHANGE hidden without sign of life");
    writeChunk(logPath, `${fmtLocalLogTs(Date.now())}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n`);
    const ph = await waitPlaceholder((p) => p.zone === "Old Zoned Keep", "old ZONE_CHANGE revived after log growth");
    assert.equal(ph.state, "waiting");
    assert.equal(ph.mapId, 777);
  } finally {
    await h.stop();
  }
}

async function scenarioPresenceRetryPolicy() {
  console.log("scenario: presence HTTP status, backoff request counts, Retry-After, 400/403 and failed delete retry");
  // 503 outage: requests at ~0, +5, +15 seconds; not one per loop.
  const g1 = makeGame("presence-retry-503");
  const general1 = path.join(g1.logsDir, "General.log");
  emitPresence(general1, "111122223333aaaa", 1, presenceRecord({
    sid: "111122223333aaaa", key: "p1", state: "w", mapId: 101, visitId: 1, zone: "Outage Keep",
    at: Date.now(), roster: [{ name: "Alice", cls: "warrior" }],
  }));
  const req503 = [];
  const fake503 = await startFakeServer(async (info) => {
    if (info.url.includes("/api/presence/")) {
      req503.push(Date.now());
      return { status: 503, body: { error: "down" } };
    }
    return { status: 200, body: { ok: true } };
  });
  const h1 = startHelper({ logsDir: g1.logsDir, stateRoot: g1.stateRoot, url: fake503.base });
  try {
    await waitFor(() => req503.length >= 1, 5000, "first 503 request");
    const t0 = req503[0];
    await waitFor(() => req503.length >= 3, 18000, "third request after 5s and 10s backoff");
    await sleep(1700);
    assert.equal(req503.length, 3, `request count during 503 outage: ${req503.length} at ${req503.map((t) => t - t0).join(",")}`);
    assert.ok(req503[1] - req503[0] >= 4500, `first backoff ${req503[1] - req503[0]}ms`);
    assert.ok(req503[2] - req503[1] >= 9500, `second backoff ${req503[2] - req503[1]}ms`);
    console.log(`  presence 503 request offsets(ms): ${req503.map((t) => t - t0).join(",")} count=${req503.length}`);
    h1.assertRunning();
  } finally {
    await h1.stop();
    await fake503.close();
  }

  // 429 uses Retry-After (8 s > first backoff 5 s).
  const g2 = makeGame("presence-retry-429");
  const general2 = path.join(g2.logsDir, "General.log");
  emitPresence(general2, "222233334444bbbb", 1, presenceRecord({
    sid: "222233334444bbbb", key: "p1", state: "w", mapId: 101, visitId: 1, zone: "Busy Keep",
    at: Date.now(), roster: [],
  }));
  const req429 = [];
  const fake429 = await startFakeServer(async (info) => {
    if (info.url.includes("/api/presence/")) {
      req429.push(Date.now());
      return { status: 429, body: { error: "slow" }, headers: { "Retry-After": "8" } };
    }
    return { status: 200, body: { ok: true } };
  });
  const h2 = startHelper({ logsDir: g2.logsDir, stateRoot: g2.stateRoot, url: fake429.base });
  try {
    await waitFor(() => req429.length >= 1, 5000, "first 429 request");
    await sleep(6500);
    assert.equal(req429.length, 1, "429 waited for Retry-After instead of 5s backoff");
    await waitFor(() => req429.length >= 2, 5000, "second 429 request after Retry-After");
    assert.ok(req429[1] - req429[0] >= 7500, `Retry-After gap ${req429[1] - req429[0]}ms`);
    console.log(`  presence 429 Retry-After offsets(ms): ${req429.map((t) => t - req429[0]).join(",")}`);
  } finally {
    await h2.stop();
    await fake429.close();
  }

  // 400 and 403 stop until visible state changes, then try once; delete 503 backs off.
  const g3 = makeGame("presence-retry-403");
  const general3 = path.join(g3.logsDir, "General.log");
  const sid3 = "333344445555cccc";
  emitPresence(general3, sid3, 1, presenceRecord({
    sid: sid3, key: "p1", state: "w", mapId: 101, visitId: 1, zone: "Blocked Keep",
    at: Date.now(), roster: [],
  }));
  const putStatuses = [400, 403, 200];
  const deleteStatuses = [503, 200];
  const putReqs = [];
  const delReqs = [];
  const fake3 = await startFakeServer(async (info) => {
    if (info.url.includes("/api/presence/")) {
      if (info.method === "DELETE") {
        delReqs.push({ at: Date.now(), body: info.body.toString("utf8") });
        const st = deleteStatuses.length > 0 ? deleteStatuses.shift() : 200;
        return { status: st, body: { ok: st === 200, cleared: st === 200 } };
      }
      const st = putStatuses.length > 0 ? putStatuses.shift() : 200;
      putReqs.push({ at: Date.now(), body: JSON.parse(info.body.toString("utf8")), status: st });
      return { status: st, body: st === 200 ? { ok: true } : { error: "rejected" } };
    }
    return { status: 200, body: { ok: true } };
  });
  const h3 = startHelper({ logsDir: g3.logsDir, stateRoot: g3.stateRoot, url: fake3.base });
  try {
    await waitFor(() => putReqs.length >= 1, 5000, "first 400 request");
    assert.equal(putReqs[0].status, 400);
    assert.equal(putReqs[0].body.state, "waiting");
    await sleep(2000);
    assert.equal(putReqs.length, 1, "400 stopped retries until state change");
    emitPresence(general3, sid3, 2, presenceRecord({
      sid: sid3, key: "p2", state: "n", mapId: 101, visitId: 1, zone: "Blocked Keep",
      at: Date.now(), roster: [],
    }));
    await waitFor(() => putReqs.length >= 2, 5000, "retry once after state change");
    assert.equal(putReqs[1].status, 403);
    assert.equal(putReqs[1].body.state, "waiting_next");
    await sleep(2000);
    assert.equal(putReqs.length, 2, "403 stopped retries until next state change");
    emitPresence(general3, sid3, 3, presenceRecord({
      sid: sid3, key: "p3", state: "f", mapId: 101, visitId: 1, zone: "Blocked Keep",
      at: Date.now(), encId: 3, encName: "Blocked Boss", fightStart: Date.now(), roster: [],
    }));
    await waitFor(() => putReqs.length >= 3, 5000, "retry once after next state change");
    assert.equal(putReqs[2].status, 200);
    assert.equal(putReqs[2].body.state, "fighting");
    await sleep(1500);
    assert.equal(putReqs.length, 3, "200 recorded as sent");
    emitPresence(general3, sid3, 4, presenceRecord({
      sid: sid3, key: "p4", state: "o", mapId: 0, visitId: 0, zone: "", at: Date.now(),
    }));
    await waitFor(() => delReqs.length >= 1, 5000, "first delete request");
    await sleep(2000);
    assert.equal(delReqs.length, 1, "failed delete not retried immediately");
    await waitFor(() => delReqs.length >= 2, 6000, "delete retried after 5s backoff");
    assert.ok(delReqs[1].at - delReqs[0].at >= 4500, `delete backoff ${delReqs[1].at - delReqs[0].at}ms`);
    console.log(`  presence 400/403 PUT count=${putReqs.length}, DELETE count=${delReqs.length}, delete offsets(ms)=${delReqs.map((r) => r.at - delReqs[0].at).join(",")}`);
  } finally {
    await h3.stop();
    await fake3.close();
  }
}

async function scenarioReportLiveStopsAfterLeavingInstance() {
  console.log("scenario: report live heartbeat stops when the helper knows the player left, even while logs grow open-world");
  const g = makeGame("presence-report-live");
  const logPath = path.join(g.logsDir, "WoWCombatLog-live.txt");
  const general = path.join(g.logsDir, "General.log");
  const sid = "aaaabbbbccccdddd";
  const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: server.base });
  try {
    const raid = await h.raidId();
    emitPresence(general, sid, 1, presenceRecord({
      sid, key: "p1", state: "w", mapId: 101, visitId: 1, zone: "Live Stop Keep",
      at: Date.now(), roster: [{ name: "Alice", cls: "warrior" }],
    }));
    await waitPlaceholder((p) => p.zone === "Live Stop Keep", "inside placeholder before pull");
    writeChunk(logPath, inventedLog({
      zone: "Live Stop Keep", mapId: 101, server: 7001, uid: 5001, boss: "Live Stop Boss",
      startMs: Date.now() - 60000, durationMs: 60000, success: 1, id: 1,
    }), "w");
    await waitPulls(raid, 1);
    await waitFor(async () => {
      const page = await apiSessionsFresh();
      const row = page.sessions.find((s) => s.raidId === raid);
      return row && row.live === true;
    }, 12000, "report live while inside with growing log");
    // Leave the instance via addon P outside; keep writing open-world combat log.
    emitPresence(general, sid, 2, presenceRecord({
      sid, key: "p2", state: "o", mapId: 0, visitId: 0, zone: "", at: Date.now(),
    }));
    writeChunk(logPath, `${fmtLocalLogTs(Date.now())}  ZONE_CHANGE,0,"Outside",0\n`);
    const leftAt = Date.now();
    await waitFor(async () => {
      const page = await apiSessionsFresh();
      const row = page.sessions.find((s) => s.raidId === raid);
      return row && row.live === false && !row.presence;
    }, 8000, "report not live after leaving");
    const stoppedIn = Date.now() - leftAt;
    assert.ok(stoppedIn < 5000, `report live did not stop promptly: ${stoppedIn} ms`);
    // Grow the combat log again in the open world; it must stay non-live.
    for (let i = 0; i < 3; i++) {
      writeChunk(logPath, `${fmtLocalLogTs(Date.now())}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n`);
      await sleep(700);
    }
    const page = await apiSessionsFresh();
    const row = page.sessions.find((s) => s.raidId === raid);
    assert.equal(row.live, false, "open-world log growth does not keep old report live");
    assert.equal(page.placeholders.some((p) => p.zone === "Live Stop Keep"), false);
  } finally {
    await h.stop();
  }

  // A helper without any presence information keeps the old heartbeat rule.
  const g2 = makeGame("presence-no-info");
  const log2 = path.join(g2.logsDir, "WoWCombatLog-noinfo.txt");
  const h2 = startHelper({ logsDir: g2.logsDir, stateRoot: g2.stateRoot, url: server.base });
  try {
    const raid2 = await h2.raidId();
    const noZone = inventedLog({
      zone: "No Info Zone", mapId: 101, server: 7002, uid: 5002, boss: "No Info Boss",
      startMs: Date.now() - 60000, durationMs: 60000, success: 1, id: 1,
    }).toString("utf8").split("\n").filter((line) => !line.includes("ZONE_CHANGE")).join("\n");
    writeChunk(log2, noZone, "w");
    await waitPulls(raid2, 1);
    writeChunk(log2, `${fmtLocalLogTs(Date.now())}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n`);
    await waitFor(async () => {
      const page = await apiSessionsFresh();
      const row = page.sessions.find((s) => s.raidId === raid2);
      return row && row.live === true;
    }, 12000, "old heartbeat behavior without presence information");
    assert.equal((await apiSessionsFresh()).placeholders.some((p) => p.zone === "No Info Zone"), false);
  } finally {
    await h2.stop();
  }
}

function overlapLogLines({ zone = "Overlap Zone", mapId = 301, server = 8001, uid = 9001, t0, nested = false }) {
  const ts = (sec) => fmtLogTs(t0 + sec * 1000);
  const aGuid = `Creature-0-${server}-${mapId}-${uid}-990001-0000A0B001`;
  const bGuid = `Creature-0-${server}-${mapId}-${uid}-990001-0000A0B002`;
  const bossA = "Overlap Alpha";
  const bossB = "Overlap Beta";
  const hit = (sec, guid, boss) => `${ts(sec)}  SWING_DAMAGE,${guid},"${boss}",0xa48,0x80,Player-1,"Rowan",0x511,0x80000000,1,2,3`;
  const hitB = (sec, guid, boss) => `${ts(sec)}  SPELL_DAMAGE,Player-2,"Mira",0x511,0x80000000,${guid},"${boss}",0xa48,0x80,1,"Probe",0x1,1,2,3`;
  const lines = [
    `${ts(0)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${ts(0)}  ZONE_CHANGE,${mapId},"${zone}",1`,
    `${ts(1)}  ENCOUNTER_START,101,"${bossA}",1,5,${mapId}`,
    hit(2, aGuid, bossA),
    `${ts(3)}  ENCOUNTER_START,102,"${bossB}",1,5,${mapId}`,
    hitB(4, bGuid, bossB),
  ];
  if (nested) {
    lines.push(`${ts(5)}  ENCOUNTER_END,102,"${bossB}",1,5,1,2000`);
    lines.push(hit(6, aGuid, bossA));
    lines.push(`${ts(7)}  ENCOUNTER_END,101,"${bossA}",1,5,1,6000`);
  } else {
    lines.push(`${ts(5)}  ENCOUNTER_END,101,"${bossA}",1,5,1,4000`);
    lines.push(hitB(6, bGuid, bossB));
    lines.push(`${ts(7)}  ENCOUNTER_END,102,"${bossB}",1,5,1,4000`);
  }
  const bStartIdx = lines.findIndex((l) => l.includes("ENCOUNTER_START,102"));
  const aEndIdx = lines.findIndex((l) => l.includes("ENCOUNTER_END,101"));
  const bEndIdx = lines.findIndex((l) => l.includes("ENCOUNTER_END,102"));
  const offsetAtLine = (idx) => Buffer.byteLength(lines.slice(0, idx).join("\n") + "\n", "utf8");
  return { lines, bStartIdx, aEndIdx, bEndIdx, offsetAtLine: offsetAtLine(bStartIdx) };
}

function overlapLineOffset(lines, idx) {
  return Buffer.byteLength(lines.slice(0, idx).join("\n") + "\n", "utf8");
}

async function overlapNestedRestartCase(sig) {
  const t0 = Date.UTC(2026, 10, 18, 20, 0, 0);
  const nested = overlapLogLines({ zone: "Nested Restart", t0, nested: true });
  const s = newScenario(`overlap-nested-${sig}`);
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const aStart = nested.lines.findIndex((l) => l.includes("ENCOUNTER_START,101"));
  const bEnd = nested.lines.findIndex((l) => l.includes("ENCOUNTER_END,102"));
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base });
  let raid;
  try {
    raid = await h1.raidId();
    writeChunk(logPath, nested.lines.slice(0, bEnd + 1).join("\n") + "\n", "w");
    const pulls1 = await waitPulls(raid, 1);
    assert.deepEqual(pulls1.map((p) => [p.pull, p.boss]), [[1, "Overlap Beta"]], `${sig} first B pull`);
    await waitFor(() => {
      const m = /^log_offset=(\d+)$/m.exec(h1.stateText());
      return m && Number(m[1]) === overlapLineOffset(nested.lines, aStart);
    }, 6000, `${sig} state committed at A START offset`);
    h1.signal(sig);
    const exited = await h1.waitExit(5000);
    assert.equal(exited.timeout, undefined, `${sig} helper stopped promptly`);
  } finally {
    await h1.stop();
  }
  writeChunk(logPath, nested.lines.slice(bEnd + 1).join("\n") + "\n");
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: server.base, args: ["--resume"] });
  try {
    assert.equal(await h2.raidId(), raid, `${sig} resume same raid`);
    const pulls2 = await waitPulls(raid, 2);
    assert.deepEqual(pulls2.map((p) => [p.pull, p.boss, p.durationMs]), [
      [1, "Overlap Beta", 2000],
      [2, "Overlap Alpha", 6000],
    ], `${sig} nested restart keeps numbers and no B duplicate`);
    await sleep(1200);
    assert.equal((await listPulls(raid)).length, 2, `${sig} no duplicate after restart`);
  } finally {
    await h2.stop();
  }
}

async function scenarioOverlapRestartNoDuplicates() {
  console.log("scenario: overlap restart skips finished cuts for nested, leftover and pending cases");
  await overlapNestedRestartCase("SIGTERM");
  await overlapNestedRestartCase("SIGKILL");

  const t0 = Date.UTC(2026, 10, 19, 20, 0, 0);
  const ts = (sec) => fmtLogTs(t0 + sec * 1000);
  const guid = "Creature-0-8101-301-9101-990001-0000A0B001";
  const leftoverLines = [
    `${ts(0)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${ts(0)}  ZONE_CHANGE,301,"Leftover Zone",1`,
    `${ts(1)}  ENCOUNTER_START,201,"Leftover Boss",1,5,301`,
    `${ts(2)}  SWING_DAMAGE,${guid},"Leftover Boss",0xa48,0x80,Player-1,"Rowan",0x511,0x80000000,1,2,3`,
    `${ts(60)}  ENCOUNTER_START,202,"Finished One",1,5,301`,
    `${ts(70)}  SWING_DAMAGE,${guid},"Finished One",0xa48,0x80,Player-1,"Rowan",0x511,0x80000000,1,2,3`,
    `${ts(90)}  ENCOUNTER_END,202,"Finished One",1,5,1,30000`,
    `${ts(120)}  ENCOUNTER_START,203,"Finished Two",1,5,301`,
    `${ts(130)}  SWING_DAMAGE,${guid},"Finished Two",0xa48,0x80,Player-1,"Rowan",0x511,0x80000000,1,2,3`,
    `${ts(150)}  ENCOUNTER_END,203,"Finished Two",1,5,1,30000`,
    `${ts(21 * 60)}  ENCOUNTER_START,204,"After Stale",1,5,301`,
    `${ts(21 * 60 + 10)}  SWING_DAMAGE,${guid},"After Stale",0xa48,0x80,Player-1,"Rowan",0x511,0x80000000,1,2,3`,
    `${ts(21 * 60 + 30)}  ENCOUNTER_END,204,"After Stale",1,5,1,30000`,
  ];
  const sl = newScenario("overlap-leftover-restart");
  const slLog = path.join(sl.logsDir, "WoWCombatLog-1.txt");
  const lh1 = startHelper({ logsDir: sl.logsDir, stateRoot: sl.stateRoot, url: server.base });
  let lraid;
  try {
    lraid = await lh1.raidId();
    writeChunk(slLog, leftoverLines.slice(0, 10).join("\n") + "\n", "w");
    const pulls1 = await waitPulls(lraid, 2);
    assert.deepEqual(pulls1.map((p) => [p.pull, p.boss]), [[1, "Finished One"], [2, "Finished Two"]]);
    await waitFor(() => {
      const m = /^log_offset=(\d+)$/m.exec(lh1.stateText());
      return m && Number(m[1]) === overlapLineOffset(leftoverLines, 2);
    }, 6000, "leftover restart offset at leftover START");
    lh1.signal("SIGTERM");
    assert.equal((await lh1.waitExit(5000)).timeout, undefined, "leftover helper stopped");
  } finally {
    await lh1.stop();
  }
  writeChunk(slLog, leftoverLines.slice(10).join("\n") + "\n");
  const lh2 = startHelper({ logsDir: sl.logsDir, stateRoot: sl.stateRoot, url: server.base, args: ["--resume"] });
  try {
    assert.equal(await lh2.raidId(), lraid, "leftover resume same raid");
    const pulls2 = await waitFor(async () => {
      const p = await listPulls(lraid);
      return p.length >= 3 ? p : null;
    }, 10000, "leftover restart pulls");
    assert.deepEqual(pulls2.map((p) => [p.pull, p.boss]), [
      [1, "Finished One"],
      [2, "Finished Two"],
      [4, "After Stale"],
    ], "leftover restart skips finished pulls and does not shift numbers");
    await sleep(1200);
    assert.equal((await listPulls(lraid)).length, 3, "leftover restart has no duplicates");
  } finally {
    await lh2.stop();
  }

  // Restart while the first completed pull is still queued in pending/.
  const pend = overlapLogLines({ zone: "Pending Restart", t0: Date.UTC(2026, 10, 20, 20, 0, 0), nested: true });
  const sp = newScenario("overlap-pending-restart");
  const spLog = path.join(sp.logsDir, "WoWCombatLog-1.txt");
  const oldServer = server;
  let restored = false;
  let ph1;
  let ph2;
  try {
    const pStart = pend.lines.findIndex((l) => l.includes("ENCOUNTER_START,101"));
    const pBEnd = pend.lines.findIndex((l) => l.includes("ENCOUNTER_END,102"));
    ph1 = startHelper({ logsDir: sp.logsDir, stateRoot: sp.stateRoot, url: oldServer.base });
    const praid = await ph1.raidId();
    await oldServer.stop();
    writeChunk(spLog, pend.lines.slice(0, pBEnd + 1).join("\n") + "\n", "w");
    const pendingPath = path.join(ph1.stateDir, "pending", praid, "1.txt.gz");
    await waitFor(() => fs.existsSync(pendingPath), 8000, "overlap pending pull 1");
    await waitFor(() => {
      const m = /^log_offset=(\d+)$/m.exec(ph1.stateText());
      return m && Number(m[1]) === overlapLineOffset(pend.lines, pStart);
    }, 6000, "pending restart state offset");
    ph1.signal("SIGKILL");
    assert.equal((await ph1.waitExit(5000)).timeout, undefined, "pending helper killed");
    server = await spawnWrangler(oldServer.port, oldServer.persistDir);
    restored = true;
    writeChunk(spLog, pend.lines.slice(pBEnd + 1).join("\n") + "\n");
    ph2 = startHelper({ logsDir: sp.logsDir, stateRoot: sp.stateRoot, url: server.base, args: ["--resume"] });
    assert.equal(await ph2.raidId(), praid, "pending resume same raid");
    const ppulls = await waitPulls(praid, 2, 20000);
    assert.deepEqual(ppulls.map((p) => [p.pull, p.boss]), [[1, "Overlap Beta"], [2, "Overlap Alpha"]], "pending restart uploads B once then A once");
    await sleep(1200);
    assert.equal((await listPulls(praid)).length, 2, "pending restart no duplicate pull");
  } finally {
    if (ph2) await ph2.stop();
    if (ph1) await ph1.stop();
    if (!restored) server = await spawnWrangler(oldServer.port, oldServer.persistDir);
  }
}

async function scenarioOverlapEncounters() {
  console.log("scenario: overlapping encounters upload separately in stream and upload, including resume between ENDs");
  const t0 = Date.UTC(2026, 10, 17, 20, 0, 0);

  // Upload nested overlap: B ends first, so end order is Beta pull 1 then Alpha pull 2.
  const su = newScenario("overlap-upload");
  const uploadState = path.join(su.root, "upload state");
  fs.mkdirSync(uploadState);
  const nested = overlapLogLines({ zone: "Overlap Upload", t0, nested: true });
  const uploadPath = path.join(su.root, "nested.txt");
  fs.writeFileSync(uploadPath, nested.lines.join("\n") + "\n");
  const ru = await runOnce(["upload", uploadPath, "--url", server.base], { envExtra: { XDG_STATE_HOME: uploadState } });
  assert.equal(ru.code, 0, `overlap upload exit=${ru.code}: ${ru.stderr}`);
  const uploadLinks = uniqueLinks(ru.stdout);
  assert.equal(uploadLinks.length, 1, "one report for overlapping upload");
  const uploadRaid = uploadLinks[0].split("/r/")[1];
  const uploadPulls = await waitPulls(uploadRaid, 2);
  assert.deepEqual(uploadPulls.map((p) => [p.pull, p.boss, p.durationMs]), [
    [1, "Overlap Beta", 2000],
    [2, "Overlap Alpha", 6000],
  ], "upload nested end-order pulls");
  const up1 = (await getRawPull(uploadRaid, 1)).raw.toString("utf8");
  const up2 = (await getRawPull(uploadRaid, 2)).raw.toString("utf8");
  assert.ok(up1.includes("ENCOUNTER_START,102") && up1.includes("ENCOUNTER_END,102"));
  assert.ok(!up1.includes("ENCOUNTER_START,101") && !up1.includes("ENCOUNTER_END,101"));
  assert.ok(up2.includes("ENCOUNTER_START,101") && up2.includes("ENCOUNTER_END,101"));
  assert.ok(!up2.includes("ENCOUNTER_START,102") && !up2.includes("ENCOUNTER_END,102"));

  // Stream sequential overlap, restart after A ends before B ends with --resume.
  const ss = newScenario("overlap-stream");
  const seq = overlapLogLines({ zone: "Overlap Stream", t0, nested: false });
  const logPath = path.join(ss.logsDir, "WoWCombatLog-1.txt");
  const h1 = startHelper({ logsDir: ss.logsDir, stateRoot: ss.stateRoot, url: server.base });
  let raid;
  try {
    raid = await h1.raidId();
    writeChunk(logPath, seq.lines.slice(0, seq.aEndIdx + 1).join("\n") + "\n", "w");
    const pulls1 = await waitPulls(raid, 1);
    assert.deepEqual(pulls1.map((p) => [p.pull, p.boss, p.durationMs]), [[1, "Overlap Alpha", 4000]]);
    const raw1 = (await getRawPull(raid, 1)).raw.toString("utf8");
    assert.ok(raw1.includes("ENCOUNTER_START,101") && raw1.includes("ENCOUNTER_END,101"));
    assert.ok(!raw1.includes("ENCOUNTER_START,102") && !raw1.includes("ENCOUNTER_END,102"));
    await waitFor(() => {
      const m = /^log_offset=(\d+)$/m.exec(h1.stateText());
      return m && Number(m[1]) === seq.offsetAtLine;
    }, 6000, `state committed at B START offset ${seq.offsetAtLine}`);
    h1.signal("SIGTERM");
    const exited = await h1.waitExit(5000);
    assert.equal(exited.timeout, undefined, "stream stopped gracefully before B ended");
  } finally {
    await h1.stop();
  }
  // Append the overlapping tail: B combat line and B END only. A must not upload again.
  writeChunk(logPath, seq.lines.slice(seq.aEndIdx + 1).join("\n") + "\n");
  const h2 = startHelper({ logsDir: ss.logsDir, stateRoot: ss.stateRoot, url: server.base, args: ["--resume"] });
  try {
    assert.equal(await h2.raidId(), raid, "resume continues same report");
    const pulls2 = await waitPulls(raid, 2);
    assert.deepEqual(pulls2.map((p) => [p.pull, p.boss, p.durationMs]), [
      [1, "Overlap Alpha", 4000],
      [2, "Overlap Beta", 4000],
    ]);
    const raw2 = (await getRawPull(raid, 2)).raw.toString("utf8");
    assert.ok(raw2.includes("ENCOUNTER_START,102") && raw2.includes("ENCOUNTER_END,102"), "B START replayed on resume");
    assert.ok(!raw2.includes("ENCOUNTER_START,101") && !raw2.includes("ENCOUNTER_END,101"), "A markers excluded from B and A not reuploaded");
    await sleep(1200);
    assert.equal((await listPulls(raid)).length, 2, "A uploaded once and B uploaded once");
  } finally {
    await h2.stop();
  }
}

async function scenarioOverlapPresenceLootSplit() {
  console.log("scenario: overlapping pulls keep presence, loot attribution and run splitting consistent");
  const g = makeGame("overlap-presence-loot");
  const t0 = Date.UTC(2026, 11, 20, 20, 0, 0);
  const seq = overlapLogLines({ zone: "Overlap Zone", t0, nested: false });
  const logPath = path.join(g.logsDir, "WoWCombatLog-overlap.txt");
  const general = path.join(g.logsDir, "General.log");
  const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: server.base });
  const sid = "d1d2d3d4e5f60718";
  try {
    const raid = await h.raidId();
    emitPresence(general, sid, 1, presenceRecord({
      sid, key: "p1", state: "f", mapId: 301, visitId: 1, zone: "Overlap Zone",
      at: Date.now(), encId: 101, encName: "Overlap Alpha", fightStart: Date.now(),
      roster: [{ name: "Rowan", cls: "warrior" }, { name: "Mira", cls: "mage" }],
    }));
    await waitPlaceholder((p) => p.boss === "Overlap Alpha" && p.state === "fighting", "overlap presence placeholder");

    writeChunk(logPath, seq.lines.slice(0, seq.aEndIdx + 1).join("\n") + "\n", "w");
    await waitPulls(raid, 1);
    const page1 = await apiSessionsFresh();
    const row1 = page1.sessions.find((x) => x.raidId === raid);
    assert.ok(row1, "first overlap pull creates the report row");
    assert.equal(row1.presence.state, "fighting", "presence stays fighting while B is still active");
    assert.equal(page1.placeholders.filter((p) => p.zone === "Overlap Zone").length, 0, "placeholder becomes report row");

    writeChunk(logPath, seq.lines.slice(seq.aEndIdx + 1).join("\n") + "\n");
    await waitPulls(raid, 2);

    const baseSec = Math.floor((t0 + 5000) / 1000);
    writeOFA(g, [{
      t0: baseSec - 60, ts: baseSec, last: baseSec + 150,
      kills: [{ name: "Overlap Alpha", duration: 0 }, { name: "Overlap Beta", duration: 2000 }],
      rolls: [
        { t: baseSec, id: 9301, name: "Overlap Alpha Drop", quality: 3, winner: "Rowan", rollID: 11, players: [{ name: "Rowan", cls: "WARRIOR", choice: "need", roll: 88 }] },
        { t: baseSec + 3, id: 9302, name: "Overlap Beta Drop", quality: 3, winner: "Mira", rollID: 12, players: [{ name: "Mira", cls: "MAGE", choice: "greed", roll: 44 }] },
      ],
    }]);
    const loot = await waitLoot(raid, (d) => d.items.length >= 2, "overlap loot attribution", 15000);
    const alphaDrop = loot.items.find((x) => x.id === 9301);
    const betaDrop = loot.items.find((x) => x.id === 9302);
    assert.ok(alphaDrop && betaDrop, "both overlap drops stored");
    assert.equal(alphaDrop.pull, 1, "Alpha drop lands on pull 1 (Alpha)");
    assert.equal(betaDrop.pull, 2, "Beta drop lands on pull 2 (Beta)");
    assert.equal(alphaDrop.rollId, 11);
    assert.equal(betaDrop.rollId, 12);

    const page2 = await apiSessionsFresh();
    const row2 = page2.sessions.find((x) => x.raidId === raid);
    assert.equal(row2.presence.state, "fighting", "presence remains attached while both overlap cuts finish");

    // A later map change still starts a new report after overlapping pulls.
    writeChunk(logPath, inventedLog({
      zone: "Overlap Next Zone", mapId: 302, server: 8002, uid: 9201, boss: "After Overlap Boss",
      startMs: t0 + 60000, durationMs: 30000, success: 1, id: 301,
    }));
    await waitFor(() => /new run detected/.test(h.stdout), 8000, "split after overlap");
    const links = uniqueLinks(h.stdout);
    assert.equal(links.length, 2, "overlap stays one report and the later run splits");
    const nextRaid = links[1].split("/r/")[1];
    assert.notEqual(nextRaid, raid);
    await waitPulls(nextRaid, 1);
    const firstPulls = await listPulls(raid);
    assert.deepEqual(firstPulls.map((p) => [p.pull, p.boss]), [[1, "Overlap Alpha"], [2, "Overlap Beta"]]);
    assert.equal((await getLoot(raid)).items.length, 2, "old report keeps its overlap loot");
  } finally {
    await h.stop();
  }
}

async function scenarioLootUnicode() {
  console.log("scenario: unicode addon, OneForAll, SavedVariables, roster header and own-name loot reach the Worker intact");
  const g = makeGame("loot-unicode");
  const env = { XDG_STATE_HOME: g.stateRoot };
  const t0 = Date.UTC(2026, 11, 24, 20, 0, 0);
  const killMs = t0 + 60000;
  const killSec = Math.floor(killMs / 1000);
  const ts = fmtLogTs(t0);
  const endTs = fmtLogTs(t0 + 60000);
  const players = [
    ["Lâra", 12294, "warrior"],
    ["Иван", 635, "paladin"],
    ["김철", 2973, "hunter"],
    ["张三", 1752, "rogue"],
    ["Mírelle", 585, "priest"],
    ["Þór", 403, "shaman"],
    ["Élara", 133, "mage"],
    ["Влад", 686, "warlock"],
    ["고양", 5176, "druid"],
  ];
  const guid = "Creature-0-7001-101-5001-990001-0000A0B001";
  const lines = [
    `${ts}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${ts}  ZONE_CHANGE,101,"Invented Unicode Zone",1`,
    `${ts}  ENCOUNTER_START,77,"Boss Unicode",1,5,101`,
  ];
  for (let i = 0; i < players.length; i++) {
    const [name, spellId] = players[i];
    const pg = `Player-1-0A1B2C0${i}`;
    lines.push(`${ts}  SWING_DAMAGE,${pg},"${name}",0x511,0x80000000,${guid},"Boss Unicode",0xa48,0x80,${pg},0000000000000000,2,3,4,0,5,0,0,0,1,84,100,0,0,0,0,0,0,100,200,-1,1,0,0,0,nil,nil,nil`);
    lines.push(`${ts}  SWING_DAMAGE,${guid},"Boss Unicode",0xa48,0x80,${pg},"${name}",0x511,0x80000000,${guid},0000000000000000,2,3,4,0,5,0,0,0,1,84,100,0,0,0,0,0,0,100,200,-1,1,0,0,0,nil,nil,nil`);
    lines.push(`${ts}  SPELL_CAST_SUCCESS,${pg},"${name}",0x511,0x80000000,${guid},"Boss Unicode",0xa48,0x80,${spellId},"Spell",0x1`);
  }
  lines.push(`${endTs}  ENCOUNTER_END,77,"Boss Unicode",1,5,1,60000`);
  const log1 = path.join(g.logsDir, "WoWCombatLog-unicode1.txt");
  fs.writeFileSync(log1, lines.join("\n") + "\n");

  // Addon record in SavedVariables (winner + four non-ASCII player names).
  const sid = "aabbccddeeff0011";
  const addonRec = addonRecord({
    sid, key: "r1", id: 8101, name: "Кольцо 魔法 로그", quality: 4, rollAt: killMs + 2000, rollId: 11,
    winner: "Élara",
    players: [
      { name: "Élara", cls: "mage", choice: "need", roll: 91 },
      { name: "Иван", cls: "warrior", choice: "greed", roll: 42 },
      { name: "김철", cls: "priest", choice: "pass", roll: 0 },
      { name: "张三", cls: "rogue", choice: "de", roll: 77 },
    ],
  });
  const ownVariantRec = addonRecord({
    sid, key: "r2", id: 8104, name: "Серьги 月光", quality: 3, rollAt: killMs + 2500, rollId: 13,
    winner: "Élara Moon",
    players: [
      { name: "Élara", cls: "mage", choice: "need", roll: 91 },
      { name: "Élara Moon", cls: "mage", choice: "need", roll: 91 },
      { name: "Иван", cls: "warrior", choice: "greed", roll: 42 },
      { name: "Иван Грозный", cls: "warrior", choice: "greed", roll: 42 },
      { name: "김철", cls: "priest", choice: "pass", roll: 0 },
      { name: "김철 수", cls: "priest", choice: "pass", roll: 0 },
      { name: "张三", cls: "rogue", choice: "de", roll: 77 },
      { name: "张三 丰", cls: "rogue", choice: "de", roll: 77 },
    ],
  });
  writeAddonSV(g, [addonRec, ownVariantRec]);
  // OneForAll roll with non-ASCII item, winner and players.
  writeOFA(g, [{
    t0: killSec - 60, ts: killSec, last: killSec + 200, kills: [{ name: "Boss Unicode", duration: 0 }],
    rolls: [{
      t: killSec + 2, id: 8102, name: "Ожерелье 魔法 月亮", quality: 3, winner: "Lâra", rollID: 12,
      players: [
        { name: "Lâra", cls: "WARRIOR", choice: "need", roll: 95 },
        { name: "Þór", cls: "SHAMAN", choice: "greed", roll: 33 },
        { name: "고양", cls: "DRUID", choice: "pass", roll: 0 },
      ],
    }],
  }]);

  let r = await runOnce(["upload", log1, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `unicode upload exit=${r.code}: ${r.stderr}`);
  const raid1 = reportFromOutput(r.stdout);
  let stored = await waitLoot(raid1, (d) => d.items.length >= 3, "unicode upload loot", 15000);
  const addonItem = stored.items.find((x) => x.id === 8101);
  const ownItem = stored.items.find((x) => x.id === 8104);
  const ofaItem = stored.items.find((x) => x.id === 8102);
  assert.ok(addonItem, "addon loot stored");
  assert.equal(addonItem.name, "Кольцо 魔法 로그");
  assert.equal(addonItem.winner, "Élara");
  const addonPlayers = Object.fromEntries(addonItem.players.map((p) => [p.name, [p.class, p.choice, p.roll]]));
  assert.deepEqual(addonPlayers["Élara"], ["mage", "need", 91]);
  assert.deepEqual(addonPlayers["Иван"], ["warrior", "greed", 42]);
  assert.deepEqual(addonPlayers["김철"], ["priest", "pass", null]);
  assert.deepEqual(addonPlayers["张三"], ["rogue", "de", 77]);
  assert.ok(ownItem, "own-name variant loot stored");
  assert.equal(ownItem.name, "Серьги 月光");
  assert.equal(ownItem.winner, "Élara Moon");
  assert.deepEqual(
    ownItem.players.map((p) => p.name).sort(),
    ["Élara Moon", "Иван Грозный", "김철 수", "张三 丰"].sort(),
    "own-name variants merged to full Unicode names",
  );
  assert.ok(ofaItem, "OneForAll loot stored");
  assert.equal(ofaItem.name, "Ожерелье 魔法 月亮");
  assert.equal(ofaItem.winner, "Lâra");
  const ofaPlayers = Object.fromEntries(ofaItem.players.map((p) => [p.name, p.class]));
  assert.equal(ofaPlayers["Lâra"], "warrior");
  assert.equal(ofaPlayers["Þór"], "shaman");
  assert.equal(ofaPlayers["고양"], "druid");

  // Roster header from the same log reaches the Worker's stored pull roster.
  const pullsRes = await fetch(`${server.base}/api/raids/${raid1}`);
  assert.equal(pullsRes.status, 200);
  const pullList = (await pullsRes.json()).pulls;
  assert.ok(pullList.length >= 1);
  const rosterMap = Object.fromEntries(pullList[0].roster.map((e) => [e.name, e.class]));
  for (const [name, , cls] of players) assert.equal(rosterMap[name], cls, `roster ${name}`);

  // Addon General.log path (loot command) with a fresh unrolled unicode item.
  const general = path.join(g.logsDir, "General.log");
  const rec2 = addonRecord({
    sid: "bbccddeeff001122", key: "u2", unrolled: true, id: 8103, name: "Плащ 星光", quality: 3,
    rollAt: killMs + 3500, rollId: 0, winner: "Élara", players: [],
  });
  appendInBlocks(general, addonGeneralBlock(addonTaggedLines("bbccddeeff001122", 1, [rec2])), 65536);
  r = await runOnce(["loot", g.logsDir, "--url", server.base], { envExtra: env });
  assert.equal(r.code, 0, `unicode loot command exit=${r.code}: ${r.stderr}`);
  stored = await waitLoot(raid1, (d) => d.items.some((x) => x.id === 8103), "General.log unrolled loot", 15000);
  const logItem = stored.items.find((x) => x.id === 8103);
  assert.equal(logItem.name, "Плащ 星光");
  assert.equal(logItem.winner, "Élara");
}

async function contractRaid(mock, raid) {
  const res = await fetch(`${mock.base}/api/raids/${raid}`);
  assert.equal(res.status, 200);
  return await res.json();
}

async function waitContractTrash(mock, raid, count, timeoutMs = 15000) {
  return waitFor(async () => {
    const doc = await contractRaid(mock, raid);
    return (doc.trash || []).length >= count ? doc : null;
  }, timeoutMs, `${count} trash stretch(es) for ${raid}`);
}

function contractTrashLines({ startMs, count, label, player = "Élara", stepMs = 10 }) {
  const lines = [];
  for (let i = 0; i < count; i++) {
    const ts = fmtLogTs(startMs + i * stepMs);
    const enemy = "Creature-0-9101-310-4101-0001";
    if (i % 2 === 0) {
      lines.push(`${ts}  SWING_DAMAGE,Player-1,"${player}",0x511,0x80000000,${enemy},"${label}",0xa48,0x80,1,2,3`);
    } else {
      lines.push(`${ts}  SWING_DAMAGE,${enemy},"${label}",0xa48,0x80,Player-1,"${player}",0x511,0x80000000,1,2,3`);
    }
  }
  return lines;
}

function contractBossLines({ id, boss, startMs, endMs, label = "Boss", mapId = 310 }) {
  const enemy = "Creature-0-9101-310-4101-0002";
  return [
    `${fmtLogTs(startMs)}  ENCOUNTER_START,${id},"${boss}",1,5,${mapId}`,
    `${fmtLogTs(startMs)}  SWING_DAMAGE,Player-1,"Élara",0x511,0x80000000,${enemy},"${label}",0xa48,0x80,1,2,3`,
    `${fmtLogTs(endMs)}  ENCOUNTER_END,${id},"${boss}",1,5,1,${endMs - startMs}`,
  ];
}

async function scenarioTrashContractTarget() {
  console.log("scenario: trash contract target is the built-in mock by default and the real Worker with E2E_TRASH_WORKER=1");
  let mock = null;
  let base;
  if (trashUseRealWorker) {
    base = server.base;
  } else {
    mock = await startContractMock();
    base = mock.base;
  }
  const t = (sec) => Date.UTC(2026, 11, 8, 20, 0, 0) + sec * 1000;
  const s = newScenario("trash-target");
  const lines = [
    `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Target Zone",1`,
    ...contractTrashLines({ startMs: t(1), count: 20, label: "TargetTrash" }),
    ...contractBossLines({ id: 1, boss: "Target Boss", startMs: t(2), endMs: t(10), mapId: 310 }),
  ];
  const logPath = path.join(s.root, "target.txt");
  fs.writeFileSync(logPath, lines.join("\n") + "\n");
  try {
    const r = await runOnce(["upload", logPath, "--url", base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    const raid = uniqueLinks(r.stdout)[0].split("/r/")[1];
    const res = await fetch(`${base}/api/raids/${raid}?fresh=trash-target-${Date.now()}`);
    assert.equal(res.status, 200);
    const doc = await res.json();
    assert.ok(Array.isArray(doc.pulls) && doc.pulls.length >= 1, "boss pull stored");
    assert.ok(Array.isArray(doc.trash) && doc.trash.length >= 1, "trash list returned");
    for (const x of doc.trash) {
      assert.ok(Number.isInteger(x.n) && x.n >= 1 && x.n <= 999);
      assert.ok(Number.isFinite(x.startMs) && Number.isFinite(x.endMs) && x.endMs >= x.startMs);
      assert.ok(Number.isFinite(x.size) && x.size > 0);
    }
  } finally {
    if (mock) await mock.close();
  }
}

function writeTrashTestState(stateRoot, raid, editKey, siteUrl, opts = {}) {
  const dir = path.join(stateRoot, "combatscribe-live-helper");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = Math.floor(Date.now() / 1000);
  const lines = [
    "version=2",
    `raid_id=${raid}`,
    `edit_key=${editKey}`,
    `site_url=${siteUrl}`,
    `next_pull=${opts.nextPull ?? 2}`,
    `last_pull_sec=${now}`,
    "log_name_hex=" + Buffer.from(opts.logName ?? "WoWCombatLog-test.txt", "utf8").toString("hex"),
    `log_offset=${opts.logOffset ?? 0}`,
    "log_inode=0",
    "log_inode_hi=0",
    "log_dev=0",
    "head_hash=0",
    "has_log=false",
    "claimed=true",
    "run_initialized=true",
    `run_map_id=${opts.mapId ?? 310}`,
    "run_copy=9101-310-4101",
    "run_last_end_ms=0",
    `trash_next=${opts.trashNext ?? 1}`,
    `trash_active_offset=${opts.trashActiveOffset ?? 0}`,
  ];
  const file = path.join(dir, "state");
  fs.writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function reportEditKeyForTest(stateDir, raid) {
  const text = fs.readFileSync(path.join(stateDir, "reports", raid), "utf8");
  const m = /^edit_key=([0-9a-f]{32})$/m.exec(text);
  assert.ok(m, "report edit key");
  return m[1];
}

function numberedTrashLog(t) {
  const lines = [
    `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Fill Zone",1`,
    ...contractBossLines({ id: 1, boss: "Fill Boss A", startMs: t(1), endMs: t(10), mapId: 310 }),
    ...contractTrashLines({ startMs: t(11), count: 20, label: "FillTrash1" }),
    ...contractBossLines({ id: 2, boss: "Fill Boss B", startMs: t(12), endMs: t(20), mapId: 310 }),
    ...contractTrashLines({ startMs: t(21), count: 20, label: "FillTrash2" }),
    ...contractBossLines({ id: 3, boss: "Fill Boss C", startMs: t(22), endMs: t(30), mapId: 310 }),
    ...contractTrashLines({ startMs: t(31), count: 20, label: "FillTrash3" }),
    ...contractBossLines({ id: 4, boss: "Fill Boss D", startMs: t(32), endMs: t(40), mapId: 310 }),
  ];
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

async function scenarioTrashFillNumberOverlapAndLive() {
  console.log("scenario: helper trash keeps free positions, avoids site/stream numbers, skips overlaps and live trailing stretches");
  const t = (sec) => Date.UTC(2026, 10, 9, 20, 0, 0) + sec * 1000;
  const fullBytes = numberedTrashLog(t);
  {
    // Site has stretch 3 in slot 1; stream next would be 2; missing 1 and 2 must use other free slots.
    const mock = await startContractMock();
    const s = newScenario("trash-fill-numbers");
    const logPath = path.join(s.root, "full.txt");
    fs.writeFileSync(logPath, fullBytes);
    try {
      const up = await runOnce(["upload", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(up.code, 0, `${up.stdout}\n${up.stderr}`);
      const raid = uniqueLinks(up.stdout)[0].split("/r/")[1];
      const stored = mock.raids.get(raid);
      const s3 = stored.trash.get(3);
      stored.trash.clear();
      stored.trash.set(1, { ...s3, n: 1 });
      const key = reportEditKeyForTest(path.join(s.stateRoot, "combatscribe-live-helper"), raid);
      writeTrashTestState(s.stateRoot, raid, key, mock.base, { trashNext: 2, logOffset: fs.statSync(logPath).size });
      const dry = await runOnce(["trash", logPath, "--url", mock.base, "--dry-run"], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(dry.code, 0, `${dry.stdout}\n${dry.stderr}`);
      const would = dry.stdout.split("\n").filter((l) => l.includes("would upload") && l.includes(`/r/${raid}`));
      assert.equal(would.length, 2, `two missing stretches, got: ${dry.stdout}`);
      const nums = would.map((l) => Number(/trash (\d+)/.exec(l)[1]));
      assert.ok(!nums.includes(1), `site slot 1 is taken: ${nums}`);
      assert.ok(!nums.includes(2), `stream next slot 2 is reserved: ${nums}`);
      assert.notEqual(nums[0], nums[1]);
      const firstPutCount = mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length;
      const r1 = await runOnce(["trash", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(r1.code, 0, `${r1.stdout}\n${r1.stderr}`);
      assert.ok(!r1.stderr.includes("409") && !r1.stderr.includes("rejected"), r1.stderr);
      const doc = await waitContractTrash(mock, raid, 3);
      assert.equal(doc.trash.length, 3);
      assert.equal(stored.trash.get(1).fingerprint, s3.fingerprint, "original slot 1 stretch preserved");
      const putsAfterFirst = mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length;
      assert.equal(putsAfterFirst - firstPutCount, 2, "only the two missing stretches uploaded");
      const r2 = await runOnce(["trash", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(r2.code, 0, `${r2.stdout}\n${r2.stderr}`);
      assert.equal(mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length, putsAfterFirst, "second run uploads nothing");
      const dupUp = await runOnce(["upload", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(dupUp.code, 0, `${dupUp.stdout}\n${dupUp.stderr}`);
      assert.ok(dupUp.stdout.includes("already uploaded"));
      assert.equal(stored.trash.size, 3, "duplicate upload leaves site trash unchanged");
      assert.equal(mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length, putsAfterFirst, "duplicate upload sends no trash");
    } finally {
      await mock.close();
    }
  }
  {
    // No running stream state: slot 2 is free and must keep its position; slot 1 is taken -> fallback.
    const mock = await startContractMock();
    const s = newScenario("trash-fill-keep-pos");
    const logPath = path.join(s.root, "full.txt");
    fs.writeFileSync(logPath, fullBytes);
    try {
      const up = await runOnce(["upload", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(up.code, 0, `${up.stdout}\n${up.stderr}`);
      const raid = uniqueLinks(up.stdout)[0].split("/r/")[1];
      const stored = mock.raids.get(raid);
      const s3 = stored.trash.get(3);
      stored.trash.clear();
      stored.trash.set(1, { ...s3, n: 1 });
      const dry = await runOnce(["trash", logPath, "--url", mock.base, "--dry-run"], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(dry.code, 0, `${dry.stdout}\n${dry.stderr}`);
      const would = dry.stdout.split("\n").filter((l) => l.includes("would upload") && l.includes(`/r/${raid}`));
      assert.equal(would.length, 2, dry.stdout);
      const nums = would.map((l) => Number(/trash (\d+)/.exec(l)[1]));
      assert.notEqual(nums[0], 1, "slot 1 is occupied by a different stretch");
      assert.equal(nums[1], 2, "free position 2 is kept");
    } finally {
      await mock.close();
    }
  }
  {
    // Site holds only the later part of stretch 1: never upload the full overlapping stretch.
    const mock = await startContractMock();
    const s = newScenario("trash-fill-overlap");
    const logPath = path.join(s.root, "full.txt");
    fs.writeFileSync(logPath, fullBytes);
    try {
      const up = await runOnce(["upload", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(up.code, 0, `${up.stdout}\n${up.stderr}`);
      const raid = uniqueLinks(up.stdout)[0].split("/r/")[1];
      const stored = mock.raids.get(raid);
      const s1 = stored.trash.get(1);
      const s2 = stored.trash.get(2);
      const s3 = stored.trash.get(3);
      const mid = s1.startMs + Math.floor((s1.endMs - s1.startMs) / 2);
      stored.trash.clear();
      stored.trash.set(1, { ...s1, n: 1, startMs: mid, endMs: s1.endMs });
      stored.trash.set(2, { ...s2, n: 2 });
      stored.trash.set(3, { ...s3, n: 3 });
      const putsBefore = mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length;
      const dry = await runOnce(["trash", logPath, "--url", mock.base, "--dry-run"], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(dry.code, 0, `${dry.stdout}\n${dry.stderr}`);
      assert.ok(dry.stdout.includes("overlaps existing stretch"), `clear overlap line: ${dry.stdout}`);
      assert.ok(!dry.stdout.includes("would upload"), `no overlapping upload: ${dry.stdout}`);
      const real = await runOnce(["trash", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(real.code, 0, `${real.stdout}\n${real.stderr}`);
      assert.ok(real.stdout.includes("overlaps existing stretch"), `clear overlap line real: ${real.stdout}`);
      assert.equal(mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length, putsBefore, "no overlapping upload sent");
      assert.equal(stored.trash.size, 3);
    } finally {
      await mock.close();
    }
  }
  {
    // A live log's trailing open stretch is left for the JSON stream; upload snapshot still includes it.
    const mock = await startContractMock();
    const s = newScenario("trash-fill-live");
    const now = Date.now();
    const base = now - 10000;
    const lines = [
      `${fmtLogTs(base)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
      `${fmtLogTs(base)}  ZONE_CHANGE,310,"Live Zone",1`,
      ...contractBossLines({ id: 1, boss: "Live Boss", startMs: base + 1000, endMs: base + 4000, mapId: 310 }),
      ...contractTrashLines({ startMs: base + 5000, count: 20, label: "LiveTrailing" }),
    ];
    const logPath = path.join(s.root, "live.txt");
    fs.writeFileSync(logPath, lines.join("\n") + "\n");
    try {
      const up = await runOnce(["upload", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(up.code, 0, `${up.stdout}\n${up.stderr}`);
      const raid = uniqueLinks(up.stdout)[0].split("/r/")[1];
      const stored = mock.raids.get(raid);
      assert.ok(stored.trash.has(1), "upload snapshot sends its trailing stretch");
      stored.trash.clear();
      const putsBefore = mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length;
      const dry = await runOnce(["trash", logPath, "--url", mock.base, "--dry-run"], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(dry.code, 0, `${dry.stdout}\n${dry.stderr}`);
      assert.ok(dry.stdout.includes("still being written"), `live skip line: ${dry.stdout}`);
      assert.ok(!dry.stdout.includes("would upload"), dry.stdout);
      const real = await runOnce(["trash", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(real.code, 0, `${real.stdout}\n${real.stderr}`);
      assert.equal(mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length, putsBefore);
      assert.equal(stored.trash.size, 0);
      // Second upload of the same log is a duplicate and must not touch trash or slots.
      const dup = await runOnce(["upload", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(dup.code, 0, `${dup.stdout}\n${dup.stderr}`);
      assert.ok(dup.stdout.includes("already uploaded"));
      assert.equal(stored.trash.size, 0, "duplicate upload leaves existing site trash alone");
      assert.equal(mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length, putsBefore);
    } finally {
      await mock.close();
    }
  }
  {
    // Last boss recent and player still inside skips even when the last line is older than the live window.
    const mock = await startContractMock();
    const s = newScenario("trash-fill-recent-boss");
    const now = Date.now();
    const base = now - 300000;
    const lines = [
      `${fmtLogTs(base)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
      `${fmtLogTs(base)}  ZONE_CHANGE,310,"Recent Zone",1`,
      ...contractBossLines({ id: 1, boss: "Recent Boss", startMs: base + 1000, endMs: base + 20000, mapId: 310 }),
      ...contractTrashLines({ startMs: base + 21000, count: 20, label: "RecentTrailing" }),
    ];
    const logPath = path.join(s.root, "recent.txt");
    fs.writeFileSync(logPath, lines.join("\n") + "\n");
    try {
      const up = await runOnce(["upload", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(up.code, 0, `${up.stdout}\n${up.stderr}`);
      const raid = uniqueLinks(up.stdout)[0].split("/r/")[1];
      const stored = mock.raids.get(raid);
      stored.trash.clear();
      const dry = await runOnce(["trash", logPath, "--url", mock.base, "--dry-run"], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(dry.code, 0, `${dry.stdout}\n${dry.stderr}`);
      assert.ok(dry.stdout.includes("last boss was recent") && dry.stdout.includes("still inside"), dry.stdout);
      assert.ok(!dry.stdout.includes("would upload"), dry.stdout);
      assert.equal(stored.trash.size, 0);
    } finally {
      await mock.close();
    }
  }
  {
    // Old, closed log still uploads its trailing stretch.
    const mock = await startContractMock();
    const s = newScenario("trash-fill-old-trailing");
    const lines = [
      `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
      `${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Old Trailing Zone",1`,
      ...contractBossLines({ id: 1, boss: "Old Trailing Boss", startMs: t(1), endMs: t(10), mapId: 310 }),
      ...contractTrashLines({ startMs: t(11), count: 20, label: "OldTrailing" }),
    ];
    const logPath = path.join(s.root, "oldtrail.txt");
    fs.writeFileSync(logPath, lines.join("\n") + "\n");
    try {
      const up = await runOnce(["upload", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(up.code, 0, `${up.stdout}\n${up.stderr}`);
      const raid = uniqueLinks(up.stdout)[0].split("/r/")[1];
      const stored = mock.raids.get(raid);
      stored.trash.clear();
      const r = await runOnce(["trash", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /uploaded trash 1:/);
      assert.equal(stored.trash.size, 1);
      assert.ok(stored.trash.get(1).raw.toString("utf8").includes("OldTrailing"));
    } finally {
      await mock.close();
    }
  }
}

async function scenarioTrashLegacyStateResume() {
  console.log("scenario: new helper resumes 6a820d3 mid-run and mid-stretch state, then helper trash fills the missed stretch");
  const mock = await startContractMock();
  const s = newScenario("trash-legacy-resume");
  const t = (sec) => Date.UTC(2026, 10, 11, 20, 0, 0) + sec * 1000;
  const logPath = path.join(s.logsDir, "WoWCombatLog-legacy.txt");
  const preA = [
    `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Legacy Zone",1`,
    ...contractTrashLines({ startMs: t(1), count: 20, label: "LegacyMissed" }),
    ...contractBossLines({ id: 1, boss: "Legacy Boss A", startMs: t(2), endMs: t(10), mapId: 310 }),
  ];
  const stretchPart1 = contractTrashLines({ startMs: t(11), count: 20, label: "LegacySplit" });
  const part1 = Buffer.from((preA.join("\n") + "\n" + contractBossLines({ id: 1, boss: "Legacy Boss A", startMs: t(2), endMs: t(10), mapId: 310 }).join("\n")).replace(/\n?$/, "\n") + "\n", "utf8");
  // Build part1 cleanly: header/zone, missed pre-boss trash, boss A complete, then first 20 lines of active stretch.
  const part1Lines = [
    `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Legacy Zone",1`,
    ...contractTrashLines({ startMs: t(1), count: 20, label: "LegacyMissed" }),
    ...contractBossLines({ id: 1, boss: "Legacy Boss A", startMs: t(2), endMs: t(10), mapId: 310 }),
    ...stretchPart1,
  ];
  fs.writeFileSync(logPath, part1Lines.join("\n") + "\n");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--from-start"] });
  let raid;
  try {
    raid = await h1.raidId();
    await waitPullsMock(mock, raid, 1);
    await sleep(1300);
  } finally {
    await h1.stop();
  }
  // Replace the new-version state with a 6a820d3-shaped state (no trash keys or active snapshot) and empty site trash.
  const stored = mock.raids.get(raid);
  stored.trash.clear();
  const stateDir = h1.stateDir;
  const stateFile = path.join(stateDir, "state");
  const oldLines = fs.readFileSync(stateFile, "utf8").split("\n").filter((l) => !l.startsWith("trash_next=") && !l.startsWith("trash_active_offset="));
  fs.writeFileSync(stateFile, oldLines.join("\n"), { mode: 0o600 });
  fs.rmSync(path.join(stateDir, "trash-active"), { recursive: true, force: true });
  // Finish the stretch with 10 more damage lines and boss B.
  fs.appendFileSync(logPath,
    contractTrashLines({ startMs: t(12), count: 10, label: "LegacySplit" }).join("\n") + "\n" +
    contractBossLines({ id: 2, boss: "Legacy Boss B", startMs: t(13), endMs: t(20), mapId: 310 }).join("\n") + "\n");
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--resume"] });
  try {
    assert.equal(await h2.raidId(), raid);
    await waitPullsMock(mock, raid, 2);
    const doc = await waitContractTrash(mock, raid, 1, 12000);
    assert.deepEqual(doc.trash.map((x) => x.n), [1]);
    const raw = stored.trash.get(1).raw.toString("utf8");
    assert.equal((raw.match(/SWING_DAMAGE/g) || []).length, 30, "resumed stream uploads the full mid-stretch body");
    assert.ok(raw.includes("LegacySplit"));
    await sleep(500);
    assert.equal(stored.trash.size, 1);
  } finally {
    await h2.stop();
  }
  const fill = await runOnce(["trash", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
  assert.equal(fill.code, 0, `${fill.stdout}\n${fill.stderr}`);
  assert.ok(!fill.stderr.includes("409") && !fill.stderr.includes("rejected"), fill.stderr);
  const doc2 = await waitContractTrash(mock, raid, 2);
  assert.equal(doc2.trash.length, 2);
  const rawList = [...stored.trash.values()].map((x) => x.raw.toString("utf8"));
  assert.ok(rawList.some((x) => x.includes("LegacyMissed")));
  assert.equal(rawList.filter((x) => x.includes("LegacySplit")).length, 1, "split stretch not duplicated");
  const puts = mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length;
  const fill2 = await runOnce(["trash", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
  assert.equal(fill2.code, 0, `${fill2.stdout}\n${fill2.stderr}`);
  assert.equal(mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length, puts, "second fill uploads nothing");
  await mock.close();
}

async function legacyFixture(name, t) {
  const mock = await startContractMock();
  const s = newScenario(name);
  const logPath = path.join(s.logsDir, "WoWCombatLog-legacy.txt");
  const part1Lines = [
    `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Legacy Zone",1`,
    ...contractTrashLines({ startMs: t(1), count: 20, label: "LegacyMissed" }),
    ...contractBossLines({ id: 1, boss: "Legacy Boss A", startMs: t(2), endMs: t(10), mapId: 310 }),
    ...contractTrashLines({ startMs: t(11), count: 20, label: "LegacySplit" }),
  ];
  fs.writeFileSync(logPath, part1Lines.join("\n") + "\n");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--from-start"] });
  let raid;
  try {
    raid = await h1.raidId();
    await waitPullsMock(mock, raid, 1);
    await sleep(1300);
  } finally {
    await h1.stop();
  }
  const stored = mock.raids.get(raid);
  const originalA = stored.trash.get(1);
  stored.trash.clear();
  const stateDir = h1.stateDir;
  const stateFile = path.join(stateDir, "state");
  const oldLines = fs.readFileSync(stateFile, "utf8").split("\n").filter((l) => !l.startsWith("trash_next=") && !l.startsWith("trash_active_offset="));
  fs.writeFileSync(stateFile, oldLines.join("\n"), { mode: 0o600 });
  fs.rmSync(path.join(stateDir, "trash-active"), { recursive: true, force: true });
  return { mock, s, logPath, t, raid, stored, originalA, stateDir };
}

async function scenarioTrashLegacyResumeExistingSite() {
  console.log("scenario: resumed 6a820d3 state avoids existing site trash slots and skips overlapping site stretches");
  const t = (sec) => Date.UTC(2026, 10, 12, 20, 0, 0) + sec * 1000;
  {
    const f = await legacyFixture("trash-legacy-slot", t);
    try {
      f.stored.trash.set(1, { ...f.originalA, n: 1 });
      fs.appendFileSync(f.logPath,
        contractTrashLines({ startMs: t(12), count: 10, label: "LegacySplit" }).join("\n") + "\n" +
        contractBossLines({ id: 2, boss: "Legacy Boss B", startMs: t(13), endMs: t(20), mapId: 310 }).join("\n") + "\n");
      const h2 = startHelper({ logsDir: f.s.logsDir, stateRoot: f.s.stateRoot, url: f.mock.base, args: ["--resume"] });
      try {
        assert.equal(await h2.raidId(), f.raid);
        await waitPullsMock(f.mock, f.raid, 2);
        const doc = await waitContractTrash(f.mock, f.raid, 2, 12000);
        assert.deepEqual(doc.trash.map((x) => x.n), [1, 2]);
        assert.equal((f.stored.trash.get(2).raw.toString("utf8").match(/SWING_DAMAGE/g) || []).length, 30);
        assert.ok(!h2.stderr.includes("409") && !h2.stderr.includes("conflict"), h2.stderr);
      } finally {
        await h2.stop();
      }
      const puts = f.mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length;
      const fill = await runOnce(["trash", f.logPath, "--url", f.mock.base], { envExtra: { XDG_STATE_HOME: f.s.stateRoot } });
      assert.equal(fill.code, 0, `${fill.stdout}\n${fill.stderr}`);
      assert.equal(f.mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length, puts, "both stretches already covered");
    } finally {
      await f.mock.close();
    }
  }
  {
    const f = await legacyFixture("trash-legacy-overlap", t);
    try {
      const fakeRaw = Buffer.from("partial later stretch\n");
      f.stored.trash.set(1, {
        n: 1, startMs: t(12), endMs: t(13), size: fakeRaw.length, raw: fakeRaw, gzip: zlib.gzipSync(fakeRaw),
        fingerprint: createHash("sha256").update(fakeRaw).digest("hex"), mapId: 310, headers: {},
      });
      fs.appendFileSync(f.logPath,
        contractTrashLines({ startMs: t(12), count: 10, label: "LegacySplit" }).join("\n") + "\n" +
        contractBossLines({ id: 2, boss: "Legacy Boss B", startMs: t(13), endMs: t(20), mapId: 310 }).join("\n") + "\n");
      const putsBefore = f.mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length;
      const h2 = startHelper({ logsDir: f.s.logsDir, stateRoot: f.s.stateRoot, url: f.mock.base, args: ["--resume"] });
      try {
        assert.equal(await h2.raidId(), f.raid);
        await waitPullsMock(f.mock, f.raid, 2);
        await waitFor(() => h2.stderr.includes("overlaps an existing site stretch"), 8000, "resumed stream overlap skip line");
        await sleep(600);
        assert.equal(f.mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length, putsBefore, "overlapping resumed stretch not uploaded");
        assert.equal(f.stored.trash.size, 1, "existing partial stretch preserved");
        h2.assertRunning();
      } finally {
        await h2.stop();
      }
    } finally {
      await f.mock.close();
    }
  }
}

async function scenarioTrashStreamCutRules() {
  console.log("scenario: stream trash overlap, reload, graveyard, leftover, outside timeout, accents, low-damage drop");
  const mock = await startContractMock();
  const s = newScenario("trash-rules");
  const t = (sec) => Date.UTC(2026, 11, 1, 20, 0, 0) + sec * 1000;
  const lines = [];
  lines.push(`${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`);
  lines.push(`${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Rule Zone",1`);
  // Overlapping bosses: only the stretch after the last open END counts.
  lines.push(`${fmtLogTs(t(1))}  ENCOUNTER_START,1,"Overlap A",1,5,310`);
  lines.push(...contractBossLines({ id: 1, boss: "Overlap A", startMs: t(1), endMs: t(3), mapId: 310 }).slice(1, 2));
  lines.push(`${fmtLogTs(t(2))}  ENCOUNTER_START,2,"Overlap B",1,5,310`);
  lines.push(`${fmtLogTs(t(3))}  ENCOUNTER_END,1,"Overlap A",1,5,1,2000`);
  lines.push(...contractBossLines({ id: 2, boss: "Overlap B", startMs: t(2), endMs: t(5), mapId: 310 }).slice(1, 2));
  lines.push(`${fmtLogTs(t(5))}  ENCOUNTER_END,2,"Overlap B",1,5,1,3000`);
  lines.push(...contractTrashLines({ startMs: t(6), count: 20, label: "OverlapTrash" }));
  // Mid-trash /reload header and same-map zone rename keep one stretch.
  lines.push(`${fmtLogTs(t(7))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`);
  lines.push(`${fmtLogTs(t(7))}  ZONE_CHANGE,310,"Rule Zone",1`);
  lines.push(...contractTrashLines({ startMs: t(8), count: 20, label: "ReloadTrash" }));
  // Graveyard run: short outside detour omits outside lines and keeps the stretch.
  lines.push(`${fmtLogTs(t(9))}  ZONE_CHANGE,0,"Searing Gorge",0`);
  lines.push(...contractTrashLines({ startMs: t(10), count: 20, label: "OutsideTrash" }));
  lines.push(`${fmtLogTs(t(11))}  ZONE_CHANGE,310,"Rule Zone",1`);
  lines.push(...contractTrashLines({ startMs: t(12), count: 20, label: "ReturnTrash" }));
  lines.push(...contractBossLines({ id: 3, boss: "Rule Boss C", startMs: t(13), endMs: t(14), mapId: 310 }));
  // Ten minutes outside ends the stretch and re-entry starts a new one.
  lines.push(...contractTrashLines({ startMs: t(15), count: 20, label: "AfterC" }));
  lines.push(`${fmtLogTs(t(16))}  ZONE_CHANGE,0,"Searing Gorge",0`);
  const reenter = 16 + 11 * 60;
  lines.push(`${fmtLogTs(t(reenter))}  ZONE_CHANGE,310,"Rule Zone",1`);
  lines.push(...contractTrashLines({ startMs: t(reenter + 1), count: 20, label: "SecondOutside" }));
  lines.push(...contractBossLines({ id: 4, boss: "Rule Boss D", startMs: t(reenter + 2), endMs: t(reenter + 3), mapId: 310 }));
  // Leftover encounter with no END stops swallowing trash after twenty minutes.
  const leftover = reenter + 4;
  lines.push(`${fmtLogTs(t(leftover))}  ENCOUNTER_START,5,"Leftover Boss",1,5,310`);
  lines.push(...contractTrashLines({ startMs: t(leftover) + 1000, count: 20, label: "InsideLeftover" }));
  const afterLeftover = leftover + 20 * 60 + 1;
  lines.push(...contractTrashLines({ startMs: t(afterLeftover), count: 20, label: "AfterLeftover" }));
  lines.push(...contractBossLines({ id: 6, boss: "Rule Boss F", startMs: t(afterLeftover + 1), endMs: t(afterLeftover + 2), mapId: 310 }));
  // 19 damage events do not use a trash number; the next 20 do.
  const lowAt = afterLeftover + 3;
  lines.push(...contractTrashLines({ startMs: t(lowAt), count: 19, label: "LowTrash" }));
  lines.push(...contractBossLines({ id: 7, boss: "Rule Boss G", startMs: t(lowAt + 1), endMs: t(lowAt + 2), mapId: 310 }));
  lines.push(...contractTrashLines({ startMs: t(lowAt + 3), count: 20, label: "AfterLow" }));
  lines.push(...contractBossLines({ id: 8, boss: "Rule Boss H", startMs: t(lowAt + 4), endMs: t(lowAt + 5), mapId: 310 }));
  const logPath = path.join(s.logsDir, "WoWCombatLog-rules.txt");
  fs.writeFileSync(logPath, lines.join("\n") + "\n");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--from-start"] });
  try {
    const raid = await h.raidId();
    await waitPullsMock(mock, raid, 7);
    const doc = await waitContractTrash(mock, raid, 5, 20000);
    const r = mock.raids.get(raid);
    assert.equal(r.trash.size, 5, "exactly five numbered stretches");
    const n1 = r.trash.get(1).raw.toString("utf8");
    assert.ok(n1.split("\n")[0].includes("COMBAT_LOG_VERSION"), "prefix header");
    assert.ok(n1.includes('ZONE_CHANGE,310,"Rule Zone",1'));
    assert.equal((n1.match(/SWING_DAMAGE/g) || []).length, 60, "overlap/reload/graveyard stretch has 60 damage events");
    assert.ok(n1.includes("OverlapTrash") && n1.includes("ReloadTrash") && n1.includes("ReturnTrash"));
    assert.ok(!n1.includes("OutsideTrash"));
    assert.ok(!n1.includes("ENCOUNTER_START") && !n1.includes("ENCOUNTER_END"));
    assert.ok(n1.includes("Élara"), "accented name bytes survive");
    const n2 = r.trash.get(2).raw.toString("utf8");
    assert.ok(n2.includes("AfterC") && !n2.includes("SecondOutside"));
    const n3 = r.trash.get(3).raw.toString("utf8");
    assert.ok(n3.includes("SecondOutside") && !n3.includes("AfterC"));
    const n4 = r.trash.get(4).raw.toString("utf8");
    assert.ok(n4.includes("AfterLeftover") && !n4.includes("InsideLeftover"));
    assert.equal((n4.match(/SWING_DAMAGE/g) || []).length, 20);
    const n5 = r.trash.get(5).raw.toString("utf8");
    assert.ok(n5.includes("AfterLow") && !n5.includes("LowTrash"));
    assert.deepEqual(doc.trash.map((x) => x.n), [1, 2, 3, 4, 5]);
    for (const t of doc.trash) {
      assert.ok(t.startMs > 0 && t.endMs >= t.startMs, `trash ${t.n} timestamps`);
      assert.equal(t.size, r.trash.get(t.n).size);
    }
    const firstPullReq = mock.requests.find((x) => x.method === "PUT" && x.url.includes("/pulls/"));
    const firstTrashReq = mock.requests.find((x) => x.method === "PUT" && x.url.includes("/trash/"));
    assert.ok(firstPullReq && firstTrashReq && firstPullReq.at <= firstTrashReq.at, "boss uploads precede trash");
    assert.ok(h.stderr.includes("skipped incomplete pull 5"), "leftover pull skipped");
    h.assertRunning();
  } finally {
    await h.stop();
    await mock.close();
  }
}

async function waitPullsMock(mock, raid, count, timeoutMs = 15000) {
  return waitFor(async () => {
    const doc = await contractRaid(mock, raid);
    return doc.pulls.length >= count ? doc.pulls : null;
  }, timeoutMs, `${count} mock pull(s) for ${raid}`);
}

async function stateField(stateDir, key) {
  const text = fs.readFileSync(path.join(stateDir, "state"), "utf8");
  const m = new RegExp(`^${key}=(\\d+)$`, "m").exec(text);
  return m ? Number(m[1]) : null;
}

async function scenarioTrashRestartMatrix() {
  console.log("scenario: trash restart mid-stretch (SIGTERM and kill -9) and held across a killed boss");
  const mock = await startContractMock();
  const s = newScenario("trash-restarts");
  const logPath = path.join(s.logsDir, "WoWCombatLog-restarts.txt");
  const t = (sec) => Date.UTC(2026, 11, 2, 20, 0, 0) + sec * 1000;
  let written = Buffer.concat([
    Buffer.from(`${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Restart Zone",1\n`, "utf8"),
    Buffer.from(contractBossLines({ id: 1, boss: "Restart A", startMs: t(1), endMs: t(10) }).join("\n") + "\n"),
    Buffer.from(contractTrashLines({ startMs: t(11), count: 20, label: "PartOne" }).join("\n") + "\n"),
  ]);
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base });
  let raid;
  try {
    raid = await h1.raidId();
    await waitFor(() => h1.stdout.includes("waiting for a combat log"), 4000, "waiting log");
    fs.writeFileSync(logPath, written);
    await waitPullsMock(mock, raid, 1);
    await waitFor(async () => {
      const off = await stateField(h1.stateDir, "log_offset");
      const active = await stateField(h1.stateDir, "trash_active_offset");
      return off && active === off;
    }, 6000, "active trash snapshot");
  } finally {
    h1.signal("SIGTERM");
    await h1.waitExit(12000);
  }
  const tail2 = Buffer.from(
    contractTrashLines({ startMs: t(12), count: 20, label: "PartTwo" }).join("\n") + "\n" +
    contractBossLines({ id: 2, boss: "Restart B", startMs: t(13), endMs: t(20) }).join("\n") + "\n",
    "utf8",
  );
  fs.appendFileSync(logPath, tail2);
  written = Buffer.concat([written, tail2]);
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--resume"] });
  try {
    assert.equal(await h2.raidId(), raid);
    await waitPullsMock(mock, raid, 2);
    const doc = await waitContractTrash(mock, raid, 1);
    const r = mock.raids.get(raid);
    const n1 = r.trash.get(1).raw.toString("utf8");
    assert.equal((n1.match(/SWING_DAMAGE/g) || []).length, 40, "SIGTERM restart continues the same stretch");
    assert.ok(n1.includes("PartOne") && n1.includes("PartTwo"));
    assert.equal((await waitContractTrash(mock, raid, 1)).trash.length, 1);
    // Kill -9 mid-stretch.
    const tail3 = Buffer.from(contractTrashLines({ startMs: t(21), count: 20, label: "KillPartOne" }).join("\n") + "\n", "utf8");
    fs.appendFileSync(logPath, tail3);
    written = Buffer.concat([written, tail3]);
    await waitFor(async () => {
      const off = await stateField(h2.stateDir, "log_offset");
      const active = await stateField(h2.stateDir, "trash_active_offset");
      return off === written.length && active === off;
    }, 6000, "kill-9 active snapshot");
    h2.signal("SIGKILL");
    await h2.waitExit(8000);
  } finally {
    await h2.stop();
  }
  const tail4 = Buffer.from(
    contractTrashLines({ startMs: t(22), count: 20, label: "KillPartTwo" }).join("\n") + "\n" +
    contractBossLines({ id: 3, boss: "Restart C", startMs: t(23), endMs: t(30) }).join("\n") + "\n",
    "utf8",
  );
  fs.appendFileSync(logPath, tail4);
  written = Buffer.concat([written, tail4]);
  const h3 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--resume"] });
  try {
    assert.equal(await h3.raidId(), raid);
    await waitPullsMock(mock, raid, 3);
    await waitContractTrash(mock, raid, 2);
    const r = mock.raids.get(raid);
    const n2 = r.trash.get(2).raw.toString("utf8");
    assert.equal((n2.match(/SWING_DAMAGE/g) || []).length, 40, "kill -9 restart continues the same stretch");
    assert.ok(n2.includes("KillPartOne") && n2.includes("KillPartTwo"));
    // Stretch closes at boss START and is held while the boss is active; kill -9 before END.
    const beforeBossD = written.length;
    const heldPrefix = Buffer.from(contractTrashLines({ startMs: t(31), count: 20, label: "HeldTrash" }).join("\n") + "\n", "utf8");
    const bossDStart = Buffer.from(`${fmtLogTs(t(32))}  ENCOUNTER_START,4,"Restart D",1,5,310\n`, "utf8");
    fs.appendFileSync(logPath, heldPrefix);
    fs.appendFileSync(logPath, bossDStart);
    written = Buffer.concat([written, heldPrefix, bossDStart]);
    const bossDOffset = beforeBossD + heldPrefix.length;
    await waitFor(() => {
      try {
        const heldDir = path.join(h3.stateDir, "trash-held");
        const metas = fs.existsSync(heldDir) ? fs.readdirSync(heldDir).filter((x) => x.endsWith(".meta")) : [];
        return metas.length >= 1 && fs.readFileSync(path.join(h3.stateDir, "state"), "utf8").includes(`log_offset=${bossDOffset}`);
      } catch {
        return false;
      }
    }, 6000, "held stretch while boss active");
    h3.signal("SIGKILL");
    await h3.waitExit(8000);
  } finally {
    await h3.stop();
  }
  const tail5 = Buffer.from(`${fmtLogTs(t(33))}  ENCOUNTER_END,4,"Restart D",1,5,1,1000\n`, "utf8");
  fs.appendFileSync(logPath, tail5);
  const h4 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--resume"] });
  try {
    assert.equal(await h4.raidId(), raid);
    await waitPullsMock(mock, raid, 4);
    await waitContractTrash(mock, raid, 3);
    const r = mock.raids.get(raid);
    const n3 = r.trash.get(3).raw.toString("utf8");
    assert.equal((n3.match(/SWING_DAMAGE/g) || []).length, 20);
    assert.ok(n3.includes("HeldTrash"));
    await sleep(1300);
    assert.equal((await contractRaid(mock, raid)).trash.length, 3, "no duplicate held stretch");
    h4.assertRunning();
  } finally {
    await h4.stop();
    await mock.close();
  }
}

async function scenarioTrashBeforeFirstBossAndIncomplete() {
  console.log("scenario: trash before first boss waits for the claim; a bossless run uploads nothing; incomplete first boss does not drop held trash");
  const t = (sec) => Date.UTC(2026, 11, 7, 20, 0, 0) + sec * 1000;
  {
    const mock = await startContractMock();
    const s = newScenario("trash-claim");
    const logPath = path.join(s.logsDir, "WoWCombatLog-claim.txt");
    const header = `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Claim Zone",1\n`;
    const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base });
    try {
      const raid = await h.raidId();
      await waitFor(() => h.stdout.includes("waiting for a combat log"), 4000, "waiting log");
      fs.writeFileSync(logPath,
        header + contractTrashLines({ startMs: t(1), count: 20, label: "PreClaimTrash" }).join("\n") + "\n" +
        `${fmtLogTs(t(2))}  ENCOUNTER_START,1,"Claim Boss",1,5,310\n`);
      await sleep(1800);
      assert.equal(mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length, 0, "no trash before boss upload");
      assert.equal(mock.raids.size, 0, "no report before first boss upload");
      fs.appendFileSync(logPath, `${fmtLogTs(t(10))}  ENCOUNTER_END,1,"Claim Boss",1,5,1,8000\n`);
      await waitPullsMock(mock, raid, 1);
      const doc = await waitContractTrash(mock, raid, 1);
      assert.deepEqual(doc.trash.map((x) => x.n), [1]);
      assert.ok(mock.raids.get(raid).trash.get(1).raw.toString("utf8").includes("PreClaimTrash"));
      const pullReq = mock.requests.find((x) => x.method === "PUT" && x.url.includes("/pulls/"));
      const trashReq = mock.requests.find((x) => x.method === "PUT" && x.url.includes("/trash/"));
      assert.ok(pullReq && trashReq && pullReq.at <= trashReq.at, "claim happens first");
      h.assertRunning();
    } finally {
      await h.stop();
      await mock.close();
    }
  }
  {
    const mock = await startContractMock();
    const s = newScenario("trash-noboss");
    const logPath = path.join(s.logsDir, "WoWCombatLog-noboss.txt");
    const header = `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n${fmtLogTs(t(0))}  ZONE_CHANGE,310,"No Boss Zone",1\n`;
    fs.writeFileSync(logPath,
      header + contractTrashLines({ startMs: t(1), count: 20, label: "NoBossTrash" }).join("\n") + "\n" +
      `${fmtLogTs(t(2))}  ZONE_CHANGE,311,"Other Dungeon",1\n`);
    const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--from-start"] });
    try {
      await h.raidId();
      await sleep(1800);
      assert.equal(mock.raids.size, 0, "a run with no boss creates no report");
      assert.equal(mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length, 0, "bossless trash never uploads");
      h.assertRunning();
    } finally {
      await h.stop();
      await mock.close();
    }
  }
  {
    const mock = await startContractMock();
    const s = newScenario("trash-incomplete-first");
    const lines = [
      `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
      `${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Incomplete First Zone",1`,
      ...contractTrashLines({ startMs: t(1), count: 20, label: "BeforeIncomplete" }),
      `${fmtLogTs(t(2))}  ENCOUNTER_START,1,"Incomplete First",1,5,310`,
      ...contractTrashLines({ startMs: t(3), count: 20, label: "InsideIncomplete" }),
      ...contractTrashLines({ startMs: t(2 + 20 * 60 + 1), count: 20, label: "AfterStaleFirst" }),
      ...contractBossLines({ id: 2, boss: "Complete Second", startMs: t(2 + 20 * 60 + 2), endMs: t(2 + 20 * 60 + 10), mapId: 310 }),
    ];
    fs.writeFileSync(path.join(s.logsDir, "WoWCombatLog-incfirst.txt"), lines.join("\n") + "\n");
    const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--from-start"] });
    try {
      const raid = await h.raidId();
      await waitPullsMock(mock, raid, 1);
      const doc = await waitContractTrash(mock, raid, 2);
      assert.deepEqual(doc.trash.map((x) => x.n), [1, 2]);
      const r = mock.raids.get(raid);
      assert.ok(r.trash.get(1).raw.toString("utf8").includes("BeforeIncomplete"));
      assert.ok(r.trash.get(2).raw.toString("utf8").includes("AfterStaleFirst"));
      assert.ok(!r.trash.get(2).raw.toString("utf8").includes("InsideIncomplete"));
      h.assertRunning();
    } finally {
      await h.stop();
      await mock.close();
    }
  }
}

async function scenarioTrashUploadAndTrashCommand() {
  console.log("scenario: upload sends trash; old site 404 stops once; trash command fills missing safely alongside stream");
  const t = (sec) => Date.UTC(2026, 11, 3, 20, 0, 0) + sec * 1000;
  {
    const mock = await startContractMock();
    const s = newScenario("trash-upload");
    const lines = [
      `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
      `${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Upload Zone",1`,
      ...contractTrashLines({ startMs: t(1), count: 20, label: "UploadPre" }),
      ...contractBossLines({ id: 1, boss: "Upload Boss A", startMs: t(2), endMs: t(10) }),
      ...contractTrashLines({ startMs: t(11), count: 20, label: "UploadBetween" }),
      ...contractBossLines({ id: 2, boss: "Upload Boss B", startMs: t(12), endMs: t(20) }),
      ...contractTrashLines({ startMs: t(21), count: 20, label: "UploadAfter" }),
    ];
    const logPath = path.join(s.root, "upload-trash.txt");
    fs.writeFileSync(logPath, lines.join("\n") + "\n");
    try {
      const r = await runOnce(["upload", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      const raid = uniqueLinks(r.stdout)[0].split("/r/")[1];
      const doc = await waitContractTrash(mock, raid, 3);
      assert.deepEqual(doc.trash.map((x) => x.n), [1, 2, 3]);
      const stored = mock.raids.get(raid);
      assert.equal(stored.pulls.size, 2);
      assert.ok(stored.trash.get(1).raw.toString("utf8").includes("UploadPre"));
      assert.ok(stored.trash.get(2).raw.toString("utf8").includes("UploadBetween"));
      assert.ok(stored.trash.get(3).raw.toString("utf8").includes("UploadAfter"));
      const firstTrash = mock.requests.findIndex((x) => x.method === "PUT" && x.url.includes("/trash/"));
      const lastPull = mock.requests.map((x) => x.method === "PUT" && x.url.includes("/pulls/")).lastIndexOf(true);
      assert.ok(firstTrash > lastPull, "all boss uploads precede trash");
      for (const n of [1, 2, 3]) {
        const x = stored.trash.get(n);
        assert.equal(x.headers["x-trash-fingerprint"], createHash("sha256").update(x.raw).digest("hex"));
        assert.equal(Number(x.headers["x-trash-start-ms"]), x.startMs);
        assert.equal(Number(x.headers["x-trash-end-ms"]), x.endMs);
        assert.equal(Number(x.headers["x-trash-map"]), 310);
        assert.ok(!x.raw.toString("utf8").includes("ENCOUNTER_START"));
      }
    } finally {
      await mock.close();
    }
  }
  {
    const mock = await startContractMock({ oldSite: true });
    const s = newScenario("trash-upload-old");
    const lines = [
      `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
      `${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Old Site Zone",1`,
      ...contractTrashLines({ startMs: t(1), count: 20, label: "OldPre" }),
      ...contractBossLines({ id: 1, boss: "Old Boss", startMs: t(2), endMs: t(10) }),
      ...contractTrashLines({ startMs: t(11), count: 20, label: "OldBetween" }),
      ...contractTrashLines({ startMs: t(12), count: 20, label: "OldAfter" }),
    ];
    const logPath = path.join(s.root, "old-site.txt");
    fs.writeFileSync(logPath, lines.join("\n") + "\n");
    try {
      const r = await runOnce(["upload", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      const raid = uniqueLinks(r.stdout)[0].split("/r/")[1];
      assert.equal(mock.raids.get(raid).pulls.size, 1, "boss upload still succeeds on old site");
      assert.equal(mock.raids.get(raid).trash.size, 0);
      const trashPuts = mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/"));
      assert.equal(trashPuts.length, 1, "stops after first 404");
      const lines404 = r.stderr.split("\n").filter((l) => l.includes("404 not found"));
      assert.equal(lines404.length, 1, `one 404 log line, got: ${r.stderr}`);
    } finally {
      await mock.close();
    }
  }
  {
    const mock = await startContractMock();
    const s = newScenario("trash-command-concurrent");
    const header = `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Command Zone",1\n`;
    const boss1 = contractBossLines({ id: 1, boss: "Command Boss A", startMs: t(1), endMs: t(10) }).join("\n") + "\n";
    const tail = contractTrashLines({ startMs: t(11), count: 20, label: "TrashCollide" }).join("\n") + "\n" +
      contractBossLines({ id: 2, boss: "Command Boss B", startMs: t(12), endMs: t(20) }).join("\n") + "\n";
    const livePath = path.join(s.logsDir, "WoWCombatLog-live.txt");
    fs.writeFileSync(livePath, header + boss1);
    const fullPath = path.join(s.root, "full.txt");
    fs.writeFileSync(fullPath, header + boss1 + tail);
    const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--from-start"] });
    try {
      const raid = await h.raidId();
      await waitPullsMock(mock, raid, 1);
      await sleep(1300);
      const statePath = path.join(h.stateDir, "state");
      const stateBefore = fs.readFileSync(statePath);
      const mtimeBefore = fs.statSync(statePath).mtimeMs;
      const pendingBefore = listFilesRec(path.join(h.stateDir, "pending"));
      const trashPendingBefore = listFilesRec(path.join(h.stateDir, "trash-pending"));
      const dry = await runOnce(["trash", fullPath, "--url", mock.base, "--dry-run"], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(dry.code, 0, `${dry.stdout}\n${dry.stderr}`);
      assert.match(dry.stdout, /trash 1 for .*would upload raw=\d+ gzip=\d+ damage=20/);
      assert.equal(mock.requests.filter((x) => x.url.includes("/trash/")).length, 0, "dry run sends no trash");
      assert.deepEqual(fs.readFileSync(statePath), stateBefore, "helper trash did not rewrite stream state");
      assert.equal(fs.statSync(statePath).mtimeMs, mtimeBefore, "helper trash did not touch state mtime");
      assert.deepEqual(listFilesRec(path.join(h.stateDir, "pending")), pendingBefore);
      assert.deepEqual(listFilesRec(path.join(h.stateDir, "trash-pending")), trashPendingBefore);
      const r1 = await runOnce(["trash", fullPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(r1.code, 0, `${r1.stdout}\n${r1.stderr}`);
      assert.match(r1.stdout, /uploaded trash 1:/);
      const doc1 = await waitContractTrash(mock, raid, 1);
      assert.equal(doc1.trash.length, 1);
      const storedN1 = mock.raids.get(raid).trash.get(1);
      assert.ok(storedN1.raw.toString("utf8").includes("TrashCollide"));
      assert.equal(storedN1.fingerprint, createHash("sha256").update(storedN1.raw).digest("hex"));
      assert.deepEqual(fs.readFileSync(statePath), stateBefore, "helper trash did not rewrite stream state after upload");
      assert.deepEqual(listFilesRec(path.join(h.stateDir, "pending")), pendingBefore);
      assert.deepEqual(listFilesRec(path.join(h.stateDir, "trash-pending")), trashPendingBefore);
      const trashPutsAfterFirst = mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length;
      const r2 = await runOnce(["trash", s.logsDir, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot } });
      assert.equal(r2.code, 0, `${r2.stdout}\n${r2.stderr}`);
      assert.equal(mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length, trashPutsAfterFirst, "second trash run skips covered stretch");
      // Stream now sees the same stretch and sends the same n + fingerprint: idempotent, no 409.
      fs.appendFileSync(livePath, tail);
      await waitPullsMock(mock, raid, 2);
      await waitFor(() => mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/1")).length >= 2, 8000, "stream repeats same trash number");
      await sleep(600);
      const trashPuts = mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/1"));
      assert.ok(trashPuts.every((x) => x.headers["x-trash-fingerprint"] === storedN1.fingerprint), "same number has same fingerprint");
      assert.equal(mock.raids.get(raid).trash.size, 1, "concurrent stream/trash numbering never collides");
      assert.ok(!h.stderr.includes("409") && !h.stderr.includes("conflict"), `no conflict: ${h.stderr}`);
      h.assertRunning();
    } finally {
      await h.stop();
      await mock.close();
    }
  }
}

async function scenarioTrashNearCapGapSplit() {
  console.log("scenario: a near-32MiB trash stretch splits at a combat gap into two numbered stretches");
  const mock = await startContractMock();
  const s = newScenario("trash-cap");
  const t = (sec) => Date.UTC(2026, 11, 5, 20, 0, 0) + sec * 1000;
  const filler = "X".repeat(512 * 1024);
  const lines = [
    `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Cap Zone",1`,
  ];
  let ms = t(1);
  for (let i = 0; i < 48; i++) {
    lines.push(`${fmtLogTs(ms)}  SPELL_HEAL,Player-1,"Élara",0x511,0x80000000,Player-1,"Élara",0x511,0x80000000,1,"Filler",0x1,0,0,0,0,${filler}`);
    ms += 10;
  }
  lines.push(...contractTrashLines({ startMs: ms, count: 20, label: "BeforeGap" }));
  const gapAt = ms + 6000;
  lines.push(...contractTrashLines({ startMs: gapAt, count: 20, label: "AfterGap" }));
  lines.push(...contractBossLines({ id: 1, boss: "Cap Boss", startMs: gapAt + 1000, endMs: gapAt + 5000, mapId: 310 }));
  const logPath = path.join(s.root, "cap.txt");
  fs.writeFileSync(logPath, lines.join("\n") + "\n");
  try {
    const r = await runOnce(["upload", logPath, "--url", mock.base], { envExtra: { XDG_STATE_HOME: s.stateRoot }, timeoutMs: 60000 });
    assert.equal(r.code, 0, `${r.stdout.slice(-500)}\n${r.stderr.slice(-500)}`);
    const raid = uniqueLinks(r.stdout)[0].split("/r/")[1];
    const doc = await waitContractTrash(mock, raid, 2, 20000);
    assert.deepEqual(doc.trash.map((x) => x.n), [1, 2]);
    const stored = mock.raids.get(raid);
    const a = stored.trash.get(1).raw.toString("utf8");
    const b = stored.trash.get(2).raw.toString("utf8");
    assert.ok(a.includes("BeforeGap") && !a.includes("AfterGap"));
    assert.ok(b.includes("AfterGap") && !b.includes("BeforeGap"));
    assert.ok(a.length <= 32 * 1024 * 1024 && b.length <= 32 * 1024 * 1024);
    assert.equal(stored.trash.get(1).headers["x-trash-fingerprint"], createHash("sha256").update(stored.trash.get(1).raw).digest("hex"));
    assert.equal(stored.trash.get(2).headers["x-trash-fingerprint"], createHash("sha256").update(stored.trash.get(2).raw).digest("hex"));
  } finally {
    await mock.close();
  }
}

async function scenarioTrashResponseRulesAndNonBlocking() {
  console.log("scenario: trash 404 stops until restart; 409/429/503/413 handling; slow trash never blocks bosses");
  const t = (sec) => Date.UTC(2026, 11, 4, 20, 0, 0) + sec * 1000;
  {
    const mock = await startContractMock({ oldSite: true });
    const s = newScenario("trash-404");
    const lines = [
      `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
      `${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Old Stream Zone",1`,
      ...contractTrashLines({ startMs: t(1), count: 20, label: "OldStreamPre" }),
      ...contractBossLines({ id: 1, boss: "Old Stream A", startMs: t(2), endMs: t(10) }),
      ...contractTrashLines({ startMs: t(11), count: 20, label: "OldStreamBetween" }),
      ...contractBossLines({ id: 2, boss: "Old Stream B", startMs: t(12), endMs: t(20) }),
    ];
    fs.writeFileSync(path.join(s.logsDir, "WoWCombatLog-old.txt"), lines.join("\n") + "\n");
    const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--from-start"] });
    let raid;
    try {
      raid = await h.raidId();
      await waitPullsMock(mock, raid, 2);
      await waitFor(() => h.stderr.includes("404 not found"), 8000, "one 404 line");
      await sleep(1300);
      assert.equal(mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/")).length, 1, "only one trash attempt after 404");
      assert.equal(h.stderr.split("\n").filter((l) => l.includes("404 not found")).length, 1, "one line for 404");
      assert.equal(mock.raids.get(raid).trash.size, 0);
      h.assertRunning();
    } finally {
      await h.stop();
    }
    mock.oldSite = false;
    const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--resume"] });
    try {
      assert.equal(await h2.raidId(), raid);
      const doc = await waitContractTrash(mock, raid, 2, 15000);
      assert.deepEqual(doc.trash.map((x) => x.n), [1, 2]);
      assert.ok(!h2.stderr.includes("404 not found"));
      h2.assertRunning();
    } finally {
      await h2.stop();
      await mock.close();
    }
  }
  {
    const mock = await startContractMock();
    const s = newScenario("trash-responses");
    const lines = [
      `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
      `${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Response Zone",1`,
      ...contractBossLines({ id: 1, boss: "Resp A", startMs: t(1), endMs: t(10) }),
      ...contractTrashLines({ startMs: t(11), count: 20, label: "RespTrash1" }),
      ...contractBossLines({ id: 2, boss: "Resp B", startMs: t(12), endMs: t(20) }),
    ];
    fs.writeFileSync(path.join(s.logsDir, "WoWCombatLog-resp.txt"), lines.join("\n") + "\n");
    mock.trashNextResponses.push(
      { status: 409, body: { error: "no boss upload yet" } },
      { status: 503, headers: { "Retry-After": "1" }, body: { error: "busy" } },
    );
    const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--from-start"] });
    try {
      const raid = await h.raidId();
      await waitPullsMock(mock, raid, 2);
      await waitContractTrash(mock, raid, 1, 15000);
      assert.ok(h.stderr.includes("waiting for the report's first boss upload"));
      assert.ok(h.stderr.includes("retrying"));
      // Next stretch: 429 then success.
      mock.trashNextResponses.push({ status: 429, headers: { "Retry-After": "1" }, body: { error: "slow down" } });
      fs.appendFileSync(path.join(s.logsDir, "WoWCombatLog-resp.txt"),
        contractTrashLines({ startMs: t(21), count: 20, label: "RespTrash2" }).join("\n") + "\n" +
        contractBossLines({ id: 3, boss: "Resp C", startMs: t(22), endMs: t(30) }).join("\n") + "\n");
      await waitPullsMock(mock, raid, 3);
      await waitContractTrash(mock, raid, 2, 15000);
      // 409 number conflict moves the stretch to failed, boss still uploads.
      mock.trashNextResponses.push({ status: 409, body: { error: "trash number conflicts with a different stretch" } });
      fs.appendFileSync(path.join(s.logsDir, "WoWCombatLog-resp.txt"),
        contractTrashLines({ startMs: t(31), count: 20, label: "RespTrash3" }).join("\n") + "\n" +
        contractBossLines({ id: 4, boss: "Resp D", startMs: t(32), endMs: t(40) }).join("\n") + "\n");
      await waitPullsMock(mock, raid, 4);
      const failed3 = path.join(h.stateDir, "failed", `${raid}-trash-3.txt.gz`);
      await waitFor(() => fs.existsSync(failed3), 8000, "conflict trash kept locally");
      assert.equal(mock.requests.filter((x) => x.method === "PUT" && x.url.includes("/trash/3")).length, 1, "conflict not retried");
      // 413 moves to failed like pulls, boss still uploads.
      mock.trashNextResponses.push({ status: 413, body: { error: "compressed trash exceeds 8 MiB" } });
      fs.appendFileSync(path.join(s.logsDir, "WoWCombatLog-resp.txt"),
        contractTrashLines({ startMs: t(41), count: 20, label: "RespTrash4" }).join("\n") + "\n" +
        contractBossLines({ id: 5, boss: "Resp E", startMs: t(42), endMs: t(50) }).join("\n") + "\n");
      await waitPullsMock(mock, raid, 5);
      const failed4 = path.join(h.stateDir, "failed", `${raid}-trash-4.txt.gz`);
      await waitFor(() => fs.existsSync(failed4), 8000, "413 trash kept locally");
      assert.ok(h.stderr.includes("413"));
      h.assertRunning();
    } finally {
      await h.stop();
      await mock.close();
    }
  }
  {
    const mock = await startContractMock();
    const s = newScenario("trash-slow");
    const live = path.join(s.logsDir, "WoWCombatLog-slow.txt");
    const header = `${fmtLogTs(t(0))}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n${fmtLogTs(t(0))}  ZONE_CHANGE,310,"Slow Zone",1\n`;
    fs.writeFileSync(live, header + contractBossLines({ id: 1, boss: "Slow A", startMs: t(1), endMs: t(10) }).join("\n") + "\n");
    const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, url: mock.base, args: ["--from-start"] });
    try {
      const raid = await h.raidId();
      await waitPullsMock(mock, raid, 1);
      mock.trashDelayMs = 5000;
      fs.appendFileSync(live,
        contractTrashLines({ startMs: t(11), count: 20, label: "SlowTrash" }).join("\n") + "\n" +
        contractBossLines({ id: 2, boss: "Slow B", startMs: t(12), endMs: t(20) }).join("\n") + "\n");
      await waitPullsMock(mock, raid, 2);
      await waitFor(() => mock.requests.some((x) => x.method === "PUT" && x.url.includes("/trash/1")), 8000, "slow trash request started");
      const started = Date.now();
      fs.appendFileSync(live, contractBossLines({ id: 3, boss: "Slow C", startMs: t(21), endMs: t(30) }).join("\n") + "\n");
      await waitPullsMock(mock, raid, 3, 3500);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 3500, `boss upload was not delayed by slow trash (${elapsed}ms)`);
      assert.equal(mock.trashResponseCount, 0, "boss upload landed while trash response was still in flight");
      await waitFor(() => mock.trashResponseCount >= 1, 9000, "slow trash response completes");
      h.assertRunning();
    } finally {
      await h.stop();
      await mock.close();
    }
  }
}


async function scenarioStreamLootPermanentAndTemporary() {
  console.log("scenario: stream loot backs off and gives up once on permanent 400/403/404/409; temporary 503 still retries");
  const t0Base = Date.UTC(2026, 11, 6, 20, 0, 0);
  for (const status of [400, 403, 404, 409]) {
    const mock = await startContractMock();
    mock.lootNextResponses = Array.from({ length: 12 }, () => ({ status, body: { error: `loot refused ${status}` } }));
    const g = makeGame(`loot-giveup-${status}`);
    const logPath = path.join(g.logsDir, `WoWCombatLog-${status}.txt`);
    const t0 = t0Base + status * 60000;
    fs.writeFileSync(logPath, inventedLog({
      zone: `GiveUp Zone ${status}`, mapId: 101, server: 7001, uid: 5001,
      boss: `GiveUp Boss ${status}`, startMs: t0, durationMs: 60000, success: 1, id: 1,
    }));
    const killSec = Math.floor((t0 + 60000) / 1000);
    writeOFA(g, [{
      t0: killSec - 60, ts: killSec, last: killSec + 120,
      kills: [{ name: `GiveUp Boss ${status}`, duration: 0 }],
      rolls: [{ t: killSec + 2, id: 9000 + status, name: `Loot ${status}`, quality: 3, winner: "Élara", rollID: 1, players: [{ name: "Élara", cls: "MAGE", choice: "need", roll: 90 }] }],
    }]);
    const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: mock.base, args: ["--from-start"] });
    try {
      const raid = await h.raidId();
      await waitPullsMock(mock, raid, 1);
      await waitFor(() => mock.requests.filter((x) => x.method === "PUT" && /\/loot$/.test(x.url)).length >= 3, 9000,
        `three permanent loot attempts for ${status}`);
      await sleep(3500);
      const count = mock.requests.filter((x) => x.method === "PUT" && /\/loot$/.test(x.url)).length;
      assert.equal(count, 3, `gave up after 3 attempts for ${status}, got ${count}`);
      const lines = h.stderr.split("\n").filter((l) => l.includes("giving up loot"));
      assert.equal(lines.length, 1, `one give-up line for ${status}: ${h.stderr}`);
      assert.ok(lines[0].includes(`HTTP ${status}`), lines[0]);
      h.assertRunning();
    } finally {
      await h.stop();
      await mock.close();
    }
  }
  {
    const mock = await startContractMock();
    mock.lootNextResponses = [
      { status: 503, headers: { "Retry-After": "1" }, body: { error: "busy" } },
      { status: 429, headers: { "Retry-After": "1" }, body: { error: "slow down" } },
    ];
    const g = makeGame("loot-temp");
    const t0 = t0Base + 10 * 60000;
    const logPath = path.join(g.logsDir, "WoWCombatLog-temp.txt");
    fs.writeFileSync(logPath, inventedLog({
      zone: "Temp Loot Zone", mapId: 101, server: 7001, uid: 5001,
      boss: "Temp Loot Boss", startMs: t0, durationMs: 60000, success: 1, id: 1,
    }));
    const killSec = Math.floor((t0 + 60000) / 1000);
    writeOFA(g, [{
      t0: killSec - 60, ts: killSec, last: killSec + 120,
      kills: [{ name: "Temp Loot Boss", duration: 0 }],
      rolls: [{ t: killSec + 2, id: 9111, name: "Temp Loot Drop", quality: 3, winner: "Élara", rollID: 2, players: [{ name: "Élara", cls: "MAGE", choice: "need", roll: 80 }] }],
    }]);
    const h = startHelper({ logsDir: g.logsDir, stateRoot: g.stateRoot, url: mock.base, args: ["--from-start"] });
    try {
      const raid = await h.raidId();
      await waitPullsMock(mock, raid, 1);
      await waitFor(() => mock.requests.filter((x) => x.method === "PUT" && /\/loot$/.test(x.url)).length >= 3, 15000,
        "temporary loot errors retried until success");
      await waitFor(() => h.stdout.includes("loot uploaded:"), 5000, "temporary loot eventually succeeds");
      assert.ok(!h.stderr.includes("giving up loot"));
      h.assertRunning();
    } finally {
      await h.stop();
      await mock.close();
    }
  }
}

async function main() {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "helper-e2e-"));
  const port = await getFreePort();
  const persistDir = path.join(tempRoot, "wrangler-state");
  server = await spawnWrangler(port, persistDir);
  const scenarios = [
    scenarioPreExisting,
    scenarioChunkSplit,
    scenarioReloadHeader,
    scenarioTruncation,
    scenarioNewerFile,
    scenarioIncompletePulls,
    scenarioMissingEndFileSwitch,
    scenarioRestartMidRaid,
    scenarioCrashBetweenClaimAndStateUpdate,
    scenarioNewAndExpiredRaid,
    scenarioRotationOldPendingKey,
    scenarioOldVersionState,
    scenarioOversizedGzip,
    scenarioPullNumberLimit,
    scenarioCliErrors,
    scenarioUploadInputHandling,
    scenarioUploadOneAndDuplicate,
    scenarioUploadSeveralSessions,
    scenarioUploadWhileStreamRuns,
    scenario429ThenSuccess,
    scenarioUploadClosed,
    scenarioStreamClosedKeepsPending,
    scenarioWrongKey,
    scenarioUploadsRequireHeaders,
    scenarioServerDownThenBack,
    scenario4xx,
    scenarioNewRaidSkipsStartupPulls,
    scenarioFromStartWithState,
    scenarioDefaultHintAndResumeAfterUnusedNewStart,
    scenarioResumeAfter4HoursAndTwice,
    scenarioResumeErrors,
    scenarioCrashMidFightThenResume,
    scenarioPendingOlderReportResume,
    scenarioRunSplitRulesUploadParity,
    scenarioStreamSplitsAndSummary,
    scenarioIncompletePullDoesNotAffectSplitting,
    scenarioSplitWhileServerDown,
    scenarioCtrlCRightAfterSplit,
    scenarioResumeAcrossSplitAndOldState,
    scenarioResumeAfterSplitUnclaimed,
    scenarioUploadDuplicateAfterSplit,
    scenarioLootUploadCommandsAndShrink,
    scenarioLootStreamLateAndSplit,
    scenarioLootWaitsForPendingKill,
    scenarioLootPullMovesFromNullToBoss,
    scenarioLootTimezoneDst,
    scenarioLootMergedAddonRunSplit,
    scenarioAddonLiveLogBlocksAndRestart,
    scenarioAddonPendingKillBeforeUpload,
    scenarioAddonSavedVariablesAndCrossSourceDedupe,
    scenarioAddonMapVisitMatching,
    scenarioOverlapEncounters,
    scenarioOverlapPresenceLootSplit,
    scenarioOverlapRestartNoDuplicates,
    scenarioLootUnicode,
    scenarioTrashContractTarget,
    scenarioTrashStreamCutRules,
    scenarioTrashRestartMatrix,
    scenarioTrashFillNumberOverlapAndLive,
    scenarioTrashLegacyStateResume,
    scenarioTrashLegacyResumeExistingSite,
    scenarioTrashBeforeFirstBossAndIncomplete,
    scenarioTrashUploadAndTrashCommand,
    scenarioTrashResponseRulesAndNonBlocking,
    scenarioTrashNearCapGapSplit,
    scenarioStreamLootPermanentAndTemporary,
    scenarioCurlrcDisable,
    scenarioOversized,
    scenarioSignalIdleAndBeforeFight,
    scenarioSignalAfterUpload,
    scenarioSignalDuringSlowUpload,
    scenarioSignalServerDownAndNextStart,
    scenarioSecondCtrlC,
    scenarioParityFixtures,
    scenarioRosterParity,
    scenarioHeartbeatGrowth,
    scenarioHeartbeatDeadServerSilent,
    scenarioPresenceDeadServerSilent,
    scenarioPresenceAddonLifecycle,
    scenarioPresenceTwoPlayersFallbackStaleAndKilled,
    scenarioPresenceUnicodeRoundTrip,
    scenarioPresenceOldZoneChange,
    scenarioPresenceRetryPolicy,
    scenarioReportLiveStopsAfterLeavingInstance,
  ];
  const only = process.env.E2E_ONLY ? process.env.E2E_ONLY.split(",").map((x) => x.trim()).filter(Boolean) : null;
  for (const fn of scenarios) {
    if (only && !only.includes(fn.name)) continue;
    await fn();
    console.log(`  ok: ${fn.name}`);
  }
}

try {
  await main();
  console.log("all e2e scenarios passed");
} catch (err) {
  console.error("e2e failed:", err?.stack || err);
  process.exitCode = 1;
} finally {
  for (const h of [...activeHelpers]) {
    try { await h.stop(); } catch {}
  }
  for (const fake of [...fakeServers]) {
    try { await fake.close(); } catch {}
  }
  if (server) {
    try { await server.stop(); } catch {}
  }
  if (tempRoot) {
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
}
