// Gear tab: view tab sets, lazily loaded split lookup assets, boss rows and
// expanded gear/talents, overview latest gear/slot changes/world buff grid,
// detail link, shareable links, live updates, phone layout and no-table
// fallback. All player/item/enchant/talent names and values are invented.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, summaryHeadersFor } from "./server.mjs";
import { buildLookup } from "../scripts/build-gear-lookup.mjs";

const hasChromium = chromiumAvailable();
const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, "fixtures", "everlook");
const EDIT_KEY = "0123456789abcdef0123456789abcdef";
const A = "Player-1-000000000001";
const B = "Player-1-000000000002";
const C = "Player-1-000000000003";
const ALICE = "Alice-Realm";
const BOB = "Bob-Realm";
const CAROL = "Carol-Realm";

let server;
let browser;
let cdp;
let fixtureLookup;
let fixtureFiles;
let ipCounter = 1;
const nextIp = () => `198.51.100.${(ipCounter++ % 200) + 20}`;

function pad(n, w = 2) { return String(n).padStart(w, "0"); }

function stamp(totalSeconds) {
  // Times are relative to 20:00:00 on 1/1/2026.
  const whole = Math.floor(totalSeconds);
  const ms = Math.round((totalSeconds - whole) * 1000);
  const secOfDay = 20 * 3600 + whole;
  const h = Math.floor(secOfDay / 3600) % 24;
  const m = Math.floor((secOfDay % 3600) / 60);
  const s = secOfDay % 60;
  return `1/1/2026 ${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms, 3)}`;
}

function stats() {
  return [50, 60, 70, 80, 90, 0, 0, 0, 10, 10, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1000].join(",");
}

function gearString(entries) {
  const out = [];
  for (let i = 0; i < 19; i++) {
    const e = entries[i];
    if (!e) {
      out.push("(0,0,(),(),())");
      continue;
    }
    out.push(`(${e.itemId},${e.ilvl},(${e.enchant || 0},${e.temp || 0},0),(),())`);
  }
  return "[" + out.join(",") + "]";
}

function auraString(guid, buffIds) {
  const parts = [];
  for (const id of buffIds) parts.push(guid, id, 1);
  return "[" + parts.join(",") + "]";
}

function ci(totalSeconds, guid, name, { spec = 1482, talents = "[]", gear = {}, buffs = [] } = {}) {
  return `${stamp(totalSeconds)}  COMBATANT_INFO,${guid},1,${stats()},${spec},${talents},(0,0,0,0),${gearString(gear)},${auraString(guid, buffs)},1,0,0,0`;
}

function cast(totalSeconds, guid, name, spellId, spellName, cls) {
  return `${stamp(totalSeconds)}  SPELL_CAST_SUCCESS,${guid},"${name}",${cls ? cls : "0x512"},0x80000000,0000000000000000,"nil",0x80000000,0x80000000,${spellId},"${spellName}",0x1,${guid},0000000000000000,1500,1500,430,26,792,0,0,0,3,100,100,0,-31.44,1862.78`;
}

function damage(totalSeconds, guid, name, spellId = 585, amount = 1000) {
  return `${stamp(totalSeconds)}  SPELL_DAMAGE,${guid},"${name}",0x512,0x80000000,Creature-1-0-1-1-1-9,"Test Boss",0xa48,0x80000000,${spellId},"Test Spell",0x2,Creature-1-0-1-1-1-9,0000000000000000,${amount},12000000,0,0,0,0,0,0,1,0,0,0,-812.44,2145.87,2287,4.900623,83,34200,35600,-1,2,0,0,0,1,nil,nil,ST`;
}

function header(totalSeconds, zone, boss, encounterId) {
  return [
    `${stamp(totalSeconds)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18`,
    `${stamp(totalSeconds)}  ZONE_CHANGE,48,"${zone}",1`,
    `${stamp(totalSeconds)}  ENCOUNTER_START,${encounterId},"${boss}",1,5,48`,
  ];
}

function footer(totalSeconds, boss, encounterId, duration, kill = true) {
  return `${stamp(totalSeconds + duration)}  ENCOUNTER_END,${encounterId},"${boss}",1,5,${kill ? 1 : 0},${duration * 1000}`;
}

const ALICE_GEAR = {
  0: { itemId: 90001, ilvl: 63, enchant: 0, temp: 0 }, // head: info only
  1: { itemId: 90022, ilvl: 50, enchant: 9001, temp: 0 }, // neck: enchanted
  2: { itemId: 90011, ilvl: 55, enchant: 0, temp: 0 }, // shoulder: info only
  3: { itemId: 90027, ilvl: 1, enchant: 0, temp: 0 }, // shirt: excluded from average
  4: { itemId: 90002, ilvl: 64, enchant: 0, temp: 0 }, // chest: missing
  5: { itemId: 90024, ilvl: 52, enchant: 0, temp: 0 }, // waist: info only
  6: { itemId: 90014, ilvl: 61, enchant: 0, temp: 0 }, // legs: missing
  7: { itemId: 90015, ilvl: 58, enchant: 0, temp: 0 }, // feet: missing
  8: { itemId: 90016, ilvl: 55, enchant: 0, temp: 0 }, // wrist: missing
  9: { itemId: 90017, ilvl: 60, enchant: 9001, temp: 0 }, // hands: enchanted
  10: { itemId: 90013, ilvl: 59, enchant: 0, temp: 0 }, // ring: info only
  11: { itemId: 90013, ilvl: 58, enchant: 0, temp: 0 }, // ring: info only
  12: { itemId: 90019, ilvl: 60, enchant: 0, temp: 0 }, // trinket: info only
  13: { itemId: 90019, ilvl: 60, enchant: 0, temp: 0 }, // trinket: info only
  14: { itemId: 90010, ilvl: 57, enchant: 0, temp: 0 }, // back: missing
  15: { itemId: 90003, ilvl: 65, enchant: 0, temp: 9002 }, // mainhand: temporary oil does not count
  16: { itemId: 90004, ilvl: 60, enchant: 9001, temp: 0 }, // offhand: enchanted
  17: { itemId: 90005, ilvl: 40, enchant: 0, temp: 0 }, // fishing pole: never flagged
  18: { itemId: 90020, ilvl: 1, enchant: 0, temp: 0 }, // tabard: excluded from average
};

