// Browser parser worker tests: corrupt/bomb/truncated input errors, cancellation
// when switching pulls, local cache hit/eviction/disabled, cache-hit reload,
// forged upload summary vs parsed truth, live pull mid-parse, and capability
// messages for missing WebAssembly/DecompressionStream.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, testdataDir, EDIT_KEY } from "./server.mjs";

const hasChromium = chromiumAvailable();
const context = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));
const sfk = fs.readFileSync(path.join(testdataDir, "sfk_boss_tail.txt"));

function rid(tag) {
  return tag.padEnd(32, "0");
}

let server;
let browser;
let cdp;
let control;

function installRawControl(devtools) {
  control = {
    rawRequests: [],
    override: new Map(),
    holdOnce: new Set(),
    releaseHandlers: new Map(),
  };
  devtools.on("Fetch.requestPaused", (params) => {
    const req = params.request;
    const url = new URL(req.url);
    const m = /^\/api\/raids\/[0-9a-f]{32}\/pulls\/(\d+)\/raw$/.exec(url.pathname);
    if (!m) {
      devtools.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
      return;
    }
    const pull = Number(m[1]);
    const view = url.searchParams.get("view") || "";
    const entry = { pull, view, at: Date.now(), action: "pending" };
    control.rawRequests.push(entry);
    (async () => {
      const ov = control.override.get(`${pull}:${entry.view}`);
      if (ov) {
        entry.action = "override";
        const body = Buffer.isBuffer(ov.body) ? ov.body : Buffer.from(ov.body);
        await devtools.send("Fetch.fulfillRequest", {
          requestId: params.requestId,
          responseCode: ov.status || 200,
          responseHeaders: [
            { name: "Content-Type", value: ov.contentType || "application/gzip" },
            { name: "Content-Length", value: String(body.length) },
          ],
          body: body.toString("base64"),
        }).catch(() => {});
        return;
      }
      if (control.holdOnce.has(pull)) {
        control.holdOnce.delete(pull);
        entry.action = "hold";
        await new Promise((resolve) => control.releaseHandlers.set(pull, resolve));
      }
      await devtools.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
    })().catch(() => {});
  });
}

function releasePull(pull) {
  const r = control.releaseHandlers.get(pull);
  if (r) {
    control.releaseHandlers.delete(pull);
    r();
  }
}

function mainRawRequests(raidId) {
  return control.rawRequests.filter((r) => !r.view && (raidId === undefined || true));
}

async function uploadPull(raidId, n, body, headers = {}) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const fp = headers["X-Pull-Fingerprint"] || crypto.createHash("sha256").update(raw).digest("hex");
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers: {
      "X-Edit-Key": EDIT_KEY,
      "Content-Type": "application/gzip",
      "X-Pull-Result": "kill",
      "X-Pull-Duration-Ms": "60000",
      "X-Pull-End": "1",
      "X-Pull-Fingerprint": fp,
      ...headers,
    },
    body: zlib.gzipSync(raw),
  });
  const text = await res.text();
  assert.equal(res.status, 201, text);
}

async function listEtag(raidId, n) {
  const res = await fetch(`${server.base}/api/raids/${raidId}`);
  assert.equal(res.status, 200);
  const p = (await res.json()).pulls.find((x) => x.pull === n);
  assert.ok(p, `pull ${n} listed`);
  return p.etag;
}

async function openBlank() {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${"0".repeat(32)}` });
  await cdp.waitFor("document.readyState === 'complete' && !!window.CslParser", { timeout: 15000 });
}

async function clearCache() {
  await cdp.evaluate(`(async function () {
    var c = window.CslParser.cache;
    c.setEnabled(true);
    c.setLimit(64 * 1024 * 1024);
    await c.clear();
    return true;
  })()`);
}

async function parseMain(raidId, n, etag, extra = {}) {
  const url = extra.url || `/api/raids/${raidId}/pulls/${n}/raw`;
  return cdp.evaluate(`(async function () {
    try {
      var data = await window.CslParser.parseMain(${JSON.stringify({
        raidId, n, etag, url, priority: 0,
      })});
      return { ok: true, summary: data.encounter && data.encounter.name, kill: !!(data.encounter && data.encounter.kill), data: data };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e), status: e && e.status ? e.status : 0, code: e && e.code ? e.code : "", cancelled: !!(e && e.cancelled) };
    }
  })()`);
}

async function openReport(raidId) {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raidId}` });
  await cdp.waitFor("document.readyState === 'complete' && !!document.getElementById('status')", { timeout: 15000 });
}

