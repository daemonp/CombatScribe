// Headless-browser tests for the report page behaviour, driven through the
// Chrome DevTools Protocol against a real `wrangler dev` worker. Fetch
// interception lets us delay, fail or reject parse requests and observe
// exactly how many parse requests are in flight.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, testdataDir, summaryHeadersFor } from "./server.mjs";
import { retryDelayMs } from "../src/report.ts";

const sfk = fs.readFileSync(path.join(testdataDir, "sfk_boss_tail.txt"));
const acl = fs.readFileSync(path.join(testdataDir, "acl_fenrus_pull.txt"));
const context = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));

// Valid upload prefix (Forged header + ENCOUNTER_START) followed by invalid
// UTF-8: the server accepts the prefix, the browser parser rejects it (400).
const noEncounter = Buffer.concat([
  Buffer.from(
    "11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18\n" +
    '11/16/2026 23:10:56.6371  ENCOUNTER_START,9999,"Synthetic Boss",1,5,33\n',
    "utf8",
  ),
  Buffer.from([0xff]),
  Buffer.from("\n", "utf8"),
]);

// Same pull with ENCOUNTER_START and ENCOUNTER_END on the 20:05:01.100 line:
// duration 0.0 with one player (Thraxx, 12500 damage).
const wasmModule = new WebAssembly.Module(fs.readFileSync(path.join(testdataDir, "..", "out", "scribe_parser.wasm")));

function parseRawWasm(bytes) {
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

const contextZero = Buffer.from(
  context
    .toString("utf8")
    .replace("7/27/2026 20:05:00.000-4  ENCOUNTER_START", "7/27/2026 20:05:01.100-4  ENCOUNTER_START")
    .replace("7/27/2026 20:06:00.000-4  ENCOUNTER_END", "7/27/2026 20:05:01.100-4  ENCOUNTER_END"),
  "utf8",
);

const hasChromium = chromiumAvailable();
let server;
let browser;
let cdp;
let control;

function rid(tag) {
  return tag.padEnd(32, "0");
}

async function waitUntil(fn, timeout = 10000, label = "condition") {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) {
      throw new Error(`waitUntil timed out (${label}): last=${JSON.stringify(last)}`);
    }
    await sleep(50);
  }
}

async function putPull(raidId, n, body) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers: summaryHeadersFor(body),
    body: zlib.gzipSync(body),
  });
  assert.equal(res.status, 201, `upload pull ${n}`);
  await res.text();
}

async function openReport(raidId) {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raidId}` });
  await cdp.waitFor("document.readyState === 'complete' && !!document.getElementById('status')", { timeout: 10000 });
}

async function pollNow() {
  await cdp.evaluate('window.dispatchEvent(new Event("focus")); true');
}

async function fetchParsed(raidId, n) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}/raw`);
  assert.equal(res.status, 200, `raw pull ${n}`);
  const raw = zlib.gunzipSync(Buffer.from(await res.arrayBuffer()));
  return parseRawWasm(raw);
}

function resetControl(handler = null, delayMs = 0) {
  assert.equal(control.inFlight, 0, "previous test left parse requests in flight");
  control.parseRequests = [];
  control.maxInFlight = 0;
  control.handler = handler;
  control.delayMs = delayMs;
}

// Tracks parse GETs at both Fetch request and response stages. `inFlight` is
// the number of parse requests between request pause and response pause, so
// `maxInFlight > 1` would prove concurrent parsing. Handler can delay (via
// control.delayMs), fail, fulfil with an error status, or continue.
function installFetchControl(devtools) {
  const state = {
    parseRequests: [],
    inFlight: 0,
    maxInFlight: 0,
    handler: null,
    delayMs: 0,
  };
  const byRequestId = new Map();

  function finishParse(requestId) {
    const entry = byRequestId.get(requestId);
    if (!entry) return;
    byRequestId.delete(requestId);
    state.inFlight -= 1;
  }

  function isParseGet(params) {
    const u = new URL(params.request.url);
    return params.request.method === "GET" && /^\/api\/raids\/[0-9a-f]{32}\/pulls\/\d+\/raw$/.test(u.pathname) && !u.searchParams.has("view");
  }

  devtools.on("Fetch.requestPaused", (params) => {
    const requestId = params.requestId;
    let parse = false;
    try {
      parse = isParseGet(params);
    } catch {
      parse = false;
    }

    if (params.responseStatusCode !== undefined) {
      if (parse) finishParse(requestId);
      devtools.send("Fetch.continueResponse", { requestId }).catch(() => {});
      return;
    }

    if (!parse) {
      devtools.send("Fetch.continueRequest", { requestId }).catch(() => {});
      return;
    }

    const u = new URL(params.request.url);
    const pm = /\/pulls\/(\d+)\/raw$/.exec(u.pathname);
    const pull = pm ? Number(pm[1]) : NaN;
    const entry = { pull, at: Date.now(), action: "pending" };
    state.parseRequests.push(entry);
    byRequestId.set(requestId, entry);
    state.inFlight += 1;
    if (state.inFlight > state.maxInFlight) state.maxInFlight = state.inFlight;

    (async () => {
      try {
        if (state.delayMs > 0) await sleep(state.delayMs);
        const action = state.handler ? await state.handler(entry, state) : { type: "continue" };
        entry.action = action.type;
        if (action.type === "fail") {
          finishParse(requestId);
          await devtools.send("Fetch.failRequest", { requestId, errorReason: action.errorReason || "Failed" });
        } else if (action.type === "fulfill") {
          finishParse(requestId);
          await devtools.send("Fetch.fulfillRequest", {
            requestId,
            responseCode: action.status,
            responseHeaders: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
            body: Buffer.from(JSON.stringify(action.body ?? { error: "injected" })).toString("base64"),
          });
        } else {
          await devtools.send("Fetch.continueRequest", { requestId });
        }
      } catch {
        finishParse(requestId);
      }
    })();
  });

  return state;
}

const SELECTED_PULL =
  'var b = Array.from(document.querySelectorAll("#pulls button[data-pull]")).find(function (x) { return x.getAttribute("aria-current") === "true"; }); b ? Number(b.getAttribute("data-pull")) : null';
const SELECTED_VIEW =
  'var b = Array.from(document.querySelectorAll("#pulls button")).find(function (x) { return x.getAttribute("aria-current") === "true"; }); b ? (b.getAttribute("data-pull") || "overview") : null';

function meterRows(container) {
  return cdp.evaluate(
    `Array.from(document.querySelectorAll("#${container} .meter-row")).map(function (row) {
      var icon = row.querySelector("img.class-icon");
      var main = row.querySelector(".bar-main");
      var oh = row.querySelector(".bar-oh");
      var total = row.querySelector(".meter-total");
      var ps = row.querySelector(".meter-ps");
      var pct = row.querySelector(".meter-pct");
      var ohPct = row.querySelector(".meter-oh");
      return {
        rank: row.querySelector(".rank") ? row.querySelector(".rank").textContent : "",
        name: row.querySelector(".pname") ? row.querySelector(".pname").textContent : "",
        value: (total ? total.textContent : "") + (ps && ps.textContent ? " · " + ps.textContent : ""),
        total: total ? total.textContent : "",
        ps: ps ? ps.textContent : "",
        pct: (pct ? pct.textContent : "") + (ohPct && ohPct.textContent ? " " + ohPct.textContent : ""),
        pctOnly: pct ? pct.textContent : "",
        ohPct: ohPct ? ohPct.textContent : "",
        cls: row.className,
        icon: icon ? icon.getAttribute("src") : "",
        bars: row.querySelectorAll(".meter-bg rect").length,
        mainWidth: main ? main.getAttribute("width") : null,
        ohWidth: oh ? oh.getAttribute("width") : null
      };
    })`,
  );
}

function rowByName(rows, name) {
  return rows.find((r) => r.name === name);
}

async function pressEscape() {
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
}

function richContext() {
  const lines = context.toString("utf8").split("\n");
  const out = [];
  const friendlyLine = '7/27/2026 20:05:54.500-4  SWING_DAMAGE,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,Player-1168-0A1B2C02,"Mírelle-Nebula-US",0x514,0x80000000,Player-1168-0A1B2C01,0000000000000000,842000,905000,18420,0,9800,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,639,5000,5200,-1,1,0,0,0,nil,nil,nil';
  const consumableLine = '7/27/2026 20:05:49.000-4  SPELL_CAST_SUCCESS,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,0000000000000000,nil,0x80000000,0x80000000,17530,"Restore Mana",0x1,Player-1168-0A1B2C01,0000000000000000,842000,905000,18420,0,9800,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,639,5000,5200,-1,1,0,0,0,nil,nil,nil';
  for (const raw of lines) {
    let ln = raw;
    if (ln.startsWith("7/27/2026 20:05:01.100-4  SWING_DAMAGE,Player-1168-0A1B2C01")) {
      ln = ln.replace(
        'Creature-0-4232-2662-31585-214502-000012AB,"Ashen Warden",0xa48,0x80,',
        'Player-1168-0A1B2C02,"Mírelle-Nebula-US",0x514,0x80000000,',
      );
    }
    if (ln.startsWith("7/27/2026 20:05:55.000-4  UNIT_DIED")) out.push(friendlyLine);
    if (ln.includes("ENCOUNTER_END")) out.push(consumableLine);
    out.push(ln);
  }
  return Buffer.from(out.join("\n") + "\n", "utf8");
}

