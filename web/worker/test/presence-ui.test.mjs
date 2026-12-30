// Browser tests for the live placeholder row: list order, no link, class
// colours, timer ticking with a wrong viewer clock, screen-reader silence,
// same-step transition to a report row, HTML as text and 390px layout.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker } from "./server.mjs";

const hasChromium = chromiumAvailable();
let server;
let browser;
let cdp;
let ipN = 1;
const created = [];

function hit() { return crypto.randomBytes(16).toString("hex"); }
function nextIp() { return `198.51.100.${(ipN++ % 240) + 5}`; }
function sha256(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }

function body(raid, overrides = {}) {
  return {
    raid,
    map: 101,
    zone: "Invented Keep",
    visit: 1,
    state: "waiting",
    boss: "",
    encounter: 0,
    roster: [
      ["Thraxx", "warrior"],
      ["Mírelle", "priest"],
      ["Kael'thar", "hunter"],
    ],
    fightMs: 0,
    uploaded: false,
    ...overrides,
  };
}

async function putPresence(id, key, data) {
  const res = await fetch(`${server.base}/api/presence/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": nextIp(), "X-Edit-Key": key },
    body: JSON.stringify(data),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

async function deletePresence(id, key) {
  const res = await fetch(`${server.base}/api/presence/${id}`, {
    method: "DELETE",
    headers: { "CF-Connecting-IP": nextIp(), "X-Edit-Key": key },
  });
  assert.equal(res.status, 200);
}

function synth(boss, id = 1) {
  const ts = "11/16/2026 20:00:00.000";
  return Buffer.from(
    `${ts}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${ts}  ZONE_CHANGE,101,"Invented Keep",1\n` +
      `${ts}  ENCOUNTER_START,${id},"${boss}",1,5,101\n` +
      `${ts}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
      `${ts}  ENCOUNTER_END,${id},"${boss}",1,5,1,60000\n`,
    "utf8",
  );
}

async function upload(raidId, n, key, boss, presenceId) {
  const raw = synth(boss, n);
  const headers = {
    "Content-Type": "application/gzip",
    "CF-Connecting-IP": nextIp(),
    "X-Edit-Key": key,
    "X-Pull-Result": "kill",
    "X-Pull-Duration-Ms": "60000",
    "X-Pull-End": "1",
    "X-Pull-Fingerprint": sha256(raw),
  };
  if (presenceId) headers["X-Presence-Id"] = presenceId;
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT", headers, body: zlib.gzipSync(raw),
  });
  assert.equal(res.status, 201, await res.clone().text());
}

