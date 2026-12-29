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

async function listPulls(raidId) {
  const res = await fetch(`${server.base}/api/raids/${raidId}`);
  assert.equal(res.status, 200);
  return (await res.json()).pulls;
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
  const second = fixture("spans");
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
    fs.writeFileSync(tmpReplacement, first);
    fs.renameSync(tmpReplacement, logPath);
    await waitFor(() => h.stderr.includes("replaced"), 4000, "replacement warning");
    const pulls3 = await waitPulls(raid, 3);
    assert.deepEqual(pulls3.map((p) => p.pull), [1, 2, 3]);
    assertParsedMatches("replacement pull matches full parse", await getParsed(raid, 3), first);
  } finally {
    await h.stop();
  }
}

async function scenarioNewerFile() {
  console.log("scenario: newer log file appears");
  const s = newScenario("newer");
  const oldBytes = fixture("forever");
  const newBytes = fixture("spans");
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
  const second = fixture("spans");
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
  const second = fixture("spans");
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
  const next = fixture("spans");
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
  const second = fixture("spans");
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
  assert.ok(!fs.existsSync(path.join(stateRoot, "combatscribe-live-helper")), "upload does not touch stream state");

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
    assert.ok(!fs.existsSync(path.join(stateRoot, "combatscribe-live-helper")));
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
  const secondSession = Buffer.from(fixture("acl").toString("utf8").split('"Shadowfang Keep"').join('"Second Session Zone"'), "utf8");
  const logBytes = Buffer.concat([fixture("reload"), Buffer.from("\n"), secondSession]);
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
  const second = fixture("spans");
  const third = fixture("acl");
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
  const second = fixture("spans");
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
    const second = fixture("spans");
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
  const second = fixture("spans");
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
  const second = fixture("spans");
  const third = fixture("acl");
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
  const second = fixture("spans");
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
  const second = fixture("spans");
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
    writeChunk(logPath3, fixture("spans"));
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
      assertParsedMatches("pending pull uploaded on next start", await getParsed(raid3, 2), fixture("spans"));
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
  const sessions = await (await fetch(`${server.base}/api/sessions?limit=50`)).json();
  assert.deepEqual(sessions.sessions.find((x) => x.raidId === raid).roster, helperRoster, "session roster union");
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
    let sessions = await (await fetch(`${server.base}/api/sessions?limit=50`)).json();
    let found = sessions.sessions.find((x) => x.raidId === raid);
    assert.equal(found.heartbeatAt, null, "old static log sends no heartbeat");
    assert.equal(found.live, false);
    writeChunk(logPath, fixture("spans"));
    await waitPulls(raid, 2);
    await waitFor(async () => {
      const body = await (await fetch(`${server.base}/api/sessions?limit=50`)).json();
      const rec = body.sessions.find((x) => x.raidId === raid);
      return !!(rec && rec.live && rec.heartbeatAt > 0);
    }, 8000, "live heartbeat after log growth");
    sessions = await (await fetch(`${server.base}/api/sessions?limit=50`)).json();
    found = sessions.sessions.find((x) => x.raidId === raid);
    assert.equal(found.heartbeatEnded, false);
    assert.ok(found.lastBossEndMs > found.startMs);
    h.assertRunning();
    h.signal("SIGINT");
    const res = await h.waitExit(8000);
    assert.equal(res.code, 0, `exit 0, stderr=${h.stderr}`);
    await waitFor(async () => {
      const body = await (await fetch(`${server.base}/api/sessions?limit=50`)).json();
      const rec = body.sessions.find((x) => x.raidId === raid);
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
    writeChunk(logPath, fixture("spans"));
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
  ];
  for (const fn of scenarios) {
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
