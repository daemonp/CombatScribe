// Report page "Last updated" tests: viewer timezone clock, relative text,
// old dates, future clock skew, live refresh without focus/re-render, failure
// notice, empty pulls and 390px fit.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, testdataDir, summaryHeadersFor } from "./server.mjs";

const hasChromium = chromiumAvailable();
const fixture = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));

let server;
let browser;
let cdp;

function hit() {
  return crypto.randomBytes(16).toString("hex");
}

async function seedRaid() {
  const raidId = hit();
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, {
    method: "PUT",
    headers: summaryHeadersFor(fixture),
    body: zlib.gzipSync(fixture),
  });
  assert.equal(res.status, 201);
  await res.text();
  const list = await (await fetch(`${server.base}/api/raids/${raidId}`)).json();
  return { raidId, list };
}

function installListControl(devtools) {
  const control = {
    mode: "pass", // pass | override | fail
    overrideBody: null,
    requests: 0,
  };
  devtools.on("Fetch.requestPaused", (params) => {
    const req = params.request;
    let url;
    try { url = new URL(req.url); } catch { return; }
    const isList = req.method === "GET" && /^\/api\/raids\/[0-9a-f]{32}$/.test(url.pathname);
    if (!isList) {
      devtools.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
      return;
    }
    control.requests++;
    (async () => {
      if (control.mode === "fail") {
        await devtools.send("Fetch.fulfillRequest", {
          requestId: params.requestId,
          responseCode: 500,
          responseHeaders: [{ name: "Content-Type", value: "application/json" }],
          body: Buffer.from(JSON.stringify({ error: "injected" })).toString("base64"),
        });
        return;
      }
      if (control.mode === "override" && control.overrideBody) {
        await devtools.send("Fetch.fulfillRequest", {
          requestId: params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
          body: Buffer.from(JSON.stringify(control.overrideBody)).toString("base64"),
        });
        return;
      }
      await devtools.send("Fetch.continueRequest", { requestId: params.requestId });
    })().catch(() => {});
  });
  return control;
}

let control;

