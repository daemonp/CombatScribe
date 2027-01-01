// Home session list: live status, last boss text, live-first sorting, roster
// chips with expansion, quiet refresh and 390px layout.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker } from "./server.mjs";
import { encodeRosterHeader } from "../src/roster.ts";

const hasChromium = chromiumAvailable();
const CLASSES = ["warrior", "paladin", "hunter", "rogue", "priest", "shaman", "mage", "warlock", "druid"];

let server;
let browser;
let cdp;

function logTs(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.000`;
}

function synth(zone, boss, startMs, dur = 60000, success = 1) {
  const ts = logTs(startMs);
  return Buffer.from(
    `${ts}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${ts}  ZONE_CHANGE,1,"${zone}",1\n` +
      `${ts}  ENCOUNTER_START,100,"${boss}",1,5,1\n` +
      `${ts}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
      `${logTs(startMs + dur)}  ENCOUNTER_END,100,"${boss}",1,5,${success},${dur}\n`,
    "utf8",
  );
}

function names(count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const letter = String.fromCharCode(65 + (i % 26));
    out.push(i === 1 ? "Mírelle" : i === 0 ? "Thraxx" : `Hero${letter}${"x".repeat(Math.floor(i / 26))}`);
  }
  return out;
}

function rosterFor(count) {
  return names(count).map((name, i) => ({ name, class: CLASSES[i % CLASSES.length] }));
}

let ip = 1;
async function seedSession({ zone, boss, startMs, dur, success, rosterCount = 0, key = crypto.randomBytes(16).toString("hex") }) {
  const raidId = crypto.randomBytes(16).toString("hex");
  const raw = synth(zone, boss, startMs, dur, success);
  const roster = rosterFor(rosterCount);
  const headers = {
    "Content-Type": "application/gzip",
    "CF-Connecting-IP": `198.51.100.${(ip++ % 200) + 20}`,
    "X-Edit-Key": key,
    "X-Pull-Result": success ? "kill" : "wipe",
    "X-Pull-Duration-Ms": String(dur),
    "X-Pull-End": "1",
    "X-Pull-Fingerprint": crypto.createHash("sha256").update(raw).digest("hex"),
  };
  if (roster.length > 0) headers["X-Pull-Roster"] = encodeRosterHeader(roster);
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, {
    method: "PUT",
    headers,
    body: zlib.gzipSync(raw),
  });
  assert.equal(res.status, 201, await res.clone().text());
  await res.text();
  return { raidId, key };
}

async function heartbeat(raidId, key, state) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/heartbeat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Edit-Key": key },
    body: JSON.stringify({ state }),
  });
  assert.equal(res.status, 200, await res.text());
}

async function openHome() {
  await cdp.send("Page.navigate", { url: `${server.base}/` });
  await cdp.waitFor(
    "document.readyState === 'complete' && !!document.getElementById('sessions-list') && document.getElementById('sessions-loading').hidden === true && document.getElementById('sessions-list').children.length > 0",
    { timeout: 15000, label: "home sessions loaded" },
  );
}