function withDeathFixture() {
  const raw = sfk.toString("utf8").split("\n");
  const diedLine = '11/16/2026 23:20:10.5001  UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,Player-1000-00000003,"Player3-Realm-Normal-EU",0x512,0x80000000,0';
  const endIdx = raw.findIndex((l) => l.includes("ENCOUNTER_END"));
  assert.ok(endIdx > 0);
  raw.splice(endIdx, 0, diedLine);
  return Buffer.from(raw.join("\n"), "utf8");
}

before(async () => {
  if (!hasChromium) return;
  server = await startWorker();
  browser = await launchChromium();
  cdp = browser.cdp;
  control = installFetchControl(cdp);
  await cdp.send("Fetch.enable", {
    patterns: [
      { urlPattern: "*/api/raids/*", requestStage: "Request" },
      { urlPattern: "*/api/raids/*", requestStage: "Response" },
    ],
  });
});

after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
});

test("retry delay doubles from 2 s and caps at 60 s", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 20].map((n) => retryDelayMs(n)),
    [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000],
  );
  assert.equal(retryDelayMs(0), 2000);
});

test("40-pull raid: pull nav shows encounter details, scrolls, and parses one at a time", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("a1");
  for (let n = 1; n <= 40; n++) await putPull(raid, n, context);
  resetControl(null, 50);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await openReport(raid);
  await cdp.waitFor(`document.getElementById("summary").textContent.includes("Raid overview")`, { timeout: 15000 });
  await waitUntil(() => control.parseRequests.length === 40, 45000, "40 parse requests");
  await waitUntil(() => control.inFlight === 0, 5000, "all parse responses finished");
  const order = control.parseRequests.map((r) => r.pull);
  assert.deepEqual(order, Array.from({ length: 40 }, (_, i) => 40 - i));
  assert.equal(control.maxInFlight, 1, "more than one parse request was in flight at once");
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 40 pulls loaded"', { timeout: 15000 });
  const summary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.match(summary, /Raid overview/);
  assert.match(summary, /40 of 40/);
  assert.equal(await cdp.evaluate(SELECTED_VIEW), "overview");

  const buttons = await cdp.evaluate('Array.from(document.querySelectorAll("#pulls button[data-pull]")).map(function (b) { return b.textContent; })');
  assert.equal(buttons.length, 40);
  assert.equal(await cdp.evaluate('!!document.getElementById("overview-button")'), true);
  await waitUntil(
    () => cdp.evaluate('Array.from(document.querySelectorAll("#pulls button[data-pull] .pull-name")).every(function (n) { return n.textContent === "The Ashen Warden"; })'),
    10000,
    "all pull labels parsed",
  );
  await waitUntil(
    () => cdp.evaluate('Array.from(document.querySelectorAll("#pulls button[data-pull] .pull-attempt")).every(function (n) { return n.textContent.indexOf("Attempt ") === 0; })'),
    10000,
    "all pull attempts populated",
  );
  const labels = await cdp.evaluate('Array.from(document.querySelectorAll("#pulls button[data-pull]")).map(function (b) { return b.textContent; })');
  assert.equal(labels.length, 40);
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i];
    assert.ok(label.includes("The Ashen Warden"), label);
    assert.ok(label.includes("Kill"), label);
    assert.ok(label.includes("Attempt " + (i + 1)), label);
    assert.ok(label.includes("1:00"), label);
    assert.ok(!/^Pull \d+/.test(label), `pull label should not be Pull N: ${label}`);
  }
  const scrollable = await cdp.evaluate(`(function () {
    var el = document.getElementById("pulls");
    var cs = getComputedStyle(el);
    return { overflowY: cs.overflowY, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
  })()`);
  assert.equal(scrollable.overflowY, "auto");
  assert.ok(scrollable.scrollHeight > scrollable.clientHeight, "40 pulls should scroll in the sidebar");
});

function wipeFenrus() {
  const text = acl.toString("utf8").replace(
    'ENCOUNTER_END,2753,"Fenrus the Devourer",1,5,1,20298',
    'ENCOUNTER_END,2753,"Fenrus the Devourer",1,5,0,20298',
  );
  assert.notEqual(text, acl.toString("utf8"));
  return Buffer.from(text, "utf8");
}

function pullLabels() {
  return cdp.evaluate('Array.from(document.querySelectorAll("#pulls button[data-pull]")).map(function (b) { return b.textContent; })');
}

test("attempts: wipe, wipe, kill on one boss with another boss between, updating as older pulls load", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("b1");
  await putPull(raid, 1, wipeFenrus());
  await putPull(raid, 2, sfk);
  await putPull(raid, 3, wipeFenrus());
  await putPull(raid, 4, acl);

  let releasePull1;
  const holdPull1 = new Promise((resolve) => { releasePull1 = resolve; });
  resetControl(async (req) => {
    if (req.pull === 1) await holdPull1;
    return { type: "continue" };
  });
  await openReport(raid);
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Raid overview") && document.getElementById("overview-progress").textContent.includes("Loaded 3 of 4")');
  await waitUntil(() => control.parseRequests.length === 4 && control.inFlight === 1, 10000, "pull 1 held in flight");
  assert.deepEqual(control.parseRequests.map((r) => r.pull), [4, 3, 2, 1]);

  // Pulls 2-4 are loaded, pull 1 is pending: no attempt may be shown yet.
  await cdp.waitFor('document.querySelectorAll("#pulls button[data-pull] .pull-attempt")[2].textContent === ""');
  let labels = await pullLabels();
  assert.equal(labels.length, 4);
  assert.ok(labels.every((label) => !label.includes("Attempt")), `premature attempt: ${labels.join(" | ")}`);
  assert.ok(!(await cdp.evaluate('document.getElementById("summary").textContent')).includes("Attempt"));
  assert.ok(!(await cdp.evaluate('document.getElementById("pulls").textContent')).includes("Attempt"));

  // Once pull 1 arrives, each same-boss pull gets its order in pull-number sequence.
  releasePull1();
  await waitUntil(() => control.inFlight === 0 && control.parseRequests.length === 4, 10000, "all pulls parsed");
  await waitUntil(
    () => cdp.evaluate(`(function () {
      var a = document.querySelectorAll("#pulls button[data-pull] .pull-attempt");
      return a.length === 4 && a[0].textContent === "Attempt 1" && a[1].textContent === "" &&
        a[2].textContent === "Attempt 2" && a[3].textContent === "Attempt 3";
    })()`),
    10000,
    "attempts rendered",
  );
  labels = await pullLabels();
  assert.ok(labels[0].includes("Fenrus the Devourer") && labels[0].includes("Wipe") && labels[0].includes("Attempt 1"), labels[0]);
  assert.ok(labels[1].includes("Razorclaw the Butcher") && labels[1].includes("Kill"), labels[1]);
  assert.ok(!labels[1].includes("Attempt"), `single-pull boss must not show an attempt: ${labels[1]}`);
  assert.ok(labels[2].includes("Fenrus the Devourer") && labels[2].includes("Wipe") && labels[2].includes("Attempt 2"), labels[2]);
  assert.ok(labels[3].includes("Fenrus the Devourer") && labels[3].includes("Kill") && labels[3].includes("Attempt 3"), labels[3]);
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[3].click()');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Fenrus the Devourer") && document.getElementById("summary").textContent.includes("Pull 4")');
  let summary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.match(summary, /Fenrus the Devourer/);
  assert.match(summary, /Attempt 3/);

  // Header follows the selected pull's attempt and hides it for the single-pull boss.
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[1].click()');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Razorclaw the Butcher")');
  summary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.ok(!summary.includes("Attempt"), summary);
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[2].click()');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Attempt 2")');
});

