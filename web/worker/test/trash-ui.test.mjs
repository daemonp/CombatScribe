// Report page: trash rail entries, trash pages, fighting-time rates, lazy
// overview Bosses/Trash/All switch, URL persistence and phone layout.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, testdataDir, summaryHeadersFor, EDIT_KEY } from "./server.mjs";

const hasChromium = chromiumAvailable();
const acl = fs.readFileSync(path.join(testdataDir, "acl_fenrus_pull.txt"));
const context = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));
const trashRaw = Buffer.from(
  context.toString("utf8").split("\n").filter((l) => !l.includes("ENCOUNTER_START") && !l.includes("ENCOUNTER_END")).join("\n"),
  "utf8",
);

let server;
let browser;
let cdp;
let proxy;
let exceptions = [];

async function startProxy(targetBase) {
  const target = new URL(targetBase);
  const counts = [];
  const srv = http.createServer((req, res) => {
    counts.push(req.url || "");
    const upstream = http.request({
      hostname: target.hostname,
      port: target.port,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: target.host },
    }, (pr) => {
      res.writeHead(pr.statusCode || 502, pr.headers);
      pr.pipe(res);
    });
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    counts,
    stop: () => new Promise((resolve) => srv.close(resolve)),
  };
}

before(async () => {
  if (!hasChromium) return;
  server = await startWorker();
  proxy = await startProxy(server.base);
  browser = await launchChromium();
  cdp = browser.cdp;
  await cdp.send("Runtime.enable");
  cdp.on("Runtime.exceptionThrown", (p) => {
    exceptions.push(p.exceptionDetails.exception && p.exceptionDetails.exception.description ? p.exceptionDetails.exception.description : p.exceptionDetails.text);
  });
});

after(async () => {
  if (browser) await browser.close();
  if (proxy) await proxy.stop();
  if (server) await server.stop();
});

function gz(buf) { return zlib.gzipSync(buf); }
function digest(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }

async function putPull(raidId, n, body) {
  const gzipped = gz(body);
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers: summaryHeadersFor(gzipped),
    body: gzipped,
  });
  assert.equal(res.status, 201, `upload pull ${n}`);
  await res.text();
}