async function openReport(raidId) {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raidId}` });
  await cdp.waitFor(
    "document.readyState === 'complete' && !!document.getElementById('last-updated') && document.getElementById('status').textContent.indexOf('Loading') === -1",
    { timeout: 15000, label: "report loaded" },
  );
}

async function pollNow() {
  await cdp.evaluate('window.dispatchEvent(new Event("focus")); true');
}

async function lastUpdated() {
  return cdp.evaluate(`(function () {
    var box = document.getElementById('last-updated');
    var time = box.querySelector('time');
    return {
      hidden: box.hidden,
      text: box.textContent,
      ariaLive: box.getAttribute('aria-live'),
      tag: time ? time.tagName : null,
      datetime: time ? time.getAttribute('datetime') : null,
      title: time ? time.getAttribute('title') : null,
      timeText: time ? time.textContent : '',
      rect: box.getBoundingClientRect().toJSON(),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth
    };
  })()`);
}

function viewerClock(iso, timeZone) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

before(async () => {
  if (!hasChromium) return;
  server = await startWorker();
  browser = await launchChromium();
  cdp = browser.cdp;
  await cdp.send("Fetch.enable", {
    patterns: [{ urlPattern: "*/api/raids/*", requestStage: "Request" }],
  });
  control = installListControl(cdp);
});

after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
});

test("last updated: relative + viewer timezone clock, full time attrs, old date and viewer clock behind", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const { raidId, list } = await seedRaid();
  await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
  const twoMinAgo = new Date(Date.now() - 2 * 60 * 1000 - 5000).toISOString();
  control.mode = "override";
  control.overrideBody = { pulls: list.pulls.map((p) => ({ ...p, uploaded: twoMinAgo })) };
  await openReport(raidId);
  await cdp.waitFor("document.getElementById('last-updated').hidden === false && document.getElementById('last-updated').textContent.indexOf('Last updated') === 0", { timeout: 10000 });
  let info = await lastUpdated();
  assert.match(info.text, /^Last updated 2 min ago \(\d{2}:\d{2}\)$/);
  assert.ok(info.text.includes("(" + viewerClock(twoMinAgo, "America/New_York") + ")"), info.text);
  assert.equal(info.ariaLive, "off");
  assert.equal(info.tag, "TIME");
  assert.equal(info.datetime, twoMinAgo);
  assert.ok(info.title && info.title.length > 10, "full date/time title");
  const twoMinYear = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric" }).format(new Date(twoMinAgo));
  assert.ok(info.title.includes(twoMinYear), info.title);
  assert.ok(!info.timeText.includes(twoMinYear), "today's visible time is clock only");

  // Another viewer timezone sees the same instant as a different local clock.
  await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Tokyo" });
  await openReport(raidId);
  await cdp.waitFor("document.getElementById('last-updated').hidden === false && document.getElementById('last-updated').textContent.indexOf('Last updated') === 0", { timeout: 10000 });
  info = await lastUpdated();
  assert.ok(info.text.includes(viewerClock(twoMinAgo, "Asia/Tokyo")), info.text);

  // Date is included when the update was not today in the viewer timezone.
  const oldIso = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  control.overrideBody = { pulls: list.pulls.map((p) => ({ ...p, uploaded: oldIso })) };
  await openReport(raidId);
  await cdp.waitFor("document.getElementById('last-updated').hidden === false && document.getElementById('last-updated').textContent.indexOf('Last updated') === 0", { timeout: 10000 });
  info = await lastUpdated();
  assert.match(info.text, /^Last updated 3 days ago \([A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}\)$/);
  assert.equal(info.datetime, oldIso);

  // Viewer clock slightly behind the server never shows negative relative time.
  const future = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  control.overrideBody = { pulls: list.pulls.map((p) => ({ ...p, uploaded: future })) };
  await openReport(raidId);
  await cdp.waitFor("document.getElementById('last-updated').hidden === false && document.getElementById('last-updated').textContent.indexOf('Last updated') === 0", { timeout: 10000 });
  info = await lastUpdated();
  assert.ok(!/in -\d/.test(info.text), info.text);
  assert.match(info.text, /^Last updated just now \(/);
  await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
});

test("last updated ticks without re-rendering or stealing focus, updates on re-upload, and reports server failure", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const { raidId, list } = await seedRaid();
  const almostMinute = new Date(Date.now() - 58000).toISOString();
  control.mode = "override";
  control.overrideBody = { pulls: list.pulls.map((p) => ({ ...p, uploaded: almostMinute })) };
  await openReport(raidId);
  await cdp.waitFor("document.getElementById('last-updated').hidden === false && document.getElementById('last-updated').textContent.indexOf('Last updated') === 0", { timeout: 10000 });
  await cdp.waitFor("document.getElementById('overview-progress').textContent === 'All 1 pull loaded'", { timeout: 15000 });
  await cdp.evaluate(`(function () {
    window.__lastHero = document.querySelector('#summary .hero');
    window.__lastNode = document.getElementById('last-updated');
    var btn = document.getElementById('overview-heal-raw');
    if (btn) btn.focus();
    window.__lastFocus = document.activeElement;
  })()`);
  const before = await lastUpdated();
  await cdp.waitFor("document.getElementById('last-updated').textContent.indexOf('1 min ago') !== -1", { timeout: 8000 });
  const afterTick = await lastUpdated();
  assert.notEqual(afterTick.text, before.text);
  const stable = await cdp.evaluate(`({
    sameHero: window.__lastHero === document.querySelector('#summary .hero'),
    sameNode: window.__lastNode === document.getElementById('last-updated'),
    sameFocus: window.__lastFocus === document.activeElement && document.activeElement.id === 'overview-heal-raw'
  })`);
  assert.equal(stable.sameHero, true, "overview hero not re-rendered by tick");
  assert.equal(stable.sameNode, true);
  assert.equal(stable.sameFocus, true, "focus preserved across tick");

  // Next poll sees a re-uploaded pull with a new uploaded timestamp.
  const reuploaded = new Date(Date.now() - 30000).toISOString();
  control.overrideBody = { pulls: list.pulls.map((p) => ({ ...p, uploaded: reuploaded, etag: '"reuploaded"' })) };
  await pollNow();
  await cdp.waitFor(`document.querySelector('#last-updated time') && document.querySelector('#last-updated time').getAttribute('datetime') === ${JSON.stringify(reuploaded)}`, { timeout: 8000 });
  const updated = await lastUpdated();
  assert.ok(updated.text.startsWith("Last updated just now"), updated.text);
  assert.ok(!updated.text.includes("Can't reach server"));

  // A failing poll keeps the last known time and adds the failure notice.
  control.mode = "fail";
  await pollNow();
  await cdp.waitFor("document.getElementById('last-updated').textContent.indexOf(\"Can't reach server\") !== -1", { timeout: 8000 });
  const failed = await lastUpdated();
  assert.match(failed.text, /^Last updated .+ \(\d{2}:\d{2}\) · Can't reach server$/);
  assert.ok(failed.text.includes("Last updated"));

  // Recovery clears the notice.
  control.mode = "override";
  await pollNow();
  await cdp.waitFor("document.getElementById('last-updated').textContent.indexOf(\"Can't reach server\") === -1", { timeout: 8000 });
  control.mode = "pass";
});

test("last updated handles no pulls yet, initial poll failure and fits 390px", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const emptyRaid = hit();
  control.mode = "pass";
  await openReport(emptyRaid);
  await cdp.waitFor("document.getElementById('status').textContent === 'No pulls yet.'", { timeout: 10000 });
  let info = await lastUpdated();
  assert.equal(info.hidden, true);
  assert.ok(!info.text.includes("Invalid"));
  assert.ok(!/Last updated/.test(info.text));

  // Initial load failure with no pulls: show it can't reach the server.
  control.mode = "fail";
  await openReport(emptyRaid);
  await cdp.waitFor("document.getElementById('last-updated').hidden === false && document.getElementById('last-updated').textContent.indexOf(\"Can't reach server\") !== -1", { timeout: 10000 });

  // Long old date fits at 390px without horizontal scrolling.
  const { raidId, list } = await seedRaid();
  const oldIso = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  control.mode = "override";
  control.overrideBody = { pulls: list.pulls.map((p) => ({ ...p, uploaded: oldIso })) };
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await openReport(raidId);
  await cdp.waitFor("document.getElementById('last-updated').hidden === false && document.getElementById('last-updated').textContent.indexOf('Last updated') === 0", { timeout: 10000 });
  info = await lastUpdated();
  assert.ok(info.rect.left >= 0 && info.rect.right <= 390, JSON.stringify(info.rect));
  assert.ok(info.rect.height <= 48, `height ${info.rect.height}`);
  assert.ok(info.scrollWidth <= info.innerWidth, `scrollWidth ${info.scrollWidth} > ${info.innerWidth}`);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
  control.mode = "pass";
});