test("attempts: an earlier permanently failed pull blocks later pulls that depend on it", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("b2");
  await putPull(raid, 1, wipeFenrus());
  await putPull(raid, 2, noEncounter);
  await putPull(raid, 3, wipeFenrus());
  await putPull(raid, 4, acl);
  resetControl();
  await openReport(raid);
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Raid overview")');
  await waitUntil(() => control.parseRequests.length === 4 && control.inFlight === 0, 10000, "all requests finished");
  await cdp.waitFor('document.querySelectorAll("#pulls button[data-pull]")[1].textContent.includes("(error)")');
  await cdp.waitFor('document.querySelectorAll("#pulls button[data-pull] .pull-name")[0].textContent === "Fenrus the Devourer"');
  await cdp.waitFor('document.querySelectorAll("#pulls button[data-pull] .pull-name")[3].textContent === "Fenrus the Devourer"');

  const labels = await pullLabels();
  // Pull 1 has no earlier failed pull and the boss is known to have several pulls.
  assert.ok(labels[0].includes("Fenrus the Devourer") && labels[0].includes("Attempt 1"), labels[0]);
  // The failed pull's boss is unknown, so pulls 3 and 4 (after it) must not show a number.
  assert.ok(labels[1].includes("(error)") && !labels[1].includes("Attempt"), labels[1]);
  assert.ok(labels[2].includes("Fenrus the Devourer") && !labels[2].includes("Attempt"), `pull after failed earlier pull: ${labels[2]}`);
  assert.ok(labels[3].includes("Fenrus the Devourer") && !labels[3].includes("Attempt"), `pull after failed earlier pull: ${labels[3]}`);
  let summary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.ok(!summary.includes("Attempt"), summary);
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[3].click()');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Fenrus the Devourer") && document.getElementById("summary").textContent.includes("Pull 4")');
  summary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.ok(!summary.includes("Attempt"), summary);
  const attemptTexts = await cdp.evaluate('Array.from(document.querySelectorAll("#pulls button[data-pull] .pull-attempt")).map(function (n) { return n.textContent; })');
  assert.equal(attemptTexts[0], "Attempt 1");
  assert.equal(attemptTexts[2], "");
  assert.equal(attemptTexts[3], "");
});

test("attempts: re-uploading a pull under a different boss recomputes the raid's attempts", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("b3");
  await putPull(raid, 1, wipeFenrus());
  await putPull(raid, 2, acl);
  await putPull(raid, 3, acl);
  resetControl();
  await openReport(raid);
  await waitUntil(() => control.inFlight === 0 && control.parseRequests.length === 3, 10000, "initial 3 pulls parsed");
  await cdp.waitFor('document.querySelectorAll("#pulls button[data-pull] .pull-attempt")[2].textContent === "Attempt 3"');
  let labels = await pullLabels();
  assert.ok(labels[0].includes("Attempt 1") && labels[1].includes("Attempt 2") && labels[2].includes("Attempt 3"), labels.join(" | "));
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[2].click()');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Fenrus the Devourer") && document.getElementById("summary").textContent.includes("Attempt 3")');

  // Replace pull 2 with another boss; pull 3 drops from Attempt 3 to Attempt 2.
  resetControl();
  await putPull(raid, 2, sfk);
  await pollNow();
  await waitUntil(() => control.parseRequests.some((r) => r.pull === 2) && control.inFlight === 0, 10000, "re-uploaded pull 2 parsed");
  await cdp.waitFor('document.querySelectorAll("#pulls button[data-pull] .pull-name")[1].textContent === "Razorclaw the Butcher"');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Attempt 2")');
  labels = await pullLabels();
  assert.ok(labels[0].includes("Fenrus the Devourer") && labels[0].includes("Attempt 1"), labels[0]);
  assert.ok(labels[1].includes("Razorclaw the Butcher") && !labels[1].includes("Attempt"), labels[1]);
  assert.ok(labels[2].includes("Fenrus the Devourer") && labels[2].includes("Attempt 2"), labels[2]);
  const summary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.match(summary, /Fenrus the Devourer/);
  assert.match(summary, /Attempt 2/);
});

test("attempts: same boss name in another zone is a separate boss", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("b4");
  const otherZone = Buffer.from(
    acl.toString("utf8").replace('ZONE_CHANGE,33,"Shadowfang Keep",1', 'ZONE_CHANGE,33,"Deadmines",1'),
    "utf8",
  );
  assert.notEqual(otherZone.toString("utf8"), acl.toString("utf8"));
  await putPull(raid, 1, acl);
  await putPull(raid, 2, otherZone);
  await putPull(raid, 3, acl);
  resetControl();
  await openReport(raid);
  await waitUntil(() => control.inFlight === 0 && control.parseRequests.length === 3, 10000, "zone test pulls parsed");
  await cdp.waitFor('document.querySelectorAll("#pulls button[data-pull] .pull-attempt")[2].textContent === "Attempt 2"');
  const labels = await pullLabels();
  assert.ok(labels[0].includes("Attempt 1"), labels[0]);
  assert.ok(!labels[1].includes("Attempt"), `different zone must not share attempts: ${labels[1]}`);
  assert.ok(labels[2].includes("Attempt 2"), labels[2]);
});

test("4xx parse failure is not retried until the pull's etag changes", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("a2");
  await putPull(raid, 1, noEncounter);
  await putPull(raid, 2, sfk);
  resetControl();
  await openReport(raid);
  // Pull 2 parses first on the overview, then pull 1 fails with 422.
  await cdp.waitFor('document.getElementById("overview-pulls").textContent.includes("Razorclaw the Butcher")');
  await cdp.waitFor('document.querySelectorAll("#pulls button[data-pull]")[0].textContent.includes("(error)")');
  assert.equal(control.parseRequests.filter((r) => r.pull === 1).length, 1);

  // A manual list refresh with the same etag must not request the failed pull again.
  await pollNow();
  await sleep(600);
  assert.equal(control.parseRequests.filter((r) => r.pull === 1).length, 1);

  // Re-upload pull 1 with valid content: etag changes, state is dropped, pull reloads.
  await putPull(raid, 1, sfk);
  await pollNow();
  await waitUntil(() => control.parseRequests.filter((r) => r.pull === 1).length === 2, 10000, "reload after etag change");
  await cdp.waitFor('!document.querySelectorAll("#pulls button[data-pull]")[0].textContent.includes("(error)")', { timeout: 10000 });
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click()');
  await cdp.waitFor(
    'document.getElementById("summary").textContent.includes("Razorclaw the Butcher") && document.getElementById("summary").textContent.includes("Pull 1")',
  );
  assert.equal(control.parseRequests.filter((r) => r.pull === 1).length, 2);
});

test("network errors and 5xx are retried with increasing delay, then stop after success", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("a3");
  await putPull(raid, 1, sfk);
  const attempts = [];
  let calls = 0;
  resetControl(async (req) => {
    attempts.push(req.at);
    calls += 1;
    if (calls === 1) return { type: "fail", errorReason: "Failed" };
    if (calls === 2) return { type: "fulfill", status: 503, body: { error: "internal error" } };
    return { type: "continue" };
  });
  await openReport(raid);
  await cdp.waitFor('document.getElementById("overview-pulls").textContent.includes("retrying")', { timeout: 5000 });
  await cdp.waitFor('document.getElementById("overview-pulls").textContent.includes("Razorclaw the Butcher")', { timeout: 20000 });
  assert.equal(attempts.length, 3);
  const gap1 = attempts[1] - attempts[0];
  const gap2 = attempts[2] - attempts[1];
  assert.ok(gap1 >= 1800 && gap1 <= 3200, `first retry gap was ${gap1} ms, expected about 2000 ms`);
  assert.ok(gap2 >= 3700 && gap2 <= 5600, `second retry gap was ${gap2} ms, expected about 4000 ms`);
  assert.ok(gap2 > gap1 + 1000, `delays did not increase: ${gap1} ms then ${gap2} ms`);
  assert.equal(control.maxInFlight, 1);
  await sleep(2500);
  assert.equal(attempts.length, 3, "retried again after a successful parse");
});

test("re-uploaded pull on an open page: etag change drops state and reloads", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("a4");
  await putPull(raid, 1, sfk);
  resetControl();
  await openReport(raid);
  await cdp.waitFor('document.getElementById("overview-pulls").textContent.includes("Razorclaw the Butcher")');
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click()');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Razorclaw the Butcher") && document.getElementById("summary").textContent.includes("Pull 1")');
  assert.equal(control.parseRequests.filter((r) => r.pull === 1).length, 1);

  await putPull(raid, 1, acl);
  await pollNow();
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Fenrus the Devourer")', { timeout: 10000 });
  assert.equal(control.parseRequests.filter((r) => r.pull === 1).length, 2);
  const pets = await cdp.evaluate('document.getElementById("pets").textContent');
  assert.ok(pets.includes("Searing Totem II"));
  const damage = await cdp.evaluate('document.getElementById("damage").textContent');
  assert.ok(!damage.includes("Razorclaw"));
  assert.ok(damage.includes("Player5 Realm"));

  // Later polls with the same etag do not reload it again.
  await pollNow();
  await sleep(600);
  assert.equal(control.parseRequests.filter((r) => r.pull === 1).length, 2);
});

