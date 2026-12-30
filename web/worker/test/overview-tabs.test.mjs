// Run overview tabs: view-specific tab sets, shared whole-run views, URL
// hashes/history (including old All Combat links), loading/loot ordering,
// live updates, keyboard/ARIA and 390px layout.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, testdataDir, summaryHeadersFor } from "./server.mjs";

const hasChromium = chromiumAvailable();
const context = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));
const acl = fs.readFileSync(path.join(testdataDir, "acl_fenrus_pull.txt"));
const sfk = fs.readFileSync(path.join(testdataDir, "sfk_boss_tail.txt"));
const EDIT_KEY = "0123456789abcdef0123456789abcdef";
let ipCounter = 1;
function nextIp() { return `198.51.100.${(ipCounter++ % 230) + 1}`; }

let server;
let browser;
let cdp;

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

async function putPull(raidId, n, body) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers: summaryHeadersFor(body, EDIT_KEY),
    body: zlib.gzipSync(body),
  });
  assert.equal(res.status, 201, `upload pull ${n}: ${await res.text()}`);
}

function item(over) {
  return {
    id: 100,
    name: "Test Item",
    quality: 3,
    rollAt: 1700000000000,
    rollId: null,
    source: null,
    pull: 1,
    winner: "Alice",
    players: [
      { name: "Alice", class: "mage", choice: "need", roll: 91 },
      { name: "Bob", class: "warrior", choice: "greed", roll: 42 },
    ],
    ...over,
  };
}

async function putLoot(raidId, items) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/loot`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Edit-Key": EDIT_KEY, "CF-Connecting-IP": nextIp() },
    body: JSON.stringify({ v: 1, items }),
  });
  assert.equal(res.status, 200, `put loot: ${await res.text()}`);
}

async function seedRaid(tag, opts = {}) {
  const raid = rid(tag);
  await putPull(raid, 1, richContext());
  await putPull(raid, 2, opts.wipe ? wipeFenrus() : acl);
  await putPull(raid, 3, sfk);
  if (opts.loot) {
    await putLoot(raid, [
      item({ id: 301, name: "First Boss Drop", quality: 3, rollAt: 1000, pull: 1 }),
      item({ id: 302, name: "Second Boss Drop", quality: 4, rollAt: 2000, pull: 2 }),
      item({ id: 303, name: "Trash Ring", quality: 2, rollAt: 3000, pull: null }),
    ]);
  }
  return raid;
}

async function openRaid(raid, hash = "") {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raid}${hash}` });
  await cdp.waitFor(
    "document.readyState === 'complete' && !!document.getElementById('status') && document.getElementById('status').textContent.indexOf('Loading') === -1",
    { timeout: 15000, label: "report loaded" },
  );
}

async function waitAllLoaded(count = 3) {
  const text = `All ${count} ${count === 1 ? "pull" : "pulls"} loaded`;
  await cdp.waitFor(`document.getElementById("overview-progress").textContent === ${JSON.stringify(text)}`, { timeout: 20000, label: "all pulls loaded" });
}

async function visibleTabs() {
  return cdp.evaluate(`Array.from(document.querySelectorAll("#pull-tabs button[data-tab]")).filter(function (b) { return !b.hidden; }).map(function (b) { return b.textContent; })`);
}

async function clickTab(tab) {
  await cdp.evaluate(`document.querySelector('#pull-tabs button[data-tab="${tab}"]').click(); true`);
  await sleep(60);
}

async function clickView(view) {
  if (view === "overview") {
    await cdp.evaluate('document.getElementById("overview-button").click(); true');
  } else {
    await cdp.evaluate(`document.querySelector('#pulls button[data-view="${view}"]').click(); true`);
  }
  await sleep(80);
}

before(async () => {
  if (!hasChromium) return;
  server = await startWorker();
  browser = await launchChromium();
  cdp = browser.cdp;
});

after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
});

