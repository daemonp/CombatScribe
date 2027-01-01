// Loot tab and boss-drop UI tests with invented logs and invented rolls.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, summaryHeadersFor } from "./server.mjs";

const hasChromium = chromiumAvailable();
const EDIT_KEY = "0123456789abcdef0123456789abcdef";
let ipCounter = 1;
function nextIp() { return `198.51.100.${(ipCounter++ % 230) + 1}`; }

function synth(boss, start) {
  return Buffer.from(
    `${start}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${start}  ZONE_CHANGE,1,"Loot Test Zone",1\n` +
      `${start}  ENCOUNTER_START,1,"${boss}",1,5,1\n` +
      `${start}  SWING_DAMAGE,Player-1,"Alice",0x511,0x80000000,Creature-1,"${boss}",0xa48,0x80,1,2,3\n` +
      `${start}  ENCOUNTER_END,1,"${boss}",1,5,1,60000\n`,
    "utf8",
  );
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

async function seedRaid(pulls) {
  const raidId = crypto.randomBytes(16).toString("hex");
  for (let i = 0; i < pulls.length; i++) {
    const raw = synth(pulls[i].boss, pulls[i].start);
    const headers = summaryHeadersFor(raw, EDIT_KEY);
    headers["CF-Connecting-IP"] = nextIp();
    const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${i + 1}`, {
      method: "PUT",
      headers,
      body: zlib.gzipSync(raw),
    });
    assert.equal(res.status, 201, await res.text());
  }
  return raidId;
}

async function putLoot(raidId, items) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/loot`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Edit-Key": EDIT_KEY, "CF-Connecting-IP": nextIp() },
    body: JSON.stringify({ v: 1, items }),
  });
  assert.equal(res.status, 200, await res.text());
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

function inventedLoot() {
  return [
    item({ id: 1, name: "Blue Boss Drop", quality: 3, rollAt: 1000, pull: 1 }),
    item({
      id: 2, name: "Green Passed", quality: 2, rollAt: 2000, pull: 1, winner: null,
      players: [
        { name: "Alice", class: "mage", choice: "pass", roll: null },
        { name: "Bob", class: "warrior", choice: "pass", roll: null },
      ],
    }),
    item({
      id: 3, name: "Purple Rolling", quality: 4, rollAt: Date.now() - 30000, pull: 2, winner: null,
      players: [{ name: "Cara", class: "priest", choice: "need", roll: null }],
    }),
    item({
      id: 7, name: "Old Rolling", quality: 3, rollAt: Date.now() - 3 * 24 * 60 * 60 * 1000, pull: 2, winner: null,
      players: [{ name: "Cara", class: "priest", choice: "need", roll: null }],
    }),
    item({
      id: 4, name: "Orange No Winner", quality: 5, rollAt: 4000, pull: 2, winner: null,
      players: [
        { name: "Dan", class: "rogue", choice: "greed", roll: 55 },
        { name: "Eve", class: "hunter", choice: "greed", roll: 55 },
      ],
    }),
    item({
      id: 5, name: 'Hostile <img src=x onerror=alert(1)> & "quote"', quality: 3, rollAt: 5000, pull: 2,
      winner: "Alice",
      players: [
        { name: "Bob", class: "warrior", choice: "greed", roll: 12 },
        { name: "Alice", class: "mage", choice: "need", roll: 99 },
        { name: "<b>Evil</b>", class: null, choice: "pass", roll: null },
      ],
    }),
    item({
      id: 6, name: "Trash Ring", quality: 2, rollAt: 6000, pull: null, winner: "Bob",
      players: [{ name: "Bob", class: "warrior", choice: "greed", roll: 61 }],
    }),
  ];
}

async function waitFor(fn, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() > deadline) throw new Error("timed out: " + label);
    await sleep(60);
  }
}