test("follows newest pull unless an older pull was clicked; clicking newest resumes", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("a5");
  await putPull(raid, 1, acl);
  await putPull(raid, 2, context);
  resetControl();
  await openReport(raid);
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Raid overview") && document.getElementById("overview-progress").textContent === "All 2 pulls loaded"');
  assert.equal(await cdp.evaluate(SELECTED_VIEW), "overview");
  assert.equal(await cdp.evaluate("location.hash"), "#overview");

  // New pull 3 arrives while following: auto-followed even from the initial overview.
  await putPull(raid, 3, sfk);
  await pollNow();
  await cdp.waitFor(
    'document.getElementById("summary").textContent.includes("Razorclaw the Butcher") && document.getElementById("summary").textContent.includes("Pull 3")',
    { timeout: 10000 },
  );
  assert.equal(await cdp.evaluate(SELECTED_PULL), 3);

  // Click older pull 1.
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click()');
  await cdp.waitFor(
    'document.getElementById("summary").textContent.includes("Fenrus the Devourer") && document.getElementById("summary").textContent.includes("Pull 1")',
  );
  assert.equal(await cdp.evaluate(SELECTED_PULL), 1);

  // New pull 4 arrives: selection stays on pull 1, pull 4 still loads in background.
  await putPull(raid, 4, context);
  await pollNow();
  await cdp.waitFor('document.querySelectorAll("#pulls button[data-pull]").length === 4', { timeout: 10000 });
  await waitUntil(() => control.parseRequests.some((r) => r.pull === 4), 5000, "pull 4 loaded");
  await waitUntil(() => control.inFlight === 0 && control.parseRequests.length === 4, 5000, "pull 4 parsed");
  await sleep(300);
  assert.equal(await cdp.evaluate(SELECTED_PULL), 1);
  let summary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.match(summary, /Fenrus the Devourer/);
  assert.match(summary, /Pull 1/);

  // Click the newest (pull 4): following resumes.
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[3].click()');
  await cdp.waitFor(
    'document.getElementById("summary").textContent.includes("The Ashen Warden") && document.getElementById("summary").textContent.includes("Pull 4")',
  );
  assert.equal(await cdp.evaluate(SELECTED_PULL), 4);

  // New pull 5 arrives: auto-followed again.
  await putPull(raid, 5, sfk);
  await pollNow();
  await cdp.waitFor(
    'document.getElementById("summary").textContent.includes("Razorclaw the Butcher") && document.getElementById("summary").textContent.includes("Pull 5")',
    { timeout: 10000 },
  );
  assert.equal(await cdp.evaluate(SELECTED_PULL), 5);
  assert.equal(control.maxInFlight, 1);
});

test("meters: ranked class bars, effective/raw healing switch, overheal and zero duration", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("a6");
  await putPull(raid, 1, acl);
  await putPull(raid, 2, contextZero);
  resetControl();
  await openReport(raid);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 2 pulls loaded"');
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[1].click()');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("The Ashen Warden") && document.querySelectorAll("#damage .meter-row").length > 0');

  const headings = await cdp.evaluate('Array.from(document.querySelectorAll("h2")).map(function (h) { return h.textContent; })');
  assert.ok(headings.includes("Damage"), `headings: ${headings.join(", ")}`);
  assert.ok(headings.includes("Healing"), `headings: ${headings.join(", ")}`);
  assert.equal(await cdp.evaluate('document.getElementById("heal-effective").getAttribute("aria-pressed")'), "true");
  assert.equal(await cdp.evaluate('document.getElementById("heal-raw").getAttribute("aria-pressed")'), "false");

  // Pull 2 has duration 0.0: per-second is 0.0, never NaN/Infinity.
  let rows = await meterRows("damage");
  const thraxx = rowByName(rows, "Thraxx");
  assert.ok(thraxx, "Thraxx row missing");
  assert.equal(thraxx.rank, "1.");
  assert.match(thraxx.value, /12,500/);
  assert.match(thraxx.value, /0\.0\/s/);
  assert.match(thraxx.pct, /100\.0%/);
  assert.ok(thraxx.bars >= 1 && Number(thraxx.mainWidth) > 0);
  assert.equal(thraxx.icon, "/assets/class-icons/unknown.png");
  const renderedText = await cdp.evaluate("document.body.innerText");
  assert.ok(!/NaN|Infinity/.test(renderedText));

  // Pull 1 (Fenrus): damage 1,082/1,250 at 53.3/61.5 per second, ranked bars.
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click()');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Fenrus the Devourer") && document.querySelectorAll("#damage .meter-row").length === 5');
  rows = await meterRows("damage");
  assert.deepEqual(rows.map((r) => r.name), ["Player5 Realm", "Player2 Realm", "Player1 Realm", "Player3 Realm", "Player4 Realm"]);
  assert.equal(rows[0].rank, "1.");
  assert.equal(rows[0].mainWidth, "75", "top damage bar fills 75% of the track");
  assert.ok(Number(rows[1].mainWidth) < Number(rows[0].mainWidth));
  assert.match(rowByName(rows, "Player1 Realm").value, /1,082 · 53\.3\/s/);
  assert.match(rowByName(rows, "Player5 Realm").value, /1,250 · 61\.5\/s/);
  assert.match(rowByName(rows, "Player5 Realm").pct, /28\.2%/);
  assert.ok(rowByName(rows, "Player5 Realm").cls.includes("cls-mage"));
  assert.ok(rowByName(rows, "Player5 Realm").icon.endsWith("/mage.png"));

  // Effective healing is the default; overheal is shown per row and in the header.
  let healRows = await meterRows("healing");
  assert.equal(rowByName(healRows, "Player2 Realm"), undefined, "zero-healing player is omitted");
  assert.match(rowByName(healRows, "Player4 Realm").value, /^70 · 3\.4\/s$/);
  assert.match(rowByName(healRows, "Player1 Realm").value, /^35 · 1\.7\/s$/);
  assert.equal(rowByName(healRows, "Player1 Realm").pctOnly, "33.3%");
  assert.equal(rowByName(healRows, "Player1 Realm").ohPct, "54.5%");
  assert.ok(Number(rowByName(healRows, "Player1 Realm").ohWidth) > 0);
  assert.match(rowByName(healRows, "Player3 Realm").value, /^0 · 0\.0\/s$/);
  assert.ok(!/\beff\b|\braw\b|\boh\b/.test(healRows.map((r) => r.value + " " + r.pct).join(" ")), "eff/oh suffixes removed from values");
  let healSub = await cdp.evaluate('document.getElementById("healing-sub").textContent');
  assert.match(healSub, /105 effective/);
  assert.match(healSub, /5\.2 HPS/);
  assert.match(healSub, /65 overheal \(38\.2%\)/);

  // Switch to raw healing.
  await cdp.evaluate('document.getElementById("heal-raw").click()');
  await cdp.waitFor('document.getElementById("heal-raw").getAttribute("aria-pressed") === "true"');
  assert.equal(await cdp.evaluate('document.getElementById("heal-effective").getAttribute("aria-pressed")'), "false");
  healRows = await meterRows("healing");
  assert.deepEqual(healRows.map((r) => r.name), ["Player1 Realm", "Player4 Realm", "Player3 Realm"]);
  assert.match(rowByName(healRows, "Player1 Realm").value, /^77 · 3\.8\/s$/);
  assert.match(rowByName(healRows, "Player4 Realm").value, /^70 · 3\.4\/s$/);
  healSub = await cdp.evaluate('document.getElementById("healing-sub").textContent');
  assert.match(healSub, /170 raw/);
  assert.match(healSub, /8\.4 HPS/);
  assert.match(healSub, /65 overheal \(38\.2%\)/);
  await cdp.evaluate('document.getElementById("heal-effective").click()');
});

