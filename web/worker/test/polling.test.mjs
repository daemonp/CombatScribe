// Report and session-list polling cadence, live badge, visibility pause,
// immediate focus refresh, 30-minute idle stop and updated status copy.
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

function synth(zone = "Poll Zone", boss = "Poll Boss", startMs = Date.now() - 60_000, dur = 60_000) {
  const d = new Date(startMs);
  const p = (n) => String(n).padStart(2, "0");
  const ts = `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.000`;
  return Buffer.from(
    `${ts}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${ts}  ZONE_CHANGE,1,"${zone}",1\n` +
      `${ts}  ENCOUNTER_START,100,"${boss}",1,5,1\n` +
      `${ts}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
      `${ts}  ENCOUNTER_END,100,"${boss}",1,5,1,${dur}\n`,
    "utf8",
  );
}

async function seedRaid() {
  const raidId = crypto.randomBytes(16).toString("hex");
  const key = crypto.randomBytes(16).toString("hex");
  const raw = synth();
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/gzip",
      "CF-Connecting-IP": `198.51.100.${20 + (Math.floor(Math.random() * 200))}`,
      "X-Edit-Key": key,
      "X-Pull-Result": "kill",
      "X-Pull-Duration-Ms": "60000",
      "X-Pull-End": "1",
      "X-Pull-Fingerprint": crypto.createHash("sha256").update(raw).digest("hex"),
    },
    body: zlib.gzipSync(raw),
  });
  assert.equal(res.status, 201, await res.text());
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

async function installClientTrap() {
  const trap = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(function () {
      var realTimeout = window.setTimeout;
      var realFetch = window.fetch;
      var realNow = Date.now.bind(Date);
      window.__pollCalls = [];
      window.__pollFn = null;
      window.setTimeout = function (fn, ms) {
        if (ms === 15000 || ms === 30000 || ms === 60000) {
          window.__pollCalls.push(ms);
          window.__pollFn = fn;
          return 0;
        }
        return realTimeout.apply(window, arguments);
      };
      window.__firePoll = function () {
        var fn = window.__pollFn;
        window.__pollFn = null;
        if (!fn) return false;
        fn();
        return true;
      };
      window.__fetches = [];
      window.fetch = function (input, init) {
        var url = typeof input === "string" ? input : input.url;
        if (/^\\/api\\/sessions(?:\\?|$)/.test(url) || /^\\/api\\/raids\\/[0-9a-f]{32}(?:\\?|$)/.test(url)) {
          window.__fetches.push(url);
        }
        return realFetch.apply(this, arguments);
      };
      window.__timeOffset = 0;
      Date.now = function () { return realNow() + window.__timeOffset; };
      window.__advance = function (ms) { window.__timeOffset += ms; };
      window.__hidden = false;
      Object.defineProperty(document, "hidden", { configurable: true, get: function () { return window.__hidden; } });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: function () { return window.__hidden ? "hidden" : "visible"; } });
      window.__setHidden = function (value) {
        window.__hidden = !!value;
        document.dispatchEvent(new Event("visibilitychange"));
      };
    })();`,
  });
  return trap;
}

async function removeTrap(trap) {
  if (trap && trap.identifier) {
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: trap.identifier }).catch(() => {});
  }
}