const ALICE_GEAR_PULL2 = {
  ...ALICE_GEAR,
  15: { itemId: 90030, ilvl: 70, enchant: 9001, temp: 0 }, // mainhand upgraded and enchanted
};

const CAROL_GEAR = {
  0: { itemId: 90001, ilvl: 60, enchant: 0, temp: 0 }, // head: info only
  3: { itemId: 90027, ilvl: 1, enchant: 0, temp: 0 }, // shirt
  4: { itemId: 90002, ilvl: 62, enchant: 9001, temp: 0 }, // chest: enchanted
  15: { itemId: 90003, ilvl: 64, enchant: 0, temp: 0 }, // mainhand: missing
  17: { itemId: 90006, ilvl: 55, enchant: 0, temp: 0 }, // bow: missing
  18: { itemId: 90020, ilvl: 1, enchant: 0, temp: 0 }, // tabard
};

const ALICE_TALENTS = "[(5001,5001,5),(5002,5002,2),(9999,9999,1)]";

function makePullLog({ startMin = 0, boss = "Boss One", encounterId = 1, duration = 90, pull2 = false, pull3 = false } = {}) {
  const base = startMin * 60;
  const lines = header(base, "Test Instance", boss, encounterId);
  const aliceGear = pull2 || pull3 ? ALICE_GEAR_PULL2 : ALICE_GEAR;
  const aliceBuffs = pull2 ? [460939] : (pull3 ? [22888] : [22888, 460939, 15366]);
  if (pull2) {
    lines.push(ci(base, A, ALICE, { spec: 1482, talents: ALICE_TALENTS, gear: aliceGear, buffs: aliceBuffs }));
    lines.push(cast(base + 1, A, ALICE, 10, "Fireball", "0x512"));
    lines.push(damage(base + 1, A, ALICE, 10, 5000));
    lines.push(damage(base + 2, B, BOB, 585, 1000));
    // Pull 2: Might of Stormwind removed mid-fight, no death -> unknown cause.
    lines.push(`${stamp(base + 10)}  SPELL_AURA_REMOVED,${A},"${ALICE}",0x512,0x80000000,${A},"${ALICE}",0x512,0x80000000,460939,"Might of Stormwind",0x1,BUFF`);
    lines.push(damage(base + 12, A, ALICE, 10, 2000));
    lines.push(footer(base, boss, encounterId, duration));
    return Buffer.from(lines.join("\n") + "\n", "utf8");
  }
  if (pull3) {
    lines.push(ci(base, A, ALICE, { spec: 1482, talents: ALICE_TALENTS, gear: aliceGear, buffs: aliceBuffs }));
    lines.push(damage(base + 1, A, ALICE, 10, 7000));
    lines.push(damage(base + 2, B, BOB, 585, 1500));
    lines.push(footer(base, boss, encounterId, duration));
    return Buffer.from(lines.join("\n") + "\n", "utf8");
  }
  lines.push(ci(base, A, ALICE, { spec: 1482, talents: ALICE_TALENTS, gear: aliceGear, buffs: aliceBuffs }));
  lines.push(cast(base + 1, A, ALICE, 10, "Fireball", "0x512"));
  lines.push(damage(base + 1, A, ALICE, 10, 6000));
  lines.push(ci(base, C, CAROL, { spec: 1482, talents: "[(5001,5001,5)]", gear: CAROL_GEAR, buffs: [22888] }));
  lines.push(cast(base + 1, C, CAROL, 10, "Fireball", "0x512"));
  lines.push(damage(base + 1, C, CAROL, 10, 4000));
  lines.push(damage(base + 2, B, BOB, 585, 1200));
  // Alice: Might dispelled at 0:30, Songflower removed at 0:45 (cause not recorded),
  // Rallying Cry removed right before a real death at 1:12 -> died.
  lines.push(`${stamp(base + 30)}  SPELL_DISPEL,Creature-1-0-1-1-1-9,"Test Boss",0xa48,0x80000000,${A},"${ALICE}",0x512,0x80000000,988,"Dispel Magic",0x2,460939,"Might of Stormwind",0x1,4,BUFF`);
  lines.push(`${stamp(base + 30.001)}  SPELL_AURA_REMOVED,Creature-1-0-1-1-1-9,"Test Boss",0xa48,0x80000000,${A},"${ALICE}",0x512,0x80000000,460939,"Might of Stormwind",0x1,BUFF`);
  lines.push(`${stamp(base + 45)}  SPELL_AURA_REMOVED,${A},"${ALICE}",0x512,0x80000000,${A},"${ALICE}",0x512,0x80000000,15366,"Songflower Serenade",0x1,BUFF`);
  lines.push(`${stamp(base + 72)}  SPELL_AURA_REMOVED,${A},"${ALICE}",0x512,0x80000000,${A},"${ALICE}",0x512,0x80000000,22888,"Rallying Cry of the Dragonslayer",0x1,BUFF`);
  lines.push(`${stamp(base + 72.002)}  UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,${A},"${ALICE}",0x512,0x80000000,0`);
  lines.push(damage(base + 80, C, CAROL, 10, 3000));
  lines.push(footer(base, boss, encounterId, duration));
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

function makeRaidId(tag) {
  return crypto.createHash("sha256").update(tag + String(Date.now()) + Math.random()).digest("hex").slice(0, 32);
}

async function putPull(raid, n, raw) {
  const res = await fetch(`${server.base}/api/raids/${raid}/pulls/${n}`, {
    method: "PUT",
    headers: { ...summaryHeadersFor(raw, EDIT_KEY), "CF-Connecting-IP": nextIp() },
    body: zlib.gzipSync(raw),
  });
  assert.equal(res.status, 201, `put pull ${n}: ${await res.text()}`);
}

async function openRaid(raid, hash = "") {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raid}${hash}` });
  await cdp.waitFor("document.readyState === 'complete' && !!document.getElementById('status') && document.getElementById('status').textContent.indexOf('Loading') === -1", { timeout: 15000, label: "report loaded" });
}

async function waitAllLoaded(count) {
  await cdp.waitFor(`document.getElementById("overview-progress").textContent === "All ${count} ${count === 1 ? "pull" : "pulls"} loaded"`, { timeout: 25000, label: "all pulls loaded" });
}

async function clickTab(tab) {
  await cdp.evaluate(`document.querySelector('#pull-tabs button[data-tab="${tab}"]').click(); true`);
  await sleep(120);
}

async function installLookup({ mode = "fixture", manifestStatus = 200 } = {}) {
  const requests = [];
  const handler = (params) => {
    let url;
    try { url = new URL(params.request.url); } catch { url = path; }
    requests.push(url.pathname);
    const respond = (status, body, contentType = "application/json; charset=utf-8") => {
      cdp.send("Fetch.fulfillRequest", {
        requestId: params.requestId,
        responseCode: status,
        responseHeaders: [{ name: "Content-Type", value: contentType }, { name: "X-Content-Type-Options", value: "nosniff" }],
        body: Buffer.from(body, "utf8").toString("base64"),
      }).catch(() => {});
    };
    if (url.pathname === "/gear-lookup.json") {
      if (mode === "none" || manifestStatus !== 200) {
        respond(manifestStatus === 200 ? 404 : manifestStatus, JSON.stringify({ error: "not found" }));
      } else {
        respond(200, fixtureFiles.manifest);
      }
      return;
    }
    if (url.pathname.startsWith("/assets/gear-")) {
      if ((mode === "fixture" || mode === "malformed") && fixtureFiles.assets.has(url.pathname) && !(mode === "malformed" && url.pathname === fixtureLookup.manifest.items)) {
        respond(200, fixtureFiles.assets.get(url.pathname));
      } else if (mode === "malformed" && url.pathname === fixtureLookup.manifest.items) {
        respond(200, JSON.stringify({ v: 1, build: "1.60.1.71619", items: { "90001": ["bad"] } }));
      } else {
        respond(404, JSON.stringify({ error: "not found" }));
      }
      return;
    }
    cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
  };
  const off = cdp.on("Fetch.requestPaused", handler);
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/gear-lookup.json", requestStage: "Request" }, { urlPattern: "*/assets/gear-*", requestStage: "Request" }] });
  return {
    requests,
    async close() {
      off();
      await cdp.send("Fetch.disable").catch(() => {});
    },
  };
}

before(async () => {
  const lookupOut = fs.mkdtempSync(path.join(os.tmpdir(), "gear-tab-lookup-"));
  const built = await buildLookup({
    sourceDir: fixtureDir,
    outDir: lookupOut,
    traitsFile: path.join(fixtureDir, "traits.json"),
  });
  fixtureLookup = built;
  fixtureFiles = {
    manifest: fs.readFileSync(path.join(lookupOut, "gear-lookup.json"), "utf8"),
    assets: new Map(),
  };
  for (const kind of ["items", "enchants", "talents"]) {
    const rel = built.manifest[kind];
    fixtureFiles.assets.set(rel, fs.readFileSync(path.join(lookupOut, rel.slice(1)), "utf8"));
  }
  if (!hasChromium) return;
  server = await startWorker();
  browser = await launchChromium();
  cdp = browser.cdp;
});

after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
});

test("Gear tab: lazy split lookup, boss rows, expanded gear/talents, detail link and shareable URL", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  const raid = makeRaidId("gear-pull");
  await putPull(raid, 1, makePullLog({ boss: "Boss One", encounterId: 1, duration: 90 }));
  await putPull(raid, 2, makePullLog({ boss: "Boss Two", encounterId: 2, duration: 30, startMin: 10, pull2: true }));
  const lookup = await installLookup({ mode: "fixture" });
  try {
    await openRaid(raid);
    await waitAllLoaded(2);
    // Gear tab and parser gear view are lazy: nothing gear-related fetched on Summary.
    assert.equal(lookup.requests.length, 0, "lookup fetched before Gear tab opened");
    const cacheBefore = await cdp.evaluate('window.CslParser.cache.entries()');
    assert.ok(!cacheBefore.some((e) => e.view === "gear"), "gear view parsed before Gear tab opened");

    // All Combat / All Kills / All Wipes never show Gear.
    for (const group of ["all", "kills", "wipes"]) {
      await cdp.evaluate(`document.querySelector('#pulls button[data-view="${group}"]').click(); true`);
      await sleep(120);
      const tabs = await cdp.evaluate('Array.from(document.querySelectorAll("#pull-tabs button[data-tab]")).filter(function (b) { return !b.hidden; }).map(function (b) { return b.textContent; })');
      assert.ok(!tabs.includes("Gear"), `${group} should not show Gear`);
    }

    // Pull view shows Gear after Consumes.
    await cdp.evaluate('document.querySelector(\'.rail-pull[data-pull="1"]\').click(); true');
    await cdp.waitFor('location.hash === "#pull=1" && !!document.querySelector("#summary .fight-title")');
    const pullTabs = await cdp.evaluate('Array.from(document.querySelectorAll("#pull-tabs button[data-tab]")).filter(function (b) { return !b.hidden; }).map(function (b) { return b.textContent; })');
    assert.deepEqual(pullTabs, ["Damage & Healing", "Utility", "Death Log", "Timeline", "Consumes", "Gear", "Events"]);
    await clickTab("gear");
    assert.equal(await cdp.evaluate("location.hash"), "#pull=1/gear");
    await cdp.waitFor('document.querySelectorAll("#gear-body .gear-player").length === 3', { timeout: 15000 });
    // Opening the tab fetched the manifest and items only; names wait for expansion.
    assert.ok(lookup.requests.includes("/gear-lookup.json"));
    assert.ok(lookup.requests.some((r) => r.includes("gear-items.")));
    assert.ok(!lookup.requests.some((r) => r.includes("gear-enchants.")), "enchants fetched before row opened");
    assert.ok(!lookup.requests.some((r) => r.includes("gear-talents.")), "talents fetched before row opened");
    const cacheAfter = await cdp.evaluate('window.CslParser.cache.entries()');
    assert.ok(cacheAfter.some((e) => e.view === "gear" && e.pull === 1));

    const aliceText = await cdp.evaluate(`(function () {
      var wrap = Array.from(document.querySelectorAll("#gear-body .gear-player")).find(function (x) { return x.textContent.indexOf("Alice-Realm") !== -1; });
      return {
        text: wrap.innerText,
        nameClass: wrap.querySelector(".gear-player-name").className,
        hasButton: !!wrap.querySelector("button.gear-row"),
        expanded: wrap.querySelector("button.gear-row") && wrap.querySelector("button.gear-row").getAttribute("aria-expanded")
      };
    })()`);
    assert.ok(aliceText.hasButton);
    assert.equal(aliceText.expanded, "false");
    assert.match(aliceText.nameClass, /cls-mage/);
    // Mean of 17 equipped slots excluding shirt (1) and tabard (1), floored:
    // 63+50+55+64+52+61+58+55+60+59+58+60+60+57+65+60+40 = 977 / 17 = 57.47 -> 57.
    assert.match(aliceText.text, /Avg item level 57/);
    assert.match(aliceText.text, /6 missing enchants/);
    assert.match(aliceText.text, /Rallying Cry/);
    assert.match(aliceText.text, /Might of Stormwind/);
    assert.match(aliceText.text, /Songflower/);
    assert.match(aliceText.text, /lost Rallying Cry when they died at 1:12/);
    assert.match(aliceText.text, /lost Might of Stormwind when it was dispelled at 0:30/);
    assert.match(aliceText.text, /lost Songflower at 0:45, cause not recorded/);

    const bobText = await cdp.evaluate(`(function () {
      var wrap = Array.from(document.querySelectorAll("#gear-body .gear-player")).find(function (x) { return x.textContent.indexOf("Bob-Realm") !== -1; });
      return { text: wrap.innerText, hasButton: !!wrap.querySelector("button.gear-row") };
    })()`);
    assert.equal(bobText.hasButton, false);
    assert.match(bobText.text, /Gear not recorded/);
    assert.match(bobText.text, /World buffs not recorded/);
    assert.ok(!bobText.text.includes("0 missing"));

    // Expand Alice: fetches names and renders gear by slot plus talents by name/rank.
    await cdp.evaluate(`(function () {
      var btn = Array.from(document.querySelectorAll('#gear-body button.gear-row')).find(function (b) { return b.getAttribute('data-gear-player') === 'Alice-Realm'; });
      btn.click();
      return true;
    })()`);
    await cdp.waitFor('document.querySelector(\'#gear-body button[data-gear-player="Alice-Realm"]\').getAttribute("aria-expanded") === "true"');
    await cdp.waitFor('document.getElementById("gear-body").innerText.indexOf("Test Talent") !== -1', { timeout: 15000 });
    assert.equal(await cdp.evaluate("location.hash"), "#pull=1/gear/player=Alice-Realm");
    const expanded = await cdp.evaluate(`(function () {
      var wrap = Array.from(document.querySelectorAll("#gear-body .gear-player")).find(function (x) { return x.textContent.indexOf("Alice-Realm") !== -1; });
      var detail = wrap.querySelector(".gear-detail");
      return {
        text: detail.innerText,
        scripts: detail.querySelectorAll("script").length,
        imgs: detail.querySelectorAll("img").length,
        detailRole: detail.getAttribute("role"),
        controls: wrap.querySelector("button.gear-row").getAttribute("aria-controls") === detail.id,
        helmClass: wrap.querySelector(".gear-item-name").className,
        hasScriptText: detail.textContent.includes("Test Helm <script>alert(1)</script>"),
        hasImgText: detail.textContent.includes("Test Talent <img src=x onerror=alert(1)>")
      };
    })()`);
    assert.equal(expanded.detailRole, "region");
    assert.equal(expanded.controls, true);
    assert.equal(expanded.scripts, 0);
    assert.equal(expanded.imgs, 0);
    assert.equal(expanded.hasScriptText, true);
    assert.equal(expanded.hasImgText, true);
    assert.match(expanded.helmClass, /gear-q-3/);
    assert.match(expanded.text, /Test Helm <script>alert\(1\)<\/script>/);
    assert.match(expanded.text, /ilvl 63/);
    assert.match(expanded.text, /Test Plate Chest/);
    assert.match(expanded.text, /Test Enchant <b>/);
    assert.match(expanded.text, /Temp: Test Oil & Stone/);
    assert.ok(expanded.text.includes("Test Talent <img src=x onerror=alert(1)>"));
    assert.match(expanded.text, /5\/5/);
    assert.match(expanded.text, /Test Other Talent/);
    assert.match(expanded.text, /2\/2/);
    assert.match(expanded.text, /Talent #9999/);
    assert.match(expanded.text, /rank 1/);
    // Missing list excludes head/shoulder/ranged/rings/fishing pole and includes counted slots.
    assert.match(expanded.text, /Missing enchants: Chest, Legs, Feet, Wrist, Back, Main hand/);
    const slotRows = await cdp.evaluate(`(function () {
      return Array.from(document.querySelectorAll("#gear-body .gear-detail .gear-slot-row")).map(function (r) {
        var meta = r.querySelector(".gear-slot-meta");
        var first = meta && meta.querySelector("span");
        return { slot: r.querySelector(".gear-slot-name").textContent, meta: meta ? meta.textContent : "", cls: first ? first.className : "" };
      });
    })()`);
    const bySlot = Object.fromEntries(slotRows.map((r) => [r.slot, r]));
    assert.equal(bySlot["Head"].meta, "", "head empty enchant column");
    assert.equal(bySlot["Shoulder"].meta, "", "shoulder empty enchant column");
    assert.equal(bySlot["Ranged"].meta, "", "ranged/fishing pole empty enchant column");
    assert.equal(bySlot["Shirt"].meta, "", "shirt empty enchant column");
    assert.equal(bySlot["Waist"].meta, "", "waist empty enchant column");
    assert.equal(bySlot["Ring 1"].meta, "", "ring empty enchant column");
    assert.equal(bySlot["Trinket 1"].meta, "", "trinket empty enchant column");
    assert.equal(bySlot["Tabard"].meta, "", "tabard empty enchant column");
    assert.equal(bySlot["Chest"].meta, "Not enchanted");
    assert.match(bySlot["Chest"].cls, /gear-enchant-missing/);
    assert.match(bySlot["Neck"].meta, /^Enchant: Test Enchant/);
    assert.equal(bySlot["Main hand"].meta, "Not enchanted · Temp: Test Oil & Stone");
    assert.ok(!slotRows.some((r) => /No permanent enchant|not counted/.test(r.meta)), "old enchant wording remains");

    // One-line explanation with a small "How this is counted" toggle.
    const how = await cdp.evaluate(`(function () {
      var note = document.querySelector("#gear-body .gear-note");
      var line = note.querySelector(".gear-note-line");
      var how = note.querySelector("details.gear-how");
      var summary = how.querySelector("summary");
      var before = how.open;
      summary.click();
      return { line: line.textContent, summary: summary.textContent, before: before, after: how.open, body: how.textContent };
    })()`);
    assert.match(how.line, /Average item level excludes shirt and tabard; missing enchants counts/);
    assert.equal(how.summary, "How this is counted");
    assert.equal(how.before, false);
    assert.equal(how.after, true);
    assert.match(how.body, /Information only: head, shoulder and ranged/);
    assert.match(how.body, /wands, relics and fishing poles/);

    // Carol's bow is ranged (information only) and her only missing counted slot is main hand.
    await cdp.evaluate(`(function () {
      var btn = Array.from(document.querySelectorAll('#gear-body button.gear-row')).find(function (b) { return b.getAttribute('data-gear-player') === 'Carol-Realm'; });
      btn.click();
      return true;
    })()`);
    await cdp.waitFor('document.querySelector(\'#gear-body button[data-gear-player="Carol-Realm"]\').getAttribute("aria-expanded") === "true"');
    const carol = await cdp.evaluate(`(function () {
      var wrap = Array.from(document.querySelectorAll("#gear-body .gear-player")).find(function (x) { return x.textContent.indexOf("Carol-Realm") !== -1; });
      var rows = Array.from(wrap.querySelectorAll(".gear-slot-row")).map(function (r) { return { slot: r.querySelector(".gear-slot-name").textContent, meta: r.querySelector(".gear-slot-meta").textContent }; });
      return { text: wrap.querySelector("button.gear-row").innerText, ranged: rows.find(function (r) { return r.slot === "Ranged"; }).meta, main: rows.find(function (r) { return r.slot === "Main hand"; }).meta };
    })()`);
    assert.match(carol.text, /1 missing enchant\b/);
    assert.ok(!/2 missing/.test(carol.text));
    assert.equal(carol.ranged, "");
    assert.equal(carol.main, "Not enchanted");
    assert.ok(lookup.requests.some((r) => r.includes("gear-enchants.")));
    assert.ok(lookup.requests.some((r) => r.includes("gear-talents.")));

    // Shareable URL: a fresh page load opens the Gear tab and the player's row.
    await openRaid(raid, "#pull=1/gear/player=Alice-Realm");
    await cdp.waitFor('document.querySelector(\'#gear-body button[data-gear-player="Alice-Realm"]\') && document.querySelector(\'#gear-body button[data-gear-player="Alice-Realm"]\').getAttribute("aria-expanded") === "true"', { timeout: 15000 });
    assert.equal(await cdp.evaluate('document.querySelector("#tab-btn-gear").getAttribute("aria-selected")'), "true");

    // Player detail: N/19 gear is a link to the Gear tab for that player.
    await openRaid(raid, "#pull=1");
    await cdp.waitFor('location.hash === "#pull=1" && !!document.querySelector("#summary .fight-title")');
    await cdp.evaluate(`(function () {
      var row = Array.from(document.querySelectorAll("#damage .meter-row")).find(function (r) { return r.textContent.indexOf("Alice-Realm") !== -1; });
      row.click();
      return true;
    })()`);
    await cdp.waitFor('document.getElementById("detail-dialog").open === true');
    await cdp.waitFor('!!document.querySelector("#detail-body .detail-gear-link")', { timeout: 15000 });
    const link = await cdp.evaluate(`(function () {
      var a = document.querySelector("#detail-body .detail-gear-link");
      return { text: a.textContent, href: a.getAttribute("href") };
    })()`);
    assert.equal(link.text, "19/19 gear");
    assert.equal(link.href, "#pull=1/gear/player=Alice-Realm");
    await cdp.evaluate('document.querySelector("#detail-body .detail-gear-link").click(); true');
    await cdp.waitFor('document.getElementById("detail-dialog").open === false && location.hash === "#pull=1/gear/player=Alice-Realm"');
    await cdp.waitFor('document.querySelector(\'#gear-body button[data-gear-player="Alice-Realm"]\').getAttribute("aria-expanded") === "true"');
    // Row button keyboard activation (Enter) and tab ARIA wiring.
    const tabAria = await cdp.evaluate(`(function () {
      var b = document.getElementById("tab-btn-gear");
      var p = document.getElementById("tab-gear");
      return { role: b.getAttribute("role"), controls: b.getAttribute("aria-controls"), panelRole: p.getAttribute("role"), labelledby: p.getAttribute("aria-labelledby"), selected: b.getAttribute("aria-selected") };
    })()`);
    assert.equal(tabAria.role, "tab");
    assert.equal(tabAria.controls, "tab-gear");
    assert.equal(tabAria.panelRole, "tabpanel");
    assert.equal(tabAria.labelledby, "tab-btn-gear");
    assert.equal(tabAria.selected, "true");
    await cdp.evaluate(`document.querySelector('#gear-body button[data-gear-player="Alice-Realm"]').click(); true`);
    await cdp.waitFor('document.querySelector(\'#gear-body button[data-gear-player="Alice-Realm"]\').getAttribute("aria-expanded") === "false"');
    await cdp.evaluate(`document.querySelector('#gear-body button[data-gear-player="Alice-Realm"]').focus(); true`);
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send("Input.dispatchKeyEvent", { type: "char", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.waitFor('document.querySelector(\'#gear-body button[data-gear-player="Alice-Realm"]\').getAttribute("aria-expanded") === "true"');
  } finally {
    await lookup.close();
  }
});

test("Gear overview: latest gear, changed slots, world buff grid, live update and 390px layout", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 420, deviceScaleFactor: 1, mobile: false });
  const raid = makeRaidId("gear-overview");
  await putPull(raid, 1, makePullLog({ boss: "Boss One", encounterId: 1, duration: 90 }));
  await putPull(raid, 2, makePullLog({ boss: "Boss Two", encounterId: 2, duration: 30, startMin: 10, pull2: true }));
  const lookup = await installLookup({ mode: "fixture" });
  try {
    await openRaid(raid, "#overview");
    await waitAllLoaded(2);
    await clickTab("gear");
    assert.equal(await cdp.evaluate("location.hash"), "#overview/gear");
    await cdp.waitFor('document.querySelectorAll("#gear-body .gear-player").length === 3', { timeout: 20000 });
    await cdp.waitFor('!!document.querySelector("#gear-body table.gear-grid")');
    const overviewText = await cdp.evaluate('document.getElementById("gear-body").innerText');
    assert.match(overviewText, /GEAR & WORLD BUFFS/);
    assert.match(overviewText, /Latest from pull 2 \(Boss Two\)/);
    assert.match(overviewText, /Changed slots: Main hand/);
    assert.match(overviewText, /Latest from pull 1 \(Boss One\)/);
    assert.match(overviewText, /WORLD BUFFS BY BOSS/);
    assert.match(overviewText, /Boss One/);
    assert.match(overviewText, /Boss Two/);
    assert.match(overviewText, /lost Rallying Cry when they died at 1:12/);
    assert.match(overviewText, /lost Might of Stormwind at 0:10, cause not recorded/);

    // Alice overview row expands to latest gear (pull 2) and change details.
    await cdp.evaluate(`(function () {
      var btn = Array.from(document.querySelectorAll('#gear-body button.gear-row')).find(function (b) { return b.getAttribute('data-gear-player') === 'Alice-Realm'; });
      btn.click();
      return true;
    })()`);
    await cdp.waitFor('document.querySelector(\'#gear-body button[data-gear-player="Alice-Realm"]\').getAttribute("aria-expanded") === "true"');
    await cdp.waitFor('document.getElementById("gear-body").innerText.indexOf("Test Better Sword") !== -1');
    const overviewDetail = await cdp.evaluate(`(function () {
      var wrap = Array.from(document.querySelectorAll("#gear-body .gear-player")).find(function (x) { return x.textContent.indexOf("Alice-Realm") !== -1; });
      return wrap.querySelector(".gear-detail").innerText;
    })()`);
    assert.match(overviewDetail, /Main hand: Test Sword \(pull 1\) to Test Better Sword \(pull 2\)/);
    assert.match(overviewDetail, /Test Better Sword/);
    assert.match(overviewDetail, /Missing enchants: Chest, Legs, Feet, Wrist, Back/);
    assert.equal(await cdp.evaluate("location.hash"), "#overview/gear/player=Alice-Realm");

    // Grid cells for specific player/boss sanity.
    const gridFacts = await cdp.evaluate(`(function () {
      var rows = Array.from(document.querySelectorAll("#gear-body table.gear-grid tbody tr"));
      var bob = rows.find(function (r) { return r.textContent.indexOf("Bob-Realm") !== -1; });
      var carol = rows.find(function (r) { return r.textContent.indexOf("Carol-Realm") !== -1; });
      var alice = rows.find(function (r) { return r.textContent.indexOf("Alice-Realm") !== -1; });
      return {
        bob: bob ? bob.innerText : "",
        carol: carol ? carol.innerText : "",
        alice: alice ? alice.innerText : "",
        cols: Array.from(document.querySelectorAll("#gear-body table.gear-grid thead th")).map(function (th) { return th.textContent; })
      };
    })()`);
    assert.equal(gridFacts.cols[0], "Player");
    assert.equal(gridFacts.cols.length, 3);
    assert.match(gridFacts.bob, /Not recorded/);
    assert.match(gridFacts.carol, /Not recorded/); // Carol is absent from pull 2
    assert.match(gridFacts.carol, /Rallying Cry/);
    assert.match(gridFacts.alice, /Rallying Cry/);
    assert.match(gridFacts.alice, /lost Rallying Cry when they died at 1:12/);

    // Live update: add pull 3 while Alice's overview row is open and scrolled.
    await cdp.evaluate("window.scrollTo(0, 160); true");
    await sleep(60);
    const beforeLive = await cdp.evaluate('({ scroll: window.scrollY, hash: location.hash, open: document.querySelector(\'#gear-body button[data-gear-player="Alice-Realm"]\').getAttribute("aria-expanded"), text: document.getElementById("gear-body").innerText })');
    assert.ok(beforeLive.scroll > 0, "page should be scrollable for live update check");
    await putPull(raid, 3, makePullLog({ boss: "Boss Three", encounterId: 3, duration: 20, startMin: 20, pull3: true }));
    await cdp.evaluate('window.dispatchEvent(new Event("focus")); true');
    await waitAllLoaded(3);
    await cdp.waitFor('document.getElementById("gear-body").innerText.indexOf("Boss Three") !== -1 && document.getElementById("gear-body").innerText.indexOf("Loading...") === -1', { timeout: 20000 });
    const afterLive = await cdp.evaluate('({ scroll: window.scrollY, hash: location.hash, open: document.querySelector(\'#gear-body button[data-gear-player="Alice-Realm"]\').getAttribute("aria-expanded"), text: document.getElementById("gear-body").innerText })');
    assert.equal(afterLive.hash, beforeLive.hash);
    assert.equal(afterLive.open, "true");
    assert.equal(afterLive.scroll, beforeLive.scroll);
    assert.ok(afterLive.text.includes("Latest from pull 3 (Boss Three)"));
    assert.ok(afterLive.text.includes("WORLD BUFFS BY BOSS"));

    // 390 px: no sideways scrolling with boss tab or overview gear open.
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await cdp.evaluate('window.scrollTo(0, 0); true');
    await sleep(150);
    const overviewLayout = await cdp.evaluate(`({
      doc: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
      body: document.body.scrollWidth,
      grid: (function () { var g = document.querySelector("#gear-body .gear-grid-scroll"); return g ? g.scrollWidth : 0; })(),
      tabRects: Array.from(document.querySelectorAll("#pull-tabs button[data-tab]")).filter(function (b) { return !b.hidden; }).map(function (b) { var r = b.getBoundingClientRect(); return { t: b.getAttribute("data-tab"), l: r.left, r: r.right, w: r.width, h: r.height }; })
    })`);
    assert.ok(overviewLayout.doc <= overviewLayout.client + 1, `overview overflows ${overviewLayout.doc} > ${overviewLayout.client}`);
    assert.ok(overviewLayout.body <= overviewLayout.client + 1, `overview body overflows ${overviewLayout.body}`);
    assert.ok(overviewLayout.grid <= overviewLayout.client + 1, `overview grid overflows ${overviewLayout.grid}`);
    for (const tab of overviewLayout.tabRects) {
      assert.ok(tab.w > 0 && tab.h > 0 && tab.l >= -1 && tab.r <= overviewLayout.client + 1, `tab ${tab.t} outside viewport`);
    }
    const align = await cdp.evaluate(`(function () {
      var wrap = Array.from(document.querySelectorAll("#gear-body .gear-player")).find(function (x) { return x.textContent.indexOf("Alice-Realm") !== -1; });
      var name = wrap.querySelector(".gear-player-name").getBoundingClientRect();
      var miss = wrap.querySelector(".gear-missing").getBoundingClientRect();
      var top = wrap.querySelector(".gear-row-top");
      return { nameLeft: name.left, nameTop: name.top, missLeft: miss.left, missTop: miss.top, pad: parseFloat(getComputedStyle(top).paddingLeft) };
    })()`);
    assert.ok(align.pad > 0, "row top should reserve caret space");
    assert.ok(align.missLeft >= align.nameLeft - 1, `missing text starts left of name (${align.missLeft} < ${align.nameLeft})`);
    if (align.missTop > align.nameTop + 1) {
      assert.ok(Math.abs(align.missLeft - align.nameLeft) <= 1, `wrapped missing text not aligned to name (${align.missLeft} vs ${align.nameLeft})`);
    }
    // One tap reaches boss page gear details at 390 px too.
    await cdp.evaluate('document.querySelector(\'.rail-pull[data-pull="1"]\').click(); true');
    await cdp.waitFor('location.hash === "#pull=1/gear" && !!document.querySelector("#summary .fight-title")');
    await cdp.waitFor('document.querySelectorAll("#gear-body .gear-player").length === 3', { timeout: 15000 });
    await cdp.evaluate(`(function () {
      var btn = Array.from(document.querySelectorAll('#gear-body button.gear-row')).find(function (b) { return b.getAttribute('data-gear-player') === 'Alice-Realm'; });
      btn.click();
      return true;
    })()`);
    await cdp.waitFor('!!document.querySelector("#gear-body .gear-detail")');
    await sleep(100);
    const bossLayout = await cdp.evaluate(`({
      doc: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
      body: document.body.scrollWidth,
      details: document.getElementById("gear-body").innerText.indexOf("Test Talent") !== -1
    })`);
    assert.ok(bossLayout.doc <= bossLayout.client + 1, `boss gear overflows ${bossLayout.doc} > ${bossLayout.client}`);
    assert.ok(bossLayout.body <= bossLayout.client + 1, `boss gear body overflows ${bossLayout.body}`);
    assert.equal(bossLayout.details, true);
    await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
  } finally {
    await lookup.close();
  }
});

test("Gear tab without lookup table shows Item #id, never false 0 missing, and credits EverlookDB", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const raid = makeRaidId("gear-nolookup");
  await putPull(raid, 1, makePullLog({ boss: "Boss One", encounterId: 1, duration: 90 }));
  const lookup = await installLookup({ mode: "none" });
  try {
    await openRaid(raid, "#pull=1/gear");
    await cdp.waitFor('document.querySelector(\'#gear-body button[data-gear-player="Alice-Realm"]\')', { timeout: 15000 });
    await cdp.waitFor('document.getElementById("gear-body").innerText.indexOf("Item lookup table not available") !== -1', { timeout: 10000 });
    const text = await cdp.evaluate('document.getElementById("gear-body").innerText');
    assert.match(text, /Missing enchants: item lookup unavailable/);
    assert.ok(!/0 missing enchants/.test(text));
    assert.match(text, /EverlookDB data downloads/);
    assert.match(text, /Game content belongs to Blizzard Entertainment/);
    const creditHref = await cdp.evaluate('document.querySelector("#gear-body .gear-credit a").getAttribute("href")');
    assert.equal(creditHref, "https://everlookdb.com/data.html");
    await cdp.evaluate(`(function () {
      var btn = Array.from(document.querySelectorAll('#gear-body button.gear-row')).find(function (b) { return b.getAttribute('data-gear-player') === 'Alice-Realm'; });
      btn.click();
      return true;
    })()`);
    await cdp.waitFor('!!document.querySelector("#gear-body .gear-detail")');
    const detail = await cdp.evaluate('document.querySelector("#gear-body .gear-detail").innerText');
    assert.match(detail, /Item #90001/);
    assert.match(detail, /Item #90002/);
    assert.match(detail, /Enchant #9001/);
    assert.match(detail, /Enchant #9002/);
    assert.match(detail, /Talent #5001/);
    assert.match(detail, /rank 5/);
    assert.match(detail, /Item lookup unavailable; cannot check missing enchants/);
    assert.equal(await cdp.evaluate('document.querySelectorAll("#gear-body script, #gear-body img").length'), 0);
  } finally {
    await lookup.close();
  }
});

test("Gear tab malformed lookup asset falls back to Item #id without breaking the page", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const raid = makeRaidId("gear-malformed");
  await putPull(raid, 1, makePullLog({ boss: "Boss One", encounterId: 1, duration: 90 }));
  const lookup = await installLookup({ mode: "malformed" });
  try {
    await openRaid(raid, "#pull=1/gear");
    await cdp.waitFor('document.querySelector(\'#gear-body button[data-gear-player="Alice-Realm"]\')', { timeout: 15000 });
    await cdp.waitFor('document.getElementById("gear-body").innerText.indexOf("Item lookup table could not be loaded") !== -1', { timeout: 15000 });
    const text = await cdp.evaluate('document.getElementById("gear-body").innerText');
    assert.match(text, /Missing enchants: item lookup unavailable/);
    assert.ok(!/0 missing enchants/.test(text));
    await cdp.evaluate(`(function () {
      var btn = Array.from(document.querySelectorAll('#gear-body button.gear-row')).find(function (b) { return b.getAttribute('data-gear-player') === 'Alice-Realm'; });
      btn.click();
      return true;
    })()`);
    await cdp.waitFor('!!document.querySelector("#gear-body .gear-detail")');
    const detailText = await cdp.evaluate('document.querySelector("#gear-body .gear-detail").innerText');
    assert.match(detailText, /Item #90001/);
  } finally {
    await lookup.close();
  }
});