test("player detail: ability tables, damage taken, deaths, Escape and browser back", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("a7");
  await putPull(raid, 1, withDeathFixture());
  resetControl();
  await openReport(raid);
  await cdp.waitFor('document.getElementById("overview-pulls").textContent.includes("Razorclaw the Butcher")');
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click()');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Razorclaw the Butcher") && document.querySelectorAll("#damage .meter-row").length > 0');

  const openPlayer3 = `(function () {
    var b = Array.from(document.querySelectorAll("#damage .meter-row")).find(function (row) { return row.querySelector(".pname").textContent === "Player3 Realm"; });
    if (!b) return false;
    b.click();
    return true;
  })()`;
  assert.equal(await cdp.evaluate(openPlayer3), true);
  await cdp.waitFor('document.getElementById("detail-dialog").open && document.getElementById("detail-title").textContent === "Player3 Realm" && !document.querySelector("#detail-dialog .detail-load-state")', { timeout: 15000 });

  const detail = await cdp.evaluate(`(function () {
    var body = document.getElementById("detail-body");
    var sections = Array.from(body.querySelectorAll(".detail-section")).map(function (sec) {
      var h = sec.querySelector("h3");
      var table = sec.querySelector("table.data");
      return {
        title: h ? h.textContent : "",
        sub: sec.querySelector(".section-sub") ? sec.querySelector(".section-sub").textContent : "",
        headers: table ? Array.from(table.querySelectorAll("thead th")).map(function (th) { return th.textContent; }) : [],
        rows: table ? Array.from(table.querySelectorAll("tbody tr")).map(function (tr) { return Array.from(tr.children).map(function (td) { return td.textContent.trim(); }); }) : [],
        sources: Array.from(sec.querySelectorAll(".taken-source")).map(function (s) { return s.textContent; }),
        recaps: Array.from(sec.querySelectorAll(".death-recap")).map(function (det) {
          var rt = det.querySelector("table.data");
          return {
            open: det.open,
            summary: det.querySelector("summary") ? det.querySelector("summary").textContent : "",
            headers: rt ? Array.from(rt.querySelectorAll("thead th")).map(function (th) { return th.textContent; }) : [],
            rows: rt ? Array.from(rt.querySelectorAll("tbody tr")).map(function (tr) { return Array.from(tr.children).map(function (td) { return td.textContent.trim(); }); }) : []
          };
        })
      };
    });
    return {
      title: document.getElementById("detail-title").textContent,
      classes: document.getElementById("detail-dialog").className,
      stats: Array.from(body.querySelectorAll(".detail-stats .stat")).map(function (s) { return s.textContent; }),
      sections: sections
    };
  })()`);
  assert.equal(detail.title, "Player3 Realm");
  assert.ok(detail.classes.includes("cls-paladin"));
  assert.ok(detail.sections.length >= 4, "core player detail sections present");
  assert.deepEqual(detail.sections.slice(0, 4).map((s) => s.title), [
    "Damage by ability",
    "Healing by ability",
    "Damage taken by attacker and ability",
    "Deaths",
  ]);
  const dmg = detail.sections[0];
  assert.deepEqual(dmg.headers, ["Ability", "Total", "Share", "Hits", "Crit %", "Avg"]);
  assert.ok(dmg.rows.length >= 5);
  const dmgSum = dmg.rows.reduce((a, r) => a + Number(r[1].replace(/,/g, "")), 0);
  assert.equal(dmgSum, 740, "ability totals add up to the player's damage");
  assert.match(dmg.rows[0][2], /^\d+\.\d%$/);
  assert.match(dmg.rows[0][4], /^\d+\.\d%$/);
  assert.ok(Number(dmg.rows[0][5].replace(/,/g, "")) > 0);
  const heal = detail.sections[1];
  assert.deepEqual(heal.headers, ["Ability", "Effective", "Raw", "Overheal", "Share", "Hits", "Crit %", "Avg Eff"]);
  const healRow = heal.rows.find((r) => r[0] === "Touch of the Grave");
  assert.ok(healRow, "healing ability row missing");
  assert.deepEqual(healRow.slice(1, 4), ["0", "29", "29"]);
  const taken = detail.sections[2];
  assert.ok(taken.headers.includes("Absorb") && taken.headers.includes("Block") && taken.headers.includes("Crush"));
  assert.ok(taken.rows.length > 0);
  assert.ok(taken.sources.some((s) => s.includes("Razorclaw the Butcher")));
  const deaths = detail.sections[3];
  assert.equal(deaths.recaps.length, 1);
  const deathRecap = deaths.recaps[0];
  assert.equal(deathRecap.open, false, "death recap is collapsed by default");
  assert.match(deathRecap.summary, /Killed by Razorclaw the Butcher/);
  assert.match(deathRecap.summary, /Auto Attack/);
  assert.deepEqual(deathRecap.headers, ["Time", "Type", "Source", "Ability", "Amount"]);
  assert.ok(deathRecap.rows.length > 0 && deathRecap.rows.length <= 32);
  assert.match(deathRecap.rows[0][0], /^\d+:\d{2}\.\d$/);
  assert.ok(deathRecap.rows[0][1] === "Damage" || deathRecap.rows[0][1] === "Healing");
  // Expanding the recap reveals the events.
  await cdp.evaluate('document.querySelector(".death-recap summary").click(); true');
  await cdp.waitFor('document.querySelector(".death-recap").open === true');

  // Escape closes the detail view and clears the history entry.
  await pressEscape();
  await cdp.waitFor('!document.getElementById("detail-dialog").open');
  await cdp.waitFor('!history.state || !history.state.csDetail');

  // Browser back closes the detail view too.
  assert.equal(await cdp.evaluate(openPlayer3), true);
  await cdp.waitFor('document.getElementById("detail-dialog").open');
  await cdp.evaluate("history.back(); true");
  await cdp.waitFor('!document.getElementById("detail-dialog").open');
  const afterBack = await cdp.evaluate("history.state && history.state.csDetail ? true : false");
  assert.equal(afterBack, false);
});

test("timeline chart: series, death markers, hover readout, keyboard and toggles", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("a8");
  await putPull(raid, 1, context);
  resetControl();
  await openReport(raid);
  await cdp.waitFor('document.getElementById("overview-pulls").textContent.includes("The Ashen Warden")');
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click()');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("The Ashen Warden")');
  await cdp.evaluate('document.querySelector("#pull-tabs button[data-tab=timeline]").click(); true');
  await cdp.waitFor(`!document.getElementById("tab-timeline").hidden && !!document.querySelector('#timeline-chart[data-timeline-loaded="1"] svg')`);

  const chart = await cdp.evaluate(`(function () {
    var svg = document.querySelector("#timeline-chart svg");
    var r = svg.getBoundingClientRect();
    return {
      width: r.width,
      height: r.height,
      grid: svg.querySelectorAll(".chart-grid").length,
      lines: svg.querySelectorAll(".series-line").length,
      dps: svg.querySelectorAll(".s-dps .series-line").length,
      hps: svg.querySelectorAll(".s-hps .series-line").length,
      dtps: svg.querySelectorAll(".s-dtps .series-line").length,
      deathLines: svg.querySelectorAll(".death-line").length,
      deathDots: svg.querySelectorAll(".death-dot").length,
      dLen: svg.querySelector(".series-line") ? svg.querySelector(".series-line").getAttribute("d").length : 0
    };
  })()`);
  assert.ok(chart.width > 200 && chart.height > 150, JSON.stringify(chart));
  assert.equal(chart.grid, 5);
  assert.equal(chart.lines, 4);
  assert.equal(chart.dps, 1);
  assert.equal(chart.hps, 1);
  assert.equal(chart.dtps, 1);
  assert.equal(await cdp.evaluate('document.querySelectorAll("#timeline-chart .s-bossHeals .series-line").length'), 1);
  assert.equal(chart.deathLines, 1);
  assert.equal(chart.deathDots, 1);
  assert.ok(chart.dLen > 10);

  // Pointer hover readout.
  await cdp.evaluate(`(function () {
    var svg = document.querySelector("#timeline-chart svg");
    var r = svg.getBoundingClientRect();
    svg.dispatchEvent(new PointerEvent("pointermove", { clientX: r.left + r.width * 0.5, clientY: r.top + r.height * 0.5, bubbles: true }));
    return true;
  })()`);
  await cdp.waitFor('!document.getElementById("timeline-readout").className.includes("idle")');
  let readout = await cdp.evaluate('document.getElementById("timeline-readout").textContent');
  assert.match(readout, /^Time \d+:\d{2}/);
  assert.match(readout, /DPS /);
  assert.match(readout, /HPS /);
  assert.match(readout, /DTPS /);
  assert.equal(await cdp.evaluate('document.querySelector(".hover-line").getAttribute("visibility")'), "visible");

  // Keyboard: leave, focus chart, arrow right.
  await cdp.evaluate('document.querySelector("#timeline-chart svg").dispatchEvent(new PointerEvent("pointerleave", { bubbles: true })); true');
  await cdp.waitFor('document.getElementById("timeline-readout").className.includes("idle")');
  await cdp.evaluate(`(function () {
    var svg = document.querySelector("#timeline-chart svg");
    svg.focus();
    svg.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    return true;
  })()`);
  await cdp.waitFor('!document.getElementById("timeline-readout").className.includes("idle")');
  readout = await cdp.evaluate('document.getElementById("timeline-readout").textContent');
  assert.match(readout, /Time 0:00/);

  // Toggle DPS off and back on.
  await cdp.evaluate('document.querySelector("#timeline-legend button[data-series=dps]").click(); true');
  await cdp.waitFor('document.querySelector("#timeline-legend button[data-series=dps]").getAttribute("aria-pressed") === "false"');
  assert.equal(await cdp.evaluate('document.querySelectorAll("#timeline-chart .s-dps").length'), 0);
  assert.equal(await cdp.evaluate('document.querySelectorAll("#timeline-chart .series-line").length'), 3);
  await cdp.evaluate('document.querySelector("#timeline-legend button[data-series=dps]").click(); true');
  await cdp.waitFor('document.querySelector("#timeline-legend button[data-series=dps]").getAttribute("aria-pressed") === "true"');
  assert.equal(await cdp.evaluate('document.querySelectorAll("#timeline-chart .series-line").length'), 4);

  // Toggle death markers off and back on.
  await cdp.evaluate('document.querySelector("#timeline-legend button[data-series=deaths]").click(); true');
  await cdp.waitFor('document.querySelector("#timeline-legend button[data-series=deaths]").getAttribute("aria-pressed") === "false"');
  assert.equal(await cdp.evaluate('document.querySelectorAll("#timeline-chart .death-dot").length'), 0);
  await cdp.evaluate('document.querySelector("#timeline-legend button[data-series=deaths]").click(); true');
  await cdp.waitFor('document.querySelectorAll("#timeline-chart .death-dot").length === 1');

  // Missing killing-blow fields stay missing ("—"), not invented as zero.
  await cdp.evaluate(`(function () {
    var row = Array.from(document.querySelectorAll("#damage .meter-row")).find(function (r) { return r.querySelector(".pname").textContent === "Mírelle"; });
    row.click();
    return true;
  })()`);
  await cdp.waitFor('document.getElementById("detail-dialog").open');
  const deathSummary = await cdp.evaluate(`(function () {
    var sec = Array.from(document.querySelectorAll("#detail-body .detail-section")).find(function (s) { return s.querySelector("h3").textContent === "Deaths"; });
    var det = sec.querySelector(".death-recap");
    return { summary: det.querySelector("summary").textContent, open: det.open, hasRecapTable: !!det.querySelector("table.data") };
  })()`);
  assert.equal(deathSummary.open, false);
  assert.match(deathSummary.summary, /0:55/);
  assert.match(deathSummary.summary, /Killed by Unknown/);
  assert.match(deathSummary.summary, /Blow —/);
  assert.match(deathSummary.summary, /Damage —/);
  assert.doesNotMatch(deathSummary.summary, /Damage 0/);
  assert.equal(deathSummary.hasRecapTable, true);
  await pressEscape();
  await cdp.waitFor('!document.getElementById("detail-dialog").open');
});