async function pollNow() {
  await cdp.evaluate('window.dispatchEvent(new Event("focus")); true');
}

before(async () => {
  if (!hasChromium) return;
  server = await startWorker();
  browser = await launchChromium();
  cdp = browser.cdp;
  installRawControl(cdp);
  await cdp.send("Fetch.enable", {
    patterns: [{ urlPattern: "*/api/raids/*/pulls/*/raw*", requestStage: "Request" }],
  });
});

after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
});

test("worker rejects corrupt gzip, truncated gzip, gzip bomb over 32 MiB and truncated log with clear errors", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("e1");
  await uploadPull(raid, 1, context, { "X-Pull-Result": "wipe", "X-Pull-Duration-Ms": "5000" });
  await openBlank();
  await clearCache();
  control.rawRequests = [];
  control.override.clear();

  control.override.set("1:", { body: Buffer.from("this is not gzip data") });
  let r = await parseMain(raid, 1, "bad-gzip");
  assert.equal(r.ok, false);
  assert.equal(r.status, 422);
  assert.match(r.error, /not valid gzip/i);

  const goodGz = zlib.gzipSync(context);
  control.override.set("1:", { body: goodGz.subarray(0, goodGz.length - 8) });
  r = await parseMain(raid, 1, "truncated-gzip");
  assert.equal(r.ok, false);
  assert.equal(r.status, 422);
  assert.match(r.error, /gzip|parsed/i);

  const bomb = zlib.gzipSync(Buffer.alloc(32 * 1024 * 1024 + 1, 0x30));
  assert.ok(bomb.length < 1024 * 1024);
  control.override.set("1:", { body: bomb });
  r = await parseMain(raid, 1, "bomb");
  assert.equal(r.ok, false);
  assert.equal(r.status, 413);
  assert.match(r.error, /32 MiB/);

  const truncatedLog = Buffer.from(
    "11/16/2026 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n",
    "utf8",
  );
  control.override.set("1:", { body: zlib.gzipSync(truncatedLog) });
  r = await parseMain(raid, 1, "truncated-log");
  assert.equal(r.ok, false);
  assert.equal(r.status, 422);
  assert.match(r.error, /no encounter found/i);

  // Clear override so the last parse succeeds and leaves no corrupted state.
  control.override.clear();
  r = await parseMain(raid, 1, "good-after-errors");
  assert.equal(r.ok, true, r.error);
  assert.equal(r.summary, "The Ashen Warden");
  assert.equal(r.kill, true, "viewer parse wins over the forged wipe header");
});

