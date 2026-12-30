// Browser tests for the Blood-style report views added on top of the existing
// report: fight groups, combined player detail, Utility, Death Log, Timeline
// (aura lanes + zoom), Consumes, Events, lazy loading/error states, fonts,
// payloads in every new field, and 390px layout.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, testdataDir, summaryHeadersFor } from "./server.mjs";

const hasChromium = chromiumAvailable();
const context = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));
const acl = fs.readFileSync(path.join(testdataDir, "acl_fenrus_pull.txt"));
const sfk = fs.readFileSync(path.join(testdataDir, "sfk_boss_tail.txt"));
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

async function fetchParsed(raidId, n) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}/raw`);
  assert.equal(res.status, 200, `raw pull ${n}`);
  return parseRawWasm(zlib.gunzipSync(Buffer.from(await res.arrayBuffer())));
}

function rid(tag) {
  return tag.padEnd(32, "0");
}

function wipeFenrus() {
  const text = acl.toString("utf8").replace(
    'ENCOUNTER_END,2753,"Fenrus the Devourer",1,5,1,20298',
    'ENCOUNTER_END,2753,"Fenrus the Devourer",1,5,0,20298',
  );
  assert.notEqual(text, acl.toString("utf8"));
  return Buffer.from(text, "utf8");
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

let server;
let browser;
let cdp;
let tmpDir;
let control;

function resetControl() {
  control = { detailMode: "pass", eventsMode: "pass", detailHold: false, eventsHold: false, detailRequests: 0, eventsRequests: 0 };
  cdp.evaluate(`(function () {
    var ctl = window.__uiControl;
    if (!ctl) return false;
    ctl.detailMode = "pass"; ctl.eventsMode = "pass";
    ctl.detailHold = false; ctl.eventsHold = false;
    ctl.detailRequests = 0; ctl.eventsRequests = 0;
    ctl.releaseDetail = null; ctl.releaseEvents = null;
    return true;
  })()`).catch(() => false);
}

async function installControl(devtools) {
  // Wraps the page's CslParser.parseLazy so lazy-view loading/error states can
  // be driven deterministically without a server lazy endpoint.
  await cdp.evaluate(`(function () {
    if (window.__uiControlInstalled) return true;
    var orig = window.CslParser.parseLazy;
    var ctl = window.__uiControl = {
      detailMode: "pass", eventsMode: "pass",
      detailHold: false, eventsHold: false,
      detailRequests: 0, eventsRequests: 0,
      releaseDetail: null, releaseEvents: null
    };
    window.CslParser.parseLazy = async function (params) {
      if (params && params.view === "detail") {
        ctl.detailRequests++;
        if (ctl.detailHold) await new Promise(function (resolve) { ctl.releaseDetail = resolve; });
        if (ctl.detailMode === "fail") { var e = new Error("injected detail failure"); e.status = 500; throw e; }
      }
      if (params && params.view === "events") {
        ctl.eventsRequests++;
        if (ctl.eventsHold) await new Promise(function (resolve) { ctl.releaseEvents = resolve; });
        if (ctl.eventsMode === "fail") { var e = new Error("injected events failure"); e.status = 503; throw e; }
      }
      return orig.call(window.CslParser, params);
    };
    window.__uiControlInstalled = true;
    return true;
  })()`);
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

async function openRaid(raidId) {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raidId}` });
  await cdp.waitFor(
    "document.readyState === 'complete' && !!document.getElementById('status') && document.getElementById('status').textContent.indexOf('Loading') === -1",
    { timeout: 15000, label: "report loaded" },
  );
  await installControl(cdp);
  if (control) {
    await cdp.evaluate(`(function () {
      var ctl = window.__uiControl; if (!ctl) return;
      ctl.detailMode = ${JSON.stringify(control.detailMode)};
      ctl.eventsMode = ${JSON.stringify(control.eventsMode)};
      ctl.detailHold = ${control.detailHold ? "true" : "false"};
      ctl.eventsHold = ${control.eventsHold ? "true" : "false"};
      ctl.detailRequests = ${control.detailRequests || 0};
      ctl.eventsRequests = ${control.eventsRequests || 0};
    })()`);
  }
}

async function seedRaid(tag) {
  const raid = rid(tag);
  await putPull(raid, 1, richContext());
  await putPull(raid, 2, wipeFenrus());
  await putPull(raid, 3, acl);
  return raid;
}

async function waitAllLoaded() {
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 3 pulls loaded"', { timeout: 20000 });
}

async function clickTab(tab) {
  await cdp.evaluate(`document.querySelector('#pull-tabs button[data-tab="${tab}"]').click(); true`);
  await cdp.waitFor(`!document.getElementById("tab-${tab}").hidden`, { timeout: 5000 });
}

async function pressEscape() {
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
}

before(async () => {
  if (!hasChromium) return;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-ui-views-"));
  server = await startWorker();
  browser = await launchChromium();
  cdp = browser.cdp;
  resetControl();
});

after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("fonts: OpenMono woff2 same-origin with OFL, CSP font-src and fallback", async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const home = await fetch(server.base + "/");
  const csp = home.headers.get("content-security-policy");
  assert.ok(csp.includes("font-src 'self'"), csp);
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(!csp.includes("unsafe-inline"));
  const report = await fetch(server.base + "/r/" + "a".repeat(32));
  assert.ok((report.headers.get("content-security-policy") || "").includes("font-src 'self'"));
  for (const name of ["openmono-regular.woff2", "openmono-bold.woff2", "openmono-cond.woff2"]) {
    const res = await fetch(server.base + "/assets/fonts/" + name);
    assert.equal(res.status, 200, name);
    assert.match(res.headers.get("content-type") || "", /font\/woff2/);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.ok(buf.length > 5000, name + " size");
    assert.equal(buf.subarray(0, 4).toString("latin1"), "wOF2", name + " magic");
  }
  const ofl = await fetch(server.base + "/assets/fonts/OpenMono-OFL");
  assert.equal(ofl.status, 200);
  const oflText = await ofl.text();
  assert.match(oflText, /SIL OPEN FONT LICENSE/);
  assert.match(oflText, /OpenMono/);
  const bad = await fetch(server.base + "/assets/fonts/unknown.woff2");
  assert.equal(bad.status, 404);

  const raid = rid("f1");
  await putPull(raid, 1, context);
  await openRaid(raid);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 pull loaded"');
  const loaded = await cdp.evaluate(`(async function () {
    await document.fonts.load("14px OpenMono");
    await document.fonts.load("700 14px OpenMono");
    await document.fonts.load("500 20px 'OpenMono Cond'");
    await document.fonts.ready;
    var faces = [];
    document.fonts.forEach(function (f) { faces.push(f.family + ":" + f.weight + ":" + f.status); });
    var style = getComputedStyle(document.body);
    var probe = document.createElement("span");
    probe.style.fontFamily = style.fontFamily;
    probe.textContent = "测试 日本語 😀 Test";
    document.body.appendChild(probe);
    var width = probe.getBoundingClientRect().width;
    probe.remove();
    return {
      faces: faces,
      regular: document.fonts.check("14px OpenMono"),
      bold: document.fonts.check("700 14px OpenMono"),
      cond: document.fonts.check("500 20px 'OpenMono Cond'"),
      family: style.fontFamily,
      width: width,
      resources: performance.getEntriesByType("resource").map(function (r) { return new URL(r.name).origin; })
    };
  })()`);
  assert.ok(loaded.regular && loaded.bold && loaded.cond, JSON.stringify(loaded.faces));
  assert.ok(loaded.family.includes("OpenMono"));
  assert.ok(loaded.family.includes("sans-serif"), "fallback stack present for glyphs OpenMono lacks");
  assert.ok(loaded.width > 0, "fallback glyphs render with non-zero width");
  assert.ok(loaded.resources.every((o) => o === new URL(server.base).origin), "no external font requests");
});