function installRefreshTrap() {
  return cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(function () {
      var realTimeout = window.setTimeout;
      window.__refresh = { fn: null };
      window.setTimeout = function (fn, ms) {
        if (ms === 30000 || ms === 60000) {
          window.__refresh.fn = fn;
          return 0;
        }
        return realTimeout.call(window, fn, ms);
      };
      window.__fireRefresh = function () {
        var fn = window.__refresh.fn;
        window.__refresh.fn = null;
        if (fn) fn();
        return !!fn;
      };
    })();`,
  });
}

before(async () => {
  if (!hasChromium) return;
  server = await startWorker();
  browser = await launchChromium();
  cdp = browser.cdp;
});

after(async () => {
  if (browser) await browser.close();
  if (server) {
    for (const [id, key] of created) await deletePresence(id, key).catch(() => {});
    await server.stop();
  }
});

test("placeholder rows: waiting, fighting timer, transition to report, HTML as text and mobile layout", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const trap = await installRefreshTrap();
  try {
    const idA = hit();
    const keyA = hit();
    const raidA = hit();
    const idB = hit();
    const keyB = hit();
    const raidB = hit();
    created.push([idA, keyA], [idB, keyB]);
    const evilZone = `<img src=x onerror="window.__xss=1"> Keep`;
    const evilBoss = `<b onmouseover="window.__xss=2">Boss</b>`;
    await putPresence(idA, keyA, body(raidA, { zone: evilZone, roster: [["Thraxx", "warrior"], ["Mírelle", "priest"]] }));
    await putPresence(idB, keyB, body(raidB, { zone: "Zeta Keep", map: 202, state: "fighting", boss: evilBoss, encounter: 88 }));

    await cdp.send("Page.navigate", { url: server.base + "/" });
    await cdp.waitFor(
      "document.readyState === 'complete' && document.getElementById('sessions-loading').hidden === true && document.querySelectorAll('#sessions-list .session-placeholder-item').length === 2",
      { timeout: 15000, label: "placeholders loaded" },
    );

    const initial = await cdp.evaluate(`(function () {
      var items = Array.from(document.querySelectorAll('#sessions-list .session-item'));
      var a = document.querySelector('#sessions-list .session-placeholder-item[data-presence-id="${idA}"]');
      var b = document.querySelector('#sessions-list .session-placeholder-item[data-presence-id="${idB}"]');
      var timer = b ? b.querySelector('.live-fight-timer') : null;
      return {
        count: items.length,
        ids: items.map(function (li) { return li.dataset.presenceId; }),
        aTag: a ? a.querySelector('.session-card').tagName : '',
        aAnchors: a ? a.querySelectorAll('a').length : -1,
        aBadge: a ? a.querySelector('.live-badge').textContent : '',
        aZone: a ? a.querySelector('.session-zone').textContent : '',
        aStatus: a ? a.querySelector('.session-live-status').textContent : '',
        aRoster: a ? Array.from(a.querySelectorAll('.roster-player')).map(function (x) { return [x.querySelector('.roster-name').textContent, x.className]; }) : [],
        aInjected: a ? a.querySelectorAll('img[src="x"], b').length : -1,
        aLinkText: a ? a.textContent.indexOf('Open report') : -1,
        bStatus: b ? b.querySelector('.session-live-status').textContent : '',
        bBossText: b ? b.querySelector('.live-fight-name').textContent : '',
        bBossChild: b ? b.querySelectorAll('.live-fight-name b').length : -1,
        timerHidden: timer ? timer.getAttribute('aria-hidden') : null,
        liveRegions: b ? b.querySelectorAll('[aria-live]').length : -1,
        timerText: timer ? timer.textContent : '',
        beforeTick: 0,
      };
    })()`);
    assert.equal(initial.count, 2);
    assert.deepEqual(initial.ids, [idA, idB], "placeholders at top, stable zone order");
    assert.equal(initial.aTag, "DIV", "placeholder is not an anchor");
    assert.equal(initial.aAnchors, 0, "placeholder has no link");
    assert.equal(initial.aBadge, "LIVE");
    assert.equal(initial.aZone, evilZone, "HTML rendered as text");
    assert.equal(initial.aInjected, 0, "no injected elements or non-class-icon images");
    assert.match(initial.aStatus, /waiting for first boss/);
    assert.deepEqual(initial.aRoster.map((x) => x[0]), ["Mírelle", "Thraxx"]);
    assert.ok(initial.aRoster[0][1].includes("cls-priest"));
    assert.ok(initial.aRoster[1][1].includes("cls-warrior"));
    assert.equal(initial.aLinkText, -1, "no Open report on placeholder");
    assert.match(initial.bStatus, /fighting/);
    assert.equal(initial.bBossText, evilBoss, "boss HTML rendered as text");
    assert.equal(initial.bBossChild, 0, "no injected boss element");
    assert.equal(initial.timerHidden, "true", "ticking timer hidden from screen readers");
    assert.equal(initial.liveRegions, 0, "no aria-live timer announcements");
    assert.match(initial.timerText, /^\d+:\d\d$/);

    // A wildly wrong viewer clock must not affect the running timer.
    await cdp.evaluate(`(function () { window.__phB = document.querySelector('#sessions-list .session-placeholder-item[data-presence-id="${idB}"]'); Date.now = function () { return 0; }; return true; })()`);
    await sleep(1600);
    const ticked = await cdp.evaluate(`(function () {
      var b = document.querySelector('#sessions-list .session-placeholder-item[data-presence-id="${idB}"]');
      return { text: b.querySelector('.live-fight-timer').textContent, sameLi: b === window.__phB };
    })()`);
    assert.notEqual(ticked.text, initial.timerText, "timer ticks locally");
    assert.equal(ticked.sameLi, true, "quiet update does not replace the row");

    // Transition B to a report in the same refresh: no duplicate row.
    await upload(raidB, 1, keyB, evilBoss, idB);
    await cdp.evaluate("window.__fireRefresh()");
    await cdp.waitFor(
      `document.querySelector('#sessions-list .session-item[data-raid-id="${raidB}"] .live-fight-name') !== null && document.querySelector('#sessions-list .session-placeholder-item[data-presence-id="${idB}"]') === null`,
      { timeout: 15000, label: "placeholder became report row" },
    );
    const transitioned = await cdp.evaluate(`(function () {
      var ph = document.querySelector('#sessions-list .session-placeholder-item[data-presence-id="${idB}"]');
      var row = document.querySelector('#sessions-list .session-item[data-raid-id="${raidB}"]');
      var all = Array.from(document.querySelectorAll('#sessions-list .session-item'));
      return {
        phGone: ph === null,
        rowLink: !!row.querySelector('a.session-card'),
        fighting: row.querySelector('.live-fight-name') ? row.querySelector('.live-fight-name').textContent : '',
        status: row.querySelector('.session-live-status') ? row.querySelector('.session-live-status').textContent : '',
        rowCount: all.filter(function (li) { return li.dataset.raidId === '${raidB}' || li.dataset.presenceId === '${idB}'; }).length,
        timerHidden: row.querySelector('.live-fight-timer') ? row.querySelector('.live-fight-timer').getAttribute('aria-hidden') : null,
        bossInjected: row.querySelectorAll('.live-fight-name b').length,
      };
    })()`);
    assert.equal(transitioned.phGone, true);
    assert.equal(transitioned.rowLink, true);
    assert.equal(transitioned.fighting, evilBoss);
    assert.match(transitioned.status, /fighting/);
    assert.equal(transitioned.rowCount, 1, "never both placeholder and report row");
    assert.equal(transitioned.timerHidden, "true");
    assert.equal(transitioned.bossInjected, 0);

    // Second boss shows on the report row, still no second placeholder.
    await putPresence(idB, keyB, body(raidB, { state: "fighting", boss: "Second <Boss>", encounter: 89 }));
    await cdp.evaluate("window.__fireRefresh()");
    await cdp.waitFor(
      `document.querySelector('#sessions-list .session-item[data-raid-id="${raidB}"] .live-fight-name').textContent === 'Second <Boss>'`,
      { timeout: 10000, label: "second boss on report row" },
    );
    assert.equal(await cdp.evaluate(`document.querySelectorAll('#sessions-list .session-placeholder-item[data-presence-id="${idB}"]').length`), 0);

    // 390px wide: placeholder, roster and report row fit without sideways scroll.
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(150);
    const phone = await cdp.evaluate(`(function () {
      var a = document.querySelector('#sessions-list .session-placeholder-item[data-presence-id="${idA}"]');
      var r = document.querySelector('#sessions-list .session-item[data-raid-id="${raidB}"]');
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        phRect: a.getBoundingClientRect().width,
        rowRect: r.getBoundingClientRect().width,
      };
    })()`);
    assert.ok(phone.scrollWidth <= phone.innerWidth + 1, `no sideways scroll: ${phone.scrollWidth} > ${phone.innerWidth}`);
    assert.ok(phone.phRect <= phone.innerWidth && phone.rowRect <= phone.innerWidth);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    // WAITING placeholder without a dungeon name has no .session-zone.
    await putPresence(idA, keyA, body(raidA, { zone: "" }));
    await cdp.evaluate("window.__fireRefresh()");
    await cdp.waitFor(
      `document.querySelector('#sessions-list .session-placeholder-item[data-presence-id="${idA}"] .session-zone') === null`,
      { timeout: 10000, label: "nameless placeholder" },
    );
    const nameless = await cdp.evaluate(`(function () {
      var li = document.querySelector('#sessions-list .session-placeholder-item[data-presence-id="${idA}"]');
      return { status: li.querySelector('.session-live-status').textContent, text: li.textContent, xss: window.__xss };
    })()`);
    assert.equal(nameless.status, "live, waiting for first boss");
    assert.equal(nameless.xss, undefined, "HTML names never executed");
    await deletePresence(idA, keyA).catch(() => {});
    await deletePresence(idB, keyB).catch(() => {});
  } finally {
    if (trap && trap.identifier) await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: trap.identifier }).catch(() => {});
  }
});

test("unattached placeholder hides the older report live badge", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const raidId = hit();
  const key = hit();
  const id = hit();
  created.push([id, key]);
  await upload(raidId, 1, key, "Old Boss", undefined);
  const hb = await fetch(`${server.base}/api/raids/${raidId}/heartbeat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": nextIp(), "X-Edit-Key": key },
    body: JSON.stringify({ state: "live" }),
  });
  assert.equal(hb.status, 200);
  await putPresence(id, key, body(raidId, {
    zone: "New Visit Keep",
    state: "fighting",
    boss: "New Visit Boss",
    encounter: 5,
  }));
  await cdp.send("Page.navigate", { url: server.base + "/" });
  await cdp.waitFor(
    `document.getElementById('sessions-loading').hidden === true && !!document.querySelector('#sessions-list .session-placeholder-item[data-presence-id="${id}"]') && !!document.querySelector('#sessions-list .session-item[data-raid-id="${raidId}"]')`,
    { timeout: 15000, label: "placeholder and old report loaded" },
  );
  const state = await cdp.evaluate(`(function () {
    var ph = document.querySelector('#sessions-list .session-placeholder-item[data-presence-id="${id}"]');
    var row = document.querySelector('#sessions-list .session-item[data-raid-id="${raidId}"]');
    return {
      phLive: !ph.querySelector('.live-badge').hidden,
      rowLive: !row.querySelector('.live-badge').hidden,
      rowHiddenAttr: row.querySelector('.live-badge').hidden,
      rowZone: row.querySelector('.session-zone').textContent,
      phZone: ph.querySelector('.session-zone').textContent,
    };
  })()`);
  assert.equal(state.phLive, true, "placeholder live");
  assert.equal(state.rowLive, false, "older report not also live");
  assert.equal(state.rowHiddenAttr, true);
  assert.equal(state.phZone, "New Visit Keep");
  assert.equal(state.rowZone, "Invented Keep");
  await deletePresence(id, key);
});