test("focusPull cancels the in-flight parse and starts the selected pull first", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("e2");
  await uploadPull(raid, 1, context);
  await uploadPull(raid, 2, sfk);
  const etag1 = await listEtag(raid, 1);
  const etag2 = await listEtag(raid, 2);
  await openBlank();
  await clearCache();
  control.rawRequests = [];
  control.override.clear();
  control.holdOnce.add(1);

  await cdp.evaluate(`(function () {
    window.__job1 = { done: false };
    window.CslParser.parseMain(${JSON.stringify({
      raidId: raid, n: 1, etag: etag1, url: `/api/raids/${raid}/pulls/1/raw`, priority: 1,
    })}).then(function (data) {
      window.__job1 = { done: true, ok: true, summary: data.encounter.name };
    }, function (e) {
      window.__job1 = { done: true, ok: false, cancelled: !!(e && e.cancelled), error: e && e.message, status: e && e.status };
    });
    return true;
  })()`);
  const deadline = Date.now() + 10000;
  while (!control.rawRequests.some((x) => x.pull === 1 && x.action === "hold")) {
    assert.ok(Date.now() < deadline, "pull 1 request was not held");
    await sleep(20);
  }
  assert.equal(await cdp.evaluate("window.__job1.done"), false, "pull 1 parse is in flight");

  await cdp.evaluate(`(function () {
    window.CslParser.focusPull(2, ${JSON.stringify(etag2)});
    window.__job2 = { done: false };
    window.CslParser.parseMain(${JSON.stringify({
      raidId: raid, n: 2, etag: etag2, url: `/api/raids/${raid}/pulls/2/raw`, priority: 0,
    })}).then(function (data) {
      window.__job2 = { done: true, ok: true, summary: data.encounter.name };
    }, function (e) {
      window.__job2 = { done: true, ok: false, cancelled: !!(e && e.cancelled), error: e && e.message, status: e && e.status };
    });
    return true;
  })()`);
  const deadline2 = Date.now() + 10000;
  while (true) {
    const state = await cdp.evaluate("({ j1: window.__job1, j2: window.__job2 })");
    if (state.j1.done && state.j2.done) {
      assert.equal(state.j1.ok, false);
      assert.equal(state.j1.cancelled, true);
      assert.match(state.j1.error, /cancel/);
      assert.equal(state.j2.ok, true, state.j2.error);
      assert.equal(state.j2.summary, "Razorclaw the Butcher");
      break;
    }
    assert.ok(Date.now() < deadline2, `jobs did not settle: ${JSON.stringify(state)}`);
    await sleep(20);
  }
  const asked = control.rawRequests.filter((x) => !x.view).map((x) => x.pull);
  assert.deepEqual(asked.slice(0, 2), [1, 2], "selected pull 2 starts after cancelling pull 1");
  releasePull(1);
  await sleep(100);
});

test("cache stores parsed/lazy results keyed by raid,pull,etag,version with LRU eviction and disabled/fail-open fallback", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("e3");
  await uploadPull(raid, 1, context);
  const etag = await listEtag(raid, 1);
  await openBlank();
  await clearCache();
  control.rawRequests = [];
  control.override.clear();

  const first = await parseMain(raid, 1, etag);
  assert.equal(first.ok, true, first.error);
  assert.equal(control.rawRequests.filter((x) => !x.view).length, 1);
  const entries = await cdp.evaluate("window.CslParser.cache.entries()");
  const entry = entries.find((e) => e.raidId === raid && e.pull === 1 && e.view === "main");
  assert.ok(entry, "main parse cached");
  assert.equal(entry.etag, etag);
  assert.equal(entry.version, await cdp.evaluate("window.CslParser.version"));
  assert.match(entry.key, new RegExp(`^${raid}/1/${etag}/[^/]+/main$`));
  const cachedText = await cdp.evaluate(`window.CslParser.cache.get(${JSON.stringify(entry.key)})`);
  assert.equal(typeof cachedText, "string");
  assert.equal(JSON.parse(cachedText).encounter.name, "The Ashen Warden");

  // Second parse hits the cache: same data and no new raw download.
  const second = await parseMain(raid, 1, etag);
  assert.equal(second.ok, true, second.error);
  assert.deepEqual(second.data, first.data);
  assert.equal(control.rawRequests.filter((x) => !x.view).length, 1, "cache hit did not re-download raw");

  // Direct cache size limit and LRU eviction.
  await cdp.evaluate(`(async function () {
    var c = window.CslParser.cache;
    await c.clear();
    c.setLimit(60);
    await c.put("k1", "a".repeat(30), { raidId: "r", pull: 1, etag: "e", view: "main" });
    await c.put("k2", "b".repeat(30), { raidId: "r", pull: 2, etag: "e", view: "main" });
    return true;
  })()`);
  await sleep(20);
  assert.equal(await cdp.evaluate('window.CslParser.cache.get("k1")'), "a".repeat(30));
  await sleep(20);
  await cdp.evaluate('window.CslParser.cache.put("k3", "c".repeat(30), { raidId: "r", pull: 3, etag: "e", view: "main" })');
  const afterEvict = await cdp.evaluate("window.CslParser.cache.entries()");
  assert.deepEqual(afterEvict.map((e) => e.key).sort(), ["k1", "k3"]);
  assert.ok(afterEvict.reduce((s, e) => s + e.size, 0) <= 60);
  assert.equal(await cdp.evaluate('window.CslParser.cache.get("k2")'), null);

  // Disabled cache still parses and does not write entries.
  await cdp.evaluate(`(async function () {
    var c = window.CslParser.cache;
    c.setLimit(64 * 1024 * 1024);
    await c.clear();
    c.setEnabled(false);
    return true;
  })()`);
  control.rawRequests = [];
  const disabled = await parseMain(raid, 1, etag + "-nocache");
  assert.equal(disabled.ok, true, disabled.error);
  assert.equal(control.rawRequests.filter((x) => !x.view).length, 1);
  assert.deepEqual(await cdp.evaluate("window.CslParser.cache.entries()"), []);
  assert.equal(await cdp.evaluate('window.CslParser.cache.get("anything")'), null);
  await cdp.evaluate("window.CslParser.cache.setEnabled(true)");

  // A report page with indexedDB unavailable still parses and renders.
  const hook = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "try { Object.defineProperty(window, 'indexedDB', { configurable: true, get: function () { return undefined; } }); } catch (e) { window.indexedDB = undefined; }",
  });
  try {
    await openReport(raid);
    await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 pull loaded"', { timeout: 15000 });
    assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /Raid overview/);
    assert.equal(await cdp.evaluate("window.CslParser.cache.entries().then(function (e) { return e.length; })"), 0);
  } finally {
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: hook.identifier });
  }
});