async function putTrash(raidId, n, body, startMs, endMs) {
  const gzipped = gz(body);
  const res = await fetch(`${server.base}/api/raids/${raidId}/trash/${n}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/gzip",
      "X-Edit-Key": EDIT_KEY,
      "X-Trash-Start-Ms": String(startMs),
      "X-Trash-End-Ms": String(endMs),
      "X-Trash-Map": "229",
      "X-Trash-Fingerprint": digest(body),
    },
    body: gzipped,
  });
  assert.equal(res.status, 200, "upload trash");
  await res.text();
}

async function seedRaid() {
  const raid = crypto.randomBytes(16).toString("hex");
  await putPull(raid, 1, context);
  await putPull(raid, 2, acl);
  const list = await (await fetch(`${server.base}/api/raids/${raid}`)).json();
  const starts = list.pulls.map((p) => p.startMs).sort((a, b) => a - b);
  const startMs = Math.round((starts[0] + starts[1]) / 2);
  return { raid, trashStartMs: startMs, trashEndMs: startMs + 300000 };
}

let navCounter = 0;
async function openReport(raid, suffix = "") {
  exceptions = [];
  const hashAt = suffix.indexOf("#");
  const pre = hashAt === -1 ? suffix : suffix.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : suffix.slice(hashAt);
  const nav = `_nav=${++navCounter}`;
  const query = pre ? pre + "&" + nav : "?" + nav;
  await cdp.send("Page.navigate", { url: `${proxy.base}/r/${raid}${query}${hash}` });
  await cdp.waitFor(`location.search.includes(${JSON.stringify(nav)}) && document.readyState === 'complete' && !!document.getElementById('status')`, { timeout: 15000 });
}

async function waitBossesLoaded() {
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 2 pulls loaded"', { timeout: 20000 });
  await cdp.waitFor('document.querySelectorAll("#pulls button[data-pull]").length === 2', { timeout: 10000 });
}

async function captureBossSnapshots() {
  await cdp.evaluate('document.querySelector("#tab-btn-summary").click(); true');
  await cdp.waitFor('document.getElementById("tab-summary").hidden === false');
  const out = {};
  out.summary = await cdp.evaluate('document.getElementById("summary").textContent');
  out.damageSub = await cdp.evaluate('document.getElementById("overview-damage-sub").textContent');
  out.healingSub = await cdp.evaluate('document.getElementById("overview-healing-sub").textContent');
  out.deaths = await cdp.evaluate('document.getElementById("overview-deaths").textContent');
  out.table = await cdp.evaluate('document.getElementById("overview-pulls").textContent');
  for (const [tab, id] of [["consumes", "consumables-body"], ["deathlog", "deathlog-body"], ["utility", "utility-body"]]) {
    await cdp.evaluate(`document.querySelector("#tab-btn-${tab}").click(); true`);
    await cdp.waitFor(`document.getElementById("tab-${tab}").hidden === false`);
    out[tab] = await cdp.evaluate(`document.getElementById("${id}").textContent`);
  }
  await cdp.evaluate('document.querySelector("#tab-btn-summary").click(); true');
  await cdp.waitFor('document.getElementById("tab-summary").hidden === false');
  return out;
}

test("old report has no scope switch; Bosses summary loads trash for the timeline and keeps every Bosses number", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const { raid, trashStartMs, trashEndMs } = await seedRaid();
  proxy.counts.length = 0;
  await openReport(raid);
  await waitBossesLoaded();
  assert.equal(await cdp.evaluate('document.getElementById("overview-scope-row").hidden'), true, "old report hides the switch");
  assert.equal(await cdp.evaluate('document.querySelectorAll("#pulls .rail-trash").length'), 0);
  assert.equal(await cdp.evaluate('document.querySelector("#overview-timeline-legend button[data-overview-series=trash]").hidden'), true);
  const before = await captureBossSnapshots();
  assert.deepEqual(exceptions, []);

  await putTrash(raid, 1, trashRaw, trashStartMs, trashEndMs);
  proxy.counts.length = 0;
  await openReport(raid);
  await waitBossesLoaded();
  await cdp.waitFor('document.querySelectorAll("#pulls .rail-pull").length === 3', { timeout: 10000 });
  await cdp.waitFor('document.getElementById("overview-pulls").textContent.includes("Fenrus the Devourer")', { timeout: 10000 });
  await cdp.waitFor('(function(){ var m = document.getElementById("overview-timeline-chart")._model; return !!m && m.segments.length === 3 && m.segments.every(function(s){ return s.kind === "fight"; }); })()', { timeout: 20000 });
  await sleep(200);

  assert.equal(proxy.counts.some((u) => u.includes("/trash/1/raw")), true, "Bosses summary loads trash for the timeline: " + proxy.counts.join(" "));
  assert.deepEqual(await cdp.evaluate("window.CslParser.cache.entries().then(function (e) { return e.map(function (x) { return x.pull; }).sort(function (a, b) { return a - b; }); })").then((x) => x), [-1, 1, 2]);
  assert.equal(await cdp.evaluate('document.getElementById("overview-scope-row").hidden'), false);
  assert.equal(await cdp.evaluate('document.querySelector("#overview-timeline-legend button[data-overview-series=trash]").hidden'), false);
  assert.deepEqual(
    await cdp.evaluate('Array.from(document.querySelectorAll("#overview-scope button")).map(function (b) { return [b.textContent, b.getAttribute("aria-pressed")]; })'),
    [["Bosses", "true"], ["Trash", "false"], ["All", "false"]],
  );
  assert.deepEqual(
    await cdp.evaluate('Array.from(document.querySelectorAll("#pulls .rail-pull")).map(function (b) { return b.querySelector(".pull-name").textContent; })'),
    ["The Ashen Warden", "Trash", "Fenrus the Devourer"],
  );
  assert.deepEqual(
    await cdp.evaluate('Array.from(document.querySelectorAll("#pulls .rail-trash .pull-outcome")).map(function (o) { return o.hidden; })'),
    [true],
  );
  assert.match(await cdp.evaluate('document.querySelector("#pulls .rail-trash").textContent'), /Trash.*56s/);
  assert.ok(parseFloat(await cdp.evaluate('getComputedStyle(document.querySelector("#pulls .rail-trash")).opacity')) < 1);
  const after = await captureBossSnapshots();
  assert.deepEqual(after, before, "Bosses mode numbers unchanged by trash");
  assert.deepEqual(exceptions, []);
});

test("trash page: usual pages, no result pill, fighting time rates, death log label", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const { raid, trashStartMs, trashEndMs } = await seedRaid();
  await putTrash(raid, 1, trashRaw, trashStartMs, trashEndMs);
  proxy.counts.length = 0;
  await openReport(raid, "#trash=1");
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Trash")', { timeout: 20000 });
  await cdp.waitFor('document.querySelectorAll("#pulls .rail-trash").length === 1');
  await cdp.waitFor('document.querySelectorAll("#damage .meter-row").length > 0', { timeout: 10000 });
  assert.equal(await cdp.evaluate("location.hash"), "#trash=1");
  assert.match(await cdp.evaluate("document.title"), /^Trash/);
  const summary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.match(summary, /^Trash/);
  assert.ok(!/KILL|WIPE|ENCOUNTER/.test(await cdp.evaluate('Array.from(document.querySelectorAll("#summary .fight-meta")).map(function (n) { return n.textContent; }).join(" | ")')));
  assert.match(summary, /TRASH 1 OF 1/);
  assert.match(summary, /Fighting time excludes gaps over 15s without combat/);
  assert.match(summary, /56s/);
  assert.ok(!summary.includes("5:00"), "wall duration is not used for trash");
  assert.match(summary, /6,409\.0 DPS/);
  assert.match(summary, /64,437\.6 HPS/);
  assert.deepEqual(
    await cdp.evaluate('Array.from(document.querySelectorAll("#pull-tabs button[data-tab]")).filter(function (b) { return !b.hidden; }).map(function (b) { return b.getAttribute("data-tab"); })'),
    ["meters", "utility", "deathlog", "timeline", "consumes", "gear", "events"],
  );
  // Usual pages render for the stretch.
  await cdp.evaluate('document.querySelector("#tab-btn-deathlog").click(); true');
  await cdp.waitFor('document.getElementById("deathlog-body").textContent.includes("Trash 1")', { timeout: 10000 });
  const deathText = await cdp.evaluate('document.getElementById("deathlog-body").textContent');
  assert.ok(!deathText.includes("pull -1"), deathText);
  await cdp.evaluate('document.querySelector("#tab-btn-timeline").click(); true');
  await cdp.waitFor('document.querySelectorAll("#timeline-chart svg").length > 0', { timeout: 10000 });
  assert.ok(await cdp.evaluate('document.querySelectorAll("#timeline-chart .s-dps, #timeline-chart .series-line, #timeline-chart .chart-svg").length > 0'));
  await cdp.evaluate('document.querySelector("#tab-btn-consumes").click(); true');
  await cdp.waitFor('document.getElementById("consumables-body").textContent.includes("CONSUMES")', { timeout: 10000 });
  await cdp.evaluate('document.querySelector("#tab-btn-utility").click(); true');
  await cdp.waitFor('document.getElementById("utility-body").textContent.length > 0', { timeout: 10000 });
  await cdp.evaluate('document.querySelector("#tab-btn-events").click(); true');
  await cdp.waitFor('document.getElementById("events-body").textContent.length > 0', { timeout: 10000 });
  assert.deepEqual(exceptions, []);
});

test("overview Bosses/Trash/All switch drives pulls table, totals and URL while timeline stays whole run", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const { raid, trashStartMs, trashEndMs } = await seedRaid();
  await putTrash(raid, 1, trashRaw, trashStartMs, trashEndMs);
  proxy.counts.length = 0;
  await openReport(raid);
  await waitBossesLoaded();
  await cdp.waitFor('(function(){ var m = document.getElementById("overview-timeline-chart")._model; return !!m && m.segments.length === 3 && m.segments.every(function(s){ return s.kind === "fight"; }); })()', { timeout: 20000 });
  assert.ok(proxy.counts.some((u) => u.includes("/trash/1/raw")), "Bosses summary loads trash for the timeline");
  assert.deepEqual(
    await cdp.evaluate('document.getElementById("overview-timeline-chart")._model.segments.map(function(s){ return s.pull; })'),
    [1, -1, 2],
  );

  await cdp.evaluate('document.querySelector("#overview-scope button[data-overview-scope=trash]").click(); true');
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 stretch loaded"', { timeout: 20000 });
  assert.deepEqual(
    await cdp.evaluate('document.getElementById("overview-timeline-chart")._model.segments.map(function(s){ return s.pull; })'),
    [1, -1, 2],
  );
  assert.equal(new URL(await cdp.evaluate("location.href")).searchParams.get("scope"), "trash");
  const trashTable = await cdp.evaluate('document.getElementById("overview-pulls").textContent');
  assert.match(trashTable, /T1Trash/);
  assert.ok(!trashTable.includes("Fenrus"), trashTable);
  assert.match(await cdp.evaluate('document.getElementById("overview-damage-sub").textContent'), /364,670 total · 6,409\.0 DPS/);
  assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /Fighting time excludes gaps over 15s without combat/);
  assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /56s/);
  // Deaths tab in Trash scope.
  await cdp.evaluate('document.querySelector("#tab-btn-deathlog").click(); true');
  await cdp.waitFor('document.getElementById("deathlog-body").textContent.includes("1 death across 1 trash stretch")', { timeout: 10000 });
  assert.equal(await cdp.evaluate('document.getElementById("overview-scope-row").hidden'), false);
  // Consumes and utility tabs keep the switch too.
  await cdp.evaluate('document.querySelector("#tab-btn-consumes").click(); true');
  await cdp.waitFor('document.getElementById("consumables-body").textContent.includes("CONSUMES")', { timeout: 10000 });
  assert.equal(await cdp.evaluate('document.getElementById("overview-scope-row").hidden'), false);
  await cdp.evaluate('document.querySelector("#tab-btn-utility").click(); true');
  await cdp.waitFor('document.getElementById("utility-body").textContent.length > 0', { timeout: 10000 });
  assert.equal(await cdp.evaluate('document.getElementById("overview-scope-row").hidden'), false);
  await cdp.evaluate('document.querySelector("#tab-btn-summary").click(); true');
  await cdp.waitFor('document.getElementById("tab-summary").hidden === false');

  await cdp.evaluate('document.querySelector("#overview-scope button[data-overview-scope=all]").click(); true');
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 3 loaded"', { timeout: 20000 });
  const allUrl = new URL(await cdp.evaluate("location.href"));
  assert.equal(allUrl.searchParams.get("scope"), "all");
  const allTable = await cdp.evaluate('document.getElementById("overview-pulls").textContent');
  assert.ok(allTable.indexOf("The Ashen Warden") < allTable.indexOf("T1Trash") && allTable.indexOf("T1Trash") < allTable.indexOf("Fenrus the Devourer"), allTable);
  assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /Kills2Wipes0Bosses2Trash1/);

  // Reload with ?scope=all shows All selected and loads trash again.
  proxy.counts.length = 0;
  await openReport(raid, "?scope=all#overview");
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 3 loaded"', { timeout: 20000 });
  assert.deepEqual(
    await cdp.evaluate('Array.from(document.querySelectorAll("#overview-scope button")).map(function (b) { return [b.textContent, b.getAttribute("aria-pressed")]; })'),
    [["Bosses", "false"], ["Trash", "false"], ["All", "true"]],
  );
  const reloadUsedCacheOrNet = proxy.counts.some((u) => u.includes("/trash/1/raw")) ||
    (await cdp.evaluate("window.CslParser.cache.entries().then(function (e) { return e.some(function (x) { return x.pull === -1; }); })"));
  assert.equal(reloadUsedCacheOrNet, true, "trash is available lazily on reload (network or cache)");

  await cdp.evaluate('document.querySelector("#overview-scope button[data-overview-scope=bosses]").click(); true');
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 2 pulls loaded"', { timeout: 20000 });
  assert.equal(new URL(await cdp.evaluate("location.href")).searchParams.has("scope"), false);
  const bossTable = await cdp.evaluate('document.getElementById("overview-pulls").textContent');
  assert.ok(!bossTable.includes("Trash"));
  assert.deepEqual(
    await cdp.evaluate('document.getElementById("overview-timeline-chart")._model.segments.map(function(s){ return s.pull; })'),
    [1, -1, 2],
  );
  assert.deepEqual(exceptions, []);
});

function potionLine(ts, guid, name, itemId, item) {
  return `${ts}  SPELL_CAST_SUCCESS,${guid},"${name}",0x512,0x80000000,0000000000000000,"nil",0x80000000,0x80000000,${itemId},"${item}",0x1,${guid},0000000000000000,1500,1500,430,26,792,0,0,0,3,100,100,0,-31.44,1862.78`;
}
function flaskLine(ts, guid, name, itemId, item) {
  return `${ts}  SPELL_AURA_APPLIED,${guid},"${name}",0x512,0x80000000,${guid},"${name}",0x512,0x80000000,${itemId},"${item}",0x1,BUFF`;
}
function contextConsumables() {
  const lines = context.toString("utf8").split("\n");
  const idx = lines.findIndex((l) => l.includes("ENCOUNTER_END"));
  lines.splice(idx, 0,
    flaskLine("7/27/2026 20:05:20.000-4", "Player-1168-0A1B2C01", "Thraxx-Nebula-US", 17626, "Flask of the Titans"),
    flaskLine("7/27/2026 20:05:21.000-4", "Player-1168-0A1B2C02", "Mírelle-Nebula-US", 17626, "Flask of the Titans"),
    potionLine("7/27/2026 20:05:30.000-4", "Player-1168-0A1B2C01", "Thraxx-Nebula-US", 17530, "Major Mana Potion"),
    potionLine("7/27/2026 20:05:31.000-4", "Player-1168-0A1B2C02", "Mírelle-Nebula-US", 17530, "Major Mana Potion"),
    potionLine("7/27/2026 20:05:32.000-4", "Player-1168-0A1B2C03", "Kael'thar-Nebula-US", 17530, "Major Mana Potion"),
    potionLine("7/27/2026 20:05:40.000-4", "Player-1168-0A1B2C01", "Thraxx-Nebula-US", 17530, "Major Mana Potion"),
  );
  return Buffer.from(lines.join("\n"), "utf8");
}
function aclConsumables() {
  const lines = acl.toString("utf8").split("\n");
  const idx = lines.findIndex((l) => l.includes("ENCOUNTER_END"));
  lines.splice(idx, 0,
    flaskLine("11/16/2026 23:43:10.0001", "Player-1000-00000001", "Player1-Realm-Normal-EU", 17626, "Flask of the Titans"),
    potionLine("11/16/2026 23:43:12.5001", "Player-1000-00000001", "Player1-Realm-Normal-EU", 17530, "Major Mana Potion"),
  );
  return Buffer.from(lines.join("\n"), "utf8");
}

test("timeline stays whole run across overview switches; pulls links, tabs and phones checked at 1440 and 390", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = crypto.randomBytes(16).toString("hex");
  const boss1 = contextConsumables();
  await putPull(raid, 1, boss1);
  await putPull(raid, 2, aclConsumables());
  const list = await (await fetch(`${server.base}/api/raids/${raid}`)).json();
  const starts = list.pulls.map((p) => p.startMs).sort((a, b) => a - b);
  const tStart = Math.round((starts[0] + starts[1]) / 2);
  const trashText = boss1.toString("utf8").split("\n").filter((l) => !l.includes("ENCOUNTER_START") && !l.includes("ENCOUNTER_END")).join("\n");
  await putTrash(raid, 1, Buffer.from(trashText, "utf8"), tStart, tStart + 300000);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await openReport(raid);
  await waitBossesLoaded();
  await cdp.waitFor('(function(){ var m = document.getElementById("overview-timeline-chart")._model; return !!m && m.segments.length === 3 && m.segments.every(function(s){ return s.kind === "fight"; }); })()', { timeout: 20000 });
  await sleep(200);

  const copySnapshot = async () => cdp.evaluate(`(function () {
    var svg = document.querySelector("#overview-timeline-chart svg");
    return {
      note: document.getElementById("overview-timeline-note").textContent,
      caption: document.getElementById("overview-timeline-caption").textContent,
      idle: document.getElementById("overview-timeline-readout").textContent,
      aria: svg ? svg.getAttribute("aria-label") : "",
      sub: document.getElementById("overview-timeline-sub").textContent
    };
  })()`);
  const bossCopy = await copySnapshot();
  assert.equal(bossCopy.note, "Rates are per pull or stretch · hover or use arrow keys");
  assert.equal(bossCopy.caption, "Boss fights and trash stretches, time between them is not shown");
  assert.equal(bossCopy.idle, "Hover or focus the chart to read rates by pull or stretch. Activate a band to open that pull or trash stretch.");
  assert.match(bossCopy.aria, /Boss fights and trash stretches are laid end to end with time between them removed/);
  assert.equal(bossCopy.sub, "2 pulls · 1 trash stretch");
  assert.equal(await cdp.evaluate('document.querySelectorAll("#overview-pulls .pull-link-trash").length'), 0);

  const clickScope = async (scope, expected) => {
    await cdp.evaluate(`document.querySelector("#overview-scope button[data-overview-scope=${scope}]").click(); true`);
    await cdp.waitFor(`document.getElementById("overview-progress").textContent === ${JSON.stringify(expected)}`, { timeout: 30000 });
    await cdp.waitFor('!!document.querySelector("#overview-timeline-chart svg")', { timeout: 10000 });
    await sleep(120);
  };
  const clickTab = async (tab, waitSel) => {
    await cdp.evaluate(`document.querySelector("#tab-btn-${tab}").click(); true`);
    if (waitSel) await cdp.waitFor(waitSel, { timeout: 15000 });
  };
  const backOverview = async (expected) => {
    await cdp.evaluate('document.getElementById("overview-button").click(); true');
    await cdp.waitFor(`location.hash === "#overview" && document.getElementById("overview-progress").textContent === ${JSON.stringify(expected)}`, { timeout: 30000 });
    await sleep(100);
  };

  // Trash mode keeps the same whole-run timeline, while the switch drives the pulls table and lists below.
  await clickScope("trash", "All 1 stretch loaded");
  const trashCopy = await copySnapshot();
  assert.deepEqual(trashCopy, bossCopy);
  assert.deepEqual(
    await cdp.evaluate('document.getElementById("overview-timeline-chart")._model.segments.map(function(s){ return s.pull; })'),
    [1, -1, 2],
  );
  const bandInfo = async () => cdp.evaluate(`(function () {
    var band = document.querySelector('#overview-timeline-chart .overview-band.neutral');
    if (!band) return null;
    var rect = band.querySelector(".band-rect");
    var name = band.querySelector(".band-name");
    var rs = getComputedStyle(rect);
    var ns = getComputedStyle(name);
    return {
      pull: band.getAttribute("data-band-pull"),
      role: band.getAttribute("role"),
      tabindex: band.getAttribute("tabindex"),
      aria: band.getAttribute("aria-label"),
      fill: rs.fill,
      stroke: rs.stroke,
      strokeWidth: rs.strokeWidth,
      nameFill: ns.fill,
      text: band.textContent
    };
  })()`);
  const trashBand = await bandInfo();
  assert.ok(trashBand, "trash band exists");
  assert.equal(trashBand.pull, "-1");
  assert.equal(trashBand.role, "button");
  assert.equal(trashBand.tabindex, "0");
  assert.match(trashBand.aria, /^Trash 1:/);
  assert.notEqual(trashBand.fill, "rgb(0, 0, 0)");
  assert.notEqual(trashBand.fill, "none");
  assert.notEqual(trashBand.stroke, "none");
  assert.equal(trashBand.nameFill, "rgb(230, 232, 236)");
  assert.ok(trashBand.text.includes("Trash"));
  // Boss band hover/focus rule uses the same generic class rule; neutral band has its own fill/stroke.
  await cdp.evaluate('document.querySelector("#overview-timeline-chart .overview-band.neutral").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); true');
  await cdp.waitFor('location.hash === "#trash=1" && document.getElementById("summary").textContent.startsWith("Trash")', { timeout: 20000 });
  await backOverview("All 1 stretch loaded");
  await cdp.evaluate('document.querySelector("#overview-timeline-chart .overview-band.neutral").focus(); true');
  assert.equal(await cdp.evaluate('document.activeElement && document.activeElement.getAttribute("class")'), "overview-band neutral");
  await cdp.evaluate('document.querySelector("#overview-timeline-chart .overview-band.neutral").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); true');
  await cdp.waitFor('location.hash === "#trash=1"', { timeout: 20000 });
  await backOverview("All 1 stretch loaded");

  // Pulls table Trash link: styled as a quieter link, mouse and keyboard open trash page.
  const linkInfo = await cdp.evaluate(`(function () {
    var b = document.querySelector("#overview-pulls .pull-link-trash");
    var cs = getComputedStyle(b);
    return { tag: b.tagName, color: cs.color, cursor: cs.cursor, opacity: cs.opacity, dataTrash: b.getAttribute("data-trash"), aria: b.getAttribute("aria-label"), text: b.textContent };
  })()`);
  assert.equal(linkInfo.tag, "BUTTON");
  assert.equal(linkInfo.cursor, "pointer");
  assert.equal(linkInfo.color, "rgb(126, 160, 255)");
  assert.ok(parseFloat(linkInfo.opacity) < 1 && parseFloat(linkInfo.opacity) > 0.5);
  assert.equal(linkInfo.dataTrash, "1");
  await cdp.evaluate('document.querySelector("#overview-pulls .pull-link-trash").click(); true');
  await cdp.waitFor('location.hash === "#trash=1"', { timeout: 20000 });
  await backOverview("All 1 stretch loaded");
  await cdp.evaluate('document.querySelector("#overview-pulls .pull-link-trash").focus(); true');
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdp.send("Input.dispatchKeyEvent", { type: "char", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdp.waitFor('location.hash === "#trash=1"', { timeout: 20000 });
  await backOverview("All 1 stretch loaded");

  // Trash tab wording (Deaths, Consumes, Utility).
  await clickTab("deathlog", 'document.getElementById("deathlog-body").textContent.includes("across")');
  const trashDeathSub = await cdp.evaluate('document.querySelector("#deathlog-body .panel-sub").textContent');
  assert.match(trashDeathSub, /1 death across 1 trash stretch$/);
  assert.ok(!trashDeathSub.includes("encounter"));
  await clickTab("consumes", '!!document.querySelector("#consumables-body .panel-sub")');
  const trashConsSub = await cdp.evaluate('document.querySelector("#consumables-body .panel-sub").textContent');
  assert.match(trashConsSub, /^\d+ uses$/);
  assert.ok(!trashConsSub.includes("fight"));
  const trashConsPartial = await cdp.evaluate('document.querySelector("#consumables-body .cons-partial").textContent');
  assert.match(trashConsPartial, /before each trash stretch/);
  assert.ok(!trashConsPartial.includes("encounter"));
  assert.equal(await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.textContent === "Stretch Matrix"; }) !== undefined'), true);
  await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.textContent === "Timeline"; }).click(); true');
  await cdp.waitFor('!!document.querySelector("#consumables-body .cons-timeline-chart")', { timeout: 10000 });
  assert.equal(await cdp.evaluate('!!document.querySelector("#consumables-body .cons-combined-note")'), false, "single trash stretch is not combined");
  await clickTab("utility", 'document.getElementById("utility-body").textContent.length > 0');
  const trashUtilityText = await cdp.evaluate('document.getElementById("utility-body").textContent');
  assert.ok(!/inside this pull|before the pull|full fight\.|pulls contain/i.test(trashUtilityText), trashUtilityText.slice(0, 2000));

  // All mode copy, band, and tab wording.
  await clickTab("summary", 'document.getElementById("tab-summary").hidden === false');
  await clickScope("all", "All 3 loaded");
  const allCopy = await copySnapshot();
  assert.deepEqual(allCopy, bossCopy);
  assert.deepEqual(
    await cdp.evaluate('document.getElementById("overview-timeline-chart")._model.segments.map(function(s){ return s.pull; })'),
    [1, -1, 2],
  );
  const allBand = await bandInfo();
  assert.equal(allBand.pull, "-1");
  assert.notEqual(allBand.fill, "rgb(0, 0, 0)");
  assert.notEqual(allBand.stroke, "none");
  await clickTab("deathlog", 'document.getElementById("deathlog-body").textContent.includes("across")');
  const allDeathSub = await cdp.evaluate('document.querySelector("#deathlog-body .panel-sub").textContent');
  assert.match(allDeathSub, /2 deaths across 2 pulls and 1 trash stretch$/);
  await clickTab("consumes", '!!document.querySelector("#consumables-body .panel-sub")');
  const allConsSub = await cdp.evaluate('document.querySelector("#consumables-body .panel-sub").textContent');
  assert.match(allConsSub, /combined across 2 pulls and 1 trash stretch$/);
  const allConsPartial = await cdp.evaluate('document.querySelector("#consumables-body .cons-partial").textContent');
  assert.match(allConsPartial, /before each pull or trash stretch/);
  assert.ok(!allConsPartial.includes("inside the encounter"));
  assert.equal(await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.textContent === "Pull/Stretch Matrix"; }) !== undefined'), true);
  await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.textContent === "Timeline"; }).click(); true');
  await cdp.waitFor('!!document.querySelector("#consumables-body .cons-combined-note")', { timeout: 10000 });
  const allConsNote = await cdp.evaluate('document.querySelector("#consumables-body .cons-combined-note").textContent');
  assert.match(allConsNote, /^Pulls and trash stretches are laid end to end/);
  assert.ok(!allConsNote.includes("trash are not shown"));
  assert.ok(!allConsNote.includes("before a pull are missing"));
  await cdp.evaluate('(function () { var b = document.querySelector("#consumables-body .cons-select-all"); if (b) b.click(); return true; })()');
  await cdp.waitFor('!!document.querySelector("#consumables-body [data-pull=\\"-1\\"]")', { timeout: 15000 });
  const badMarkLabels = await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body [data-pull]")).map(function (m) { return m.getAttribute("aria-label") || ""; }).filter(function (t) { return /P-\\d|Pull -\\d/.test(t); })');
  assert.deepEqual(badMarkLabels, []);
  const trashMarkLabels = await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body [data-pull=\\"-1\\"]")).map(function (m) { return m.getAttribute("aria-label") || ""; })');
  assert.ok(trashMarkLabels.length > 0 && trashMarkLabels.every((l) => l.startsWith("Trash 1 · ")), JSON.stringify(trashMarkLabels));
  await clickTab("utility", 'document.getElementById("utility-body").textContent.length > 0');
  const allUtilityText = await cdp.evaluate('document.getElementById("utility-body").textContent');
  assert.ok(!/inside this pull|before the pull|full fight\.|pulls contain/i.test(allUtilityText), allUtilityText.slice(0, 2000));

  // Phone width: no horizontal overflow in All mode and on the Consumes, Deaths and Utility tabs.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await clickTab("summary", 'document.getElementById("tab-summary").hidden === false');
  await sleep(200);
  for (const [tab, sel] of [["consumes", "consumables-body"], ["deathlog", "deathlog-body"], ["utility", "utility-body"]]) {
    await clickTab(tab, `document.getElementById("${sel}").textContent.length > 0`);
    await sleep(150);
    const overflow = await cdp.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth");
    assert.ok(overflow <= 1, `${tab} phone overflow ${overflow}`);
  }
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
  assert.deepEqual(exceptions, []);
});

function shiftLogTimes(text, addMinutes) {
  const two = (v) => String(v).padStart(2, "0");
  return text.split("\n").map((line) => {
    const m = /^7\/27\/2026 (\d{2}):(\d{2}):(\d{2})\.(\d{3})(-\d+)?(.*)$/.exec(line);
    if (!m) return line;
    const total = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + addMinutes * 60;
    const h = Math.floor(total / 3600);
    const min = Math.floor((total % 3600) / 60);
    const sec = total % 60;
    return "7/27/2026 " + two(h) + ":" + two(min) + ":" + two(sec) + "." + m[4] + (m[5] || "") + m[6];
  }).join("\n");
}

test("death log orders by real time across bosses and trash in All and Trash modes", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = crypto.randomBytes(16).toString("hex");
  const contextText = contextConsumables().toString("utf8");
  const trashText = contextText.split("\n").filter((l) => !l.includes("ENCOUNTER_START") && !l.includes("ENCOUNTER_END")).join("\n");
  for (const i of [0, 1, 2]) {
    await putPull(raid, i + 1, Buffer.from(shiftLogTimes(contextText, i * 10), "utf8"));
  }
  const list = await (await fetch(`${server.base}/api/raids/${raid}`)).json();
  const starts = list.pulls.map((p) => p.startMs).sort((a, b) => a - b);
  const step = starts[1] - starts[0];
  const trashStarts = [
    Math.round((starts[0] + starts[1]) / 2),
    Math.round((starts[1] + starts[2]) / 2),
    starts[2] + Math.round(step / 2),
  ];
  for (let i = 0; i < 3; i++) {
    await putTrash(raid, i + 1, Buffer.from(shiftLogTimes(trashText, (i + 1) * 10 - 5), "utf8"), trashStarts[i], trashStarts[i] + 300000);
  }

  const deathRows = () => cdp.evaluate(`Array.from(document.querySelectorAll("#deathlog-body tbody tr")).map(function (tr) {
    return {
      time: tr.children[0].textContent,
      encounter: tr.querySelector(".death-encounter").textContent
    };
  })`);
  const waitDeathRows = async (count) => {
    await cdp.waitFor(`document.querySelectorAll("#deathlog-body tbody tr").length === ${count}`, { timeout: 20000 });
    await sleep(100);
    return deathRows();
  };
  const switchScope = async (scope, progress) => {
    await cdp.evaluate(`document.querySelector("#overview-scope button[data-overview-scope=${scope}]").click(); true`);
    await cdp.waitFor(`document.getElementById("overview-progress").textContent === ${JSON.stringify(progress)}`, { timeout: 30000 });
  };

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await openReport(raid);
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 3 pulls loaded"', { timeout: 30000 });
  await cdp.evaluate('document.querySelector("#tab-btn-deathlog").click(); true');
  await cdp.waitFor('document.getElementById("tab-deathlog").hidden === false', { timeout: 10000 });
  const bossRows = await waitDeathRows(3);
  assert.deepEqual(bossRows.map((r) => r.encounter), [
    "The Ashen Warden - Kill (pull 1)",
    "The Ashen Warden - Kill (pull 2)",
    "The Ashen Warden - Kill (pull 3)",
  ]);

  await switchScope("trash", "All 3 stretches loaded");
  const trashRows = await waitDeathRows(3);
  assert.deepEqual(trashRows, [
    { time: "20:10:55", encounter: "Trash 1" },
    { time: "20:20:55", encounter: "Trash 2" },
    { time: "20:30:55", encounter: "Trash 3" },
  ]);

  await switchScope("all", "All 6 loaded");
  const allRows = await waitDeathRows(6);
  assert.deepEqual(allRows, [
    { time: "20:05:55", encounter: "The Ashen Warden - Kill (pull 1)" },
    { time: "20:10:55", encounter: "Trash 1" },
    { time: "20:15:55", encounter: "The Ashen Warden - Kill (pull 2)" },
    { time: "20:20:55", encounter: "Trash 2" },
    { time: "20:25:55", encounter: "The Ashen Warden - Kill (pull 3)" },
    { time: "20:30:55", encounter: "Trash 3" },
  ]);
  await cdp.evaluate('document.querySelector("#tab-btn-consumes").click(); true');
  await cdp.waitFor('!!document.querySelector("#consumables-body .cons-item-times")', { timeout: 15000 });
  const consumeTimes = await cdp.evaluate(`(function () {
    var rows = Array.from(document.querySelectorAll("#consumables-body .cons-item-row"));
    var row = rows.find(function (r) { return r.querySelector(".cons-item-name").textContent === "Major Mana Potion"; });
    return row ? row.querySelector(".cons-item-times").textContent : "";
  })()`);
  const consumeOrder = [];
  for (const m of consumeTimes.matchAll(/[PT]\d+/g)) {
    if (consumeOrder[consumeOrder.length - 1] !== m[0]) consumeOrder.push(m[0]);
  }
  assert.deepEqual(consumeOrder, ["P1", "T1", "P2", "T2", "P3", "T3"], consumeTimes);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
  assert.deepEqual(exceptions, []);
});
