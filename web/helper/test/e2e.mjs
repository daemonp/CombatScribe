// End-to-end test for the combatscribe-live helper.
//
// Public log fixtures are read (never executed) from FIXTURES_DIR:
//   sylvanai/tests/fixtures/logs/...  (MIT, see sylvanai/LICENSE)
//   wowdps/crates/core/fixtures/...   (MIT / Apache-2.0, see wowdps/LICENSE-*)
//
// It writes them into temporary directories in chunks and uploads to a
// local wrangler dev using a dummy token.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash } from "node:crypto";
import { exampleConfig } from "../../worker/test/config.mjs";
import zlib from "node:zlib";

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

const TOKEN = "helper-e2e-dummy-token-7c41";
const WRONG_TOKEN = "helper-e2e-wrong-token-0000";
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

async function spawnWrangler(port, persistDir) {
  const inspectorPort = await getFreePort();
  const testConfig = exampleConfig();
  delete testConfig.$schema;
  if (testConfig.dev) delete testConfig.dev.host;
  delete testConfig.routes;
  delete testConfig.account_id;
  if (testConfig.assets && testConfig.assets.directory) {
    testConfig.assets.directory = path.resolve(workerDir, testConfig.assets.directory);
  }
  testConfig.main = path.join(workerDir, "src", "index.ts");
  const configPath = path.join(path.dirname(persistDir), "wrangler.test.json");
  fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2));
  const child = spawn(
    wranglerBin,
    [
      "dev",
      "--config", configPath,
      "--ip", "127.0.0.1",
      "--port", String(port),
      "--inspector-port", String(inspectorPort),
      "--log-level", "none",
      "--show-interactive-dev-session=false",
      "--persist-to", persistDir,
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
  return { base, port, persistDir, child, stop };
}

let server;
let activeHelpers = new Set();
let tempRoot;

function startHelper({ logsDir, stateRoot, tokenFile, url, args = [], envExtra = {} }) {
  const child = spawn(
    helperBin,
    [logsDir, "--url", url, "--token-file", tokenFile, ...args],
    {
      env: { ...process.env, XDG_STATE_HOME: stateRoot, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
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
  activeHelpers.add(h);
  h.raidId = async function raidId() {
    await waitFor(() => /\/r\/[0-9a-f]{32}/.test(h.stdout), 5000, "report link");
    const m = h.stdout.match(/\/r\/([0-9a-f]{32})/);
    return m[1];
  };
  h.stop = async function stop() {
    activeHelpers.delete(h);
    if (child.exitCode !== null) return;
    try { child.kill("SIGTERM"); } catch {}
    for (let i = 0; i < 30 && child.exitCode === null; i++) await sleep(100);
    if (child.exitCode === null) {
      try { child.kill("SIGKILL"); } catch {}
      await sleep(150);
    }
  };
  h.assertRunning = function assertRunning() {
    assert.equal(h.child.exitCode, null, `helper exited unexpectedly\nstdout:\n${h.stdout}\nstderr:\n${h.stderr}`);
  };
  return h;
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

async function getRawParse(raidId, n) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}/raw`);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(res.status, 200, `GET raw pull ${n}: ${res.status} ${buf.toString("utf8").slice(0, 200)}`);
  assert.equal(res.headers.get("content-encoding"), null);
  const raw = zlib.gunzipSync(buf);
  return { raw, parsed: parseFull(raw) };
}

async function getParsed(raidId, n) {
  return (await getRawParse(raidId, n)).parsed;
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
  const tokenFile = path.join(root, "token.txt");
  fs.writeFileSync(tokenFile, TOKEN + "\n", { mode: 0o600 });
  fs.chmodSync(tokenFile, 0o600);
  const wrongTokenFile = path.join(root, "wrong-token.txt");
  fs.writeFileSync(wrongTokenFile, WRONG_TOKEN + "\n", { mode: 0o600 });
  fs.chmodSync(wrongTokenFile, 0o600);
  return { root, logsDir, stateRoot, tokenFile, wrongTokenFile };
}

function writeChunk(filePath, chunk, flags = "a") {
  fs.writeFileSync(filePath, chunk, { flag: flags });
}

// ---------------------------------------------------------------------------

async function scenarioPreExisting() {
  console.log("scenario: pre-existing pulls ignored without --from-start, uploaded with it, path with spaces");
  const s = newScenario("preexisting");
  const fixtureBytes = fixture("forever");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  fs.writeFileSync(logPath, fixtureBytes);

  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  try {
    const raid1 = await h1.raidId();
    const m = h1.stdout.match(/\/r\/([0-9a-f]{32})/);
    assert.ok(m, "report link printed at start");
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
    tokenFile: s.tokenFile,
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
    assert.ok(!h2.stdout.includes(TOKEN) && !h2.stderr.includes(TOKEN), "token absent from output");
    const stateDir = h2.stateDir;
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    const stateFile = path.join(stateDir, "state");
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
    await sleep(1300);
    const stateMtime = fs.statSync(stateFile).mtimeMs;
    await sleep(1500);
    assert.equal(fs.statSync(stateFile).mtimeMs, stateMtime, "idle poll does not rewrite the state file");
    for (const f of listFilesRec(stateDir)) {
      assert.ok(!fs.readFileSync(f).toString("utf8").includes(TOKEN), `token absent from state file ${path.basename(f)}`);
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
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  try {
    const raid = await h.raidId();
    await waitFor(() => h.stdout.includes("waiting for a combat log"), 4000, "waiting message");
    // Split inside the first multi-byte UTF-8 character.
    let utf8Split = bytes.findIndex((b) => b >= 0xc2);
    assert.ok(utf8Split > 0, "fixture has a non-ASCII character");
    writeChunk(logPath, bytes.subarray(0, utf8Split + 1), "w");
    await sleep(1300);
    assert.deepEqual(await listPulls(raid), []);
    // Split in the middle of a later line, before the encounter end line.
    let endLine = bytes.indexOf(Buffer.from("ENCOUNTER_END"));
    assert.ok(endLine > utf8Split);
    let midLineSplit = endLine + Math.floor((bytes.indexOf(Buffer.from("\n"), endLine) - endLine) / 2);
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
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, bytes.subarray(0, 4096), "w");
    await sleep(300);
    writeChunk(logPath, bytes.subarray(4096));
    const pulls = await waitPulls(raid, 1);
    await sleep(1200);
    assert.equal((await listPulls(raid)).length, 1, "reload header must not split the encounter");
    assert.deepEqual(pulls.map((p) => p.pull), [1]);
    const parsed = await getParsed(raid, 1);
    assertParsedMatches("reload pull matches full-log parse", parsed, bytes);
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
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, first, "w");
    await waitPulls(raid, 1);
    const p1 = await getParsed(raid, 1);
    assertParsedMatches("first pull matches full parse", p1, first);
    fs.truncateSync(logPath, 0);
    await sleep(1400);
    assert.ok(h.stderr.includes("truncated"), `expected truncation warning, got: ${h.stderr}`);
    writeChunk(logPath, second, "w");
    const pulls = await waitPulls(raid, 2);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2]);
    const p2 = await getParsed(raid, 2);
    assertParsedMatches("post-truncation pull matches full parse", p2, second);
    // Same-name replacement (new inode) also restarts from the top.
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
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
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

async function scenarioMissingEndNewStart() {
  console.log("scenario: missing ENCOUNTER_END closed by a new ENCOUNTER_START");
  const s = newScenario("missing-end");
  const full = fixture("forever");
  const lines = full.toString("utf8").split("\n");
  const withoutEnd = lines.filter((l) => !l.includes("ENCOUNTER_END")).join("\n");
  const combined = Buffer.from(withoutEnd + (withoutEnd.endsWith("\n") ? "" : "\n") + full.toString("utf8"), "utf8");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, combined, "w");
    const pulls = await waitPulls(raid, 2);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2]);
    const p2 = await getParsed(raid, 2);
    assertParsedMatches("second pull after missing END matches full parse", p2, full);
    assert.ok(h.stderr.includes("too big") === false);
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
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  try {
    const raid = await h.raidId();
    await waitFor(() => h.stdout.includes("waiting for a combat log"), 4000, "waiting message");
    writeChunk(oldPath, unfinished, "w");
    await sleep(1400);
    assert.deepEqual(await listPulls(raid), []);
    writeChunk(newPath, newBytes, "w");
    const pulls = await waitPulls(raid, 2);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2]);
    assertParsedMatches("new file pull after unfinished old matches full parse", await getParsed(raid, 2), newBytes);
  } finally {
    await h.stop();
  }
}

async function scenarioRestartMidRaid() {
  console.log("scenario: restart mid-raid continues same raid without duplicating or skipping");
  const s = newScenario("restart");
  const first = fixture("forever");
  const second = fixture("spans");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  let raid;
  try {
    raid = await h1.raidId();
    writeChunk(logPath, first, "w");
    await waitPulls(raid, 1);
  } finally {
    await h1.stop();
  }
  writeChunk(logPath, second);
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  try {
    const raid2 = await h2.raidId();
    assert.equal(raid2, raid, "same raid id after restart");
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

async function scenarioNewAndExpiredRaid() {
  console.log("scenario: --new forces a new raid; expired last pull starts a new raid");
  const s = newScenario("new-expired");
  const first = fixture("forever");
  const second = fixture("spans");
  const third = fixture("acl");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  let raid1;
  try {
    raid1 = await h1.raidId();
    writeChunk(logPath, first, "w");
    await waitPulls(raid1, 1);
  } finally {
    await h1.stop();
  }
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base, args: ["--new"] });
  let raid2;
  try {
    raid2 = await h2.raidId();
    assert.notEqual(raid2, raid1, "--new forces a new raid id");
    writeChunk(logPath, second);
    await waitPulls(raid2, 1);
    assertParsedMatches("new raid pull matches full parse", await getParsed(raid2, 1), second);
  } finally {
    await h2.stop();
  }
  // A pull that finished while the helper was down must be skipped by the
  // new (expired) raid.
  const missed = fixture("reload");
  writeChunk(logPath, missed);
  // Make the saved last-pull time old, then restart without --new.
  const stateFile = path.join(s.stateRoot, "combatscribe-live-helper", "state");
  const stateText = fs.readFileSync(stateFile, "utf8").replace(/last_pull_sec=\d+/, "last_pull_sec=1");
  fs.writeFileSync(stateFile, stateText);
  const h3 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  try {
    const raid3 = await h3.raidId();
    assert.notEqual(raid3, raid2, "expired last pull starts a new raid id");
    await sleep(2300);
    assert.deepEqual(await listPulls(raid3), [], "expired new raid skips pulls already finished at startup");
    writeChunk(logPath, third);
    await waitPulls(raid3, 1);
    assertParsedMatches("post-expiry pull matches full parse", await getParsed(raid3, 1), third);
  } finally {
    await h3.stop();
  }
}

async function scenarioOversizedGzip() {
  console.log("scenario: gzipped pull over 8 MiB is rejected clearly");
  const s = newScenario("oversized-gzip");
  const base = fixture("forever");
  const next = fixture("spans");
  const lines = base.toString("utf8").split("\n");
  const startIdx = lines.findIndex((l) => l.includes("ENCOUNTER_START"));
  // ~12 MB of base64 text under the 32 MiB raw cap, but over 8 MiB compressed.
  const noisy = randomBytes(9000000).toString("base64");
  assert.ok(noisy.length < 32 * 1024 * 1024);
  const gzHeavy = [...lines.slice(0, startIdx + 1), noisy, ...lines.slice(startIdx + 1)];
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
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
  const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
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
  const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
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

async function runOnce(args, envExtra = {}) {
  const child = spawn(helperBin, args, {
    env: { ...process.env, ...envExtra },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => { stdout += d.toString(); });
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  const code = await Promise.race([
    new Promise((resolve) => child.on("exit", (c) => resolve(c))),
    sleep(5000).then(() => {
      try { child.kill("SIGKILL"); } catch {}
      return -1;
    }),
  ]);
  return { code, stdout, stderr };
}

async function scenarioCliErrors() {
  console.log("scenario: CLI validation errors are clear and never print the token");
  const s = newScenario("cli-errors");
  const stateRoot = path.join(s.root, "cli-state");
  fs.mkdirSync(stateRoot);
  let r = await runOnce([path.join(s.logsDir, "missing"), "--url", server.base, "--token-file", s.tokenFile], { XDG_STATE_HOME: stateRoot });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /cannot access Logs directory/);
  r = await runOnce([s.logsDir, "--url", server.base, "--token-file", path.join(s.root, "no-token")], { XDG_STATE_HOME: stateRoot });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /cannot read token file/);
  r = await runOnce([s.logsDir, "--url", "http://example.test", "--token-file", s.tokenFile], { XDG_STATE_HOME: stateRoot });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--url must use https/);
  r = await runOnce([s.logsDir, "--token-file", s.tokenFile], { XDG_STATE_HOME: stateRoot });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /missing --url/);
  for (const out of [r.stdout, r.stderr]) {
    assert.ok(!out.includes(TOKEN));
  }
}

async function scenarioServerDownThenBack() {
  console.log("scenario: server down then back, queued pulls uploaded in order");
  const s = newScenario("server-down");
  const first = fixture("forever");
  const second = fixture("spans");
  const third = fixture("acl");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  let raid;
  try {
    raid = await h.raidId();
    writeChunk(logPath, first, "w");
    await waitPulls(raid, 1);
    await server.stop();
    // Queue two pulls while the server is down; log reading must continue.
    writeChunk(logPath, second);
    await waitFor(() => {
      const pendingDir = path.join(h.stateDir, "pending", raid);
      return fs.existsSync(pendingDir) && fs.readdirSync(pendingDir).filter((f) => f.endsWith(".txt.gz")).length === 1;
    }, 6000, "first pending pull while server down");
    writeChunk(logPath, third);
    await waitFor(() => {
      const pendingDir = path.join(h.stateDir, "pending", raid);
      return fs.existsSync(pendingDir) && fs.readdirSync(pendingDir).filter((f) => f.endsWith(".txt.gz")).length === 2;
    }, 6000, "second pending pull while server down");
    // Drop the sidecar metadata to simulate pending files left by an older helper;
    // they must still upload (as owner uploads with unknown summary metadata).
    const pendingDir = path.join(h.stateDir, "pending", raid);
    for (const f of fs.readdirSync(pendingDir)) {
      if (f.endsWith(".meta")) fs.rmSync(path.join(pendingDir, f));
    }
    h.assertRunning();
    assert.ok(/upload of pull 2 failed/.test(h.stderr), "retry failure reported");
    server = await spawnWrangler(server.port, server.persistDir);
    const pulls = await waitPulls(raid, 3, 20000);
    assert.deepEqual(pulls.map((p) => p.pull), [1, 2, 3]);
    assert.equal(pulls[0].result, "kill");
    assert.ok(pulls[0].durationMs > 0);
    assert.equal(pulls[1].result, "", "old-helper pending pull result stays unknown");
    assert.equal(pulls[1].durationMs, null, "old-helper pending pull duration stays unknown");
    assert.equal(pulls[2].result, "", "old-helper pending pull result stays unknown");
    assertParsedMatches("pull 2 after server returns", await getParsed(raid, 2), second);
    assertParsedMatches("pull 3 after server returns", await getParsed(raid, 3), third);
    await waitFor(() => {
      const pendingDir = path.join(h.stateDir, "pending", raid);
      return !fs.existsSync(pendingDir) || fs.readdirSync(pendingDir).length === 0;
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
  // A base path that returns 404 from the Worker, without using an auth error.
  const badBase = `${server.base}/not-an-api`;
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: badBase });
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
  console.log("scenario: new raid (--new) skips pulls finished at startup, including a newer log");
  // Same saved log has a pull appended while the helper is stopped.
  {
    const s = newScenario("new-skip-same-log");
    const first = fixture("forever");
    const missed = fixture("spans");
    const later = fixture("reload");
    const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
    const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
    let raid1;
    try {
      raid1 = await h1.raidId();
      writeChunk(logPath, first, "w");
      await waitPulls(raid1, 1);
    } finally {
      await h1.stop();
    }
    writeChunk(logPath, missed);
    const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base, args: ["--new"] });
    try {
      const raid2 = await h2.raidId();
      assert.notEqual(raid2, raid1);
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
  // Saved log finished, newer log already exists at startup.
  {
    const s = newScenario("new-skip-newer-log");
    const first = fixture("forever");
    const newer = fixture("spans");
    const later = fixture("reload");
    const oldPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
    const newPath = path.join(s.logsDir, "WoWCombatLog-2.txt");
    const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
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
    const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base, args: ["--new"] });
    try {
      const raid2 = await h2.raidId();
      assert.notEqual(raid2, raid1);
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
  // Saved log with a saved offset and a pull appended while stopped.
  {
    const s = newScenario("from-start-same-log");
    const first = fixture("forever");
    const second = fixture("spans");
    const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
    const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
    let raid1;
    try {
      raid1 = await h1.raidId();
      writeChunk(logPath, first, "w");
      await waitPulls(raid1, 1);
    } finally {
      await h1.stop();
    }
    writeChunk(logPath, second);
    const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base, args: ["--from-start"] });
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
  // Newer log already exists at startup.
  {
    const s = newScenario("from-start-newer-log");
    const first = fixture("forever");
    const newer = fixture("spans");
    const oldPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
    const newPath = path.join(s.logsDir, "WoWCombatLog-2.txt");
    const h1 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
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
    const h2 = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base, args: ["--from-start"] });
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

async function scenarioWrongTokenRecovery() {
  console.log("scenario: 401/403 keeps pulls pending, rereads token file, uploads in order after correction");
  const s = newScenario("wrong-token");
  const first = fixture("forever");
  const second = fixture("spans");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.wrongTokenFile, url: server.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, first, "w");
    await waitFor(() => h.stderr.includes("ingest token was rejected"), 8000, "token rejected message");
    const pendingDir = path.join(h.stateDir, "pending", raid);
    await waitFor(() => fs.existsSync(pendingDir) && fs.readdirSync(pendingDir).filter((f) => f.endsWith(".txt.gz")).length === 1, 5000, "pending pull 1");
    assert.deepEqual(await listPulls(raid), []);
    const failedDir = path.join(h.stateDir, "failed");
    assert.ok(!fs.existsSync(failedDir) || fs.readdirSync(failedDir).length === 0, "auth failure must not move pull to failed/");
    writeChunk(logPath, second);
    await waitFor(() => fs.existsSync(pendingDir) && fs.readdirSync(pendingDir).filter((f) => f.endsWith(".txt.gz")).length === 2, 5000, "pending pull 2");
    assert.equal((h.stderr.match(/ingest token was rejected/g) || []).length, 1, "one clear token-rejected message");
    h.assertRunning();
    // Correct the token file in place; no restart.
    fs.writeFileSync(s.wrongTokenFile, TOKEN + "\n");
    fs.chmodSync(s.wrongTokenFile, 0o600);
    await waitPulls(raid, 2, 20000);
    assert.deepEqual((await listPulls(raid)).map((p) => p.pull), [1, 2]);
    assertParsedMatches("recovered pull 1 matches full parse", await getParsed(raid, 1), first);
    assertParsedMatches("recovered pull 2 matches full parse", await getParsed(raid, 2), second);
    await waitFor(() => fs.readdirSync(pendingDir).length === 0, 5000, "pending drained after token fix");
    assert.ok(!fs.existsSync(failedDir) || fs.readdirSync(failedDir).length === 0);
    h.assertRunning();
  } finally {
    await h.stop();
  }
}

async function scenarioCurlrcDisable() {
  console.log("scenario: --disable is first curl argument and ignores ~/.curlrc (location, verbose)");
  const s = newScenario("curlrc");
  const bytes = fixture("forever");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const curlHome = path.join(s.root, "curl-home");
  fs.mkdirSync(curlHome);
  fs.writeFileSync(path.join(curlHome, ".curlrc"), "location\nverbose\n");
  const fakeBin = path.join(s.root, "fakebin");
  fs.mkdirSync(fakeBin);
  const argsLog = path.join(s.root, "curl-args.log");
  const wrapper = path.join(fakeBin, "curl");
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\n{\n  for a in "$@"; do printf '%s\\n' "$a"; done\n} > "$CURL_ARGS_LOG"\nexec "$REAL_CURL" "$@"\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(wrapper, 0o755);
  const h = startHelper({
    logsDir: s.logsDir,
    stateRoot: s.stateRoot,
    tokenFile: s.tokenFile,
    url: server.base,
    envExtra: {
      HOME: curlHome,
      PATH: `${fakeBin}:${process.env.PATH}`,
      REAL_CURL,
      CURL_ARGS_LOG: argsLog,
    },
  });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, bytes, "w");
    await waitFor(() => fs.existsSync(argsLog) && fs.statSync(argsLog).size > 0, 8000, "curl wrapper invocation");
    const args = fs.readFileSync(argsLog, "utf8").split("\n").filter(Boolean);
    assert.equal(args[0], "--disable", "--disable must be the first curl argument");
    const pulls = await waitPulls(raid, 1);
    const argsText = args.join("\n");
    assert.match(argsText, /--header\nX-Pull-Result: (kill|wipe)\n/);
    assert.match(argsText, /--header\nX-Pull-Duration-Ms: [0-9]+\n/);
    assert.match(argsText, /--header\nX-Pull-End: 1\n/);
    let fpHeader = "";
    const headers = argsText.split("\n");
    for (let i = 0; i < headers.length; i++) {
      if (headers[i] === "X-Pull-Fingerprint" || headers[i].startsWith("X-Pull-Fingerprint:")) {
        fpHeader = headers[i].includes(":") ? headers[i].split(":").slice(1).join(":").trim() : headers[i + 1];
      }
    }
    assert.match(fpHeader, /^[0-9a-f]{64}$/, "helper sends uploader fingerprint header");
    const { raw: uploadedRaw, parsed } = await getRawParse(raid, 1);
    assert.equal(createHash("sha256").update(uploadedRaw).digest("hex"), fpHeader, "header fingerprint matches raw pull bytes");
    assert.equal(pulls[0].result, parsed.encounter.kill ? "kill" : "wipe");
    assert.equal(pulls[0].boss, parsed.encounter.name);
    assert.equal(pulls[0].durationMs, Math.round(parsed.encounter.duration * 1000));
    assert.ok(pulls[0].startMs > 0);
    const dup = await (await fetch(`${server.base}/api/sessions/check?fp=${fpHeader}`)).json();
    assert.equal(dup.duplicate, true);
    assert.match(dup.link, /^\/r\/[0-9a-f]{32}$/);
    assertParsedMatches("curlrc scenario pull matches full parse", parsed, bytes);
    assert.ok(!h.stdout.includes(TOKEN) && !h.stderr.includes(TOKEN));
    assert.ok(!h.stderr.includes("Authorization") && !h.stderr.includes("> PUT"));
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
  const endIdx = lines.findIndex((l) => l.includes("ENCOUNTER_END"));
  assert.ok(startIdx >= 0 && endIdx > startIdx);
  const huge = "x".repeat(32 * 1024 * 1024 + 1024);
  const oversizedLines = [...lines.slice(0, startIdx + 1), huge, ...lines.slice(startIdx + 1)];
  const oversized = Buffer.from(oversizedLines.join("\n"), "utf8");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, oversized, "w");
    await waitFor(() => h.stderr.includes("too big") && h.stderr.includes("32 MiB"), 20000, "oversized message");
    assert.deepEqual(await listPulls(raid), [], "oversized pull not uploaded");
    // A later normal pull still goes through with the next pull number.
    writeChunk(logPath, next);
    const pulls = await waitPulls(raid, 1, 12000);
    assert.deepEqual(pulls.map((p) => p.pull), [2]);
    assertParsedMatches("pull after oversized matches full parse", await getParsed(raid, 2), next);
  } finally {
    await h.stop();
  }
}

async function scenarioTokenHidden() {
  console.log("scenario: token absent from process list and output, present only in 0600 curl config");
  const s = newScenario("token");
  const bytes = fixture("forever");
  const logPath = path.join(s.logsDir, "WoWCombatLog-1.txt");
  const fakeBin = path.join(s.root, "fakebin");
  fs.mkdirSync(fakeBin);
  const argsLog = path.join(s.root, "curl-args.log");
  const wrapper = path.join(fakeBin, "curl");
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\n{\n  for a in "$@"; do printf '%s\\n' "$a"; done\n} > "$CURL_ARGS_LOG"\nsleep 1\nexec "$REAL_CURL" "$@"\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(wrapper, 0o755);
  const h = startHelper({
    logsDir: s.logsDir,
    stateRoot: s.stateRoot,
    tokenFile: s.tokenFile,
    url: server.base,
    envExtra: {
      PATH: `${fakeBin}:${process.env.PATH}`,
      REAL_CURL,
      CURL_ARGS_LOG: argsLog,
    },
  });
  try {
    const raid = await h.raidId();
    writeChunk(logPath, bytes, "w");
    await waitFor(() => fs.existsSync(argsLog) && fs.statSync(argsLog).size > 0, 8000, "curl wrapper invocation");
    const argsText = fs.readFileSync(argsLog, "utf8");
    assert.ok(!argsText.includes(TOKEN), "token absent from curl argv");
    const cfgPath = path.join(h.stateDir, "curl.config");
    assert.ok(fs.existsSync(cfgPath), "transient curl config exists during request");
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
    // Process tree of the helper (helper, wrapper, sleep) must not contain the token.
    const tree = [h.child.pid, ...descendantPids(h.child.pid)];
    for (const pid of tree) {
      try {
        const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
        assert.ok(!cmd.includes(TOKEN), `token absent from process ${pid} argv`);
      } catch {
        // process may have exited
      }
    }
    const stateText = fs.readFileSync(path.join(h.stateDir, "state"), "utf8");
    assert.ok(!stateText.includes(TOKEN), "token absent from state file");
    await waitPulls(raid, 1);
    await waitFor(() => !fs.existsSync(cfgPath), 4000, "transient curl config removed");
    assert.ok(!h.stdout.includes(TOKEN) && !h.stderr.includes(TOKEN), "token absent from output");
    for (const f of listFilesRec(h.stateDir)) {
      assert.ok(!fs.readFileSync(f).toString("utf8").includes(TOKEN), "token absent from state directory files after upload");
    }
    assertParsedMatches("token scenario pull matches full parse", await getParsed(raid, 1), bytes);
  } finally {
    await h.stop();
  }
}

async function scenarioTokenPermissionWarning() {
  console.log("scenario: token file readable by others warns");
  const s = newScenario("token-mode");
  fs.chmodSync(s.tokenFile, 0o644);
  const h = startHelper({ logsDir: s.logsDir, stateRoot: s.stateRoot, tokenFile: s.tokenFile, url: server.base });
  try {
    await h.raidId();
    await waitFor(() => h.stderr.includes("token file is readable or writable by group/others"), 4000, "token mode warning");
    assert.ok(!h.stderr.includes(TOKEN));
  } finally {
    await h.stop();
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
    scenarioMissingEndNewStart,
    scenarioMissingEndFileSwitch,
    scenarioRestartMidRaid,
    scenarioNewAndExpiredRaid,
    scenarioNewRaidSkipsStartupPulls,
    scenarioFromStartWithState,
    scenarioCliErrors,
    scenarioWrongTokenRecovery,
    scenario4xx,
    scenarioOversized,
    scenarioOversizedGzip,
    scenarioPullNumberLimit,
    scenarioTokenHidden,
    scenarioCurlrcDisable,
    scenarioTokenPermissionWarning,
    scenarioServerDownThenBack,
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
  if (server) {
    try { await server.stop(); } catch {}
  }
  if (tempRoot) {
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
}
