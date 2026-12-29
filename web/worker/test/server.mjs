// Starts `wrangler dev` on an ephemeral 127.0.0.1 port with a temp state dir
// and tears down the whole wrangler/workerd tree.
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { exampleConfig } from "./config.mjs";
import { summarizeLog } from "../src/logmeta.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
export const workerDir = path.resolve(here, "..");
export const repoDir = path.resolve(workerDir, "..");
export const testdataDir = path.join(repoDir, "parser", "testdata");
export const EDIT_KEY = "0123456789abcdef0123456789abcdef";

let testIpCounter = 1;
function nextTestIp() {
  return `198.51.100.${(testIpCounter++ % 250) + 1}`;
}

export function summaryHeadersFor(body, key = EDIT_KEY) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body ?? []);
  let log = raw;
  try { log = zlib.gunzipSync(raw); } catch {}
  let summary = null;
  try { summary = summarizeLog(log); } catch {}
  const headers = {
    "Content-Type": "application/gzip",
    "CF-Connecting-IP": nextTestIp(),
    "X-Edit-Key": key,
    "X-Pull-Result": summary && summary.validEncounter ? (summary.result || "kill") : "kill",
    "X-Pull-Duration-Ms": String(summary && summary.validEncounter ? summary.durationMs : 0),
    "X-Pull-End": "1",
    "X-Pull-Fingerprint": crypto.createHash("sha256").update(log).digest("hex"),
  };
  return headers;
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

export async function startWorker(options = {}) {
  const port = await getFreePort();
  const inspectorPort = await getFreePort();
  const ownsStateDir = !options.stateDir;
  const stateDir = options.stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "cs-live-report-state-"));
  // Local wrangler replaces the request Host with dev.host, which hides the
  // non-local Host redirect from tests. Run tests with a temp copy of the
  // example config without dev.host so Host headers reach the Worker as in
  // production.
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
  const extraVars = options.vars ?? {};
  const logLevel = options.logLevel ?? "none";
  const args = [
    "dev",
    "--config", configPath,
    "--ip", "127.0.0.1",
    "--port", String(port),
    "--inspector-port", String(inspectorPort),
    "--log-level", logLevel,
    "--show-interactive-dev-session=false",
    "--persist-to", stateDir,
  ];
  for (const [key, value] of Object.entries(extraVars)) args.push("--var", `${key}:${value}`);
  const child = spawn(
    bin,
    args,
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
    if (child.exitCode !== null) throw new Error(`wrangler dev exited early: ${output.slice(-2000)}`);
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
    for (let i = 0; i < 30 && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 100));
    signalAll("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    signalAll("SIGKILL");
    await new Promise((r) => setTimeout(r, 300));
    if (ownsStateDir) fs.rmSync(stateDir, { recursive: true, force: true });
  }

  return { base, stop, output: () => output, pid: child.pid };
}