test("overview tabs reuse whole-run views, view tab sets, defaults and ALL LOOT", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  const raid = await seedRaid("d1", { loot: true });
  await openRaid(raid);
  await waitAllLoaded(3);

  assert.equal(await cdp.evaluate("location.hash"), "#overview");
  assert.deepEqual(await visibleTabs(), ["Summary", "Loot", "Consumes", "Gear", "Deaths", "Utility"]);
  assert.equal(await cdp.evaluate('document.querySelector("#tab-btn-summary").getAttribute("aria-selected")'), "true");
  assert.equal(await cdp.evaluate('document.getElementById("tab-summary").hidden'), false);
  assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /Raid overview/);
  assert.ok(await cdp.evaluate('!!document.querySelector("#overview-timeline-chart svg")'));
  assert.ok(await cdp.evaluate('!!document.querySelector("#overview-pulls table")'));
  assert.ok(await cdp.evaluate('!!document.querySelector("#overview-damage .meter-row")'));

  // Consumes tab on overview matches All Kills (same three kill pulls) and
  // uses the same shared panel element.
  await clickTab("consumes");
  assert.equal(await cdp.evaluate("location.hash"), "#overview/consumes");
  await cdp.waitFor('!!document.querySelector("#consumables-body .cons-view-tab")');
  assert.equal(await cdp.evaluate('document.getElementById("tab-consumes").hidden'), false);
  assert.equal(await cdp.evaluate('document.getElementById("tab-summary").hidden'), true);
  assert.equal(await cdp.evaluate('document.getElementById("summary").hidden'), true);
  const overviewConsumes = await cdp.evaluate('document.getElementById("consumables-body").innerText');
  assert.match(overviewConsumes, /Restore Mana|uses/i);
  const consumesNodeId = await cdp.evaluate(`(function () { var n = document.getElementById("tab-consumes"); n.__sharedMarker = 7; return true; })()`);
  assert.equal(consumesNodeId, true);
  await clickView("kills");
  assert.equal(await cdp.evaluate("location.hash"), "#kills/consumes");
  assert.equal(await cdp.evaluate('document.getElementById("tab-consumes").__sharedMarker'), 7);
  assert.equal(await cdp.evaluate('document.getElementById("consumables-body").innerText'), overviewConsumes);
  assert.deepEqual(await visibleTabs(), ["Damage & Healing", "Utility", "Death Log", "Timeline", "Consumes", "Events"]);

  // Deaths / Death Log uses the same shared panel and whole-run data.
  await clickTab("deathlog");
  assert.equal(await cdp.evaluate("location.hash"), "#kills/deathlog");
  await cdp.waitFor('document.querySelectorAll("#deathlog-body .deathlog-row").length > 0');
  const killsDeaths = await cdp.evaluate('document.getElementById("deathlog-body").innerText');
  const deathMarker = await cdp.evaluate('(function () { document.getElementById("tab-deathlog").__sharedMarker = 9; return true; })()');
  assert.equal(deathMarker, true);
  await clickView("overview");
  assert.equal(await cdp.evaluate("location.hash"), "#overview/deathlog");
  assert.equal(await cdp.evaluate('document.getElementById("tab-deathlog").__sharedMarker'), 9);
  assert.equal(await cdp.evaluate('document.getElementById("deathlog-body").innerText'), killsDeaths);
  assert.equal(await cdp.evaluate('document.querySelector("#tab-btn-deathlog").textContent'), "Deaths");

  // Utility is shared too, and All Combat drops it and defaults to meters.
  await clickTab("utility");
  assert.equal(await cdp.evaluate("location.hash"), "#overview/utility");
  await cdp.waitFor('document.getElementById("utility-body").innerText.length > 0');
  const overviewUtility = await cdp.evaluate('document.getElementById("utility-body").innerText');
  await clickView("kills");
  assert.equal(await cdp.evaluate("location.hash"), "#kills/utility");
  assert.equal(await cdp.evaluate('document.getElementById("utility-body").innerText'), overviewUtility);
  await clickView("all");
  assert.equal(await cdp.evaluate("location.hash"), "#all");
  assert.deepEqual(await visibleTabs(), ["Damage & Healing", "Timeline", "Events"]);
  assert.equal(await cdp.evaluate('document.querySelector("#tab-btn-meters").getAttribute("aria-selected")'), "true");
  assert.equal(await cdp.evaluate('document.getElementById("tab-loot").hidden'), true);
  assert.equal(await cdp.evaluate('document.getElementById("tab-utility").hidden'), true);
  assert.equal(await cdp.evaluate('document.getElementById("tab-consumes").hidden'), true);
  assert.equal(await cdp.evaluate('document.getElementById("tab-deathlog").hidden'), true);

  // Single boss pages keep every tab including Loot; ALL LOOT opens overview Loot.
  await clickView("all");
  await cdp.evaluate('document.getElementById("overview-button").click(); true');
  await sleep(80);
  await cdp.evaluate('document.querySelector(\'.rail-pull[data-pull="2"]\').click(); true');
  await cdp.waitFor('location.hash === "#pull=2" && !!document.querySelector("#summary .fight-title")');
  assert.deepEqual(await visibleTabs(), ["Damage & Healing", "Utility", "Death Log", "Timeline", "Consumes", "Gear", "Loot", "Events"]);
  await clickTab("loot");
  assert.equal(await cdp.evaluate("location.hash"), "#pull=2/loot");
  await cdp.waitFor('document.getElementById("loot-body").innerText.includes("Second Boss Drop")');
  const bossLoot = await cdp.evaluate('document.getElementById("loot-body").innerText');
  assert.ok(!bossLoot.includes("First Boss Drop"));
  await cdp.evaluate('Array.from(document.querySelectorAll("#loot-body button")).find(function (b) { return b.textContent === "ALL LOOT"; }).click(); true');
  await cdp.waitFor('location.hash === "#overview/loot" && document.getElementById("loot-body").innerText.includes("First Boss Drop")');
  assert.equal(await cdp.evaluate('document.getElementById("tab-loot").hidden'), false);
  assert.equal(await cdp.evaluate('document.querySelector("#tab-btn-loot").getAttribute("aria-selected")'), "true");
  const allLoot = await cdp.evaluate('document.getElementById("loot-body").innerText');
  assert.ok(allLoot.includes("First Boss Drop") && allLoot.includes("Second Boss Drop") && allLoot.includes("Trash Ring"));

  // Overview Summary <-> boss Damage & Healing are each other's default.
  await clickTab("summary");
  assert.equal(await cdp.evaluate("location.hash"), "#overview");
  await cdp.evaluate('document.querySelector(\'.rail-pull[data-pull="1"]\').click(); true');
  await cdp.waitFor('location.hash === "#pull=1" && !!document.querySelector("#summary .fight-title")');
  assert.equal(await cdp.evaluate('document.querySelector("#tab-btn-meters").getAttribute("aria-selected")'), "true");
  await clickView("overview");
  assert.equal(await cdp.evaluate("location.hash"), "#overview");
  assert.equal(await cdp.evaluate('document.querySelector("#tab-btn-summary").getAttribute("aria-selected")'), "true");

  // A wipe-only raid gets the same All Kills/All Wipes tab set, still without Loot.
  const wipeRaid = rid("d2");
  await putPull(wipeRaid, 1, wipeFenrus());
  await putLoot(wipeRaid, [item({ id: 350, name: "Wipe Loot", pull: 1 })]);
  await openRaid(wipeRaid, "#wipes");
  await cdp.waitFor('document.getElementById("summary").textContent.includes("ALL WIPES")');
  assert.deepEqual(await visibleTabs(), ["Damage & Healing", "Utility", "Death Log", "Timeline", "Consumes", "Events"]);
  assert.equal(await cdp.evaluate('document.getElementById("tab-btn-loot").hidden'), true);

  // Overview hides Loot when the report has no loot, even for a deep link.
  const noLootRaid = rid("d7");
  await putPull(noLootRaid, 1, richContext());
  await openRaid(noLootRaid, "#overview/loot");
  await waitAllLoaded(1);
  assert.deepEqual(await visibleTabs(), ["Summary", "Consumes", "Gear", "Deaths", "Utility"]);
  assert.equal(await cdp.evaluate("location.hash"), "#overview");
  assert.equal(await cdp.evaluate('document.querySelector("#tab-btn-summary").getAttribute("aria-selected")'), "true");
});