test("fight rail groups, combined meters and combined player detail across selected fights", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  resetControl();
  const raid = await seedRaid("f2");
  await openRaid(raid);
  await waitAllLoaded();
  const groups = await cdp.evaluate(`Array.from(document.querySelectorAll('#pulls button[data-view]')).map(function (b) { return b.querySelector(".pull-name").textContent + '|' + b.getAttribute('data-view'); })`);
  assert.ok(groups.includes("Run overview|overview"), groups.join(" / "));
  assert.ok(groups.includes("All Combat|all"), groups.join(" / "));
  assert.ok(groups.includes("All Kills|kills"), groups.join(" / "));
  assert.ok(groups.includes("All Wipes|wipes"), groups.join(" / "));

  // All Wipes contains exactly one pull.
  await cdp.evaluate('document.querySelector(\'#pulls button[data-view="wipes"]\').click(); true');
  await cdp.waitFor('location.hash === "#wipes" && document.getElementById("summary").textContent.includes("ALL WIPES")');
  assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /1 fight/);
  await cdp.evaluate('document.querySelector("#damage .meter-row").click(); true');
  await cdp.waitFor('document.getElementById("detail-dialog").open');
  assert.match(await cdp.evaluate('document.getElementById("detail-class").textContent'), /COMBINED ACROSS 1 FIGHT/);
  await pressEscape();
  await cdp.waitFor('!document.getElementById("detail-dialog").open');
  await cdp.waitFor('location.hash === "#wipes"');

  // All Kills combines two pulls; meters open combined detail across both.
  await cdp.evaluate('document.querySelector(\'#pulls button[data-view="kills"]\').click(); true');
  await cdp.waitFor('location.hash === "#kills" && document.getElementById("summary").textContent.includes("ALL KILLS")');
  await cdp.waitFor('document.querySelectorAll("#damage .meter-row").length > 0');
  const killsHead = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.match(killsHead, /2 fights/);
  assert.match(killsHead, /2 players|players/);
  const dmgSub = await cdp.evaluate('document.getElementById("damage-sub").textContent');
  assert.match(dmgSub, /total/);
  await cdp.evaluate('document.querySelector("#healing .meter-row").click(); true');
  await cdp.waitFor('document.getElementById("detail-dialog").open');
  assert.match(await cdp.evaluate('document.getElementById("detail-class").textContent'), /COMBINED ACROSS 2 FIGHTS/);
  assert.match(await cdp.evaluate('document.getElementById("detail-title").textContent'), /Mírelle|Player/);
  // Combined detail includes the PR4 sections plus the existing kept ones.
  const titles = await cdp.evaluate('Array.from(document.querySelectorAll("#detail-body .detail-section h3")).map(function (h) { return h.textContent; })');
  assert.ok(titles.includes("Damage by ability") && titles.includes("Healing by ability") && titles.includes("Damage taken by attacker and ability") && titles.includes("Deaths"), titles.join(", "));
  await cdp.evaluate('document.getElementById("detail-close").click(); true');
  await cdp.waitFor('!document.getElementById("detail-dialog").open && location.hash === "#kills"');

  // Group view tabs still work and Timeline draws a combined curve.
  await clickTab("timeline");
  await cdp.waitFor(`!!document.querySelector('#timeline-chart[data-timeline-loaded="1"] svg')`);
  await clickTab("meters");
  await cdp.waitFor('!!document.querySelector("#fight-curve-chart svg")');

  // Back walks the tab entries, then returns to the previous group; the overview combined meters are clickable too.
  await cdp.evaluate('history.back(); true');
  await cdp.waitFor('location.hash === "#kills/timeline"');
  await cdp.evaluate('history.back(); true');
  await cdp.waitFor('location.hash === "#kills"');
  await cdp.evaluate('history.back(); true');
  await cdp.waitFor('location.hash === "#wipes"');
  await cdp.evaluate('document.getElementById("overview-button").click(); true');
  await cdp.waitFor('location.hash === "#overview" && document.getElementById("overview-progress").textContent === "All 3 pulls loaded"');
  await cdp.waitFor('!!document.querySelector("#overview-damage .meter-row")');
  await cdp.evaluate('document.querySelector("#overview-damage .meter-row").click(); true');
  await cdp.waitFor('document.getElementById("detail-dialog").open', { timeout: 15000 });
  assert.match(await cdp.evaluate('document.getElementById("detail-class").textContent'), /COMBINED ACROSS 3 FIGHTS/);
  await cdp.evaluate('document.getElementById("detail-close").click(); true');
  await cdp.waitFor('!document.getElementById("detail-dialog").open');
});

test("overview detail stays open when group-view parse work settles", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  resetControl();
  const raid = rid("fc");
  await seedRaid("fc");
  await openRaid(raid);
  await waitAllLoaded();
  await cdp.evaluate(`(function () {
    var original = window.CslParser.parseMain;
    window.__heldBadParses = [];
    window.CslParser.parseMain = function (params) {
      if (typeof params.n !== "number") {
        return new Promise(function (resolve, reject) {
          window.__heldBadParses.push(function () {
            var err = new Error("pull number must be an integer from 1 to 999");
            err.status = 400;
            reject(err);
          });
        });
      }
      return original.call(window.CslParser, params);
    };
    return true;
  })()`);
  await cdp.evaluate('document.querySelector(\'#pulls button[data-view="wipes"]\').click(); true');
  await cdp.waitFor('location.hash === "#wipes" && document.getElementById("summary").textContent.includes("ALL WIPES")');
  await cdp.evaluate('document.getElementById("overview-button").click(); true');
  await cdp.waitFor('location.hash === "#overview" && document.getElementById("overview-progress").textContent === "All 3 pulls loaded"');
  await cdp.waitFor('!!document.querySelector("#overview-damage .meter-row")');
  await cdp.evaluate('document.querySelector("#overview-damage .meter-row").click(); true');
  await cdp.waitFor('document.getElementById("detail-dialog").open');
  const after = await cdp.evaluate(`(async function () {
    var held = window.__heldBadParses.slice();
    window.__heldBadParses = [];
    for (var i = 0; i < held.length; i++) held[i]();
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
    return {
      held: held.length,
      open: document.getElementById("detail-dialog").open,
      title: document.getElementById("detail-title").textContent
    };
  })()`);
  assert.equal(after.held, 0, "group views must not start a pull parse");
  assert.equal(after.open, true, "overview detail was closed by stale group parse completion");
  assert.ok(after.title.length > 0);
});

test("a queued detail-close history back does not close a newly opened detail", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  resetControl();
  const raid = rid("fe");
  await seedRaid("fe");
  await openRaid(raid);
  await waitAllLoaded();
  await cdp.evaluate('document.querySelector("#overview-damage .meter-row").click(); true');
  await cdp.waitFor('document.getElementById("detail-dialog").open');
  const after = await cdp.evaluate(`(async function () {
    document.getElementById("detail-close").click();
    var rows = document.querySelectorAll("#overview-damage .meter-row");
    var second = rows.length > 1 ? rows[1] : rows[0];
    var secondName = second.querySelector(".pname").textContent;
    second.click();
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
    return {
      open: document.getElementById("detail-dialog").open,
      title: document.getElementById("detail-title").textContent,
      secondName: secondName,
      state: history.state && history.state.csDetail ? "csDetail" : String(history.state)
    };
  })()`);
  assert.equal(after.open, true, "late popstate from closing the first detail closed the second");
  assert.equal(after.title, after.secondName);
  assert.equal(after.state, "csDetail");
});