test("a report reload hits the local cache instead of downloading raw again", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("e4");
  await uploadPull(raid, 1, context);
  await openBlank();
  await clearCache();
  control.rawRequests = [];
  await openReport(raid);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 pull loaded"', { timeout: 15000 });
  const mainRequests = () => control.rawRequests.filter((x) => !x.view).length;
  const beforeCount = mainRequests();
  assert.equal(beforeCount, 1, "first load downloaded raw once");
  const entries = await cdp.evaluate("window.CslParser.cache.entries()");
  assert.ok(entries.some((e) => e.raidId === raid && e.view === "main"), "main parse cached before reload");

  await openReport(raid);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 pull loaded"', { timeout: 15000 });
  assert.equal(mainRequests(), beforeCount, "reload used the cache without a raw request");
  assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /Sepulcher of the Ashen Vow/);
  assert.match(await cdp.evaluate('document.getElementById("overview-pulls").textContent'), /The Ashen Warden/);

  // Re-upload changes the etag and must bypass the old cache entry.
  await uploadPull(raid, 1, sfk);
  const newEtag = await listEtag(raid, 1);
  const reparsed = await parseMain(raid, 1, newEtag);
  assert.equal(reparsed.ok, true, reparsed.error);
  assert.equal(reparsed.summary, "Razorclaw the Butcher");
  assert.equal(mainRequests(), beforeCount + 1, "new etag fetched fresh raw");
});

test("list metadata renders before parsing and viewer parse wins over forged summary headers", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("e5");
  await uploadPull(raid, 1, sfk, {
    "X-Pull-Result": "wipe",
    "X-Pull-Duration-Ms": "120000",
    "X-Pull-Fingerprint": "f".repeat(64),
  });
  const listed = await (await fetch(`${server.base}/api/raids/${raid}`)).json();
  assert.equal(listed.pulls[0].result, "wipe");
  assert.equal(listed.pulls[0].durationMs, 120000);
  assert.equal(listed.pulls[0].boss, "Razorclaw the Butcher");

  await openBlank();
  await clearCache();
  control.rawRequests = [];
  control.override.clear();
  control.holdOnce.add(1);
  await openReport(raid);
  await cdp.waitFor('document.getElementById("overview-pulls").textContent.includes("Razorclaw the Butcher")', { timeout: 10000 });
  const before = await cdp.evaluate('document.getElementById("overview-pulls").textContent');
  assert.match(before, /Wipe/);
  assert.match(before, /2:00/, "forged duration shown from list metadata before parse");
  assert.ok(!before.includes("Loading encounter"), "metadata row rendered before parse");
  const railBefore = await cdp.evaluate('Array.from(document.querySelectorAll("#pulls button[data-pull]")).map(function (b) { return b.textContent; }).join(" | ")');
  assert.match(railBefore, /Razorclaw the Butcher/);
  assert.match(railBefore, /Wipe/);

  releasePull(1);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 pull loaded"', { timeout: 15000 });
  const after = await cdp.evaluate('document.getElementById("overview-pulls").textContent');
  assert.match(after, /Kill/, "parsed result wins over forged wipe");
  assert.match(after, /11s/, "parsed duration wins over forged 2:00");
  assert.ok(!/Wipe/.test(after));
  assert.ok(!/2:00/.test(after));
  assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /Kills1/);
});

