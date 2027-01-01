// Live pull arrival on whole-run views: keep completed content with a small
// adding/missing note, then update in place while preserving scroll, open
// items, Consumes sub-view and keyboard focus. Covers overview and group views.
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
const nextIp = () => `198.51.100.${(ipCounter++ % 200) + 20}`;
const pad = (n, l = 2) => String(n).padStart(l, "0");
function stamp(baseMin, sec) {
  const total = 20 * 3600 + baseMin * 60 + sec;
  const whole = Math.floor(total);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const ms = Math.round((total - whole) * 1000);
  return `11/21/2026 ${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms, 3)}-5`;
}
const G1 = "Player-4000-00000001";
const G2 = "Player-4000-00000002";
function swing(baseMin, t, guid, name, boss, bossGuid) {
  return `${stamp(baseMin, t)}  SWING_DAMAGE,${guid},"${name}",0x511,0x80000000,${bossGuid},"${boss}",0xa48,0x80,${guid},0000000000000000,120000,150000,100,0,9800,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,639,5000,600,-1,1,0,0,0,nil,nil,nil`;
}
function makeLiveLog({
  boss, kill = true, baseMin = 0, actorName = "Tester",
  itemId = 17528, itemName = "Mighty Rage Potion",
  buffName = "Garr's Blessing", deathName = "Garr Victim",
}) {
  const bossGuid = "Creature-0-4000-409-12345-9999-00000001";
  const duration = 30;
  const lines = [
    `${stamp(baseMin, 0)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18`,
    `${stamp(baseMin, 0)}  ZONE_CHANGE,409,"Molten Core",1`,
    `${stamp(baseMin, 0)}  ENCOUNTER_START,9999,"${boss}",3,10,409`,
    swing(baseMin, 1, G1, actorName, boss, bossGuid),
    swing(baseMin, 1, G2, deathName, boss, bossGuid),
    `${stamp(baseMin, 2)}  SPELL_CAST_SUCCESS,${G1},"${actorName}",0x512,0x80000000,0000000000000000,"nil",0x80000000,0x80000000,${itemId},"${itemName}",0x1,${G1},0000000000000000,1500,1500,430,26,792,0,0,0,3,100,100,0,-31.44,1862.78`,
    `${stamp(baseMin, 4)}  SPELL_AURA_APPLIED,${G1},"${actorName}",0x511,0x80000000,${G1},"${actorName}",0x511,0x80000000,98001,"${buffName}",0x2,BUFF`,
    `${stamp(baseMin, 6)}  SPELL_DISPEL,${G1},"${actorName}",0x514,0x80000000,${G2},"${deathName}",0x511,0x80000000,527,"Purify",0x2,371995,"Garr's Curse",0x8,DEBUFF`,
    swing(baseMin, 9, G1, actorName, boss, bossGuid),
    `${stamp(baseMin, 14)}  UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,${G2},"${deathName}",0x511,0x80000000,0`,
    `${stamp(baseMin, 18)}  SPELL_AURA_REMOVED,${G1},"${actorName}",0x511,0x80000000,${G1},"${actorName}",0x511,0x80000000,98001,"${buffName}",0x2,BUFF`,
    swing(baseMin, 20, G1, actorName, boss, bossGuid),
    swing(baseMin, 29, G1, actorName, boss, bossGuid),
    `${stamp(baseMin, duration)}  ENCOUNTER_END,9999,"${boss}",3,10,${kill ? 1 : 0},${duration * 1000}`,
  ];
  return Buffer.from(lines.join("\n") + "\n", "utf8");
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
function wipeFenrus() {
  const text = acl.toString("utf8").replace(
    'ENCOUNTER_END,2753,"Fenrus the Devourer",1,5,1,20298',
    'ENCOUNTER_END,2753,"Fenrus the Devourer",1,5,0,20298',
  );
  assert.notEqual(text, acl.toString("utf8"));
  return Buffer.from(text, "utf8");
}

let server;
let browser;
let cdp;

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

async function putPull(raid, n, raw) {
  const res = await fetch(`${server.base}/api/raids/${raid}/pulls/${n}`, {
    method: "PUT",
    headers: { ...summaryHeadersFor(raw, EDIT_KEY), "CF-Connecting-IP": nextIp() },
    body: zlib.gzipSync(raw),
  });
  assert.equal(res.status, 201, `put pull ${n}: ${await res.text()}`);
}
async function openRaid(raid, hash) {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raid}${hash}` });
  await cdp.waitFor("document.readyState === 'complete' && !!document.getElementById('status') && document.getElementById('status').textContent.indexOf('Loading') === -1", { timeout: 15000 });
}
async function waitOverviewLoaded(count) {
  const text = `All ${count} ${count === 1 ? "pull" : "pulls"} loaded`;
  await cdp.waitFor(`document.getElementById("overview-progress").textContent === ${JSON.stringify(text)}`, { timeout: 20000 });
}
async function triggerRefresh() {
  await cdp.evaluate("window.dispatchEvent(new Event('focus')); true");
}
async function installRawControl() {
  const state = { hold: new Set(), fail: new Map(), held: [], seen: [] };
  const off = cdp.on("Fetch.requestPaused", (params) => {
    let pull = null;
    try {
      const u = new URL(params.request.url);
      if (params.request.method === "GET" && u.search === "" && /^\/api\/raids\/[0-9a-f]{32}\/pulls\/\d+\/raw$/.test(u.pathname)) {
        pull = Number(/\/pulls\/(\d+)\/raw$/.exec(u.pathname)[1]);
      }
    } catch { pull = null; }
    if (pull === null) {
      cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
      return;
    }
    state.seen.push(pull);
    if (state.fail.has(pull)) {
      const code = state.fail.get(pull);
      cdp.send("Fetch.fulfillRequest", {
        requestId: params.requestId, responseCode: code,
        responseHeaders: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
        body: Buffer.from(JSON.stringify({ error: "injected parse failure" })).toString("base64"),
      }).catch(() => {});
      return;
    }
    if (state.hold.has(pull)) {
      state.held.push({ pull, requestId: params.requestId });
      return;
    }
    cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/raids/*/pulls/*/raw*" }] }).catch(() => {});
  return {
    state,
    async releaseAll() {
      const held = state.held.splice(0);
      for (const h of held) {
        state.hold.delete(h.pull);
        await cdp.send("Fetch.continueRequest", { requestId: h.requestId }).catch(() => {});
      }
    },
    async close() {
      const held = state.held.splice(0);
      for (const h of held) await cdp.send("Fetch.continueRequest", { requestId: h.requestId }).catch(() => {});
      off();
      await cdp.send("Fetch.disable").catch(() => {});
    },
  };
}
async function seedKills(tag) {
  const raid = crypto.randomBytes(16).toString("hex");
  await putPull(raid, 1, richContext());
  await putPull(raid, 2, acl);
  await putPull(raid, 3, sfk);
  return raid;
}
async function setScroll(y) {
  await cdp.evaluate(`window.scrollTo(0, ${y}); true`);
  await sleep(50);
  return cdp.evaluate("window.scrollY");
}
async function clickTab(tab) {
  await cdp.evaluate(`document.querySelector('#pull-tabs button[data-tab="${tab}"]').click(); true`);
  await sleep(100);
}

test("overview whole-run tabs keep complete content, state and focus while a live pull parses or fails", { timeout: 150000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 380, deviceScaleFactor: 1, mobile: false });
  const raid = await seedKills("live-overview");
  const ctl = await installRawControl();
  try {
    // Utility: slow parse keeps open buff details, scroll and keyboard focus.
    await openRaid(raid, "#overview/utility");
    await waitOverviewLoaded(3);
    await cdp.waitFor('!!document.querySelector("#utility-buffs details[data-buff-player]")');
    const player = await cdp.evaluate('document.querySelector("#utility-buffs details[data-buff-player]").getAttribute("data-buff-player")');
    await cdp.evaluate(`(function () {
      var d = Array.from(document.querySelectorAll('#utility-buffs details[data-buff-player]')).find(function (x) { return x.getAttribute('data-buff-player') === ${JSON.stringify(player)}; });
      if (!d.open) d.querySelector('summary').click();
      d.querySelector('summary').focus();
      return true;
    })()`);
    await cdp.waitFor(`(function () { var d = Array.from(document.querySelectorAll('#utility-buffs details[data-buff-player]')).find(function (x) { return x.getAttribute('data-buff-player') === ${JSON.stringify(player)}; }); return !!d && d.open; })()`);
    const utilScroll = await setScroll(120);
    assert.ok(utilScroll > 0, "utility page should scroll");
    const utilOld = await cdp.evaluate('document.getElementById("utility-body").innerText');
    assert.ok(!utilOld.includes("Garr's Blessing"));
    ctl.state.hold.add(4);
    await putPull(raid, 4, makeLiveLog({ boss: "Garr", kill: true, baseMin: 30, buffName: "Garr's Blessing", itemId: 17528, itemName: "Mighty Rage Potion", deathName: "Garr Victim" }));
    await triggerRefresh();
    await cdp.waitFor('document.getElementById("tab-live-note") && document.getElementById("tab-live-note").textContent.includes("adding Garr")');
    const utilHeld = await cdp.evaluate(`(function () {
      var d = Array.from(document.querySelectorAll('#utility-buffs details[data-buff-player]')).find(function (x) { return x.getAttribute('data-buff-player') === ${JSON.stringify(player)}; });
      return {
        hash: location.hash,
        tab: document.querySelector("#tab-btn-utility").getAttribute("aria-selected"),
        note: document.getElementById("tab-live-note").textContent,
        noteRole: document.getElementById("tab-live-note").getAttribute("role"),
        loading: document.getElementById("utility-body").innerText.includes("Loading Utility"),
        old: document.getElementById("utility-body").innerText.includes("Clearcasting") || document.getElementById("utility-body").innerText.includes("BUFF UPTIME"),
        newBuff: document.getElementById("utility-body").textContent.includes("Garr's Blessing"),
        open: !!d && d.open,
        focus: document.activeElement.getAttribute("data-buff-player"),
        scroll: window.scrollY
      };
    })()`);
    assert.equal(utilHeld.hash, "#overview/utility");
    assert.equal(utilHeld.tab, "true");
    assert.equal(utilHeld.noteRole, "status");
    assert.match(utilHeld.note, /adding Garr/);
    assert.equal(utilHeld.loading, false);
    assert.equal(utilHeld.old, true);
    assert.equal(utilHeld.newBuff, false);
    assert.equal(utilHeld.open, true);
    assert.equal(utilHeld.focus, player);
    assert.equal(utilHeld.scroll, utilScroll);
    await ctl.releaseAll();
    await cdp.waitFor('!document.getElementById("tab-live-note") && document.getElementById("utility-body").textContent.includes("Garr\'s Blessing")');
    await waitOverviewLoaded(4);
    const utilAfter = await cdp.evaluate(`(function () {
      var d = Array.from(document.querySelectorAll('#utility-buffs details[data-buff-player]')).find(function (x) { return x.getAttribute('data-buff-player') === ${JSON.stringify(player)}; });
      return { open: !!d && d.open, focus: document.activeElement.getAttribute("data-buff-player"), scroll: window.scrollY, tab: document.querySelector("#tab-btn-utility").getAttribute("aria-selected") };
    })()`);
    assert.equal(utilAfter.tab, "true");
    assert.equal(utilAfter.open, true);
    assert.equal(utilAfter.focus, player);
    assert.equal(utilAfter.scroll, utilScroll);

    // Consumes: slow parse keeps Player Breakdown, scroll and focus.
    await clickTab("consumes");
    await cdp.waitFor('!!document.querySelector("#consumables-body .cons-view-tab")');
    await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.textContent === "Player Breakdown"; }).click(); true');
    await cdp.waitFor('!!document.querySelector("#consumables-body .cons-breakdown-row")');
    await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.textContent === "Player Breakdown"; }).focus(); true');
    const consScroll = await setScroll(100);
    assert.ok(consScroll > 0, "consumes page should scroll");
    ctl.state.hold.add(5);
    await putPull(raid, 5, makeLiveLog({ boss: "Baron Geddon", kill: true, baseMin: 60, actorName: "Baron Tester", buffName: "Baron's Blessing", itemId: 17534, itemName: "Major Healing Potion", deathName: "Baron Victim" }));
    await triggerRefresh();
    await cdp.waitFor('document.getElementById("tab-live-note") && document.getElementById("tab-live-note").textContent.includes("adding Baron Geddon")');
    const consHeld = await cdp.evaluate(`({
      hash: location.hash,
      tab: document.querySelector("#tab-btn-consumes").getAttribute("aria-selected"),
      note: document.getElementById("tab-live-note").textContent,
      loading: document.getElementById("consumables-body").innerText.includes("Loading Consumes"),
      old: document.getElementById("consumables-body").innerText.includes("Thraxx"),
      newItem: document.getElementById("consumables-body").innerText.includes("Baron Tester"),
      mode: Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.getAttribute("aria-pressed") === "true"; }).textContent,
      focus: document.activeElement.getAttribute("data-view"),
      scroll: window.scrollY
    })`);
    assert.equal(consHeld.hash, "#overview/consumes");
    assert.equal(consHeld.tab, "true");
    assert.match(consHeld.note, /adding Baron Geddon/);
    assert.equal(consHeld.loading, false);
    assert.equal(consHeld.old, true);
    assert.equal(consHeld.newItem, false);
    assert.equal(consHeld.mode, "Player Breakdown");
    assert.equal(consHeld.focus, "breakdown");
    assert.equal(consHeld.scroll, consScroll);
    await ctl.releaseAll();
    await cdp.waitFor('!document.getElementById("tab-live-note") && document.getElementById("consumables-body").innerText.includes("Baron Tester")');
    await waitOverviewLoaded(5);
    const consAfter = await cdp.evaluate(`({
      mode: Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.getAttribute("aria-pressed") === "true"; }).textContent,
      focus: document.activeElement.getAttribute("data-view"),
      scroll: window.scrollY
    })`);
    assert.equal(consAfter.mode, "Player Breakdown");
    assert.equal(consAfter.focus, "breakdown");
    assert.equal(consAfter.scroll, consScroll);

    // Deaths: failed parse keeps expanded row/content and says which pull is missing.
    await clickTab("deathlog");
    await cdp.waitFor('document.querySelectorAll("#deathlog-body .deathlog-row").length > 0');
    await cdp.evaluate('document.querySelector("#deathlog-body .deathlog-row").click(); true');
    await cdp.waitFor('!!document.querySelector(".deathlog-window")');
    await cdp.evaluate('document.querySelector("#deathlog-body .filter-btn").focus(); true');
    const deathScroll = await setScroll(90);
    assert.ok(deathScroll > 0, "deaths page should scroll");
    const deathOld = await cdp.evaluate('document.getElementById("deathlog-body").innerText');
    ctl.state.fail.set(6, 400);
    await putPull(raid, 6, makeLiveLog({ boss: "Shazzrah", kill: true, baseMin: 90, actorName: "Shazzrah Tester", buffName: "Shazzrah's Blessing", itemId: 17530, itemName: "Major Mana Potion", deathName: "Shazzrah Victim" }));
    await triggerRefresh();
    await cdp.waitFor('document.getElementById("tab-live-note") && document.getElementById("tab-live-note").textContent.includes("missing") && document.getElementById("tab-live-note").textContent.includes("Shazzrah")');
    const deathFailed = await cdp.evaluate(`({
      hash: location.hash,
      tab: document.querySelector("#tab-btn-deathlog").getAttribute("aria-selected"),
      note: document.getElementById("tab-live-note").textContent,
      loading: document.getElementById("deathlog-body").innerText.includes("Loading Death Log") || document.getElementById("deathlog-body").innerText.includes("Loading Deaths"),
      old: document.getElementById("deathlog-body").innerText.includes("Mírelle") || document.getElementById("deathlog-body").innerText.includes("DEATH LOG"),
      newDeath: document.getElementById("deathlog-body").innerText.includes("Shazzrah Victim"),
      expanded: !!document.querySelector(".deathlog-window"),
      focus: document.activeElement.textContent,
      scroll: window.scrollY,
      body: document.getElementById("deathlog-body").innerText
    })`);
    assert.equal(deathFailed.hash, "#overview/deathlog");
    assert.equal(deathFailed.tab, "true");
    assert.match(deathFailed.note, /pull 6 \(Shazzrah\)/);
    assert.match(deathFailed.note, /missing/);
    assert.equal(deathFailed.loading, false);
    assert.equal(deathFailed.old, true);
    assert.equal(deathFailed.newDeath, false);
    assert.equal(deathFailed.expanded, true);
    assert.equal(deathFailed.focus, "Player Deaths");
    assert.equal(deathFailed.scroll, deathScroll);
    assert.ok(deathFailed.body.length >= deathOld.length);
  } finally {
    await ctl.close();
  }
});

test("All Combat, All Kills and All Wipes keep whole-run content with adding/missing notes", { timeout: 150000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 380, deviceScaleFactor: 1, mobile: false });
  const raid = await seedKills("live-groups");
  await putPull(raid, 4, wipeFenrus());
  const ctl = await installRawControl();
  try {
    // All Kills Consumes slow parse. Open overview first so progress tracks parsing.
    await openRaid(raid, "");
    await waitOverviewLoaded(4);
    await cdp.evaluate('document.querySelector(\'#pulls button[data-view="kills"]\').click(); true');
    await cdp.waitFor('location.hash === "#kills" && document.getElementById("summary").textContent.includes("ALL KILLS")');
    await clickTab("consumes");
    await cdp.waitFor('!!document.querySelector("#consumables-body .cons-view-tab")');
    await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.textContent === "Player Breakdown"; }).click(); true');
    await cdp.waitFor('!!document.querySelector("#consumables-body .cons-breakdown-row")');
    await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.textContent === "Player Breakdown"; }).focus(); true');
    const killsScroll = await setScroll(80);
    ctl.state.hold.add(5);
    await putPull(raid, 5, makeLiveLog({ boss: "Garr", kill: true, baseMin: 30, actorName: "Garr Tester", buffName: "Garr's Blessing", itemId: 17534, itemName: "Major Healing Potion", deathName: "Garr Victim" }));
    await triggerRefresh();
    await cdp.waitFor('document.getElementById("tab-live-note") && document.getElementById("tab-live-note").textContent.includes("adding Garr")');
    const killsHeld = await cdp.evaluate(`({
      hash: location.hash,
      note: document.getElementById("tab-live-note").textContent,
      loading: document.getElementById("consumables-body").innerText.includes("Loading Consumes"),
      old: document.getElementById("consumables-body").innerText.includes("Thraxx"),
      newItem: document.getElementById("consumables-body").innerText.includes("Garr Tester"),
      mode: Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.getAttribute("aria-pressed") === "true"; }).textContent,
      focus: document.activeElement.getAttribute("data-view"),
      scroll: window.scrollY
    })`);
    assert.match(killsHeld.note, /adding Garr/);
    assert.equal(killsHeld.loading, false);
    assert.equal(killsHeld.old, true);
    assert.equal(killsHeld.newItem, false);
    assert.equal(killsHeld.mode, "Player Breakdown");
    assert.equal(killsHeld.focus, "breakdown");
    assert.equal(killsHeld.scroll, killsScroll);
    await ctl.releaseAll();
    await cdp.waitFor('!document.getElementById("tab-live-note") && document.getElementById("consumables-body").innerText.includes("Garr Tester")');
    const killsAfter = await cdp.evaluate(`({
      mode: Array.from(document.querySelectorAll("#consumables-body .cons-view-tab")).find(function (b) { return b.getAttribute("aria-pressed") === "true"; }).textContent,
      focus: document.activeElement.getAttribute("data-view"),
      scroll: window.scrollY
    })`);
    assert.equal(killsAfter.mode, "Player Breakdown");
    assert.equal(killsAfter.focus, "breakdown");
    assert.equal(killsAfter.scroll, killsScroll);

    // All Combat failed parse keeps old meters and names the missing pull.
    await cdp.evaluate('document.querySelector(\'#pulls button[data-view="all"]\').click(); true');
    await cdp.waitFor('location.hash === "#all" && document.getElementById("summary").textContent.includes("ALL COMBAT")');
    await cdp.waitFor('!!document.querySelector("#damage .meter-row")');
    const oldDamage = await cdp.evaluate('document.getElementById("damage").innerText');
    ctl.state.fail.set(6, 400);
    await putPull(raid, 6, makeLiveLog({ boss: "Shazzrah", kill: true, baseMin: 60, actorName: "Shazzrah Tester", buffName: "Shazzrah's Blessing", itemId: 17530, itemName: "Major Mana Potion", deathName: "Shazzrah Victim" }));
    await triggerRefresh();
    await cdp.waitFor('document.getElementById("tab-live-note") && document.getElementById("tab-live-note").textContent.includes("Shazzrah") && document.getElementById("tab-live-note").textContent.includes("missing")');
    const allFailed = await cdp.evaluate(`({
      hash: location.hash,
      note: document.getElementById("tab-live-note").textContent,
      loading: document.getElementById("tab-meters").innerText.includes("Loading"),
      old: document.getElementById("damage").innerText,
      newPlayer: document.getElementById("damage").innerText.includes("Shazzrah Tester") || document.getElementById("damage").innerText.includes("Shazzrah Victim")
    })`);
    assert.equal(allFailed.hash, "#all");
    assert.match(allFailed.note, /pull 6 \(Shazzrah\)/);
    assert.equal(allFailed.loading, false);
    assert.equal(allFailed.old, oldDamage);
    assert.equal(allFailed.newPlayer, false);

    // All Wipes pending parse note ignores the failed kill pull and updates on release.
    await cdp.evaluate('document.querySelector(\'#pulls button[data-view="wipes"]\').click(); true');
    await cdp.waitFor('location.hash === "#wipes" && document.getElementById("summary").textContent.includes("ALL WIPES")');
    await clickTab("consumes");
    await cdp.waitFor('!!document.querySelector("#consumables-body .cons-view-tab")');
    const wipeOld = await cdp.evaluate('document.getElementById("consumables-body").innerText');
    ctl.state.hold.add(7);
    await putPull(raid, 7, makeLiveLog({ boss: "Sulfuron Harbinger", kill: false, baseMin: 120, actorName: "Sulfuron Tester", buffName: "Sulfuron's Blessing", itemId: 17528, itemName: "Mighty Rage Potion", deathName: "Sulfuron Victim" }));
    await triggerRefresh();
    await cdp.waitFor('document.getElementById("tab-live-note") && document.getElementById("tab-live-note").textContent.includes("adding Sulfuron Harbinger")');
    const wipeHeld = await cdp.evaluate(`({
      hash: location.hash,
      note: document.getElementById("tab-live-note").textContent,
      loading: document.getElementById("consumables-body").innerText.includes("Loading"),
      old: document.getElementById("consumables-body").innerText,
      newItem: document.getElementById("consumables-body").innerText.includes("Sulfuron Tester")
    })`);
    assert.equal(wipeHeld.hash, "#wipes/consumes");
    assert.match(wipeHeld.note, /adding Sulfuron Harbinger/);
    assert.ok(!wipeHeld.note.includes("Shazzrah"));
    assert.equal(wipeHeld.loading, false);
    assert.equal(wipeHeld.newItem, false);
    assert.ok(wipeHeld.old.length > 0);
    await ctl.releaseAll();
    await cdp.waitFor('!document.getElementById("tab-live-note") && document.getElementById("consumables-body").innerText.includes("Sulfuron Tester")');
    assert.ok(await cdp.evaluate('document.querySelector("#tab-btn-consumes").getAttribute("aria-selected") === "true"'));
  } finally {
    await ctl.close();
  }
});