test("PR4 tabs: utility, death log, timeline auras/zoom, consumes, events against real parser output", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  resetControl();
  const raid = await seedRaid("f3");
  await openRaid(raid);
  await waitAllLoaded();
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click(); true');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("The Ashen Warden")');
  assert.ok(await cdp.evaluate('!!document.querySelector("#fight-curve-chart svg")'), "fight curve drawn");
  const tabs = await cdp.evaluate('Array.from(document.querySelectorAll("#pull-tabs button")).filter(function (b) { return !b.hidden; }).map(function (b) { return b.textContent; })');
  assert.deepEqual(tabs, ["Damage & Healing", "Utility", "Death Log", "Timeline", "Consumes", "Gear", "Events"]);

  // Utility: panels, partial buffs note, legacy spell detail preserved.
  await clickTab("utility");
  let text = await cdp.evaluate('document.getElementById("utility-body").innerText');
  for (const label of ["DISPELS/DECURSES", "INTERRUPTS", "DEATHS", "RESURRECTIONS", "DAMAGE ABSORBED", "AVOIDANCE (DODGE/PARRY)", "BUFF UPTIME", "Partial data", "Power Word: Shield", "Ashen Bolt"]) {
    assert.ok(text.toUpperCase().includes(label.toUpperCase()), "utility missing " + label);
  }

  // Death log: table, leading-event window, window switch and mode toggle.
  await clickTab("deathlog");
  await cdp.waitFor('document.querySelectorAll("#deathlog-body .deathlog-row").length >= 1');
  const deathHeaders = await cdp.evaluate('Array.from(document.querySelectorAll("#deathlog-body thead th")).map(function (th) { return th.textContent; })');
  assert.deepEqual(deathHeaders, ["Time", "Player", "Killed by", "Ability", "Damage"]);
  assert.match(await cdp.evaluate('document.getElementById("deathlog-body").innerText'), /Mírelle/);
  await cdp.evaluate('document.querySelector("#deathlog-body .deathlog-row").click(); true');
  await cdp.waitFor('!!document.querySelector(".deathlog-window")');
  await cdp.waitFor('document.querySelectorAll(".deathlog-window .recap-table tbody tr").length > 0');
  const winText = await cdp.evaluate('document.querySelector(".deathlog-window").innerText');
  assert.match(winText, /Leading events for Mírelle/);
  await cdp.evaluate('Array.from(document.querySelectorAll(".deathlog-window .filter-btn")).find(function (b) { return b.textContent.includes("30S"); }).click(); true');
  await cdp.waitFor('document.querySelectorAll(".deathlog-window .recap-table tbody tr").length > 0');
  await cdp.evaluate('Array.from(document.querySelectorAll("#deathlog-body .filter-btn")).find(function (b) { return b.textContent === "All Deaths"; }).click(); true');
  assert.match(await cdp.evaluate('document.getElementById("deathlog-body").innerText'), /deaths? across/i);

  // Timeline: curve, partial note, alive chart, aura lanes and zoom.
  await clickTab("timeline");
  await cdp.waitFor(`!!document.querySelector('#timeline-chart[data-timeline-loaded="1"] svg')`);
  assert.match(await cdp.evaluate('document.getElementById("timeline-partial").textContent'), /Partial data/);
  assert.ok(await cdp.evaluate('!!document.querySelector("#timeline-trackers .alive-chart svg")'), "alive chart present");
  await cdp.evaluate('document.querySelector("button[data-aura-picker]").click(); true');
  await cdp.waitFor('!document.getElementById("aura-picker").hidden');
  await cdp.waitFor('document.querySelectorAll("#aura-list .aura-row").length > 0', { timeout: 10000 });
  const auraCount = await cdp.evaluate('document.querySelectorAll("#aura-list .aura-row").length');
  assert.ok(auraCount > 0, "auras loaded from /auras");
  await cdp.evaluate(`(function () {
    var s = document.getElementById("aura-search");
    s.value = "Power";
    s.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await cdp.waitFor('document.querySelectorAll("#aura-list .aura-row").length >= 1');
  const filtered = await cdp.evaluate('document.getElementById("aura-list").innerText');
  assert.match(filtered, /Power Word: Shield/);
  await cdp.evaluate('document.querySelector("#aura-list .aura-row").click(); true');
  await cdp.waitFor('document.querySelector("#aura-list .aura-row").getAttribute("aria-selected") === "true"');
  await cdp.evaluate('document.getElementById("aura-picker-close").click(); true');
  await cdp.waitFor('document.querySelectorAll("#timeline-trackers .aura-lane").length > 0');
  assert.match(await cdp.evaluate('document.getElementById("timeline-trackers").innerText'), /Power Word: Shield/);

  // Drag to zoom, then reset.
  const zoomed = await cdp.evaluate(`(function () {
    var svg = document.querySelector("#timeline-chart svg");
    var r = svg.getBoundingClientRect();
    function pd(type, x) { svg.dispatchEvent(new PointerEvent(type, { clientX: r.left + r.width * x, clientY: r.top + 40, bubbles: true, button: 0 })); }
    pd("pointerdown", 0.2);
    pd("pointermove", 0.7);
    pd("pointerup", 0.7);
    return true;
  })()`);
  assert.equal(zoomed, true);
  await cdp.waitFor('!document.getElementById("timeline-zoom-bar").hidden');
  assert.match(await cdp.evaluate('document.getElementById("timeline-zoom-text").textContent'), /Zoomed:/);
  await cdp.evaluate('document.getElementById("timeline-zoom-reset").click(); true');
  await cdp.waitFor('document.getElementById("timeline-zoom-bar").hidden');

  // Timeline log key/death filters.
  await cdp.evaluate('Array.from(document.querySelectorAll("#timeline-log-filters .filter-btn")).find(function (b) { return b.textContent === "Key Events"; }).click(); true');
  await cdp.waitFor('document.querySelectorAll("#timeline-log .log-row").length > 0');
  assert.ok(await cdp.evaluate('document.querySelectorAll("#timeline-log .log-row").length < 20'), "key events filtered");
  await cdp.evaluate('Array.from(document.querySelectorAll("#timeline-log-filters .filter-btn")).find(function (b) { return b.textContent === "Death Log"; }).click(); true');
  await cdp.waitFor('document.querySelector("#timeline-log").innerText.includes("Mírelle died")');

  // Consumes: pre-pull note, use row, category, breakdown view.
  await clickTab("consumes");
  text = await cdp.evaluate('document.getElementById("consumables-body").innerText');
  assert.match(text, /uses before the pull are missing/i);
  assert.match(text, /Restore Mana/);
  assert.match(text, /Potions/);
  assert.match(text, /0:49|0:4\d/);
  await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.textContent === "Player Breakdown"; }).click(); true');
  await cdp.waitFor('document.querySelectorAll("#consumables-body .cons-breakdown-row").length > 0 && document.getElementById("consumables-body").innerText.includes("Thraxx")');

  // Events: real /events rows, filters, and no refetch when switching tabs.
  await clickTab("events");
  await cdp.waitFor('document.querySelectorAll("#events-body .log-row").length > 10', { timeout: 10000 });
  text = await cdp.evaluate('document.getElementById("events-body").innerText');
  assert.match(text, /Thraxx/);
  assert.match(text, /\d{2}:\d{2}:\d{2}\s/);
  const eventsRequests = await cdp.evaluate('window.__uiControl.eventsRequests');
  await clickTab("utility");
  await clickTab("events");
  await sleep(300);
  assert.equal(await cdp.evaluate('window.__uiControl.eventsRequests'), eventsRequests, "events not refetched when switching tabs");
  await cdp.evaluate('Array.from(document.querySelectorAll("#events-body .filter-btn")).find(function (b) { return b.textContent === "Key events"; }).click(); true');
  await cdp.waitFor('document.querySelectorAll("#events-body .log-row").length > 0');
  const keyText = await cdp.evaluate('document.getElementById("events-body").innerText');
  assert.ok(!keyText.includes("for 5,200"), "key events hide small auto attacks");
  assert.match(keyText, /Mírelle died|interrupts|dispels/);
  const keyCount = await cdp.evaluate('document.querySelectorAll("#events-body .log-row").length');
  await cdp.evaluate('document.querySelector("#events-body .player-picker").click(); true');
  await cdp.waitFor('!!document.querySelector("#events-body .picker-menu")');
  await cdp.evaluate('Array.from(document.querySelectorAll("#events-body .picker-menu .picker-item")).find(function (b) { return b.textContent === "Thraxx"; }).click(); true');
  await cdp.waitFor('document.querySelector("#events-body .player-picker").textContent.includes("Thraxx")');
  await cdp.waitFor('document.querySelectorAll("#events-body .log-row").length > 0');
  assert.ok(await cdp.evaluate('document.querySelectorAll("#events-body .log-row").length') <= keyCount);
  assert.match(await cdp.evaluate('document.getElementById("events-body").innerText'), /Thraxx/);
  await cdp.evaluate('Array.from(document.querySelectorAll("#events-body .filter-btn")).find(function (b) { return b.textContent === "All events"; }).click(); true');
  await cdp.waitFor(`document.querySelectorAll("#events-body .log-row").length > ${keyCount}`);
});

test("lazy detail and events show loading and error states with retry", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  resetControl();
  const raid = rid("f4");
  await putPull(raid, 1, acl);
  await openRaid(raid);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 pull loaded"');
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click(); true');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Fenrus") && document.querySelectorAll("#damage .meter-row").length > 0');

  // Detail: hold the response -> loading state, release -> loaded, no refetch on tab switches.
  await cdp.evaluate('window.__uiControl.detailMode = "pass"; window.__uiControl.detailHold = true; true');
  await cdp.evaluate('document.querySelector("#damage .meter-row").click(); true');
  await cdp.waitFor('document.getElementById("detail-dialog").open');
  await cdp.waitFor('document.getElementById("detail-body").textContent.includes("Loading full player detail")');
  assert.equal(await cdp.evaluate('window.__uiControl.detailRequests'), 1);
  await cdp.evaluate('window.__uiControl.detailHold = false; if (window.__uiControl.releaseDetail) window.__uiControl.releaseDetail(); true');
  await cdp.waitFor('!document.getElementById("detail-body").textContent.includes("Loading full player detail")');
  await cdp.waitFor('!!document.querySelector("#detail-body .detail-section")');
  await cdp.evaluate('document.getElementById("detail-close").click(); true');
  await cdp.waitFor('!document.getElementById("detail-dialog").open');

  // Open another player with failing /detail -> error state + retry succeeds.
  const beforeFail = await cdp.evaluate('window.__uiControl.detailRequests');
  await cdp.evaluate('window.__uiControl.detailMode = "fail"; true');
  await cdp.evaluate('document.querySelectorAll("#damage .meter-row")[1].click(); true');
  await cdp.waitFor('document.getElementById("detail-dialog").open');
  await cdp.waitFor('document.getElementById("detail-body").textContent.includes("Could not load extra detail")');
  assert.equal(await cdp.evaluate('window.__uiControl.detailRequests'), beforeFail + 1);
  await cdp.evaluate('window.__uiControl.detailMode = "pass"; true');
  await cdp.evaluate('document.querySelector(".detail-retry").click(); true');
  await cdp.waitFor('!document.getElementById("detail-body").textContent.includes("Could not load extra detail")');
  await cdp.waitFor('!!document.querySelector("#detail-body .detail-section")');
  await cdp.evaluate('document.getElementById("detail-close").click(); true');
  await cdp.waitFor('!document.getElementById("detail-dialog").open');

  // Events: failing first request shows error + Retry; retry loads rows.
  await cdp.evaluate('window.__uiControl.eventsMode = "fail"; true');
  await clickTab("events");
  await cdp.waitFor('!!document.querySelector("#events-body .events-error")', { timeout: 10000 });
  assert.match(await cdp.evaluate('document.getElementById("events-body").innerText'), /Could not load events/);
  await cdp.evaluate('window.__uiControl.eventsMode = "pass"; true');
  await cdp.evaluate('document.querySelector("#events-body .events-error .btn").click(); true');
  await cdp.waitFor('document.querySelectorAll("#events-body .log-row").length > 0', { timeout: 10000 });

  // Hold events to observe loading state on a fresh tab switch after clearing cache isn't needed:
  // use another pull filter that has not been fetched yet.
  await cdp.evaluate('window.__uiControl.eventsHold = true; true');
  await cdp.evaluate('Array.from(document.querySelectorAll("#events-body .filter-btn")).find(function (b) { return b.textContent === "Heal"; }).click(); true');
  await cdp.waitFor('document.getElementById("events-body").textContent.includes("Loading events")');
  await cdp.evaluate('window.__uiControl.eventsHold = false; if (window.__uiControl.releaseEvents) window.__uiControl.releaseEvents(); true');
  await cdp.waitFor('document.querySelectorAll("#events-body .log-row").length > 0', { timeout: 10000 });
});

test("script payloads in new views and fields stay text", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  resetControl();
  const raid = rid("f5");
  const playerPayload = "<img src=x onerror=alert(11)>";
  const buffPayload = "<script>alert(12)</script>";
  const itemPayload = "<img src=x onerror=alert(13)>";
  const utilPayload = "<img src=x onerror=alert(14)>";
  const killerPayload = "<svg onload=alert(15)>";
  const deathPlayerPayload = "<svg onload=alert(16)>";
  let text = richContext().toString("utf8").split("Thraxx-Nebula-US").join(playerPayload);
  text = text.split("Mírelle-Nebula-US").join(deathPlayerPayload);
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
  assert.ok(parsed.deaths.some((d) => d.player === deathPlayerPayload));

  const hook = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "window.__xssFired = false; window.alert = function () { window.__xssFired = true; };",
  });
  try {
    await openRaid(raid);
    await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 pull loaded"');
    // Overview combined details and meters render the payload as text.
    await cdp.evaluate('document.querySelector("#overview-damage .meter-row").click(); true');
    await cdp.waitFor('document.getElementById("detail-dialog").open');
    assert.match(await cdp.evaluate('document.getElementById("detail-title").textContent'), /onerror=alert\(11\)/);
    await pressEscape();
    await cdp.waitFor('!document.getElementById("detail-dialog").open');
    await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click(); true');
    await cdp.waitFor('document.querySelectorAll("#damage .meter-row").length > 0');
    assert.ok((await cdp.evaluate('document.getElementById("damage").textContent')).includes(playerPayload));
    assert.ok((await cdp.evaluate('document.getElementById("deaths").textContent')).includes(deathPlayerPayload));

    await clickTab("utility");
    const utilityText = await cdp.evaluate('document.getElementById("utility-body").innerText');
    assert.ok(utilityText.includes(buffPayload), "buff payload visible as text");
    assert.ok(utilityText.includes(utilPayload), "utility payload visible as text");
    await clickTab("consumes");
    const consumesText = await cdp.evaluate('document.getElementById("consumables-body").innerText');
    assert.ok(consumesText.includes(itemPayload), "consumable item payload visible as text");
    await clickTab("events");
    await cdp.waitFor('document.querySelectorAll("#events-body .log-row").length > 0', { timeout: 10000 });
    const eventsText = await cdp.evaluate('document.getElementById("events-body").innerText');
    assert.ok(eventsText.includes(playerPayload), "event player payload visible as text");
    await clickTab("deathlog");
    await cdp.waitFor('document.querySelectorAll("#deathlog-body .deathlog-row").length > 0');
    const deathText = await cdp.evaluate('document.getElementById("deathlog-body").innerText');
    assert.ok(deathText.includes(deathPlayerPayload), "death log payload visible as text");
    await clickTab("timeline");
    await cdp.waitFor(`!!document.querySelector('#timeline-chart[data-timeline-loaded="1"] svg')`);
    const state = await cdp.evaluate(`({
      page: document.body.textContent,
      bad: document.querySelectorAll("img[src='x'], img[onerror], svg[onload], script:not([src])").length,
      scripts: document.querySelectorAll("script").length,
      fired: window.__xssFired
    })`);
    assert.ok(state.page.includes(playerPayload));
    assert.ok(state.page.includes(buffPayload));
    assert.ok(state.page.includes(itemPayload));
    assert.ok(state.page.includes(utilPayload));
    assert.ok(state.page.includes(deathPlayerPayload));
    assert.equal(state.bad, 0);
    assert.equal(state.scripts, 1);
    assert.equal(state.fired, false);
  } finally {
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: hook.identifier });
  }
});

test("PR4 meter interactions: dropdowns, tooltips, healing switch and reduced motion", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  resetControl();
  const raid = rid("f6");
  await putPull(raid, 1, acl);
  await openRaid(raid);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 pull loaded"');
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click(); true');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Fenrus") && document.querySelectorAll("#damage .meter-row").length === 5');
  // Damage dropdown options + Damage taken.
  await cdp.evaluate('document.getElementById("damage-picker").click(); true');
  await cdp.waitFor('!!document.querySelector(".picker-menu")');
  const options = await cdp.evaluate('Array.from(document.querySelectorAll(".picker-menu .picker-item")).map(function (b) { return b.textContent; })');
  assert.deepEqual(options, ["Damage done", "Personal only", "Damage taken", "Mitigation"]);
  await cdp.evaluate('Array.from(document.querySelectorAll(".picker-menu .picker-item")).find(function (b) { return b.textContent === "Damage taken"; }).click(); true');
  await cdp.waitFor('document.getElementById("damage-picker").textContent.includes("DAMAGE TAKEN")');
  await cdp.waitFor('document.getElementById("damage").textContent.includes("taken") || document.querySelectorAll("#damage .meter-row").length > 0');
  await cdp.evaluate('document.getElementById("damage-picker").click(); true');
  await cdp.waitFor('!!document.querySelector(".picker-menu")');
  await pressEscape();
  await cdp.waitFor('!document.querySelector(".picker-menu")');
  // Mitigation panel option.
  await cdp.evaluate('document.getElementById("damage-picker").click(); true');
  await cdp.waitFor('!!document.querySelector(".picker-menu")');
  await cdp.evaluate('Array.from(document.querySelectorAll(".picker-menu .picker-item")).find(function (b) { return b.textContent === "Mitigation"; }).click(); true');
  await cdp.waitFor('document.getElementById("damage-picker").textContent.includes("MITIGATION")');
  await cdp.waitFor('document.getElementById("damage").textContent.includes("mitigated")');
  // Healing dropdown + effective/raw switch still work.
  await cdp.evaluate('document.getElementById("healing-picker").click(); true');
  await cdp.waitFor('!!document.querySelector(".picker-menu")');
  const hopts = await cdp.evaluate('Array.from(document.querySelectorAll(".picker-menu .picker-item")).map(function (b) { return b.textContent; })');
  assert.deepEqual(hopts, ["Healing", "Healing taken"]);
  await cdp.evaluate('Array.from(document.querySelectorAll(".picker-menu .picker-item")).find(function (b) { return b.textContent === "Healing taken"; }).click(); true');
  await cdp.waitFor('document.getElementById("healing-picker").textContent.includes("HEALING TAKEN")');
  await cdp.evaluate('document.getElementById("heal-raw").click(); true');
  await cdp.waitFor('document.getElementById("heal-raw").getAttribute("aria-pressed") === "true"');

  // Tooltip on focus includes abilities and friendly damage note when present.
  await cdp.evaluate('document.getElementById("damage-picker").click(); true');
  await cdp.waitFor('!!document.querySelector(".picker-menu")');
  await cdp.evaluate('Array.from(document.querySelectorAll(".picker-menu .picker-item")).find(function (b) { return b.textContent === "Damage done"; }).click(); true');
  await cdp.waitFor('document.getElementById("damage-picker").textContent.includes("DAMAGE DONE")');
  await cdp.evaluate('document.querySelector("#damage .meter-row").focus(); true');
  await cdp.waitFor('!document.getElementById("meter-tooltip").hidden');
  const tip = await cdp.evaluate('document.getElementById("meter-tooltip").innerText');
  assert.match(tip, /Click for full player detail/);
  assert.match(tip, /%|DPS/);
  await cdp.evaluate('document.querySelector("#damage .meter-row").blur(); true');
  await cdp.waitFor('document.getElementById("meter-tooltip").hidden');

  // Reduced motion is respected on the report sheet's row/tab transitions.
  const normalDur = await cdp.evaluate(`getComputedStyle(document.querySelector(".meter-row")).transitionDuration`);
  assert.notEqual(normalDur, "0s");
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const reducedDur = await cdp.evaluate(`getComputedStyle(document.querySelector(".meter-row")).transitionDuration`);
  assert.ok(reducedDur === "0.001ms" || reducedDur === "0s" || parseFloat(reducedDur) < 0.001, reducedDur);
  await cdp.send("Emulation.setEmulatedMedia", { features: [] });
});

test("390px: no sideways page scrolling across home and all report views", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  resetControl();
  const raid = await seedRaid("f7");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const check = async (label) => {
    const layout = await cdp.evaluate(`({
      docScroll: document.documentElement.scrollWidth,
      docClient: document.documentElement.clientWidth,
      innerWidth: window.innerWidth
    })`);
    assert.ok(layout.docScroll <= layout.docClient + 1, `${label}: page overflows ${layout.docScroll} > ${layout.docClient}`);
    assert.ok(layout.docClient <= layout.innerWidth + 1, `${label}: viewport ${layout.docClient} > ${layout.innerWidth}`);
  };
  await cdp.send("Page.navigate", { url: server.base + "/" });
  await cdp.waitFor("document.getElementById('sessions-list').children.length > 0", { timeout: 15000 });
  await check("home");
  await cdp.evaluate("document.getElementById('open-upload').click(); true");
  await check("home upload panel");
  await openRaid(raid);
  await waitAllLoaded();
  await check("overview");
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click(); true');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("The Ashen Warden")');
  await check("pull meters");
  for (const tab of ["utility", "deathlog", "timeline", "consumes", "events"]) {
    await clickTab(tab);
    await sleep(tab === "events" || tab === "timeline" ? 800 : 250);
    await check("tab " + tab);
  }
  await cdp.evaluate('document.querySelector("button[data-aura-picker]") && document.getElementById("tab-timeline").hidden === false');
  await clickTab("timeline");
  await cdp.evaluate('document.querySelector("button[data-aura-picker]").click(); true');
  await cdp.waitFor('!document.getElementById("aura-picker").hidden');
  await check("timeline aura picker");
  await cdp.evaluate('document.getElementById("aura-picker-close").click(); true');
  await cdp.evaluate('document.querySelector(\'#pulls button[data-view="all"]\').click(); true');
  await cdp.waitFor('location.hash === "#all/timeline"');
  await check("group all combat timeline");
  await clickTab("meters");
  await cdp.waitFor('location.hash === "#all"');
  await check("group all combat");
  await cdp.evaluate('document.querySelector("#damage .meter-row").click(); true');
  await cdp.waitFor('document.getElementById("detail-dialog").open');
  await check("player detail dialog");
  await cdp.evaluate('document.getElementById("detail-close").click(); true');
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});

test("duration rounding matches between session list and report, and COMPLETE is gone", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  resetControl();
  // 297.5 s used to round to 4:58 in the list and floor to 4:57 in the report.
  const start = "11/16/2026 20:00:00.000";
  const log = Buffer.from(
    `${start}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${start}  ZONE_CHANGE,1,"Rounding Keep",1\n` +
      `${start}  ENCOUNTER_START,1,"Rounding Boss",1,5,1\n` +
      `${start}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
      `11/16/2026 20:04:57.500  ENCOUNTER_END,1,"Rounding Boss",1,5,1,297500\n`,
    "utf8",
  );
  const logPath = path.join(tmpDir, "rounding.txt");
  fs.writeFileSync(logPath, log);
  await cdp.send("Page.navigate", { url: server.base + "/" });
  await cdp.waitFor("document.getElementById('sessions-loading').hidden === true", { timeout: 15000 });
  await cdp.evaluate("document.getElementById('upload-panel').hidden && document.getElementById('open-upload').click(); true");
  await cdp.send("DOM.enable");
  const doc = await cdp.send("DOM.getDocument");
  const node = await cdp.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#file-input" });
  await cdp.send("DOM.setFileInputFiles", { files: [logPath], nodeId: node.nodeId });
  await cdp.waitFor('document.getElementById("preview").hidden === false && document.getElementById("upload-sessions").children.length === 1', { timeout: 15000 });
  await cdp.evaluate("document.getElementById('start-upload').click(); true");
  await cdp.waitFor('document.getElementById("share-links").hidden === false', { timeout: 20000 });
  const cardText = await cdp.evaluate(`(function () {
    var card = Array.from(document.querySelectorAll("#sessions-list .session-card")).find(function (c) { return c.textContent.includes("Rounding Keep"); });
    return card ? card.innerText : "";
  })()`);
  const m = cardText.match(/Fight time (\d+:\d{2})/);
  assert.ok(m, "fight time shown in list: " + cardText);
  assert.equal(m[1], "4:57", "session list rounds down like the report");
  const href = await cdp.evaluate('document.querySelector("#share-list a").getAttribute("href")');
  await cdp.send("Page.navigate", { url: server.base + href });
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Rounding Keep")', { timeout: 15000 });
  assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /4:57/);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 pull loaded"');
  // Overview does not show the misleading COMPLETE badge or repeat loading progress.
  const summary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.ok(!/\bCOMPLETE\b/i.test(summary), summary);
  assert.ok(!/All pulls loaded/i.test(summary), summary);
  assert.equal(await cdp.evaluate('document.getElementById("overview-progress").hidden'), true);
  // The pull header also shows 4:57.
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click(); true');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Rounding Boss")');
  assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /4:57/);
});

