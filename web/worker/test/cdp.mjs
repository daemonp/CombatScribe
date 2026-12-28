// Minimal Chrome DevTools Protocol driver for system Chromium (headless).
// Uses only Node built-ins (spawn + global fetch/WebSocket).
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function chromiumAvailable() {
  try {
    execFileSync("chromium", ["--version"], { stdio: "ignore", timeout: 10000 });
    return true;
  } catch {
    return false;
  }
}

export class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else {
        const list = this.handlers.get(msg.method);
        if (list) for (const fn of list.slice()) fn(msg.params);
      }
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
    return () => {
      const list = this.handlers.get(method) || [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };
  }

  async evaluate(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`evaluate failed: ${JSON.stringify(res.exceptionDetails.exception ?? res.exceptionDetails)}`);
    }
    return res.result.value;
  }

  async waitFor(expression, { timeout = 10000, interval = 50, label } = {}) {
    const deadline = Date.now() + timeout;
    let last;
    for (;;) {
      try {
        last = await this.evaluate(expression);
        if (last) return last;
      } catch (err) {
        last = String(err && err.message ? err.message : err);
      }
      if (Date.now() > deadline) {
        throw new Error(`waitFor timed out (${label || expression}): last=${JSON.stringify(last)}`);
      }
      await sleep(interval);
    }
  }
}

export async function launchChromium() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cs-live-cdp-"));
  const child = spawn(
    "chromium",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], detached: true },
  );
  let stderr = "";
  let browserWs;
  try {
    browserWs = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`chromium did not report a DevTools endpoint: ${stderr.slice(-1000)}`)),
        30000,
      );
      child.stderr.on("data", (d) => {
        stderr += d.toString();
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (m && !browserWs) {
          clearTimeout(timer);
          browserWs = m[1];
          resolve(m[1]);
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`chromium exited early (${code}): ${stderr.slice(-1000)}`));
      });
    });

    const port = new URL(browserWs).port;
    let target;
    for (let i = 0; i < 100; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((t) => t.type === "page");
        if (target) break;
      } catch {
        // not ready
      }
      await sleep(100);
    }
    if (!target) throw new Error("no page target on chromium debugging endpoint");

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", (e) => reject(new Error(`websocket error: ${e.message ?? "unknown"}`)), { once: true });
    });
    const cdp = new Cdp(ws);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    return {
      cdp,
      async close() {
        try { ws.close(); } catch {}
        const tree = [child.pid];
        try {
          const out = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
          const kids = new Map();
          for (const line of out.trim().split("\n")) {
            const [p, pp] = line.trim().split(/\s+/).map(Number);
            if (!kids.has(pp)) kids.set(pp, []);
            kids.get(pp).push(p);
          }
          const queue = [child.pid];
          while (queue.length) {
            for (const k of kids.get(queue.shift()) ?? []) {
              tree.push(k);
              queue.push(k);
            }
          }
        } catch {}
        for (const pid of tree) {
          try { process.kill(pid, "SIGKILL"); } catch {}
        }
        await sleep(300);
        fs.rmSync(profile, { recursive: true, force: true });
      },
    };
  } catch (err) {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    fs.rmSync(profile, { recursive: true, force: true });
    throw err;
  }
}
