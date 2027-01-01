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

test("old report has no scope switch; trash in Bosses mode is lazy and keeps every Bosses number", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const { raid, trashStartMs, trashEndMs } = await seedRaid();
  proxy.counts.length = 0;
  await openReport(raid);
  await waitBossesLoaded();
  assert.equal(await cdp.evaluate('document.getElementById("overview-scope-row").hidden'), true, "old report hides the switch");
  assert.equal(await cdp.evaluate('document.querySelectorAll("#pulls .rail-trash").length'), 0);
  const before = await captureBossSnapshots();
  assert.deepEqual(exceptions, []);

  await putTrash(raid, 1, trashRaw, trashStartMs, trashEndMs);
  proxy.counts.length = 0;
  await openReport(raid);
  await waitBossesLoaded();
  await cdp.waitFor('document.querySelectorAll("#pulls .rail-pull").length === 3', { timeout: 10000 });
  await cdp.waitFor('document.getElementById("overview-pulls").textContent.includes("Fenrus the Devourer")', { timeout: 10000 });
  await sleep(400);

  assert.equal(proxy.counts.some((u) => u.includes("/trash/")), false, "Bosses mode downloads no trash: " + proxy.counts.join(" "));
  assert.deepEqual(await cdp.evaluate("window.CslParser.cache.entries().then(function (e) { return e.map(function (x) { return x.pull; }); })").then((x) => x), [1, 2]);
  assert.equal(await cdp.evaluate('document.getElementById("overview-scope-row").hidden'), false);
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
  assert.match(await cdp.evaluate('document.querySelector("#pulls .rail-trash").textContent'), /Trash.*5:00|Trash\s*5:00/);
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

test("overview Bosses/Trash/All switch is lazy, persisted in the URL and drives every overview tab", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const { raid, trashStartMs, trashEndMs } = await seedRaid();
  await putTrash(raid, 1, trashRaw, trashStartMs, trashEndMs);
  proxy.counts.length = 0;
  await openReport(raid);
  await waitBossesLoaded();
  await sleep(300);
  assert.equal(proxy.counts.some((u) => u.includes("/trash/")), false, "bosses mode never fetches trash");

  await cdp.evaluate('document.querySelector("#overview-scope button[data-overview-scope=trash]").click(); true');
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 stretch loaded"', { timeout: 20000 });
  assert.ok(proxy.counts.some((u) => u.includes("/trash/1/raw")), "trash fetched when needed");
  assert.equal(new URL(await cdp.evaluate("location.href")).searchParams.get("scope"), "trash");
  const trashTable = await cdp.evaluate('document.getElementById("overview-pulls").textContent');
  assert.match(trashTable, /T1Trash/);
  assert.ok(!trashTable.includes("Fenrus"), trashTable);
  assert.match(await cdp.evaluate('document.getElementById("overview-damage-sub").textContent'), /364,670 total · 6,409\.0 DPS/);
  assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /Fighting time excludes gaps over 15s without combat/);
  assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /56s/);
  // Deaths tab in Trash scope.
  await cdp.evaluate('document.querySelector("#tab-btn-deathlog").click(); true');
  await cdp.waitFor('document.getElementById("deathlog-body").textContent.includes("1 death across 1 encounter")', { timeout: 10000 });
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
  assert.ok(allTable.indexOf("The Ashen Warden") < allTable.indexOf("Trash") && allTable.indexOf("Trash") < allTable.indexOf("Fenrus the Devourer"), allTable);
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
  assert.deepEqual(exceptions, []);
});