async function openReport(raidId, hash = "#pull=1") {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raidId}${hash}` });
  await waitFor(
    () => cdp.evaluate("document.readyState === 'complete' && !!document.getElementById('summary') && !!document.querySelector('#summary .fight-title')"),
    "report loaded",
  );
}

test("loot tab, boss drops, roll details, filters, escaping and phone layout", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const raidId = await seedRaid([
    { boss: "First Boss", start: "11/16/2026 20:00:00.000" },
    { boss: "Second Boss", start: "11/16/2026 20:10:00.000" },
  ]);
  await putLoot(raidId, inventedLoot());
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await openReport(raidId, "#pull=2");

  const pullLoot = await waitFor(
    () => cdp.evaluate(`(function () {
      var el = document.getElementById('pull-loot');
      var tab = document.getElementById('tab-btn-loot');
      return !el.hidden && !tab.hidden ? { text: el.innerText, html: el.innerHTML } : null;
    })()`),
    "boss drops visible",
  );
  assert.ok(pullLoot.text.includes("Purple Rolling"));
  assert.ok(pullLoot.text.includes("Still rolling"));
  assert.ok(pullLoot.text.includes("Orange No Winner"));
  assert.ok(pullLoot.text.includes("No winner"));
  assert.ok(pullLoot.text.includes("Old Rolling"));
  assert.ok(pullLoot.text.includes("No winner recorded"));
  const rollingStates = await cdp.evaluate(`(function () {
    var rows = Array.from(document.querySelectorAll('#pull-loot .loot-item')).map(function (b) { return b.innerText; });
    return { recent: rows.find(function (r) { return r.indexOf('Purple Rolling') !== -1; }) || '', old: rows.find(function (r) { return r.indexOf('Old Rolling') !== -1; }) || '' };
  })()`);
  assert.ok(rollingStates.recent.includes("Still rolling"), rollingStates.recent);
  assert.ok(rollingStates.old.includes("No winner recorded"), rollingStates.old);
  assert.ok(!rollingStates.old.includes("Still rolling"), rollingStates.old);
  assert.ok(pullLoot.text.includes('Hostile <img src=x onerror=alert(1)> & "quote"'));
  assert.ok(pullLoot.text.includes("Alice"));
  assert.equal(await cdp.evaluate("document.querySelectorAll('#pull-loot img, #pull-loot script').length"), 0);

  const classes = await cdp.evaluate(`(function () {
    var q = document.querySelector('#pull-loot .loot-q-3');
    var w = document.querySelector('#pull-loot .loot-winner.cls-mage');
    return {
      q: q ? getComputedStyle(q).color : '',
      w: w ? getComputedStyle(w).color : '',
      qcls: q ? q.className : '',
      wcls: w ? w.className : ''
    };
  })()`);
  assert.ok(classes.qcls.includes("loot-q-3"));
  assert.ok(classes.wcls.includes("cls-mage"));
  assert.notEqual(classes.q, "rgb(230, 232, 236)");

  // Switch to the Loot tab while a boss is selected: filtered to that boss.
  await cdp.evaluate("document.getElementById('tab-btn-loot').click()");
  await waitFor(() => cdp.evaluate("!document.getElementById('tab-loot').hidden && document.getElementById('loot-body').innerText.includes('Second Boss')"), "loot tab pull filter");
  const filtered = await cdp.evaluate("document.getElementById('loot-body').innerText");
  assert.ok(filtered.includes("Purple Rolling"));
  assert.ok(filtered.includes("Orange No Winner"));
  assert.ok(!filtered.includes("Blue Boss Drop"));
  assert.ok(!filtered.includes("Trash Ring"));

  // Expand the hostile item: players sorted highest roll first, text only.
  await cdp.evaluate(`(function () {
    var buttons = Array.from(document.querySelectorAll('#loot-body .loot-item'));
    var btn = buttons.find(function (b) { return b.textContent.indexOf('Hostile') !== -1; });
    btn.click();
  })()`);
  await waitFor(() => cdp.evaluate("!!document.querySelector('#loot-body .loot-detail:not([hidden])')"), "detail expanded");
  const detail = await cdp.evaluate(`(function () {
    var d = document.querySelector('#loot-body .loot-detail:not([hidden])');
    var rows = Array.from(d.querySelectorAll('.loot-player-row')).map(function (r) { return r.innerText; });
    var title = document.querySelector('#loot-body .loot-item[aria-expanded="true"]');
    return {
      rows: rows,
      text: d.innerText,
      html: d.innerHTML,
      expanded: title ? title.getAttribute('aria-expanded') : null,
      imgs: d.querySelectorAll('img').length,
      firstFocusable: document.querySelector('#loot-body .loot-item').tagName
    };
  })()`);
  assert.equal(detail.expanded, "true");
  assert.equal(detail.imgs, 0);
  assert.ok(detail.text.includes("<b>Evil</b>"));
  assert.ok(detail.text.includes("99"));
  assert.ok(detail.rows.length === 3);
  const iAlice = detail.rows.findIndex((r) => r.includes("Alice"));
  const iBob = detail.rows.findIndex((r) => r.includes("Bob"));
  const iEvil = detail.rows.findIndex((r) => r.includes("Evil"));
  assert.ok(iAlice < iBob && iBob < iEvil, detail.rows.join(" | "));
  assert.ok(detail.html.indexOf("Alice") < detail.html.indexOf("Bob"));

  // Session-wide overview Loot tab: all bosses in kill order, then Trash and other.
  await cdp.evaluate("document.getElementById('overview-button').click()");
  await cdp.waitFor('location.hash === "#overview/loot"');
  await waitFor(() => cdp.evaluate("document.getElementById('tab-loot').hidden === false && document.getElementById('loot-body').innerText.includes('First Boss')"), "session loot");
  const sessionText = await cdp.evaluate("document.getElementById('loot-body').innerText");
  const iFirst = sessionText.indexOf("First Boss");
  const iSecond = sessionText.indexOf("Second Boss");
  const iTrash = sessionText.indexOf("Trash and other");
  assert.ok(iFirst !== -1 && iSecond !== -1 && iTrash !== -1);
  assert.ok(iFirst < iSecond && iSecond < iTrash, sessionText);
  assert.ok(sessionText.includes("All passed"));
  assert.ok(sessionText.includes("Blue Boss Drop"));
  assert.ok(sessionText.includes("Trash Ring"));
  assert.ok(sessionText.includes("All passed"));
  assert.ok(sessionText.includes("Still rolling"));
  assert.ok(sessionText.includes("No winner recorded"));
  assert.ok(sessionText.includes("Old Rolling"));
  assert.ok(sessionText.includes("No winner"));

  // Selecting a boss filters again.
  await cdp.evaluate("document.querySelector('.rail-pull[data-pull=\"1\"]').click()");
  await waitFor(() => cdp.evaluate("document.querySelector('#summary .fight-title').textContent === 'First Boss' && document.getElementById('loot-body').innerText.includes('First Boss') && !document.getElementById('loot-body').innerText.includes('Second Boss')"), "boss filter");
  const bossOne = await cdp.evaluate("document.getElementById('loot-body').innerText");
  assert.ok(bossOne.includes("Blue Boss Drop"));
  assert.ok(bossOne.includes("All passed"));
  assert.ok(!bossOne.includes("Trash Ring"));
  // Pull view also shows that kill's drops with winner.
  const oneDrops = await cdp.evaluate("document.getElementById('pull-loot').innerText");
  assert.ok(oneDrops.includes("Blue Boss Drop"));
  assert.ok(oneDrops.includes("Alice"));

  // Phone layout has no horizontal overflow and keeps the loot controls visible.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await sleep(150);
  const phone = await cdp.evaluate(`({
    scrollW: document.documentElement.scrollWidth,
    innerW: window.innerWidth,
    tabVisible: !document.getElementById('tab-btn-loot').hidden,
    bodyHasText: document.getElementById('loot-body').innerText.includes('Blue Boss Drop')
  })`);
  assert.ok(phone.scrollW <= phone.innerW + 2, `${phone.scrollW} > ${phone.innerW}`);
  assert.equal(phone.tabVisible, true);
  assert.equal(phone.bodyHasText, true);
});

test("no-loot report hides the tab; live loot arrives on version change without refetch spam", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const raidId = await seedRaid([{ boss: "Live Loot Boss", start: "11/16/2026 21:00:00.000" }]);
  const trap = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(function () {
      var realFetch = window.fetch;
      window.__lootFetches = [];
      window.fetch = function (input, init) {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        if (/\\/api\\/raids\\/[0-9a-f]{32}\\/loot/.test(url)) window.__lootFetches.push(url);
        return realFetch.apply(this, arguments);
      };
    })();`,
  });
  try {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await openReport(raidId, "#pull=1");
    await waitFor(() => cdp.evaluate("document.getElementById('tab-btn-loot').hidden === true && document.getElementById('status').textContent.indexOf('Pulls: 1') !== -1"), "no loot tab hidden");
    assert.equal(await cdp.evaluate("window.__lootFetches.length"), 0);

    // Focus refresh with no loot version change does not fetch loot.
    await cdp.evaluate("window.dispatchEvent(new Event('focus')); true");
    await sleep(400);
    assert.equal(await cdp.evaluate("window.__lootFetches.length"), 0);

    await putLoot(raidId, [item({ id: 9, name: "Late Loot", pull: 1, rollAt: 9000 })]);
    await cdp.evaluate("window.dispatchEvent(new Event('focus')); true");
    await waitFor(() => cdp.evaluate("document.getElementById('tab-btn-loot').hidden === false && document.getElementById('pull-loot').innerText.includes('Late Loot')"), "live loot");
    assert.equal(await cdp.evaluate("window.__lootFetches.length"), 1);
    assert.equal(await cdp.evaluate("document.getElementById('tab-btn-loot').textContent"), "Loot");
    await cdp.evaluate("document.querySelector('#pull-loot .loot-item').click()");
    await waitFor(() => cdp.evaluate("!!document.querySelector('#pull-loot .loot-detail:not([hidden])')"), "expanded before update");

    // Another refresh with the same loot version does not fetch again.
    await cdp.evaluate("window.dispatchEvent(new Event('focus')); true");
    await sleep(400);
    assert.equal(await cdp.evaluate("window.__lootFetches.length"), 1);

    // A changed version fetches once more and updates in place, keeping the
    // expanded item open.
    await putLoot(raidId, [item({ id: 9, name: "Late Loot", rollId: null, pull: 1, rollAt: 9000 }), item({ id: 10, name: "Second Late", rollId: null, pull: 1, rollAt: 10000 })]);
    await cdp.evaluate("window.dispatchEvent(new Event('focus')); true");
    await waitFor(() => cdp.evaluate("document.getElementById('pull-loot').innerText.includes('Second Late') && document.getElementById('pull-loot').innerText.includes('Late Loot')"), "loot update keeps old");
    assert.equal(await cdp.evaluate("window.__lootFetches.length"), 2);
    const stillOpen = await cdp.evaluate(`(function () {
      var open = document.querySelector('#pull-loot .loot-item[aria-expanded="true"]');
      return { text: open ? open.innerText : '', detail: !!document.querySelector('#pull-loot .loot-detail:not([hidden])') };
    })()`);
    assert.ok(stillOpen.text.includes("Late Loot"), stillOpen.text);
    assert.equal(stillOpen.detail, true);
  } finally {
    if (trap && trap.identifier) await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: trap.identifier }).catch(() => {});
  }
});