async function openReport(raidId) {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raidId}` });
  await cdp.waitFor(
    "document.readyState === 'complete' && !!document.getElementById('status') && document.getElementById('status').textContent.indexOf('Loading') === -1",
    { timeout: 15000, label: "report loaded" },
  );
}

async function openHome() {
  await cdp.send("Page.navigate", { url: `${server.base}/` });
  await cdp.waitFor(
    "document.readyState === 'complete' && !!document.getElementById('sessions-list') && document.getElementById('sessions-loading').hidden === true && document.getElementById('sessions-list').children.length > 0",
    { timeout: 15000, label: "home loaded" },
  );
}

async function focusWindow() {
  await cdp.evaluate('window.dispatchEvent(new Event("focus")); true');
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

test("report: live badge, 15s live / 60s idle poll, hidden pause, focus refresh, 30 min stop", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const { raidId, key } = await seedRaid();
  const trap = await installClientTrap();
  try {
    await openReport(raidId);
    await cdp.waitFor("document.getElementById('status').textContent.indexOf('checking every 60s') !== -1 && window.__pollCalls[window.__pollCalls.length - 1] === 60000", { timeout: 10000 });
    const initial = await cdp.evaluate(`({
      badgeHidden: document.getElementById('report-live-badge').hidden,
      badgeText: document.getElementById('report-live-badge').textContent,
      status: document.getElementById('status').textContent,
      body: document.body.innerText,
      html: document.documentElement.innerHTML,
      pollCalls: window.__pollCalls.slice()
    })`);
    assert.equal(initial.badgeHidden, true);
    assert.match(initial.badgeText, /LIVE/);
    assert.equal(initial.status, "Pulls: 1 · checking every 60s");
    assert.ok(!/every 5\s*(s|seconds)/.test(initial.body), "old 5s copy gone");
    assert.ok(!initial.html.includes("brand-live"), "no always-on LIVE label");
    assert.ok(initial.pollCalls.every((ms) => ms === 60000));

    // Going live updates the badge and switch to 15 seconds.
    await heartbeat(raidId, key, "live");
    await focusWindow();
    await cdp.waitFor("document.getElementById('status').textContent === 'Pulls: 1 · live · checking every 15s' && !document.getElementById('report-live-badge').hidden", { timeout: 10000 });
    await cdp.waitFor("window.__pollCalls[window.__pollCalls.length - 1] === 15000", { timeout: 5000 });
    const live = await cdp.evaluate(`({
      badgeHidden: document.getElementById('report-live-badge').hidden,
      status: document.getElementById('status').textContent,
      pollCalls: window.__pollCalls.slice()
    })`);
    assert.equal(live.badgeHidden, false);
    assert.equal(live.status, "Pulls: 1 · live · checking every 15s");
    assert.ok(live.pollCalls.includes(15000));

    // Hidden pauses polling; visibility/focus while hidden does nothing.
    await cdp.evaluate("window.__setHidden(true); true");
    const beforeHidden = await cdp.evaluate("window.__fetches.length");
    await cdp.evaluate("window.__firePoll(); window.dispatchEvent(new Event('focus')); true");
    await sleep(300);
    assert.equal(await cdp.evaluate("window.__fetches.length"), beforeHidden, "no poll while hidden");

    // Returning to visible refreshes immediately with ?fresh= bypass.
    await cdp.evaluate("window.__setHidden(false); true");
    await cdp.waitFor(`window.__fetches.length > ${beforeHidden}`, { timeout: 5000 });
    assert.match(await cdp.evaluate("window.__fetches[window.__fetches.length - 1]"), /\?fresh=\d+$/);

    // Window focus while visible also refreshes immediately, not on the timer.
    await cdp.waitFor("!!window.__pollFn", { timeout: 5000 });
    const beforeFocus = await cdp.evaluate("window.__fetches.length");
    await focusWindow();
    await cdp.waitFor(`window.__fetches.length > ${beforeFocus}`, { timeout: 5000 });
    assert.match(await cdp.evaluate("window.__fetches[window.__fetches.length - 1]"), /\?fresh=\d+$/);

    // End the raid, refresh, then simulate 30 minutes without changes.
    await heartbeat(raidId, key, "ended");
    await focusWindow();
    await cdp.waitFor("document.getElementById('status').textContent === 'Pulls: 1 · checking every 60s' && document.getElementById('report-live-badge').hidden === true", { timeout: 10000 });
    await cdp.waitFor("window.__pollFn && window.__pollCalls[window.__pollCalls.length - 1] === 60000", { timeout: 5000 });
    const beforeStop = await cdp.evaluate("window.__pollCalls.length");
    await cdp.evaluate("window.__advance(31 * 60 * 1000); window.__firePoll(); true");
    await cdp.waitFor("document.getElementById('status').textContent === 'Pulls: 1 · paused after 30 min without changes'", { timeout: 10000 });
    await sleep(200);
    const stopped = await cdp.evaluate(`({
      pollFn: window.__pollFn,
      pollCalls: window.__pollCalls.length,
      status: document.getElementById('status').textContent,
      fire: window.__firePoll()
    })`);
    assert.equal(stopped.pollFn, null, "no timer scheduled after idle stop");
    assert.equal(stopped.pollCalls, beforeStop, "stopped poll did not schedule another timer");
    assert.equal(stopped.fire, false);
    assert.equal(stopped.status, "Pulls: 1 · paused after 30 min without changes");

    // Focus wakes a stopped report and schedules polling again.
    await focusWindow();
    await cdp.waitFor("document.getElementById('status').textContent === 'Pulls: 1 · checking every 60s' && !!window.__pollFn", { timeout: 10000 });
  } finally {
    await removeTrap(trap);
  }
});

test("session list: 30s only while live, 60s otherwise, hidden pause, focus refresh, 30 min stop", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const { raidId, key } = await seedRaid();
  const trap = await installClientTrap();
  try {
    await openHome();
    await cdp.waitFor("window.__pollCalls[window.__pollCalls.length - 1] === 60000 && !!window.__pollFn", { timeout: 10000 });
    const initial = await cdp.evaluate(`({
      sub: document.getElementById('sessions-sub').textContent,
      pollCalls: window.__pollCalls.slice(),
      badgeHidden: document.querySelector('#sessions-list .session-item[data-raid-id="${raidId}"] .live-badge').hidden
    })`);
    assert.match(initial.sub, /^Newest first/);
    assert.equal(initial.badgeHidden, true);
    assert.ok(initial.pollCalls.every((ms) => ms === 60000));

    // Live run switches the list to 30 seconds and shows the badge.
    await heartbeat(raidId, key, "live");
    await focusWindow();
    await cdp.waitFor(`document.querySelector('#sessions-list .session-item[data-raid-id="${raidId}"] .live-badge').hidden === false`, { timeout: 10000 });
    await cdp.waitFor("window.__pollCalls[window.__pollCalls.length - 1] === 30000 && !!window.__pollFn", { timeout: 5000 });
    assert.match(await cdp.evaluate("document.getElementById('sessions-sub').textContent"), /^Live first/);

    // Hidden pauses polling; focus while hidden does nothing.
    await cdp.evaluate("window.__setHidden(true); true");
    const beforeHidden = await cdp.evaluate("window.__fetches.length");
    await cdp.evaluate("window.__firePoll(); window.dispatchEvent(new Event('focus')); true");
    await sleep(300);
    assert.equal(await cdp.evaluate("window.__fetches.length"), beforeHidden, "no poll while hidden");

    // Visible again refreshes immediately with ?fresh= bypass.
    await cdp.evaluate("window.__setHidden(false); true");
    await cdp.waitFor(`window.__fetches.length > ${beforeHidden}`, { timeout: 5000 });
    assert.match(await cdp.evaluate("window.__fetches[window.__fetches.length - 1]"), /\?fresh=\d+$/);

    // Window focus while visible refreshes immediately.
    await cdp.waitFor("!!window.__pollFn", { timeout: 5000 });
    const beforeFocus = await cdp.evaluate("window.__fetches.length");
    await focusWindow();
    await cdp.waitFor(`window.__fetches.length > ${beforeFocus}`, { timeout: 5000 });
    assert.match(await cdp.evaluate("window.__fetches[window.__fetches.length - 1]"), /\?fresh=\d+$/);

    // End the run, refresh, then simulate 30 minutes without changes.
    await heartbeat(raidId, key, "ended");
    await focusWindow();
    await cdp.waitFor(`document.querySelector('#sessions-list .session-item[data-raid-id="${raidId}"] .live-badge').hidden === true`, { timeout: 10000 });
    await cdp.waitFor("window.__pollCalls[window.__pollCalls.length - 1] === 60000 && !!window.__pollFn", { timeout: 5000 });
    const beforeStop = await cdp.evaluate("window.__pollCalls.length");
    await cdp.evaluate("window.__advance(31 * 60 * 1000); window.__firePoll(); true");
    await cdp.waitFor("document.getElementById('sessions-sub').textContent.indexOf('Paused after 30 min without changes') === 0", { timeout: 10000 });
    await sleep(200);
    const stopped = await cdp.evaluate(`({
      pollFn: window.__pollFn,
      pollCalls: window.__pollCalls.length,
      sub: document.getElementById('sessions-sub').textContent,
      fire: window.__firePoll()
    })`);
    assert.equal(stopped.pollFn, null, "no timer scheduled after idle stop");
    assert.equal(stopped.pollCalls, beforeStop, "stopped poll did not schedule another timer");
    assert.equal(stopped.fire, false);
    assert.match(stopped.sub, /^Paused after 30 min without changes/);

    // Focus wakes a stopped list and schedules polling again.
    await focusWindow();
    await cdp.waitFor("document.getElementById('sessions-sub').textContent.indexOf('Newest first') === 0 && !!window.__pollFn", { timeout: 10000 });
    assert.equal(await cdp.evaluate("window.__pollCalls[window.__pollCalls.length - 1]"), 60000);
  } finally {
    await removeTrap(trap);
  }
});