test("tab hashes, direct links, old All Combat links and back/forward", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  const raid = await seedRaid("d3", { loot: true });

  const openAndCheck = async (hash, expectedHash, tab, viewCheck) => {
    await openRaid(raid, hash);
    await cdp.waitFor(`document.querySelector("#pull-tabs button[data-tab=\\"${tab}\\"]").getAttribute("aria-selected") === "true"`);
    await sleep(100);
    assert.equal(await cdp.evaluate("location.hash"), expectedHash, `hash for ${hash}`);
    assert.equal(await cdp.evaluate(`document.getElementById("tab-${tab}").hidden`), false, `panel for ${hash}`);
    if (viewCheck) assert.equal(await cdp.evaluate(viewCheck), true, `view for ${hash}`);
  };

  await openAndCheck("#overview/consumes", "#overview/consumes", "consumes", 'location.hash === "#overview/consumes" && document.getElementById("tab-summary").hidden');
  await openAndCheck("#overview/deaths", "#overview/deathlog", "deathlog", '!document.getElementById("tab-deathlog").hidden');
  await openAndCheck("#pull=2/loot", "#pull=2/loot", "loot", 'document.getElementById("summary").textContent.includes("Fenrus")');
  await openAndCheck("#pull=2", "#pull=2", "meters", 'document.getElementById("summary").textContent.includes("Fenrus")');
  await openAndCheck("#overview", "#overview", "summary", 'document.getElementById("summary").textContent.includes("Raid overview")');
  await openAndCheck("#kills", "#kills", "meters", 'document.getElementById("summary").textContent.includes("ALL KILLS")');
  await openAndCheck("#all", "#all", "meters", 'document.getElementById("summary").textContent.includes("ALL COMBAT")');
  await openAndCheck("#all/timeline", "#all/timeline", "timeline", 'document.getElementById("summary").textContent.includes("ALL COMBAT")');

  // Old All Combat links to pages that moved open the matching overview tab.
  await openAndCheck("#all/utility", "#overview/utility", "utility", 'document.getElementById("summary").hidden && document.getElementById("tab-summary").hidden');
  await openAndCheck("#all/consumes", "#overview/consumes", "consumes", 'document.getElementById("summary").hidden');
  await openAndCheck("#all/deathlog", "#overview/deathlog", "deathlog", 'document.getElementById("summary").hidden');
  await openAndCheck("#all/deaths", "#overview/deathlog", "deathlog", 'document.getElementById("summary").hidden');
  await openAndCheck("#all/loot", "#overview/loot", "loot", 'document.getElementById("summary").hidden && document.getElementById("loot-body").innerText.includes("First Boss Drop")');

  // Direct shared link opens the selected tab once pulls are loaded.
  await openRaid(raid, "#kills/timeline");
  await cdp.waitFor('document.querySelector("#tab-btn-timeline").getAttribute("aria-selected") === "true" && document.getElementById("tab-timeline").hidden === false');

  // Tab clicks push history entries; back and forward restore both tab and view.
  await openRaid(raid);
  await waitAllLoaded(3);
  await clickTab("loot");
  await clickTab("consumes");
  await clickTab("deathlog");
  assert.equal(await cdp.evaluate("location.hash"), "#overview/deathlog");
  await cdp.evaluate("history.back(); true");
  await cdp.waitFor('location.hash === "#overview/consumes" && document.querySelector("#tab-btn-consumes").getAttribute("aria-selected") === "true"');
  await cdp.evaluate("history.back(); true");
  await cdp.waitFor('location.hash === "#overview/loot" && document.querySelector("#tab-btn-loot").getAttribute("aria-selected") === "true"');
  await cdp.evaluate("history.forward(); true");
  await cdp.waitFor('location.hash === "#overview/consumes" && document.querySelector("#tab-btn-consumes").getAttribute("aria-selected") === "true"');
  await clickView("kills");
  assert.equal(await cdp.evaluate("location.hash"), "#kills/consumes");
  await cdp.evaluate("history.back(); true");
  await cdp.waitFor('location.hash === "#overview/consumes" && document.getElementById("summary").hidden');
  await cdp.evaluate('document.querySelector(\'.rail-pull[data-pull="1"]\').click(); true');
  await cdp.waitFor('location.hash === "#pull=1/consumes"');
  assert.equal(await cdp.evaluate('document.querySelector("#tab-btn-consumes").getAttribute("aria-selected")'), "true");
});

