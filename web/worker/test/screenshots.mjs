// Captures every fixture-driven home and report view/state at 1440px, 1024px
// and 390px into SCREENSHOT_DIR (default: <os temp>/csl-screens). Uses only the
// public parser fixtures. Not part of the node --test suite; run with:
// node test/screenshots.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { launchChromium, sleep } from "./cdp.mjs";
import { startWorker, testdataDir, TOKEN } from "./server.mjs";

const outBase = process.env.SCREENSHOT_DIR || path.join(os.tmpdir(), "csl-screens");
for (const d of ["1440", "1024", "390"]) {
  fs.mkdirSync(path.join(outBase, d), { recursive: true });
}

const fixtureContext = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));
const fixtureAcl = fs.readFileSync(path.join(testdataDir, "acl_fenrus_pull.txt"));
const fixtureSfk = fs.readFileSync(path.join(testdataDir, "sfk_boss_tail.txt"));

function rid(tag) {
  return tag.padEnd(32, "0");
}
function richContext() {
  const lines = fixtureContext.toString("utf8").split("\n");
  const out = [];
  const friendlyLine = '7/27/2026 20:05:54.500-4  SWING_DAMAGE,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,Player-1168-0A1B2C02,"Mírelle-Nebula-US",0x514,0x80000000,Player-1168-0A1B2C01,0000000000000000,842000,905000,18420,0,9800,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,639,5000,5200,-1,1,0,0,0,nil,nil,nil';
  const consumableLine = '7/27/2026 20:05:49.000-4  SPELL_CAST_SUCCESS,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,0000000000000000,nil,0x80000000,0x80000000,17530,"Restore Mana",0x1,Player-1168-0A1B2C01,0000000000000000,842000,905000,18420,0,9800,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,639,5000,5200,-1,1,0,0,0,nil,nil,nil';
  for (const raw of lines) {
    let ln = raw;
    if (ln.startsWith("7/27/2026 20:05:01.100-4  SWING_DAMAGE,Player-1168-0A1B2C01")) {
      ln = ln.replace('Creature-0-4232-2662-31585-214502-000012AB,"Ashen Warden",0xa48,0x80,', 'Player-1168-0A1B2C02,"Mírelle-Nebula-US",0x514,0x80000000,');
    }
    if (ln.startsWith("7/27/2026 20:05:55.000-4  UNIT_DIED")) out.push(friendlyLine);
    if (ln.includes("ENCOUNTER_END")) out.push(consumableLine);
    out.push(ln);
  }
  return Buffer.from(out.join("\n") + "\n", "utf8");
}
function wipeFenrus() {
  return Buffer.from(fixtureAcl.toString("utf8").replace('ENCOUNTER_END,2753,"Fenrus the Devourer",1,5,1,20298', 'ENCOUNTER_END,2753,"Fenrus the Devourer",1,5,0,20298'), "utf8");
}

const server = await startWorker();
const closedServer = await startWorker({ vars: { PUBLIC_UPLOADS: "false" } });
const browser = await launchChromium();
const cdp = browser.cdp;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-shots-"));