test("live pull arriving mid-parse cancels the old parse, follows the new pull and completes both", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("e6");
  await uploadPull(raid, 1, context);
  await openBlank();
  await clearCache();
  control.rawRequests = [];
  control.override.clear();
  control.holdOnce.add(1);
  await openReport(raid);
  const deadline = Date.now() + 10000;
  while (!control.rawRequests.some((x) => x.pull === 1 && x.action === "hold")) {
    assert.ok(Date.now() < deadline, "pull 1 raw request was not held");
    await sleep(20);
  }
  await uploadPull(raid, 2, sfk);
  await pollNow();
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Razorclaw the Butcher") && document.getElementById("summary").textContent.includes("Pull 2")', { timeout: 15000 });
  assert.equal(control.rawRequests.filter((x) => x.pull === 2 && !x.view).length, 1, "new pull parsed after cancelling held pull");
  releasePull(1);
  await cdp.waitFor('document.getElementById("overview-button") && document.getElementById("pulls").textContent.includes("The Ashen Warden")', { timeout: 15000 });
  await cdp.evaluate('document.getElementById("overview-button").click(); true');
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 2 pulls loaded"', { timeout: 15000 });
});

test("missing old asset hashes redirect to current script, worker and wasm URLs", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("e8");
  await uploadPull(raid, 1, context);
  await openBlank();
  // Simulate an open tab from an older deploy: old hashed worker + wasm URLs.
  const parsed = await cdp.evaluate(`(async function () {
    var w = new Worker("/assets/parse_worker.0000000000000000.js");
    var timer = setTimeout(function () { w.terminate(); }, 8000);
    return await new Promise(function (resolve) {
      w.onmessage = function (ev) {
        clearTimeout(timer);
        var msg = ev.data || {};
        w.terminate();
        if (!msg.ok) { resolve({ ok: false, error: msg.error && msg.error.message }); return; }
        var data = JSON.parse(msg.data);
        resolve({ ok: true, name: data.encounter && data.encounter.name });
      };
      w.onerror = function (ev) { clearTimeout(timer); resolve({ ok: false, error: ev.message || "worker error" }); };
      w.postMessage({
        type: "parse",
        id: 1,
        url: "/api/raids/${raid}/pulls/1/raw",
        view: "main",
        query: "",
        raidId: "${raid}",
        n: 1,
        etag: "old-asset-test",
        wasmUrl: "/assets/scribe_parser.0000000000000000.wasm",
        maxRawBytes: 32 * 1024 * 1024,
        maxGzipBytes: 8 * 1024 * 1024
      });
    });
  })()`);
  assert.equal(parsed.ok, true, parsed.error);
  assert.equal(parsed.name, "The Ashen Warden");
});

test("missing WebAssembly or DecompressionStream shows a clear message", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("e7");
  await uploadPull(raid, 1, context);
  const cases = [
    ["DecompressionStream", "try { Object.defineProperty(window, 'DecompressionStream', { configurable: true, get: function () { return undefined; } }); } catch (e) { window.DecompressionStream = undefined; }"],
    ["WebAssembly", "try { Object.defineProperty(window, 'WebAssembly', { configurable: true, get: function () { return undefined; } }); } catch (e) { window.WebAssembly = undefined; }"],
  ];
  for (const [name, source] of cases) {
    const hook = await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source });
    try {
      await openReport(raid);
      await cdp.waitFor(`document.getElementById("status").textContent.includes(${JSON.stringify(name)})`, { timeout: 15000 });
      const status = await cdp.evaluate('document.getElementById("status").textContent');
      assert.match(status, new RegExp(name));
      assert.match(status, /support|does not/i);
      assert.equal(await cdp.evaluate("document.getElementById('status').className"), "err");
    } finally {
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: hook.identifier });
    }
  }
});