test("whole-run overview tabs wait for every fight, without duplicate parses; loot and Summary do not wait", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  const raid = await seedRaid("d4", { loot: true });
  const requests = [];
  const held = [];
  const onPaused = (params) => {
    let isMain = false;
    try {
      const u = new URL(params.request.url);
      isMain = params.request.method === "GET" && /^\/api\/raids\/[0-9a-f]{32}\/pulls\/\d+\/raw$/.test(u.pathname);
    } catch { /* ignore */ }
    if (!isMain) {
      cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
      return;
    }
    const pull = Number(/\/pulls\/(\d+)\/raw$/.exec(new URL(params.request.url).pathname)[1]);
    requests.push(pull);
    if (pull === 1) { held.push(params.requestId); return; }
    cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
  };
  await cdp.on("Fetch.requestPaused", onPaused);
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/raids/*/pulls/*/raw" }] }).catch(() => {});
  try {
    await openRaid(raid, "#overview/loot");
    await cdp.waitFor('document.getElementById("loot-body").innerText.includes("First Boss Drop")', { timeout: 15000 });
    await cdp.waitFor('document.getElementById("overview-progress").textContent === "Loaded 2 of 3 · loading"', { timeout: 20000 });
    await cdp.waitFor("document.getElementById('tab-loot').hidden === false");
    assert.equal(await cdp.evaluate('document.querySelector("#tab-btn-loot").getAttribute("aria-selected")'), "true");
    assert.equal(requests.length, 3, "loading overview Loot must not add parses");
    assert.equal(held.length, 1);

    // A whole-run tab cannot show partial data while pull 1 is still loading.
    await clickTab("consumes");
    assert.equal(await cdp.evaluate("location.hash"), "#overview/consumes");
    const loading = await cdp.evaluate('document.getElementById("consumables-body").innerText');
    assert.match(loading, /Loading Consumes/);
    assert.match(loading, /Loaded 2 of 3 · loading/);
    assert.equal(await cdp.evaluate('!!document.querySelector("#consumables-body .cons-view-tab")'), false);
    assert.equal(requests.length, 3, "opening a tab must not trigger another parse");

    // Summary remains available immediately while pulls are still loading.
    await clickTab("summary");
    const summary = await cdp.evaluate('document.getElementById("summary").textContent');
    assert.match(summary, /Raid overview/);
    assert.equal(await cdp.evaluate('document.getElementById("overview-progress").textContent'), "Loaded 2 of 3 · loading");
    assert.equal(requests.length, 3);

    await clickTab("consumes");
    while (held.length) {
      const id = held.shift();
      await cdp.send("Fetch.continueRequest", { requestId: id });
    }
    await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 3 pulls loaded"', { timeout: 20000 });
    await cdp.waitFor('!!document.querySelector("#consumables-body .cons-view-tab")', { timeout: 15000 });
    assert.match(await cdp.evaluate('document.getElementById("consumables-body").innerText'), /Restore Mana|uses/i);
    assert.equal(requests.length, 3, "all views reuse the same main parses");
    assert.equal(await cdp.evaluate('document.querySelector("#tab-btn-consumes").getAttribute("aria-selected")'), "true");
  } finally {
    while (held.length) {
      const id = held.shift();
      await cdp.send("Fetch.continueRequest", { requestId: id }).catch(() => {});
    }
    await cdp.send("Fetch.disable").catch(() => {});
  }
});