test("friendly flag in Events and big-hit labels: player-vs-player only, never boss hits", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  resetControl();
  const raid = rid("f8");
  const baseLines = richContext().toString("utf8").split("\n");
  const endIdx = baseLines.findIndex((l) => l.includes("ENCOUNTER_END"));
  const friendlyLine = '7/27/2026 20:05:03.500-4  SWING_DAMAGE,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,Player-1168-0A1B2C02,"Mírelle-Nebula-US",0x514,0x80000000,Player-1168-0A1B2C01,0000000000000000,842000,905000,18420,0,9800,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,639,6000,5200,-1,1,0,0,0,nil,nil,nil';
  const bossLine = '7/27/2026 20:05:03.600-4  SWING_DAMAGE,Creature-0-4232-2662-31585-214502-000012AB,"Ashen Warden",0xa48,0x80,Player-1168-0A1B2C02,"Mírelle-Nebula-US",0x514,0x80000000,Creature-0-4232-2662-31585-214502-000012AB,0000000000000000,842000,905000,3000,0,9800,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,639,5000,5200,-1,1,0,0,0,nil,nil,nil';
  const wailLine = '7/27/2026 20:05:03.650-4  SPELL_DAMAGE,Creature-0-4232-2662-31585-214502-000012AB,"Ashen Warden",0xa48,0x80,Player-1168-0A1B2C02,"Mírelle-Nebula-US",0x514,0x80000000,16565,"Banshee Wail",0x20,Player-1168-0A1B2C02,0000000000000000,842000,905000,0,0,0,0,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,100,648,5200,-1,1,0,0,0,nil,nil,nil';
  baseLines.splice(endIdx, 0, friendlyLine, bossLine, wailLine);
  const log = Buffer.from(baseLines.join("\n"), "utf8");
  await putPull(raid, 1, log);
  const parsed = await fetchParsed(raid, 1);
  const thraxx = parsed.players.find((p) => p.name === "Thraxx");
  assert.equal(thraxx.friendlyDamage > 0, true, "friendly player damage still split from damage done");

  await openRaid(raid);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 pull loaded"');
  const listRes = await (await fetch(`${server.base}/api/raids/${raid}`)).json();
  const etag = listRes.pulls[0].etag;
  const events = await cdp.evaluate(`window.CslParser.parseLazy(${JSON.stringify({
    raidId: raid, n: 1, etag,
    url: `/api/raids/${raid}/pulls/1/raw?view=events`,
    view: "events", query: "limit=500", priority: 0,
  })})`);
  const dmgs = events.events.filter((e) => e.type === "damage");
  assert.ok(dmgs.some((e) => e.source === "Thraxx" && e.target === "Mírelle" && e.friendly === true));
  assert.equal(dmgs.find((e) => e.source === "Ashen Warden" && e.spell === "Banshee Wail").friendly, undefined);
  assert.equal(dmgs.find((e) => e.source === "Ashen Warden" && e.spell === "Banshee Wail").targetPlayer, true);
  const friendlyEvs = dmgs.filter((e) => e.friendly === true);
  assert.ok(friendlyEvs.length >= 1);
  for (const e of friendlyEvs) {
    assert.notEqual(e.source, "Ashen Warden", "boss source can never be friendly damage");
    assert.ok(!/^Creature-/.test(e.source), "creature source can never be friendly damage");
  }
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click(); true');
  await cdp.waitFor('document.querySelectorAll("#damage .meter-row").length > 0');
  await clickTab("events");
  await cdp.waitFor('document.querySelectorAll("#events-body .log-row").length > 10', { timeout: 10000 });
  const rows = await cdp.evaluate('Array.from(document.querySelectorAll("#events-body .log-row")).map(function (r) { return r.innerText; })');
  const friendlyRow = rows.find((r) => r.includes("Thraxx") && r.includes("hits Mírelle") && r.includes("6,000"));
  assert.ok(friendlyRow && friendlyRow.includes("(teammate)"), "player hit on player labelled teammate: " + friendlyRow);
  const bossRows = rows.filter((r) => r.includes("Ashen Warden") && r.includes("hits Mírelle"));
  assert.ok(bossRows.length >= 1, "boss hit rows present");
  for (const r of bossRows) assert.ok(!r.includes("(teammate)"), "boss hitting a player is never labelled teammate: " + r);
  const wailRow = rows.find((r) => r.includes("Banshee Wail"));
  assert.ok(wailRow && !wailRow.includes("(teammate)"), "Anastari Banshee Wail boss hit is not teammate damage");

  await clickTab("timeline");
  await cdp.waitFor(`!!document.querySelector('#timeline-chart[data-timeline-loaded="1"] svg')`);
  const titles = await cdp.evaluate('Array.from(document.querySelectorAll("#timeline-chart .bighit-tick title")).map(function (t) { return t.textContent; })');
  assert.ok(titles.some((x) => x.includes("from Thraxx's Auto Attack") && x.endsWith(" (teammate hit)")), JSON.stringify(titles));
  assert.ok(titles.some((x) => x.includes("from Ashen Warden's") && !x.includes("teammate")), JSON.stringify(titles));
});

