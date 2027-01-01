// Browser tests for the public home page: states, upload flow, errors,
// retries, cancel/resume, duplicate warnings and two-browser ownership.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, testdataDir } from "./server.mjs";

const hasChromium = chromiumAvailable();
const fixture = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));
const sfk = fs.readFileSync(path.join(testdataDir, "sfk_boss_tail.txt"));

function synth({ zone = "UI Zone", boss = "UI Boss", start = "11/16/2026 20:00:00.000", dur = 60000, success = 1 } = {}) {
  return Buffer.from(
    `${start}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${start}  ZONE_CHANGE,1,"${zone}",1\n` +
      `${start}  ENCOUNTER_START,1,"${boss}",1,5,1\n` +
      `${start}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
      `${start}  ENCOUNTER_END,1,"${boss}",1,5,${success},${dur}\n`,
    "utf8",
  );
}

function fmtRunTs(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
}

function inventedRunLog({ zone = "UI Run Zone", mapId = 101, server = 7001, uid = 5001, boss, startMs, id = 1 } = {}) {
  const ts = fmtRunTs(startMs);
  const endTs = fmtRunTs(startMs + 60000);
  const guid = `Creature-0-${server}-${mapId}-${uid}-990001-0000A0B001`;
  return Buffer.from(
    `${ts}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${ts}  ZONE_CHANGE,${mapId},"${zone}",1\n` +
      `${ts}  ENCOUNTER_START,${id},"${boss}",1,5,${mapId}\n` +
      `${ts}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,${guid},"${boss}",0xa48,0x80,1,2,3\n` +
      `${ts}  SWING_DAMAGE,${guid},"${boss}",0xa48,0x80,Player-1,"Tester",0x511,0x80000000,1,2,3\n` +
      `${endTs}  ENCOUNTER_END,${id},"${boss}",1,5,1,60000\n`,
    "utf8",
  );
}

let tmpDir;
function writeLog(name, bytes) {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, bytes);
  return p;
}

async function openHome(cdp, base) {
  await cdp.send("Page.navigate", { url: base + "/" });
  await cdp.waitFor(
    "document.readyState === 'complete' && !!document.getElementById('sessions-loading') && document.getElementById('sessions-loading').hidden === true && (document.getElementById('sessions-error').hidden === false || document.getElementById('sessions-empty').hidden === false || document.getElementById('sessions-list').children.length > 0)",
    { timeout: 15000, label: "home loaded" },
  );
}

async function chooseFile(cdp, filePath) {
  const panelHidden = await cdp.evaluate("document.getElementById('upload-panel').hidden && !document.getElementById('open-upload').disabled");
  if (panelHidden) await cdp.evaluate("document.getElementById('open-upload').click()");
  await cdp.send("DOM.enable");
  const doc = await cdp.send("DOM.getDocument");
  const node = await cdp.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#file-input" });
  await cdp.send("DOM.setFileInputFiles", { files: [filePath], nodeId: node.nodeId });
}

async function setViewport(cdp, width, height) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width < 500,
  });
}

function installFetchControl(cdp) {
  const state = {
    failSessions: false,
    holdSessions: false,
    releaseSessions: null,
    putMode: "pass", // pass, fail-once, fail-always, hold
    putFailuresLeft: 0,
    putStatus: 503,
    putRetryAfter: "1",
    putRequests: 0,
    putHoldRelease: null,
    putHold: false,
    onPut: null,
    putHeaders: [],
  };
  cdp.on("Fetch.requestPaused", (params) => {
    const req = params.request;
    const url = new URL(req.url);
    const isSessions = url.pathname === "/api/sessions";
    const isPut = req.method === "PUT" && /^\/api\/raids\/[0-9a-f]{32}\/pulls\/\d+$/.test(url.pathname);
    if (!isSessions && !isPut) {
      cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
      return;
    }
    (async () => {
      if (isSessions) {
        if (state.holdSessions) {
          await new Promise((resolve) => { state.releaseSessions = resolve; });
        }
        if (state.failSessions) {
          await cdp.send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: 500,
            responseHeaders: [{ name: "Content-Type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ error: "injected" })).toString("base64"),
          });
          return;
        }
        await cdp.send("Fetch.continueRequest", { requestId: params.requestId });
        return;
      }
      state.putRequests++;
      state.putHeaders.push(req.headers);
      if (state.onPut) state.onPut(state.putRequests);
      if (state.putMode === "fail-once" && state.putFailuresLeft > 0) {
        state.putFailuresLeft--;
        await cdp.send("Fetch.fulfillRequest", {
          requestId: params.requestId,
          responseCode: state.putStatus,
          responseHeaders: [
            { name: "Content-Type", value: "application/json" },
            { name: "Retry-After", value: state.putRetryAfter },
          ],
          body: Buffer.from(JSON.stringify({ error: "injected failure" })).toString("base64"),
        });
        return;
      }
      if (state.putMode === "fail-always") {
        await cdp.send("Fetch.fulfillRequest", {
          requestId: params.requestId,
          responseCode: state.putStatus,
          responseHeaders: [
            { name: "Content-Type", value: "application/json" },
            { name: "Retry-After", value: state.putRetryAfter },
          ],
          body: Buffer.from(JSON.stringify({ error: "injected failure" })).toString("base64"),
        });
        return;
      }
      if (state.putHold) {
        await new Promise((resolve) => { state.putHoldRelease = resolve; });
      }
      await cdp.send("Fetch.continueRequest", { requestId: params.requestId });
    })().catch(() => {});
  });
  return state;
}

let server;
let closedServer;
let browser;
let cdp;
let control;

before(async () => {
  if (!hasChromium) return;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-home-ui-"));
  server = await startWorker();
  closedServer = await startWorker({ vars: { PUBLIC_UPLOADS: "false" } });
  browser = await launchChromium();
  cdp = browser.cdp;
  await cdp.send("Fetch.enable", {
    patterns: [
      { urlPattern: "*/api/sessions*", requestStage: "Request" },
      { urlPattern: "*/api/raids/*/pulls/*", requestStage: "Request" },
    ],
  });
  control = installFetchControl(cdp);
});

after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
  if (closedServer) await closedServer.stop();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("home and report pages: strict CSP, noindex, Sessions link always shown", async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const home = await fetch(server.base + "/");
  assert.equal(home.status, 200);
  const html = await home.text();
  const csp = home.headers.get("content-security-policy");
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(csp.includes("connect-src 'self'"));
  assert.ok(!csp.includes("unsafe-inline"));
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /style-src 'self'/);
  assert.ok(!csp.includes("nonce-"));
  assert.ok(html.includes('<link rel="stylesheet" href="/assets/home.'));
  assert.match(html, /<script src="\/assets\/home\.[0-9a-f]{16}\.js" defer><\/script>/);
  assert.ok(!/<style[\s>]/.test(html));
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(html));
  assert.match(home.headers.get("x-robots-tag") ?? "", /noindex/);
  assert.equal(home.headers.get("cache-control"), "no-store");
  assert.ok(html.includes('name="robots" content="noindex, nofollow"'));
  assert.ok(html.includes("public session list"));
  assert.ok(html.includes("character names"));
  assert.ok(!/invite|cookie|sign in|sign-in/i.test(html), "no sign-in UI");

  const report = await fetch(server.base + "/r/" + "a".repeat(32));
  assert.equal(report.status, 200);
  const reportHtml = await report.text();
  const reportCsp = report.headers.get("content-security-policy") || "";
  assert.ok(reportCsp.includes("script-src 'self' 'wasm-unsafe-eval'"));
  assert.ok(reportCsp.includes("worker-src 'self'"));
  assert.ok(!reportCsp.includes("unsafe-inline"));
  assert.ok(reportHtml.includes('href="/"'));
  assert.ok(reportHtml.includes("Sessions"));
  assert.match(reportHtml, /<script src="\/assets\/report\.[0-9a-f]{16}\.js" defer><\/script>/);
  assert.match(reportHtml, /<link rel="stylesheet" href="\/assets\/report\.[0-9a-f]{16}\.css">/);
});

test("home shows loading, error, retry and empty states", async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.holdSessions = true;
  control.failSessions = false;
  await cdp.send("Page.navigate", { url: server.base + "/" });
  await cdp.waitFor("document.readyState === 'complete' && document.getElementById('sessions-loading').hidden === false", { timeout: 10000 });
  const loadingVisible = await cdp.evaluate("document.getElementById('sessions-loading').hidden === false");
  assert.ok(loadingVisible);
  const collapsed = await cdp.evaluate(`({
    uploadHidden: document.getElementById('upload-panel').hidden,
    expanded: document.getElementById('open-upload').getAttribute('aria-expanded'),
    sessionsBeforeUpload: !!(document.querySelector('.sessions-panel').compareDocumentPosition(document.getElementById('upload-panel')) & Node.DOCUMENT_POSITION_FOLLOWING) || document.getElementById('upload-panel').hidden
  })`);
  assert.equal(collapsed.uploadHidden, true);
  assert.equal(collapsed.expanded, "false");
  control.holdSessions = false;
  control.failSessions = true;
  if (control.releaseSessions) control.releaseSessions();
  await cdp.waitFor("document.getElementById('sessions-error').hidden === false", { timeout: 10000 });
  assert.equal(await cdp.evaluate("document.getElementById('sessions-loading').hidden"), true);

  // Retry after clearing the injected failure.
  control.failSessions = false;
  await cdp.evaluate("document.getElementById('retry-sessions').click()");
  await cdp.waitFor("document.getElementById('sessions-error').hidden === true && document.getElementById('sessions-loading').hidden === true && document.getElementById('sessions-empty').hidden === false", { timeout: 10000 });
  const homeRetryEmpty = await cdp.evaluate("document.getElementById('sessions-empty').hidden");
  assert.equal(homeRetryEmpty, false, "empty state shown when there are no sessions yet");
});

test("browser upload: preview, streaming, localStorage edit key, share links, public list, duplicate warning", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.failSessions = false;
  control.putMode = "pass";
  control.putRequests = 0;
  control.putHeaders = [];
  await openHome(cdp, server.base);

  // Compact control expands the full panel; dragging over the page expands it too.
  assert.equal(await cdp.evaluate("document.getElementById('open-upload').getAttribute('aria-expanded')"), "false");
  await cdp.evaluate(`(function () {
    var dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([65])], "drag.txt", { type: "text/plain" }));
    window.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
  })()`);
  await cdp.waitFor("document.getElementById('upload-panel').hidden === false", { timeout: 5000 });
  assert.equal(await cdp.evaluate("document.getElementById('open-upload').getAttribute('aria-expanded')"), "true");
  await cdp.evaluate("document.getElementById('close-upload').click()");
  await cdp.waitFor("document.getElementById('upload-panel').hidden === true", { timeout: 5000 });

  // Script payload in the file name stays text.
  const payloadName = '<img src=x onerror=alert(1)>.txt';
  const payloadFile = writeLog(payloadName, synth({ zone: "Payload Zone", boss: "Payload Boss" }));
  await chooseFile(cdp, payloadFile);
  await cdp.waitFor("document.getElementById('preview').hidden === false", { timeout: 15000 });
  const nameCheck = await cdp.evaluate("({ text: document.getElementById('file-name').textContent, imgs: document.querySelectorAll('#upload-form img, #preview img').length, previewImgs: document.getElementById('preview').querySelectorAll('img').length })");
  assert.ok(nameCheck.text.includes("onerror=alert(1)"));
  assert.equal(nameCheck.previewImgs, 0);

  // Now upload the real fixture.
  const logPath = writeLog("raid night.txt", fixture);
  await chooseFile(cdp, logPath);
  await cdp.waitFor("document.getElementById('preview').hidden === false && document.getElementById('upload-sessions').children.length === 1", { timeout: 15000 });
  const preview = await cdp.evaluate("({ text: document.getElementById('preview').innerText, checked: document.querySelector('#upload-sessions input[type=checkbox]').checked, status: document.getElementById('upload-status').textContent })");
  assert.ok(preview.checked, "session checkbox selected by default");
  assert.ok(preview.text.includes("Sepulcher of the Ashen Vow"));
  assert.ok(preview.text.includes("The Ashen Warden"));
  assert.ok(preview.text.includes("1 kill"));
  assert.ok(preview.text.includes("16.9 KB"));
  const consent = await cdp.evaluate("document.querySelector('.notice.consent').textContent");
  assert.ok(consent.includes("Boss fights and qualifying trash stretches are uploaded."));
  assert.ok(consent.includes("public session list"));
  assert.ok(consent.includes("character names"));

  await cdp.evaluate("document.getElementById('start-upload').click()");
  await cdp.waitFor("document.getElementById('share-links').hidden === false", { timeout: 20000 });
  const share = await cdp.evaluate("document.getElementById('share-list').innerText");
  const m = /\/r\/([0-9a-f]{32})/.exec(share);
  assert.ok(m, "share link present");
  const raidId = m[1];
  assert.equal(control.putRequests, 1);
  const sentHeaders = control.putHeaders[0] || {};
  const hdr = (name) => {
    for (const k of Object.keys(sentHeaders)) if (k.toLowerCase() === name.toLowerCase()) return sentHeaders[k];
    return undefined;
  };
  assert.equal(hdr("X-Pull-Result"), "kill");
  assert.equal(hdr("X-Pull-Duration-Ms"), "60000");
  assert.equal(hdr("X-Pull-End"), "1");
  assert.equal(hdr("X-Pull-Fingerprint"), crypto.createHash("sha256").update(fixture).digest("hex"));
  const listed = await (await fetch(`${server.base}/api/raids/${raidId}`)).json();
  assert.equal(listed.pulls[0].result, "kill");
  assert.equal(listed.pulls[0].durationMs, 60000);
  assert.equal(listed.pulls[0].boss, "The Ashen Warden");
  const after = await cdp.evaluate(`({
    url: location.href,
    html: document.documentElement.outerHTML,
    text: document.body.innerText,
    list: document.getElementById('sessions-list').innerText,
    keys: Object.keys(localStorage)
  })`);
  const keyName = "csl-edit-key:" + raidId;
  assert.ok(after.keys.includes(keyName), "edit key kept in localStorage");
  const editKey = await cdp.evaluate(`localStorage.getItem(${JSON.stringify(keyName)})`);
  assert.match(editKey, /^[0-9a-f]{32}$/);
  assert.ok(!after.url.includes(editKey), "edit key not in URL");
  assert.ok(!after.html.includes(editKey), "edit key not in page DOM");
  assert.ok(!after.text.includes(editKey), "edit key not in visible text");
  assert.ok(after.list.includes("Sepulcher of the Ashen Vow"));
  assert.ok(after.list.includes("The Ashen Warden"));
  const card = await cdp.evaluate(`(function () {
    var a = document.querySelector('#sessions-list a.session-card');
    var wipe = a && a.querySelector('.wipe');
    return {
      tag: a && a.tagName,
      href: a && a.getAttribute('href'),
      nestedAnchors: a ? a.querySelectorAll('a').length : -1,
      text: a ? a.textContent : '',
      wipeText: wipe ? wipe.textContent : '',
      wipeZero: wipe ? wipe.classList.contains('zero') : false,
      wipeColor: wipe ? getComputedStyle(wipe).color : ''
    };
  })()`);
  assert.equal(card.tag, "A");
  assert.equal(card.href, `/r/${raidId}`);
  assert.equal(card.nestedAnchors, 0);
  assert.ok(card.text.includes("Sepulcher of the Ashen Vow"));
  assert.equal(card.wipeText, "0 wipes");
  assert.equal(card.wipeZero, true);
  assert.notEqual(card.wipeColor, "rgb(255, 133, 133)");

  // Re-selecting the same log warns about the duplicate with a link.
  await chooseFile(cdp, logPath);
  await cdp.waitFor("document.getElementById('preview').hidden === false", { timeout: 15000 });
  await cdp.waitFor("document.querySelector('.upload-session-warn') && document.querySelector('.upload-session-warn').hidden === false", { timeout: 10000 });
  const warn = await cdp.evaluate("({ text: document.querySelector('.upload-session-warn').textContent, href: document.querySelector('.upload-session-warn a') && document.querySelector('.upload-session-warn a').getAttribute('href') })");
  assert.ok(warn.text.includes("already uploaded"));
  assert.equal(warn.href, `/r/${raidId}`);
});

test("browser upload preview splits dungeon runs into two sessions", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.failSessions = false;
  control.putMode = "pass";
  control.putRequests = 0;
  control.putHeaders = [];
  await openHome(cdp, server.base);
  const t0 = Date.UTC(2026, 11, 10, 20, 0, 0);
  const log = Buffer.concat([
    inventedRunLog({ boss: "Run One Boss", startMs: t0, uid: 5001, id: 1 }),
    inventedRunLog({ boss: "Run Two Boss", startMs: t0 + 10 * 60000, uid: 5002, id: 2 }),
  ]);
  const logPath = writeLog("split-runs.txt", log);
  await chooseFile(cdp, logPath);
  await cdp.waitFor("document.getElementById('preview').hidden === false && document.querySelectorAll('#upload-sessions .upload-session').length === 2", { timeout: 15000 });
  const summary = await cdp.evaluate("document.getElementById('preview-summary').textContent");
  assert.ok(summary.includes("2 sessions"), summary);
  const texts = await cdp.evaluate("Array.from(document.querySelectorAll('#upload-sessions .upload-session')).map(function (e) { return e.innerText; })");
  assert.ok(texts[0].includes("Run One Boss") && !texts[0].includes("Run Two Boss"), texts[0]);
  assert.ok(texts[1].includes("Run Two Boss") && !texts[1].includes("Run One Boss"), texts[1]);
  await cdp.evaluate("document.getElementById('start-upload').click()");
  await cdp.waitFor("document.getElementById('share-links').hidden === false", { timeout: 20000 });
  const share = await cdp.evaluate("document.getElementById('share-list').innerText");
  const links = share.match(/\/r\/[0-9a-f]{32}/g) || [];
  assert.equal(new Set(links).size, 2, "two reports uploaded for two runs");
});

test("clear error messages: wrong type, Turtle log, non-Forever, no boss pulls", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.putMode = "pass";
  await openHome(cdp, server.base);

  const mdFile = writeLog("notes.md", "hello");
  await chooseFile(cdp, mdFile);
  await cdp.waitFor("document.getElementById('upload-error').hidden === false && document.getElementById('upload-error').textContent.includes('.txt')", { timeout: 5000 });
  assert.equal(await cdp.evaluate("document.getElementById('upload-error').textContent"), "Only .txt combat log files are accepted.");

  const turtle = writeLog("turtle.txt", Buffer.from("11/16 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n", "utf8"));
  await chooseFile(cdp, turtle);
  await cdp.waitFor("document.getElementById('upload-error').textContent.includes('Turtle')", { timeout: 5000 });
  assert.match(await cdp.evaluate("document.getElementById('upload-error').textContent"), /Turtle WoW \/ vanilla/);

  const notWow = writeLog("random.txt", Buffer.from("just some text\nand more\n", "utf8"));
  await chooseFile(cdp, notWow);
  await cdp.waitFor("document.getElementById('upload-error').textContent.includes('not a WoW: Forever')", { timeout: 5000 });

  const noBoss = writeLog("empty-log.txt", Buffer.from("11/16/2026 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n", "utf8"));
  await chooseFile(cdp, noBoss);
  await cdp.waitFor("document.getElementById('upload-error').textContent.includes('No boss pulls found')", { timeout: 5000 });
  assert.match(await cdp.evaluate("document.getElementById('upload-error').textContent"), /No boss pulls found/);
});

test("oversized pull is skipped with a message and the rest uploads", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.putMode = "pass";
  await openHome(cdp, server.base);
  const filler = ("11/16/2026 20:00:00.000  SWING_DAMAGE,Player-1,\"Tester\",0x511,0x80000000,Creature-1,\"Target\",0xa48,0x80,1,2,3,4,5,6,7,8,9,10\n").repeat(270000);
  const log =
    "11/16/2026 20:00:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n" +
    '11/16/2026 20:00:00.000  ZONE_CHANGE,1,"Oversize Zone",1\n' +
    '11/16/2026 20:00:00.000  ENCOUNTER_START,1,"Big Boss",1,5,1\n' +
    '11/16/2026 20:00:01.000  ENCOUNTER_END,1,"Big Boss",1,5,1,1000\n' +
    '11/16/2026 20:01:00.000  ENCOUNTER_START,2,"Too Big Boss",1,5,1\n' +
    filler +
    '11/16/2026 20:02:00.000  ENCOUNTER_END,2,"Too Big Boss",1,5,1,60000\n' +
    '11/16/2026 20:03:00.000  ENCOUNTER_START,3,"Small Boss",1,5,1\n' +
    '11/16/2026 20:03:01.000  ENCOUNTER_END,3,"Small Boss",1,5,1,1000\n';
  const bigFile = writeLog("big.txt", Buffer.from(log, "utf8"));
  assert.ok(fs.statSync(bigFile).size > 32 * 1024 * 1024);
  await chooseFile(cdp, bigFile);
  await cdp.waitFor("document.getElementById('preview').hidden === false", { timeout: 30000 });
  const notes = await cdp.evaluate("document.getElementById('skip-notes').hidden === false ? document.getElementById('skip-notes').innerText : ''");
  assert.match(notes, /Too Big Boss/);
  assert.match(notes, /32 MiB/);
  const preview = await cdp.evaluate("document.getElementById('upload-sessions').innerText");
  assert.ok(preview.includes("Big Boss"));
  assert.ok(preview.includes("Small Boss"));
  assert.ok(!preview.includes("Too Big Boss"));
  assert.ok(preview.includes("2 pulls"));
  await cdp.evaluate("document.getElementById('start-upload').click()");
  await cdp.waitFor("document.getElementById('share-links').hidden === false", { timeout: 30000 });
  const share = await cdp.evaluate("document.getElementById('share-list').innerText");
  assert.match(share, /http:\/\/127\.0\.0\.1:\d+\/r\/[0-9a-f]{32}/);
});

test("retries 5xx, cancels and resumes while the page is open", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.putRequests = 0;
  control.putMode = "fail-once";
  control.putFailuresLeft = 1;
  control.putStatus = 503;
  control.putRetryAfter = "0";
  await openHome(cdp, server.base);
  await chooseFile(cdp, writeLog("retry.txt", synth({ zone: "Retry Zone", boss: "Retry Boss" })));
  await cdp.waitFor("document.getElementById('preview').hidden === false", { timeout: 15000 });
  await cdp.evaluate("document.getElementById('start-upload').click()");
  await cdp.waitFor("document.getElementById('share-links').hidden === false", { timeout: 20000 });
  assert.equal(control.putRequests, 2, "one retry after 503");

  // Cancel during a retry delay, then resume.
  control.putMode = "fail-always";
  control.putStatus = 429;
  control.putRetryAfter = "1";
  control.putRequests = 0;
  await chooseFile(cdp, writeLog("resume.txt", synth({ zone: "Resume Zone", boss: "Resume Boss" })));
  await cdp.waitFor("document.getElementById('preview').hidden === false", { timeout: 15000 });
  await cdp.evaluate("document.getElementById('start-upload').click()");
  await cdp.waitFor("document.getElementById('cancel-upload').hidden === false && document.getElementById('upload-status').textContent.includes('retrying')", { timeout: 10000 });
  await cdp.evaluate("document.getElementById('cancel-upload').click()");
  await cdp.waitFor("document.getElementById('resume-upload').hidden === false", { timeout: 10000 });
  const pausedText = await cdp.evaluate("document.getElementById('upload-status').textContent");
  assert.match(pausedText, /cancelled/i);
  control.putMode = "pass";
  await cdp.evaluate("document.getElementById('resume-upload').click()");
  await cdp.waitFor("document.getElementById('share-links').hidden === false", { timeout: 20000 });
  const share = await cdp.evaluate("document.getElementById('share-list').innerText");
  assert.ok(share.includes("Resume Zone"));
});

test("uploads switched off: UI says public uploads are closed and disables picking", async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await openHome(cdp, closedServer.base);
  const ui = await cdp.evaluate(`({
    closedHidden: document.getElementById('upload-closed').hidden,
    closedText: document.getElementById('upload-closed').textContent,
    status: document.getElementById('upload-status').textContent,
    pickDisabled: document.getElementById('pick-file').disabled,
    openDisabled: document.getElementById('open-upload').disabled,
    ariaDisabled: document.getElementById('drop-zone').getAttribute('aria-disabled')
  })`);
  assert.equal(ui.closedHidden, false);
  assert.match(ui.closedText, /uploads are currently closed/i);
  assert.match(ui.status, /uploads are currently closed/i);
  assert.equal(ui.pickDisabled, true);
  assert.equal(ui.openDisabled, true);
  assert.equal(ui.ariaDisabled, "true");
});

test("wall-clock log times show the same in two viewer timezones in preview and list", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.putMode = "pass";
  control.failSessions = false;
  const tzFile = writeLog("tz.txt", synth({ zone: "Timezone Zone", boss: "Timezone Boss", start: "11/16/2026 20:05:00.000" }));
  await openHome(cdp, server.base);
  await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
  await cdp.send("Page.reload", { ignoreCache: true });
  await cdp.waitFor("document.readyState === 'complete' && document.getElementById('sessions-loading').hidden === true", { timeout: 15000 });
  await chooseFile(cdp, tzFile);
  await cdp.waitFor("document.getElementById('preview').hidden === false", { timeout: 15000 });
  const previewA = await cdp.evaluate("document.getElementById('preview').innerText");
  assert.ok(previewA.includes("Nov 16, 2026, 08:05 PM"), previewA);
  await cdp.evaluate("document.getElementById('start-upload').click()");
  await cdp.waitFor("document.getElementById('share-links').hidden === false", { timeout: 20000 });
  const listA = await cdp.evaluate("document.getElementById('sessions-list').innerText");
  assert.ok(listA.includes("Nov 16, 2026, 08:05 PM"), listA);

  const browserB = await launchChromium();
  try {
    const cdpB = browserB.cdp;
    await cdpB.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Tokyo" });
    await openHome(cdpB, server.base);
    const listB = await cdpB.evaluate("document.getElementById('sessions-list').innerText");
    assert.ok(listB.includes("Nov 16, 2026, 08:05 PM"), listB);
    await chooseFile(cdpB, tzFile);
    await cdpB.waitFor("document.getElementById('preview').hidden === false", { timeout: 15000 });
    const previewB = await cdpB.evaluate("document.getElementById('preview').innerText");
    assert.ok(previewB.includes("Nov 16, 2026, 08:05 PM"), previewB);
  } finally {
    await browserB.close();
  }
  await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "" });
});

test("two browsers: the second cannot change the first browser's raid", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.putMode = "pass";
  control.failSessions = false;
  await openHome(cdp, server.base);
  await chooseFile(cdp, writeLog("owner.txt", synth({ zone: "Owner Zone", boss: "Owner Boss" })));
  await cdp.waitFor("document.getElementById('preview').hidden === false", { timeout: 15000 });
  await cdp.evaluate("document.getElementById('start-upload').click()");
  await cdp.waitFor("document.getElementById('share-links').hidden === false", { timeout: 20000 });
  const raidId = /\/r\/([0-9a-f]{32})/.exec(await cdp.evaluate("document.getElementById('share-list').innerText"))[1];
  const keyA = await cdp.evaluate(`localStorage.getItem("csl-edit-key:${raidId}")`);

  const browserB = await launchChromium();
  try {
    const cdpB = browserB.cdp;
    await openHome(cdpB, server.base);
    const listB = await cdpB.evaluate("document.getElementById('sessions-list').innerText");
    assert.ok(listB.includes("Owner Zone"));
    const htmlB = await cdpB.evaluate("document.documentElement.outerHTML");
    assert.ok(!htmlB.includes(keyA), "second browser does not receive the edit key");
    const keysB = await cdpB.evaluate("Object.keys(localStorage)");
    assert.ok(!keysB.some((k) => k.includes(raidId)));
    const keyB = crypto.randomBytes(16).toString("hex");
    const denied = await cdpB.evaluate(`(async () => {
      var body = new Uint8Array(await new Response(new Blob([new Uint8Array([31,139,8,0,0,0,0,0,2,3])]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
      var res = await fetch("/api/raids/${raidId}/pulls/2", { method: "PUT", headers: { "Content-Type": "application/gzip", "X-Edit-Key": ${JSON.stringify(keyB)} }, body: body });
      return { status: res.status, text: await res.text() };
    })()`);
    assert.equal(denied.status, 403);
    assert.ok(!denied.text.includes(keyB));
    // Owner browser can still replace/add with its stored key.
    const allowed = await cdp.evaluate(`(async () => {
      var raw = new TextEncoder().encode('11/16/2026 20:05:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\\n11/16/2026 20:05:00.000  ZONE_CHANGE,1,"Owner Zone",1\\n11/16/2026 20:05:00.000  ENCOUNTER_START,1,"Owner Boss",1,5,1\\n11/16/2026 20:05:00.000  ENCOUNTER_END,1,"Owner Boss",1,5,0,1000\\n');
      var gz = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
      var res = await fetch("/api/raids/${raidId}/pulls/2", { method: "PUT", headers: {
        "Content-Type": "application/gzip",
        "X-Edit-Key": ${JSON.stringify(keyA)},
        "X-Pull-Result": "wipe",
        "X-Pull-Duration-Ms": "1000",
        "X-Pull-End": "1",
        "X-Pull-Fingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      }, body: gz });
      return { status: res.status, text: await res.text() };
    })()`);
    assert.equal(allowed.status, 201);
  } finally {
    await browserB.close();
  }
});