test("live loot keeps the overview tab, scroll, open items and Consumes sub-view", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1100, height: 420, deviceScaleFactor: 1, mobile: false });
  const raid = await seedRaid("d5", { loot: true });
  await openRaid(raid, "#overview/consumes");
  await waitAllLoaded(3);
  await cdp.waitFor('!!document.querySelector("#consumables-body .cons-view-tab")');
  await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.textContent === "Player Breakdown"; }).click(); true');
  await cdp.waitFor('!!document.querySelector("#consumables-body .cons-breakdown-row")');
  await cdp.evaluate("window.scrollTo(0, 140); true");
  await sleep(50);
  const before = await cdp.evaluate(`({
    tab: document.querySelector("#tab-btn-consumes").getAttribute("aria-selected"),
    hash: location.hash,
    mode: Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.getAttribute("aria-pressed") === "true"; }).textContent,
    scroll: window.scrollY,
    body: document.getElementById("consumables-body").innerText
  })`);
  assert.ok(before.scroll > 0, "page should be scrolled for the live update check");

  // New loot arrives while reading Consumes: the Loot tab appears, nothing moves.
  await putLoot(raid, [
    item({ id: 301, name: "First Boss Drop", quality: 3, rollAt: 1000, pull: 1 }),
    item({ id: 302, name: "Second Boss Drop", quality: 4, rollAt: 2000, pull: 2 }),
    item({ id: 303, name: "Trash Ring", quality: 2, rollAt: 3000, pull: null }),
    item({ id: 304, name: "Late Overview Loot", quality: 4, rollAt: 4000, pull: 3 }),
  ]);
  await cdp.evaluate("window.dispatchEvent(new Event('focus')); true");
  await cdp.waitFor('document.getElementById("tab-btn-loot").hidden === false');
  await sleep(200);
  const afterConsumes = await cdp.evaluate(`({
    tab: document.querySelector("#tab-btn-consumes").getAttribute("aria-selected"),
    consumesVisible: !document.getElementById("tab-consumes").hidden,
    hash: location.hash,
    mode: Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.getAttribute("aria-pressed") === "true"; }).textContent,
    scroll: window.scrollY,
    body: document.getElementById("consumables-body").innerText
  })`);
  assert.equal(afterConsumes.tab, "true");
  assert.equal(afterConsumes.consumesVisible, true);
  assert.equal(afterConsumes.hash, before.hash);
  assert.equal(afterConsumes.mode, "Player Breakdown");
  assert.equal(afterConsumes.scroll, before.scroll);
  assert.equal(afterConsumes.body, before.body);

  // On Loot itself, a newer loot version keeps the expanded item open and the scroll position.
  await clickTab("loot");
  await cdp.waitFor('document.getElementById("loot-body").innerText.includes("Late Overview Loot")');
  await cdp.evaluate(`(function () {
    var btn = Array.from(document.querySelectorAll("#loot-body .loot-item")).find(function (b) { return b.textContent.indexOf("Late Overview Loot") !== -1; });
    btn.click();
    return true;
  })()`);
  await cdp.waitFor('!!document.querySelector("#loot-body .loot-detail:not([hidden])")');
  await cdp.evaluate("window.scrollTo(0, 180); true");
  await sleep(50);
  const lootBefore = await cdp.evaluate("({ scroll: window.scrollY, hash: location.hash, tab: document.querySelector('#tab-btn-loot').getAttribute('aria-selected') })");
  assert.ok(lootBefore.scroll > 0);
  await putLoot(raid, [
    item({ id: 301, name: "First Boss Drop", quality: 3, rollAt: 1000, pull: 1 }),
    item({ id: 302, name: "Second Boss Drop", quality: 4, rollAt: 2000, pull: 2 }),
    item({ id: 303, name: "Trash Ring", quality: 2, rollAt: 3000, pull: null }),
    item({ id: 304, name: "Late Overview Loot", quality: 4, rollAt: 4000, pull: 3 }),
    item({ id: 305, name: "Even Later Loot", quality: 3, rollAt: 5000, pull: 3 }),
  ]);
  await cdp.evaluate("window.dispatchEvent(new Event('focus')); true");
  await cdp.waitFor('document.getElementById("loot-body").innerText.includes("Even Later Loot")');
  await sleep(100);
  const lootAfter = await cdp.evaluate(`(function () {
    var open = document.querySelector('#loot-body .loot-item[aria-expanded="true"]');
    var detail = document.querySelector('#loot-body .loot-detail:not([hidden])');
    return {
      scroll: window.scrollY,
      hash: location.hash,
      tab: document.querySelector("#tab-btn-loot").getAttribute("aria-selected"),
      openText: open ? open.textContent : "",
      detail: !!detail
    };
  })()`);
  assert.equal(lootAfter.hash, "#overview/loot");
  assert.equal(lootAfter.tab, "true");
  assert.equal(lootAfter.scroll, lootBefore.scroll);
  assert.ok(lootAfter.openText.includes("Late Overview Loot"), lootAfter.openText);
  assert.equal(lootAfter.detail, true);
});