test("meters: no overlap/wrap with large numbers, long names and 100% overheal; panels align", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  resetControl();
  const raid = rid("f9");
  const LONG = "TwentyCharacterNameX";
  const TWELVE = "TwelveCharNm";
  assert.equal(LONG.length, 20);
  assert.equal(TWELVE.length, 12);
  const lines = context.toString("utf8").split("\n").map((l) => {
    let line = l.split("Thraxx-Nebula-US").join(LONG).split("Mírelle-Nebula-US").join(TWELVE);
    const p = line.split(",");
    if (p[0].includes("SWING_DAMAGE") && !p[0].includes("LANDED")) { p[28] = "123456789"; p[29] = "0"; }
    if (p[0].includes("SPELL_HEAL")) { p[31] = "123456789"; p[32] = "12345678"; }
    return p.join(",");
  });
  await putPull(raid, 1, Buffer.from(lines.join("\n"), "utf8"));
  await putPull(raid, 2, acl); // Player3 Realm: 0 effective, 23 overheal => 100.0% OH
  await openRaid(raid);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 2 pulls loaded"', { timeout: 20000 });

  const inspect = async (scope) => {
    return cdp.evaluate(`(function () {
      var out = [];
      ["damage", "healing"].forEach(function (kind) {
        var container = document.getElementById("${scope}" === "overview" ? "overview-" + kind : kind);
        if (!container) return;
        var panel = container.closest(".meter-panel");
        var rows = Array.from(container.querySelectorAll(".meter-row"));
        var cols = panel.querySelector(".meter-cols");
        rows.forEach(function (row, idx) {
          var rowRect = row.getBoundingClientRect();
          var nameEl = row.querySelector(".pname");
          var nameRect = nameEl.getBoundingClientRect();
          var csName = getComputedStyle(nameEl);
          if (window.innerWidth >= 1400 && nameEl.scrollWidth > nameEl.clientWidth + 1) out.push({ kind: kind, row: idx, problem: "name-truncated", name: nameEl.textContent, sw: nameEl.scrollWidth, cw: nameEl.clientWidth });
          var aria = row.getAttribute("aria-label") || "";
          if (!aria.includes(nameEl.textContent)) out.push({ kind: kind, row: idx, problem: "aria-missing-name", aria: aria, name: nameEl.textContent });
          var totalEl = row.querySelector(".meter-total");
          var totalText = totalEl ? totalEl.textContent : "";
          if (/\b(eff|raw|oh)\b/.test(totalText)) out.push({ kind: kind, row: idx, problem: "mode-suffix", text: totalText });
          var ohEl = row.querySelector(".meter-oh");
          if (ohEl && /\boh\b/.test(ohEl.textContent)) out.push({ kind: kind, row: idx, problem: "oh-suffix", text: ohEl.textContent });
          if (ohEl && ohEl.textContent === "100.0%" && ohEl.scrollWidth > ohEl.clientWidth + 1) out.push({ kind: kind, row: idx, problem: "oh-100-clipped", sw: ohEl.scrollWidth, cw: ohEl.clientWidth });
          var cells = Array.from(row.querySelectorAll(".meter-total, .meter-ps, .meter-pct, .meter-oh"));
          var rects = cells.map(function (c) {
            var r = c.getBoundingClientRect();
            var cs = getComputedStyle(c);
            return { text: c.textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, whiteSpace: cs.whiteSpace, scrollWidth: c.scrollWidth, clientWidth: c.clientWidth };
          });
          for (var i = 0; i < rects.length; i++) {
            for (var j = i + 1; j < rects.length; j++) {
              var a = rects[i], b = rects[j];
              var vertical = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
              if (vertical && a.left < b.right - 0.5 && b.left < a.right - 0.5) out.push({ kind: kind, row: idx, problem: "overlap", a: a, b: b });
            }
            var r = rects[i];
            if (r.whiteSpace !== "nowrap") out.push({ kind: kind, row: idx, problem: "wrap", cell: r });
            if (r.left < rowRect.left - 1 || r.right > rowRect.right + 1) out.push({ kind: kind, row: idx, problem: "outside-row", cell: r, rowRect: { left: rowRect.left, right: rowRect.right } });
            if (r.scrollWidth > r.clientWidth + 1) out.push({ kind: kind, row: idx, problem: "clipped", cell: r });
            if (r.height > 22) out.push({ kind: kind, row: idx, problem: "wrapped-height", cell: r });
          }
          if (row.scrollWidth > row.clientWidth + 1) out.push({ kind: kind, row: idx, problem: "row-overflow", sw: row.scrollWidth, cw: row.clientWidth });
          if (window.innerWidth <= 480) {
            var barRect = row.querySelector(".meter-bar").getBoundingClientRect();
            if (nameRect.bottom > barRect.top + 1) out.push({ kind: kind, row: idx, problem: "phone-not-two-line", nameBottom: nameRect.bottom, barTop: barRect.top });
            if (nameEl.clientWidth < 12 * 13 * 0.6 - 1) out.push({ kind: kind, row: idx, problem: "phone-name-too-narrow", cw: nameEl.clientWidth });
          }
        });
        if (cols) {
          var hcells = Array.from(cols.querySelectorAll(".c-total, .c-ps, .c-pct, .c-oh"));
          hcells.forEach(function (h, hi) {
            var hr = h.getBoundingClientRect();
            for (var i = 0; i < rows.length; i++) {
              var cells = Array.from(rows[i].querySelectorAll(".meter-total, .meter-ps, .meter-pct, .meter-oh"));
              if (cells[hi]) {
                var cr = cells[hi].getBoundingClientRect();
                if (Math.abs(cr.right - hr.right) > 1.5) out.push({ kind: kind, row: i, problem: "header-misaligned", header: hr.right, cell: cr.right });
              }
            }
          });
        }
      });
      return { issues: out, docScroll: document.documentElement.scrollWidth, docClient: document.documentElement.clientWidth };
    })()`);
  };
  const alignment = async () => cdp.evaluate(`(function () {
    var dPanel = document.getElementById("damage").closest(".meter-panel");
    var hPanel = document.getElementById("healing").closest(".meter-panel");
    var dCols = dPanel.querySelector(".meter-cols").getBoundingClientRect();
    var hCols = hPanel.querySelector(".meter-cols").getBoundingClientRect();
    var dRow = dPanel.querySelector(".meter-row").getBoundingClientRect();
    var hRow = hPanel.querySelector(".meter-row").getBoundingClientRect();
    return { colTopDiff: Math.abs(dCols.top - hCols.top), rowTopDiff: Math.abs(dRow.top - hRow.top), dColsTop: dCols.top, hColsTop: hCols.top, dRowTop: dRow.top, hRowTop: hRow.top };
  })()`);
  const alignmentOverview = async () => cdp.evaluate(`(function () {
    var dPanel = document.getElementById("overview-damage").closest(".meter-panel");
    var hPanel = document.getElementById("overview-healing").closest(".meter-panel");
    var dCols = dPanel.querySelector(".meter-cols").getBoundingClientRect();
    var hCols = hPanel.querySelector(".meter-cols").getBoundingClientRect();
    var dRow = dPanel.querySelector(".meter-row").getBoundingClientRect();
    var hRow = hPanel.querySelector(".meter-row").getBoundingClientRect();
    return { colTopDiff: Math.abs(dCols.top - hCols.top), rowTopDiff: Math.abs(dRow.top - hRow.top), dColsTop: dCols.top, hColsTop: hCols.top };
  })()`);

  for (const w of [1440, 1024, 390]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: w === 390 ? 844 : 900, deviceScaleFactor: 1, mobile: w < 500 });
    await sleep(200);
    let info = await inspect("overview");
    assert.deepEqual(info.issues, [], "overview meter issues at " + w + ": " + JSON.stringify(info.issues.slice(0, 3)));
    assert.ok(info.docScroll <= info.docClient + 1, "overview page overflow at " + w);
    if (w !== 390) {
      const ovAlign = await alignmentOverview();
      assert.ok(ovAlign.colTopDiff <= 1, "overview column headers aligned at " + w + ": " + JSON.stringify(ovAlign));
      assert.ok(ovAlign.rowTopDiff <= 1, "overview first rows aligned at " + w + ": " + JSON.stringify(ovAlign));
    }

    // Long 20-char name and 100% overheal row are present in combined overview.
    const names = await cdp.evaluate(`Array.from(document.querySelectorAll("#overview-damage .pname")).map(function (n) { return n.textContent; })`);
    assert.ok(names.includes(LONG), JSON.stringify(names));
    const ohRow = await cdp.evaluate(`(function () {
      var row = Array.from(document.querySelectorAll("#overview-healing .meter-row")).find(function (r) { return r.querySelector(".meter-oh") && r.querySelector(".meter-oh").textContent === "100.0%"; });
      return row ? { text: row.textContent, aria: row.getAttribute("aria-label") } : null;
    })()`);
    assert.ok(ohRow, "100.0% overheal row visible at " + w);

    await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[0].click(); true');
    await cdp.waitFor('document.getElementById("summary").textContent.includes("Pull 1") && document.querySelectorAll("#damage .meter-row").length > 0');
    await clickTab("meters");
    await sleep(200);
    info = await inspect("pull");
    assert.deepEqual(info.issues, [], "pull meter issues at " + w + ": " + JSON.stringify(info.issues.slice(0, 3)));
    assert.ok(info.docScroll <= info.docClient + 1, "pull page overflow at " + w);
    const align = await alignment();
    if (w !== 390) {
      assert.ok(align.colTopDiff <= 1, "pull column headers aligned at " + w + ": " + JSON.stringify(align));
      assert.ok(align.rowTopDiff <= 1, "pull first rows aligned at " + w + ": " + JSON.stringify(align));
    }
    if (w === 1440) {
      await cdp.evaluate('document.querySelector("#damage .meter-row").dispatchEvent(new MouseEvent("mouseenter", { bubbles: false })); true');
      await cdp.waitFor('!document.getElementById("meter-tooltip").hidden');
      const tip = await cdp.evaluate('document.getElementById("meter-tooltip").innerText');
      assert.ok(tip.includes(LONG), "tooltip keeps full long name: " + tip.slice(0, 120));
      await cdp.evaluate('document.querySelector("#damage .meter-row").dispatchEvent(new MouseEvent("mouseleave", { bubbles: false })); true');
      await cdp.waitFor('document.getElementById("meter-tooltip").hidden');
    }
    await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[1].click(); true');
    await cdp.waitFor('document.getElementById("summary").textContent.includes("Fenrus the Devourer") && document.querySelectorAll("#damage .meter-row").length > 0');
    await sleep(200);
    info = await inspect("pull");
    assert.deepEqual(info.issues, [], "acl pull meter issues at " + w + ": " + JSON.stringify(info.issues.slice(0, 3)));
    const pullOh = await cdp.evaluate(`Array.from(document.querySelectorAll("#healing .meter-oh")).some(function (o) { return o.textContent === "100.0%" && o.scrollWidth <= o.clientWidth + 1; })`);
    assert.equal(pullOh, true, "100.0% overheal cell fits in pull healing at " + w);
    await cdp.evaluate('document.getElementById("overview-button").click(); true');
    await cdp.waitFor('location.hash === "#overview" && document.getElementById("overview-progress").textContent === "All 2 pulls loaded"');
  }
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});