test("loot tab groups unlogged-kill sources by name and roll time with a note, keeping trash last", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const raidId = await seedRaid([
    { boss: "First Test Boss", start: "11/16/2026 20:00:00.000" },
    { boss: "Second Test Boss", start: "11/16/2026 20:10:00.000" },
    { boss: "Third Test Boss", start: "11/16/2026 20:20:00.000" },
  ]);
  const ts = (h, m, s) => Date.UTC(2026, 10, 16, h, m, s);
  const items = [
    item({ id: 201, name: "First Drop", quality: 3, rollAt: ts(20, 1, 2), pull: 1 }),
    item({
      id: 202, name: "Unlogged Drop", quality: 4, rollAt: ts(20, 5, 0), pull: null, source: "Unlogged <b>Boss</b>",
      winner: "Alice", players: [{ name: "Alice", class: "mage", choice: "need", roll: 88 }],
    }),
    item({
      id: 203, name: "Twin Source Drop One", quality: 3, rollAt: ts(20, 6, 0), pull: null, source: "Twin Source",
      winner: "Alice", players: [{ name: "Alice", class: "mage", choice: "need", roll: 77 }],
    }),
    item({
      id: 204, name: "Twin Source Drop Two", quality: 3, rollAt: ts(20, 8, 30), pull: null, source: "Twin Source",
      winner: "Bob", players: [{ name: "Bob", class: "warrior", choice: "greed", roll: 66 }],
    }),
    item({ id: 205, name: "Second Drop", quality: 3, rollAt: ts(20, 11, 2), pull: 2 }),
    item({ id: 206, name: "Third Drop", quality: 3, rollAt: ts(20, 21, 2), pull: 3 }),
    item({ id: 207, name: "Plain Trash", quality: 2, rollAt: ts(20, 30, 0), pull: null, source: null }),
  ];
  await putLoot(raidId, items);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await openReport(raidId, "#pull=1");
  await waitFor(() => cdp.evaluate("document.getElementById('tab-btn-loot').hidden === false"), "loot tab visible");
  // Pull drop section does not include unlogged source items, and no boss rail
  // entry is created for them.
  const pull = await cdp.evaluate(`({
    drops: document.getElementById('pull-loot').innerText,
    rail: Array.from(document.querySelectorAll('.rail-pull')).map(function (e) { return e.innerText; }).join(' | '),
    railCount: document.querySelectorAll('.rail-pull').length
  })`);
  assert.ok(pull.drops.includes("First Drop"));
  assert.ok(!pull.drops.includes("Unlogged Drop"));
  assert.equal(pull.railCount, 3);
  assert.ok(!pull.rail.includes("Unlogged"));
  assert.ok(!pull.rail.includes("Twin Source"));

  // Selecting the Loot tab on a pull filters to that boss, excluding sources.
  await cdp.evaluate("document.getElementById('tab-btn-loot').click()");
  await waitFor(() => cdp.evaluate("document.getElementById('loot-body').innerText.includes('First Drop')"), "filtered loot tab");
  const filtered = await cdp.evaluate("document.getElementById('loot-body').innerText");
  assert.ok(!filtered.includes("Unlogged Drop"));
  assert.ok(!filtered.includes("Twin Source Drop"));

  // Session-wide overview Loot places source groups by roll time among bosses and Trash last.
  await cdp.evaluate("document.getElementById('overview-button').click()");
  await cdp.waitFor('location.hash === "#overview/loot"');
  await waitFor(() => cdp.evaluate("document.getElementById('tab-loot').hidden === false && document.getElementById('loot-body').innerText.includes('Plain Trash')"), "session loot");
  const info = await cdp.evaluate(`(function () {
    var groups = Array.from(document.querySelectorAll('#loot-body .loot-group')).map(function (g) {
      return {
        boss: g.querySelector('.loot-boss') ? g.querySelector('.loot-boss').textContent : '',
        note: g.querySelector('.loot-source-note') ? g.querySelector('.loot-source-note').textContent : '',
        text: g.innerText,
        imgs: g.querySelectorAll('img, b').length
      };
    });
    return { groups: groups, body: document.getElementById('loot-body').innerText };
  })()`);
  const names = info.groups.map((g) => g.boss);
  assert.deepEqual(names, [
    "First Test Boss",
    "Unlogged <b>Boss</b>",
    "Twin Source",
    "Twin Source",
    "Second Test Boss",
    "Third Test Boss",
    "Trash and other",
  ]);
  assert.equal(info.groups[1].note, "not in combat log");
  assert.equal(info.groups[2].note, "not in combat log");
  assert.ok(info.groups[2].text.includes("Twin Source Drop One"));
  assert.ok(info.groups[3].text.includes("Twin Source Drop Two"));
  assert.equal(info.groups[4].note, "");
  assert.equal(info.groups[6].note, "");
  assert.equal(info.groups[1].imgs, 0, "source name escaped as text");
  assert.ok(info.body.indexOf("First Test Boss") < info.body.indexOf("Unlogged <b>Boss</b>"));
  assert.ok(info.body.indexOf("Unlogged <b>Boss</b>") < info.body.indexOf("Twin Source Drop One"));
  assert.ok(info.body.indexOf("Second Test Boss") < info.body.indexOf("Trash and other"));
});