test("script payloads in player, ability and attacker names render as text everywhere", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("a9");
  const playerPayload = "<img src=x onerror=alert(1)>";
  const abilityPayload = "<script>alert(2)</script>";
  const attackerPayload = "<img src=x onerror=alert(3)>";
  const payloadLog = Buffer.from(
    sfk.toString("utf8")
      .split("Player3-Realm-Normal-EU").join(playerPayload)
      .split("Consecration").join(abilityPayload)
      .split("Razorclaw the Butcher").join(attackerPayload),
    "utf8",
  );
  await putPull(raid, 1, payloadLog);
  const parsed = await fetchParsed(raid, 1);
  assert.ok(parsed.players.some((p) => p.name === playerPayload));
  assert.ok(parsed.players.find((p) => p.name === playerPayload).abilities.some((a) => a[0] === abilityPayload));
  assert.ok(parsed.players.find((p) => p.name === playerPayload).damageTakenBy.some((s) => s[0] === attackerPayload));

  const hook = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "window.__xssFired = false; window.alert = function () { window.__xssFired = true; };",
  });
  try {
    resetControl();
    await openReport(raid);
    await cdp.waitFor(`document.getElementById("overview-pulls").textContent.includes(${JSON.stringify(attackerPayload)})`);
    await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click()');
    await cdp.waitFor(`document.querySelector("#summary h1").textContent === ${JSON.stringify(attackerPayload)} && document.querySelectorAll("#damage .meter-row").length > 0`);
    const pre = await cdp.evaluate(`({
      title: document.querySelector("#summary h1").textContent,
      nav: document.getElementById("pulls").textContent,
      meters: document.getElementById("damage").textContent,
      imgs: document.querySelectorAll("img[src='x'], img[onerror], svg[onload], script:not([src])").length,
      scripts: document.querySelectorAll("script").length
    })`);
    assert.equal(pre.title, attackerPayload);
    assert.ok(pre.nav.includes(attackerPayload));
    assert.ok(pre.meters.includes(playerPayload));
    assert.equal(pre.imgs, 0);
    assert.equal(pre.scripts, 1);

    const clicked = await cdp.evaluate(`(function () {
      var row = Array.from(document.querySelectorAll("#damage .meter-row")).find(function (r) { return r.querySelector(".pname").textContent === ${JSON.stringify(playerPayload)}; });
      if (!row) return false;
      row.click();
      return true;
    })()`);
    assert.equal(clicked, true);
    await cdp.waitFor('document.getElementById("detail-dialog").open');
    const post = await cdp.evaluate(`({
      text: document.getElementById("detail-dialog").innerText,
      bodyText: document.body.innerText,
      bad: document.querySelectorAll("img[src='x'], img[onerror], svg[onload], script:not([src])").length,
      scripts: document.querySelectorAll("script").length,
      fired: window.__xssFired
    })`);
    assert.ok(post.text.includes(playerPayload), "player payload missing from detail text");
    assert.ok(post.text.includes(abilityPayload), "ability payload missing from detail text");
    assert.ok(post.text.includes(attackerPayload), "attacker payload missing from detail text");
    assert.ok(post.bodyText.includes(abilityPayload));
    assert.equal(post.bad, 0);
    assert.equal(post.scripts, 1);
    assert.equal(post.fired, false);

    // Hovering the timeline also renders any log-derived death names as text.
    await pressEscape();
    await cdp.waitFor('!document.getElementById("detail-dialog").open');
  } finally {
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: hook.identifier });
  }
});


test("overview: default view, partial loading state, combined totals, pull table, hash and history", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("c1");
  await putPull(raid, 1, acl);
  await putPull(raid, 2, context);
  await putPull(raid, 3, sfk);
  let releasePull1;
  const hold = new Promise((resolve) => { releasePull1 = resolve; });
  resetControl(async (req) => {
    if (req.pull === 1) await hold;
    return { type: "continue" };
  });
  await openReport(raid);
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Raid overview") && document.getElementById("overview-progress").textContent.includes("Loaded 2 of 3")');
  await waitUntil(() => control.parseRequests.length === 3 && control.inFlight === 1, 10000, "pull 1 held in flight");
  assert.equal(await cdp.evaluate(SELECTED_VIEW), "overview");
  assert.equal(await cdp.evaluate("location.hash"), "#overview");
  let summary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.ok(!summary.includes("Loaded 2 of 3"), "loading progress is shown once, not in the summary");
  assert.ok(!/Partial/.test(summary), "summary does not duplicate the partial badge");
  const progress = await cdp.evaluate('({ text: document.getElementById("overview-progress").textContent, hidden: document.getElementById("overview-progress").hidden })');
  assert.ok(progress.text.includes("Loaded 2 of 3"));
  assert.equal(progress.hidden, false, "loading progress is visible while loading");
  let dmgSub = await cdp.evaluate('document.getElementById("overview-damage-sub").textContent');
  assert.match(dmgSub, /^Partial data — /);
  const tableBefore = await cdp.evaluate('document.getElementById("overview-pulls").textContent');
  // The pull table renders boss/result from summary metadata before parsing.
  assert.match(tableBefore, /Fenrus the Devourer/);
  assert.match(tableBefore, /The Ashen Warden/);
  assert.match(tableBefore, /Razorclaw the Butcher/);
  assert.ok(/Kill|Wipe/.test(tableBefore));
  assert.ok(!tableBefore.includes("Loading encounter…"), "metadata row should render before parsing");

  releasePull1();
  await waitUntil(() => control.inFlight === 0 && control.parseRequests.length === 3, 15000, "all overview pulls parsed");
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 3 pulls loaded"');
  summary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.ok(!/\bComplete\b/.test(summary), "overview no longer claims COMPLETE");
  assert.ok(!/All pulls loaded/i.test(summary), "loading progress is hidden once complete");
  assert.equal(await cdp.evaluate('document.getElementById("overview-progress").hidden'), true);
  assert.match(summary, /07\/27\/2026/);
  assert.match(summary, /Kills3/);
  assert.match(summary, /Wipes0/);
  assert.match(summary, /Total fight time1:31/);
  assert.equal((summary.match(/1:31/g) || []).length, 1, "fight time appears once in the overview summary");
  const visibleAllLoaded = await cdp.evaluate('(document.body.innerText.match(/all pulls loaded/gi) || []).length');
  assert.equal(visibleAllLoaded, 0, "completed progress message is not repeated on screen");
  dmgSub = await cdp.evaluate('document.getElementById("overview-damage-sub").textContent');
  assert.match(dmgSub, /^371,962 total · /);
  assert.ok(!dmgSub.includes("Partial"));
  const healSub = await cdp.evaluate('document.getElementById("overview-healing-sub").textContent');
  assert.match(healSub, /^3,666,605 effective · /);
  const table = await cdp.evaluate(`(function () {
    var t = document.querySelector("#overview-pulls table");
    return {
      headers: Array.from(t.querySelectorAll("thead th")).map(function (th) { return th.textContent; }),
      rows: Array.from(t.querySelectorAll("tbody tr")).map(function (tr) { return Array.from(tr.children).map(function (td) { return td.textContent; }); })
    };
  })()`);
  assert.deepEqual(table.headers, ["Pull", "Boss", "Result", "Duration", "DPS", "HPS", "Deaths"]);
  assert.equal(table.rows.length, 3);
  assert.ok(table.rows[0][1].includes("Fenrus the Devourer") && table.rows[0][2] === "Kill");
  assert.match(table.rows[0][4], /^\d+\.\d$/);
  assert.match(table.rows[0][5], /^\d+\.\d$/);
  assert.equal(table.rows[1][6], "1");
  // Clicking a pull link opens that pull and updates the hash.
  await cdp.evaluate(`(function () {
    var row = Array.from(document.querySelectorAll("#overview-pulls tbody tr")).find(function (tr) { return tr.textContent.includes("The Ashen Warden"); });
    row.querySelector(".pull-link").click();
    return true;
  })()`);
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Pull 2") && document.getElementById("summary").textContent.includes("The Ashen Warden")');
  assert.equal(await cdp.evaluate("location.hash"), "#pull=2");
  assert.equal(await cdp.evaluate(SELECTED_PULL), 2);
  // Back and forward navigate between the pull and the overview.
  await cdp.evaluate("history.back(); true");
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Raid overview")');
  assert.equal(await cdp.evaluate("location.hash"), "#overview");
  assert.equal(await cdp.evaluate(SELECTED_VIEW), "overview");
  await cdp.evaluate("history.forward(); true");
  await cdp.waitFor('document.getElementById("summary").textContent.includes("The Ashen Warden") && document.getElementById("summary").textContent.includes("Pull 2")');
  assert.equal(await cdp.evaluate("location.hash"), "#pull=2");
  // Overview item returns to the overview.
  await cdp.evaluate('document.getElementById("overview-button").click(); true');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Raid overview")');
  assert.equal(await cdp.evaluate("location.hash"), "#overview");
  // A shared link with a pull hash opens that pull directly.
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raid}#pull=3` });
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Razorclaw the Butcher") && document.getElementById("summary").textContent.includes("Pull 3")', { timeout: 15000 });
  assert.equal(await cdp.evaluate("location.hash"), "#pull=3");
  assert.equal(await cdp.evaluate(SELECTED_PULL), 3);
});