test("phone pull table uses stacked rows; first line number/boss/result, second line duration/DPS/deaths", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  resetControl();
  const raid = await seedRaid("fa");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await openRaid(raid);
  await waitAllLoaded();
  const info = await cdp.evaluate(`(function () {
    var table = document.querySelector("#overview-pulls table");
    var rows = Array.from(table.querySelectorAll("tbody tr")).map(function (tr) {
      var tds = Array.from(tr.children).map(function (td) {
        var r = td.getBoundingClientRect();
        var cs = getComputedStyle(td);
        var before = getComputedStyle(td, "::before");
        return { label: td.getAttribute("data-label"), text: td.textContent, display: cs.display, whiteSpace: cs.whiteSpace, left: r.left, right: r.right, top: r.top, bottom: r.bottom, sw: td.scrollWidth, cw: td.clientWidth, beforeContent: before.content, beforeDisplay: before.display };
      });
      return { text: tr.innerText, tds: tds, rect: tr.getBoundingClientRect().toJSON() };
    });
    return {
      theadDisplay: getComputedStyle(table.querySelector("thead")).display,
      rows: rows,
      tableScroll: table.parentElement.scrollWidth,
      tableClient: table.parentElement.clientWidth,
      docScroll: document.documentElement.scrollWidth,
      docClient: document.documentElement.clientWidth
    };
  })()`);
  assert.equal(info.theadDisplay, "none", "desktop table header hidden on phone");
  assert.ok(info.tableScroll <= info.tableClient + 1);
  assert.ok(info.docScroll <= info.docClient + 1);
  assert.equal(info.rows.length, 3);
  for (const row of info.rows) {
    assert.ok(row.tds[1].display !== "none" && (row.tds[1].text.includes("Fenrus") || row.tds[1].text.includes("Warden")), "boss stacked");
    // First line: pull number, boss and result share a line; their labels are hidden.
    assert.ok(row.tds[0].beforeDisplay === "none" || row.tds[0].beforeContent === "none", "PULL label hidden");
    assert.ok(row.tds[2].beforeDisplay === "none" || row.tds[2].beforeContent === "none", "RESULT label hidden");
    assert.ok(Math.abs(row.tds[0].top - row.tds[1].top) <= 4, "pull and boss on first line");
    assert.ok(Math.abs(row.tds[2].top - row.tds[1].top) <= 4, "result on first line");
    assert.ok(row.tds[0].right <= row.tds[1].left + 1, "pull before boss");
    assert.ok(row.tds[1].right <= row.tds[2].left + 1, "boss before result");
    assert.ok(row.tds[2].text.trim() === "Kill" || row.tds[2].text.trim() === "Wipe", "result value alone: " + row.tds[2].text);
    // Second line: duration, DPS, deaths, with no clipping or wrapping.
    for (const idx of [3, 4, 6]) {
      const td = row.tds[idx];
      assert.notEqual(td.display, "none");
      assert.equal(td.whiteSpace, "nowrap", "numeric value never wraps: " + td.text);
      assert.ok(td.sw <= td.cw + 1, "numeric value clipped: " + JSON.stringify(td));
      assert.ok(td.right <= 390, "cell outside viewport: " + JSON.stringify(td));
      assert.ok(td.top >= row.tds[1].bottom, "metric on second line under boss");
    }
    assert.equal(row.tds[5].display, "none", "HPS hidden on phone");
  }
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});