const control = {
  sessionsMode: "pass",
  sessionsHold: false,
  releaseSessions: null,
  putMode: "pass",
  putHold: false,
  releasePut: null,
  failList: false,
  pullFail: new Map(), // "raid:pull" -> status
  pullHold: new Map(), // "raid:pull" -> release fn
  detailMode: "pass",
  detailHold: false,
  releaseDetail: null,
  eventsMode: "pass",
};
cdp.on("Fetch.requestPaused", (params) => {
  const req = params.request;
  let url;
  try { url = new URL(req.url); } catch { return; }
  const p = url.pathname;
  (async () => {
    if (/^\/api\/sessions$/.test(p) || /^\/api\/raids\/[0-9a-f]{32}$/.test(p)) {
      if (control.failList) {
        await cdp.send("Fetch.fulfillRequest", {
          requestId: params.requestId, responseCode: 500,
          responseHeaders: [{ name: "Content-Type", value: "application/json" }],
          body: Buffer.from(JSON.stringify({ error: "injected" })).toString("base64"),
        });
        return;
      }
      if (p !== "/api/sessions") {
        await cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
        return;
      }
      if (control.sessionsMode === "hold") {
        await new Promise((r) => { control.releaseSessions = r; });
      }
      if (control.sessionsMode === "fail") {
        await cdp.send("Fetch.fulfillRequest", {
          requestId: params.requestId, responseCode: 500,
          responseHeaders: [{ name: "Content-Type", value: "application/json" }],
          body: Buffer.from(JSON.stringify({ error: "injected" })).toString("base64"),
        });
        return;
      }
      if (control.sessionsMode === "empty") {
        await cdp.send("Fetch.fulfillRequest", {
          requestId: params.requestId, responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
          body: Buffer.from(JSON.stringify({ sessions: [], nextCursor: null })).toString("base64"),
        });
        return;
      }
      await cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
      return;
    }
    if (req.method === "PUT" && /^\/api\/raids\/[0-9a-f]{32}\/pulls\/\d+$/.test(p)) {
      if (control.putHold) await new Promise((r) => { control.releasePut = r; });
      if (control.putMode === "fail") {
        await cdp.send("Fetch.fulfillRequest", {
          requestId: params.requestId, responseCode: 429,
          responseHeaders: [{ name: "Content-Type", value: "application/json" }, { name: "Retry-After", value: "4" }],
          body: Buffer.from(JSON.stringify({ error: "injected busy" })).toString("base64"),
        });
        return;
      }
      await cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
      return;
    }
    const pullM = /^\/api\/raids\/([0-9a-f]{32})\/pulls\/(\d+)$/.exec(p);
    if (req.method === "GET" && pullM) {
      const key = pullM[1] + ":" + pullM[2];
      if (control.pullHold.has(key)) await new Promise((r) => control.pullHold.set(key, r));
      if (control.pullFail.has(key)) {
        await cdp.send("Fetch.fulfillRequest", {
          requestId: params.requestId, responseCode: control.pullFail.get(key),
          responseHeaders: [{ name: "Content-Type", value: "application/json" }],
          body: Buffer.from(JSON.stringify({ error: "injected parse failure" })).toString("base64"),
        });
        return;
      }
      await cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
      return;
    }
    if (/\/detail$/.test(p)) {
      if (control.detailMode === "fail") {
        await cdp.send("Fetch.fulfillRequest", {
          requestId: params.requestId, responseCode: 500,
          responseHeaders: [{ name: "Content-Type", value: "application/json" }],
          body: Buffer.from(JSON.stringify({ error: "injected detail failure" })).toString("base64"),
        });
        return;
      }
      if (control.detailHold) await new Promise((r) => { control.releaseDetail = r; });
      await cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
      return;
    }
    if (/\/events$/.test(p) && control.eventsMode === "fail") {
      await cdp.send("Fetch.fulfillRequest", {
        requestId: params.requestId, responseCode: 503,
        responseHeaders: [{ name: "Content-Type", value: "application/json" }],
        body: Buffer.from(JSON.stringify({ error: "injected events failure" })).toString("base64"),
      });
      return;
    }
    await cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
  })().catch(() => {});
});
await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/*", requestStage: "Request" }] });

async function shot(name, width, height = width === 390 ? 844 : 1000) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
  await sleep(180);
  const res = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  const p = path.join(outBase, String(width), name + ".png");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.from(res.data, "base64"));
  console.log(path.relative(outBase, p));
}
async function shotMain(name) {
  for (const w of [1440, 390]) await shot(name, w, w === 390 ? 844 : (w === 1440 ? 1000 : 900));
}
async function shotAll(name) {
  for (const w of [1440, 1024, 390]) await shot(name, w, w === 390 ? 844 : 1000);
}
async function choose(filePath) {
  await cdp.send("DOM.enable");
  const doc = await cdp.send("DOM.getDocument");
  const node = await cdp.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#file-input" });
  await cdp.send("DOM.setFileInputFiles", { files: [filePath], nodeId: node.nodeId });
}
function writeLog(name, bytes) {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, bytes);
  return p;
}
async function putPull(raidId, n, body) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/gzip" },
    body: zlib.gzipSync(body),
  });
  if (res.status !== 201) throw new Error("put pull failed " + res.status + " " + (await res.text()));
  await res.text();
}
async function openReport(raid, hash = "") {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raid}${hash}` });
  await cdp.waitFor("document.readyState === 'complete' && !!document.getElementById('status')", { timeout: 15000 });
}
async function openHome(base) {
  await cdp.send("Page.navigate", { url: base + "/" });
  await cdp.waitFor("document.readyState === 'complete' && !!document.getElementById('sessions-loading')", { timeout: 15000 });
}
async function clickTab(tab) {
  await cdp.evaluate(`document.querySelector('#pull-tabs button[data-tab="${tab}"]').click(); true`);
  await cdp.waitFor(`!document.getElementById("tab-${tab}").hidden`);
}

// ── Home states ─────────────────────────────────────────────────────────
control.sessionsMode = "hold";
await openHome(server.base);
await cdp.waitFor("document.getElementById('sessions-loading').hidden === false");
await shotMain("home-loading");
control.sessionsMode = "fail";
if (control.releaseSessions) control.releaseSessions();
await cdp.waitFor("document.getElementById('sessions-error').hidden === false");
await shotMain("home-error");
control.sessionsMode = "empty";
await cdp.evaluate("document.getElementById('retry-sessions').click(); true");
await cdp.waitFor("document.getElementById('sessions-empty').hidden === false");
await shotMain("home-empty");

// Closed uploads.
await openHome(closedServer.base);
await cdp.waitFor("document.getElementById('upload-closed').hidden === false && document.getElementById('sessions-loading').hidden === true");
await shotMain("home-closed");

// Seed a few sessions for the session list (upload via owner API gives records).
const sessionSeeds = [
  ["Shadowfang Keep", "Razorclaw the Butcher", "12/28/2026 21:10:00.000", 11250, 1],
  ["Shadowfang Keep", "Fenrus the Devourer", "12/28/2026 21:25:00.000", 20298, 0],
  ["Shadowfang Keep", "Fenrus the Devourer", "12/28/2026 21:28:00.000", 18220, 1],
  ["Sepulcher of the Ashen Vow", "The Ashen Warden", "12/27/2026 20:00:00.000", 60000, 1],
  ["Sepulcher of the Ashen Vow", "Kael'thar the Untamed", "12/27/2026 20:15:00.000", 95000, 0],
  ["Blackrock Depths", "Emperor Dagran Thaurissan", "12/26/2026 19:30:00.000", 142000, 1],
  ["Dire Maul", "King Gordok", "12/22/2026 18:45:00.000", 76000, 1],
  ["Stratholme", "Baron Rivendare", "12/18/2026 22:00:00.000", 41824, 1],
];
let seedIndex = 0;
for (const [zone, boss, start, dur, success] of sessionSeeds) {
  const raid = crypto.randomBytes(16).toString("hex");
  const log = Buffer.from(
    `${start}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${start}  ZONE_CHANGE,1,"${zone}",1\n` +
      `${start}  ENCOUNTER_START,1,"${boss}",1,5,1\n` +
      `${start}  END_OF_LINE\n` +
      `${start}  ENCOUNTER_END,1,"${boss}",1,5,${success},${dur}\n`, "utf8");
  await putPull(raid, 1, log);
  seedIndex++;
}
control.sessionsMode = "pass";
await openHome(server.base);
await cdp.waitFor("document.getElementById('sessions-loading').hidden === true && document.getElementById('sessions-list').children.length > 0", { timeout: 15000 });
await shotAll("home-sessions");
await cdp.evaluate("document.getElementById('open-upload').click(); true");
await shotMain("home-expanded");
await cdp.evaluate("document.getElementById('close-upload').click(); true");

// Preview, busy, cancel/resume, complete/share, duplicate warning, error states.
await cdp.evaluate("document.getElementById('open-upload').click(); true");
const goodLog = writeLog("sepulcher-raid.txt",
  "7/27/2026 20:05:00.000-4  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n" +
  '7/27/2026 20:05:00.000-4  ZONE_CHANGE,1,"Sepulcher of the Ashen Vow",1\n' +
  '7/27/2026 20:05:00.000-4  ENCOUNTER_START,1,"The Ashen Warden",1,5,1\n' +
  '7/27/2026 20:05:01.000-4  END_OF_LINE\n' +
  '7/27/2026 20:06:00.000-4  ENCOUNTER_END,1,"The Ashen Warden",1,5,1,60000\n');
await choose(goodLog);
await cdp.waitFor("document.getElementById('preview').hidden === false && document.getElementById('upload-sessions').children.length === 1", { timeout: 15000 });
await shotMain("home-preview");
control.putHold = true;
await cdp.evaluate("document.getElementById('start-upload').click(); true");
await cdp.waitFor("document.getElementById('progress-wrap').hidden === false && document.getElementById('upload-status').textContent.includes('Uploading')", { timeout: 10000 });
await shotMain("home-upload-busy");
control.putMode = "fail";
control.putHold = false;
if (control.releasePut) control.releasePut();
await cdp.waitFor("document.getElementById('upload-status').textContent.includes('retrying')", { timeout: 10000 });
await cdp.evaluate("document.getElementById('cancel-upload').click(); true");
await cdp.waitFor("document.getElementById('resume-upload').hidden === false", { timeout: 10000 });
await shotMain("home-upload-cancelled");
control.putMode = "pass";
await cdp.evaluate("document.getElementById('resume-upload').click(); true");
await cdp.waitFor("document.getElementById('share-links').hidden === false", { timeout: 20000 });
await shotMain("home-upload-complete");
// Duplicate warning when choosing the same log again.
await choose(goodLog);
await cdp.waitFor("document.getElementById('preview').hidden === false", { timeout: 15000 });
await cdp.waitFor("document.querySelector('.upload-session-warn') && document.querySelector('.upload-session-warn').hidden === false", { timeout: 10000 });
await shotMain("home-duplicate-warning");
await choose(writeLog("notes.md", Buffer.from("hello")));
await cdp.waitFor("document.getElementById('upload-error').hidden === false", { timeout: 5000 });
await shotMain("home-error-wrong-type");
await choose(writeLog("turtle.txt", Buffer.from("11/16 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n")));
await cdp.waitFor("document.getElementById('upload-error').textContent.includes('Turtle')", { timeout: 5000 });
await shotMain("home-error-turtle");

// ── Fixture report: 3 pulls (kill, wipe, kill), one with rich data ───────
const fixtureRaid = rid("e1");
await putPull(fixtureRaid, 1, richContext());
await putPull(fixtureRaid, 2, wipeFenrus());
await putPull(fixtureRaid, 3, fixtureAcl);

// Partial overview while pull 1 is held.
control.pullHold.set(fixtureRaid + ":1", null);
await openReport(fixtureRaid);
await cdp.waitFor('document.getElementById("overview-progress").textContent.includes("Loaded 2 of 3")', { timeout: 15000 });
await shotMain("report-overview-partial");
const rel1 = control.pullHold.get(fixtureRaid + ":1");
control.pullHold.delete(fixtureRaid + ":1");
if (rel1) rel1();
await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 3 pulls loaded"', { timeout: 15000 });
await sleep(300);
await shotAll("report-overview");

// Overview last-updated can't-reach-server state.
await openReport(fixtureRaid);
await cdp.waitFor("document.getElementById('overview-progress').textContent === 'All 3 pulls loaded'", { timeout: 15000 });
await cdp.waitFor("document.getElementById('last-updated').textContent.indexOf('Last updated') === 0", { timeout: 8000 });
control.failList = true;
await cdp.waitFor("document.getElementById('last-updated').textContent.indexOf(\"Can't reach server\") !== -1", { timeout: 10000 });
await shotMain("report-last-updated-failure");
control.failList = false;

// Overview combined detail (clickable combined meters) + detail loading/error states.
await openReport(fixtureRaid);
await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 3 pulls loaded"', { timeout: 15000 });
await cdp.evaluate('document.querySelector("#overview-damage .meter-row").click(); true');
await cdp.waitFor('document.getElementById("detail-dialog").open');
await cdp.waitFor('!document.getElementById("detail-body").textContent.includes("Loading full player detail")', { timeout: 5000 }).catch(() => {});
await shotMain("report-combined-detail");
await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
await cdp.waitFor('!document.getElementById("detail-dialog").open');
// Pull view tabs at 1440/390 and 1024 for main views.
await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click(); true');
await cdp.waitFor('document.getElementById("summary").textContent.includes("The Ashen Warden") && document.querySelectorAll("#damage .meter-row").length > 0');
await clickTab("meters");
await sleep(400);
await shotAll("report-pull-meters");
// Player detail loading then loaded/error states.
control.detailHold = true;
await cdp.evaluate('document.querySelector("#damage .meter-row").click(); true');
await cdp.waitFor('document.getElementById("detail-dialog").open');
await cdp.waitFor('document.getElementById("detail-body").textContent.includes("Loading full player detail")');
await shotMain("report-player-detail-loading");
control.detailHold = false;
if (control.releaseDetail) control.releaseDetail();
await cdp.waitFor('!document.getElementById("detail-body").textContent.includes("Loading full player detail")', { timeout: 8000 });
await shotMain("report-player-detail");
await cdp.evaluate('document.getElementById("detail-close").click(); true');
await cdp.waitFor('!document.getElementById("detail-dialog").open');

await clickTab("utility");
await sleep(250);
await shotAll("report-pull-utility");
await clickTab("deathlog");
await cdp.waitFor('document.querySelectorAll("#deathlog-body .deathlog-row").length > 0');
await sleep(250);
await shotMain("report-pull-deathlog");
await cdp.evaluate('document.querySelector("#deathlog-body .deathlog-row").click(); true');
await cdp.waitFor('!!document.querySelector(".deathlog-window") && document.querySelectorAll(".deathlog-window .recap-table tbody tr").length > 0', { timeout: 8000 });
await shotMain("report-pull-deathlog-window");
await clickTab("timeline");
await cdp.waitFor(`!!document.querySelector('#timeline-chart[data-timeline-loaded="1"] svg')`);
await sleep(400);
await shotAll("report-pull-timeline");
await cdp.evaluate('document.querySelector("button[data-aura-picker]").click(); true');
await cdp.waitFor('document.querySelectorAll("#aura-list .aura-row").length > 0', { timeout: 8000 });
await cdp.evaluate(`(function () {
  var s = document.getElementById("aura-search"); s.value = "Power";
  s.dispatchEvent(new Event("input", { bubbles: true }));
})()`);
await sleep(150);
await shotMain("report-pull-timeline-aura-picker");
await cdp.evaluate('document.querySelector("#aura-list .aura-row").click(); true');
await cdp.evaluate('document.getElementById("aura-picker-close").click(); true');
await cdp.waitFor('document.querySelectorAll("#timeline-trackers .aura-lane").length > 0');
await shotMain("report-pull-timeline-aura-lanes");
await cdp.evaluate(`(function () {
  var svg = document.querySelector("#timeline-chart svg");
  var r = svg.getBoundingClientRect();
  function pd(type, x) { svg.dispatchEvent(new PointerEvent(type, { clientX: r.left + r.width * x, clientY: r.top + 40, bubbles: true, button: 0 })); }
  pd("pointerdown", 0.2); pd("pointermove", 0.65); pd("pointerup", 0.65);
  return true;
})()`);
await cdp.waitFor('!document.getElementById("timeline-zoom-bar").hidden');
await shotMain("report-pull-timeline-zoom");
await cdp.evaluate('document.getElementById("timeline-zoom-reset").click(); true');
await clickTab("consumes");
await sleep(300);
await shotMain("report-pull-consumes");
await clickTab("events");
await cdp.waitFor('document.querySelectorAll("#events-body .log-row").length > 5', { timeout: 8000 });
await shotAll("report-pull-events");
// Events error state.
control.eventsMode = "fail";
await openReport(fixtureRaid, "?err=1#pull=1");
await cdp.waitFor('document.querySelectorAll("#damage .meter-row").length > 0');
await clickTab("events");
await cdp.waitFor('!!document.querySelector("#events-body .events-error")', { timeout: 8000 });
await shotMain("report-events-error");
control.eventsMode = "pass";

// Group views.
await openReport(fixtureRaid);
await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 3 pulls loaded"', { timeout: 15000 });
await cdp.evaluate('document.querySelector(\'#pulls button[data-view="all"]\').click(); true');
await cdp.waitFor('location.hash === "#all" && document.querySelectorAll("#damage .meter-row").length > 0');
await sleep(250);
await shotMain("report-group-all-combat");
await cdp.evaluate('document.querySelector("#damage .meter-row").click(); true');
await cdp.waitFor('document.getElementById("detail-dialog").open');
await shotMain("report-group-combined-detail");
await cdp.evaluate('document.getElementById("detail-close").click(); true');
await cdp.waitFor('!document.getElementById("detail-dialog").open');
await cdp.evaluate('document.querySelector(\'#pulls button[data-view="kills"]\').click(); true');
await cdp.waitFor('location.hash === "#kills" && document.querySelectorAll("#damage .meter-row").length > 0');
await shotMain("report-group-all-kills");
await cdp.evaluate('document.querySelector(\'#pulls button[data-view="wipes"]\').click(); true');
await cdp.waitFor('location.hash === "#wipes" && document.querySelectorAll("#damage .meter-row").length > 0');
await shotMain("report-group-all-wipes");

// Pull loading and error states.
const loadRaid = rid("e2");
await putPull(loadRaid, 1, fixtureContext);
control.pullHold.set(loadRaid + ":1", null);
await openReport(loadRaid, "?l=1#pull=1");
await cdp.waitFor('document.getElementById("summary").textContent.includes("Parsing pull 1")', { timeout: 10000 });
await shotMain("report-pull-loading");
const relLoad = control.pullHold.get(loadRaid + ":1");
control.pullHold.delete(loadRaid + ":1");
if (relLoad) relLoad();
await cdp.waitFor('document.getElementById("summary").textContent.includes("The Ashen Warden")', { timeout: 10000 });
const errRaid = rid("e3");
await putPull(errRaid, 1, fixtureContext);
control.pullFail.set(errRaid + ":1", 422);
await openReport(errRaid, "?e=1#pull=1");
await cdp.waitFor('document.getElementById("summary").textContent.includes("Pull 1:")', { timeout: 10000 });
await shotMain("report-pull-error");
// Empty raid state.
const emptyRaid = rid("e4");
await openReport(emptyRaid);
await cdp.waitFor('document.getElementById("status").textContent === "No pulls yet."', { timeout: 10000 });
await shotMain("report-empty");


try {
  await Promise.race([
    (async () => {
      await browser.close();
      await server.stop();
      await closedServer.stop();
    })(),
    sleep(10000),
  ]);
} catch { /* best effort cleanup */ }
try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
console.log("done");
process.exit(0);