function installRefreshTrap() {
  return cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(function () {
      var realTimeout = window.setTimeout;
      window.__refresh = { delay: null, fn: null, calls: [] };
      window.setTimeout = function (fn, ms) {
        if (ms === 30000 || ms === 60000) {
          window.__refresh.delay = ms;
          window.__refresh.fn = fn;
          window.__refresh.calls.push(ms);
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
  if (server) await server.stop();
});

test("live badge, last boss text, live-first sorting, rosters and expansion", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const now = Date.now();
  const live = await seedSession({ zone: "Live Raid", boss: "Live Boss", startMs: now - 20 * 60 * 1000, dur: 60 * 1000, rosterCount: 20 });
  await heartbeat(live.raidId, live.key, "live");
  const ended = await seedSession({ zone: "Ended Raid", boss: "Ended Boss", startMs: now - 8 * 60 * 1000, dur: 60 * 1000, rosterCount: 40 });
  await heartbeat(ended.raidId, ended.key, "live");
  await heartbeat(ended.raidId, ended.key, "ended");
  const finished = await seedSession({ zone: "Finished Raid", boss: "Finished Boss", startMs: now - 2 * 60 * 1000, dur: 60 * 1000, rosterCount: 5 });
  const noRoster = await seedSession({ zone: "Quiet Raid", boss: "Quiet Boss", startMs: now - 30 * 60 * 1000, dur: 60 * 1000, rosterCount: 0 });
  const trap = await installRefreshTrap();
  try {
    await openHome();
    // Live run first even though its start is older than a finished run.
    const order = await cdp.evaluate("Array.from(document.querySelectorAll('#sessions-list .session-item')).map(function (li) { return li.dataset.raidId; })");
    assert.equal(order[0], live.raidId, `live first: ${order.join(",")}`);
    assert.ok(order.indexOf(finished.raidId) < order.indexOf(noRoster.raidId));
    const liveCard = await cdp.evaluate(`(function () {
      var li = document.querySelector('#sessions-list .session-item[data-raid-id="${live.raidId}"]');
      var badge = li.querySelector('.live-badge');
      var last = li.querySelector('.live-last');
      var card = li.querySelector('a.session-card');
      return {
        badgeHidden: badge.hidden,
        badgeText: badge.textContent,
        lastHidden: last.hidden,
        lastText: last.textContent,
        rosterHead: li.querySelector('.session-roster-head').textContent,
        visibleChips: Array.from(li.querySelectorAll('.roster-player')).filter(function (el) { return !el.closest('[hidden]'); }).length,
        extraCount: li.querySelectorAll('.roster-extra .roster-player').length,
        toggleText: li.querySelector('.roster-toggle').textContent,
        toggleExpanded: li.querySelector('.roster-toggle').getAttribute('aria-expanded'),
        firstClass: li.querySelector('.roster-player').className,
        firstIcon: li.querySelector('.roster-player img').getAttribute('src'),
        cardTag: card.tagName,
        nestedAnchors: card.querySelectorAll('a').length
      };
    })()`);
    assert.equal(liveCard.badgeHidden, false);
    assert.equal(liveCard.badgeText, "LIVE");
    assert.match(liveCard.lastText, /^last boss \d+ min ago$/);
    assert.equal(liveCard.lastHidden, false);
    assert.equal(liveCard.rosterHead, "20 players");
    assert.equal(liveCard.visibleChips, 10);
    assert.equal(liveCard.extraCount, 10);
    assert.equal(liveCard.toggleText, "+10 more");
    assert.equal(liveCard.toggleExpanded, "false");
    assert.ok(liveCard.firstClass.includes("cls-druid") && liveCard.firstClass.includes("roster-player"));
    assert.equal(liveCard.firstIcon, "/assets/class-icons/druid.png");
    assert.equal(liveCard.cardTag, "A");
    assert.equal(liveCard.nestedAnchors, 0);

    // Expand accessibly and collapse again.
    await cdp.evaluate(`(function () { var t = document.querySelector('#sessions-list .session-item[data-raid-id="${live.raidId}"] .roster-toggle'); t.focus(); t.click(); return true; })()`);
    let exp = await cdp.evaluate(`(function () {
      var li = document.querySelector('#sessions-list .session-item[data-raid-id="${live.raidId}"]');
      var toggle = li.querySelector('.roster-toggle');
      var extra = li.querySelector('.roster-extra');
      return {
        expanded: toggle.getAttribute('aria-expanded'),
        controls: toggle.getAttribute('aria-controls'),
        extraId: extra.id,
        extraHidden: extra.hidden,
        toggleText: toggle.textContent,
        activeIsToggle: document.activeElement === toggle
      };
    })()`);
    assert.equal(exp.expanded, "true");
    assert.equal(exp.extraHidden, false);
    assert.equal(exp.toggleText, "Show fewer");
    assert.equal(exp.controls, exp.extraId);
    assert.equal(exp.activeIsToggle, true);
    await cdp.evaluate(`document.querySelector('#sessions-list .session-item[data-raid-id="${live.raidId}"] .roster-toggle').click(); true`);

    // Ended run is not live; 40-player run has 10 visible chunks and +30 more.
    const endedState = await cdp.evaluate(`(function () {
      var li = document.querySelector('#sessions-list .session-item[data-raid-id="${ended.raidId}"]');
      var fin = document.querySelector('#sessions-list .session-item[data-raid-id="${finished.raidId}"]');
      var quiet = document.querySelector('#sessions-list .session-item[data-raid-id="${noRoster.raidId}"]');
      var toggle = li.querySelector('.roster-toggle');
      return {
        badgeHidden: li.querySelector('.live-badge').hidden,
        lastHidden: li.querySelector('.live-last').hidden,
        toggleText: toggle.textContent,
        extraCount: li.querySelectorAll('.roster-extra .roster-player').length,
        finishedBadgeHidden: fin.querySelector('.live-badge').hidden,
        finishedRosterHead: fin.querySelector('.session-roster-head').textContent,
        quietHasRoster: !!quiet.querySelector('.session-roster')
      };
    })()`);
    assert.equal(endedState.badgeHidden, true);
    assert.equal(endedState.lastHidden, true);
    assert.equal(endedState.toggleText, "+30 more");
    assert.equal(endedState.extraCount, 30);
    assert.equal(endedState.finishedBadgeHidden, true);
    assert.equal(endedState.finishedRosterHead, "5 players");
    assert.equal(endedState.quietHasRoster, false);

    // Quiet refresh: another old run becomes live, focus and scroll stay put.
    await heartbeat(finished.raidId, finished.key, "live");
    await cdp.evaluate(`(function () {
      window.scrollTo(0, 120);
      var btn = document.querySelector('#sessions-list .session-item[data-raid-id="${live.raidId}"] .roster-toggle');
      btn.focus();
      return true;
    })()`);
    const beforeRefresh = await cdp.evaluate(`({ y: window.scrollY, cls: document.activeElement.className, raid: document.activeElement.closest('.session-item').dataset.raidId })`);
    await cdp.evaluate(`window.__fireRefresh()`);
    await cdp.waitFor(
      `document.querySelector('#sessions-list .session-item[data-raid-id="${finished.raidId}"] .live-badge').hidden === false`,
      { timeout: 10000, label: "quiet refresh live badge" },
    );
    const afterRefresh = await cdp.evaluate(`({ y: window.scrollY, cls: document.activeElement.className, raid: document.activeElement.closest('.session-item').dataset.raidId, firstTwo: Array.from(document.querySelectorAll('#sessions-list .session-item')).slice(0, 2).map(function (li) { return li.dataset.raidId; }) })`);
    assert.equal(afterRefresh.y, beforeRefresh.y, "scroll preserved");
    assert.equal(afterRefresh.raid, beforeRefresh.raid, "focus still on the same session");
    assert.equal(afterRefresh.cls, beforeRefresh.cls, "focus element kind preserved");
    assert.deepEqual(afterRefresh.firstTwo, [finished.raidId, live.raidId], "both live runs sorted first, newest start first");

    // Ending a live run makes the badge disappear on refresh.
    await heartbeat(finished.raidId, finished.key, "ended");
    await cdp.evaluate(`window.__fireRefresh()`);
    await cdp.waitFor(
      `document.querySelector('#sessions-list .session-item[data-raid-id="${finished.raidId}"] .live-badge').hidden === true`,
      { timeout: 10000, label: "quiet refresh ended" },
    );

    // 390px layout has no sideways scroll and rosters stay usable.
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(150);
    const phone = await cdp.evaluate(`(function () {
      var li = document.querySelector('#sessions-list .session-item[data-raid-id="${ended.raidId}"]');
      var toggle = li.querySelector('.roster-toggle');
      toggle.click();
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        expanded: toggle.getAttribute('aria-expanded'),
        rect: (function (r) { return { left: r.left, right: r.right, width: r.width }; })(toggle.getBoundingClientRect()),
        rosterWidth: li.querySelector('.session-roster').getBoundingClientRect().width
      };
    })()`);
    assert.ok(phone.scrollWidth <= phone.innerWidth + 1, `no sideways scroll: ${phone.scrollWidth} > ${phone.innerWidth}`);
    assert.equal(phone.expanded, "true");
    assert.ok(phone.rect.right <= phone.innerWidth + 1 && phone.rect.left >= -1, "toggle inside viewport " + JSON.stringify(phone));
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  } finally {
    if (trap && trap.identifier) await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: trap.identifier }).catch(() => {});
  }
});