test("friendly damage, utility/buff/consumable tabs, teammate labels and death recap", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("c2");
  await putPull(raid, 1, richContext());
  await putPull(raid, 2, sfk);
  resetControl();
  await openReport(raid);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 2 pulls loaded"');
  let dmgSub = await cdp.evaluate('document.getElementById("overview-damage-sub").textContent');
  assert.match(dmgSub, /^355,023 total · /, "overview excludes friendly damage");
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click()');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("The Ashen Warden") && document.getElementById("summary").textContent.includes("Pull 1")');
  const summary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.match(summary, /Friendly damage17,500/);
  assert.match(summary, /Raid damage352,170/);
  const dmgRows = await meterRows("damage");
  assert.match(rowByName(dmgRows, "Thraxx").value, /^172,870/);
  assert.ok(!rowByName(dmgRows, "Thraxx").value.includes("190,370"));
  const tabs = await cdp.evaluate('Array.from(document.querySelectorAll("#pull-tabs button")).filter(function (b) { return !b.hidden; }).map(function (b) { return b.textContent; })');
  assert.deepEqual(tabs, ["Damage & Healing", "Utility", "Death Log", "Timeline", "Consumes", "Gear", "Events"]);
  await cdp.evaluate('document.querySelector("#pull-tabs button[data-tab=timeline]").click(); true');
  await cdp.waitFor('!document.getElementById("tab-timeline").hidden');
  await cdp.waitFor('document.getElementById("timeline-sub").textContent.includes("DPS avg")');
  const timelineSub = await cdp.evaluate('document.getElementById("timeline-sub").textContent');
  assert.match(timelineSub, /5,869\.5 DPS avg/);
  await cdp.evaluate('document.querySelector("#pull-tabs button[data-tab=utility]").click(); true');
  await cdp.waitFor('!document.getElementById("tab-utility").hidden');
  let body = await cdp.evaluate('document.getElementById("utility-body").textContent');
  assert.match(body, /Interrupts/);
  assert.match(body, /Dispels/);
  assert.match(body, /Ashen Bolt/);
  assert.match(body, /Partial data/);
  assert.match(body, /Power Word: Shield/);
  assert.match(body, /72\.5%/);
  await cdp.evaluate('document.querySelector("#pull-tabs button[data-tab=consumes]").click(); true');
  await cdp.waitFor('!document.getElementById("tab-consumes").hidden');
  body = await cdp.evaluate('document.getElementById("consumables-body").textContent');
  assert.match(body, /uses before the pull are missing/i);
  assert.match(body, /Restore Mana/);
  assert.match(body, /Potions/);

  // Detail shows friendly damage separately and labels friendly attackers.
  await cdp.evaluate('document.querySelector("#pull-tabs button[data-tab=meters]").click(); true');
  await cdp.waitFor('!document.getElementById("tab-meters").hidden');
  await cdp.evaluate(`(function () {
    var row = Array.from(document.querySelectorAll("#damage .meter-row")).find(function (r) { return r.querySelector(".pname").textContent === "Thraxx"; });
    row.click();
    return true;
  })()`);
  await cdp.waitFor('document.getElementById("detail-dialog").open');
  const thraxx = await cdp.evaluate(`(function () {
    var body = document.getElementById("detail-body");
    return {
      sections: Array.from(body.querySelectorAll(".detail-section h3")).map(function (h) { return h.textContent; }),
      stats: Array.from(body.querySelectorAll(".detail-stats .stat")).map(function (s) { return s.textContent; }),
      friendly: Array.from(body.querySelectorAll(".detail-section")).find(function (s) { return s.querySelector("h3").textContent === "Friendly damage"; }).textContent
    };
  })()`);
  assert.ok(thraxx.sections.includes("Friendly damage"));
  assert.ok(thraxx.stats.some((s) => s.includes("Friendly damage17,500")));
  assert.match(thraxx.friendly, /Auto Attack/);
  assert.match(thraxx.friendly, /17,500/);
  assert.match(thraxx.friendly, /100\.0%/);
  await cdp.evaluate('document.getElementById("detail-close").click(); true');
  await cdp.waitFor('!document.getElementById("detail-dialog").open');

  // Mírelle: teammate damage taken, teammate killer and collapsed recap.
  await cdp.evaluate(`(function () {
    var row = Array.from(document.querySelectorAll("#damage .meter-row")).find(function (r) { return r.querySelector(".pname").textContent === "Mírelle"; });
    row.click();
    return true;
  })()`);
  await cdp.waitFor('document.getElementById("detail-dialog").open && document.getElementById("detail-title").textContent === "Mírelle" && !document.querySelector(".detail-load-state")');
  const mirelle = await cdp.evaluate(`(function () {
    var body = document.getElementById("detail-body");
    var taken = Array.from(body.querySelectorAll(".detail-section")).find(function (s) { return s.querySelector("h3").textContent.indexOf("Damage taken by attacker") === 0; });
    var deaths = Array.from(body.querySelectorAll(".detail-section")).find(function (s) { return s.querySelector("h3").textContent === "Deaths"; });
    var det = deaths.querySelector(".death-recap");
    return {
      takenSources: taken.textContent,
      summary: det.querySelector("summary").textContent,
      open: det.open,
      recap: det.textContent
    };
  })()`);
  assert.match(mirelle.takenSources, /Thraxx/);
  assert.match(mirelle.takenSources, /teammate/);
  assert.match(mirelle.summary, /Killed by Thraxx/);
  assert.match(mirelle.summary, /teammate/);
  assert.equal(mirelle.open, false);
  await cdp.evaluate('document.querySelector(".death-recap summary").click(); true');
  await cdp.waitFor('document.querySelector(".death-recap").open === true');
  const expanded = await cdp.evaluate('document.querySelector(".death-recap").textContent');
  assert.match(expanded, /Damage/);
  assert.match(expanded, /Auto Attack/);
  assert.match(expanded, /5,000/);
  assert.match(expanded, /Healing/);
  assert.match(expanded, /teammate/);
  await cdp.evaluate('document.getElementById("detail-close").click(); true');

  // Pull 2 has no utility/consumes data: all PR4 tabs stay available with empty states.
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[1].click()');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Razorclaw the Butcher")');
  const tabs2 = await cdp.evaluate('Array.from(document.querySelectorAll("#pull-tabs button")).filter(function (b) { return !b.hidden; }).map(function (b) { return b.textContent; })');
  assert.deepEqual(tabs2, ["Damage & Healing", "Utility", "Death Log", "Timeline", "Consumes", "Gear", "Events"]);
  await cdp.evaluate('document.querySelector("#pull-tabs button[data-tab=utility]").click(); true');
  await cdp.waitFor('!document.getElementById("tab-utility").hidden');
  body = await cdp.evaluate('document.getElementById("utility-body").textContent');
  assert.match(body, /Partial data/);
  assert.match(body, /Clearcasting/);
});