test("unrolled loot with a receiver and no players shows Received, no roll", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const raidId = await seedRaid([{ boss: "Unrolled Boss", start: "11/16/2026 21:00:00.000" }]);
  await putLoot(raidId, [
    item({ id: 21, name: "Unrolled Relic", quality: 3, rollAt: 5000, pull: 1, rollId: null, winner: "Alice", players: [] }),
  ]);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await openReport(raidId, "#pull=1");
  await waitFor(() => cdp.evaluate("document.getElementById('pull-loot').innerText.includes('Unrolled Relic')"), "unrolled loot visible");
  const collapsed = await cdp.evaluate("document.getElementById('pull-loot').innerText");
  assert.ok(collapsed.includes("Alice"), collapsed);
  assert.ok(!collapsed.includes("Still rolling"), collapsed);
  await cdp.evaluate("document.querySelector('#pull-loot .loot-item').click()");
  await waitFor(() => cdp.evaluate("!!document.querySelector('#pull-loot .loot-detail:not([hidden])')"), "unrolled detail expanded");
  const detail = await cdp.evaluate("document.querySelector('#pull-loot .loot-detail:not([hidden])').innerText");
  assert.ok(detail.includes("Received, no roll"), detail);
  assert.ok(!detail.includes("No rolls recorded"), detail);
  assert.ok(!detail.includes("Still rolling"), detail);
});