test("tab strip keyboard/ARIA and 390px overview and All Combat layout", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const raid = await seedRaid("d6", { loot: true });
  await openRaid(raid);
  await waitAllLoaded(3);

  const aria = await cdp.evaluate(`({
    role: document.getElementById("pull-tabs").getAttribute("role"),
    label: document.getElementById("pull-tabs").getAttribute("aria-label"),
    tabs: Array.from(document.querySelectorAll("#pull-tabs button[data-tab]")).filter(function (b) { return !b.hidden; }).map(function (b) {
      return { role: b.getAttribute("role"), controls: b.getAttribute("aria-controls"), selected: b.getAttribute("aria-selected"), tabIndex: b.tabIndex };
    }),
    panels: Array.from(document.querySelectorAll("#pull-tabs button[data-tab]")).filter(function (b) { return !b.hidden; }).map(function (b) {
      var p = document.getElementById(b.getAttribute("aria-controls"));
      return { exists: !!p, role: p && p.getAttribute("role"), labelledby: p && p.getAttribute("aria-labelledby"), hidden: p && p.hidden };
    })
  })`);
  assert.equal(aria.role, "tablist");
  assert.ok(aria.label);
  assert.ok(aria.tabs.every((x) => x.role === "tab"));
  assert.ok(aria.tabs.every((x) => x.controls && aria.panels[aria.tabs.indexOf(x)].exists));
  assert.ok(aria.panels.every((p) => p.role === "tabpanel" && p.labelledby));
  assert.equal(aria.tabs[0].selected, "true");
  assert.equal(aria.tabs[0].tabIndex, 0);
  assert.ok(aria.tabs.slice(1).every((x) => x.selected === "false" && x.tabIndex === -1));

  await cdp.evaluate('document.querySelector("#tab-btn-summary").focus(); true');
  const press = async (key, code) => {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: key === "ArrowRight" ? 39 : key === "ArrowLeft" ? 37 : key === "Home" ? 36 : 35, nativeVirtualKeyCode: key === "ArrowRight" ? 39 : key === "ArrowLeft" ? 37 : key === "Home" ? 36 : 35 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: key === "ArrowRight" ? 39 : key === "ArrowLeft" ? 37 : key === "Home" ? 36 : 35, nativeVirtualKeyCode: key === "ArrowRight" ? 39 : key === "ArrowLeft" ? 37 : key === "Home" ? 36 : 35 });
    await sleep(100);
  };
  await press("ArrowRight", "ArrowRight");
  await cdp.waitFor('document.activeElement.getAttribute("data-tab") === "loot" && document.querySelector("#tab-btn-loot").getAttribute("aria-selected") === "true"');
  await press("ArrowRight", "ArrowRight");
  await cdp.waitFor('location.hash === "#overview/consumes" && document.activeElement.getAttribute("data-tab") === "consumes"');
  await press("End", "End");
  await cdp.waitFor('location.hash === "#overview/utility" && document.activeElement.getAttribute("data-tab") === "utility"');
  await press("Home", "Home");
  await cdp.waitFor('location.hash === "#overview" && document.activeElement.getAttribute("data-tab") === "summary"');
  await press("ArrowLeft", "ArrowLeft");
  await cdp.waitFor('location.hash === "#overview/utility" && document.activeElement.getAttribute("data-tab") === "utility"');

  // 390px: no sideways scrolling and every tab can be reached on every view.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await openRaid(raid, "#overview");
  await waitAllLoaded(3);
  const check = async (label) => {
    const layout = await cdp.evaluate(`({
      docScroll: document.documentElement.scrollWidth,
      docClient: document.documentElement.clientWidth,
      innerWidth: window.innerWidth,
      tabs: Array.from(document.querySelectorAll("#pull-tabs button[data-tab]")).filter(function (b) { return !b.hidden; }).map(function (b) {
        var r = b.getBoundingClientRect();
        return { tab: b.getAttribute("data-tab"), left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height };
      })
    })`);
    assert.ok(layout.docScroll <= layout.docClient + 1, `${label}: page overflows ${layout.docScroll} > ${layout.docClient}`);
    assert.ok(layout.tabs.length > 0, `${label}: no tabs`);
    for (const tab of layout.tabs) {
      assert.ok(tab.w > 0 && tab.h > 0, `${label}: tab ${tab.tab} has no box`);
      assert.ok(tab.left >= -1 && tab.right <= layout.innerWidth + 1, `${label}: tab ${tab.tab} outside viewport (${tab.left}..${tab.right})`);
    }
  };
  for (const tab of ["summary", "loot", "consumes", "deathlog", "utility"]) {
    await clickTab(tab);
    await sleep(tab === "consumes" || tab === "deathlog" ? 500 : 200);
    assert.equal(await cdp.evaluate(`document.getElementById("tab-${tab}").hidden`), false, `phone panel ${tab}`);
    await check(`phone overview ${tab}`);
  }
  await clickView("all");
  await sleep(300);
  await check("phone all combat");
  await clickTab("timeline");
  await sleep(600);
  await check("phone all combat timeline");
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});