test("script payloads in buff, utility, consumable and recap text render as text", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("c3");
  const playerPayload = "<img src=x onerror=alert(1)>";
  const buffPayload = "<script>alert(2)</script>";
  const itemPayload = "<img src=x onerror=alert(3)>";
  const utilPayload = "<img src=x onerror=alert(4)>";
  let text = richContext().toString("utf8").split("Thraxx-Nebula-US").join(playerPayload);
  text = text.split("Power Word: Shield").join(buffPayload);
  text = text.split("Restore Mana").join(itemPayload);
  const lines = text.split("\n").map((ln) => {
    if (ln.includes("SPELL_INTERRUPT") && ln.includes('"Ashen Warden"')) {
      return ln.replace('"Ashen Warden"', '"' + utilPayload + '"');
    }
    return ln;
  });
  const payloadLog = Buffer.from(lines.join("\n"), "utf8");
  await putPull(raid, 1, payloadLog);
  const parsed = await fetchParsed(raid, 1);
  assert.ok(parsed.players.some((p) => p.name === playerPayload));
  assert.ok(parsed.buffs.some((b) => b[0] === playerPayload && b[1] === buffPayload));
  assert.ok(parsed.consumables.some((c) => c[0] === playerPayload && c[2] === itemPayload));
  assert.ok(parsed.interrupts.some((i) => i[1] === playerPayload && i[2] === utilPayload));
  assert.ok(parsed.deaths.some((d) => d.recap.some((ev) => ev[2] === playerPayload)));

  const hook = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "window.__xssFired = false; window.alert = function () { window.__xssFired = true; };",
  });
  try {
    resetControl();
    await openReport(raid);
    await cdp.waitFor('document.getElementById("overview-pulls").textContent.includes("The Ashen Warden")');
    await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click()');
    await cdp.waitFor('document.getElementById("summary").textContent.includes("The Ashen Warden") && document.querySelectorAll("#damage .meter-row").length > 0');
    await cdp.evaluate('document.querySelector("#pull-tabs button[data-tab=utility]").click(); true');
    await cdp.waitFor('!document.getElementById("tab-utility").hidden');
    const utilText = await cdp.evaluate('document.getElementById("utility-body").innerText');
    assert.ok(utilText.includes(utilPayload));
    assert.ok(utilText.includes(buffPayload));
    await cdp.evaluate('document.querySelector("#pull-tabs button[data-tab=consumes]").click(); true');
    await cdp.waitFor('!document.getElementById("tab-consumes").hidden');
    assert.ok((await cdp.evaluate('document.getElementById("consumables-body").innerText')).includes(itemPayload));
    await cdp.evaluate('document.querySelector("#pull-tabs button[data-tab=meters]").click(); true');
    await cdp.waitFor('!document.getElementById("tab-meters").hidden');
    await cdp.evaluate(`(function () {
      var row = Array.from(document.querySelectorAll("#damage .meter-row")).find(function (r) { return r.querySelector(".pname").textContent === "Mírelle"; });
      row.click();
      return true;
    })()`);
    await cdp.waitFor('document.getElementById("detail-dialog").open && !document.querySelector(".detail-load-state")');
    await cdp.evaluate('document.querySelector(".death-recap summary").click(); true');
    await cdp.waitFor('document.querySelector(".death-recap").open === true');
    const state = await cdp.evaluate(`({
      dialog: document.getElementById("detail-dialog").innerText,
      page: document.body.textContent,
      bad: document.querySelectorAll("img[src='x'], img[onerror], svg[onload], script:not([src])").length,
      scripts: document.querySelectorAll("script").length,
      fired: window.__xssFired
    })`);
    assert.ok(state.dialog.includes(playerPayload));
    assert.ok(state.page.includes(buffPayload));
    assert.ok(state.page.includes(itemPayload));
    assert.ok(state.page.includes(utilPayload));
    assert.equal(state.bad, 0);
    assert.equal(state.scripts, 1);
    assert.equal(state.fired, false);
    await pressEscape();
    await cdp.waitFor('!document.getElementById("detail-dialog").open');
  } finally {
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: hook.identifier });
  }
});

test("class labels reach 4.5:1 contrast on both filled bars and empty rows", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("c4");
  await putPull(raid, 1, acl);
  resetControl();
  await openReport(raid);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 pull loaded"');
  const ratios = await cdp.evaluate(`(function () {
    function parseHex(h) {
      h = h.trim().replace("#", "");
      if (h.length === 3) h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2);
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    function lum(rgb) {
      var v = rgb.map(function (c) {
        c = c / 255;
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    }
    function contrast(a, b) {
      var la = lum(a), lb = lum(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    }
    function blend(fg, bg, a) {
      return [a * fg[0] + (1 - a) * bg[0], a * fg[1] + (1 - a) * bg[1], a * fg[2] + (1 - a) * bg[2]];
    }
    var empty = [0x1d, 0x1f, 0x24];
    var names = ["warrior", "paladin", "hunter", "rogue", "priest", "shaman", "mage", "warlock", "druid", "unknown"];
    var out = {};
    for (var i = 0; i < names.length; i++) {
      var probe = document.createElement("div");
      probe.className = "cls-" + names[i];
      probe.hidden = true;
      document.body.appendChild(probe);
      var cs = getComputedStyle(probe);
      var bar = parseHex(cs.getPropertyValue("--class-color"));
      var text = parseHex(cs.getPropertyValue("--class-text"));
      var filled = blend(bar, empty, 0.34);
      out[names[i]] = {
        empty: contrast(text, empty),
        filled: contrast(text, filled)
      };
      probe.remove();
    }
    return out;
  })()`);
  for (const [cls, pair] of Object.entries(ratios)) {
    assert.ok(pair.empty >= 4.5, `${cls} on empty row: ${pair.empty.toFixed(2)}`);
    assert.ok(pair.filled >= 4.5, `${cls} on filled bar: ${pair.filled.toFixed(2)}`);
  }
});

test("phone overview shows boss, result, duration, DPS and deaths without sideways scrolling", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = rid("c5");
  await putPull(raid, 1, acl);
  await putPull(raid, 2, context);
  await putPull(raid, 3, sfk);
  resetControl();
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await openReport(raid);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 3 pulls loaded"');
  const layout = await cdp.evaluate(`(function () {
    var table = document.querySelector("#overview-pulls table");
    var wrap = table.parentElement;
    var rows = Array.from(table.querySelectorAll("tbody tr")).map(function (tr) {
      var cells = Array.from(tr.children);
      function info(i) {
        var r = cells[i].getBoundingClientRect();
        var cs = getComputedStyle(cells[i]);
        return { text: cells[i].textContent, display: cs.display, left: r.left, right: r.right, top: r.top, height: r.height };
      }
      return { result: info(2), duration: info(3), dps: info(4), hps: info(5), deaths: info(6), boss: info(1), rowRight: tr.getBoundingClientRect().right };
    });
    return {
      wrapScroll: wrap.scrollWidth,
      wrapClient: wrap.clientWidth,
      docScroll: document.documentElement.scrollWidth,
      docClient: document.documentElement.clientWidth,
      innerWidth: window.innerWidth,
      rows: rows
    };
  })()`);
  assert.ok(layout.wrapScroll <= layout.wrapClient + 1, `overview table scrolls sideways: ${layout.wrapScroll} > ${layout.wrapClient}`);
  assert.ok(layout.docScroll <= layout.docClient + 1, `page overflows: ${layout.docScroll} > ${layout.docClient}`);
  assert.equal(layout.rows.length, 3);
  for (const row of layout.rows) {
    for (const key of ["boss", "result", "duration", "dps", "deaths"]) {
      assert.notEqual(row[key].display, "none", `${key} hidden`);
      assert.ok(row[key].text.trim().length > 0, `${key} empty`);
      assert.ok(row[key].left >= 0 && row[key].right <= layout.innerWidth + 1, `${key} outside viewport: ${JSON.stringify(row[key])}`);
      assert.ok(row[key].height > 0, `${key} has no height`);
    }
    assert.equal(row.hps.display, "none", "HPS column should be trimmed on phone");
  }
});