function classLog() {
  const ts = "11/16/2026 20:00:00.000";
  const classes = [
    ["Warrior", 12294], ["Paladin", 635], ["Hunter", 2973], ["Rogue", 1752],
    ["Priest", 585], ["Shaman", 403], ["Mage", 133], ["Warlock", 686], ["Druid", 5176],
  ];
  const lines = [
    `${ts}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${ts}  ZONE_CHANGE,1,"Class Zone",1`,
    `${ts}  ENCOUNTER_START,77,"Class Boss",1,5,1`,
  ];
  for (let i = 0; i < classes.length; i++) {
    const [name, id] = classes[i];
    const guid = `Player-1-0A1B2C0${i}`;
    lines.push(`${ts}  SWING_DAMAGE,${guid},"${name}",0x511,0x80000000,Creature-1,"Boss",0xa48,0x80,${guid},0000000000000000,2,3,4,0,5,0,0,0,1,84,100,0,0,0,0,0,0,100,200,-1,1,0,0,0,nil,nil,nil`);
    lines.push(`${ts}  SPELL_CAST_SUCCESS,${guid},"${name}",0x511,0x80000000,Creature-1,"Boss",0xa48,0x80,${id},"Spell",0x1`);
  }
  lines.push(`${ts}  ENCOUNTER_END,77,"Class Boss",1,5,1,1000`);
  return lines.join("\n") + "\n";
}

test("browser upload sends the same parser roster as the helper", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const tmp = path.join(os.tmpdir(), `browser-roster-test-${process.pid}.txt`);
  fs.writeFileSync(tmp, classLog());
  await openHome();
  const panelHidden = await cdp.evaluate("document.getElementById('upload-panel').hidden && !document.getElementById('open-upload').disabled");
  if (panelHidden) await cdp.evaluate("document.getElementById('open-upload').click()");
  await cdp.send("DOM.enable");
  const doc = await cdp.send("DOM.getDocument");
  const node = await cdp.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#file-input" });
  await cdp.send("DOM.setFileInputFiles", { files: [tmp], nodeId: node.nodeId });
  await cdp.waitFor("document.getElementById('preview').hidden === false", { timeout: 15000 });
  await cdp.evaluate("document.getElementById('start-upload').click()");
  await cdp.waitFor("document.getElementById('share-links').hidden === false", { timeout: 20000 });
  const share = await cdp.evaluate("document.getElementById('share-list').innerText");
  const raidId = /\/r\/([0-9a-f]{32})/.exec(share)[1];
  const pulls = (await (await fetch(`${server.base}/api/raids/${raidId}`)).json()).pulls;
  assert.deepEqual(pulls[0].roster, [
    { name: "Druid", class: "druid" },
    { name: "Hunter", class: "hunter" },
    { name: "Mage", class: "mage" },
    { name: "Paladin", class: "paladin" },
    { name: "Priest", class: "priest" },
    { name: "Rogue", class: "rogue" },
    { name: "Shaman", class: "shaman" },
    { name: "Warlock", class: "warlock" },
    { name: "Warrior", class: "warrior" },
  ]);
});

test("quiet refresh leaves an upload in progress alone", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const trap = await installRefreshTrap();
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/raids/*/pulls/*", requestStage: "Request" }] });
  let held = null;
  const onPaused = (params) => {
    if (params.request.method === "PUT" && !held) {
      held = params.requestId;
      return;
    }
    cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
  };
  const disposePaused = cdp.on("Fetch.requestPaused", onPaused);
  try {
    await openHome();
    await cdp.send("DOM.enable");
    const doc = await cdp.send("DOM.getDocument");
    const node = await cdp.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#file-input" });
    const tmp = path.join(os.tmpdir(), `backfill-upload-test-${process.pid}.txt`);
    // Write a tiny valid log to a temp path via Node.
    const fs = await import("node:fs");
    fs.writeFileSync(tmp, synth("Upload Quiet Zone", "Upload Quiet Boss", Date.now() - 60000, 1000, 1));
    const panelHidden = await cdp.evaluate("document.getElementById('upload-panel').hidden && !document.getElementById('open-upload').disabled");
    if (panelHidden) await cdp.evaluate("document.getElementById('open-upload').click()");
    await cdp.send("DOM.setFileInputFiles", { files: [tmp], nodeId: node.nodeId });
    await cdp.waitFor("document.getElementById('preview').hidden === false", { timeout: 15000 });
    await cdp.evaluate("document.getElementById('start-upload').click()");
    await cdp.waitFor("window.__refresh.fn && true", { timeout: 5000 }).catch(() => {});
    // Wait for the PUT to be held.
    for (let i = 0; i < 100 && !held; i++) await sleep(50);
    assert.ok(held, "upload PUT was intercepted");
    const before = await cdp.evaluate(`({
      progressHidden: document.getElementById('progress-wrap').hidden,
      status: document.getElementById('upload-status').textContent,
      buttonDisabled: document.getElementById('start-upload').disabled
    })`);
    assert.equal(before.progressHidden, false);
    assert.equal(before.buttonDisabled, true);
    // Trigger quiet refresh while the upload PUT is held.
    await cdp.evaluate("window.__fireRefresh()");
    await sleep(300);
    const during = await cdp.evaluate(`({
      progressHidden: document.getElementById('progress-wrap').hidden,
      status: document.getElementById('upload-status').textContent,
      shareHidden: document.getElementById('share-links').hidden
    })`);
    assert.equal(during.progressHidden, false, "upload progress still shown");
    assert.equal(during.shareHidden, true, "upload not marked done");
    await cdp.send("Fetch.continueRequest", { requestId: held });
    held = null;
    await cdp.waitFor("document.getElementById('share-links').hidden === false", { timeout: 20000 });
    assert.equal(await cdp.evaluate("document.getElementById('upload-progress').value"), 100);
  } finally {
    disposePaused();
    await cdp.send("Fetch.disable").catch(() => {});
    if (trap && trap.identifier) await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: trap.identifier }).catch(() => {});
  }
});
